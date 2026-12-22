export interface NormalizedImage {
  bytes: Uint8Array;
  dataUrl: string;
  width: number;
  height: number;
  mime: 'image/jpeg';
}

export interface ImageOptions {
  maxEdge?: number;
  maxBytes?: number;
  maxPixels?: number;
}

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_MAX_PIXELS = 48_000_000;
export const IMAGE_EDGE = 2048;

export interface ImageProcessor {
  /** 校验、摆正、白底合成、缩放并编码成 JPEG data URL。 */
  normalizeDataUrl(dataUrl: string, options?: ImageOptions): Promise<NormalizedImage>;
}
