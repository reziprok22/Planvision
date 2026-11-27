# Fenstererkennung: GPU-Dienst (Produktion) oder Kachel-Modell auf der eigenen GPU (lokal)
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import numpy as np

from utils import calculate_scale_factor

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Kachel-Modell aus ml/train.py — nur lokal (ohne GPU_SERVICE_URL/GPU_HOME_URL) benutzt.
# Modelle sind gitignored, die Datei also von Hand dorthin kopieren.
MODEL_PATH = os.path.join(BASE_DIR, 'fasterrcnn_model', 'v3_tiled.pth')

logger = logging.getLogger(__name__)

# GPU-Dienst (gpu_service/, läuft bei Verda Serverless mit dem Kachel-Modell).
# Mit URL (Produktion) erkennt ausschliesslich der Dienst, der Server braucht
# dafür weder torch noch eine Modelldatei. Fällt der Dienst aus, bekommt der
# Nutzer einen Hinweis (DetectionUnavailable → 503 in analyze_page).
# Ohne URL (Entwicklung) rechnet das Kachel-Modell unter MODEL_PATH lokal.
# Warm ~2 s pro Seite. Kaltstart mit Image-Cache ~30 s, ohne Cache (anderer
# Knoten) zieht Verda das ganze Image: Container läuft erst nach ~1:40 min
# (v3, gemessen 23.10.2026). Bis dahin stand hier 60 s — ohne Cache brach die
# Erkennung also ab, und der Cooldown sagte den nächsten Versuch auch noch ab.
# 180 s deckt das mit Reserve und bleibt unter gunicorns 300 s; bei einem echten
# Ausfall wartet dafür die erste Anfrage länger auf den Hinweis.
GPU_SERVICE_URL = os.environ.get('GPU_SERVICE_URL', '').rstrip('/')
GPU_SERVICE_KEY = os.environ.get('GPU_SERVICE_KEY', '')
GPU_SERVICE_TIMEOUT = float(os.environ.get('GPU_SERVICE_TIMEOUT', 180))
# Nach einem Fehler den Dienst so lange überspringen — sonst wartete bei einem
# Ausfall jede Analyse erst den vollen Timeout ab (pro gunicorn-Worker). Kurz
# gehalten, weil es keinen Rückfall gibt: so lange sieht jeder nur den Hinweis.
GPU_SERVICE_COOLDOWN = 60
_gpu_skip_until = 0.0
# Vorwärmen: ein GET /health weckt den Dienst (Modal skaliert von 0 auf 1), damit
# der Kaltstart (~15–30 s) schon läuft, während der Nutzer das Erkennen-Modal
# ausfüllt — statt erst beim Klick auf „Erkennen“. Jedes Wecken kostet mindestens
# den Leerlauf (scaledown_window in gpu_service/modal_app.py, 120 s) GPU-Laufzeit;
# danach hält jede Anfrage den Dienst ohnehin warm. Deshalb pro Worker höchstens
# einmal in diesem Abstand, knapp unter dem Leerlauf. (Bei Verda waren es 25 min
# bei 30 min Scale-down — wer den Leerlauf ändert, zieht diesen Wert mit.)
GPU_WARMUP_INTERVAL = 90
_gpu_warm_until = 0.0

# Eigener PC als erste Wahl (gpu_service/ als Container, über Tailscale erreichbar,
# README Abschnitt 9): kein Kaltstart, keine Mindestlaufzeit. Läuft er nicht (aus,
# Standby, Training), übernimmt Verda. Ob er läuft, klärt ein GET /health mit kurzem
# Timeout — ein ausgeschalteter PC antwortet gar nicht, ohne Timeout hinge jede
# Erkennung. Danach bleibt das Ergebnis eine Weile stehen: erreichbar 60 s, nicht
# erreichbar 5 min (der PC ist meist aus, so kostet das nur alle 5 min pro Worker
# einmal die 3 s). Predict-Timeout 90 s: eine sehr grosse Seite (11 575 × 6623 px)
# braucht auf der RTX 2070 ~15 s; plus Verda-Kaltstart (180 s) bleibt das unter
# gunicorns 300 s.
GPU_HOME_URL = os.environ.get('GPU_HOME_URL', '').rstrip('/')
GPU_HOME_KEY = os.environ.get('GPU_HOME_KEY', '')
GPU_HOME_TIMEOUT = float(os.environ.get('GPU_HOME_TIMEOUT', 90))
GPU_HOME_CHECK_TIMEOUT = 3
GPU_HOME_OK_FOR = 60
GPU_HOME_COOLDOWN = 5 * 60
_home_ok_until = 0.0
_home_skip_until = 0.0

# Lokaler TiledDetector, erst beim ersten Gebrauch geladen
_local_detector = None


class DetectionUnavailable(Exception):
    """Die Erkennung kann gerade nicht rechnen (GPU-Dienst/lokales Modell weg)."""


def uses_local_model():
    return not (GPU_SERVICE_URL or GPU_HOME_URL)


def load_local_model():
    """Lädt das Kachel-Modell einmalig (torch erst hier importieren — der Server hat es nicht)."""
    global _local_detector
    if _local_detector is None:
        if not os.path.exists(MODEL_PATH):
            raise FileNotFoundError(f"Model file '{MODEL_PATH}' not found")
        from ml.tiled_inference import TiledDetector
        _local_detector = TiledDetector(MODEL_PATH)  # cuda, falls vorhanden
        logger.info('Lokales Kachel-Modell geladen (%s)', _local_detector.device)
    return _local_detector


def _predict_local(image_bytes, threshold):
    try:
        boxes, scores = load_local_model().predict_bytes(image_bytes, score_thr=threshold)
    except Exception as e:
        # Kein stilles "0 Treffer" — der Nutzer soll wissen, dass nicht gerechnet wurde
        logger.exception('Lokale Erkennung fehlgeschlagen')
        raise DetectionUnavailable(str(e)) from e
    return boxes, scores


def _get_health(url, key, timeout):
    req = urllib.request.Request(f'{url}/health', headers={'Authorization': f'Bearer {key}'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        r.read()


def _post_predict(url, key, timeout, image_bytes, threshold):
    """POST /predict an einen GPU-Dienst → (boxes, scores, Antwort); wirft bei jedem Fehler."""
    query = urllib.parse.urlencode({'score_thr': threshold})
    req = urllib.request.Request(
        f'{url}/predict?{query}',
        data=image_bytes,
        headers={'Content-Type': 'application/octet-stream',
                 'Authorization': f'Bearer {key}'},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.load(r)
    return data['boxes'], data['scores'], data


def _error_detail(e):
    return e.read()[:300] if isinstance(e, urllib.error.HTTPError) else ''


def _home_reachable():
    """Läuft der Dienst auf dem eigenen PC? Ergebnis wird zwischengespeichert (s. oben)."""
    global _home_ok_until, _home_skip_until
    now = time.time()
    if not GPU_HOME_URL or now < _home_skip_until:
        return False
    if now < _home_ok_until:
        return True
    try:
        _get_health(GPU_HOME_URL, GPU_HOME_KEY, GPU_HOME_CHECK_TIMEOUT)
    except Exception as e:
        _home_skip_until = time.time() + GPU_HOME_COOLDOWN
        logger.info('Eigener PC nicht erreichbar (%d s Pause): %r', GPU_HOME_COOLDOWN, e)
        return False
    _home_ok_until = time.time() + GPU_HOME_OK_FOR
    return True


def _ping_gpu_service():
    t0 = time.time()
    try:
        _get_health(GPU_SERVICE_URL, GPU_SERVICE_KEY, GPU_SERVICE_TIMEOUT)
        logger.info('GPU-Dienst vorgewärmt in %.1f s', time.time() - t0)
    except Exception as e:
        # Nur ein Hinweis: scheitert der Dienst wirklich, meldet das die Erkennung selbst
        logger.warning('GPU-Dienst vorwärmen fehlgeschlagen nach %.1f s: %r', time.time() - t0, e)


def _warm_up_worker():
    global _gpu_warm_until
    if _home_reachable():
        # Der PC rechnet — den GPU-Dienst nicht wecken (kostet GPU-Laufzeit), und den
        # nächsten Weckruf nicht drosseln, falls der PC danach ausgeht
        _gpu_warm_until = 0.0
        return
    if GPU_SERVICE_URL:
        _ping_gpu_service()


def warm_up():
    """
    Weckt den GPU-Dienst im Hintergrund. True, wenn ein Weckruf losgeschickt wurde;
    False lokal (ohne GPU-Dienst), wenn der eigene PC gerade läuft oder der Dienst ohnehin
    noch warm ist.
    """
    global _gpu_warm_until
    if uses_local_model() or time.time() < _home_ok_until or time.time() < _gpu_warm_until:
        return False
    _gpu_warm_until = time.time() + GPU_WARMUP_INTERVAL
    # Daemon-Thread: der Request soll nicht den Kaltstart lang einen Worker blockieren
    threading.Thread(target=_warm_up_worker, daemon=True).start()
    return True


def _predict_home(image_bytes, threshold):
    """Erkennung auf dem eigenen PC; None, wenn er nicht läuft oder scheitert (→ Verda)."""
    global _home_ok_until, _home_skip_until
    if not _home_reachable():
        return None
    t0 = time.time()
    try:
        boxes, scores, data = _post_predict(GPU_HOME_URL, GPU_HOME_KEY, GPU_HOME_TIMEOUT,
                                            image_bytes, threshold)
    except Exception as e:
        _home_ok_until = 0.0
        _home_skip_until = time.time() + GPU_HOME_COOLDOWN
        logger.warning('Eigener PC fehlgeschlagen nach %.1f s (%d s Pause): %r %s',
                       time.time() - t0, GPU_HOME_COOLDOWN, e, _error_detail(e))
        return None
    _home_ok_until = time.time() + GPU_HOME_OK_FOR
    logger.info('Eigener PC: %d Boxen in %.1f s (Inferenz %s s)',
                len(boxes), time.time() - t0, data.get('seconds'))
    return boxes, scores


def _predict_gpu_service(image_bytes, threshold):
    """
    Schickt das Seitenbild an den GPU-Dienst und liefert (boxes, scores).
    Wirft DetectionUnavailable, wenn der Dienst nicht erreichbar ist oder nach
    einem Fehler gerade pausiert.
    """
    global _gpu_skip_until, _gpu_warm_until
    if not GPU_SERVICE_URL:
        raise DetectionUnavailable('Eigener PC nicht erreichbar, kein GPU-Dienst konfiguriert')
    if time.time() < _gpu_skip_until:
        raise DetectionUnavailable('GPU-Dienst pausiert nach einem Fehler')
    t0 = time.time()
    try:
        boxes, scores, data = _post_predict(GPU_SERVICE_URL, GPU_SERVICE_KEY, GPU_SERVICE_TIMEOUT,
                                            image_bytes, threshold)
    except Exception as e:  # HTTP-Fehler, Timeout, Netz, kaputtes JSON
        _gpu_skip_until = time.time() + GPU_SERVICE_COOLDOWN
        logger.warning('GPU-Dienst fehlgeschlagen nach %.1f s (%d s Pause): %r %s',
                       time.time() - t0, GPU_SERVICE_COOLDOWN, e, _error_detail(e))
        raise DetectionUnavailable(str(e)) from e
    _gpu_warm_until = time.time() + GPU_WARMUP_INTERVAL  # Dienst läuft jetzt sicher
    logger.info('GPU-Dienst: %d Boxen in %.1f s (Inferenz %s s)',
                len(boxes), time.time() - t0, data.get('seconds'))
    return boxes, scores


def predict_image(image_bytes, format_size=(210, 297), dpi=300, plan_scale=100, threshold=0.5):
    """
    Erkennt Fenster auf einem Seitenbild.

    Args:
        image_bytes: Bilddaten als Bytes
        format_size: Tuple (width, height) in mm
        dpi: Auflösung in Dots Per Inch
        plan_scale: Massstab des Plans (z.B. 100 für 1:100)
        threshold: Schwellenwert für die Erkennungssicherheit

    Returns:
        boxes, labels, scores, areas: Arrays mit Erkennungsergebnissen

    Raises:
        DetectionUnavailable: GPU-Dienst bzw. lokales Modell nicht verfügbar
    """
    if uses_local_model():
        boxes, scores = _predict_local(image_bytes, threshold)
    else:
        boxes, scores = _predict_home(image_bytes, threshold) or \
            _predict_gpu_service(image_bytes, threshold)

    # Das Kachel-Modell kennt nur Fenster → Label 1; das Frontend setzt ohnehin
    # das gewählte "Erkennen als"-Label. Boxen sind bereits zusammengeführt (merge_tiles).
    boxes = np.asarray(boxes, dtype=float).reshape(-1, 4)
    pixels_per_meter = calculate_scale_factor(format_size, dpi, plan_scale)
    areas = [(x2 - x1) * (y2 - y1) / pixels_per_meter ** 2 for x1, y1, x2, y2 in boxes]
    labels = np.ones(len(boxes), dtype=int)
    return boxes, labels, np.asarray(scores, dtype=float), areas
