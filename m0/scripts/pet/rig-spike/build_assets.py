#!/usr/bin/env python3
"""Phase 0 试验素材：把 OOTD 成片拆成 2.5D 模板需要的部件（支持多套皮肤）。

这里不调用任何生图/视觉接口，也不做逐帧抠图：
- 人物 alpha 只做一次（GrabCut）；
- 部件边界是照着各样图标的手工多边形，切完缩到 480x640；
- 裤装直接拆；裙装额外拆出裙摆层，并把裙下补成腿 + 深色裙里，避免摆动时露洞或露出静止裙摆；
- 输出 assets/<skin>/ 和 assets/skins.json。

正式的自动分割、补遮挡和多次生图选片在 Phase 1 再产品化。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

CANVAS_W, CANVAS_H = 480, 640
TEMPLATE_REL = "./pet-rig-template/template.json"
DEFAULT_OUT = "scripts/pet/rig-spike/assets"

SHARED_EYES = {
    "left": {"center": (479, 151), "axes": (18, 10)},
    "right": {"center": (540, 151), "axes": (19, 10)},
}

# ---------------------------------------------------------------------------
# 每一套皮肤一份手工配置：源图、外接框、部件多边形（1024x1536 原图坐标）和关节坐标。
# ---------------------------------------------------------------------------

TEE_JEANS = {
    "id": "tee-jeans",
    "display_name": "白 T 牛仔裤",
    "source": "runs/web-j73g5w-20261226T184051-559/result.png",
    "bbox": (305, 43, 717, 1503),
    "head_poly": [
        (430, 30), (470, 20), (550, 20), (600, 35), (625, 90), (632, 160),
        (625, 235), (620, 285), (610, 315), (595, 325), (582, 315), (570, 300),
        (558, 285), (548, 268), (480, 268), (472, 285), (460, 300), (448, 318),
        (435, 328), (420, 332), (405, 326), (390, 312), (378, 285), (372, 255),
        (370, 220), (376, 190), (386, 160), (396, 115), (410, 70),
    ],
    "head_white_filter": True,
    "arm_l_upper": [
        (342, 480), (400, 480), (400, 570), (390, 620), (382, 645),
        (330, 645), (322, 600), (328, 550), (333, 505),
    ],
    "arm_l_lower": [
        (325, 600), (388, 600), (382, 650), (375, 700), (374, 745), (378, 785),
        (383, 820), (372, 850), (350, 858), (330, 850), (315, 825), (307, 795),
        (312, 770), (320, 745), (322, 710), (323, 670),
    ],
    "arm_r_upper": [
        (642, 486), (702, 486), (708, 550), (704, 610), (698, 645),
        (655, 645), (648, 600), (645, 550),
    ],
    "arm_r_lower": [
        (655, 600), (698, 600), (698, 650), (695, 705), (702, 745), (706, 780),
        (702, 815), (688, 838), (668, 858), (648, 852), (640, 835), (642, 810),
        (650, 795), (655, 770), (654, 740), (655, 705), (650, 670), (652, 630),
    ],
    "eyes": SHARED_EYES,
    "pivots_src": {
        "root": (511, 1450),
        "torso": (512, 680),
        "head": (512, 270),
        "arm_l_upper": (370, 480),
        "arm_l_lower": (350, 625),
        "arm_r_upper": (670, 480),
        "arm_r_lower": (675, 625),
    },
    "skirt_poly": None,
}

NAVY_DRESS = {
    "id": "navy-dress",
    "display_name": "藏青连衣裙",
    "source": "runs/web-kp0ewj-20261226T183928-152/result.png",
    "bbox": (305, 40, 717, 1503),
    "head_poly": [
        (426, 30), (470, 20), (550, 20), (600, 35), (625, 90), (632, 160),
        (625, 235), (620, 285), (610, 315), (595, 328), (580, 318), (568, 300),
        (556, 285), (548, 268), (480, 268), (472, 285), (460, 300), (448, 318),
        (435, 330), (420, 335), (405, 328), (392, 314), (380, 286), (374, 256),
        (372, 220), (378, 190), (388, 160), (398, 115), (410, 70),
    ],
    "head_white_filter": False,
    "arm_l_upper": [
        (350, 445), (398, 445), (397, 540), (392, 610), (385, 645),
        (325, 645), (330, 580), (336, 505),
    ],
    "arm_l_lower": [
        (325, 600), (388, 600), (382, 650), (375, 700), (372, 745), (376, 785),
        (383, 820), (372, 850), (348, 860), (328, 850), (312, 822), (305, 792),
        (312, 762), (320, 735), (323, 700), (324, 660),
    ],
    "arm_r_upper": [
        (622, 440), (700, 440), (708, 510), (708, 590), (704, 645),
        (660, 645), (640, 600), (625, 550), (618, 490),
    ],
    "arm_r_lower": [
        (632, 600), (700, 600), (702, 660), (696, 710), (704, 745), (708, 780),
        (702, 815), (688, 840), (665, 858), (645, 852), (636, 835), (636, 805),
        (644, 790), (648, 765), (644, 735), (642, 700), (638, 660), (632, 630),
    ],
    "eyes": {
        "left": {"center": (478, 150), "axes": (18, 10)},
        "right": {"center": (539, 150), "axes": (19, 10)},
    },
    "pivots_src": {
        "root": (511, 1455),
        "torso": (512, 580),
        "head": (512, 270),
        "skirt": (512, 560),
        "arm_l_upper": (372, 450),
        "arm_l_lower": (352, 610),
        "arm_r_upper": (668, 450),
        "arm_r_lower": (675, 610),
    },
    # 裙腰接缝 → 裙摆，范围放宽一些，后面再用“深色裙布”颜色条件去掉手/皮肤。
    "skirt_poly": [
        (430, 545), (615, 545), (640, 620), (670, 720), (690, 820), (705, 920),
        (722, 1030), (718, 1085), (650, 1098), (560, 1102), (470, 1102), (370, 1092),
        (300, 1078), (294, 1040), (322, 930), (348, 830), (368, 740), (392, 650),
        (408, 590),
    ],
    # 可见小腿区域，用来往上拉伸补裙下的腿。
    "legs_src": (350, 1115, 660, 1370),
}

SKINS = [TEE_JEANS, NAVY_DRESS]


class Transform:
    """原图坐标 → 480x640 画布坐标，人物缩到 560 高、顶部留 50。"""

    def __init__(self, bbox: tuple[int, int, int, int]):
        left, top, right, bottom = bbox
        self.scale = 560.0 / (bottom - top)
        self.offset_x = CANVAS_W / 2 - (left + right) / 2 * self.scale
        self.offset_y = 50.0 - top * self.scale

    def point(self, xy: tuple[float, float]) -> list[float]:
        return [round(self.offset_x + xy[0] * self.scale, 1), round(self.offset_y + xy[1] * self.scale, 1)]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=DEFAULT_OUT, help="输出根目录（相对 m0/）")
    parser.add_argument("--only", default="", help="只生成指定 skin id")
    return parser.parse_args()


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


def poly_mask(shape: tuple[int, int], points: list[tuple[int, int]]) -> np.ndarray:
    mask = np.zeros(shape, np.uint8)
    cv2.fillPoly(mask, [np.array(points, np.int32)], 255)
    return mask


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


def build_skin(skin: dict, root: Path, out_root: Path) -> dict:
    source = root / skin["source"]
    bgr = cv2.imread(str(source), cv2.IMREAD_COLOR)
    if bgr is None:
        raise SystemExit(f"读不到原图：{source}")
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    h, w = rgb.shape[:2]
    alpha = character_alpha(bgr, skin["bbox"])
    rgb = bleed_edge(rgb, alpha)
    transform = Transform(skin["bbox"])

    head_mask = poly_mask((h, w), skin["head_poly"])
    if skin.get("head_white_filter"):
        yy = np.arange(h)[:, None]
        cmin = rgb.min(axis=2).astype(np.int16)
        cmax = rgb.max(axis=2).astype(np.int16)
        white = (yy > 262) & (cmin > 200) & ((cmax - cmin) < 26)
        head_mask[white] = 0

    arm_l_upper_mask = poly_mask((h, w), skin["arm_l_upper"])
    arm_l_lower_mask = poly_mask((h, w), skin["arm_l_lower"])
    arm_r_upper_mask = poly_mask((h, w), skin["arm_r_upper"])
    arm_r_lower_mask = poly_mask((h, w), skin["arm_r_lower"])
    arms_region = cv2.bitwise_or(
        cv2.bitwise_or(arm_l_upper_mask, arm_l_lower_mask),
        cv2.bitwise_or(arm_r_upper_mask, arm_r_lower_mask),
    )

    # 头部底下的身体：保留原 alpha（避免转头露透明洞），把头部区域补成头发/脖子/衣服。
    head_inpaint_mask = cv2.dilate(head_mask, np.ones((5, 5), np.uint8), iterations=1)
    # 背景先统一填成头发的深色，再做补全；否则 cv2.inpaint 会把浅灰背景补进头发后面，
    # 头部贴图半透明边缘就会透出一圈灰白描边（深色桌面上特别明显）。
    hair_like = (head_mask > 0) & (alpha > 0) & (rgb.mean(axis=2) < 95)
    if hair_like.any():
        hair_fill_color = np.median(rgb[hair_like], axis=0).astype(np.uint8)
    else:
        hair_fill_color = np.array([55, 42, 35], np.uint8)
    head_inpaint_src = np.empty_like(rgb)
    head_inpaint_src[:] = hair_fill_color
    head_inpaint_src[alpha > 0] = rgb[alpha > 0]
    body_rgb = cv2.inpaint(head_inpaint_src, head_inpaint_mask, 12, cv2.INPAINT_TELEA)
    body_alpha = alpha.copy()
    body_alpha[arms_region > 0] = 0

    layers: dict[str, Image.Image] = {}
    skirt_seam: tuple[float, float] | None = None

    # 裙装：拆裙摆层 + 把原裙摆区域补成裙里/腿。
    if skin.get("skirt_poly"):
        skirt_region = cv2.bitwise_and(poly_mask((h, w), skin["skirt_poly"]), (alpha > 0).astype(np.uint8) * 255)
        cmax = rgb.max(axis=2).astype(np.int16)
        # 藏青裙布偏蓝（B 不低于 R）；皮肤即便在阴影里也是 R 明显高于 B，
        # 只用亮度阈值会把暗处的手/手臂误当裙布留在裙摆层上。
        r_ch = rgb[..., 0].astype(np.int16)
        b_ch = rgb[..., 2].astype(np.int16)
        skirt_dark = (
            (skirt_region > 0)
            & (cmax < 165)
            & (b_ch >= r_ch + 6)
            & (rgb.mean(axis=2) > 22)  # 很暗的指缝/手影也当非裙布修补
        )
        # 手/手臂原本搭在裙面上：skirt_poly 为了包住裙摆会把他们也圈进来，
        # 但裙摆层的轮廓要按深色裙布逐行重建（左右边界之间填满，填掉手洞，删掉裙外的手形凸起）。
        dark_closed = cv2.morphologyEx(
            skirt_dark.astype(np.uint8) * 255, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)
        )
        dark_closed = cv2.bitwise_and(dark_closed, skirt_region)
        rows = np.where(skirt_region.any(axis=1))[0]
        raw_extents: dict[int, tuple[int, int]] = {}
        fit_rows: list[int] = []
        fit_left: list[int] = []
        fit_right: list[int] = []
        for y in rows:
            xs = np.where(dark_closed[y] > 0)[0]
            if xs.size < 4:
                continue
            raw_extents[int(y)] = (int(xs.min()), int(xs.max()))
            if int(y) <= 1078:
                fit_rows.append(int(y))
                fit_left.append(int(xs.min()))
                fit_right.append(int(xs.max()))
        left_coef = robust_polyfit(fit_rows, fit_left, 2)
        right_coef = robust_polyfit(fit_rows, fit_right, 2)
        skirt_silhouette = np.zeros((h, w), np.uint8)
        for y, (raw_l, raw_r) in raw_extents.items():
            if y <= 1078 and fit_rows:
                xl = int(round(float(np.polyval(left_coef, y)))) - 1
                xr = int(round(float(np.polyval(right_coef, y)))) + 1
            else:
                xl, xr = raw_l - 1, raw_r + 1
            xl = max(0, min(w - 1, xl))
            xr = max(0, min(w - 1, xr))
            skirt_silhouette[y, xl : xr + 1] = 255
        skirt_silhouette = cv2.morphologyEx(skirt_silhouette, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))

        # 裙摆层只在重建出的裙轮廓内取布：保留真实深色裙布的纹理，
# 其余（手、指缝背景、被手挡出的缺口）统一从裙布色修补，避免把背景灰/肤色带进裙摆。
        fabric_color = np.median(rgb[skirt_dark], axis=0).astype(np.uint8) if skirt_dark.any() else np.array([28, 34, 52], np.uint8)
        skirt_base = np.empty_like(rgb)
        skirt_base[:] = fabric_color
        skirt_base[skirt_dark] = rgb[skirt_dark]
        inpaint_mask = ((skirt_silhouette > 0) & ~skirt_dark).astype(np.uint8) * 255
        skirt_clean = cv2.inpaint(skirt_base, cv2.dilate(inpaint_mask, np.ones((5, 5), np.uint8)), 7, cv2.INPAINT_TELEA)
        skirt_alpha = (feather(skirt_silhouette).astype(np.float32) / 255.0) * (alpha.astype(np.float32) / 255.0)
        skirt_alpha = (skirt_alpha * 255.0).clip(0, 255).astype(np.uint8)
        full_skirt = np.array(warp_to_canvas(skirt_clean, skirt_alpha, transform))
        # 裙摆拆两段做次级摆动：上段（腰到中下部）+ 下摆段（带少量重叠），
        # 下摆绕接缝处的独立骨骼转，拖拽时比整片裙摆更晚回正。
        top_src = float(min(raw_extents))
        bottom_src = float(max(raw_extents))
        seam_src = top_src + (bottom_src - top_src) * 0.62
        seam_y = int(round(transform.offset_y + seam_src * transform.scale))
        seam_src_x = float((np.polyval(left_coef, seam_src) + np.polyval(right_coef, seam_src)) / 2.0)
        skirt_seam = (
            round(transform.offset_x + seam_src_x * transform.scale, 1),
            round(transform.offset_y + seam_src * transform.scale, 1),
        )
        overlap = 14
        upper_pixels = full_skirt.copy()
        upper_cut = min(CANVAS_H, seam_y + overlap + 1)
        upper_pixels[upper_cut:, :, :] = 0
        lower_pixels = full_skirt.copy()
        lower_start = max(0, seam_y - overlap)
        lower_pixels[:lower_start, :, :] = 0
        layers["skirt"] = Image.fromarray(upper_pixels, mode="RGBA")
        layers["skirt_hem"] = Image.fromarray(lower_pixels, mode="RGBA")

        under = build_under_skirt(rgb, alpha, skirt_region, skirt_dark, skin)
        fill_region = cv2.dilate(skirt_region, np.ones((7, 7), np.uint8), iterations=1)
        body_rgb[fill_region > 0] = under[fill_region > 0]
        # 手臂多边形可能压在裙面上（手扶裙摆），切手臂时把 body alpha 挖出了洞；
        # 只在重建出的裙轮廓内恢复 alpha，否则裙摆一摆就露背景或露出裙外的手形填充。
        body_alpha[skirt_silhouette > 0] = alpha[skirt_silhouette > 0]

    body_alpha = cv2.GaussianBlur(body_alpha, (0, 0), 0.5)
    layers["body"] = warp_to_canvas(body_rgb, body_alpha, transform)

    # 头部贴图里的眼睛先补成皮肤，眼珠单独出层做视线/眨眼。
    head_rgb, head_alpha = crop_mask(rgb, alpha, head_mask)
    eye_fill = np.zeros((h, w), np.uint8)
    eye_masks: dict[str, np.ndarray] = {}
    for name, spec in skin["eyes"].items():
        em = np.zeros((h, w), np.uint8)
        cv2.ellipse(em, spec["center"], spec["axes"], 0, 0, 360, 255, -1)
        eye_masks[name] = em
        cv2.ellipse(eye_fill, spec["center"], (spec["axes"][0] + 2, spec["axes"][1] + 2), 0, 0, 360, 255, -1)
    head_rgb = cv2.inpaint(head_rgb, cv2.dilate(eye_fill, np.ones((3, 3), np.uint8)), 4, cv2.INPAINT_TELEA)
    layers["head"] = warp_to_canvas(head_rgb, head_alpha, transform)

    layers["arm_l_upper"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_l_upper_mask), transform)
    layers["arm_l_lower"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_l_lower_mask), transform)
    layers["arm_r_upper"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_r_upper_mask), transform)
    layers["arm_r_lower"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_r_lower_mask), transform)

    for name, em in eye_masks.items():
        soft = cv2.GaussianBlur(em, (0, 0), 1.6).astype(np.float32) / 255.0
        eye_alpha = (soft * (alpha.astype(np.float32) / 255.0) * 255.0).clip(0, 255).astype(np.uint8)
        layers[f"eye_{'l' if name == 'left' else 'r'}"] = warp_to_canvas(rgb, eye_alpha, transform)

    skin_dir = out_root / skin["id"]
    skin_dir.mkdir(parents=True, exist_ok=True)
    order = ["body", "skirt", "skirt_hem", "arm_l_upper", "arm_l_lower", "arm_r_upper", "arm_r_lower", "head", "eye_l", "eye_r"]
    for name in order:
        if name in layers:
            save_png(layers[name], skin_dir / f"{name}.png")

    # 试片拼图，方便检查拆层边缘
    checker = np.zeros((CANVAS_H, CANVAS_W, 4), np.uint8)
    yy, xx = np.indices((CANVAS_H, CANVAS_W))
    checker[..., :3] = np.where(((xx // 24 + yy // 24) % 2)[..., None] == 0, 210, 180)
    checker[..., 3] = 255
    preview = Image.fromarray(checker, mode="RGBA")
    for name in order:
        if name in layers:
            preview.alpha_composite(layers[name])
    save_png(preview, out_root.parent / "debug" / f"parts_preview_{skin['id']}.png")

    pivots = {bone: transform.point(xy) for bone, xy in skin["pivots_src"].items()}
    if skirt_seam is not None:
        pivots["skirt_hem"] = [round(skirt_seam[0], 1), round(skirt_seam[1], 1)]
    rig = {
        "id": skin["id"],
        "display_name": skin["display_name"],
        "template": TEMPLATE_REL,
        "textures": {name: f"{name}.png" for name in order if name in layers},
        "pivots": pivots,
        "source": {
            "file": skin["source"],
            "kind": "existing-ootd-manual-parts",
            "ai_generations": 0,
            "notes": "Phase 0 用已有 OOTD 成片 + 手工多边形拆层；正式自动拆层/多次生图在 Phase 1。",
        },
    }
    (skin_dir / "rig.json").write_text(json.dumps(rig, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{skin['id']}] {len(layers)} 个部件 → {skin_dir}")
    return {"id": skin["id"], "name": skin["display_name"], "rig": f"{skin['id']}/rig.json"}


def main() -> int:
    args = parse_args()
    root = Path(__file__).resolve().parents[3]
    out_root = root / args.out
    out_root.mkdir(parents=True, exist_ok=True)

    selected = [skin for skin in SKINS if not args.only or skin["id"] == args.only]
    entries = [build_skin(skin, root, out_root) for skin in selected]
    # 按 id 合并，保留 Phase 1 自动拆层皮肤（例如 ai-dress），不要让重跑 Phase 0 素材把清单覆盖掉。
    skins_path = out_root / "skins.json"
    existing = json.loads(skins_path.read_text(encoding="utf-8")) if skins_path.exists() else {}
    old_entries = existing.get("skins", []) if isinstance(existing, dict) else []
    order_ids: list[str] = []
    merged: dict[str, dict] = {}
    for entry in old_entries:
        if isinstance(entry, dict) and isinstance(entry.get("id"), str) and entry["id"] not in merged:
            merged[entry["id"]] = entry
            order_ids.append(entry["id"])
    for entry in entries:
        if entry["id"] not in merged:
            order_ids.append(entry["id"])
        merged[entry["id"]] = entry
    default_id = existing.get("default") if isinstance(existing, dict) else None
    if default_id not in merged:
        default_id = entries[0]["id"] if entries else order_ids[0]
    (out_root / "skins.json").write_text(
        json.dumps({"default": default_id, "skins": [merged[i] for i in order_ids]}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"已更新 skins.json（共 {len(order_ids)} 套皮肤；本次重建 {len(entries)} 套）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())