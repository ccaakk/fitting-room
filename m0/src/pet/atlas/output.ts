import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { composeAtlasSkin, type ComposeAtlasResult } from './compose.ts';
import { PET_ATLAS_COLS, PET_ATLAS_H, PET_ATLAS_ROWS, PET_ATLAS_W } from './layout.ts';
import type { PetSkinCanvasSpec } from '../frame.ts';
import { PET_ATLAS_KEY_COLOR } from './prompt.ts';
import type { AtlasRowResult } from './rows.ts';

export interface AtlasOutputMeta {
  skinId: string;
  displayName: string;
  description?: string;
  /** 目标母版画布；缺省 480×640。 */
  canvas?: PetSkinCanvasSpec;
}

/** 合成图集并写入 runDir（result.png / spritesheet.webp / atlas-summary.json）。 */
export async function writeComposedAtlas(
  runDir: string,
  rows: readonly AtlasRowResult[],
  meta: AtlasOutputMeta,
): Promise<{ compose: ComposeAtlasResult; atlasPng: Buffer }> {
  const compose = await composeAtlasSkin({
    rows: rows.map(({ action, frames }) => ({ action, frames })),
    slug: meta.skinId,
    displayName: meta.displayName,
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.canvas ? { canvas: meta.canvas } : {}),
  });
  const webp = compose.files.get('spritesheet.webp');
  if (!webp) throw new Error('图集合成失败：缺少 spritesheet.webp');
  const atlasPng = await sharp(webp).png().toBuffer();
  writeFileSync(join(runDir, 'result.png'), atlasPng);
  writeFileSync(join(runDir, 'spritesheet.webp'), webp);
  writeFileSync(
    join(runDir, 'atlas-summary.json'),
    `${JSON.stringify({
      cols: PET_ATLAS_COLS,
      rows: PET_ATLAS_ROWS,
      width: PET_ATLAS_W,
      height: PET_ATLAS_H,
      keyColor: PET_ATLAS_KEY_COLOR,
      ...compose.report,
    }, null, 2)}\n`,
    'utf8',
  );
  return { compose, atlasPng };
}
