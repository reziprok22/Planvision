# GPU-Dienst Fenstererkennung (Verda Serverless)

Kleiner FastAPI-Dienst um `ml/tiled_inference.py` (`TiledDetector`) mit dem Modell
`fasterrcnn_model/v3_tiled.pth`. Das Modell wird **ins Image gebacken** — deshalb das
Image nur in eine **private** Registry pushen (Verda Container Registry `vccr.io`, privat
per Default).

- `GET /health` → `{"status": "ok"}` sobald das Modell geladen ist
- `POST /predict?score_thr=0.05` → Rumpf = Seitenbild roh (JPEG/PNG),
  Antwort `{"boxes": [[x1,y1,x2,y2], …], "scores": […], "seconds": …, "device": "cuda"}`
  in Pixeln des geschickten Bildes

Gemessen lokal (RTX 2070 Super): Seite 11 575 × 6623 px → 66 Fenster in ~15 s.
Gemessen auf Verda (15.10.2026, `page_10.jpg`, 3603 × 2598 px, 133 Fenster): warm **2.0 s**
gesamt (Inferenz 1.6 s); Kaltstart aus der Verda-Registry mit Image-Caching **28 s**
(von ghcr ohne Caching waren es 354 s, siehe Abschnitt 6).

## 1. Docker einmalig installieren (Linux Mint)

```bash
sudo apt install docker.io docker-buildx
sudo usermod -aG docker $USER      # danach ab- und wieder anmelden
```

`docker-buildx` ist nötig: nur BuildKit liest `gpu_service/Dockerfile.dockerignore`.
Ohne würde das ganze Repo (env/, node_modules/, projects/ …) in den Build-Kontext kopiert.

## 2. Bauen und pushen (aus dem Repo-Root)
Repo-Root: der Ordner, in dem `.git` liegt.

`<PROJECT_ID>` = Verda-Projekt-ID (steht in Verda bei der Container Registry).

```bash
docker build -f gpu_service/Dockerfile -t vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3 .
```

Optional lokal testen (braucht `nvidia-container-toolkit` für `--gpus`, sonst läuft es auf CPU).
Port 8001, weil auf 8000 meist der Django-Dev-Server läuft (der antwortet sonst mit 404):

```bash
docker run --rm -p 8001:8000 --gpus all vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3
python3 gpu_service/test_endpoint.py http://localhost:8001 <seite.jpg>
```

Pushen in die Verda Container Registry. Login mit den Registry-Credentials aus Verda — Verda
stellt dem gewählten Credential-Namen `vcr-<PROJECT_ID>+` voran, das ist der Username.
`read -s` statt `echo '<SECRET>'`, sonst landet das Secret in der Shell-History:

```bash
read -s VCR_SECRET   # Secret einfügen, Enter (nichts wird angezeigt)
echo "$VCR_SECRET" | docker login vccr.io/<PROJECT_ID> -u 'vcr-<PROJECT_ID>+<CREDENTIAL-NAME>' --password-stdin
unset VCR_SECRET

# schon gebautes Image (z.B. noch mit ghcr-Tag) nur umtaggen, kein Neubau nötig:
# docker tag ghcr.io/reziprok22/planli-fasterrcnn:v1 vccr.io/<PROJECT_ID>/planli-fasterrcnn:v1

docker push vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3
```

**Danach ins verda Container gehen und Image wechseln**
Für jede neue Version das Tag hochzählen (`v2`, …), nicht `latest` überschreiben: so weiss man,
was in Verda läuft, und kann zurückwechseln.

## 3. Verda-Formular

| Feld                        | Wert                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Image settings**          |                                                                                                         |
| Container image             | `vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3` (v1 = altes pytorch-Basis-Image, zum Zurückwechseln)        |
| Registry credentials        | die Verda-Registry-Credentials                                                                          |
| Image caching               | **an** (geht nur für die Verda-Registry und öffentliche Docker-Hub-Images, nicht für ghcr)              |
| **Container configuration** |                                                                                                         |
| Exposed HTTP port           | `8000`                                                                                                  |
| Healthcheck port / path     | `8000` / `/health`                                                                                      |
| Start command               | aus (steht im Dockerfile)                                                                               |
| Env-Variablen               | keine nötig                                                                                             |
| Instanztyp                  | **On-Demand**, nicht Spot (seit 18.10.2026): Spot meldete „no nodes available“ — ohne Rückfall-Modell fällt die Erkennung dann aus |
| **Scaling**                 |                                                                                                         |
| Replica-Limits              | Min 0 / Max 1 → bezahlt wird nur Laufzeit (inkl. Kaltstart und Scale-down-Delay); 1/1 = läuft dauerhaft |
| Queue load                  | Cost-Saver (10) — bei Max 1 ohne Wirkung                                                                |
| Advanced-Settings           | Scale-down-Delay: 30 Minuten (seit 18.10.2026, vorher 5) — wer an einem Plan arbeitet, wartet nur einmal |

## 4. Inference-API-Key erstellen
- In Verda unter Credentials → Inference API Keys
- Gespeichert im Passwort-Manager

## 5. Testlauf

Aufrufen mit `Authorization: Bearer <Inference-API-Key>`; die Basis-URL steht im Abschnitt
„Containers API“ des Deployments — **vollständig** kopieren: ein falscher Deployment-Name ergibt
für jeden Pfad `404 page not found` vom Gateway, beim Bild-Upload in Python als `SSLEOFError`.

```bash
# kurzer Check ohne Bild
curl -H "Authorization: Bearer <KEY>" https://containers.datacrunch.io/<DEPLOYMENT>/health

VERDA_INFERENCE_KEY=… python3 gpu_service/test_endpoint.py https://containers.datacrunch.io/<DEPLOYMENT> <seite.jpg>
```
- `VERDA_INFERENCE_KEY`: siehe PWM
- `<DEPLOYMENT>`: gpu-for-p
- `<seite.jpg>`: gpu_service/page_10.jpg
Das Skript ruft zweimal auf: der erste Aufruf nach einer Pause (> Scale-down-Delay) zeigt den
Kaltstart, der zweite die warme Zeit.

## 6. Kaltstart

Das Image ist entpackt **13.1 GB**, davon ~12.8 GB PyTorch-Basis-Image (CUDA/cuDNN/torch),
nur 173 MB Modell — das Modell auf ein Volume auszulagern bringt deshalb nichts.
Von ghcr ohne Caching dauerte der Kaltstart 354 s, **länger als der gunicorn/nginx-Timeout
(300 s)**. Deshalb Verda-Registry mit Image-Caching; der erste Start danach füllt erst den Cache,
aussagekräftig ist der zweite Kaltstart.

| Messung (15.10.2026, `page_10.jpg`)          | 1. Aufruf | 2. Aufruf (warm) |
| -------------------------------------------- | --------- | ---------------- |
| ghcr, ohne Caching, von 0 Replicas           | 354.1 s   | 2.0 s            |
| vccr, mit Caching, von 0 Replicas            | **27.7 s**| 2.0 s            |

Ein Kaltstart kostet also ~26 s Wartezeit — deutlich unter dem 300-s-Timeout, Planli kann den
Dienst synchron aufrufen. Das UI sollte die Wartezeit trotzdem anzeigen („GPU startet …“).

Ohne Cache (anderer Knoten, Cache verworfen) zieht Verda das ganze Image — am 22.10.2026 trotz
eingeschaltetem Caching ~3 min. Dagegen hilft nur ein kleineres Image:

**v2/v3 (22.10.2026): `python:3.12-slim` + torch-CUDA-Wheels statt `pytorch/pytorch`-Basis**,
dazu entfernt: triton (nur `torch.compile`), cusolver (nur `torch.linalg`), `libcudnn_adv`
(RNN/Attention), torch-Header. Download **4.65 → 3.82 GB**, entpackt ~8.4 → ~6.3 GB.
Lokal auf der RTX 2070 geprüft: Boxen und Scores bitgleich zu v1, gleich schnell.
v2 hatte die `__pycache__` gelöscht — Python kompilierte torch dann bei jedem Start neu
(Import 7 s statt 3 s). v3 erzeugt die `.pyc` beim Bauen (`compileall`), Import 2.8 s.

| Messung Verda (Events des Deployments) | Pull ohne Cache   | Pull mit Cache |
| -------------------------------------- | ----------------- | -------------- |
| v1                                     | 2:02 min          | 0 s („already cached“), Container nach 8 s |
| v2                                     | 1:40 min          | —              |
| v3                                     | **1:31 min** (Scale-up bis Container läuft 1:39 statt 2:07) | — |

| Inhalt v3 (entpackt)                                              | Grösse  |
| ----------------------------------------------------------------- | ------- |
| torch/lib (Kernels für alle GPU-Generationen)                     | 1.6 GB  |
| cuBLAS + cuDNN (werden wirklich gebraucht)                        | 1.6 GB  |
| nccl, cusparseLt, cusparse, cufft, nvshmem, curand, nvrtc         | 2.0 GB  |
| Rest (Python, OpenCV, numpy, Modell 173 MB)                       | ~0.5 GB |

Die mittlere Zeile ruft Faster R-CNN nie auf, `libtorch_cuda.so` ist aber fest dagegen gelinkt —
löscht man sie, startet torch nicht (`ImportError: libnccl.so.2`). Lokal ohne Docker-GPU-Runtime
testen: `--device /dev/nvidia0 --device /dev/nvidiactl --device /dev/nvidia-uvm` plus die
Host-Treiberbibliotheken (`libcuda.so.1`, `libnvidia-ptxjitcompiler.so.1`, `libnvidia-gpucomp.so.*`,
`libnvidia-nvvm.so.4`) per `-v` einbinden.

Offen / Ideen:
x - Fallback aufs alte CPU-Modell, falls Verda nicht antwortet. Verworfen, altes CPU-Modell ist zu schlecht.
x - schlankeres Basis-Image: erledigt (v2/v3)
- zstd- statt gzip-Kompression der Layer (`docker buildx build --output type=image,compression=zstd,push=true …`) — entpackt schneller; ob Verda das annimmt, ungeprüft
- die nie benutzten, aber gelinkten Bibliotheken durch Stub-Bibliotheken ersetzen (~1.5 GB) — gebastelt, bei jedem torch-Update neu zu prüfen
- grosser Schritt: Export nach ONNX Runtime/TensorRT ohne torch (Image ~2–3 GB), Boxen müssten neu gegen v1 geprüft werden
