import sharp from 'sharp';
import {
  expandBox,
  unionBox,
  type AlphaBox,
  type FrameAnalysis,
  PET_SKIN_BASELINE_Y,
  PET_SKIN_CANVAS_H,
  PET_SKIN_CANVAS_W,
  PET_SKIN_TOP_PAD,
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

/**
 * 一组同尺寸帧共用的裁剪框/缩放/脚底基线：全组取外接框，
 * 以 baselineIndex（通常 idle_0）的下沿对齐 480×640 画布的 baseline_y，保留跳跃等相对位移。
 */
export function computeSkinFrameLayout(analyses: readonly FrameAnalysis[], baselineIndex = 0): SkinFrameLayout {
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
    PET_SKIN_CANVAS_W / cropW,
    (PET_SKIN_BASELINE_Y - PET_SKIN_TOP_PAD) / above,
  );
  if (below > 0) scale = Math.min(scale, (PET_SKIN_CANVAS_H - PET_SKIN_BASELINE_Y - 2) / below);
  const outW = Math.max(1, Math.round(cropW * scale));
  const outH = Math.max(1, Math.round(cropH * scale));
  const left = Math.round((PET_SKIN_CANVAS_W - outW) / 2);
  const top = Math.max(0, Math.round(PET_SKIN_BASELINE_Y - above * scale));
  return { crop, cropW, cropH, scale, outW, outH, left, top };
}

/** 把一帧抠好的格子按共用布局贴到 480×640 透明画布上。 */
export async function renderSkinFrame(cellPng: Buffer, layout: SkinFrameLayout): Promise<Buffer> {
  const extracted = await sharp(cellPng)
    .ensureAlpha()
    .extract({ left: layout.crop.left, top: layout.crop.top, width: layout.cropW, height: layout.cropH })
    .resize({ width: layout.outW, height: layout.outH, fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();
  return sharp({
    create: {
      width: PET_SKIN_CANVAS_W,
      height: PET_SKIN_CANVAS_H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: extracted, left: layout.left, top: layout.top }])
    .png()
    .toBuffer();
}
