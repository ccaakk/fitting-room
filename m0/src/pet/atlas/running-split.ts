import sharp from 'sharp';
import { PET_ATLAS_ROW_CELL_H, PET_ATLAS_ROW_CELL_W } from './layout.ts';

/** 把跑步半程的 2×2 四格图归一并裁成 4 格（顺序：左上、右上、左下、右下）。 */
export async function sliceAtlasRunningHalf(png: Buffer): Promise<Buffer[]> {
  let normalized: Buffer;
  try {
    normalized = await sharp(png, { animated: false }).rotate().png().toBuffer();
  } catch (error) {
    throw new Error(`跑步半程图无法解码：${error instanceof Error ? error.message : String(error)}`);
  }
  const meta = await sharp(normalized).metadata();
  const width = PET_ATLAS_ROW_CELL_W * 2;
  const height = PET_ATLAS_ROW_CELL_H * 2;
  if (!meta.width || !meta.height || meta.width < width / 2 || meta.height < height / 2) {
    throw new Error(`跑步半程图分辨率过低（${meta.width ?? 0}×${meta.height ?? 0}）`);
  }
  const sheet = await sharp(normalized).resize({ width, height, fit: 'fill' }).png().toBuffer();
  const cells: Buffer[] = [];
  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < 2; col += 1) {
      cells.push(
        await sharp(sheet)
          .extract({
            left: col * PET_ATLAS_ROW_CELL_W,
            top: row * PET_ATLAS_ROW_CELL_H,
            width: PET_ATLAS_ROW_CELL_W,
            height: PET_ATLAS_ROW_CELL_H,
          })
          .png()
          .toBuffer(),
      );
    }
  }
  return cells;
}