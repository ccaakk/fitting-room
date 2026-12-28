"""通用图像工具：GrabCut 抠图、轮廓外扩、裙下补腿、480x640 画布变换。"""

from __future__ import annotations

import io
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

CANVAS_W, CANVAS_H = 480, 640


class Transform:
    """原图坐标 → 480x640 画布坐标，人物缩到 560 高、顶部留 50。"""

    def __init__(self, bbox: tuple[int, int, int, int]):
        left, top, right, bottom = bbox
        self.scale = 560.0 / (bottom - top)
        self.offset_x = CANVAS_W / 2 - (left + right) / 2 * self.scale
        self.offset_y = 50.0 - top * self.scale

    def point(self, xy: tuple[float, float]) -> list[float]:
        return [round(self.offset_x + xy[0] * self.scale, 1), round(self.offset_y + xy[1] * self.scale, 1)]


def keep_character(mask: np.ndarray) -> np.ndarray:
    """只留最大连通块并填掉内部洞（背景泄漏）。"""
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, 8)
    if n > 1:
        biggest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        mask = ((labels == biggest) * 255).astype(np.uint8)
    flood = mask.copy()
    helper = np.zeros((mask.shape[0] + 2, mask.shape[1] + 2), np.uint8)
    cv2.floodFill(flood, helper, (0, 0), 255)
    return cv2.bitwise_or(mask, cv2.bitwise_not(flood))


def fill_interior_holes(alpha: np.ndarray) -> np.ndarray:
    """只填内部透明洞（不与画布边界连通的背景），外部轮廓保持透明。"""
    binary = ((alpha > 0) * 255).astype(np.uint8)
    h, w = binary.shape
    padded = np.zeros((h + 2, w + 2), np.uint8)
    padded[1:-1, 1:-1] = binary
    cv2.floodFill(padded, None, (0, 0), 255)
    holes = ((padded[1:-1, 1:-1] == 0) * 255).astype(np.uint8)
    return cv2.bitwise_or(binary, holes)


def trim_floor_shadow(rgb: np.ndarray, alpha: np.ndarray) -> int:
    """剔除脚下与外部背景连通的浅灰地面投影（比背景略暗、低彩度、集中在画面下部）。"""
    h, w = alpha.shape
    margin = max(4, w // 100)
    border = np.concatenate([rgb[:, :margin], rgb[:, -margin:]], axis=1)
    bg = np.median(border.reshape(-1, 3), axis=0)
    bg_lum = float(bg.mean())
    rgb_f = rgb.astype(np.float32)
    chroma = rgb.max(axis=2).astype(np.float32) - rgb.min(axis=2).astype(np.float32)
    lum = rgb_f.mean(axis=2)
    dist = np.linalg.norm(rgb_f - bg.reshape(1, 1, 3), axis=2)
    bottom = np.zeros((h, w), bool)
    bottom[int(h * 0.86):, :] = True
    shadow_like = (
        (alpha > 0) & (chroma < 16.0) & (lum > 100.0)
        & (lum < bg_lum - 6.0) & (dist < 70.0) & (lum > 0.72 * bg_lum)
    )
    # 脚下还会残留一点和背景几乎同色的误抠像素（GrabCut 在投影附近的灰边）。
    bottom_bg = bottom & (alpha > 0) & (chroma < 10.0) & (dist < 16.0)
    shadow_like = (shadow_like | bottom_bg).astype(np.uint8)
    free = (alpha == 0).astype(np.uint8)
    adjacent = cv2.dilate(free, np.ones((3, 3), np.uint8)) > 0
    n, labels, stats, centroids = cv2.connectedComponentsWithStats(shadow_like, 4)
    if n <= 1:
        return 0
    remove = np.zeros((h, w), bool)
    min_area = max(24, int(0.0015 * h * w))
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] < min_area:
            continue
        if centroids[i][1] < 0.78 * h:
            continue
        comp = labels == i
        if (comp & (adjacent | bottom)).any():
            remove |= comp
    if not remove.any():
        return 0
    # 阴影边缘还带有抗锯齿过渡像素，一并清掉再保留人物外部轮廓。
    remove = cv2.dilate(remove.astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    remove &= (alpha > 0) & (chroma < 20.0) & (lum < bg_lum + 2.0)
    count = int(remove.sum())
    alpha[remove] = 0
    return count


def character_alpha(bgr: np.ndarray, bbox: tuple[int, int, int, int]) -> np.ndarray:
    """GrabCut 一次抠出整个人物，再对轮廓带做一次 trimap 细化并轻微内收，减少浅色背景灰边。"""
    h, w = bgr.shape[:2]
    left, top, right, bottom = bbox
    gc = np.zeros((h, w), np.uint8)
    rect = (max(0, left - 10), max(0, top - 18), min(w - left, right - left + 20), min(h - top, bottom - top + 20))
    bgd = np.zeros((1, 65), np.float64)
    fgd = np.zeros((1, 65), np.float64)
    cv2.grabCut(bgr, gc, rect, bgd, fgd, 6, cv2.GC_INIT_WITH_RECT)
    mask = np.where((gc == 2) | (gc == 0), 0, 255).astype(np.uint8)
    mask = keep_character(mask)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8), iterations=2)
    mask = keep_character(mask)

    # 第二阶段：已知前景带外圈当作不确定区域，让 GrabCut 按颜色重新判定边缘。
    fg = cv2.erode(mask, np.ones((5, 5), np.uint8), iterations=1)
    bg = cv2.dilate(mask, np.ones((5, 5), np.uint8), iterations=1)
    gc_mask = np.full((h, w), cv2.GC_BGD, np.uint8)
    gc_mask[bg > 0] = cv2.GC_PR_BGD
    gc_mask[mask > 0] = cv2.GC_PR_FGD
    gc_mask[fg > 0] = cv2.GC_FGD
    cv2.grabCut(bgr, gc_mask, None, bgd.copy(), fgd.copy(), 3, cv2.GC_INIT_WITH_MASK)
    refined = np.where((gc_mask == cv2.GC_FGD) | (gc_mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
    refined = keep_character(refined)
    return cv2.erode(refined, np.ones((3, 3), np.uint8), iterations=1)


def bleed_edge(rgb: np.ndarray, alpha: np.ndarray, spread: int = 10) -> np.ndarray:
    """从轮廓内侧约 5 像素的纯前景取色向外扩，覆盖掉最外圈混入的浅色背景/发丝柔边。"""
    kernel = np.ones((3, 3), np.float32)
    kernel /= kernel.sum()
    out = rgb.astype(np.float32).copy()
    known = cv2.erode(alpha, np.ones((11, 11), np.uint8), iterations=1) > 0
    for _ in range(spread):
        grown = cv2.dilate(known.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        new = grown & ~known
        if not new.any():
            break
        num = cv2.filter2D(out * known[..., None].astype(np.float32), -1, kernel)
        den = cv2.filter2D(known.astype(np.float32), -1, kernel)
        fill = num / np.maximum(den[..., None], 1e-6)
        out[new] = fill[new]
        known = known | new
    return out.clip(0, 255).astype(np.uint8)


def feather(mask: np.ndarray, sigma: float = 1.2) -> np.ndarray:
    soft = cv2.GaussianBlur(mask, (0, 0), sigma)
    return np.maximum(soft, cv2.erode(mask, np.ones((3, 3), np.uint8)))


def robust_polyfit(x: np.ndarray, y: np.ndarray, deg: int = 2, iters: int = 4) -> np.ndarray:
    """剔除被手臂挡出的内凹边界点后拟合裙侧轮廓。"""
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    mask = np.ones(len(x), dtype=bool)
    coef = np.polyfit(x, y, deg)
    for _ in range(iters):
        resid = y - np.polyval(coef, x)
        scale = 1.4826 * float(np.median(np.abs(resid[mask]))) if mask.any() else 1.0
        keep = np.abs(resid) <= max(2.5, 2.5 * scale)
        if int(keep.sum()) < deg + 2:
            break
        mask = keep
        coef = np.polyfit(x[mask], y[mask], deg)
    return coef


def crop_mask(rgb: np.ndarray, alpha: np.ndarray, mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    soft = (feather(mask).astype(np.float32) / 255.0) * (alpha.astype(np.float32) / 255.0)
    return rgb, (soft * 255.0).clip(0, 255).astype(np.uint8)


def warp_to_canvas(rgb: np.ndarray, alpha: np.ndarray, transform: Transform) -> Image.Image:
    """把原图坐标里的 RGBA 缩放/平移到 480x640；先预乘 alpha，避免缩小时出黑边。"""
    a = alpha.astype(np.float32) / 255.0
    premult = np.dstack([rgb.astype(np.float32) * a[..., None], a * 255.0])
    matrix = np.array(
        [[transform.scale, 0, transform.offset_x], [0, transform.scale, transform.offset_y]],
        dtype=np.float64,
    )
    warped = cv2.warpAffine(
        premult,
        matrix,
        (CANVAS_W, CANVAS_H),
        flags=cv2.INTER_LANCZOS4,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(0, 0, 0, 0),
    )
    wa = warped[..., 3:4] / 255.0
    rgb_out = np.where(wa > 1e-4, warped[..., :3] / np.maximum(wa, 1e-4), 0)
    out = np.dstack([rgb_out.clip(0, 255), warped[..., 3:4].clip(0, 255)]).astype(np.uint8)
    return Image.fromarray(out, mode="RGBA")


def png_bytes(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def save_png(image: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, optimize=True)


def build_under_skirt(rgb: np.ndarray, alpha: np.ndarray, skirt_region: np.ndarray, skirt_dark: np.ndarray, skin: dict) -> np.ndarray:
    """裙摆底下的填充：深色裙里打底，再把可见小腿往上拉伸补成腿，避免摆动时露洞/露静止裙摆。"""
    h, w = rgb.shape[:2]
    lining = np.zeros_like(rgb)
    if skirt_dark.any():
        color = rgb[skirt_dark].mean(axis=0)
    else:
        color = np.array([28, 34, 52], dtype=np.float32)
    lining[:] = color.clip(0, 255).astype(np.uint8)

    x0, y0, x1, y1 = skin["legs_src"]
    ys, xs = np.where(skirt_region > 0)
    if len(xs) == 0:
        return lining
    top, bottom = int(ys.min()), int(ys.max())
    leg_rgb = rgb[y0:y1, x0:x1]
    leg_a = alpha[y0:y1, x0:x1]
    # 只在裙摆下段补腿，并把亮度压暗当作裙内阴影；
    # 上半截保持深色裙里，裙摆摆开时露出的应是裙里而不是一条通到腰的肤色柱。
    target_h = max(1, int((bottom - top + 1) * 0.42))
    target_w = x1 - x0
    leg_rgb_s = cv2.resize(leg_rgb, (target_w, target_h), interpolation=cv2.INTER_LINEAR)
    leg_a_s = cv2.resize(leg_a, (target_w, target_h), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
    leg_a_s = cv2.GaussianBlur(leg_a_s, (0, 0), 4.0)
    # 只保留肤色像素，避免把裤腿间的背景灰也拖上来
    rgb_f = leg_rgb_s.astype(np.float32)
    skin_like = (rgb_f.max(axis=2) > 120) & ((rgb_f.max(axis=2) - rgb_f.min(axis=2)) > 12)
    leg_a_s = leg_a_s * skin_like.astype(np.float32)
    leg_rgb_s = (rgb_f * 0.58 + np.asarray(color, dtype=np.float32) * 0.42).clip(0, 255).astype(np.uint8)

    leg_top = max(top, bottom - target_h + 1)
    px = min(w, x0 + target_w)
    py = min(h, leg_top + target_h)
    dst = lining[leg_top:py, x0:px].astype(np.float32)
    src = leg_rgb_s[: py - leg_top, : px - x0].astype(np.float32)
    a = leg_a_s[: py - leg_top, : px - x0, None]
    lining[leg_top:py, x0:px] = (src * a + dst * (1 - a)).clip(0, 255).astype(np.uint8)
    lining = cv2.GaussianBlur(lining, (0, 0), 3.0)
    return lining
