import { existsSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import sharp from 'sharp';

/** 缩略图允许的宽度（列表 320、灯箱 1024）；只认白名单，避免任意尺寸把磁盘和 CPU 打满。 */
export const THUMB_WIDTHS = [160, 320, 480, 640, 1024] as const;
/** 缩略图压缩质量：列表小图够用。 */
const THUMB_QUALITY = 70;
/** 缩略图 URL 由 runId 或 ?v= 版本号区分，内容不会变，可以放心让浏览器长缓存。 */
export const THUMB_CACHE_CONTROL = 'private, max-age=2592000, immutable';

export class ThumbWidthError extends Error {
  constructor() {
    super(`w 必须是 ${THUMB_WIDTHS.join('/')} 之一`);
    this.name = 'ThumbWidthError';
  }
}

/** 解析 ?w=：没给返回 undefined，非白名单值抛 ThumbWidthError。 */
export function parseThumbWidth(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || !(THUMB_WIDTHS as readonly number[]).includes(value)) {
    throw new ThumbWidthError();
  }
  return value;
}

/** 缩略图与原图同目录，作为旁路文件存放，例如 result.png.thumb-320.jpg。 */
export function thumbPathFor(sourcePath: string, width: number): string {
  return join(dirname(sourcePath), `${basename(sourcePath)}.thumb-${width}.jpg`);
}

/**
 * 取原图的缩略图，必要时现场生成并写回磁盘复用；失败返回 undefined，由调用方回退原图。
 * 原图被更新（mtime 变新）会重新生成，衣柜编辑后不会拿到旧图。
 */
export async function ensureThumb(sourcePath: string, width: number): Promise<string | undefined> {
  const thumbPath = thumbPathFor(sourcePath, width);
  try {
    const sourceStat = statSync(sourcePath);
    if (existsSync(thumbPath) && statSync(thumbPath).mtimeMs >= sourceStat.mtimeMs) return thumbPath;
    const bytes = await sharp(sourcePath)
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality: THUMB_QUALITY, mozjpeg: true })
      .toBuffer();
    const tempPath = `${thumbPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tempPath, bytes);
    renameSync(tempPath, thumbPath);
    return thumbPath;
  } catch {
    return undefined;
  }
}
