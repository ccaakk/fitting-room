import type { AppConfig } from '../config.ts';
import { relayVersionParam, type RelayConfig } from '../config.ts';
import { asRecord, describeError, errorSnippet, HttpError, requestJson, sleep } from '../http.ts';
import type { ProviderRunResult, TestCase } from '../types.ts';

export const RELAY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const RELAY_MAX_TOTAL_BASE64_BYTES = 30 * 1024 * 1024;
export const RELAY_MAX_BODY_BYTES = 50 * 1024 * 1024;
export const RELAY_MAX_IMAGES = 4;
export const RELAY_MAX_GARMENTS = RELAY_MAX_IMAGES - 1;

export interface RelayImage {
  label: string;
  mime: string;
  bytes: Buffer;
}

export interface RelayPlan {
  imageCount: number;
  aspectRatio: string;
  resolution: string;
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

function fail(message: string): never {
  throw new Error(`[relay] ${message}`);
}

export function planRelay(testCase: TestCase): RelayPlan {
  const images = testCase.garmentImages;
  if (images.length === 0) fail('至少需要 1 张衣服图');
  if (images.length > RELAY_MAX_GARMENTS) fail(`relay 通道最多 ${RELAY_MAX_GARMENTS} 张衣服图（人物图之外）`);
  if (testCase.mode === 'single' && images.length !== 1) fail('single 模式只能有 1 张衣服图');
  if (testCase.mode === 'outfit' && images.length > RELAY_MAX_GARMENTS) fail(`outfit 模式最多 ${RELAY_MAX_GARMENTS} 张衣服图`);

  const aspectRatio = testCase.options?.relayAspectRatio ?? '2:3';
  const resolution = testCase.options?.relayResolution ?? '1K';
  return { imageCount: images.length + 1, aspectRatio, resolution };
}

export function estimateRelayCost(config: AppConfig): number {
  return config.relay.unitCostCny;
}

export function toDataUrl(bytes: Buffer, mime: string): string {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function describeGarment(garment: TestCase['garmentImages'][number], index: number): string {
  const imageNo = index + 2; // image 1 is the person
  const categories = garment.categories;
  const has = (category: string): boolean => categories.includes(category as never);
  // detail 由衣柜细分和颜色生成，例如 "a navy dress"；直接替代泛称，避免提示词重复。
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

export function buildRelayPrompt(testCase: TestCase): string {
  const garments = testCase.garmentImages.map((garment, index) =>
    describeGarment(garment, index),
  );

  return [
    'You are editing a fashion photo. Image 1 is the person.',
    'Keep the same face, hairstyle, skin tone, body shape, pose, viewing angle, hands, feet and background as image 1. Do not change the person\'s identity or pose.',
    'Replace only the clothing as described below:',
    ...garments.map((line) => `- ${line}`),
    'The final image must show exactly one person, full body, keeping the pose and viewing angle from image 1, with photorealistic lighting.',
    'No text, no logo, no watermark, no extra people, no duplicated limbs or hands.',
  ].join('\n');
}

export function buildRelayRequest(
  testCase: TestCase,
  config: RelayConfig,
  images: RelayImage[],
): Record<string, unknown> {
  const plan = planRelay(testCase);
  if (images.length !== plan.imageCount) {
    fail(`期望 ${plan.imageCount} 张图，实际 ${images.length} 张`);
  }

  const dataUrls = images.map((image) => {
    if (image.bytes.length === 0) fail(`图片 ${image.label} 为空`);
    if (image.bytes.length > RELAY_MAX_IMAGE_BYTES) {
      fail(`图片 ${image.label} 超过单张 10MB 限制`);
    }
    return toDataUrl(image.bytes, image.mime);
  });

  const totalBase64 = dataUrls.reduce((sum, url) => sum + url.length, 0);
  if (totalBase64 > RELAY_MAX_TOTAL_BASE64_BYTES) fail('所有内联图片合计超过 30MB 限制');

  const model = testCase.options?.relayModel ?? config.model;
  const isBanana = /banana/i.test(model);
  const version = testCase.options?.relayVersion ?? config.version;

  const params: Record<string, unknown> = {
    images: dataUrls,
    ...(isBanana
      ? { aspectRatio: plan.aspectRatio, imageSize: plan.resolution }
      : { aspect_ratio: plan.aspectRatio, resolution: plan.resolution, quality: 'auto' }),
  };
  const versionParam = relayVersionParam(model, version);
  if (versionParam) params.version = versionParam;

  const body = {
    model,
    prompt: buildRelayPrompt(testCase),
    params,
  };

  const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bodyBytes > RELAY_MAX_BODY_BYTES) fail('请求体超过 50MB 限制');
  return body;
}

/** Replace inline Base64 with size summaries so request snapshots never contain image bytes. */
export function sanitizeRelayRequest(body: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(body) as Record<string, unknown>;
  const params = asRecord(clone.params);
  if (params && Array.isArray(params.images)) {
    params.images = params.images.map((value, index) => {
      if (typeof value !== 'string') return value;
      const comma = value.indexOf(',');
      const header = comma >= 0 ? value.slice(0, comma) : 'data:unknown';
      const payload = comma >= 0 ? value.slice(comma + 1) : '';
      // 只统计字节数，不保留任何 Base64 内容。
      const decodedBytes = Buffer.from(payload, 'base64').length;
      return `${header},<${decodedBytes} bytes>`;
    });
    clone.params = params;
  }
  return clone;
}

export function extractRelayTaskId(json: unknown): string {
  const root = asRecord(json);
  if (!root) fail('中转响应不是对象');
  if (root.code !== undefined && Number(root.code) !== 200) {
    fail(`中转创建任务失败 code=${String(root.code)}：${errorSnippet({ status: 200, ok: false, json, text: '' })}`);
  }
  const data = asRecord(root.data);
  const taskId =
    (typeof data?.task_id === 'string' && data.task_id) ||
    (typeof data?.task_id === 'number' && String(data.task_id)) ||
    (typeof root.task_id === 'string' && root.task_id) ||
    (typeof root.task_id === 'number' && String(root.task_id));
  if (!taskId) fail(`中转响应中没有 task_id：${errorSnippet({ status: 200, ok: false, json, text: '' })}`);
  return taskId;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseRelayStatus(json: unknown): RelayStatus {
  const root = asRecord(json) ?? {};
  const data = asRecord(root.data) ?? root;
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

export async function runRelay(
  testCase: TestCase,
  config: AppConfig,
  images: RelayImage[],
): Promise<ProviderRunResult> {
  const body = buildRelayRequest(testCase, config.relay, images);
  return runRelayMedia(config, body);
}

/**
 * 提交任意媒体生成请求并轮询到终态。试衣和姿势生成共用这一段，
 * 调用方只负责组装请求体。
 */
export async function runRelayMedia(
  config: AppConfig,
  body: Record<string, unknown>,
): Promise<ProviderRunResult> {
  if (!config.relay.apiKey) throw new Error('缺少 RELAY_API_KEY（未设置时会回退到 SAMPLE_API_KEY）');

  const startedAt = Date.now();
  const headers = {
    Authorization: `Bearer ${config.relay.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let submit: Awaited<ReturnType<typeof requestJson>>;
  const submitStartedAt = Date.now();
  try {
    submit = await requestJson(
      `${config.relay.baseUrl}/v1/media/generate`,
      { method: 'POST', headers, body: JSON.stringify(body) },
      90_000,
    );
  } catch (error) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }
  const submitLatencyMs = Date.now() - submitStartedAt;

  if (!submit.ok) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json ?? submit.text,
      error: `提交失败 HTTP ${submit.status}: ${errorSnippet(submit)}`,
    };
  }

  let taskId: string;
  try {
    taskId = extractRelayTaskId(submit.json);
  } catch (error) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json,
      error: describeError(error),
    };
  }

  const deadline = startedAt + config.pollTimeoutMs;
  const interval = Math.max(5000, config.pollIntervalMs);
  let rawFinal: unknown = submit.json;
  let lastStatus: RelayStatus | undefined;

  while (Date.now() < deadline) {
    await sleep(interval);

    let poll: Awaited<ReturnType<typeof requestJson>>;
    try {
      poll = await requestJson(
        `${config.relay.baseUrl}/v1/media/status?task_id=${encodeURIComponent(taskId)}`,
        { method: 'GET', headers: { Authorization: `Bearer ${config.relay.apiKey}` } },
        30_000,
      );
    } catch (error) {
      if (error instanceof HttpError) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        error: describeError(error),
      };
    }

    rawFinal = poll.json ?? poll.text;
    if (!poll.ok) {
      if (poll.status >= 500 || poll.status === 429) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        error: `查询失败 HTTP ${poll.status}: ${errorSnippet(poll)}`,
      };
    }

    const status = parseRelayStatus(poll.json);
    lastStatus = status;
    if (!status.isFinal) continue;

    const usage = {
      cost: status.cost,
      refunded: status.refunded,
      refundedAmount: status.refundedAmount,
      channelGroup: status.channelGroup,
      durationSeconds: status.durationSeconds,
    };

    if (status.state === 'success' && status.resultUrl) {
      return {
        status: 'succeeded',
        providerTaskId: taskId,
        resultUrl: status.resultUrl,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        usage,
      };
    }

    return {
      status: 'failed',
      providerTaskId: taskId,
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json,
      rawFinal,
      usage,
      error: status.error ?? (status.state === 'success' ? '任务成功但响应中没有结果图片 URL' : `任务状态 ${status.state}`),
    };
  }

  return {
    status: 'failed',
    providerTaskId: taskId,
    submitLatencyMs,
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit: submit.json,
    rawFinal,
    usage: lastStatus
      ? {
          cost: lastStatus.cost,
          channelGroup: lastStatus.channelGroup,
          durationSeconds: lastStatus.durationSeconds,
        }
      : undefined,
    error: `轮询超时（${config.pollTimeoutMs}ms），任务可能仍在处理，请按 task_id 人工核对`,
  };
}
