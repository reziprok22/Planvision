# GPU-Dienst Fenstererkennung — Build aus dem Repo-Root (Kontext = Repo, siehe README):
#   docker build -f gpu_service/Dockerfile -t vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3 .
# Welche Dateien in den Kontext dürfen, regelt gpu_service/Dockerfile.dockerignore.
#
# Schlank statt pytorch/pytorch-Basis (v1, 13.1 GB): python-slim + die offiziellen
# torch-CUDA-Wheels, die cuDNN/cuBLAS & Co. als pip-Pakete mitbringen. Den Treiber stellt
# der Verda-Knoten (R580), ein CUDA-Basis-Image braucht es nicht. Kaltstart ohne Image-Cache
# hängt direkt an der Grösse (siehe README, Abschnitt 6).

# --- Stufe 1: installieren und ausmisten (Löschen spart nur, wenn es nicht im Endimage landet)
FROM python:3.12-slim AS build

ENV PIP_NO_CACHE_DIR=1
RUN python -m venv /venv
# Gleiche Torch-Version wie beim Training (2.10 / CUDA 12.8)
RUN /venv/bin/pip install torch==2.10.0 torchvision==0.25.0 \
        --index-url https://download.pytorch.org/whl/cu128
COPY gpu_service/requirements.txt .
RUN /venv/bin/pip install -r requirements.txt

# Nur für torch.compile, RNN/Attention bzw. lineare Algebra (cusolver lädt torch erst bei
# torch.linalg nach) — Faster R-CNN braucht nichts davon; geprüft: Boxen/Scores bitgleich.
# Die übrigen nvidia-*-Pakete (nccl, cufft, cusparseLt, nvshmem …) sind fest gegen
# libtorch_cuda gelinkt — ohne sie startet torch nicht, auch wenn wir sie nie aufrufen.
RUN /venv/bin/pip uninstall -y triton \
 && rm -r /venv/lib/python3.12/site-packages/nvidia/cusolver \
 && rm /venv/lib/python3.12/site-packages/nvidia/cudnn/lib/libcudnn_adv.so.9 \
 && rm -rf /venv/lib/python3.12/site-packages/torch/include
# .pyc vorab erzeugen: sonst kompiliert Python torch bei jedem Kaltstart neu (+4 s beim Import).
# unchecked-hash = ohne Abgleich mit dem Zeitstempel der .py, die Dateien ändern sich im Image nie
RUN /venv/bin/python -m compileall -q -j0 --invalidation-mode unchecked-hash /venv/lib/python3.12/site-packages

# Grosse Bibliotheken in eigene Verzeichnisse auslagern, damit sie unten je ein eigener Layer
# werden: Verda zieht jeden Layer als einen einzigen Datenstrom (~31 MB/s), parallel nur über
# mehrere Layer. In v3 steckte das ganze venv (6.2 GB) in einem Layer → Pull 1:31–1:44 min.
# Empfehlung Verda-Support: Layer à ~300–800 MB. /parts/<name>/ spiegelt den Pfad ab /.
RUN set -e; SP=venv/lib/python3.12/site-packages; \
    part() { name=$1; shift; for p in "$@"; do \
        mkdir -p "/parts/$name/$(dirname "$SP/$p")"; mv "/$SP/$p" "/parts/$name/$SP/$p"; done; }; \
    part cublas      nvidia/cublas; \
    part cudnn       nvidia/cudnn; \
    part cusparselt  nvidia/cusparselt; \
    part nccl        nvidia/nccl; \
    part cusparse    nvidia/cusparse nvidia/cufft; \
    part nvidia-rest nvidia; \
    part torch-cuda  torch/lib/libtorch_cuda.so; \
    part torch-lib   torch/lib

# --- Stufe 2: Laufzeit
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PATH=/venv/bin:$PATH \
    MODEL_PATH=/app/model.pth

# Ändern nur mit der torch-Version → zuerst; der Rest (fastapi & Co.) ändert öfter
COPY --from=build /parts/cublas/ /
COPY --from=build /parts/cudnn/ /
COPY --from=build /parts/cusparselt/ /
COPY --from=build /parts/nccl/ /
COPY --from=build /parts/cusparse/ /
COPY --from=build /parts/nvidia-rest/ /
COPY --from=build /parts/torch-cuda/ /
COPY --from=build /parts/torch-lib/ /
COPY --from=build /venv /venv
WORKDIR /app

# Modell zuerst (ändert selten) → Code-Änderungen bauen nur die letzten Layer neu
COPY fasterrcnn_model/v3_tiled.pth /app/model.pth
COPY ml/tiled_inference.py gpu_service/app.py /app/

EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
