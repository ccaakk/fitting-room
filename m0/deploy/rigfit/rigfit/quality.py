"""拆层质量门与裙摆分片：不可靠的部位宁可留在 body 里，也不输出会飞片的部件。"""

from __future__ import annotations

import cv2
import numpy as np


def _bbox(mask: np.ndarray) -> tuple[int, int, int, int]:
    ys, xs = np.where(mask > 0)
    if xs.size == 0:
        return 0, 0, 0, 0
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def _density(mask: np.ndarray) -> float:
    x0, y0, x1, y1 = _bbox(mask)
    area = (x1 - x0) * (y1 - y0)
    if area <= 0:
        return 0.0
    return float((mask > 0).sum()) / area


def assess_arm(side: str, upper: np.ndarray, lower: np.ndarray,
               alpha: np.ndarray, body_px: int) -> dict:
    """评估单侧手臂是否适合拆成上下两段；返回 {accepted, reasons, metrics}。"""
    upper_bin = (upper > 0) & (alpha > 0)
    lower_bin = (lower > 0) & (alpha > 0)
    upper_px = int(upper_bin.sum())
    lower_px = int(lower_bin.sum())
    total_px = int(np.bitwise_or(upper_bin, lower_bin).sum())
    ux0, uy0, ux1, uy1 = _bbox(upper_bin)
    lx0, ly0, lx1, ly1 = _bbox(lower_bin)
    u_h = uy1 - uy0
    l_h = ly1 - ly0
    ratio = lower_px / max(1, upper_px)
    u_density = _density(upper_bin)
    l_density = _density(lower_bin)
    reasons: list[str] = []
    if total_px < 0.008 * max(1, body_px):
        reasons.append(f"手臂像素过少（{total_px}）")
    if upper_px < 100 or lower_px < 60:
        reasons.append(f"上/下臂像素不足（{upper_px}/{lower_px}）")
    if not 0.3 <= ratio <= 1.8:
        reasons.append(f"下臂与上臂面积比异常（{ratio:.2f}）")
    if u_h <= 0 or l_h < 0.25 * u_h:
        reasons.append(f"下臂过短（高 {l_h} vs 上臂 {u_h}）")
    if u_density < 0.28:
        reasons.append(f"上臂掩膜过稀疏（密度 {u_density:.2f}）")
    if l_density < 0.32:
        reasons.append(f"下臂掩膜过稀疏（密度 {l_density:.2f}）")
    metrics = {
        "upperPx": upper_px,
        "lowerPx": lower_px,
        "lowerRatio": round(ratio, 3),
        "upperDensity": round(u_density, 3),
        "lowerDensity": round(l_density, 3),
        "upperHeight": u_h,
        "lowerHeight": l_h,
    }
    return {"accepted": not reasons, "reasons": reasons, "metrics": metrics}


def _row_width(alpha: np.ndarray, y: int) -> int:
    h = alpha.shape[0]
    iy = int(max(0, min(h - 1, y)))
    xs = np.where(alpha[iy] > 0)[0]
    if xs.size == 0:
        return 0
    return int(xs.max() - xs.min() + 1)


def assess_skirt(anchors, alpha: np.ndarray, silhouette: np.ndarray,
                 fit_residual: float) -> dict:
    """评估 waist→hem 区域是否像可安全拆分的裙装；长袍/长裙整体留在 body。"""
    h, w = alpha.shape
    body_h = max(1.0, anchors.body_box[3] - anchors.body_box[1])
    body_w = max(1.0, anchors.body_box[2] - anchors.body_box[0])
    waist_y = anchors.waist[1]
    hem_y = max(anchors.hem_l[1], anchors.hem_r[1])
    body_bottom = anchors.body_box[3]
    skirt_h = hem_y - waist_y
    reasons: list[str] = []
    if skirt_h < 0.08 * body_h:
        reasons.append(f"裙高过小（{skirt_h:.1f}px）")
    if fit_residual > 0.08 * body_w:
        reasons.append(f"裙轮廓拟合残差过大（{fit_residual:.1f}px）")
    # hem 以下中段仍有接近裙摆宽度的前景 → 真正的长袍/长裙还没结束，整件留在 body。
    below_span = body_bottom - hem_y
    if below_span > 0.18 * body_h:
        hem_w = _row_width(alpha, int(round(hem_y)))
        mid_y = int(round(hem_y + below_span * 0.45))
        mid_w = _row_width(alpha, mid_y)
        if hem_w > 0 and mid_w > 0.85 * hem_w:
            reasons.append(f"下摆以下仍有大面积衣物（宽 {mid_w} vs {hem_w}）")
    sil_px = int((silhouette > 0).sum())
    overlap_px = int(((silhouette > 0) & (alpha > 0)).sum())
    coverage = overlap_px / max(1, sil_px)
    if coverage < 0.5:
        reasons.append(f"裙轮廓内人物覆盖率过低（{coverage:.2f}）")
    ys, xs = np.where(silhouette > 0)
    width = int(xs.max() - xs.min() + 1) if xs.size else 0
    if width < 0.12 * body_w or width > 1.6 * body_w:
        reasons.append(f"裙宽异常（{width}px）")
    metrics = {
        "skirtHeight": round(skirt_h, 1),
        "fitResidual": round(fit_residual, 2),
        "coverage": round(coverage, 3),
        "width": width,
    }
    return {"accepted": not reasons, "reasons": reasons, "metrics": metrics}


def skirt_split_masks(full_alpha: np.ndarray, seam_y: int,
                      overlap: int = 10, bulge: int = 8) -> tuple[np.ndarray, np.ndarray]:
    """按中间略下凸的曲线把裙层拆成上下两片；重叠带两侧都保留完整 alpha，避免接缝漏底。"""
    alpha = full_alpha.astype(np.float32) / 255.0
    h, w = alpha.shape
    ys, xs = np.where(full_alpha >= 16)
    if xs.size == 0:
        return full_alpha.copy(), full_alpha.copy()
    mid_x = float(xs.min() + xs.max()) / 2.0
    half_w = max(1.0, float(xs.max() - xs.min()) / 2.0)
    yy = np.arange(h, dtype=np.float32)[:, None]
    xx = np.arange(w, dtype=np.float32)[None, :]
    rel = np.clip((xx - mid_x) / half_w, -1.0, 1.0)
    curve = seam_y + bulge * (1.0 - rel * rel)
    upper = np.where(yy <= curve + overlap, alpha, 0.0)
    lower = np.where(yy >= curve - overlap, alpha, 0.0)
    return (
        (upper * 255.0).clip(0, 255).astype(np.uint8),
        (lower * 255.0).clip(0, 255).astype(np.uint8),
    )
