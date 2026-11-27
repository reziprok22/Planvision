"""
GPU-Dienst für die Kachel-Fenstererkennung (läuft bei Modal, siehe modal_app.py;
das Dockerfile daneben baut denselben Dienst als Container, früher für Verda).

Endpoints:
  GET  /health   → {"status": "ok"} erst, wenn das Modell geladen ist (Verda schickt
                   vorher keine Anfragen an das Replica)
  POST /predict  → Rumpf = Seitenbild als JPEG/PNG (roh, Content-Type egal),
                   Antwort = Boxen in Pixeln des Bildes

Den Schlüssel prüft der Dienst selbst: mit gesetzter Umgebungsvariable SERVICE_KEY
(bei Modal aus dem Secret „planli-gpu“) verlangen beide Endpoints
`Authorization: Bearer <SERVICE_KEY>`. (Bei Verda prüfte Verda den Key vor dem Container.)
"""
import hmac
import os
import threading
import time
from contextlib import asynccontextmanager

import torch
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from tiled_inference import TiledDetector

MODEL_PATH = os.environ.get('MODEL_PATH', '/app/model.pth')
MAX_BYTES = 60 * 1024 * 1024    # A0 @150 DPI als JPEG liegt bei wenigen MB
SERVICE_KEY = os.environ.get('SERVICE_KEY', '')

detector = None
# Eine GPU, ein Modell: parallele Anfragen würden sich nur um den Speicher streiten
gpu_lock = threading.Lock()


@asynccontextmanager
async def lifespan(app):
    global detector
    t0 = time.perf_counter()
    detector = TiledDetector(MODEL_PATH)
    print(f'Modell geladen auf {detector.device} in {time.perf_counter() - t0:.1f} s', flush=True)
    yield


app = FastAPI(lifespan=lifespan)


@app.middleware('http')
async def check_key(request: Request, call_next):
    if SERVICE_KEY and not hmac.compare_digest(
            request.headers.get('authorization', ''), f'Bearer {SERVICE_KEY}'):
        return JSONResponse({'detail': 'Nicht autorisiert'}, status_code=401)
    return await call_next(request)


@app.get('/health')
def health():
    if detector is None:
        raise HTTPException(503, 'Modell lädt noch')
    return {'status': 'ok', 'device': str(detector.device)}


@app.post('/predict')
async def predict(request: Request, score_thr: float = Query(0.05, ge=0, le=1)):
    data = await request.body()
    if not data:
        raise HTTPException(400, 'Leerer Rumpf — Bild als Rohdaten schicken')
    if len(data) > MAX_BYTES:
        raise HTTPException(413, 'Bild zu gross')
    # Inferenz blockiert — im Threadpool laufen lassen, damit /health antwortet
    return await run_in_threadpool(_predict, data, score_thr)


def _predict(data, score_thr):
    t0 = time.perf_counter()
    with gpu_lock:
        try:
            boxes, scores = detector.predict_bytes(data, score_thr)
        except Exception as e:      # cv2 liefert None bei kaputten Bildern
            raise HTTPException(400, f'Bild nicht lesbar: {e}')
        finally:
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
    return {
        'boxes': [[round(float(v), 1) for v in b] for b in boxes],
        'scores': [round(float(s), 4) for s in scores],
        'seconds': round(time.perf_counter() - t0, 2),
        'device': str(detector.device),
    }

