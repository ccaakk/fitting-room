# 试衣间内部抠图服务（rembg 本地推理）；只在 docker compose 内部网络使用，不发布端口。
FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    U2NET_HOME=/models \
    MATTE_PORT=8790

# onnxruntime 在 slim 上需要 libgomp；Pillow 用的 libjpeg/libpng 由 wheel 自带。
RUN apt-get update \
  && apt-get install -y --no-install-recommends libgomp1 \
  && rm -rf /var/lib/apt/lists/*

RUN pip install "rembg[cpu]==2.0.91"

WORKDIR /app
COPY server.py ./server.py

# 构建镜像时就把人像分割模型下载到 /models，运行期不再联网；/models 同时挂命名卷复用。
RUN python -c "from rembg import new_session; new_session('u2net_human_seg')"

RUN useradd --create-home --uid 1000 matte \
  && mkdir -p /models \
  && chown -R matte:matte /models /app
USER matte

EXPOSE 8790

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8790/healthz', timeout=3)"

CMD ["python", "server.py"]