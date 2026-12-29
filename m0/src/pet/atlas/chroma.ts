import sharp from 'sharp';
import type { AlphaBox } from '../frame.ts';
import {
  PET_ATLAS_ROW_COLS,
  PET_ATLAS_ROW_H,
  PET_ATLAS_ROW_ROWS,
  PET_ATLAS_ROW_W,
} from './layout.ts';
import { despillGreenEdge } from './green-despill.ts';

/** 生图提示词指定的色键绿（与 prompt.ts 的 PET_ATLAS_KEY_COLOR 一致）。 */
export const PET_ATLAS_KEY_RGB: readonly [number, number, number] = [0, 177, 64];
const KEY_MIN_DIST = 48;
const KEY_MAX_DIST = 96;
const CORNER_MAX_DIST = 90;
const VISIBLE_ALPHA = 24;
const TRANSPARENT_ALPHA = 16;

export interface RawImage {
  data: Buffer;
  width: number;
  height: number;
}

export async function loadRgba(png: Buffer): Promise<RawImage> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error('抠图结果不是 RGBA 图片');
  return { data, width: info.width, height: info.height };
}

function toPng(raw: RawImage): Promise<Buffer> {
  return sharp(raw.data, { raw: { width: raw.width, height: raw.height, channels: 4 } }).png().toBuffer();
}

function colorDistance(r: number, g: number, b: number, key: readonly [number, number, number]): number {
  const dr = r - key[0];
  const dg = g - key[1];
  const db = b - key[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/** 四角各取 4×4 像素求平均，作为实际色键颜色（容忍生图轻微色偏）。 */
function sampleCornerColor(raw: RawImage): readonly [number, number, number] {
  const sums = [0, 0, 0];
  let count = 0;
  const corners: Array<[number, number]> = [
    [0, 0],
    [raw.width - 4, 0],
    [0, raw.height - 4],
    [raw.width - 4, raw.height - 4],
  ];
  for (const [cx, cy] of corners) {
    for (let y = cy; y < cy + 4; y += 1) {
      for (let x = cx; x < cx + 4; x += 1) {
        const i = (y * raw.width + x) * 4;
        sums[0]! += raw.data[i]!;
        sums[1]! += raw.data[i + 1]!;
        sums[2]! += raw.data[i + 2]!;
        count += 1;
      }
    }
  }
  return [Math.round(sums[0]! / count), Math.round(sums[1]! / count), Math.round(sums[2]! / count)];
}

export interface KeyBackgroundResult {
  png: Buffer;
  keyed: boolean;
  foregroundRatio: number;
  transparentRatio: number;
}

/**
 * 色键去背：离背景色近的像素透明、边缘带宽渐变并按绿幕压回绿色溢出，
 * 全透明像素 RGB 清零（不给透明像素留隐藏颜色）。
 */
export async function keyAtlasBackground(png: Buffer): Promise<KeyBackgroundResult> {
  const raw = await loadRgba(png);
  const sampled = sampleCornerColor(raw);
  const cornerClose = colorDistance(sampled[0], sampled[1], sampled[2], PET_ATLAS_KEY_RGB) <= CORNER_MAX_DIST;
  const key = cornerClose ? sampled : PET_ATLAS_KEY_RGB;
  const isGreenKey = key[1] > key[0] && key[1] > key[2];
  const { data, width, height } = raw;
  let visible = 0;
  let transparent = 0;
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    const a = data[p + 3]!;
    if (a < TRANSPARENT_ALPHA) {
      data[p] = 0;
      data[p + 1] = 0;
      data[p + 2] = 0;
      data[p + 3] = 0;
      transparent += 1;
      continue;
    }
    const d = colorDistance(data[p]!, data[p + 1]!, data[p + 2]!, key);
    if (d < KEY_MIN_DIST) {
      data[p] = 0;
      data[p + 1] = 0;
      data[p + 2] = 0;
      data[p + 3] = 0;
      transparent += 1;
      continue;
    }
    if (d < KEY_MAX_DIST) {
      const t = (d - KEY_MIN_DIST) / (KEY_MAX_DIST - KEY_MIN_DIST);
      data[p + 3] = Math.max(0, Math.round(a * t));
      if (isGreenKey) data[p + 1] = Math.min(data[p + 1]!, Math.max(data[p]!, data[p + 2]!) + 8);
    }
    if (data[p + 3]! >= VISIBLE_ALPHA) visible += 1;
  }
  if (isGreenKey) despillGreenEdge(raw, true);
  const total = width * height;
  const foregroundRatio = visible / total;
  const transparentRatio = transparent / total;
  const keyed = cornerClose && foregroundRatio >= 0.02 && foregroundRatio <= 0.85 && transparentRatio >= 0.15;
  return { png: await toPng(raw), keyed, foregroundRatio, transparentRatio };
}

/** 按 alpha 清零全透明像素的残留 RGB（matte 服务输出也过一遍）。 */
export async function zeroTransparentRgb(png: Buffer): Promise<Buffer> {
  const raw = await loadRgba(png);
  const { data } = raw;
  for (let i = 0; i < raw.width * raw.height; i += 1) {
    if (data[i * 4 + 3]! === 0) {
      data[i * 4] = 0;
      data[i * 4 + 1] = 0;
      data[i * 4 + 2] = 0;
    }
  }
  return toPng(raw);
}

export interface AtlasCellAssessment {
  ok: boolean;
  problems: string[];
  width: number;
  height: number;
  bbox: AlphaBox;
  foregroundRatio: number;
  transparentRatio: number;
  mainComponentShare: number;
  touchesEdge: boolean;
}

/** 逐格质检：前景占比、透明背景、触边裁切、多连通域（重影/多余肢体）、人物过小。 */
export async function assessAtlasCell(png: Buffer): Promise<AtlasCellAssessment> {
  const raw = await loadRgba(png);
  const { data, width, height } = raw;
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  let visible = 0;
  let transparent = 0;
  let touchesEdge = false;
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const alpha = data[index * 4 + 3]!;
      if (alpha < TRANSPARENT_ALPHA) transparent += 1;
      if (alpha < VISIBLE_ALPHA) continue;
      visible += 1;
      mask[index] = 1;
      if (x < left) left = x;
      if (y < top) top = y;
      if (x + 1 > right) right = x + 1;
      if (y + 1 > bottom) bottom = y + 1;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesEdge = true;
    }
  }
  const bbox: AlphaBox = { left, top, right, bottom };
  const total = width * height;
  const foregroundRatio = visible / total;
  const transparentRatio = transparent / total;
  let mainComponentShare = 0;
  if (visible > 0) {
    let largest = 0;
    const stack: number[] = [];
    for (let start = 0; start < mask.length; start += 1) {
      if (mask[start] !== 1) continue;
      let size = 0;
      mask[start] = 2;
      stack.push(start);
      while (stack.length > 0) {
        const current = stack.pop()!;
        size += 1;
        const cx = current % width;
        const cy = (current - cx) / width;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            const ni = ny * width + nx;
            if (mask[ni] === 1) {
              mask[ni] = 2;
              stack.push(ni);
            }
          }
        }
      }
      if (size > largest) largest = size;
    }
    mainComponentShare = largest / visible;
  }

  const problems: string[] = [];
  if (visible === 0) problems.push('格子为空（没有可见人物）');
  if (transparentRatio < 0.15) {
    problems.push(`背景不够透明（透明像素仅占 ${(transparentRatio * 100).toFixed(1)}%）`);
  }
  if (visible > 0 && (foregroundRatio < 0.04 || foregroundRatio > 0.75)) {
    problems.push(`人物像素占比异常（${(foregroundRatio * 100).toFixed(1)}%）`);
  }
  if (visible > 0 && (right - left < width * 0.08 || bottom - top < height * 0.35)) {
    problems.push('人物过小或被裁切');
  }
  if (touchesEdge) problems.push('人物触到格子边缘，可能被裁切');
  if (visible > 0 && mainComponentShare < 0.9) {
    problems.push('存在多个连通域（可能有重影或多余肢体）');
  }
  return {
    ok: problems.length === 0,
    problems,
    width,
    height,
    bbox,
    foregroundRatio,
    transparentRatio,
    mainComponentShare,
    touchesEdge,
  };
}

export interface CutoutResult {
  png: Buffer;
  method: 'key' | 'matte';
  assessment: AtlasCellAssessment;
}

/** 单格抠图：先尝试色键；背景不是色键时回退 matte 服务，仍失败则抛错。 */
export async function cutoutAtlasCell(
  cell: Buffer,
  options: { matte?: (png: Buffer) => Promise<Buffer> } = {},
): Promise<CutoutResult> {
  const keyed = await keyAtlasBackground(cell);
  if (keyed.keyed) {
    return { png: keyed.png, method: 'key', assessment: await assessAtlasCell(keyed.png) };
  }
  if (!options.matte) {
    throw new Error('色键背景检测失败：四角不是指定绿幕颜色或背景占比异常');
  }
  const matted = await zeroTransparentRgb(await options.matte(cell));
  return { png: matted, method: 'matte', assessment: await assessAtlasCell(matted) };
}

/**
 * 把动作行整图归一到目标条带尺寸（默认 2048×1368，4K 母版传 4096×2736）
 * 并裁成 4×2 共 8 格（默认单格 512×684，4K 为 1024×1368 RGBA PNG）。
 */
export async function sliceAtlasRowStrip(
  png: Buffer,
  target?: { width: number; height: number },
): Promise<Buffer[]> {
  const stripW = target?.width ?? PET_ATLAS_ROW_W;
  const stripH = target?.height ?? PET_ATLAS_ROW_H;
  const cellW = stripW / PET_ATLAS_ROW_COLS;
  const cellH = stripH / PET_ATLAS_ROW_ROWS;
  let normalized: Buffer;
  try {
    normalized = await sharp(png, { animated: false }).rotate().png().toBuffer();
  } catch (error) {
    throw new Error(`动作行图无法解码：${error instanceof Error ? error.message : String(error)}`);
  }
  const meta = await sharp(normalized).metadata();
  if (!meta.width || !meta.height || meta.width < 256 || meta.height < 128) {
    throw new Error(`动作行图分辨率过低（${meta.width ?? 0}×${meta.height ?? 0}）`);
  }
  const sheet = await sharp(normalized).resize({ width: stripW, height: stripH, fit: 'fill' }).png().toBuffer();
  const cells: Buffer[] = [];
  for (let row = 0; row < PET_ATLAS_ROW_ROWS; row += 1) {
    for (let col = 0; col < PET_ATLAS_ROW_COLS; col += 1) {
      cells.push(
        await sharp(sheet)
          .extract({
            left: col * cellW,
            top: row * cellH,
            width: cellW,
            height: cellH,
          })
          .png()
          .toBuffer(),
      );
    }
  }
  return cells;
}

export function mirrorAtlasCell(png: Buffer): Promise<Buffer> {
  return sharp(png).flop().png().toBuffer();
}
