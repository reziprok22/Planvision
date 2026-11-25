# GPU-Dienst Fenstererkennung (Verda Serverless + eigener PC)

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
docker build -f gpu_service/Dockerfile -t vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4 .
```

Optional lokal testen (braucht `nvidia-container-toolkit` für `--gpus`, sonst läuft es auf CPU).
Port 8001, weil auf 8000 meist der Django-Dev-Server läuft (der antwortet sonst mit 404):

```bash
docker run --rm -p 8001:8000 --gpus all vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4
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

docker push vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4
```


**tl;dr pushen**
```
# 1. Anmelden
docker build -f gpu_service/Dockerfile -t vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4 .

# 2. Dockerfile pushen
docker push vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4
```

**Danach ins verda Container gehen und Image wechseln**
Für jede neue Version das Tag hochzählen (`v2`, …), nicht `latest` überschreiben: so weiss man,
was in Verda läuft, und kann zurückwechseln.

## 3. Verda-Formular

| Feld                        | Wert                                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Image settings**          |                                                                                                         |
| Container image             | `vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4` (v3 = gleicher Inhalt in einem Layer, zum Zurückwechseln)  |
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
| v3 (24.10.2026, zweite Messung)        | 1:44 min (Scale-up bis Container läuft 1:48) | — |
| v3-zstd (24.10.2026, Abschnitt 7)      | 1:41 min (Scale-up bis Container läuft 1:45) | — |
| v4 (26.10.2026, Layer aufgeteilt, Abschnitt 8) | **3:16 min** (erste Messung, direkt nach 7 min „no nodes available“) | 0 s („already cached“), Container nach 8 s |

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
x - zstd- statt gzip-Kompression der Layer: probiert, kein Gewinn (Abschnitt 7)
x - `/venv` auf die Scratch-Disk (`/data`): verworfen, laut Verda-Support ist `/data` Netzwerkspeicher und für viele kleine Dateien/Shared Libraries langsamer als das Image (nur für Modellgewichte gedacht)
- die nie benutzten, aber gelinkten Bibliotheken durch Stub-Bibliotheken ersetzen (~1.5 GB) — gebastelt, bei jedem torch-Update neu zu prüfen
- grosser Schritt: Export nach ONNX Runtime/TensorRT ohne torch (Image ~2–3 GB), Boxen müssten neu gegen v1 geprüft werden

## 7. Versuch: zstd-Kompression (24.10.2026) — kein Gewinn

**Ergebnis**: Verda nimmt zstd an, alle Layer `…tar+zstd`, Download 3.20 statt 3.82 GB. Pull ohne
Cache aber **1:41 min** statt 1:44 min (gzip, gleicher Tag) — im Rauschen, v3 gzip lag am 23.10.
sogar bei 1:31. Weder Grösse noch Entpacken sind also der Engpass, sondern der Durchsatz
Registry → Knoten (~32 MB/s) bzw. etwas Festes pro Pull. Daher bleibt `v3` (gzip) in Produktion;
der nächste Kandidat ist, den Pull ganz zu vermeiden (Scratch-Disk, siehe Ideen in Abschnitt 6).


Docker komprimiert die Layer standardmässig mit gzip. zstd entpackt um ein Vielfaches schneller,
und der Kaltstart ohne Cache ist Download **plus** Entpacken von ~6.3 GB (v3: Pull 1:31–1:44 min
bei 3.82 GB, also nur ~40 MB/s — das spricht dafür, dass das Entpacken mitbremst). Inhalt des
Images bleibt identisch, nur die Verpackung ändert sich.

Der Standard-Builder (`docker`-Treiber) kann die Kompression nicht wählen, dafür einmalig einen
`docker-container`-Builder anlegen:

```bash
docker buildx create --name zstd-builder --driver docker-container --use
```

Bauen und direkt pushen (eigenes Tag, damit v3 zum Zurückwechseln bleibt). `force-compression`
ist nötig, sonst bleiben aus dem Cache übernommene Layer gzip; zstd braucht OCI-Mediatypes:

```bash
docker buildx build -f gpu_service/Dockerfile \
  --output type=image,name=vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3-zstd,push=true,compression=zstd,compression-level=3,force-compression=true,oci-mediatypes=true \
  .
```

Das Image landet dabei **nicht** im lokalen `docker images` (der Container-Builder pusht direkt).
Login bei `vccr.io` wie in Abschnitt 2 vorher. Prüfen, ob die Layer wirklich zstd sind:

```bash
docker buildx imagetools inspect --raw vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3-zstd
# Manifest-Digest aus der Ausgabe nehmen, falls ein Index kommt, dann:
docker buildx imagetools inspect --raw vccr.io/<PROJECT_ID>/planli-fasterrcnn:v3-zstd@sha256:<digest>
# Layer-mediaType muss application/vnd.oci.image.layer.v1.tar+zstd sein
```

Messen:
1. In Verda das Image auf `v3-zstd` umstellen. Ein neues Tag ist garantiert nicht im Cache, der
   erste Start ist also genau die Messung „Pull ohne Cache“.
2. Nach dem Scale-down (> 30 min Pause) einen Aufruf auslösen, z.B. mit
   `gpu_service/test_endpoint.py` (Abschnitt 5), und in den Events Pulling → Pulled ablesen.
3. Vergleich: v3 gzip 1:31 min (23.10.) bzw. 1:44 min (24.10.).
4. Scheitert der Pull (Events zeigen einen Fehler zum Mediatype/Manifest), nimmt Verda zstd nicht an
   → zurück auf `v3`.

Gewinnt zstd, beim nächsten Image einfach mit diesem Befehl statt `docker build` + `docker push`
bauen und Abschnitt 2 entsprechend umschreiben.

## 8. Layer aufteilen (v4, 26.10.2026)

Antwort des Verda-Supports (26.10.2026) auf die langsamen Pulls:
- **Jeder Layer kommt als ein einziger Datenstrom**, parallel laden nur mehrere Layer. v3 hatte
  das ganze venv in **einem** Layer (6.2 GB entpackt, ~3.6 GB komprimiert) — das erklärt die
  ~31 MB/s und warum zstd nichts brachte. Empfehlung: Layer à ~300–800 MB, selten Geändertes zuerst.
- **Der Image-Cache gilt pro Knoten**; unser GPU-Typ läuft auf zwei Knoten. Ein Tag muss also auf
  jedem Knoten einmal gezogen werden, danach kommt es meist aus dem Cache. Unsere Wechsel zwischen
  `v3` und `v3-zstd` verursachten die meisten Misses → **in Produktion bei einem Tag bleiben**,
  Experimente in einem eigenen Test-Deployment. Alte Tags in der Registry stören dabei nicht.
- Der Haken „Image caching“ wirkt nur für öffentliche Docker-Hub-Images, nicht für vccr.io.
- Vorab auf Knoten ziehen oder anheften geht nicht; ganz ohne Kaltstart nur mit Min 1 Replica.

v4 legt deshalb im Build die grossen Bibliotheken unter `/parts/<name>/` ab und kopiert jede mit
einem eigenen `COPY` (Dockerfile). Inhalt bitgleich zu v3 (sha256 aller 14 494 Dateien verglichen),
Import 2.7 s.

| Layer v4 (entpackt)                         | Grösse  |
| ------------------------------------------- | ------- |
| nvidia/cublas                               | 870 MB  |
| nvidia/cudnn                                | 768 MB  |
| nvidia/cusparselt                           | 452 MB  |
| nvidia/nccl                                 | 430 MB  |
| nvidia/cusparse + cufft                     | 669 MB  |
| übrige nvidia-* (nvrtc, nvshmem, curand …)  | 711 MB  |
| torch/lib/libtorch_cuda.so (eine Datei)     | 1.04 GB |
| übrige torch/lib                            | 621 MB  |
| Rest venv (torch-Python, OpenCV, numpy …)   | 641 MB  |
| Modell                                      | 173 MB  |

Messen wie in Abschnitt 7 (in Verda auf `v4` umstellen → erster Start = Pull ohne Cache), Ergebnis
oben in die Tabelle von Abschnitt 6.

## 9. Eigener PC als erste Wahl, Verda als Rückfall (seit 26.10.2026)

Derselbe Container (`v4`) läuft auf dem eigenen PC (Linux Mint, RTX 2070 Super). Planli fragt
zuerst ihn, Verda nur, wenn er nicht antwortet (`model_handler.py`, `_predict_home`):
- `GET /health` mit 3 s Timeout; erreichbar gilt 60 s, nicht erreichbar 5 min (pro Worker)
- `POST /predict` mit 90 s Timeout (`GPU_HOME_TIMEOUT`); scheitert er → Verda, PC 5 min Pause
- Vorwärmen weckt Verda nur, wenn der PC nicht antwortet (sonst kostet jeder Upload 30 min Verda)

Der PC muss nur eingeschaltet sein, einloggen ist nicht nötig (Docker und Tailscale sind
Systemdienste). **Standby/Ruhezustand ausschalten**, sonst ist er nach einer Weile weg.
Während eines Trainings (`ml/train.py`, braucht die 8 GB VRAM) den Container stoppen
(`docker stop planli-gpu`), Verda übernimmt automatisch; danach `docker start planli-gpu`.

### Einrichtung PC (einmalig)

1. NVIDIA Container Toolkit, damit Docker die GPU benutzen darf — Anleitung
   https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html
   (apt-Quelle hinzufügen, `sudo apt install nvidia-container-toolkit`), dann
   `sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker`.
   Test: `docker run --rm --gpus all vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4 nvidia-smi`
2. Tailscale: `curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up`
   (im Browser anmelden). Die Tailscale-IP (`tailscale ip -4`, 100.x.y.z) ist die Adresse für
   den Server. Kein Port am Router nötig.
3. Schlüssel erzeugen (`openssl rand -hex 32`) und Container dauerhaft starten. Er lauscht nur
   auf `127.0.0.1` (nicht im Heimnetz/Internet), ins Tailnet reicht ihn `tailscale serve` —
   direkt an die Tailscale-IP binden scheitert beim Hochfahren, wenn Docker vor Tailscale startet:
   ```bash
   docker run -d --name planli-gpu --restart unless-stopped --gpus all \
     -p 127.0.0.1:8000:8000 -e SERVICE_KEY=<SCHLÜSSEL> \
     vccr.io/<PROJECT_ID>/planli-fasterrcnn:v4
   sudo tailscale serve --bg --tcp 8000 tcp://localhost:8000
   ```
   Beides übersteht einen Neustart (`--restart unless-stopped` startet den Container nach jedem
   Hochfahren, ausser er wurde von Hand gestoppt; `serve --bg` merkt sich Tailscale).
   Prüfen vom Server aus: `curl -H 'Authorization: Bearer <SCHLÜSSEL>' http://<TAILSCALE-IP-PC>:8000/health`
   → `"device":"cuda"`.

### Einrichtung Server (einmalig)

1. Tailscale wie oben auf dem Hetzner-Server, im selben Tailnet anmelden.
2. In der systemd-Unit `planvision` unter `[Service]`:
   `Environment=GPU_HOME_URL=http://<TAILSCALE-IP-PC>:8000` und
   `Environment=GPU_HOME_KEY=<SCHLÜSSEL>`, dann
   `sudo systemctl daemon-reload && sudo systemctl restart planvision`.
3. Im Log (`journalctl -u planvision`) steht pro Erkennung „Eigener PC: …“ bzw. „GPU-Dienst: …“.

Lokal getestet (26.10.2026, Container mit Schlüssel): ohne/falscher Schlüssel 401, Erkennung über
den PC, PC aus → sofort Verda.
