import sharp from 'sharp';

/** 桌宠皮肤统一使用的 480×640 画布、脚底基线和头部窗口几何。 */
export const PET_SKIN_CANVAS_W = 480;
export const PET_SKIN_CANVAS_H = 640;
export const PET_SKIN_BASELINE_Y = 600;
export const PET_SKIN_TOP_PAD = 40;
export const PET_SKIN_WINDOW = { w: 240, h: 320 };
export const PET_SKIN_IDLE_STEP_MS = 420;

export interface AlphaBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const ALPHA_VISIBLE = 24;
const ALPHA_TRANSPARENT = 16;
export const MIN_OPAQUE_RATIO = 0.01;
export const MIN_TRANSPARENT_RATIO = 0.05;

export interface FrameAnalysis {
  width: number;
  height: number;
  bbox: AlphaBox;
  opaqueRatio: number;
  transparentRatio: number;
}

export async function analyzeAlpha(png: Buffer): Promise<FrameAnalysis> {
  const { data, info } = await sharp(png)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error('抠图结果不是 RGBA 图片');
  let left = info.width;
  let top = info.height;
  let right = 0;
  let bottom = 0;
  let opaque = 0;
  let transparent = 0;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const alpha = data[(y * info.width + x) * 4 + 3] ?? 255;
      if (alpha >= ALPHA_VISIBLE) {
        if (x < left) left = x;
        if (y < top) top = y;
        if (x + 1 > right) right = x + 1;
        if (y + 1 > bottom) bottom = y + 1;
      }
      if (alpha >= 250) opaque += 1;
      if (alpha < ALPHA_TRANSPARENT) transparent += 1;
    }
  }
  if (right <= left || bottom <= top) throw new Error('抠图后没有可见人物');
  const total = info.width * info.height;
  return {
    width: info.width,
    height: info.height,
    bbox: { left, top, right, bottom },
    opaqueRatio: opaque / total,
    transparentRatio: transparent / total,
  };
}

export function unionBox(boxes: readonly AlphaBox[]): AlphaBox {
  return boxes.reduce((acc, box) => ({
    left: Math.min(acc.left, box.left),
    top: Math.min(acc.top, box.top),
    right: Math.max(acc.right, box.right),
    bottom: Math.max(acc.bottom, box.bottom),
  }));
}

export function expandBox(box: AlphaBox, width: number, height: number): AlphaBox {
  const padX = Math.max(12, Math.round((box.right - box.left) * 0.06));
  const padY = Math.max(12, Math.round((box.bottom - box.top) * 0.04));
  return {
    left: Math.max(0, box.left - padX),
    top: Math.max(0, box.top - padY),
    right: Math.min(width, box.right + padX),
    bottom: Math.min(height, box.bottom + padY),
  };
}

export function canvasBoxToWindow(box: AlphaBox): [number, number, number, number] {
  const w = (box.right - box.left) / 2;
  const h = (box.bottom - box.top) / 2;
  const x0 = box.left / 2;
  const y0 = box.top / 2;
  const head: [number, number, number, number] = [
    Math.max(2, Math.round(x0 + 0.06 * w)),
    Math.max(2, Math.round(y0 + 0.02 * h)),
    Math.min(PET_SKIN_WINDOW.w - 2, Math.round(x0 + 0.94 * w)),
    Math.min(PET_SKIN_WINDOW.h - 2, Math.round(y0 + 0.50 * h)),
  ];
  if (head[2] - head[0] < 24) {
    const mid = Math.round((head[0] + head[2]) / 2);
    head[0] = Math.max(2, mid - 12);
    head[2] = Math.min(PET_SKIN_WINDOW.w - 2, mid + 12);
  }
  if (head[3] - head[1] < 24) {
    head[3] = Math.min(PET_SKIN_WINDOW.h - 2, head[1] + 24);
  }
  return head;
}

export function buildMotion(): Record<string, unknown> {
  return {
    idle_step_ms: PET_SKIN_IDLE_STEP_MS,
    action_step_ms: 140,
    breath_sy: 1.012,
    bob_px: 0,
    press: {
      squash1: [1.02, 0.97],
      squash2: [1.03, 0.94],
      rebound: [0.99, 1.02],
    },
    jump: {
      stretch: [0.99, 1.03],
      lift_px: 16,
      land: [1.015, 0.975],
    },
  };
}