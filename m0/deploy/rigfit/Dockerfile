# 试衣间内部 2.5D 拆层服务（OpenCV/Pillow 本地处理）；只在 docker compose 内部网络，不发布端口。
FROM python:3.11-slim

# 服务器（尤其是国内云主机）直连 pypi.org 下载大 wheel 容易超时；默认走清华镜像，
# 在境外构建时可用 --build-arg PIP_INDEX_URL=https://pypi.org/simple 改回官方源。
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    RIGFIT_PORT=8791

# 拆层只用 headless OpenCV 和 Pillow/PIL；libglib/libgomp 兜底老 wheel 的运行库依赖。
RUN apt-get update \
  && apt-get install -y --no-install-recommends libglib2.0-0 libgomp1 \
  && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./requirements.txt
RUN pip install --retries 5 --timeout 120 --index-url "$PIP_INDEX_URL" -r requirements.txt

WORKDIR /app
COPY worker.py ./worker.py
COPY rigfit ./rigfit

RUN useradd --create-home --uid 1000 rigfit \
  && chown -R rigfit:rigfit /app
USER rigfit

EXPOSE 8791

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8791/healthz', timeout=3)"

CMD ["python", "worker.py"]
