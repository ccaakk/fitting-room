"""试衣间内部抠图服务：POST /matte 收一张图片字节，返回同尺寸 RGBA PNG。

只在 Docker 内部网络（compose 服务名 matte）使用，不对公网开放，不做鉴权。
用 rembg 的 u2net_human_seg 本地推理，模型缓存在 /models（compose 命名卷）；
不调用任何外部 AI 接口，也不产生任何按次费用。请求串行执行，避免 ONNX Runtime
在容器小内存下并发推理抢资源。
"""

from __future__ import annotations

import io
import logging
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image
from rembg import new_session, remove

MODEL_NAME = os.environ.get("MATTE_MODEL", "u2net_human_seg").strip() or "u2net_human_seg"
HOST = os.environ.get("MATTE_HOST", "0.0.0.0")
PORT = int(os.environ.get("MATTE_PORT", "8790"))
MAX_BODY_BYTES = 24 * 1024 * 1024
MAX_OUTPUT_SIDE = 4096

logging.basicConfig(level=logging.INFO, format="[matte] %(message)s")
log = logging.getLogger("matte")

_session = None
_session_lock = threading.Lock()
_infer_lock = threading.Lock()


def get_session():
    global _session
    if _session is None:
        log.info("loading rembg model %s", MODEL_NAME)
        _session = new_session(MODEL_NAME)
        log.info("model ready")
    return _session


def matte_png(raw: bytes) -> bytes:
    with Image.open(io.BytesIO(raw)) as source:
        image = source.convert("RGBA")
    if max(image.size) > MAX_OUTPUT_SIDE:
        raise ValueError(f"image too large: {image.size}")
    session = get_session()
    with _infer_lock:
        result = remove(image, session=session, post_process_mask=True)
    if isinstance(result, Image.Image):
        output = result
    else:
        output = Image.open(io.BytesIO(result))
    if output.mode != "RGBA":
        output = output.convert("RGBA")
    buffer = io.BytesIO()
    output.save(buffer, format="PNG")
    return buffer.getvalue()


class Handler(BaseHTTPRequestHandler):
    server_version = "fitting-matte/1"

    def log_message(self, fmt, *args):  # 压掉逐请求访问日志的默认输出格式
        log.info("%s %s", self.address_string(), fmt % args)

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path == "/healthz":
            self._send(200, b'{"ok":true}', "application/json")
            return
        self._send(404, b"not found", "text/plain; charset=utf-8")

    def do_POST(self):  # noqa: N802
        if self.path != "/matte":
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            self._send(400, "empty body".encode(), "text/plain; charset=utf-8")
            return
        if length > MAX_BODY_BYTES:
            self._send(413, "image too large".encode(), "text/plain; charset=utf-8")
            return
        raw = self.rfile.read(length)
        try:
            png = matte_png(raw)
        except ValueError as error:
            self._send(400, str(error).encode("utf-8"), "text/plain; charset=utf-8")
            return
        except Exception as error:  # noqa: BLE001
            log.exception("matte failed")
            self._send(500, f"matte failed: {error}".encode("utf-8"), "text/plain; charset=utf-8")
            return
        self._send(200, png, "image/png")


def main() -> None:
    # 启动时加载模型，避免第一个请求等模型初始化；加载失败就让容器退出重启，不留半残服务。
    get_session()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log.info("listening on %s:%s", HOST, PORT)
    server.serve_forever()


if __name__ == "__main__":
    main()