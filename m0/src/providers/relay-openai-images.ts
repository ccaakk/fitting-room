import type { AppConfig } from '../config.ts';
import { requireRelayBaseUrl } from '../config.ts';
import { asRecord, describeError, errorSnippet, HttpError, redactUrlsDeep, requestJson, sleep, type JsonResponse } from '../http.ts';
import type { ProviderRunResult } from '../types.ts';

/** 与 relay-media 的图片上限一致：单张 10MB、内联合计 30MB。 */
export const OPENAI_IMAGES_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const OPENAI_IMAGES_MAX_TOTAL_BASE64_BYTES = 30 * 1024 * 1024;
/** 同步协议单次请求超时下限：gpt-image 同步出图通常 20~30 秒到 1~2 分钟。 */
export const OPENAI_IMAGES_SYNC_TIMEOUT_MS = 180_000;

/** 与 relay-media.sniffImageMime 相同；单独实现，避免两个协议模块互相引用。 */
function sniffMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  return undefined;
}

interface InlineImage {
  mime: string;
  bytes: Buffer;
}

interface OpenAiImagesInput {
  model: string;
  prompt: string;
  images: InlineImage[];
  aspectRatio: string;
  /** 试衣/姿势/多拍请求里的分辨率（1K/2K/4K）；缺省或非法时为 undefined。 */
  resolution?: '1K' | '2K' | '4K';
}

function fail(message: string): never {
  throw new Error(message);
}

/** 把构建器统一的 params.images（data URL 数组）解析成可内联/可上传的图片。 */
function readInput(body: Record<string, unknown>, fallbackModel: string): OpenAiImagesInput {
  const params = asRecord(body.params) ?? {};
  const rawImages = Array.isArray(params.images)
    ? params.images
    : Array.isArray(body.images)
      ? body.images
      : [];
  const images: InlineImage[] = [];
  let totalBase64 = 0;
  rawImages.forEach((value, index) => {
    if (typeof value !== 'string' || !value.trim()) fail(`参考图 ${index + 1} 不是有效的 data URL`);
    const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(value);
    if (!match || !match[2]) fail(`参考图 ${index + 1} 只支持 base64 data URL`);
    const payload = match[3]!.replace(/\s+/g, '');
    const bytes = Buffer.from(payload, 'base64');
    if (bytes.length === 0) fail(`参考图 ${index + 1} 解码后为空`);
    if (bytes.length > OPENAI_IMAGES_MAX_IMAGE_BYTES) fail(`参考图 ${index + 1} 超过单张 10MB 限制`);
    totalBase64 += value.length;
    const declared = (match[1] ?? '').toLowerCase();
    const mime = /^image\/[a-z0-9.+-]+$/.test(declared) ? declared : (sniffMime(bytes) ?? 'image/jpeg');
    images.push({ mime, bytes });
  });
  if (totalBase64 > OPENAI_IMAGES_MAX_TOTAL_BASE64_BYTES) fail('所有内联图片合计超过 30MB 限制');

  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : fallbackModel;
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  const aspectRatio =
    (typeof params.aspect_ratio === 'string' && params.aspect_ratio) ||
    (typeof params.aspectRatio === 'string' && params.aspectRatio) ||
    '1:1';
  const rawResolution =
    (typeof params.resolution === 'string' && params.resolution) ||
    (typeof params.imageSize === 'string' && params.imageSize) ||
    '';
  const normalizedResolution = rawResolution.trim().toUpperCase();
  const resolution =
    normalizedResolution === '1K' || normalizedResolution === '2K' || normalizedResolution === '4K'
      ? normalizedResolution
      : undefined;
  return { model, prompt, images, aspectRatio, ...(resolution ? { resolution } : {}) };
}

/** 把试衣/姿势用的纵横比映射到 OpenAI Images 的标准尺寸（gpt-image 系列支持 1024x1024、1024x1536、1536x1024）。 */
export function openAiImagesSize(aspectRatio: string | undefined): string {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/i.exec(aspectRatio ?? '');
  if (!match) return 'auto';
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0 && height > 0)) return 'auto';
  if (Math.abs(width - height) / Math.max(width, height) <= 0.1) return '1024x1024';
  return width > height ? '1536x1024' : '1024x1536';
}

/** 同步网关（必安等）按具体像素出图：长边随分辨率取 1280 / 2048 / 3840，取整到 16 的倍数。 */
const CONCRETE_LONG_EDGE = { '1K': 1280, '2K': 2048, '4K': 3840 } as const;
const CONCRETE_EDGE_STEP = 16;
const CONCRETE_MAX_EDGE = 3840;
const CONCRETE_MAX_ASPECT = 3;
const CONCRETE_MIN_PIXELS = 655_360;
const CONCRETE_MAX_PIXELS = 8_294_400;

function roundEdge(value: number, mode: 'round' | 'ceil' | 'floor'): number {
  const scaled = value / CONCRETE_EDGE_STEP;
  const rounded = mode === 'ceil' ? Math.ceil(scaled) : mode === 'floor' ? Math.floor(scaled) : Math.round(scaled);
  return Math.max(CONCRETE_EDGE_STEP, rounded * CONCRETE_EDGE_STEP);
}

/**
 * 把「分辨率 + 画幅」换算成同步 OpenAI Images 网关（必安）接受的具体宽高，如 4K 16:9 → 3840x2160。
 * 规则对齐必安网页端：两边取 16 的倍数，画幅比 ≤3:1，单边 ≤3840，总像素在 655360~8294400 之间
 * （所以 4K 1:1 会落到 2880x2880）。画幅非法时返回 undefined，由调用方回退三档映射。
 */
export function openAiImagesConcreteSize(
  resolution: '1K' | '2K' | '4K' | undefined,
  aspectRatio: string | undefined,
): string | undefined {
  if (!resolution) return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/i.exec(aspectRatio ?? '');
  if (!match) return undefined;
  const ratioWidth = Number(match[1]);
  const ratioHeight = Number(match[2]);
  if (!(ratioWidth > 0 && ratioHeight > 0)) return undefined;
  const longEdge = CONCRETE_LONG_EDGE[resolution];
  let width = ratioWidth >= ratioHeight ? longEdge : (longEdge * ratioWidth) / ratioHeight;
  let height = ratioWidth >= ratioHeight ? (longEdge * ratioHeight) / ratioWidth : longEdge;
  width = roundEdge(width, 'round');
  height = roundEdge(height, 'round');
  for (let pass = 0; pass < 4; pass += 1) {
    if (Math.max(width, height) > CONCRETE_MAX_EDGE) {
      const scale = CONCRETE_MAX_EDGE / Math.max(width, height);
      width = roundEdge(width * scale, 'floor');
      height = roundEdge(height * scale, 'floor');
    }
    if (width / height > CONCRETE_MAX_ASPECT) {
      width = roundEdge(height * CONCRETE_MAX_ASPECT, 'floor');
    } else if (height / width > CONCRETE_MAX_ASPECT) {
      height = roundEdge(width * CONCRETE_MAX_ASPECT, 'floor');
    }
    const pixels = width * height;
    if (pixels > CONCRETE_MAX_PIXELS) {
      const scale = Math.sqrt(CONCRETE_MAX_PIXELS / pixels);
      width = roundEdge(width * scale, 'floor');
      height = roundEdge(height * scale, 'floor');
    } else if (pixels < CONCRETE_MIN_PIXELS) {
      const scale = Math.sqrt(CONCRETE_MIN_PIXELS / pixels);
      width = roundEdge(width * scale, 'ceil');
      height = roundEdge(height * scale, 'ceil');
    }
  }
  return `${width}x${height}`;
}

function dataUrlExtension(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/gif') return 'gif';
  return 'jpg';
}

/**
 * 实测契约（SSSAiCode 节点，gpt-image-2.6-flare / sunburst）：
 * - 有参考图（试衣/姿势/单品/版型核对）：POST {base}/v1/images/edits/async，multipart/form-data，
 *   字段 model、prompt、size、n、image（单张）或 image[]（多张），Bearer 鉴权；
 * - 纯文生图（当前功能未用到）：POST {base}/v1/images/generations/async，JSON { model, prompt, size, n }。
 * 响应 { id: "imgtask_...", status: "queued", ... }；轮询 GET {base}/v1/images/tasks/{id}，
 * 终态 { status: "succeeded", images: [{ url, media_type, size }] }（URL 指向 .../api/v1/images/files/...）。
 * 同步协议（openai-images-sync，必安等标准 OpenAI Images 网关）：同样字段但不带 /async、不传 n，
 * 直接 POST /v1/images/edits 或 /v1/images/generations 并等待同步响应，响应形如 { data: [{ b64_json | url }] }。
 */
function buildSubmit(
  config: AppConfig,
  input: OpenAiImagesInput,
  mode: 'async' | 'sync' = 'async',
): { url: string; init: RequestInit } {
  const baseUrl = requireRelayBaseUrl(config.relay).replace(/\/+$/, '');
  const apiKey = config.relay.apiKey ?? '';
  const sync = mode === 'sync';
  // 同步网关（必安）支持任意具体宽高和 4K：按分辨率+画幅换算宽高并附 image_resolution；
  // 异步网关（SSSAiCode）的实测契约只有三档标准尺寸，保持原来的映射。
  const concreteSize = sync ? openAiImagesConcreteSize(input.resolution, input.aspectRatio) : undefined;
  const size = concreteSize ?? openAiImagesSize(input.aspectRatio);
  const resolutionTag = sync && input.resolution ? input.resolution.toLowerCase() : undefined;
  if (input.images.length === 0) {
    const payload: Record<string, unknown> = { model: input.model, prompt: input.prompt, size };
    if (!sync) payload.n = 1;
    if (resolutionTag) payload.image_resolution = resolutionTag;
    return {
      url: `${baseUrl}/v1/images/${sync ? 'generations' : 'generations/async'}`,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
      },
    };
  }
  const field = input.images.length === 1 ? 'image' : 'image[]';
  const form = new FormData();
  form.append('model', input.model);
  form.append('prompt', input.prompt);
  form.append('size', size);
  if (resolutionTag) form.append('image_resolution', resolutionTag);
  if (!sync) form.append('n', '1');
  input.images.forEach((image, index) => {
    const blob = new Blob([image.bytes as unknown as BlobPart], { type: image.mime });
    form.append(field, blob, `image-${index + 1}.${dataUrlExtension(image.mime)}`);
  });
  return {
    url: `${baseUrl}/v1/images/${sync ? 'edits' : 'edits/async'}`,
    init: { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, body: form },
  };
}

function readTaskIdValue(container: Record<string, unknown> | undefined): string | undefined {
  if (!container) return undefined;
  for (const key of ['task_id', 'taskId', 'id']) {
    const value = container[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

/** 从异步提交响应里取任务 id：顶层或 data/result 下的 task_id / taskId / id。 */
export function extractOpenAiImagesTaskId(json: unknown): string | undefined {
  const root = asRecord(json);
  if (!root) return undefined;
  return (
    readTaskIdValue(root) ??
    readTaskIdValue(asRecord(root.data)) ??
    readTaskIdValue(asRecord(root.result)) ??
    undefined
  );
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function decodeBase64Value(raw: string): Buffer {
  const trimmed = raw.trim();
  const comma = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1;
  const payload = comma >= 0 ? trimmed.slice(comma + 1) : trimmed;
  return Buffer.from(payload.replace(/\s+/g, ''), 'base64');
}

function candidateObjects(json: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || !value || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    out.push(record);
    for (const key of ['data', 'result', 'results', 'output', 'outputs', 'images', 'image', 'artifacts', 'task', 'response']) {
      visit(record[key], depth + 1);
    }
  };
  visit(json, 0);
  return out;
}

const RESULT_URL_KEYS = ['result_url', 'resultUrl', 'url', 'image_url', 'imageUrl', 'output_url', 'outputUrl'];
const RESULT_URL_LIST_KEYS = ['result_urls', 'resultUrls', 'urls'];
const RESULT_B64_KEYS = ['b64_json', 'b64Json', 'base64', 'image_base64', 'imageBase64', 'b64'];

/** 从任务终态响应里取第一张结果图：支持 URL、data URL 与 b64_json 一类字段。 */
export function extractOpenAiImagesResult(json: unknown): string | undefined {
  for (const record of candidateObjects(json)) {
    for (const key of RESULT_URL_KEYS) {
      const value = record[key];
      if (typeof value !== 'string') continue;
      const trimmed = value.trim();
      if (/^data:image\//i.test(trimmed) || /^https?:\/\//i.test(trimmed)) return trimmed;
    }
    for (const key of RESULT_URL_LIST_KEYS) {
      const list = record[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (/^data:image\//i.test(trimmed) || /^https?:\/\//i.test(trimmed)) return trimmed;
      }
    }
    for (const key of RESULT_B64_KEYS) {
      const value = record[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      const bytes = decodeBase64Value(value);
      if (bytes.length === 0 || bytes.length > OPENAI_IMAGES_MAX_IMAGE_BYTES) continue;
      const declared = [record.mime_type, record.mimeType, record.media_type, record.mediaType, record.content_type, record.contentType].find(
        (candidate): candidate is string => typeof candidate === 'string' && /^image\/[a-z0-9.+-]+$/i.test(candidate),
      );
      const mime = declared ? declared.toLowerCase() : (sniffMime(bytes) ?? 'image/png');
      return `data:${mime};base64,${bytes.toString('base64')}`;
    }
  }
  return undefined;
}

/** 从响应里收集实际扣费/退款/通道字段，形状与 media 协议的 usage 一致，供 actualRelayCost 读取。 */
export function collectOpenAiImagesUsage(json: unknown): Record<string, unknown> | undefined {
  const root = asRecord(json);
  if (!root) return undefined;
  const data = asRecord(root.data);
  const pick = (key: string): unknown => (root[key] !== undefined ? root[key] : data?.[key]);
  const usage: Record<string, unknown> = {};
  const cost = numberOrUndefined(pick('cost'));
  if (cost !== undefined) usage.cost = cost;
  const refunded = pick('refunded');
  if (typeof refunded === 'boolean') usage.refunded = refunded;
  const refundedAmount = numberOrUndefined(pick('refunded_amount') ?? pick('refundedAmount'));
  if (refundedAmount !== undefined) usage.refundedAmount = refundedAmount;
  const channelGroup = pick('channel_group') ?? pick('channelGroup');
  if (typeof channelGroup === 'string' && channelGroup) usage.channelGroup = channelGroup;
  const durationSeconds = numberOrUndefined(pick('duration_seconds') ?? pick('durationSeconds'));
  if (durationSeconds !== undefined) usage.durationSeconds = durationSeconds;
  const extra = pick('usage');
  if (extra && typeof extra === 'object') usage.usage = extra;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export interface OpenAiImagesTaskStatus {
  state: 'pending' | 'running' | 'success' | 'failed' | 'unknown';
  isFinal: boolean;
  resultUrl?: string;
  error?: string;
  usage?: Record<string, unknown>;
}

const SUCCESS_STATES = new Set(['success', 'succeed', 'succeeded', 'completed', 'complete', 'done', 'finished', 'ready']);
const PENDING_STATES = new Set(['pending', 'queued', 'queued_up', 'submitted', 'created', 'waiting', 'starting']);
const RUNNING_STATES = new Set(['running', 'processing', 'in_progress', 'started', 'generating']);

function readErrorText(json: unknown): string | undefined {
  const root = asRecord(json);
  if (!root) return undefined;
  for (const container of [asRecord(root.data), root]) {
    if (!container) continue;
    for (const key of ['error', 'error_message', 'errorMessage', 'fail_reason', 'failReason', 'failure_reason', 'failureReason']) {
      const value = container[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      const nested = asRecord(value);
      if (nested) {
        const message = nested.message ?? nested.msg ?? nested.error ?? nested.code;
        if (typeof message === 'string' && message.trim()) return message.trim();
      }
    }
  }
  return undefined;
}

function readStateString(json: unknown): string {
  const root = asRecord(json);
  if (!root) return '';
  const data = asRecord(root.data);
  const result = asRecord(root.result);
  const raw =
    data?.state ?? data?.status ?? data?.task_status ?? data?.taskStatus ??
    result?.state ?? result?.status ??
    root.state ?? root.status ?? root.task_status ?? root.taskStatus;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function hasFinalFlag(json: unknown): boolean {
  const root = asRecord(json);
  if (!root) return false;
  const data = asRecord(root.data);
  return [root, data, asRecord(root.result)].some(
    (record) => record !== undefined && (record.is_final === true || record.isFinal === true || record.done === true),
  );
}

export function parseOpenAiImagesTaskStatus(json: unknown): OpenAiImagesTaskStatus {
  const rawState = readStateString(json);
  const resultUrl = extractOpenAiImagesResult(json);
  const usage = collectOpenAiImagesUsage(json);
  const error = readErrorText(json);
  const finalFlag = hasFinalFlag(json);

  let state: OpenAiImagesTaskStatus['state'] = 'unknown';
  if (/^(fail|failed|failure|error|err|cancel|cancelled|canceled|reject|rejected|expire|expired|timeout|timed_out|abort|aborted)/.test(rawState)) {
    state = 'failed';
  } else if (SUCCESS_STATES.has(rawState)) {
    state = 'success';
  } else if (PENDING_STATES.has(rawState)) {
    state = 'pending';
  } else if (RUNNING_STATES.has(rawState)) {
    state = 'running';
  } else if (finalFlag) {
    state = resultUrl ? 'success' : 'failed';
  } else if (resultUrl && !rawState) {
    state = 'success';
  } else if (error && !rawState) {
    state = 'failed';
  }

  if (state === 'success' && !resultUrl) {
    // 状态成功但还没看到图片字段：继续轮询（某些网关分批写入结果）。
    return { state: 'running', isFinal: false, usage };
  }
  const isFinal = state === 'success' || state === 'failed';
  return {
    state,
    isFinal,
    resultUrl,
    error: state === 'failed' ? (error ?? undefined) : undefined,
    usage,
  };
}

function summarizeBase64Text(text: string): string | undefined {
  if (/^data:image\//i.test(text)) {
    const comma = text.indexOf(',');
    const header = comma >= 0 ? text.slice(0, comma) : 'data:image';
    const payload = comma >= 0 ? text.slice(comma + 1) : '';
    return `${header},<${Buffer.from(payload, 'base64').length} bytes>`;
  }
  if (text.length > 200 && /^[A-Za-z0-9+/=\r\n]+$/.test(text)) {
    return `<base64 ${Buffer.from(text, 'base64').length} bytes>`;
  }
  return undefined;
}

/** 脱敏响应快照：图片 data URL / 长 base64 串替换为字节数摘要，并去掉 URL 签名查询串。 */
export function sanitizeOpenAiImagesResponse(value: unknown): unknown {
  const scrub = (input: unknown): unknown => {
    if (typeof input === 'string') return summarizeBase64Text(input) ?? input;
    if (Array.isArray(input)) return input.map(scrub);
    const record = asRecord(input);
    if (!record) return input;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      // b64_json / base64 一类的键不论长度都只保留字节数，避免快照里落 Base64 原文。
      if (typeof item === 'string' && RESULT_B64_KEYS.includes(key) && item.trim()) {
        out[key] = `<base64 ${decodeBase64Value(item).length} bytes>`;
      } else {
        out[key] = scrub(item);
      }
    }
    return out;
  };
  return redactUrlsDeep(scrub(value));
}

function sanitizedJson(response: JsonResponse): unknown {
  if (response.json !== null && response.json !== undefined) return sanitizeOpenAiImagesResponse(response.json);
  return sanitizeOpenAiImagesResponse(response.text.slice(0, 2_000));
}

/**
 * openai-images 协议：有参考图时 POST /v1/images/edits/async（multipart），纯文生图 POST /v1/images/generations/async（JSON），
 * Bearer 鉴权；拿到 task id 后轮询 GET /v1/images/tasks/{id} 到终态并取结果图。
 */
export async function runOpenAiImages(
  config: AppConfig,
  body: Record<string, unknown>,
  model: string = config.relay.model,
): Promise<ProviderRunResult> {
  const baseUrl = requireRelayBaseUrl(config.relay).replace(/\/+$/, '');
  if (!config.relay.apiKey) throw new Error('缺少 RELAY_API_KEY（未设置时会回退到 SAMPLE_API_KEY）');

  const startedAt = Date.now();
  const input = readInput(body, model);
  const target = buildSubmit(config, input);

  let submit: JsonResponse;
  const submitStarted = Date.now();
  try {
    submit = await requestJson(target.url, target.init, 90_000);
  } catch (error) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }
  const submitLatencyMs = Date.now() - submitStarted;
  const rawSubmit = sanitizedJson(submit);

  if (!submit.ok) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit,
      error: `提交失败 HTTP ${submit.status}: ${errorSnippet(submit)}`,
    };
  }

  const taskId = extractOpenAiImagesTaskId(submit.json);
  if (!taskId) {
    // 部分网关在提交响应里直接给结果；有图片就按成功返回，否则报缺少 task id。
    const direct = extractOpenAiImagesResult(submit.json);
    if (direct) {
      return {
        status: 'succeeded',
        resultUrl: direct,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit,
        rawFinal: rawSubmit,
        usage: collectOpenAiImagesUsage(submit.json),
      };
    }
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit,
      error: `响应里没有 task_id：${errorSnippet({ status: submit.status, ok: submit.ok, json: rawSubmit, text: submit.text.slice(0, 300) })}`,
    };
  }

  const deadline = startedAt + config.pollTimeoutMs;
  const interval = Math.max(5000, config.pollIntervalMs);
  const pollUrl = `${baseUrl}/v1/images/tasks/${encodeURIComponent(taskId)}`;
  const pollHeaders = { Authorization: `Bearer ${config.relay.apiKey}`, Accept: 'application/json' };
  let rawFinal: unknown = rawSubmit;
  let lastStatus: OpenAiImagesTaskStatus | undefined;

  while (Date.now() < deadline) {
    await sleep(interval);

    let poll: JsonResponse;
    try {
      poll = await requestJson(pollUrl, { method: 'GET', headers: pollHeaders }, 30_000);
    } catch (error) {
      if (error instanceof HttpError) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit,
        rawFinal,
        error: describeError(error),
      };
    }

    rawFinal = sanitizedJson(poll);
    if (!poll.ok) {
      if (poll.status >= 500 || poll.status === 429) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit,
        rawFinal,
        error: `查询失败 HTTP ${poll.status}: ${errorSnippet({ status: poll.status, ok: poll.ok, json: rawFinal, text: poll.text.slice(0, 300) })}`,
      };
    }

    const status = parseOpenAiImagesTaskStatus(poll.json);
    lastStatus = status;
    if (!status.isFinal) continue;

    if (status.state === 'success' && status.resultUrl) {
      return {
        status: 'succeeded',
        providerTaskId: taskId,
        resultUrl: status.resultUrl,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit,
        rawFinal,
        usage: status.usage,
      };
    }

    return {
      status: 'failed',
      providerTaskId: taskId,
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit,
      rawFinal,
      usage: status.usage,
      error: status.error ?? (status.state === 'success' ? '任务成功但响应中没有结果图片' : `任务状态 ${status.state}`),
    };
  }

  return {
    status: 'failed',
    providerTaskId: taskId,
    submitLatencyMs,
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit,
    rawFinal,
    usage: lastStatus?.usage,
    error: `轮询超时（${config.pollTimeoutMs}ms），任务可能仍在处理，请按 task_id 人工核对`,
  };
}

/**
 * openai-images-sync 协议：标准同步 OpenAI Images。有参考图 POST /v1/images/edits（multipart），
 * 纯文生图 POST /v1/images/generations（JSON），Bearer 鉴权；同步等待响应并直接从 data[0] 取图，不轮询、不重试。
 */
export async function runOpenAiImagesSync(
  config: AppConfig,
  body: Record<string, unknown>,
  model: string = config.relay.model,
): Promise<ProviderRunResult> {
  requireRelayBaseUrl(config.relay);
  if (!config.relay.apiKey) throw new Error('缺少 RELAY_API_KEY（未设置时会回退到 SAMPLE_API_KEY）');

  const startedAt = Date.now();
  const input = readInput(body, model);
  const target = buildSubmit(config, input, 'sync');

  let submit: JsonResponse;
  const submitStarted = Date.now();
  try {
    const timeoutMs = Math.max(OPENAI_IMAGES_SYNC_TIMEOUT_MS, config.pollTimeoutMs);
    submit = await requestJson(target.url, target.init, timeoutMs);
  } catch (error) {
    return {
      status: 'failed',
      submitLatencyMs: Date.now() - submitStarted,
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }
  const submitLatencyMs = Date.now() - submitStarted;
  const raw = sanitizedJson(submit);

  if (!submit.ok) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: raw,
      rawFinal: raw,
      error: `同步生成失败 HTTP ${submit.status}: ${errorSnippet(submit)}`,
    };
  }

  const resultUrl = extractOpenAiImagesResult(submit.json);
  if (resultUrl) {
    return {
      status: 'succeeded',
      resultUrl,
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: raw,
      rawFinal: raw,
      usage: collectOpenAiImagesUsage(submit.json),
    };
  }

  const providerError = readErrorText(submit.json);
  const detail = providerError ?? errorSnippet({ status: submit.status, ok: submit.ok, json: raw, text: submit.text.slice(0, 300) });
  return {
    status: 'failed',
    submitLatencyMs,
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit: raw,
    rawFinal: raw,
    usage: collectOpenAiImagesUsage(submit.json),
    error: `同步响应中没有图片${detail ? `：${detail}` : ''}`,
  };
}
