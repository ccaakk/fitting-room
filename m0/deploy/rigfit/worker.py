"""试衣间内部 2.5D 拆层服务：POST /auto-fit 收 JSON（底图/几何锚点/表情图 base64），返回部件贴图和 rig 描述。

只在 Docker 内部网络（compose 服务名 rigfit）使用，不对公网开放，不做鉴权。
纯 CPU 的 OpenCV/Pillow 处理，不调用任何外部 AI 接口，也不产生按次费用；请求串行执行。
"""

from __future__ import annotations

import base64
import binascii
import json
import logging
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from rigfit import FitError, build_rig

HOST = os.environ.get("RIGFIT_HOST", "0.0.0.0")
PORT = int(os.environ.get("RIGFIT_PORT", "8791"))
MAX_BODY_BYTES = 24 * 1024 * 1024

logging.basicConfig(level=logging.INFO, format="[rigfit] %(message)s")
log = logging.getLogger("rigfit")

_fit_lock = threading.Lock()


def _decode_b64(value: object, what: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise FitError(f"缺少{what}", 400)
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as error:
        raise FitError(f"{what}不是有效的 base64", 400) from error


def handle_auto_fit(payload: object) -> dict:
    if not isinstance(payload, dict):
        raise FitError("请求体必须是 JSON 对象", 400)
    if payload.get("v") != 1:
        raise FitError("不支持的协议版本", 400)
    skin = payload.get("skin")
    if not isinstance(skin, dict) or not str(skin.get("id", "")).strip():
        raise FitError("缺少 skin.id", 400)
    plate_png = _decode_b64(payload.get("rigPlatePngBase64"), "rigPlatePngBase64")
    geometry = payload.get("geometry")
    if not isinstance(geometry, dict):
        raise FitError("缺少 geometry", 400)
    raw_expressions = payload.get("expressions", [])
    if not isinstance(raw_expressions, list):
        raise FitError("expressions 必须是数组", 400)
    expressions: list[tuple[str, bytes]] = []
    for entry in raw_expressions:
        if not isinstance(entry, dict):
            raise FitError("expressions 条目必须是对象", 400)
        name = str(entry.get("name", "")).strip()
        if not name:
            continue
        try:
            png = _decode_b64(entry.get("pngBase64"), f"表情 {name}")
        except FitError:
            png = b""  # 表情图缺失/损坏不致命，交给核心记录进 report
        expressions.append((name, png))

    with _fit_lock:
        result = build_rig(
            skin_id=str(skin["id"]).strip(),
            skin_name=str(skin.get("name") or skin["id"]).strip(),
            plate_png=plate_png,
            geometry=geometry,
            expressions=expressions,
            canvas=payload.get("canvas") if isinstance(payload.get("canvas"), dict) else None,
            window=payload.get("window") if isinstance(payload.get("window"), dict) else None,
        )

    files = {name: base64.b64encode(raw).decode("ascii") for name, raw in result["files"].items()}
    return {
        "v": 1,
        "rig": result["rig"],
        "template": result["template"],
        "files": files,
        "layout": result["layout"],
        "report": result["report"],
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "fitting-rigfit/1"

    def log_message(self, fmt, *args):  # 压掉逐请求访问日志的默认输出格式
        log.info("%s %s", self.address_string(), fmt % args)

    def _send(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, body: dict) -> None:
        self._send(status, json.dumps(body, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def do_GET(self):  # noqa: N802
        if self.path == "/healthz":
            self._send(200, b'{"ok":true}', "application/json")
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        if self.path != "/auto-fit":
            self._send_json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            self._send_json(400, {"error": "empty body"})
            return
        if length > MAX_BODY_BYTES:
            self._send_json(413, {"error": "request too large"})
            return
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(400, {"error": "body is not valid JSON"})
            return
        try:
            result = handle_auto_fit(payload)
        except FitError as error:
            self._send_json(error.status, {"error": str(error)})
            return
        except Exception as error:  # noqa: BLE001
            log.exception("auto-fit failed")
            self._send_json(500, {"error": "auto-fit failed"})
            return
        self._send_json(200, result)


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log.info("listening on %s:%s", HOST, PORT)
    server.serve_forever()


if __name__ == "__main__":
    main()
