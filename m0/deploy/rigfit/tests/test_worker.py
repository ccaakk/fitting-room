"""rigfit worker 路由/错误映射与共享模板一致性测试（不需要 OpenCV）。"""

from __future__ import annotations

import base64
import json
import sys
import threading
import unittest

import numpy as np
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


class SplitQualityTests(unittest.TestCase):
    def test_fill_interior_holes_fills_only_enclosed_gaps(self):
        from rigfit.image_ops import fill_interior_holes
        mask = np.zeros((40, 40), np.uint8)
        mask[8:32, 8:32] = 255
        mask[16:24, 16:24] = 0
        mask[12:20, 32:40] = 0  # 与右侧外部连通的缺口
        filled = fill_interior_holes(mask)
        self.assertEqual(int(filled[20, 20]), 255)
        self.assertEqual(int(filled[16, 34]), 0)

    def test_trim_floor_shadow_removes_grey_floor_but_keeps_white_shoes(self):
        from rigfit.image_ops import trim_floor_shadow
        h, w = 120, 100
        rgb = np.full((h, w, 3), 230, np.uint8)
        alpha = np.zeros((h, w), np.uint8)
        rgb[10:100, 40:55] = (245, 245, 245)
        alpha[10:100, 40:55] = 255
        rgb[96:106, 20:80] = (205, 205, 205)
        alpha[96:106, 20:80] = 255
        removed = trim_floor_shadow(rgb, alpha)
        self.assertGreater(removed, 100)
        self.assertEqual(int(alpha[100, 30]), 0)
        self.assertEqual(int(alpha[50, 48]), 255)

    def test_assess_arm_rejects_sparse_or_tiny_lower_arm(self):
        from rigfit.quality import assess_arm
        alpha = np.full((200, 200), 255, np.uint8)
        body_px = int((alpha > 0).sum())
        upper = np.zeros((200, 200), np.uint8)
        upper[20:80, 20:60] = 255
        lower_sparse = np.zeros((200, 200), np.uint8)
        for i in range(40):
            lower_sparse[90 + i, 20 + i] = 255
            lower_sparse[90 + i, 21 + i] = 255
            lower_sparse[90 + i, 22 + i] = 255
        bad = assess_arm("r", upper, lower_sparse, alpha, body_px)
        self.assertFalse(bad["accepted"])
        self.assertTrue(any("稀疏" in r or "过短" in r for r in bad["reasons"]))
        lower_tiny = np.zeros((200, 200), np.uint8)
        lower_tiny[90:96, 20:30] = 255
        tiny = assess_arm("l", upper, lower_tiny, alpha, body_px)
        self.assertFalse(tiny["accepted"])
        lower_ok = np.zeros((200, 200), np.uint8)
        lower_ok[90:140, 22:62] = 255
        good = assess_arm("l", upper, lower_ok, alpha, body_px)
        self.assertTrue(good["accepted"], good)

    def test_assess_skirt_rejects_long_robe_and_accepts_short_skirt(self):
        from rigfit.quality import assess_skirt

        class A:
            body_box = (20.0, 10.0, 180.0, 290.0)
            waist = (100.0, 120.0)
            hem_l = (50.0, 180.0)
            hem_r = (150.0, 180.0)

        alpha = np.zeros((300, 200), np.uint8)
        alpha[60:290, 60:140] = 255
        sil = np.zeros((300, 200), np.uint8)
        sil[115:185, 50:150] = 255
        robe = assess_skirt(A(), alpha, sil, 1.0)
        self.assertFalse(robe["accepted"])
        self.assertTrue(any("大面积衣物" in r for r in robe["reasons"]))

        short_alpha = np.zeros((300, 200), np.uint8)
        short_alpha[60:200, 50:150] = 255
        short_alpha[200:290, 80:120] = 255
        short = assess_skirt(A(), short_alpha, sil, 1.0)
        self.assertTrue(short["accepted"], short)

    def test_skirt_split_masks_curved_with_full_overlap(self):
        from rigfit.quality import skirt_split_masks
        full = np.zeros((120, 160, 4), np.uint8)
        full[20:100, 30:130] = (200, 200, 200, 255)
        upper, lower = skirt_split_masks(full[..., 3], 60, overlap=6, bulge=8)
        self.assertEqual(int(upper[60, 80]), 255)
        self.assertEqual(int(lower[60, 80]), 0)
        self.assertEqual(int(upper[68, 80]), 255)
        self.assertEqual(int(lower[68, 80]), 255)
        self.assertEqual(int(upper[70, 80]), 255)
        self.assertEqual(int(upper[70, 32]), 0)
        self.assertEqual(int(upper[90, 80]), 0)

    def test_expression_alignment_rejects_identical_and_accepts_changed_face(self):
        from rigfit.expressions import check_expression_alignment
        base = np.full((200, 200, 3), 120, np.uint8)
        face = (70.0, 60.0, 130.0, 120.0)
        same = check_expression_alignment(base, base.copy(), face)
        self.assertFalse(same["accepted"])
        self.assertTrue(any("变化太小" in r for r in same["reasons"]))
        variant = base.copy()
        variant[75:115, 80:120] = (230, 60, 60)
        changed = check_expression_alignment(base, variant, face)
        self.assertTrue(changed["accepted"], changed)
        self.assertGreater(changed["insideChangedFraction"], 0.02)


class BuildIntegrationTests(unittest.TestCase):
    def _plate(self) -> tuple[bytes, dict]:
        import cv2
        W, H = 768, 1152
        img = np.full((H, W, 3), 210, np.uint8)

        def poly(points, color):
            cv2.fillPoly(img, [np.array(points, np.int32)], color)

        poly([(300, 250), (240, 980), (620, 980), (468, 250)], (244, 244, 244))
        poly([(150, 330), (130, 960), (300, 1000), (330, 330)], (240, 240, 245))
        poly([(618, 330), (640, 960), (470, 1000), (438, 330)], (240, 240, 245))
        poly([(300, 250), (330, 480), (438, 480), (468, 250)], (40, 50, 90))
        poly([(330, 470), (438, 470), (450, 700), (384, 760), (318, 700)], (250, 250, 250))
        poly([(350, 760), (418, 760), (430, 980), (340, 980)], (225, 190, 165))
        poly([(170, 330), (250, 330), (230, 720), (150, 720)], (238, 220, 205))
        poly([(518, 330), (598, 330), (618, 720), (538, 720)], (238, 220, 205))
        cv2.rectangle(img, (360, 220), (408, 270), (225, 190, 165), -1)
        cv2.ellipse(img, (384, 170), (62, 78), 0, 0, 360, (232, 198, 172), -1)
        cv2.ellipse(img, (384, 135), (66, 45), 0, 180, 360, (180, 185, 195), -1)
        cv2.ellipse(img, (362, 170), (8, 5), 0, 0, 360, (40, 30, 25), -1)
        cv2.ellipse(img, (406, 170), (8, 5), 0, 0, 360, (40, 30, 25), -1)
        cv2.ellipse(img, (384, 205), (12, 4), 0, 0, 360, (190, 100, 100), -1)
        poly([(250, 1000), (520, 1000), (600, 1050), (220, 1050)], (185, 185, 185))
        img = cv2.resize(img, (W // 2, H // 2), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".png", cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
        self.assertTrue(ok)
        geometry = {
            "garmentType": "dress",
            "bodyBox": {"left": 0.16, "top": 0.07, "right": 0.84, "bottom": 0.94},
            "headBox": {"left": 0.40, "top": 0.08, "right": 0.60, "bottom": 0.23},
            "faceBox": {"left": 0.43, "top": 0.10, "right": 0.57, "bottom": 0.20},
            "legsBox": {"left": 0.44, "top": 0.66, "right": 0.56, "bottom": 0.90},
            "eyeLeft": {"x": 362 / W, "y": 170 / H, "r": 0.015},
            "eyeRight": {"x": 406 / W, "y": 170 / H, "r": 0.015},
            "neck": [384 / W, 235 / H],
            "shoulderL": [270 / W, 300 / H], "shoulderR": [498 / W, 300 / H],
            "elbowL": [200 / W, 500 / H], "elbowR": [568 / W, 500 / H],
            "wristL": [180 / W, 680 / H], "wristR": [588 / W, 680 / H],
            "hipL": [320 / W, 490 / H], "hipR": [448 / W, 490 / H],
            "waist": [384 / W, 480 / H],
            "hemL": [300 / W, 760 / H], "hemR": [468 / W, 760 / H],
        }
        return buf.tobytes(), geometry

    def test_build_rig_long_robe_falls_back_without_broken_layers(self):
        from io import BytesIO
        from PIL import Image
        from rigfit.image_ops import fill_interior_holes
        png, geometry = self._plate()
        result = rig_build.build_rig(
            skin_id="pet-long-robe", skin_name="长袍", plate_png=png,
            geometry=geometry, expressions=[],
        )
        self.assertEqual(result["v"], 1)
        files = result["files"]
        for required in ("body.png", "head.png", "eye_l.png", "eye_r.png",
                         "idle_0.png", "mini.png"):
            self.assertIn(required, files)
        for part, name in result["rig"]["textures"].items():
            self.assertIn(name, files, part)
        split = result["report"]["split"]
        self.assertIn("arms", split)
        self.assertFalse(split["skirt"]["accepted"])
        self.assertTrue(split["skirt"]["reasons"])
        body = Image.open(BytesIO(files["body.png"]))
        alpha = np.array(body.getchannel("A"))
        filled = fill_interior_holes(alpha)
        self.assertEqual(int((filled > 0).sum() - (alpha > 0).sum()), int(((filled > 0) & (alpha == 0)).sum()))
        self.assertGreater(int((alpha >= 128).sum()), 0)
        gold = Image.open(BytesIO(files["idle_0.png"])).getchannel("A")
        self.assertGreater(int((np.array(gold) >= 128).sum()), 0)


if __name__ == "__main__":
    unittest.main()
