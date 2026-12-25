import sharp from 'sharp';

/** 网页上传图的硬限制；和中转单张 10MB 限制保持一致。 */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** 上传图长边上限，够试衣使用又不会让 Base64 请求体过大。 */
export const UPLOAD_MAX_EDGE = 2048;
/** 生成结果图（姿势等）的长边上限：保留 2K 细节，4K 也会被限制在这里。 */
export const RESULT_MAX_EDGE = 4096;

/** 统一成 JPEG：自动纠正方向、限制长边、白底、质量 90。 */
async function normalizeToJpeg(input: Buffer, maxEdge: number): Promise<Buffer> {
  if (input.length === 0) throw new Error('上传的图片为空');
  if (input.length > UPLOAD_MAX_BYTES) throw new Error('上传图片不能超过 10MB');

  let sourceMeta;
  try {
    sourceMeta = await sharp(input).metadata();
  } catch {
    throw new Error('上传内容不是可识别的图片');
  }
  if (!sourceMeta.width || !sourceMeta.height) {
    throw new Error('上传内容不是可识别的图片');
  }

  return sharp(input)
    .rotate()
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

/**
 * 把用户上传的图片统一成 JPEG：自动纠正方向、限制长边、白底、质量 90。
 * 输入不是图片或超过 10MB 时抛出中文错误，由调用方转成 4xx。
 */
export async function normalizeUploadImage(input: Buffer): Promise<Buffer> {
  return normalizeToJpeg(input, UPLOAD_MAX_EDGE);
}

/**
 * 多步试衣的中间结果作为下一步 Image 1 前的规范化：不限制输入大小（生成结果可能是大 PNG），
 * 统一成 2048 长边 JPEG，保证下一步满足单张 10MB 和总 Base64 限制。
 */
export async function normalizeChainBaseImage(input: Buffer): Promise<Buffer> {
  if (input.length === 0) throw new Error('上一步生成结果为空');
  let output: Buffer;
  try {
    output = await sharp(input)
      .rotate()
      .resize({
        width: UPLOAD_MAX_EDGE,
        height: UPLOAD_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 90, mozjpeg: true })
      .toBuffer();
  } catch {
    throw new Error('上一步生成结果不是可识别的图片');
  }
  if (output.length > UPLOAD_MAX_BYTES) {
    throw new Error('上一步生成结果规范化后仍超过 10MB');
  }
  return output;
}

/** 生成结果图规范化：与上传图相同流程，但长边上限放到 4096，避免把 2K 结果压回 2048。 */
export async function normalizeResultImage(input: Buffer): Promise<Buffer> {
  return normalizeToJpeg(input, RESULT_MAX_EDGE);
}

/** 身份参考图头部裁切保留的比例：顶部高度、水平居中宽度。 */
const IDENTITY_HEADSHOT_HEIGHT_RATIO = 0.32;
const IDENTITY_HEADSHOT_WIDTH_RATIO = 0.7;
/** 只有竖图（全身照常见比例）才裁头部；方形/横图可能不是全身照，硬裁会切到脸。 */
const IDENTITY_PORTRAIT_MIN_RATIO = 1.15;

export interface IdentityHeadshot {
  bytes: Buffer;
  /** true 表示已裁成头肩照；false 表示原样返回。 */
  cropped: boolean;
}

/**
 * 把模特原始全身照裁成头肩照，只保留脸和发型，移除原图的身体姿势。
 * 试衣时身份参考图只用来锁五官；整张全身照会把原图的站姿一起带进结果，压过选中的姿势。
 * 非竖图或裁切失败时原样返回，不阻断试衣。
 */
export async function cropIdentityHeadshot(input: Buffer): Promise<IdentityHeadshot> {
  try {
    const meta = await sharp(input).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (!width || !height || height < width * IDENTITY_PORTRAIT_MIN_RATIO) {
      return { bytes: input, cropped: false };
    }
    const cropWidth = Math.round(width * IDENTITY_HEADSHOT_WIDTH_RATIO);
    const cropHeight = Math.round(height * IDENTITY_HEADSHOT_HEIGHT_RATIO);
    const bytes = await sharp(input)
      .extract({
        left: Math.round((width - cropWidth) / 2),
        top: 0,
        width: cropWidth,
        height: cropHeight,
      })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 90, mozjpeg: true })
      .toBuffer();
    return { bytes, cropped: true };
  } catch {
    return { bytes: input, cropped: false };
  }
}

export async function normalizeSampleImage(
  input: Buffer,
  width: number,
  height: number,
  background: string,
): Promise<Buffer> {
  const sourceMeta = await sharp(input).metadata();
  if (!sourceMeta.width || !sourceMeta.height) {
    throw new Error('返回内容不是可识别的图片');
  }

  const output = await sharp(input)
    .rotate()
    .resize(width, height, { fit: 'contain', background, position: 'centre' })
    .flatten({ background })
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();

  const outputMeta = await sharp(output).metadata();
  if (outputMeta.format !== 'jpeg' || outputMeta.width !== width || outputMeta.height !== height) {
    throw new Error(
      `样图规范化结果不符合预期：${outputMeta.format} ${outputMeta.width ?? '?'}x${outputMeta.height ?? '?'}`,
    );
  }
  if (output.length > 5 * 1024 * 1024) {
    throw new Error(`样图规范化后仍超过 5MB（${output.length} bytes）`);
  }
  return output;
}
