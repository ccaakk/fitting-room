"""自动拆层主流程：正面全身底图 + 视觉几何锚点 → 骨骼部件贴图 / rig 描述 / idle_0 / mini。"""

from __future__ import annotations

import io
import json
import math
import re
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from .anchors import (
    Anchors,
    build_arm_mask,
    build_eye_layer,
    clear_arm_background_gaps,
    eye_axes,
    keep_largest_component,
    refine_eye,
    row_run_width,
    torso_boundaries,
)
from .expressions import check_expression_alignment
from .image_ops import (
    CANVAS_H,
    CANVAS_W,
    Transform,
    bleed_edge,
    build_under_skirt,
    character_alpha,
    crop_mask,
    feather,
    fill_interior_holes,
    png_bytes,
    robust_polyfit,
    trim_floor_shadow,
    warp_to_canvas,
)
from .quality import assess_arm, assess_skirt, skirt_split_masks

PART_ORDER = [
    "body", "skirt", "skirt_hem",
    "arm_l_upper", "arm_l_lower", "arm_r_upper", "arm_r_lower",
    "head", "eye_l", "eye_r",
]
TEMPLATE_PATH = Path(__file__).with_name("template.json")


class FitError(Exception):
    """拆层失败：status 用于 worker 映射 HTTP 状态码，message 可直接给调用方看。"""

    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


def load_template() -> dict:
    return json.loads(TEMPLATE_PATH.read_text(encoding="utf-8"))


def _js_round(value: float) -> int:
    return int(math.floor(value + 0.5))


def _canvas_box_to_window(box: tuple[int, int, int, int], win_w: int, win_h: int) -> list[int]:
    """与 src/pet/frame.ts canvasBoxToWindow 相同的头部窗口换算。"""
    left, top, right, bottom = box
    w = (right - left) / 2
    h = (bottom - top) / 2
    x0 = left / 2
    y0 = top / 2
    head = [
        max(2, _js_round(x0 + 0.06 * w)),
        max(2, _js_round(y0 + 0.02 * h)),
        min(win_w - 2, _js_round(x0 + 0.94 * w)),
        min(win_h - 2, _js_round(y0 + 0.50 * h)),
    ]
    if head[2] - head[0] < 24:
        mid = _js_round((head[0] + head[2]) / 2)
        head[0] = max(2, mid - 12)
        head[2] = min(win_w - 2, mid + 12)
    if head[3] - head[1] < 24:
        head[3] = min(win_h - 2, head[1] + 24)
    return head


def _decode_png(raw: bytes, what: str) -> np.ndarray:
    arr = np.frombuffer(raw, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None:
        raise FitError(f"读不到{what}", 400)
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def _safe_expr_name(name: str) -> str:
    safe = re.sub(r"[^a-z0-9_-]", "_", name.lower()).strip("_")
    return safe[:24]


def _compose_idle(layers: dict[str, Image.Image]) -> Image.Image:
    composite = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    for name in PART_ORDER:
        if name in layers:
            composite.alpha_composite(layers[name])
    return composite


def _canvas_bbox(image: Image.Image) -> tuple[int, int, int, int]:
    alpha = np.array(image.getchannel("A"))
    ys, xs = np.where(alpha >= 24)
    if xs.size == 0:
        raise FitError("拆层结果没有可见人物")
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def _encode(image: Image.Image) -> bytes:
    return png_bytes(image)


def build_rig(
    *,
    skin_id: str,
    skin_name: str,
    plate_png: bytes,
    geometry: dict,
    expressions: list[tuple[str, bytes]],
    canvas: dict | None = None,
    window: dict | None = None,
    want_debug: bool = False,
) -> dict:
    if canvas and (int(canvas.get("w", CANVAS_W)) != CANVAS_W or int(canvas.get("h", CANVAS_H)) != CANVAS_H):
        raise FitError(f"不支持的画布尺寸：{canvas}", 400)
    win_w = int((window or {}).get("w", 240))
    win_h = int((window or {}).get("h", 320))
    if win_w <= 0 or win_h <= 0:
        raise FitError("窗口尺寸无效", 400)
    if not isinstance(geometry, dict):
        raise FitError("缺少几何锚点", 400)

    rgb = _decode_png(plate_png, "入选底图")
    # 生成图常见 1664x2496；模板画布只有 480x640，先等比缩到长边 1536 再做 GrabCut，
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
    floor_shadow_px = trim_floor_shadow(rgb, alpha)
    gap_y0 = min(anchors.shoulder_l[1], anchors.shoulder_r[1]) - 0.02 * h
    gap_y1 = max(anchors.wrist_l[1], anchors.wrist_r[1]) + 0.10 * h
    arm_gap_px = clear_arm_background_gaps(alpha, rgb, gap_y0, gap_y1)
    rgb = bleed_edge(rgb, alpha)
    ys_alpha, xs_alpha = np.where(alpha > 0)
    if xs_alpha.size == 0:
        raise FitError("GrabCut 没有抠出人物")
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
    torso_xl, torso_xr, _, _ = torso_boundaries(anchors, h, arm_half)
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
    elbow_overlap = int(0.03 * h)
    arm_l_upper_mask = cv2.bitwise_and(arm_l_mask, ((Y <= anchors.elbow_l[1] + elbow_overlap) * 255).astype(np.uint8))
    arm_l_lower_mask = cv2.bitwise_and(arm_l_mask, ((Y >= anchors.elbow_l[1] - elbow_overlap) * 255).astype(np.uint8))
    arm_r_upper_mask = cv2.bitwise_and(arm_r_mask, ((Y <= anchors.elbow_r[1] + elbow_overlap) * 255).astype(np.uint8))
    arm_r_lower_mask = cv2.bitwise_and(arm_r_mask, ((Y >= anchors.elbow_r[1] - elbow_overlap) * 255).astype(np.uint8))

    # 2b) 手臂质量门：走廊切到宽袖/布片或左右不可信时整侧放弃，像素留在 body。
    body_px = int((alpha > 0).sum())
    arm_l_check = assess_arm("l", arm_l_upper_mask, arm_l_lower_mask, alpha, body_px)
    arm_r_check = assess_arm("r", arm_r_upper_mask, arm_r_lower_mask, alpha, body_px)
    if not arm_l_check["accepted"]:
        arm_l_mask[:] = 0
        arm_l_upper_mask[:] = 0
        arm_l_lower_mask[:] = 0
    if not arm_r_check["accepted"]:
        arm_r_mask[:] = 0
        arm_r_upper_mask[:] = 0
        arm_r_lower_mask[:] = 0
    arms_region = cv2.bitwise_or(arm_l_mask, arm_r_mask)

    # 3) 头部遮罩：视觉头框外扩 + 颈部/发尾收口曲线，与 alpha 求交
    fbx0, _, fbx1, _ = anchors.face_box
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
        (alpha > 0) & (Y >= head_top) & (Y <= head_bottom_edge) & (X >= head_left) & (X <= head_right)
    ).astype(np.uint8) * 255
    head_mask = cv2.morphologyEx(head_mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    head_mask = cv2.bitwise_and(head_mask, alpha)

    # 4) 眼睛：视觉粗定位 + 暗像素质心修正
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    # 视觉模型常把眼睛半径报小（只给瞳孔/虹膜）：用脸宽比例兜底，避免眼层太小、头部 inpaint 盖不住原眼睛。
    eye_min_r = max(0.16 * face_w, 0.011 * w)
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
    split_report: dict[str, object] = {
        "arms": {"l": arm_l_check, "r": arm_r_check},
    }

    if anchors.has_skirt:
        waist_x, waist_y = anchors.waist
        hem_y = max(anchors.hem_l[1], anchors.hem_r[1])
        arms_dilated = cv2.dilate(arms_region, np.ones((3, 3), np.uint8))
        mask_region = (
            (alpha > 0) & (Y >= waist_y - 0.008 * h) & (Y <= hem_y + 0.012 * h) & (arms_dilated == 0)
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
            raise FitError(f"裙装区域太小，无法拟合裙身轮廓（rows={len(fit_rows)}）")
        left_coef = robust_polyfit(fit_rows, fit_left, 2)
        right_coef = robust_polyfit(fit_rows, fit_right, 2)
        fit_arr = np.asarray(fit_rows, dtype=np.float64)
        fit_residual = float(np.mean(np.concatenate([
            np.abs(np.asarray(fit_left, dtype=np.float64) - np.polyval(left_coef, fit_arr)),
            np.abs(np.asarray(fit_right, dtype=np.float64) - np.polyval(right_coef, fit_arr)),
        ])))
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

        skirt_check = assess_skirt(anchors, alpha, skirt_silhouette, fit_residual)
        legs_box = anchors.legs_box
        legs_top = max(legs_box[1], hem_y + 0.005 * h)
        legs_src = (
            int(np.clip(legs_box[0], 0, w - 1)),
            int(np.clip(legs_top, 0, h - 1)),
            int(np.clip(legs_box[2], 1, w)),
            int(np.clip(legs_box[3], 1, h)),
        )
        if legs_src[3] - legs_src[1] < 0.04 * h or legs_src[2] - legs_src[0] < 0.05 * w:
            skirt_check = {
                "accepted": False,
                "reasons": skirt_check["reasons"] + [f"legsBox 太小，无法补裙下腿：{legs_src}"],
                "metrics": {**skirt_check["metrics"], "legsSrc": list(legs_src)},
            }
        split_report["skirt"] = skirt_check
        if not skirt_check["accepted"]:
            skirt_silhouette[:] = 0
        else:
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
            full_alpha = full_skirt[..., 3]
            upper_alpha, lower_alpha = skirt_split_masks(full_alpha, seam_y)
            upper_pixels = full_skirt.copy()
            upper_pixels[..., 3] = upper_alpha
            lower_pixels = full_skirt.copy()
            lower_pixels[..., 3] = lower_alpha
            layers["skirt"] = Image.fromarray(upper_pixels, mode="RGBA")
            layers["skirt_hem"] = Image.fromarray(lower_pixels, mode="RGBA")

            under = build_under_skirt(
                rgb,
                alpha,
                cv2.bitwise_and(skirt_silhouette, alpha),
                (mask_region > 0) & (alpha > 0),
                {"legs_src": legs_src},
            )
            apply_under = (skirt_silhouette > 0) & (alpha > 0)
            body_rgb[apply_under] = under[apply_under]

    # 6) body：头部/已拆手臂在 RGB 上修补，只去掉躯干外侧的手臂 alpha，内部洞填实
    head_inpaint_mask = cv2.dilate(head_mask, np.ones((5, 5), np.uint8), iterations=1)
    body_rgb = cv2.inpaint(body_rgb, head_inpaint_mask, 12, cv2.INPAINT_TELEA)
    if arms_region.any():
        arm_inpaint_mask = cv2.dilate(arms_region, np.ones((3, 3), np.uint8), iterations=1)
        body_rgb = cv2.inpaint(body_rgb, arm_inpaint_mask, 7, cv2.INPAINT_TELEA)
        inside_torso = (X >= torso_xl[:, None]) & (X <= torso_xr[:, None])
        body_alpha[(arms_region > 0) & ~inside_torso] = 0
    body_alpha = fill_interior_holes(body_alpha)
    body_alpha = cv2.GaussianBlur(body_alpha, (0, 0), 0.5)
    layers["body"] = warp_to_canvas(body_rgb, body_alpha, transform)

    # 7) 头（先补眼睛再做贴图）+ 眼睛层；未通过质量门的手臂不输出
    head_rgb, head_alpha = crop_mask(rgb, alpha, head_mask)
    head_rgb = cv2.inpaint(head_rgb, eye_fill, 4, cv2.INPAINT_TELEA)
    layers["head"] = warp_to_canvas(head_rgb, head_alpha, transform)
    if arm_l_check["accepted"]:
        layers["arm_l_upper"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_l_upper_mask), transform)
        layers["arm_l_lower"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_l_lower_mask), transform)
    if arm_r_check["accepted"]:
        layers["arm_r_upper"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_r_upper_mask), transform)
        layers["arm_r_lower"] = warp_to_canvas(*crop_mask(rgb, alpha, arm_r_lower_mask), transform)
    layers["eye_l"] = build_eye_layer(rgb, alpha, eye_l_center, eye_l_axes, transform)
    layers["eye_r"] = build_eye_layer(rgb, alpha, eye_r_center, eye_r_axes, transform)

    files: dict[str, bytes] = {}
    for name in PART_ORDER:
        if name in layers:
            files[f"{name}.png"] = _encode(layers[name])

    # 8) 表情变体：对齐检查通过后生成扁平表情贴图 expr_<name>_<part>.png
    expressions_rig: dict[str, dict] = {}
    expression_report: dict[str, dict] = {}
    face_box_px = anchors.face_box
    for raw_name, png in expressions:
        safe_name = _safe_expr_name(str(raw_name))
        if not safe_name:
            continue
        report: dict[str, object] = {"name": raw_name}
        if not png:
            report.update({"accepted": False, "reasons": ["表情文件不存在"]})
            expression_report[safe_name] = report
            continue
        vrgb = _decode_png(png, "表情图")
        report["size"] = [int(vrgb.shape[1]), int(vrgb.shape[0])]
        if vrgb.shape[:2] != (h, w):
            vrgb = cv2.resize(vrgb, (w, h), interpolation=cv2.INTER_LANCZOS4)
        check = check_expression_alignment(rgb, vrgb, face_box_px)
        report.update({
            "shift": check["shift"],
            "outsideMeanDiff": check["outsideMeanDiff"],
            "outsideChangedFraction": check["outsideChangedFraction"],
            "insideMeanDiff": check["insideMeanDiff"],
            "insideChangedFraction": check["insideChangedFraction"],
            "accepted": check["accepted"],
            "reasons": check["reasons"],
        })
        if not check["accepted"]:
            expression_report[safe_name] = report
            continue
        aligned = check["alignedRgb"]
        aligned_clean = bleed_edge(aligned, alpha)
        expr_head_rgb, expr_head_alpha = crop_mask(aligned_clean, alpha, head_mask)
        expr_head_rgb = cv2.inpaint(expr_head_rgb, eye_fill, 4, cv2.INPAINT_TELEA)
        head_name = f"expr_{safe_name}_head.png"
        eye_l_name = f"expr_{safe_name}_eye_l.png"
        eye_r_name = f"expr_{safe_name}_eye_r.png"
        files[head_name] = _encode(warp_to_canvas(expr_head_rgb, expr_head_alpha, transform))
        files[eye_l_name] = _encode(build_eye_layer(aligned_clean, alpha, eye_l_center, eye_l_axes, transform))
        files[eye_r_name] = _encode(build_eye_layer(aligned_clean, alpha, eye_r_center, eye_r_axes, transform))
        expressions_rig[safe_name] = {"textures": {"head": head_name, "eye_l": eye_l_name, "eye_r": eye_r_name}}
        expression_report[safe_name] = report

    # 9) 枢轴 + 面部参数 + 布局（idle_0 / mini / head_box / mouth_point）
    center_x = (anchors.shoulder_l[0] + anchors.shoulder_r[0]) / 2
    pivots_src: dict[str, tuple[float, float]] = {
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
        "eye_left": {"center": [round(eye_l_canvas[0] / CANVAS_W, 4), round(eye_l_canvas[1] / CANVAS_H, 4)], "gaze_max": [2.2, 1.2], "blink_scale": 0.1},
        "eye_right": {"center": [round(eye_r_canvas[0] / CANVAS_W, 4), round(eye_r_canvas[1] / CANVAS_H, 4)], "gaze_max": [2.2, 1.2], "blink_scale": 0.1},
    }

    idle = _compose_idle(layers)
    files["idle_0.png"] = _encode(idle)
    idle_bbox = _canvas_bbox(idle)
    head_box = _canvas_box_to_window(idle_bbox, win_w, win_h)
    mouth_point = [
        _js_round((head_box[0] + head_box[2]) / 2),
        max(8, min(win_h - 8, _js_round(head_box[3] - 0.12 * (head_box[3] - head_box[1])))),
    ]
    mini_left = max(0, head_box[0] * 2)
    mini_top = max(0, head_box[1] * 2)
    mini_w = min(CANVAS_W - mini_left, (head_box[2] - head_box[0]) * 2)
    mini_h = min(CANVAS_H - mini_top, (head_box[3] - head_box[1]) * 2)
    files["mini.png"] = _encode(idle.crop((mini_left, mini_top, mini_left + mini_w, mini_top + mini_h)))

    rig: dict[str, object] = {
        "textures": {name: f"{name}.png" for name in PART_ORDER if name in layers},
        "pivots": pivots,
        "face": face_rig,
    }
    if expressions_rig:
        rig["expressions"] = expressions_rig

    report = {
        "skin": skin_id,
        "name": skin_name,
        "imageSize": [w, h],
        "garmentType": anchors.garment,
        "autoBBox": [int(v) for v in auto_bbox],
        "transform": {"scale": round(transform.scale, 5), "offsetX": round(transform.offset_x, 2), "offsetY": round(transform.offset_y, 2)},
        "geometryFallbacks": list(geometry.get("_fallbacks", []) or []),
        "floorShadowPixels": floor_shadow_px,
        "split": split_report,
        "parts": {
            "head": int((head_mask > 0).sum()),
            "arm_l": int((arm_l_mask > 0).sum()),
            "arm_r": int((arm_r_mask > 0).sum()),
            "skirt": int((skirt_silhouette > 0).sum()) if anchors.has_skirt else 0,
        },
        "armHalfWidthPx": round(arm_half, 1),
        "armWidthMeasuredPx": None if not measured else round(measured_half, 1),
        "armGapPixelsCleared": arm_gap_px,
        "eyes": {
            "left": {"guess": [round(anchors.eye_l_guess["cx"], 1), round(anchors.eye_l_guess["cy"], 1)], **{k: v for k, v in eye_l.items() if k not in ("cx", "cy")}, "center": [round(eye_l["cx"], 1), round(eye_l["cy"], 1)], "canvasCenter": eye_l_canvas},
            "right": {"guess": [round(anchors.eye_r_guess["cx"], 1), round(anchors.eye_r_guess["cy"], 1)], **{k: v for k, v in eye_r.items() if k not in ("cx", "cy")}, "center": [round(eye_r["cx"], 1), round(eye_r["cy"], 1)], "canvasCenter": eye_r_canvas},
        },
        "skirt": {"detected": anchors.has_skirt, "fabricColorRgb": skirt_fabric_rgb, "seamCanvas": skirt_seam_canvas},
        "pivots": pivots,
        "face": face_rig,
        "expressions": expression_report,
        "expressionsAccepted": sorted(expressions_rig.keys()),
        "expressionsRejected": sorted(k for k, v in expression_report.items() if not v.get("accepted")),
        "manual_touchups": [],
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
    }

    result: dict[str, object] = {
        "v": 1,
        "rig": rig,
        "template": load_template(),
        "files": files,
        "layout": {"head_box": head_box, "mouth_point": mouth_point},
        "report": report,
    }

    if want_debug:
        result["debug"] = _build_debug(rgb, anchors, head_mask, arm_l_mask, arm_r_mask, skirt_silhouette, eye_l_center, eye_l_axes, eye_r_center, eye_r_axes, layers)
    return result


def _build_debug(rgb, anchors, head_mask, arm_l_mask, arm_r_mask, skirt_silhouette, eye_l_center, eye_l_axes, eye_r_center, eye_r_axes, layers) -> dict:
    h, w = rgb.shape[:2]
    overlay = (rgb.astype(np.float32) * 0.45).astype(np.uint8)
    colors = {"head": (255, 210, 60), "arm_l": (60, 180, 255), "arm_r": (60, 220, 160), "skirt": (80, 255, 120)}
    masks = {"head": head_mask, "arm_l": arm_l_mask, "arm_r": arm_r_mask, "skirt": skirt_silhouette}
    for key, mask in masks.items():
        if mask is None or not mask.any():
            continue
        color = np.array(colors[key], np.float32)
        sel = mask > 0
        overlay[sel] = (overlay[sel].astype(np.float32) * 0.35 + color * 0.65).astype(np.uint8)
    for center, axes in ((eye_l_center, eye_l_axes), (eye_r_center, eye_r_axes)):
        cv2.ellipse(overlay, center, axes, 0, 0, 360, (255, 40, 40), 3)
    for pt in [anchors.neck, anchors.shoulder_l, anchors.shoulder_r, anchors.elbow_l, anchors.elbow_r,
               anchors.wrist_l, anchors.wrist_r, anchors.waist, anchors.hip_l, anchors.hip_r, anchors.hem_l, anchors.hem_r]:
        cv2.circle(overlay, (int(round(pt[0])), int(round(pt[1]))), 5, (255, 0, 255), -1)
    ok, buf = cv2.imencode(".png", cv2.cvtColor(overlay, cv2.COLOR_RGB2BGR))
    overlay_png = buf.tobytes() if ok else b""

    checker = np.zeros((CANVAS_H, CANVAS_W, 4), np.uint8)
    yy, xx = np.indices((CANVAS_H, CANVAS_W))
    checker[..., :3] = np.where(((xx // 24 + yy // 24) % 2)[..., None] == 0, 210, 180)
    checker[..., 3] = 255
    preview = Image.fromarray(checker, mode="RGBA")
    for name in PART_ORDER:
        if name in layers:
            preview.alpha_composite(layers[name])
    return {"overlay_png": overlay_png, "parts_preview_png": _encode(preview)}
