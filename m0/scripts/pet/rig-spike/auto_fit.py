#!/usr/bin/env python3
"""Phase 1 自动拆层：读 phase1 生图运行目录 + 视觉几何锚点，自动产出 2.5D 模板皮肤。

不写任何按图手工多边形：
- 人物 alpha 仍只做一次 GrabCut（复用 build_assets 的 character_alpha + bleed_edge）；
- 头/发、双臂、裙身/下摆全部由视觉锚点 + alpha + 图像处理推导；
- 眼睛中心在视觉粗定位后用局部暗像素质心修正；
- 表情变体按 faceBox 外的像素差做对齐检查，通过后生成 expr/ 贴图写进 rig.json；
- 输出 assets/<skin>/（贴图 + rig.json + expr/）、skins.json 合并条目、debug 叠图和 auto_fit_report.json。

用法（在 m0/ 下）：python scripts/pet/rig-spike/auto_fit.py [--run phase1/latest.json] [--skin ai-dress]
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

# 复用 Phase 0 的抠图/变换/裙下填充工具（同目录模块）。
from build_assets import (
    CANVAS_H,
    CANVAS_W,
    TEMPLATE_REL,
    Transform,
    bleed_edge,
    build_under_skirt,
    character_alpha,
    crop_mask,
    feather,
    robust_polyfit,
    save_png,
    warp_to_canvas,
)

ROOT = Path(__file__).resolve().parents[3]
PHASE1_DIR = ROOT / "scripts" / "pet" / "rig-spike" / "phase1"
ASSETS_DIR = ROOT / "scripts" / "pet" / "rig-spike" / "assets"
DEBUG_DIR = ROOT / "scripts" / "pet" / "rig-spike" / "debug"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", default=str(PHASE1_DIR / "latest.json"), help="latest.json 或 run-* 目录")
    parser.add_argument("--skin", default="ai-dress", help="输出皮肤 id")
    parser.add_argument("--name", default="", help="皮肤显示名，默认按服装类型取名")
    return parser.parse_args()


def load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def rel(path: Path) -> str:
    return path.resolve().relative_to(ROOT.resolve()).as_posix()


def resolve_run(raw: str) -> tuple[Path, Path | None]:
    """返回 (run_dir, latest.json 路径或 None)。raw 可以是 latest.json 文件或 run 目录。"""
    path = Path(raw)
    if not path.is_absolute():
        path = ROOT / path
    if path.is_dir():
        return path, None
    latest = load_json(path)
    run_dir = Path(latest["runDir"])
    if not run_dir.is_absolute():
        run_dir = ROOT / run_dir
    return run_dir, path


# ---------------------------------------------------------------------------
# 几何锚点（归一化 → 源图像素）
# ---------------------------------------------------------------------------

class Anchors:
    def __init__(self, geometry: dict, w: int, h: int):
        self.w = w
        self.h = h
        self._geometry = geometry
        self.garment = str(geometry.get("garmentType", "unknown")).lower()

        def box(name: str, default: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
            """default 用归一化坐标；返回像素坐标。"""
            value = geometry.get(name)
            if not isinstance(value, dict):
                return (default[0] * w, default[1] * h, default[2] * w, default[3] * h)
            return (
                float(value.get("left", default[0])) * w,
                float(value.get("top", default[1])) * h,
                float(value.get("right", default[2])) * w,
                float(value.get("bottom", default[3])) * h,
            )

        def pt(name: str, default: tuple[float, float]) -> tuple[float, float]:
            value = geometry.get(name)
            if not isinstance(value, (list, tuple)) or len(value) < 2:
                return default[0] * w, default[1] * h
            return float(value[0]) * w, float(value[1]) * h

        bl, bt, br, bb = box("bodyBox", (0.2, 0.03, 0.8, 0.97))
        self.body_box = (bl, bt, br, bb)
        bw, bh = br - bl, bb - bt
        self.head_box = box("headBox", (bl + bw * 0.28, bt, br - bw * 0.28, bt + bh * 0.22))
        hl, ht, hr, hb = self.head_box
        hw, hh = hr - hl, hb - ht
        self.face_box = box("faceBox", (
            (hl + hr) / 2 - hw * 0.32,
            ht + hh * 0.2,
            (hl + hr) / 2 + hw * 0.32,
            hb - hh * 0.08,
        ))
        fl, ft, fr, fb = self.face_box
        fw, fh = fr - fl, fb - ft
        self.legs_box = box("legsBox", (
            (bl + br) / 2 - bw * 0.25,
            bt + bh * 0.7,
            (bl + br) / 2 + bw * 0.25,
            bb,
        ))

        body_cx = (bl + br) / 2
        face_cx = (fl + fr) / 2
        self.eye_l_guess = self._eye("eyeLeft", face_cx - fw * 0.2, ft + fh * 0.38, fw * 0.09)
        self.eye_r_guess = self._eye("eyeRight", face_cx + fw * 0.2, ft + fh * 0.38, fw * 0.09)
        self.neck = pt("neck", (face_cx / w, (fb + (hb - fb) * 0.7) / h))
        self.shoulder_l = pt("shoulderL", ((bl + bw * 0.24) / w, (bt + bh * 0.24) / h))
        self.shoulder_r = pt("shoulderR", ((br - bw * 0.24) / w, (bt + bh * 0.24) / h))
        self.elbow_l = pt("elbowL", ((bl + bw * 0.08) / w, (bt + bh * 0.38) / h))
        self.elbow_r = pt("elbowR", ((br - bw * 0.08) / w, (bt + bh * 0.38) / h))
        self.wrist_l = pt("wristL", ((bl + bw * 0.08) / w, (bt + bh * 0.52) / h))
        self.wrist_r = pt("wristR", ((br - bw * 0.08) / w, (bt + bh * 0.52) / h))
        self.hip_l = pt("hipL", ((body_cx - bw * 0.17) / w, (bt + bh * 0.55) / h))
        self.hip_r = pt("hipR", ((body_cx + bw * 0.17) / w, (bt + bh * 0.55) / h))
        self.waist = pt("waist", (body_cx / w, (bt + bh * 0.36) / h))
        self.hem_l = pt("hemL", ((bl + bw * 0.1) / w, (bt + bh * 0.68) / h))
        self.hem_r = pt("hemR", ((br - bw * 0.1) / w, (bt + bh * 0.68) / h))
        self.has_skirt = self.garment in ("dress", "skirt")

    def _eye(self, name: str, default_x: float, default_y: float, default_r: float) -> dict:
        value = self._geometry.get(name)
        if not isinstance(value, dict):
            return {"cx": default_x, "cy": default_y, "r": default_r}
        return {
            "cx": float(value.get("x", default_x / self.w)) * self.w,
            "cy": float(value.get("y", default_y / self.h)) * self.h,
            "r": max(4.0, float(value.get("r", default_r / self.w)) * self.w),
        }


Pt = tuple[float, float]


def seg_distance(xx: np.ndarray, yy: np.ndarray, a: Pt, b: Pt) -> np.ndarray:
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    denom = max(1e-6, dx * dx + dy * dy)
    t = np.clip(((xx - a[0]) * dx + (yy - a[1]) * dy) / denom, 0.0, 1.0)
    px = a[0] + t * dx
    py = a[1] + t * dy
    return np.hypot(xx - px, yy - py)


def row_run_width(alpha: np.ndarray, y: float, cx: float) -> float | None:
    """在 alpha 的第 y 行里，取离 cx 最近的那段前景连通宽度；用来估计手臂实际粗细。"""
    h, w = alpha.shape
    iy = int(round(max(0, min(h - 1, y))))
    row = alpha[iy] > 12
    xs = np.where(row)[0]
    if xs.size == 0:
        return None
    breaks = np.where(np.diff(xs) > 1)[0]
    starts = np.r_[0, breaks + 1]
    ends = np.r_[breaks, xs.size - 1]
    best = None
    best_d = 1e9
    for s, e in zip(starts, ends):
        a, b = float(xs[s]), float(xs[e])
        d = 0.0 if a <= cx <= b else min(abs(cx - a), abs(cx - b))
        width = b - a + 1
        if d < best_d and width <= 0.2 * w:
            best_d = d
            best = width
    return best


def clear_arm_background_gaps(alpha: np.ndarray, rgb: np.ndarray, y0: float, y1: float) -> int:
    """GrabCut 常把手臂和躯干之间的窄缝背景并进前景；按逐行背景色清掉与外部连通的背景像素。"""
    h, w = alpha.shape
    margin = max(8, int(0.015 * w))
    border = np.concatenate([rgb[:, :margin], rgb[:, -margin:]], axis=1)
    row_bg = np.median(border, axis=1)
    diff = rgb.astype(np.float32) - row_bg[:, None, :]
    dist = np.linalg.norm(diff, axis=2)
    chroma = rgb.max(axis=2).astype(np.float32) - rgb.min(axis=2).astype(np.float32)
    bright = rgb.mean(axis=2)
    zone = np.zeros((h, w), dtype=bool)
    zone[max(0, int(y0)):min(h, int(y1)), :] = True
    bg_like = zone & (alpha > 0) & (dist < 24) & (chroma < 10) & (bright > 140)
    # 只在 zone 里对背景色像素做连通域，与 alpha=0 的外部背景相邻的连通块就是要清掉的缝隙。
    free = (alpha == 0).astype(np.uint8)
    adjacent = cv2.dilate(free, np.ones((3, 3), np.uint8)) > 0
    n, labels = cv2.connectedComponents(bg_like.astype(np.uint8), connectivity=4)
    if n <= 1:
        return 0
    seed_labels = set(np.unique(labels[bg_like & adjacent]).tolist())
    seed_labels.discard(0)
    if not seed_labels:
        return 0
    clear = np.isin(labels, list(seed_labels))
    # 缝隙两侧还有一圈和背景混色的抗锯齿像素，向外多清 2px，避免留下浅色细边。
    clear = (cv2.dilate(clear.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0) & zone
    count = int(clear.sum())
    alpha[clear] = 0
    return count


def build_arm_mask(
    alpha: np.ndarray,
    xx: np.ndarray,
    yy: np.ndarray,
    shoulder: Pt,
    elbow: Pt,
    wrist: Pt,
    half: float,
    side: str,
    torso_x: tuple[np.ndarray, np.ndarray],
    hand_len: float,
) -> np.ndarray:
    """肩→肘→腕→手心 走廊 ∩ alpha，并扣掉躯干/裙身中轴区域，得到整条手臂。"""
    ax, ay = wrist[0] - elbow[0], wrist[1] - elbow[1]
    norm = math.hypot(ax, ay) or 1.0
    hand = (wrist[0] + ax / norm * hand_len * 0.45, wrist[1] + ay / norm * hand_len)
    d_upper = seg_distance(xx, yy, shoulder, elbow)
    d_lower = seg_distance(xx, yy, elbow, wrist)
    d_hand = seg_distance(xx, yy, wrist, hand)
    corridor = (d_upper <= half * 1.18) | (d_lower <= half) | (d_hand <= half * 1.18)
    xl, xr = torso_x
    xl = np.asarray(xl, dtype=np.float32)[:, None]
    xr = np.asarray(xr, dtype=np.float32)[:, None]
    outside_torso = (xx < xl) if side == "l" else (xx > xr)
    return (corridor & outside_torso & (alpha > 0)).astype(np.uint8) * 255


def keep_largest_component(mask: np.ndarray, near: Pt | None = None) -> np.ndarray:
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    if n <= 1:
        return mask
    if near is None:
        biggest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        return ((labels == biggest) * 255).astype(np.uint8)
    lx, ly = near
    best_id = None
    best_d = 1e9
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] < 40:
            continue
        ys, xs = np.where(labels == i)
        d = float(np.min(np.hypot(xs - lx, ys - ly)))
        if d < best_d:
            best_d = d
            best_id = i
    if best_id is None:
        return mask
    return ((labels == best_id) * 255).astype(np.uint8)


def torso_boundaries(anchors: Anchors, height: int, half: float) -> tuple[np.ndarray, np.ndarray, int, int]:
    """躯干/裙身左右边界（随 y 线性变化），返回 (x_left(y), x_right(y), y_bottom, y_waist)。"""
    cx = (anchors.body_box[0] + anchors.body_box[2]) / 2
    bw = anchors.body_box[2] - anchors.body_box[0]
    y_shoulder = (anchors.shoulder_l[1] + anchors.shoulder_r[1]) / 2
    if anchors.has_skirt:
        y_waist = anchors.waist[1]
        y_bottom = max(anchors.hem_l[1], anchors.hem_r[1])
        xl0 = anchors.shoulder_l[0] + 0.5 * half
        xl1 = anchors.hip_l[0] + 0.1 * half
        xl2 = anchors.hem_l[0] + 0.02 * bw
        xr0 = anchors.shoulder_r[0] - 0.5 * half
        xr1 = anchors.hip_r[0] - 0.1 * half
        xr2 = anchors.hem_r[0] - 0.02 * bw
    else:
        y_waist = (anchors.shoulder_l[1] + anchors.hip_l[1]) / 2
        y_bottom = anchors.body_box[3]
        xl0 = anchors.shoulder_l[0] + 0.5 * half
        xl1 = anchors.hip_l[0] + 0.1 * half
        xl2 = cx - 0.17 * bw
        xr0 = anchors.shoulder_r[0] - 0.5 * half
        xr1 = anchors.hip_r[0] - 0.1 * half
        xr2 = cx + 0.17 * bw
    ys = np.arange(height, dtype=np.float32)
    order = [y_shoulder, y_waist, y_bottom]
    if not (order[0] <= order[1] <= order[2]):
        order = sorted(order)
    xl = np.interp(ys, order, [xl0, xl1, xl2])
    xr = np.interp(ys, order, [xr0, xr1, xr2])
    return xl, xr, int(y_bottom), int(y_waist)


# ---------------------------------------------------------------------------
# 眼睛：视觉粗定位 + 暗像素质心修正
# ---------------------------------------------------------------------------

def refine_eye(gray: np.ndarray, guess: dict, min_r: float = 0.0) -> dict:
    h, w = gray.shape
    cx0, cy0 = float(guess["cx"]), float(guess["cy"])
    r0 = float(np.clip(max(float(guess["r"]), min_r), 4.0, 0.024 * w))
    half = int(max(2.0 * r0, 0.022 * w))
    half = min(half, int(0.075 * w))
    x0 = max(0, int(round(cx0)) - half)
    x1 = min(w, int(round(cx0)) + half + 1)
    y0 = max(0, int(round(cy0)) - half)
    y1 = min(h, int(round(cy0)) + half + 1)
    patch = gray[y0:y1, x0:x1].astype(np.float32)
    if patch.size == 0:
        return {"cx": cx0, "cy": cy0, "r": r0, "refined": False, "reason": "empty window"}
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    skin = float(np.median(patch))
    dist = np.hypot(xx - cx0, yy - cy0) / max(r0, 1.0)
    prior = np.exp(-0.5 * (dist / 1.25) ** 2)
    darkness = np.clip(skin - patch - 16.0, 0.0, None)
    weights = darkness * prior
    dark_count = int(((skin - patch) > 26.0).sum())
    if dark_count < 10 or float(weights.sum()) < 1.0:
        return {"cx": cx0, "cy": cy0, "r": r0, "refined": False, "reason": f"too few dark pixels ({dark_count})"}
    cx = float((weights * xx).sum() / weights.sum())
    cy = float((weights * yy).sum() / weights.sum())
    if math.hypot(cx - cx0, cy - cy0) > 1.35 * r0:
        return {
            "cx": cx0, "cy": cy0, "r": r0, "refined": False,
            "reason": f"centroid moved too far ({cx - cx0:.1f},{cy - cy0:.1f})",
        }
    return {
        "cx": cx,
        "cy": cy,
        "r": r0,
        "refined": True,
        "delta": [round(cx - cx0, 1), round(cy - cy0, 1)],
        "darkPixels": dark_count,
    }


def eye_axes(eye: dict) -> tuple[tuple[int, int], tuple[int, int]]:
    center = (int(round(eye["cx"])), int(round(eye["cy"])))
    rx = int(round(eye["r"]))
    ry = int(round(max(3.0, eye["r"] * 0.58)))
    return center, (rx, ry)


def ellipse_mask(shape: tuple[int, int], center: tuple[int, int], axes: tuple[int, int], grow: int = 0) -> np.ndarray:
    mask = np.zeros(shape, np.uint8)
    cv2.ellipse(mask, center, (axes[0] + grow, axes[1] + grow), 0, 0, 360, 255, -1)
    return mask


def build_eye_layer(rgb: np.ndarray, alpha: np.ndarray, center: tuple[int, int], axes: tuple[int, int], transform: Transform) -> Image.Image:
    em = ellipse_mask(alpha.shape, center, axes)
    soft = cv2.GaussianBlur(em, (0, 0), 1.6).astype(np.float32) / 255.0
    eye_alpha = (soft * (alpha.astype(np.float32) / 255.0) * 255.0).clip(0, 255).astype(np.uint8)
    return warp_to_canvas(rgb, eye_alpha, transform)


# ---------------------------------------------------------------------------
# 表情对齐
# ---------------------------------------------------------------------------

def best_translation(base_rgb: np.ndarray, variant_rgb: np.ndarray, outside_mask: np.ndarray, max_full_shift: int = 16) -> tuple[int, int]:
    """在缩小图上粗搜全局平移（±16 源像素），返回 (dx, dy) 全分辨率位移。"""
    scale = 4
    h, w = base_rgb.shape[:2]
    sw, sh = max(1, w // scale), max(1, h // scale)
    g0 = cv2.resize(cv2.cvtColor(base_rgb, cv2.COLOR_RGB2GRAY), (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32)
    g1 = cv2.resize(cv2.cvtColor(variant_rgb, cv2.COLOR_RGB2GRAY), (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32)
    m = cv2.resize(outside_mask.astype(np.float32), (sw, sh), interpolation=cv2.INTER_NEAREST) > 0.5
    if m.sum() < 50:
        return 0, 0
    best = (1e9, 0, 0)
    lim = max(1, max_full_shift // scale)
    for dy in range(-lim, lim + 1):
        for dx in range(-lim, lim + 1):
            shifted = np.roll(np.roll(g1, dy, axis=0), dx, axis=1)
            valid = m.copy()
            if dy > 0:
                valid[:dy, :] = False
            elif dy < 0:
                valid[dy:, :] = False
            if dx > 0:
                valid[:, :dx] = False
            elif dx < 0:
                valid[:, dx:] = False
            if valid.sum() < 50:
                continue
            score = float(np.mean(np.abs(g0[valid] - shifted[valid])))
            if score < best[0]:
                best = (score, dx, dy)
    base_score = float(np.mean(np.abs(g0[m] - g1[m])))
    if best[0] < base_score * 0.88 and (best[1] != 0 or best[2] != 0):
        return best[1] * scale, best[2] * scale
    return 0, 0


def shifted_rgb(rgb: np.ndarray, dx: int, dy: int) -> np.ndarray:
    if dx == 0 and dy == 0:
        return rgb
    h, w = rgb.shape[:2]
    matrix = np.array([[1, 0, dx], [0, 1, dy]], dtype=np.float64)
    return cv2.warpAffine(rgb, matrix, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def check_expression_alignment(base_rgb: np.ndarray, variant_rgb: np.ndarray, face_box: tuple[float, float, float, float]) -> dict:
    h, w = base_rgb.shape[:2]
    fw = face_box[2] - face_box[0]
    fh = face_box[3] - face_box[1]
    x0 = int(max(0, face_box[0] - fw * 0.32))
    x1 = int(min(w, face_box[2] + fw * 0.32))
    y0 = int(max(0, face_box[1] - fh * 0.28))
    y1 = int(min(h, face_box[3] + fh * 0.28))
    face_region = np.zeros((h, w), bool)
    face_region[y0:y1, x0:x1] = True
    outside = ~face_region
    dx, dy = best_translation(base_rgb, variant_rgb, outside)
    aligned = shifted_rgb(variant_rgb, dx, dy)
    diff = np.abs(aligned.astype(np.float32) - base_rgb.astype(np.float32)).max(axis=2)
    outside_mean = float(diff[outside].mean())
    changed_frac = float((diff[outside] > 24.0).mean())
    inside_mean = float(diff[face_region].mean())
    accepted = outside_mean <= 7.0 and changed_frac <= 0.08 and inside_mean >= 1.0
    reasons: list[str] = []
    if outside_mean > 7.0:
        reasons.append(f"表情区之外改动过大（平均差 {outside_mean:.2f}/255）")
    if changed_frac > 0.08:
        reasons.append(f"表情区之外明显改动像素 {changed_frac * 100:.1f}%")
    if inside_mean < 1.0:
        reasons.append(f"表情区几乎没有变化（平均差 {inside_mean:.2f}/255）")
    return {
        "shift": [dx, dy],
        "outsideMeanDiff": round(outside_mean, 3),
        "outsideChangedFraction": round(changed_frac, 4),
        "insideMeanDiff": round(inside_mean, 3),
        "accepted": accepted,
        "reasons": reasons,
        "alignedRgb": aligned,
    }


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def build() -> int:
    args = parse_args()
    run_dir, latest_path = resolve_run(args.run)
    summary_path = run_dir / "summary.json"
    summary = load_json(summary_path)
    selected_file = summary.get("selected", {}).get("file")
    if not selected_file:
        raise SystemExit("summary.json 里没有入选底图")
    selected_path = ROOT / selected_file
    if not selected_path.exists():
        raise SystemExit(f"入选底图不存在：{selected_path}")
    geometry_path = run_dir / "selected" / "geometry.json"
    if not geometry_path.exists():
        raise SystemExit(f"缺少几何锚点：{geometry_path}")
    geometry = load_json(geometry_path)

    bgr = cv2.imread(str(selected_path), cv2.IMREAD_COLOR)
    if bgr is None:
        raise SystemExit(f"读不到入选底图：{selected_path}")
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    # 生成图常见 1664x2496；模板画布只有 480x640，先等比缩到长边 1536（Phase 0 样图尺寸）再做 GrabCut，
    # 锚点是归一化坐标，缩图不影响几何，但能显著缩短抠图和表情对齐耗时。
    if max(rgb.shape[:2]) > 1536:
        scale = 1536.0 / max(rgb.shape[:2])
        rgb = cv2.resize(rgb, (int(round(rgb.shape[1] * scale)), int(round(rgb.shape[0] * scale))), interpolation=cv2.INTER_AREA)
    h, w = rgb.shape[:2]
    anchors = Anchors(geometry, w, h)

    # 1) 人物 alpha：一次 GrabCut + trimap 细化 + 边缘色外扩
    bbox = (
        int(max(0, anchors.body_box[0] - 0.015 * w)),
        int(max(0, anchors.body_box[1] - 0.012 * h)),
        int(min(w, anchors.body_box[2] + 0.015 * w)),
        int(min(h, anchors.body_box[3] + 0.012 * h)),
    )
    bgr_work = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    alpha = character_alpha(bgr_work, bbox)
    gap_y0 = min(anchors.shoulder_l[1], anchors.shoulder_r[1]) - 0.02 * h
    gap_y1 = max(anchors.wrist_l[1], anchors.wrist_r[1]) + 0.10 * h
    arm_gap_px = clear_arm_background_gaps(alpha, rgb, gap_y0, gap_y1)
    rgb = bleed_edge(rgb, alpha)
    ys_alpha, xs_alpha = np.where(alpha > 0)
    if xs_alpha.size == 0:
        raise SystemExit("GrabCut 没有抠出人物")
    auto_bbox = (int(xs_alpha.min()), int(ys_alpha.min()), int(xs_alpha.max()), int(ys_alpha.max()))
    transform = Transform(auto_bbox)

    Y, X = np.mgrid[0:h, 0:w].astype(np.float32)

    # 2) 手臂宽度估计 + 躯干边界 + 四条手臂遮罩
    face_w = anchors.face_box[2] - anchors.face_box[0]
    face_est = 0.52 * face_w
    measured = [
        v for v in (
            row_run_width(alpha, anchors.elbow_l[1], anchors.elbow_l[0]),
            row_run_width(alpha, anchors.elbow_r[1], anchors.elbow_r[0]),
            row_run_width(alpha, anchors.wrist_l[1], anchors.wrist_l[0]),
            row_run_width(alpha, anchors.wrist_r[1], anchors.wrist_r[0]),
        ) if v is not None and 0.025 * w <= v <= 0.17 * w
    ]
    measured_half = (float(np.median(measured)) / 2.0) if measured else face_est
    arm_half = float(np.clip(max(face_est, measured_half) + 0.012 * w, 0.035 * w, 0.085 * w))
    torso_xl, torso_xr, torso_bottom, torso_waist = torso_boundaries(anchors, h, arm_half)
    torso_res = np.arange(h) < anchors.shoulder_l[1] - 0.02 * h
    torso_xl[torso_res] = 0.0
    torso_xr[torso_res] = float(w)
    hand_len = 0.065 * (anchors.body_box[3] - anchors.body_box[1])

    arm_l_mask = build_arm_mask(alpha, X, Y, anchors.shoulder_l, anchors.elbow_l, anchors.wrist_l, arm_half, "l", (torso_xl, torso_xr), hand_len)
    arm_r_mask = build_arm_mask(alpha, X, Y, anchors.shoulder_r, anchors.elbow_r, anchors.wrist_r, arm_half, "r", (torso_xl, torso_xr), hand_len)
    arm_l_mask = keep_largest_component(arm_l_mask, anchors.elbow_l)
    arm_r_mask = keep_largest_component(arm_r_mask, anchors.elbow_r)
    arm_l_mask = cv2.morphologyEx(arm_l_mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    arm_r_mask = cv2.morphologyEx(arm_r_mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    arms_region = cv2.bitwise_or(arm_l_mask, arm_r_mask)
    elbow_overlap = int(0.03 * h)
    arm_l_upper_mask = cv2.bitwise_and(arm_l_mask, ((Y <= anchors.elbow_l[1] + elbow_overlap) * 255).astype(np.uint8))
    arm_l_lower_mask = cv2.bitwise_and(arm_l_mask, ((Y >= anchors.elbow_l[1] - elbow_overlap) * 255).astype(np.uint8))
    arm_r_upper_mask = cv2.bitwise_and(arm_r_mask, ((Y <= anchors.elbow_r[1] + elbow_overlap) * 255).astype(np.uint8))
    arm_r_lower_mask = cv2.bitwise_and(arm_r_mask, ((Y >= anchors.elbow_r[1] - elbow_overlap) * 255).astype(np.uint8))

    # 3) 头部遮罩：视觉头框外扩 + 颈部/发尾收口曲线，与 alpha 求交
    fbx0, fby0, fbx1, fby1 = anchors.face_box
    face_cx = (fbx0 + fbx1) / 2
    face_w = max(8.0, fbx1 - fbx0)
    head_left = anchors.head_box[0] - 0.03 * w
    head_right = anchors.head_box[2] + 0.03 * w
    head_top = anchors.head_box[1] - 0.02 * h
    shoulder_y = min(anchors.shoulder_l[1], anchors.shoulder_r[1])
    hair_bottom = min(anchors.head_box[3] + 0.012 * h, shoulder_y - 0.012 * h)
    neck_y = anchors.neck[1]
    if hair_bottom < neck_y + 0.008 * h:
        hair_bottom = neck_y + 0.008 * h
    center_half = 0.46 * face_w
    side_half = 1.0 * face_w
    band = np.clip((np.abs(X - face_cx) - center_half) / max(1.0, side_half - center_half), 0.0, 1.0)
    head_bottom_edge = neck_y + (hair_bottom - neck_y) * band
    head_mask = (
        (alpha > 0)
        & (Y >= head_top)
        & (Y <= head_bottom_edge)
        & (X >= head_left)
        & (X <= head_right)
    ).astype(np.uint8) * 255
    head_mask = cv2.morphologyEx(head_mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    head_mask = cv2.bitwise_and(head_mask, alpha)

    # 4) 眼睛：视觉粗定位 + 暗像素质心修正
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    # 视觉模型常把眼睛半径报小（只给瞳孔/虹膜）：用脸宽比例兜底，避免眼层太小、头部 inpaint 盖不住原眼睛。
    eye_min_r = max(0.10 * face_w, 0.008 * w)
    eye_l = refine_eye(gray, anchors.eye_l_guess, eye_min_r)
    eye_r = refine_eye(gray, anchors.eye_r_guess, eye_min_r)
    eye_l_center, eye_l_axes = eye_axes(eye_l)
    eye_r_center, eye_r_axes = eye_axes(eye_r)
    eye_grow = max(2, int(round(0.003 * w)))
    eye_fill = np.zeros((h, w), np.uint8)
    cv2.ellipse(eye_fill, eye_l_center, (eye_l_axes[0] + eye_grow, eye_l_axes[1] + eye_grow), 0, 0, 360, 255, -1)
    cv2.ellipse(eye_fill, eye_r_center, (eye_r_axes[0] + eye_grow, eye_r_axes[1] + eye_grow), 0, 0, 360, 255, -1)
    eye_fill = cv2.dilate(eye_fill, np.ones((3, 3), np.uint8))

    # 5) 裙装：waist→hem 区域 ∩ alpha ∩ ~手臂 得到裙身，逐行轮廓 + 鲁棒拟合 + 拆分下摆
    layers: dict[str, Image.Image] = {}
    skirt_seam_canvas: tuple[float, float] | None = None
    skirt_silhouette = np.zeros((h, w), np.uint8)
    body_rgb = rgb.copy()
    body_alpha = alpha.copy()
    skirt_fabric_rgb: tuple[int, int, int] | None = None

    if anchors.has_skirt:
        waist_x, waist_y = anchors.waist
        hem_y = max(anchors.hem_l[1], anchors.hem_r[1])
        arms_dilated = cv2.dilate(arms_region, np.ones((3, 3), np.uint8))
        mask_region = (
            (alpha > 0)
            & (Y >= waist_y - 0.008 * h)
            & (Y <= hem_y + 0.012 * h)
            & (arms_dilated == 0)
        ).astype(np.uint8) * 255
        rows = np.where(mask_region.any(axis=1))[0]
        raw_extents: dict[int, tuple[int, int]] = {}
        fit_rows: list[int] = []
        fit_left: list[int] = []
        fit_right: list[int] = []
        skirt_height = max(1.0, hem_y - waist_y)
        fit_limit = hem_y - 0.07 * skirt_height
        for y in rows:
            xs = np.where(mask_region[y] > 0)[0]
            if xs.size < 4:
                continue
            raw_extents[int(y)] = (int(xs.min()), int(xs.max()))
            if int(y) <= fit_limit:
                fit_rows.append(int(y))
                fit_left.append(int(xs.min()))
                fit_right.append(int(xs.max()))
        if len(fit_rows) < 8:
            raise SystemExit(f"裙装区域太小，无法拟合裙身轮廓（rows={len(fit_rows)}）")
        left_coef = robust_polyfit(fit_rows, fit_left, 2)
        right_coef = robust_polyfit(fit_rows, fit_right, 2)
        for y, (raw_l, raw_r) in raw_extents.items():
            if y <= fit_limit:
                xl = int(round(float(np.polyval(left_coef, y)))) - 1
                xr = int(round(float(np.polyval(right_coef, y)))) + 1
            else:
                xl, xr = raw_l - 1, raw_r + 1
            xl = max(0, min(w - 1, xl))
            xr = max(0, min(w - 1, xr))
            skirt_silhouette[y, xl : xr + 1] = 255
        skirt_silhouette = cv2.morphologyEx(skirt_silhouette, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))

        # 布色：从裙面中部采样，用来补轮廓内漏掉 alpha 的像素/裙下裙里。
        body_w = anchors.body_box[2] - anchors.body_box[0]
        sy0 = int(np.clip(waist_y + 0.09 * skirt_height, 0, h - 1))
        sy1 = int(np.clip(waist_y + 0.24 * skirt_height, sy0 + 1, h))
        sx0 = int(np.clip(waist_x - 0.06 * body_w, 0, w - 1))
        sx1 = int(np.clip(waist_x + 0.06 * body_w, sx0 + 1, w))
        sample = (alpha[sy0:sy1, sx0:sx1] > 0) & (arms_region[sy0:sy1, sx0:sx1] == 0)
        if sample.sum() >= 20:
            fabric_color = np.median(rgb[sy0:sy1, sx0:sx1][sample], axis=0).astype(np.uint8)
        else:
            fabric_color = np.array([60, 60, 70], np.uint8)
        skirt_fabric_rgb = tuple(int(v) for v in fabric_color)

        skirt_base = rgb.copy()
        fill_holes = (skirt_silhouette > 0) & (alpha == 0)
        skirt_base[fill_holes] = fabric_color
        skirt_clean = skirt_base
        skirt_alpha = (feather(skirt_silhouette).astype(np.float32) / 255.0) * (alpha.astype(np.float32) / 255.0)
        skirt_alpha = (skirt_alpha * 255.0).clip(0, 255).astype(np.uint8)
        full_skirt = np.array(warp_to_canvas(skirt_clean, skirt_alpha, transform))
        top_src = float(min(raw_extents))
        bottom_src = float(max(raw_extents))
        seam_src = top_src + (bottom_src - top_src) * 0.62
        seam_y = int(round(transform.offset_y + seam_src * transform.scale))
        seam_src_x = float((np.polyval(left_coef, seam_src) + np.polyval(right_coef, seam_src)) / 2.0)
        skirt_seam_canvas = (
            round(transform.offset_x + seam_src_x * transform.scale, 1),
            round(transform.offset_y + seam_src * transform.scale, 1),
        )
        overlap = 14
        upper_pixels = full_skirt.copy()
        upper_pixels[min(CANVAS_H, seam_y + overlap + 1) :, :, :] = 0
        lower_pixels = full_skirt.copy()
        lower_pixels[: max(0, seam_y - overlap), :, :] = 0
        layers["skirt"] = Image.fromarray(upper_pixels, mode="RGBA")
        layers["skirt_hem"] = Image.fromarray(lower_pixels, mode="RGBA")

        legs_box = anchors.legs_box
        legs_top = max(legs_box[1], hem_y + 0.005 * h)
        legs_src = (
            int(np.clip(legs_box[0], 0, w - 1)),
            int(np.clip(legs_top, 0, h - 1)),
            int(np.clip(legs_box[2], 1, w)),
            int(np.clip(legs_box[3], 1, h)),
        )
        if legs_src[3] - legs_src[1] < 0.04 * h or legs_src[2] - legs_src[0] < 0.05 * w:
            raise SystemExit(f"legsBox 太小，无法补裙下腿：{legs_src}")
        under = build_under_skirt(
            rgb,
            alpha,
            cv2.bitwise_and(skirt_silhouette, alpha),
            (mask_region > 0) & (alpha > 0),
            {"legs_src": legs_src},
        )
        under_fill_region = cv2.dilate(skirt_silhouette, np.ones((7, 7), np.uint8), iterations=1)
        body_rgb[under_fill_region > 0] = under[under_fill_region > 0]

    # 6) body：手臂区域挖空 + 头部底下按头发深色补全 + 裙摆区域保留 alpha
    head_inpaint_mask = cv2.dilate(head_mask, np.ones((5, 5), np.uint8), iterations=1)
    hair_like = (head_mask > 0) & (alpha > 0) & (rgb.mean(axis=2) < 95)
    if hair_like.any():
        hair_fill_color = np.median(rgb[hair_like], axis=0).astype(np.uint8)
    else:
        hair_fill_color = np.array([55, 42, 35], np.uint8)
    head_inpaint_src = np.empty_like(rgb)
    head_inpaint_src[:] = hair_fill_color
    head_inpaint_src[alpha > 0] = rgb[alpha > 0]
    body_rgb = cv2.inpaint(body_rgb, head_inpaint_mask, 12, cv2.INPAINT_TELEA)

    body_alpha[arms_region > 0] = 0
    if anchors.has_skirt:
        body_alpha[skirt_silhouette > 0] = alpha[skirt_silhouette > 0]
    body_alpha = cv2.GaussianBlur(body_alpha, (0, 0), 0.5)
    layers["body"] = warp_to_canvas(body_rgb, body_alpha, transform)

    # 7) 头（先补眼睛再做贴图）+ 眼睛层
    head_rgb, head_alpha = crop_mask(rgb, alpha, head_mask)
    head_rgb = cv2.inpaint(head_rgb, eye_fill, 4, cv2.INPAINT_TELEA)
    layers["head"] = warp_to_canvas(head_rgb, head_alpha, transform)
    layers["arm_l_upper"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_l_upper_mask), transform)
    layers["arm_l_lower"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_l_lower_mask), transform)
    layers["arm_r_upper"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_r_upper_mask), transform)
    layers["arm_r_lower"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_r_lower_mask), transform)
    layers["eye_l"] = build_eye_layer(rgb, alpha, eye_l_center, eye_l_axes, transform)
    layers["eye_r"] = build_eye_layer(rgb, alpha, eye_r_center, eye_r_axes, transform)

    order = ["body", "skirt", "skirt_hem", "arm_l_upper", "arm_l_lower", "arm_r_upper", "arm_r_lower", "head", "eye_l", "eye_r"]
    skin_id = args.skin
    skin_name = args.name or ("AI 藏青连衣裙" if anchors.has_skirt else "AI 白 T 牛仔裤")
    skin_dir = ASSETS_DIR / skin_id
    skin_dir.mkdir(parents=True, exist_ok=True)
    for name in order:
        if name in layers:
            save_png(layers[name], skin_dir / f"{name}.png")

    # 8) 表情变体：对齐检查通过后生成 expr/head_* + eye_* 贴图
    expressions_rig: dict[str, dict] = {}
    expression_report: dict[str, dict] = {}
    face_box_px = anchors.face_box
    for entry in summary.get("expressions", []):
        name = str(entry.get("name", ""))
        file_rel = entry.get("file")
        if not name or not file_rel:
            continue
        safe_name = "".join(ch if ch.isalnum() or ch in "_-" else "_" for ch in name)
        expr_path = ROOT / file_rel
        report: dict[str, object] = {"file": file_rel}
        if not expr_path.exists():
            report.update({"accepted": False, "reasons": ["表情文件不存在"]})
            expression_report[safe_name] = report
            continue
        vbgr = cv2.imread(str(expr_path), cv2.IMREAD_COLOR)
        if vbgr is None:
            report.update({"accepted": False, "reasons": ["表情图读取失败"]})
            expression_report[safe_name] = report
            continue
        vrgb = cv2.cvtColor(vbgr, cv2.COLOR_BGR2RGB)
        report["size"] = [int(vrgb.shape[1]), int(vrgb.shape[0])]
        if vrgb.shape[:2] != (h, w):
            vrgb = cv2.resize(vrgb, (w, h), interpolation=cv2.INTER_LANCZOS4)
        check = check_expression_alignment(rgb, vrgb, face_box_px)
        report.update({
            "shift": check["shift"],
            "outsideMeanDiff": check["outsideMeanDiff"],
            "outsideChangedFraction": check["outsideChangedFraction"],
            "insideMeanDiff": check["insideMeanDiff"],
            "accepted": check["accepted"],
            "reasons": check["reasons"],
        })
        if not check["accepted"]:
            expression_report[safe_name] = report
            print(f"[expr:{safe_name}] 未通过对齐检查：{'; '.join(check['reasons'])}")
            continue
        aligned = check["alignedRgb"]
        aligned_clean = bleed_edge(aligned, alpha)
        expr_head_rgb, expr_head_alpha = crop_mask(aligned_clean, alpha, head_mask)
        expr_head_rgb = cv2.inpaint(expr_head_rgb, eye_fill, 4, cv2.INPAINT_TELEA)
        expr_dir = skin_dir / "expr"
        expr_dir.mkdir(parents=True, exist_ok=True)
        head_img = warp_to_canvas(expr_head_rgb, expr_head_alpha, transform)
        eye_l_img = build_eye_layer(aligned_clean, alpha, eye_l_center, eye_l_axes, transform)
        eye_r_img = build_eye_layer(aligned_clean, alpha, eye_r_center, eye_r_axes, transform)
        save_png(head_img, expr_dir / f"head_{safe_name}.png")
        save_png(eye_l_img, expr_dir / f"eye_l_{safe_name}.png")
        save_png(eye_r_img, expr_dir / f"eye_r_{safe_name}.png")
        expressions_rig[safe_name] = {
            "textures": {
                "head": f"expr/head_{safe_name}.png",
                "eye_l": f"expr/eye_l_{safe_name}.png",
                "eye_r": f"expr/eye_r_{safe_name}.png",
            }
        }
        expression_report[safe_name] = report
        print(f"[expr:{safe_name}] 通过对齐（shift={check['shift']}, outsideMean={check['outsideMeanDiff']}）")

    # 9) 枢轴 + 面部参数（归一化到画布）
    center_x = (anchors.shoulder_l[0] + anchors.shoulder_r[0]) / 2
    pivots_src: dict[str, Pt] = {
        "root": (center_x, anchors.body_box[3] - 0.032 * h),
        "torso": (center_x, (anchors.shoulder_l[1] + anchors.hip_l[1]) / 2),
        "head": (anchors.neck[0], anchors.neck[1]),
        "arm_l_upper": anchors.shoulder_l,
        "arm_l_lower": anchors.elbow_l,
        "arm_r_upper": anchors.shoulder_r,
        "arm_r_lower": anchors.elbow_r,
    }
    if anchors.has_skirt:
        pivots_src["skirt"] = (anchors.waist[0], anchors.waist[1] + 0.01 * h)
    pivots = {bone: transform.point(xy) for bone, xy in pivots_src.items()}
    if skirt_seam_canvas is not None:
        pivots["skirt_hem"] = [skirt_seam_canvas[0], skirt_seam_canvas[1]]
    eye_l_canvas = transform.point((eye_l_center[0], eye_l_center[1]))
    eye_r_canvas = transform.point((eye_r_center[0], eye_r_center[1]))
    face_rig = {
        "eye_left": {
            "center": [round(eye_l_canvas[0] / CANVAS_W, 4), round(eye_l_canvas[1] / CANVAS_H, 4)],
            "gaze_max": [2.2, 1.2],
            "blink_scale": 0.1,
        },
        "eye_right": {
            "center": [round(eye_r_canvas[0] / CANVAS_W, 4), round(eye_r_canvas[1] / CANVAS_H, 4)],
            "gaze_max": [2.2, 1.2],
            "blink_scale": 0.1,
        },
    }

    # 10) rig.json + skins.json 合并
    rig = {
        "id": skin_id,
        "display_name": skin_name,
        "template": TEMPLATE_REL,
        "textures": {name: f"{name}.png" for name in order if name in layers},
        "pivots": pivots,
        "face": face_rig,
        "source": {
            "file": rel(selected_path),
            "kind": "ai-generated-auto-parts",
            "ai_generations": int(summary.get("stats", {}).get("imageCalls", 0)),
            "candidates": int(summary.get("candidateCount", 0)),
            "selectedCandidate": summary.get("selected", {}).get("candidate"),
            "selectedScore": summary.get("selected", {}).get("total"),
            "phase1Run": rel(run_dir),
            "notes": "Phase 1：多次生图选片 + 视觉锚点自动拆层（无按图手工多边形）+ 表情对齐变体。",
        },
    }
    if expressions_rig:
        rig["expressions"] = expressions_rig
    write_json(skin_dir / "rig.json", rig)

    skins_path = ASSETS_DIR / "skins.json"
    skins_doc = load_json(skins_path) if skins_path.exists() else {"default": skin_id, "skins": []}
    skins = [entry for entry in skins_doc.get("skins", []) if entry.get("id") != skin_id]
    skins.append({"id": skin_id, "name": skin_name, "rig": f"{skin_id}/rig.json"})
    if not skins_doc.get("default") or not any(entry.get("id") == skins_doc.get("default") for entry in skins):
        skins_doc["default"] = skin_id
    skins_doc["skins"] = skins
    write_json(skins_path, skins_doc)

    # 11) 调试：部件叠图 + 拼合预览
    DEBUG_DIR.mkdir(parents=True, exist_ok=True)
    overlay = (rgb.astype(np.float32) * 0.45).astype(np.uint8)
    colors = {
        "head": (255, 210, 60),
        "arm_l": (60, 180, 255),
        "arm_r": (60, 220, 160),
        "skirt": (80, 255, 120),
    }
    masks = {
        "head": head_mask,
        "arm_l": arm_l_mask,
        "arm_r": arm_r_mask,
        "skirt": skirt_silhouette if anchors.has_skirt else np.zeros((h, w), np.uint8),
    }
    for key, mask in masks.items():
        if mask is None or not mask.any():
            continue
        color = np.array(colors[key], np.float32)
        sel = mask > 0
        overlay[sel] = (overlay[sel].astype(np.float32) * 0.35 + color * 0.65).astype(np.uint8)
    for center, axes in ((eye_l_center, eye_l_axes), (eye_r_center, eye_r_axes)):
        cv2.ellipse(overlay, center, axes, 0, 0, 360, (255, 40, 40), 3)
    anchor_points = [
        anchors.neck, anchors.shoulder_l, anchors.shoulder_r, anchors.elbow_l, anchors.elbow_r,
        anchors.wrist_l, anchors.wrist_r, anchors.waist, anchors.hip_l, anchors.hip_r,
        anchors.hem_l, anchors.hem_r,
    ]
    for pt in anchor_points:
        cv2.circle(overlay, (int(round(pt[0])), int(round(pt[1]))), 5, (255, 0, 255), -1)
    cv2.imwrite(str(DEBUG_DIR / f"auto_fit_overlay_{skin_id}.png"), cv2.cvtColor(overlay, cv2.COLOR_RGB2BGR))

    checker = np.zeros((CANVAS_H, CANVAS_W, 4), np.uint8)
    yy, xx = np.indices((CANVAS_H, CANVAS_W))
    checker[..., :3] = np.where(((xx // 24 + yy // 24) % 2)[..., None] == 0, 210, 180)
    checker[..., 3] = 255
    preview = Image.fromarray(checker, mode="RGBA")
    for name in order:
        if name in layers:
            preview.alpha_composite(layers[name])
    save_png(preview, DEBUG_DIR / f"parts_preview_{skin_id}.png")

    report = {
        "skin": skin_id,
        "name": skin_name,
        "runDir": rel(run_dir),
        "sourceImage": rel(selected_path),
        "imageSize": [w, h],
        "garmentType": anchors.garment,
        "autoBBox": [int(v) for v in auto_bbox],
        "transform": {"scale": round(transform.scale, 5), "offsetX": round(transform.offset_x, 2), "offsetY": round(transform.offset_y, 2)},
        "geometryFallbacks": list(geometry.get("_fallbacks", [])),
        "parts": {name: int((mask > 0).sum()) for name, mask in masks.items()},
        "armHalfWidthPx": round(arm_half, 1),
        "armWidthMeasuredPx": None if not measured else round(measured_half, 1),
        "armGapPixelsCleared": arm_gap_px,
        "eyes": {
            "left": {"guess": [round(anchors.eye_l_guess["cx"], 1), round(anchors.eye_l_guess["cy"], 1)], **{k: v for k, v in eye_l.items() if k not in ("cx", "cy")}, "center": [round(eye_l["cx"], 1), round(eye_l["cy"], 1)], "canvasCenter": eye_l_canvas},
            "right": {"guess": [round(anchors.eye_r_guess["cx"], 1), round(anchors.eye_r_guess["cy"], 1)], **{k: v for k, v in eye_r.items() if k not in ("cx", "cy")}, "center": [round(eye_r["cx"], 1), round(eye_r["cy"], 1)], "canvasCenter": eye_r_canvas},
        },
        "skirt": {
            "detected": anchors.has_skirt,
            "fabricColorRgb": skirt_fabric_rgb,
            "seamCanvas": skirt_seam_canvas,
        },
        "pivots": pivots,
        "face": face_rig,
        "expressions": expression_report,
        "manual_touchups": [],
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
    }
    report_path = run_dir / "auto_fit_report.json"
    write_json(report_path, report)

    summary["autoFit"] = {
        "skin": skin_id,
        "report": rel(report_path),
        "overlay": rel(DEBUG_DIR / f"auto_fit_overlay_{skin_id}.png"),
        "expressionsAccepted": sorted(expressions_rig.keys()),
        "expressionsRejected": sorted(k for k, v in expression_report.items() if not v.get("accepted")),
        "manualTouchups": 0,
    }
    write_json(summary_path, summary)
    if latest_path and latest_path.exists():
        latest = load_json(latest_path)
        latest.update({
            "autoFitSkin": skin_id,
            "autoFitReport": rel(report_path),
            "updatedAt": datetime.now().isoformat(timespec="seconds"),
        })
        write_json(latest_path, latest)

    print(f"[{skin_id}] {len(layers)} 个部件 → {rel(skin_dir)}；表情通过 {sorted(expressions_rig.keys()) or '无'}")
    print(f"[{skin_id}] 报告 → {rel(report_path)}；叠图 → {rel(DEBUG_DIR / f'auto_fit_overlay_{skin_id}.png')}")
    if geometry.get("_fallbacks"):
        print(f"[{skin_id}] 几何兜底字段：{', '.join(geometry['_fallbacks'])}")
    return 0


if __name__ == "__main__":
    sys.exit(build())