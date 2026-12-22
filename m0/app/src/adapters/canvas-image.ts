import type { ImageOptions, ImageProcessor, NormalizedImage } from '../ports/images.ts';
import { IMAGE_EDGE, IMAGE_MAX_BYTES, IMAGE_MAX_PIXELS } from '../ports/images.ts';
import { AppError, bytesFromDataUrl } from '../util.ts';

/**
 * Android WebView 和浏览器共用的图片规范化。
 * 和服务端 sharp 流程一致：方向自动摆正、白底、长边限制、JPEG。
 */
export class CanvasImageProcessor implements ImageProcessor {
  async normalizeDataUrl(dataUrl: string, options: ImageOptions = {}): Promise<NormalizedImage> {
    const maxEdge = options.maxEdge ?? IMAGE_EDGE;
    const maxBytes = options.maxBytes ?? IMAGE_MAX_BYTES;
    const maxPixels = options.maxPixels ?? IMAGE_MAX_PIXELS;

    let parsed: { bytes: Uint8Array; mime: string };
    try {
      parsed = bytesFromDataUrl(dataUrl);
    } catch {
      throw new AppError('请选择 JPEG、PNG 或 WebP 图片');
    }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(parsed.mime)) {
      throw new AppError('只支持 JPEG、PNG 或 WebP 图片');
    }
    if (parsed.bytes.length === 0) throw new AppError('图片为空');
    if (parsed.bytes.length > maxBytes) throw new AppError(`图片不能超过 ${Math.round(maxBytes / 1024 / 1024)}MB`);

    const image = await loadImage(dataUrl);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) throw new AppError('无法读取图片尺寸，请换一张图片');
    if (width * height > maxPixels) throw new AppError('图片像素过大，请换一张或先压缩');

    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new AppError('当前设备无法处理图片');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, targetWidth, targetHeight);
    context.drawImage(image, 0, 0, targetWidth, targetHeight);

    for (const quality of [0.9, 0.84, 0.76]) {
      const out = canvas.toDataURL('image/jpeg', quality);
      const bytes = bytesFromDataUrl(out).bytes;
      if (bytes.length <= maxBytes) {
        return { bytes, dataUrl: out, width: targetWidth, height: targetHeight, mime: 'image/jpeg' };
      }
    }
    throw new AppError('压缩后图片仍然过大，请换一张图片');
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new AppError('无法解码这张图片，请换一张 JPEG、PNG 或 WebP'));
    image.src = src;
  });
}
