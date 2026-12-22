/** 中转媒体接口的纯规则：请求参数、提示词、任务号和状态解析。 */
export type RelayVersion = 'flare' | 'sunburst';

export const RELAY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const RELAY_MAX_TOTAL_BASE64_BYTES = 30 * 1024 * 1024;
export const RELAY_MAX_BODY_BYTES = 50 * 1024 * 1024;
export const RELAY_MAX_IMAGES = 4;
export const RELAY_MAX_GARMENTS = RELAY_MAX_IMAGES - 1;

export const RELAY_DEFAULT_BASE_URL = 'https://api.lk888.ai';
export const RELAY_DEFAULT_MODEL = 'tt-image-2.5';
export const RELAY_DEFAULT_UNIT_COST_CNY = 0.05;

export interface RelayGarmentSpec {
  categories: string[];
  detail?: string;
}

export interface RelayStatus {
  state: 'pending' | 'running' | 'success' | 'failed' | 'unknown';
  isFinal: boolean;
  resultUrl?: string;
  resultUrls: string[];
  error?: string;
  refunded?: boolean;
  refundedAmount?: number;
  cost?: number;
  channelGroup?: string;
  durationSeconds?: number;
}

/** 模型名含 banana 时走另一套参数名，也没有 flare/sunburst 版本开关。 */
export function isBananaModel(model: string): boolean {
  return /banana/i.test(model);
}

/** Only the tt-image family exposes a flare/sunburst `version` parameter. */
export function relayVersionParam(model: string, version: RelayVersion): RelayVersion | undefined {
  return isBananaModel(model) ? undefined : version;
}

export function resolveRelayVersion(raw: string | undefined, model: string): RelayVersion {
  if (raw === 'flare' || raw === 'sunburst') return raw;
  if (raw) throw new Error('RELAY_VERSION 只允许 flare 或 sunburst');
  return isBananaModel(model) ? 'sunburst' : 'flare';
}

function fail(message: string): never {
  throw new Error(`[relay] ${message}`);
}

function jsonSnippet(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return String(value);
  }
}

function describeGarment(garment: RelayGarmentSpec, index: number): string {
  const imageNo = index + 2; // image 1 is the person
  const categories = garment.categories;
  const has = (category: string): boolean => categories.includes(category);
  const detail = garment.detail?.trim();

  if (has('dresses')) {
    return `Image ${imageNo}: ${detail ?? 'a dress'}. Replace the person's entire outfit with this dress, keeping the person's legs and footwear visible and natural.`;
  }
  if (has('tops') && (has('bottoms') || has('shoes'))) {
    const items = ['top', 'bottom', 'shoes'].filter((item) => (item === 'top' ? has('tops') : item === 'bottom' ? has('bottoms') : has('shoes')));
    return `Image ${imageNo}: a set of items. Dress the person in every item shown in this image (${items.join(', ')}), matching each item's color, pattern, cut and details.`;
  }
  if (has('outwear')) {
    return `Image ${imageNo}: ${detail ?? 'an outerwear piece'}. Put this jacket or coat over the person's existing top, keeping the top underneath visible.`;
  }
  if (has('tops')) {
    return `Image ${imageNo}: ${detail ?? 'a top garment'}. Replace the person's top with this garment, matching its color, pattern, cut and details.`;
  }
  if (has('bottoms')) {
    return `Image ${imageNo}: ${detail ?? 'a bottom garment'}. Replace the person's trousers or skirt with this garment, matching its color, pattern, cut and details.`;
  }
  if (has('shoes')) {
    return `Image ${imageNo}: ${detail ?? 'shoes'}. Replace the person's footwear with these shoes, matching their color and details.`;
  }
  return `Image ${imageNo}: ${detail ?? 'an item to wear'}. Put this item on the person, matching its color, pattern and details. Keep the person's other clothing unchanged.`;
}

export function buildTryonPrompt(garments: RelayGarmentSpec[]): string {
  if (garments.length === 0) fail('至少需要 1 张衣服图');
  if (garments.length > RELAY_MAX_GARMENTS) fail(`relay 通道最多 ${RELAY_MAX_GARMENTS} 张衣服图（人物图之外）`);

  const lines = garments.map((garment, index) => describeGarment(garment, index));
  return [
    'You are editing a fashion photo. Image 1 is the person.',
    'Keep the same face, hairstyle, skin tone, body shape, pose, viewing angle, hands, feet and background as image 1. Do not change the person\'s identity or pose.',
    'Replace only the clothing as described below:',
    ...lines.map((line) => `- ${line}`),
    'The final image must show exactly one person, full body, keeping the pose and viewing angle from image 1, with photorealistic lighting.',
    'No text, no logo, no watermark, no extra people, no duplicated limbs or hands.',
  ].join('\n');
}

export interface RelayParamsSpec {
  model: string;
  prompt: string;
  banana: boolean;
  /** 非 banana 模型才带；banana 模型为 undefined。 */
  versionParam?: RelayVersion;
  aspectRatio: string;
  resolution: string;
  quality: 'auto';
}

export function buildRelayParamsSpec(input: {
  model: string;
  prompt: string;
  version: RelayVersion;
  aspectRatio?: string;
  resolution?: string;
}): RelayParamsSpec {
  const model = input.model;
  return {
    model,
    prompt: input.prompt,
    banana: isBananaModel(model),
    versionParam: relayVersionParam(model, input.version),
    aspectRatio: input.aspectRatio ?? '2:3',
    resolution: input.resolution ?? '1K',
    quality: 'auto',
  };
}

/** 把受管图片的 data URL 填进参数；原生层按同一形状组装上传请求。 */
export function materializeRelayParams(spec: RelayParamsSpec, images: string[]): Record<string, unknown> {
  if (images.length > RELAY_MAX_IMAGES) fail(`最多 ${RELAY_MAX_IMAGES} 张图片（人物图加衣服图）`);
  if (spec.banana) {
    return { images, aspectRatio: spec.aspectRatio, imageSize: spec.resolution };
  }
  return {
    images,
    aspect_ratio: spec.aspectRatio,
    resolution: spec.resolution,
    quality: spec.quality,
    ...(spec.versionParam ? { version: spec.versionParam } : {}),
  };
}

export function describeRelayImages(
  garments: RelayGarmentSpec[],
  personLabel = 'person',
): string[] {
  return [personLabel, ...garments.map((garment, index) => `garment-${index + 1}`)];
}

export function extractRelayTaskId(json: unknown): string {
  const record = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  if (!record) fail('中转响应不是对象');
  if (record.code !== undefined && Number(record.code) !== 200) {
    fail(`中转创建任务失败 code=${String(record.code)}：${jsonSnippet(json)}`);
  }
  const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
    ? (record.data as Record<string, unknown>)
    : undefined;
  const taskId =
    (typeof data?.task_id === 'string' && data.task_id) ||
    (typeof data?.task_id === 'number' && String(data.task_id)) ||
    (typeof record.task_id === 'string' && record.task_id) ||
    (typeof record.task_id === 'number' && String(record.task_id));
  if (!taskId) fail(`中转响应中没有 task_id：${jsonSnippet(json)}`);
  return taskId;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseRelayStatus(json: unknown): RelayStatus {
  const root = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  const data = root.data && typeof root.data === 'object' && !Array.isArray(root.data)
    ? (root.data as Record<string, unknown>)
    : root;
  const stateRaw = typeof data.state === 'string' ? data.state.toLowerCase() : 'unknown';
  const state = (['pending', 'running', 'success', 'failed'].includes(stateRaw) ? stateRaw : 'unknown') as RelayStatus['state'];

  const resultUrls = Array.isArray(data.result_urls)
    ? data.result_urls.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : [];
  const resultUrl =
    (typeof data.result_url === 'string' && data.result_url) || resultUrls[0] || undefined;

  return {
    state,
    isFinal: data.is_final === true,
    resultUrl,
    resultUrls,
    error: typeof data.error === 'string' && data.error ? data.error : undefined,
    refunded: typeof data.refunded === 'boolean' ? data.refunded : undefined,
    refundedAmount: readNumber(data.refunded_amount),
    cost: readNumber(data.cost),
    channelGroup: typeof data.channel_group === 'string' ? data.channel_group : undefined,
    durationSeconds: readNumber(data.duration_seconds),
  };
}

/** 查询任务时 5xx/429 可以继续等，其他失败应停止轮询。 */
export function shouldRetryRelayPoll(status: number): boolean {
  return status >= 500 || status === 429;
}

/** 下载结果图前的基本保护：只接受 HTTPS，且不是本机/私有地址。 */
export function isAllowedResultUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return false;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  return true;
}
