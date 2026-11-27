"""
GPU-Dienst Fenstererkennung auf Modal (https://modal.com) — Versuch seit 25.11.2026.

Derselbe FastAPI-Dienst wie im Docker-Image (app.py + tiled_inference.py), nur als
Modal-Funktion verpackt. Die Schlüsselprüfung macht app.py selbst über SERVICE_KEY
(wie auf dem eigenen PC), der Schlüssel kommt aus dem Modal-Secret „planli-gpu“.

Einmalig:
  pip install modal && modal setup
  modal secret create planli-gpu SERVICE_KEY=$(openssl rand -hex 32)

Deploy (aus dem Repo-Root):
  modal deploy gpu_service/modal_app.py
  → URL https://<workspace>--planli-gpu-api.modal.run = GPU_SERVICE_URL,
    SERVICE_KEY = GPU_SERVICE_KEY

Testen:
  VERDA_INFERENCE_KEY=<SERVICE_KEY> python gpu_service/test_endpoint.py <URL> gpu_service/page_10.jpg
"""
from pathlib import Path

import modal

ROOT = Path(__file__).resolve().parent.parent

# Gleiche Versionen wie im Dockerfile (torch 2.10 / CUDA 12.8, wie beim Training)
image = (
    modal.Image.debian_slim(python_version='3.12')
    .pip_install('torch==2.10.0', 'torchvision==0.25.0',
                 index_url='https://download.pytorch.org/whl/cu128')
    .pip_install_from_requirements(str(ROOT / 'gpu_service/requirements.txt'))
    .env({'MODEL_PATH': '/app/model.pth', 'PYTHONPATH': '/app'})
    # Modell zuerst (ändert selten), Code zuletzt → Code-Änderungen bauen nur wenig neu
    .add_local_file(str(ROOT / 'fasterrcnn_model/v3_tiled.pth'), '/app/model.pth', copy=True)
    .add_local_file(str(ROOT / 'ml/tiled_inference.py'), '/app/tiled_inference.py')
    .add_local_file(str(ROOT / 'gpu_service/app.py'), '/app/app.py')
)

app = modal.App('planli-gpu', image=image)


@app.function(
    # Liste = Rückfall: in der EU war die T4 am 27.11.2026 zeitweise nicht zu haben
    # (Anfragen blieben minutenlang „Pending“). Modal nimmt den ersten freien Typ.
    gpu=['T4', 'L4', 'A10G'],
    region='eu',                # Container in der EU (Aufpreis 1.15× für „breite“ Region)
    # Ohne routing_region liefen alle Anfragen erst über us-east (Virginia). Nur beim
    # ersten Deploy einer Funktion setzbar → deshalb heisst sie „api“ statt „web“.
    routing_region='eu-west',   # Eingang Dublin
    min_containers=0,           # nichts zahlen, solange niemand erkennt
    max_containers=1,           # eine GPU genügt, wie bei Verda
    scaledown_window=120,       # 2 min Leerlauf, dann aus (Verda: 30 min)
    timeout=300,
    secrets=[modal.Secret.from_name('planli-gpu')],
)
@modal.concurrent(max_inputs=4)  # /health soll antworten, während /predict rechnet
@modal.asgi_app()
def api():
    from app import app as fastapi_app
    return fastapi_app
