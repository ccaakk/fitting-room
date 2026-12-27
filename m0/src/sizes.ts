/**
 * 出图尺寸（分辨率 + 画幅）的唯一来源：.env、模型设置、网页 bootstrap 与试衣用例共用。
 * 一套多拍暂时固定 2K · 2:3（见 ootd.ts 的 OOTD_IMAGE_SIZE），不受这里的目录影响。
 * 默认值与旧硬编码保持一致：2K + 2:3。
 */

export type ImageResolution = '1K' | '2K' | '4K';

export const IMAGE_RESOLUTIONS: readonly ImageResolution[] = ['1K', '2K', '4K'];

/** 常用画幅（Gemini 生图常用集，从竖到横）。 */
export const IMAGE_ASPECT_RATIOS: readonly string[] = [
  '9:16',
  '2:3',
  '3:4',
  '4:5',
  '1:1',
  '5:4',
  '4:3',
  '3:2',
  '16:9',
  '21:9',
];

export interface ImageSize {
  resolution: ImageResolution;
  aspectRatio: string;
}

export interface ImageSizeCatalog {
  default: ImageSize;
  resolutions: ImageResolution[];
  aspectRatios: string[];
}

export const DEFAULT_IMAGE_SIZE: ImageSize = { resolution: '2K', aspectRatio: '2:3' };

export const DEFAULT_IMAGE_SIZE_CATALOG: ImageSizeCatalog = {
  default: DEFAULT_IMAGE_SIZE,
  resolutions: [...IMAGE_RESOLUTIONS],
  aspectRatios: [...IMAGE_ASPECT_RATIOS],
};

export class ImageSizeError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ImageSizeError';
  }
}

export function isImageResolution(raw: unknown): raw is ImageResolution {
  return typeof raw === 'string' && (IMAGE_RESOLUTIONS as readonly string[]).includes(raw);
}

export function isImageAspectRatio(raw: unknown): raw is string {
  return typeof raw === 'string' && IMAGE_ASPECT_RATIOS.includes(raw);
}

/** 严格解析一个尺寸对象：分辨率与画幅都必须在常用白名单内。 */
export function parseImageSize(raw: unknown): ImageSize {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ImageSizeError('出图尺寸必须是 { resolution, aspectRatio } 对象');
  }
  const record = raw as Record<string, unknown>;
  const resolution = typeof record.resolution === 'string' ? record.resolution.trim() : record.resolution;
  const aspectRatio = typeof record.aspectRatio === 'string' ? record.aspectRatio.trim() : record.aspectRatio;
  if (!isImageResolution(resolution)) {
    throw new ImageSizeError('分辨率只允许 1K、2K 或 4K');
  }
  if (!isImageAspectRatio(aspectRatio)) {
    throw new ImageSizeError('不支持的画幅，只允许常用画幅（如 9:16、2:3、1:1、16:9）');
  }
  return { resolution, aspectRatio };
}

/** 从用例 options 里的 relayResolution / relayAspectRatio 反解尺寸；任一项缺失或不合法时返回 undefined。 */
export function imageSizeFromCaseOptions(
  resolution: unknown,
  aspectRatio: unknown,
): ImageSize | undefined {
  if (!isImageResolution(resolution) || !isImageAspectRatio(aspectRatio)) return undefined;
  return { resolution, aspectRatio };
}

/** 规范化目录：去重、按固定顺序排列，默认值必须在启用列表内。 */
export function normalizeImageSizeCatalog(raw: unknown): ImageSizeCatalog {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ImageSizeError('出图尺寸目录必须是 { default, resolutions, aspectRatios } 对象');
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.resolutions)) {
    throw new ImageSizeError('可选分辨率列表必须是数组');
  }
  if (!Array.isArray(record.aspectRatios)) {
    throw new ImageSizeError('可选画幅列表必须是数组');
  }
  const resolutionSet = new Set<ImageResolution>();
  for (const item of record.resolutions) {
    const value = typeof item === 'string' ? item.trim() : item;
    if (!isImageResolution(value)) throw new ImageSizeError('可选分辨率只允许 1K、2K 或 4K');
    resolutionSet.add(value);
  }
  const ratioSet = new Set<string>();
  for (const item of record.aspectRatios) {
    const value = typeof item === 'string' ? item.trim() : item;
    if (!isImageAspectRatio(value)) throw new ImageSizeError('可选画幅里有不支持的画幅值');
    ratioSet.add(value);
  }
  const resolutions = IMAGE_RESOLUTIONS.filter((item) => resolutionSet.has(item));
  const aspectRatios = IMAGE_ASPECT_RATIOS.filter((item) => ratioSet.has(item));
  if (resolutions.length === 0) throw new ImageSizeError('至少需要启用一个分辨率');
  if (aspectRatios.length === 0) throw new ImageSizeError('至少需要启用一个画幅');
  const defaultSize = parseImageSize(record.default);
  if (!resolutions.includes(defaultSize.resolution)) {
    throw new ImageSizeError('默认分辨率必须在启用的分辨率列表里');
  }
  if (!aspectRatios.includes(defaultSize.aspectRatio)) {
    throw new ImageSizeError('默认画幅必须在启用的画幅列表里');
  }
  return { default: defaultSize, resolutions, aspectRatios };
}

function splitList(raw: string): string[] {
  return raw.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean);
}

/** 解析 .env 的尺寸配置；任一变量非法时抛出带变量名的错误。 */
export function imageSizeCatalogFromEnv(readEnv: (name: string) => string | undefined): ImageSizeCatalog {
  const resolutionsRaw = readEnv('RELAY_IMAGE_RESOLUTIONS');
  const ratiosRaw = readEnv('RELAY_IMAGE_ASPECT_RATIOS');
  const resolutions = resolutionsRaw === undefined
    ? [...IMAGE_RESOLUTIONS]
    : splitList(resolutionsRaw);
  const aspectRatios = ratiosRaw === undefined
    ? [...IMAGE_ASPECT_RATIOS]
    : splitList(ratiosRaw);

  const resolutionSet = new Set<ImageResolution>();
  for (const item of resolutions) {
    if (!isImageResolution(item)) {
      throw new ImageSizeError('环境变量 RELAY_IMAGE_RESOLUTIONS 只允许 1K、2K、4K（逗号分隔）');
    }
    resolutionSet.add(item);
  }
  const orderedResolutions = IMAGE_RESOLUTIONS.filter((item) => resolutionSet.has(item));
  if (orderedResolutions.length === 0) {
    throw new ImageSizeError('环境变量 RELAY_IMAGE_RESOLUTIONS 至少要保留一个分辨率');
  }

  const ratioSet = new Set<string>();
  for (const item of aspectRatios) {
    if (!isImageAspectRatio(item)) {
      throw new ImageSizeError(`环境变量 RELAY_IMAGE_ASPECT_RATIOS 包含不支持的画幅：${item}`);
    }
    ratioSet.add(item);
  }
  const orderedRatios = IMAGE_ASPECT_RATIOS.filter((item) => ratioSet.has(item));
  if (orderedRatios.length === 0) {
    throw new ImageSizeError('环境变量 RELAY_IMAGE_ASPECT_RATIOS 至少要保留一个画幅');
  }

  const defaultResolution = readEnv('RELAY_IMAGE_DEFAULT_RESOLUTION')?.trim() || DEFAULT_IMAGE_SIZE.resolution;
  if (!isImageResolution(defaultResolution)) {
    throw new ImageSizeError('环境变量 RELAY_IMAGE_DEFAULT_RESOLUTION 只允许 1K、2K 或 4K');
  }
  if (!orderedResolutions.includes(defaultResolution)) {
    throw new ImageSizeError('环境变量 RELAY_IMAGE_DEFAULT_RESOLUTION 必须在启用的分辨率里');
  }
  const defaultAspectRatio = readEnv('RELAY_IMAGE_DEFAULT_ASPECT_RATIO')?.trim() || DEFAULT_IMAGE_SIZE.aspectRatio;
  if (!isImageAspectRatio(defaultAspectRatio)) {
    throw new ImageSizeError('环境变量 RELAY_IMAGE_DEFAULT_ASPECT_RATIO 不是支持的画幅');
  }
  if (!orderedRatios.includes(defaultAspectRatio)) {
    throw new ImageSizeError('环境变量 RELAY_IMAGE_DEFAULT_ASPECT_RATIO 必须在启用的画幅里');
  }
  return {
    default: { resolution: defaultResolution, aspectRatio: defaultAspectRatio },
    resolutions: orderedResolutions,
    aspectRatios: orderedRatios,
  };
}

/** 读取运行配置里的目录；旧配置字面量没有该字段时回退内置默认目录。 */
export function imageSizeCatalogOf(relay: { imageSize?: ImageSizeCatalog }): ImageSizeCatalog {
  return relay.imageSize ?? DEFAULT_IMAGE_SIZE_CATALOG;
}

export function isImageSizeInCatalog(size: ImageSize, catalog: ImageSizeCatalog): boolean {
  return catalog.resolutions.includes(size.resolution) && catalog.aspectRatios.includes(size.aspectRatio);
}

/** 尺寸不在当前目录时回退目录默认值。 */
export function resolveImageSize(size: ImageSize | undefined, catalog: ImageSizeCatalog): ImageSize {
  return size && isImageSizeInCatalog(size, catalog) ? size : catalog.default;
}