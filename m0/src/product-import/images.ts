import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const PRODUCT_IMAGE_MAX_INPUT_BYTES = 15 * 1024 * 1024;
export const PRODUCT_IMAGE_MAX_PIXELS = 40_000_000;
export const PRODUCT_IMAGE_MAX_EDGE = 2048;
export const PRODUCT_IMAGE_THUMB_EDGE = 480;

export interface ProcessedProductImage {
  full: Buffer;
  thumb: Buffer;
  width: number;
  height: number;
  hash: string;
}

/**
 * 把从商品页拉到的图片规范成白底 JPEG 主图和缩略图。
 * 拒绝 SVG/GIF/动图、损坏数据、超大像素和超过 15MB 的输入。
 */
export async function processProductImage(input: Buffer): Promise<ProcessedProductImage> {
  if (input.length === 0) throw new Error('图片内容为空');
  if (input.length > PRODUCT_IMAGE_MAX_INPUT_BYTES) throw new Error('图片文件过大');

  let sourceMeta;
  try {
    sourceMeta = await sharp(input, { limitInputPixels: PRODUCT_IMAGE_MAX_PIXELS, animated: false }).metadata();
  } catch {
    throw new Error('图片不是可识别的格式');
  }
  if (!sourceMeta.width || !sourceMeta.height) throw new Error('图片不是可识别的格式');
  if (!['jpeg', 'png', 'webp'].includes(sourceMeta.format ?? '')) {
    throw new Error('图片格式不受支持，只接受 JPEG、PNG、WebP');
  }
  if ((sourceMeta.pages ?? 1) > 1) throw new Error('不支持动图');

  let full: Buffer;
  try {
    full = await sharp(input, { limitInputPixels: PRODUCT_IMAGE_MAX_PIXELS, animated: false })
      .rotate()
      .resize({
        width: PRODUCT_IMAGE_MAX_EDGE,
        height: PRODUCT_IMAGE_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 88, mozjpeg: true })
      .toBuffer();
  } catch {
    throw new Error('图片不是可识别的格式');
  }

  const fullMeta = await sharp(full).metadata();
  if (!fullMeta.width || !fullMeta.height) throw new Error('图片不是可识别的格式');

  const thumb = await sharp(full)
    .resize({
      width: PRODUCT_IMAGE_THUMB_EDGE,
      height: PRODUCT_IMAGE_THUMB_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();

  return {
    full,
    thumb,
    width: fullMeta.width,
    height: fullMeta.height,
    hash: createHash('sha256').update(full).digest('hex'),
  };
}
