import sharp from 'sharp';
import {
  expandBox,
  unionBox,
  type AlphaBox,
  type FrameAnalysis,
  type PetSkinCanvasSpec,
  PET_SKIN_CANVAS,
} from './frame.ts';

export interface SkinFrameLayout {
  crop: AlphaBox;
  cropW: number;
  cropH: number;
  scale: number;
  outW: number;
  outH: number;
  left: number;
  top: number;
}

/** 写进 skin.json 的布局记录：追加动作时复用同一裁剪框/缩放/脚底基线，保证新旧帧对齐。 */
export interface StoredAtlasFrameLayout extends SkinFrameLayout {
  /** 生成动作行时单格的像素尺寸（480 母版 512×684，960 母版 1024×1368）。 */
  cellW: number;
  cellH: number;
  /** 帧 PNG/WebP 的画布规格。 */
  canvas: PetSkinCanvasSpec;
}

/**
 * 一组同尺寸帧共用的裁剪框/缩放/脚底基线：全组取外接框，
 * 以 baselineIndex（通常 idle_0）的下沿对齐画布 baseline_y，保留跳跃等相对位移。
 */
export function computeSkinFrameLayout(
  analyses: readonly FrameAnalysis[],
  baselineIndex = 0,
  canvas: PetSkinCanvasSpec = PET_SKIN_CANVAS,
): SkinFrameLayout {
  const first = analyses[baselineIndex];
  if (!first) throw new Error('缺少基线帧分析结果');
  const content = unionBox(analyses.map((item) => item.bbox));
  const crop = expandBox(content, first.width, first.height);
  const cropW = crop.right - crop.left;
  const cropH = crop.bottom - crop.top;
  const baselineBottom = first.bbox.bottom;
  const above = Math.max(1, baselineBottom - crop.top);
  const below = Math.max(0, crop.bottom - baselineBottom);
  let scale = Math.min(
    canvas.w / cropW,
    (canvas.baselineY - canvas.topPad) / above,
  );
  if (below > 0) scale = Math.min(scale, (canvas.h - canvas.baselineY - 2) / below);
  const outW = Math.max(1, Math.round(cropW * scale));
  const outH = Math.max(1, Math.round(cropH * scale));
  const left = Math.round((canvas.w - outW) / 2);
  const top = Math.max(0, Math.round(canvas.baselineY - above * scale));
  return { crop, cropW, cropH, scale, outW, outH, left, top };
}

/** 把一帧抠好的格子按共用布局贴到透明画布（480×640 或 960×1280）上。 */
export async function renderSkinFrame(
  cellPng: Buffer,
  layout: SkinFrameLayout,
  canvas: PetSkinCanvasSpec = PET_SKIN_CANVAS,
): Promise<Buffer> {
  const extracted = await sharp(cellPng)
    .ensureAlpha()
    .extract({ left: layout.crop.left, top: layout.crop.top, width: layout.cropW, height: layout.cropH })
    .resize({ width: layout.outW, height: layout.outH, fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();
  return sharp({
    create: {
      width: canvas.w,
      height: canvas.h,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: extracted, left: layout.left, top: layout.top }])
    .png()
    .toBuffer();
}

/** 把任意尺寸的格子图归一到统一单格尺寸（不同母版/来源的帧混用时保持坐标一致）。 */
export async function normalizeCellSize(cellPng: Buffer, cellW: number, cellH: number): Promise<Buffer> {
  const meta = await sharp(cellPng).metadata();
  if (meta.width === cellW && meta.height === cellH) return cellPng;
  return sharp(cellPng)
    .ensureAlpha()
    .resize({ width: cellW, height: cellH, fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();
}