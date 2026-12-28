"""视觉几何锚点（归一化 → 源图像素）与手臂/躯干/眼睛掩膜推导。"""

from __future__ import annotations

import math

import cv2
import numpy as np
from PIL import Image

from .image_ops import Transform, warp_to_canvas

Pt = tuple[float, float]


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


def refine_eye(gray: np.ndarray, guess: dict, min_r: float = 0.0) -> dict:
    h, w = gray.shape
    cx0, cy0 = float(guess["cx"]), float(guess["cy"])
    r0 = float(np.clip(max(float(guess["r"]), min_r), 4.0, 0.030 * w))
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
    ry = int(round(max(3.0, eye["r"] * 0.72)))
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
