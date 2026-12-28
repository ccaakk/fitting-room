"""rigfit worker 路由/错误映射与共享模板一致性测试（不需要 OpenCV）。"""

from __future__ import annotations

import base64
import json
import sys
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent  # deploy/rigfit
M0 = ROOT.parent.parent  # m0
sys.path.insert(0, str(ROOT))

import worker  # noqa: E402
from rigfit import FitError  # noqa: E402
from rigfit import build as rig_build  # noqa: E402


class _Server:
    def __init__(self):
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), worker.Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def request(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            raw = response.read()
            return response.status, raw
        finally:
            conn.close()


def _valid_payload() -> dict:
    return {
        "v": 1,
        "skin": {"id": "pet-rig-1", "name": "测试皮肤"},
        "canvas": {"w": 480, "h": 640, "baseline_y": 600},
        "window": {"w": 240, "h": 320},
        "rigPlatePngBase64": base64.b64encode(b"plate-bytes").decode(),
        "geometry": {"garmentType": "dress", "bodyBox": {"left": 0.2, "top": 0.03, "right": 0.8, "bottom": 0.97}},
        "expressions": [{"name": "smile", "pngBase64": base64.b64encode(b"smile-bytes").decode()}],
    }


def _stub_result(**overrides) -> dict:
    result = {
        "v": 1,
        "rig": {"textures": {"body": "body.png"}, "pivots": {"root": [240, 600]}, "face": {}},
        "template": {"version": 1, "name": "front-fullbody-v1"},
        "files": {"body.png": b"\x89PNG-body", "idle_0.png": b"\x89PNG-idle", "mini.png": b"\x89PNG-mini"},
        "layout": {"head_box": [70, 10, 170, 90], "mouth_point": [120, 80]},
        "report": {"garmentType": "dress", "expressionsAccepted": ["smile"], "expressionsRejected": []},
    }
    result.update(overrides)
    return result


class WorkerRouteTests(unittest.TestCase):
    def test_healthz(self):
        with _Server() as server:
            status, raw = server.request("GET", "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw), {"ok": True})

    def test_unknown_paths_404(self):
        with _Server() as server:
            self.assertEqual(server.request("GET", "/nope")[0], 404)
            self.assertEqual(server.request("POST", "/nope", b"{}")[0], 404)

    def test_malformed_json_400(self):
        with _Server() as server:
            status, raw = server.request("POST", "/auto-fit", b"{not json")
        self.assertEqual(status, 400)
        self.assertIn("JSON", json.loads(raw)["error"])

    def test_empty_body_400(self):
        with _Server() as server:
            status, _ = server.request("POST", "/auto-fit", b"")
        self.assertEqual(status, 400)

    def test_too_large_413(self):
        with _Server() as server:
            conn = HTTPConnection("127.0.0.1", server.port, timeout=10)
            try:
                conn.putrequest("POST", "/auto-fit")
                conn.putheader("Content-Length", str(worker.MAX_BODY_BYTES + 1))
                conn.endheaders()
                response = conn.getresponse()
                self.assertEqual(response.status, 413)
                response.read()
            finally:
                conn.close()

    def test_missing_fields_400(self):
        cases = [
            [],
            {"v": 2, "skin": {"id": "x"}, "rigPlatePngBase64": "AA==", "geometry": {}},
            {"v": 1, "skin": {}, "rigPlatePngBase64": "AA==", "geometry": {}},
            {"v": 1, "skin": {"id": "x"}, "geometry": {}},
            {"v": 1, "skin": {"id": "x"}, "rigPlatePngBase64": "AA=="},
            {"v": 1, "skin": {"id": "x"}, "rigPlatePngBase64": "!!notbase64", "geometry": {}},
            {"v": 1, "skin": {"id": "x"}, "rigPlatePngBase64": "AA==", "geometry": {}, "expressions": {}},
        ]
        with _Server() as server:
            for payload in cases:
                status, raw = server.request("POST", "/auto-fit", json.dumps(payload).encode())
                self.assertEqual(status, 400, payload)
                self.assertIn("error", json.loads(raw))

    def test_auto_fit_encodes_files(self):
        calls = []

        def fake_build(**kwargs):
            calls.append(kwargs)
            return _stub_result()

        with mock.patch.object(worker, "build_rig", side_effect=fake_build):
            with _Server() as server:
                status, raw = server.request("POST", "/auto-fit", json.dumps(_valid_payload()).encode())
        self.assertEqual(status, 200)
        body = json.loads(raw)
        self.assertEqual(sorted(body["files"].keys()), ["body.png", "idle_0.png", "mini.png"])
        self.assertEqual(base64.b64decode(body["files"]["body.png"]), b"\x89PNG-body")
        self.assertEqual(body["layout"]["head_box"], [70, 10, 170, 90])
        self.assertEqual(body["template"]["version"], 1)
        self.assertEqual(len(calls), 1)
        kwargs = calls[0]
        self.assertEqual(kwargs["skin_id"], "pet-rig-1")
        self.assertEqual(kwargs["plate_png"], b"plate-bytes")
        self.assertEqual(kwargs["expressions"], [("smile", b"smile-bytes")])
        self.assertEqual(kwargs["canvas"], {"w": 480, "h": 640, "baseline_y": 600})
        self.assertEqual(kwargs["window"], {"w": 240, "h": 320})

    def test_bad_expression_base64_is_dropped_not_fatal(self):
        calls = []

        def fake_build(**kwargs):
            calls.append(kwargs)
            return _stub_result()

        payload = _valid_payload()
        payload["expressions"] = [
            {"name": "smile", "pngBase64": "!!bad"},
            {"name": "", "pngBase64": "AA=="},
            {"name": "surprised", "pngBase64": base64.b64encode(b"ok").decode()},
        ]
        with mock.patch.object(worker, "build_rig", side_effect=fake_build):
            with _Server() as server:
                status, raw = server.request("POST", "/auto-fit", json.dumps(payload).encode())
        self.assertEqual(status, 200)
        self.assertEqual(calls[0]["expressions"], [("smile", b""), ("surprised", b"ok")])

    def test_fit_error_maps_status(self):
        with mock.patch.object(worker, "build_rig", side_effect=FitError("坏图片", 422)):
            with _Server() as server:
                status, raw = server.request("POST", "/auto-fit", json.dumps(_valid_payload()).encode())
        self.assertEqual(status, 422)
        self.assertEqual(json.loads(raw), {"error": "坏图片"})

    def test_unexpected_error_does_not_leak_details(self):
        with mock.patch.object(worker, "build_rig", side_effect=RuntimeError("secret /data/path")):
            with _Server() as server:
                status, raw = server.request("POST", "/auto-fit", json.dumps(_valid_payload()).encode())
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(raw), {"error": "auto-fit failed"})
        self.assertNotIn(b"secret", raw)


class TemplateTests(unittest.TestCase):
    def test_shared_template_matches_prototype_copy(self):
        prod = ROOT / "rigfit" / "template.json"
        proto = M0 / "scripts" / "pet" / "rig-spike" / "pet-rig-template" / "template.json"
        self.assertEqual(json.loads(prod.read_text(encoding="utf-8")), json.loads(proto.read_text(encoding="utf-8")))

    def test_template_shape(self):
        doc = json.loads((ROOT / "rigfit" / "template.json").read_text(encoding="utf-8"))
        self.assertEqual(doc["version"], 1)
        self.assertEqual(doc["canvas"]["w"], 480)
        self.assertEqual(doc["canvas"]["h"], 640)
        self.assertEqual(doc["canvas"]["baseline_y"], 600)
        self.assertEqual(doc["canvas"]["window"], {"w": 240, "h": 320})
        for action in ("idle", "waving", "jumping", "click", "run_left", "run_right"):
            self.assertIn(action, doc["actions"])
            self.assertTrue(doc["actions"][action]["loop"] is (action in ("idle", "run_left", "run_right")))
            self.assertGreater(doc["actions"][action]["duration"], 0)
            self.assertTrue(doc["actions"][action]["tracks"])

    def test_layout_conversion_matches_production_formula(self):
        # 与 src/pet/frame.ts canvasBoxToWindow 一致：480x640 画布上的 bbox 映射到 240x320 窗口。
        box = (60, 40, 420, 600)
        head = rig_build._canvas_box_to_window(box, 240, 320)
        # w=180, h=280 → x0=30, y0=20 → [30+10.8→41, 20+5.6→26, 30+169.2→199, 20+140→160]
        self.assertEqual(head, [41, 26, 199, 160])

    def test_invalid_inputs_raise_fit_error(self):
        with self.assertRaises(FitError) as ctx:
            rig_build.build_rig(skin_id="pet-1", skin_name="x", plate_png=b"not-an-image", geometry={}, expressions=[])
        self.assertEqual(ctx.exception.status, 400)
        with self.assertRaises(FitError) as ctx:
            rig_build.build_rig(
                skin_id="pet-1", skin_name="x", plate_png=b"x", geometry={}, expressions=[],
                canvas={"w": 100, "h": 100},
            )
        self.assertEqual(ctx.exception.status, 400)


class ContractFixtureTests(unittest.TestCase):
    """TS 与 Python 共用的请求/响应夹具：字段形状与共享模板保持一致。"""

    def _fixture(self) -> dict:
        path = M0 / "tests" / "fixtures" / "pet-rig-worker-contract.json"
        return json.loads(path.read_text(encoding="utf-8"))

    def test_request_fixture_matches_worker_inputs(self):
        fixture = self._fixture()
        req = fixture["request"]
        self.assertEqual(req["v"], 1)
        self.assertEqual(req["canvas"], {"w": 480, "h": 640, "baseline_y": 600})
        self.assertEqual(req["window"], {"w": 240, "h": 320})
        self.assertTrue(base64.b64decode(req["rigPlatePngBase64"]))
        self.assertIn("bodyBox", req["geometry"])
        self.assertTrue(req["expressions"])
        self.assertEqual(req["expressions"][0]["name"], "smile")
        self.assertTrue(base64.b64decode(req["expressions"][0]["pngBase64"]))

    def test_response_fixture_matches_shared_template_and_flat_files(self):
        fixture = self._fixture()
        resp = fixture["response"]
        template = json.loads((ROOT / "rigfit" / "template.json").read_text(encoding="utf-8"))
        self.assertEqual(resp["v"], 1)
        self.assertEqual(resp["template_name"], template["name"])
        self.assertEqual(resp["rig"]["textures"]["head"], "head.png")
        self.assertIn("smile", resp["rig"]["expressions"])
        self.assertIn("head_box", resp["layout"])
        for name, encoded in resp["files"].items():
            self.assertRegex(name, r"^[a-z0-9_]+\.png$")
            self.assertTrue(base64.b64decode(encoded), name)
        for required in ("idle_0.png", "mini.png"):
            self.assertIn(required, resp["files"])


if __name__ == "__main__":
    unittest.main()
