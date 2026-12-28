"""表情变体对齐检查：只在脸框外像素基本不变时接受表情图。"""

from __future__ import annotations

import cv2
import numpy as np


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
    inside_changed = float((diff[face_region] > 24.0).mean())
    accepted = (
        outside_mean <= 7.0 and changed_frac <= 0.08
        and inside_mean >= 3.0 and inside_changed >= 0.02
    )
    reasons: list[str] = []
    if outside_mean > 7.0:
        reasons.append(f"表情区之外改动过大（平均差 {outside_mean:.2f}/255）")
    if changed_frac > 0.08:
        reasons.append(f"表情区之外明显改动像素 {changed_frac * 100:.1f}%")
    if inside_mean < 3.0 or inside_changed < 0.02:
        reasons.append(
            f"表情区变化太小（平均差 {inside_mean:.2f}/255，明显变化像素 {inside_changed * 100:.1f}%）"
        )
    return {
        "shift": [dx, dy],
        "outsideMeanDiff": round(outside_mean, 3),
        "outsideChangedFraction": round(changed_frac, 4),
        "insideMeanDiff": round(inside_mean, 3),
        "insideChangedFraction": round(inside_changed, 4),
        "accepted": accepted,
        "reasons": reasons,
        "alignedRgb": aligned,
    }
