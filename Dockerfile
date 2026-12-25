FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/opt/clip-cache \
    PHOTO_SORTER_DATA_DIR=/data \
    PHOTO_SORTER_HOSTED=1 \
    HOST=0.0.0.0 \
    PORT=8080

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt ./requirements.txt
# Use CPU wheels for hosting environments without a GPU.
RUN python -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchvision \
    && python -m pip install --no-cache-dir -r requirements.txt \
    && python -m pip check

# Download model weights once during the build. Runtime inference is offline.
RUN python -c "from transformers import CLIPModel, CLIPProcessor; name='openai/clip-vit-base-patch32'; CLIPProcessor.from_pretrained(name); CLIPModel.from_pretrained(name)"
ENV HF_HUB_OFFLINE=1

COPY scripts/ ./scripts/
COPY dashboard/ ./dashboard/
COPY categories.json ./categories.json
RUN useradd --uid 10001 --create-home sorter \
    && mkdir -p /data \
    && chown -R sorter:sorter /data /opt/clip-cache
USER sorter

VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ['PORT']+'/healthz', timeout=3).close()"
CMD ["python", "scripts/server.py"]
