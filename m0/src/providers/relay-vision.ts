import {
  requireVisionBaseUrl,
  resolveVisionApiKey,
  visionProtocolOf,
  type AppConfig,
  type RelayConfig,
} from '../config.ts';
import { asRecord, describeError, errorSnippet, requestJson } from '../http.ts';
import type { ProviderRunResult } from '../types.ts';

export function buildChatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
}

/** 视觉请求优先用单独的 visionBaseUrl；未设置时沿用当前图像中转地址。 */
export function resolveVisionBaseUrl(relay: Pick<RelayConfig, 'baseUrl' | 'visionBaseUrl'>): string {
  return requireVisionBaseUrl(relay);
}

export interface VisionChatBodyInput {
  model: string;
  prompt: string;
  imageDataUrl: string;
  /** 默认 true；部分中转不支持 response_format 时传 false 重试。 */
  jsonMode?: boolean;
}

export interface VisionChatBodyOptions {
  /** 请求流式输出；默认不带该字段，保持旧调用方请求体不变。 */
  stream?: boolean;
  /** 流式时请求末尾附带 usage；中转拒绝时会自动去掉重试。 */
  includeUsage?: boolean;
}

/** OpenAI 兼容 chat/completions 请求体：提示词 + 一张 data URL 图片，要求返回 JSON。 */
export function buildVisionChatBody(
  input: VisionChatBodyInput,
  options: VisionChatBodyOptions = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: input.prompt },
          { type: 'image_url', image_url: { url: input.imageDataUrl } },
        ],
      },
    ],
    temperature: 0,
    max_tokens: 3000,
  };
  if (input.jsonMode !== false) body.response_format = { type: 'json_object' };
  if (options.stream) {
    body.stream = true;
    if (options.includeUsage) body.stream_options = { include_usage: true };
  }
  return body;
}

export interface TextChatBodyInput {
  model: string;
  prompt: string;
  /** 默认 true；部分中转不支持 response_format 时传 false 重试。 */
  jsonMode?: boolean;
  maxTokens?: number;
}

/** 纯文本 chat/completions 请求体：不携带图片，其余参数与视觉调用保持一致。 */
export function buildTextChatBody(
  input: TextChatBodyInput,
  options: VisionChatBodyOptions = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: [{ role: 'user', content: input.prompt }],
    temperature: 0,
    max_tokens: input.maxTokens ?? 2000,
  };
  if (input.jsonMode !== false) body.response_format = { type: 'json_object' };
  if (options.stream) {
    body.stream = true;
    if (options.includeUsage) body.stream_options = { include_usage: true };
  }
  return body;
}

function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }
      const record = asRecord(part);
      if (typeof record?.text === 'string') parts.push(record.text);
    }
    return parts.length > 0 ? parts.join('') : undefined;
  }
  return undefined;
}

/** 从 OpenAI 兼容 chat/completions 响应取 choices[0].message.content 文本。 */
export function extractChatContent(json: unknown): string | undefined {
  const root = asRecord(json);
  const choices = root?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = asRecord(asRecord(choices[0])?.message);
  return contentText(message?.content);
}

/** 请求快照脱敏：messages 里的 data URL 图片替换为字节数摘要，不保留 Base64。 */
export function sanitizeChatRequest(body: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(body) as Record<string, unknown>;
  if (!Array.isArray(clone.messages)) return clone;
  for (const message of clone.messages) {
    const content = asRecord(message)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const imageUrl = asRecord(asRecord(part)?.image_url);
      if (!imageUrl || typeof imageUrl.url !== 'string' || !imageUrl.url.startsWith('data:')) continue;
      const comma = imageUrl.url.indexOf(',');
      const header = comma >= 0 ? imageUrl.url.slice(0, comma) : 'data:unknown';
      const payload = comma >= 0 ? imageUrl.url.slice(comma + 1) : '';
      imageUrl.url = `${header},<${Buffer.from(payload, 'base64').length} bytes>`;
    }
  }
  return clone;
}

export interface ChatCompletionResult extends ProviderRunResult {
  /** 成功时为模型输出的文本内容。 */
  content?: string;
}

const VISION_KEY_MISSING_MESSAGE =
  '缺少视觉模型 API Key 或中转 API Key（未单独设置视觉 Key 时会回退到 RELAY_API_KEY / SAMPLE_API_KEY）';

/** 视觉模型调用入口：按配置里的视觉协议分发，OpenAI Chat 分支保持原有行为。 */
export async function runChatCompletion(
  config: AppConfig,
  body: Record<string, unknown>,
  options: { timeoutMs?: number } = {},
): Promise<ChatCompletionResult> {
  if (visionProtocolOf(config.relay) === 'gemini') {
    return runGeminiChatCompletion(config, body, options);
  }
  return runChatCompletionOpenAi(config, body, options);
}

/** OpenAI 兼容 chat/completions 调用：Bearer 鉴权，返回文本内容与 usage。 */
async function runChatCompletionOpenAi(
  config: AppConfig,
  body: Record<string, unknown>,
  options: { timeoutMs?: number } = {},
): Promise<ChatCompletionResult> {
  const apiKey = resolveVisionApiKey(config.relay);
  if (!apiKey) {
    throw new Error('缺少视觉模型 API Key 或中转 API Key（未单独设置视觉 Key 时会回退到 RELAY_API_KEY / SAMPLE_API_KEY）');
  }
  const startedAt = Date.now();
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let response: Awaited<ReturnType<typeof requestJson>>;
  try {
    response = await requestJson(
      buildChatCompletionsUrl(resolveVisionBaseUrl(config.relay)),
      { method: 'POST', headers, body: JSON.stringify(body) },
      options.timeoutMs ?? Math.max(60_000, config.pollTimeoutMs),
    );
  } catch (error) {
    return { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: describeError(error) };
  }
  const totalLatencyMs = Date.now() - startedAt;
  const raw = response.json ?? response.text;

  if (!response.ok) {
    return {
      status: 'failed',
      totalLatencyMs,
      rawSubmit: raw,
      rawFinal: raw,
      error: `视觉模型请求失败 HTTP ${response.status}: ${errorSnippet(response)}`,
    };
  }

  const content = extractChatContent(response.json);
  if (!content) {
    return {
      status: 'failed',
      totalLatencyMs,
      rawSubmit: raw,
      rawFinal: raw,
      error: '视觉模型没有返回文本内容',
    };
  }

  const root = asRecord(response.json);
  return {
    status: 'succeeded',
    providerTaskId: typeof root?.id === 'string' ? root.id : undefined,
    totalLatencyMs,
    rawSubmit: raw,
    rawFinal: raw,
    usage: root?.usage,
    content,
  };
}

export interface ChatCompletionStreamOptions {
  timeoutMs?: number;
  idleTimeoutMs?: number;
  /** 调用方取消（例如浏览器断开）时中止上游请求。 */
  signal?: AbortSignal;
  /** 每收到一段模型文本就调用一次，用于增量解析。 */
  onContent?: (delta: string) => void;
}

interface SseDecoder {
  push(text: string): void;
  flush(): void;
}

/** SSE 行解码：缓存跨分片的半行和同一事件的多个 data 行。 */
function createSseDecoder(handleData: (data: string) => void): SseDecoder {
  let buffer = '';
  let dataLines: string[] = [];
  const feedLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      if (dataLines.length > 0) {
        const data = dataLines.join('\n');
        dataLines = [];
        handleData(data);
      }
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
  };

  return {
    push(text: string): void {
      buffer += text;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        feedLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    flush(): void {
      if (buffer) {
        feedLine(buffer);
        buffer = '';
      }
      if (dataLines.length > 0) {
        const data = dataLines.join('\n');
        dataLines = [];
        handleData(data);
      }
    },
  };
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function describeRootError(root: Record<string, unknown> | undefined): string | undefined {
  if (!root || root.error === undefined || root.error === null) return undefined;
  const nested = asRecord(root.error);
  if (nested) {
    const message = nested.message ?? nested.msg ?? nested.code ?? nested.type;
    if (typeof message === 'string' && message) return message;
  }
  if (typeof root.error === 'string' && root.error) return root.error;
  return '视觉模型返回错误';
}

function httpErrorResult(status: number, text: string, startedAt: number): ChatCompletionResult {
  const json = parseJsonText(text);
  const snippet = errorSnippet({ status, ok: false, json, text });
  return {
    status: 'failed',
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit: text,
    rawFinal: text,
    error: `视觉模型请求失败 HTTP ${status}: ${snippet}`,
  };
}

interface StreamAttempt {
  result: ChatCompletionResult;
  httpStatus?: number;
  contentDelivered: boolean;
}

async function runStreamAttempt(
  config: AppConfig,
  body: Record<string, unknown>,
  startedAt: number,
  options: ChatCompletionStreamOptions,
): Promise<StreamAttempt> {
  const apiKey = resolveVisionApiKey(config.relay);
  if (!apiKey) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: 0,
        error: '缺少视觉模型 API Key 或中转 API Key（未单独设置视觉 Key 时会回退到 RELAY_API_KEY / SAMPLE_API_KEY）',
      },
      contentDelivered: false,
    };
  }

  const timeoutMs = options.timeoutMs ?? Math.max(60_000, config.pollTimeoutMs);
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const controller = new AbortController();
  let abortMessage = '';
  const abort = (message: string): void => {
    if (!abortMessage) abortMessage = message;
    controller.abort();
  };
  const onExternalAbort = (): void => abort('视觉模型请求已取消');
  if (options.signal) {
    if (options.signal.aborted) abort('视觉模型请求已取消');
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const overallTimer = setTimeout(() => abort('视觉模型请求超时'), timeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort('视觉模型响应超时'), idleTimeoutMs);
  };
  const cleanup = (): void => {
    clearTimeout(overallTimer);
    if (idleTimer) clearTimeout(idleTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  };

  let content = '';
  let contentDelivered = false;
  let providerTaskId: string | undefined;
  let usage: unknown;
  let sawDone = false;
  let sawFinish = false;
  let streamError = '';
  const deliver = (delta: string): void => {
    if (!delta) return;
    content += delta;
    contentDelivered = true;
    try {
      options.onContent?.(delta);
    } catch (error) {
      streamError ||= `处理视觉模型输出失败：${describeError(error)}`;
    }
  };
  const handleSseData = (data: string): void => {
    if (data === '[DONE]') {
      sawDone = true;
      return;
    }
    const parsed = parseJsonText(data);
    const root = asRecord(parsed);
    if (!root) {
      streamError ||= '视觉模型流式内容不是合法 JSON';
      return;
    }
    const rootError = describeRootError(root);
    if (rootError) {
      streamError ||= rootError;
      return;
    }
    if (typeof root.id === 'string') providerTaskId = root.id;
    if (root.usage) usage = root.usage;
    const choices = root.choices;
    if (!Array.isArray(choices) || choices.length === 0) return;
    const choice = asRecord(choices[0]);
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) sawFinish = true;
    const delta = asRecord(choice?.delta);
    const text = contentText(delta?.content) ?? contentText(asRecord(choice?.message)?.content);
    if (text) deliver(text);
  };
  const decoder = createSseDecoder(handleSseData);

  let response: Response;
  try {
    response = await fetch(buildChatCompletionsUrl(resolveVisionBaseUrl(config.relay)), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    cleanup();
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        error: abortMessage || `请求失败：${describeError(error)}`,
      },
      contentDelivered: false,
    };
  }

  if (!response.ok) {
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    cleanup();
    return {
      result: abortMessage
        ? { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: abortMessage }
        : httpErrorResult(response.status, text, startedAt),
      httpStatus: response.status,
      contentDelivered: false,
    };
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    // 中转忽略 stream 时通常直接返回普通 JSON；也兼容未标 content-type 的 SSE 文本。
    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      cleanup();
      return {
        result: {
          status: 'failed',
          totalLatencyMs: Date.now() - startedAt,
          error: abortMessage || `读取视觉模型响应失败：${describeError(error)}`,
        },
        contentDelivered: false,
      };
    }
    const parsed = parseJsonText(text);
    const root = asRecord(parsed);
    if (root) {
      const rootError = describeRootError(root);
      if (rootError) {
        cleanup();
        return {
          result: { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: rootError },
          contentDelivered: false,
        };
      }
      const messageContent = extractChatContent(root);
      if (messageContent !== undefined) {
        try {
          options.onContent?.(messageContent);
        } catch (error) {
          cleanup();
          return {
            result: {
              status: 'failed',
              totalLatencyMs: Date.now() - startedAt,
              error: `处理视觉模型输出失败：${describeError(error)}`,
            },
            contentDelivered: false,
          };
        }
        cleanup();
        return {
          result: {
            status: 'succeeded',
            providerTaskId: typeof root.id === 'string' ? root.id : undefined,
            totalLatencyMs: Date.now() - startedAt,
            rawFinal: text,
            usage: root.usage,
            content: messageContent,
          },
          contentDelivered: true,
        };
      }
    }
    // 不是普通响应，按 SSE 文本再试一次。
    decoder.push(text);
    decoder.flush();
  } else if (response.body) {
    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    resetIdle();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        resetIdle();
        if (done) break;
        decoder.push(textDecoder.decode(value, { stream: true }));
        if (streamError) {
          try {
            await reader.cancel();
          } catch {
            // 上游已经中断，忽略取消失败。
          }
          break;
        }
      }
      if (!streamError) {
        decoder.push(textDecoder.decode());
        decoder.flush();
      }
    } catch (error) {
      streamError ||= abortMessage || `读取视觉模型响应失败：${describeError(error)}`;
      try {
        await reader.cancel();
      } catch {
        // 忽略。
      }
    }
  } else {
    try {
      decoder.push(await response.text());
      decoder.flush();
    } catch (error) {
      streamError ||= abortMessage || `读取视觉模型响应失败：${describeError(error)}`;
    }
  }
  cleanup();

  if (streamError) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        rawFinal: content || undefined,
        error: streamError,
      },
      contentDelivered,
    };
  }
  if (!sawDone && !sawFinish) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        rawFinal: content || undefined,
        error: '视觉模型流式响应提前结束',
      },
      contentDelivered,
    };
  }
  if (!contentDelivered) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        rawFinal: content || undefined,
        error: '视觉模型没有返回文本内容',
      },
      contentDelivered: false,
    };
  }
  return {
    result: {
      status: 'succeeded',
      providerTaskId,
      totalLatencyMs: Date.now() - startedAt,
      rawFinal: content,
      usage,
      content,
    },
    contentDelivered: true,
  };
}

// ---------- Gemini 视觉协议（generateContent） ----------

/** Gemini 视觉端点：模型名里的 models/ 前缀只在 URL 段去除，不改存储/展示名。 */
export function buildGeminiVisionUrl(baseUrl: string, model: string, stream = false): string {
  const clean = model.trim().replace(/^models\//, '');
  if (!clean) throw new Error('视觉模型名称不能为空');
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return `${baseUrl.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(clean)}:${action}`;
}

function parseImageDataUrl(url: string): { mimeType: string; data: string } {
  const trimmed = url.trim();
  if (!/^data:/i.test(trimmed)) {
    throw new Error('视觉模型图片必须是 data URL（不支持远程图片地址或空值）');
  }
  const comma = trimmed.indexOf(',');
  if (comma < 0) throw new Error('图片 data URL 缺少逗号分隔');
  const header = trimmed.slice(5, comma);
  const payload = trimmed.slice(comma + 1);
  const headerParts = header.split(';');
  const mimeType = (headerParts[0] || 'image/jpeg').trim().toLowerCase();
  if (!mimeType.startsWith('image/')) {
    throw new Error(`图片 data URL 的 MIME 类型不是图片：${mimeType || '未知'}`);
  }
  if (!payload) throw new Error('图片 data URL 内容为空');
  const isBase64 = headerParts.slice(1).some((part) => part.trim().toLowerCase() === 'base64');
  if (isBase64) {
    const data = payload.replace(/\s+/g, '');
    if (!data) throw new Error('图片 data URL 内容为空');
    return { mimeType, data };
  }
  // 非 base64 的 data URL：逐字节还原百分号编码。
  const decoded = payload.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)));
  const data = Buffer.from(decoded, 'latin1').toString('base64');
  if (!data) throw new Error('图片 data URL 内容为空');
  return { mimeType, data };
}

function geminiTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const bits: string[] = [];
  for (const raw of content) {
    if (typeof raw === 'string') {
      bits.push(raw);
      continue;
    }
    const part = asRecord(raw);
    if (part && typeof part.text === 'string') bits.push(part.text);
  }
  return bits.join('\n');
}

function geminiPartsFromContent(content: unknown): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  if (typeof content === 'string') {
    if (content) parts.push({ text: content });
    return parts;
  }
  if (!Array.isArray(content)) return parts;
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw) parts.push({ text: raw });
      continue;
    }
    const part = asRecord(raw);
    if (!part) continue;
    if (part.type === 'image_url') {
      const ref = part.image_url;
      const url = typeof ref === 'string' ? ref : (asRecord(ref)?.url as string | undefined);
      if (typeof url !== 'string' || !url) throw new Error('图片消息缺少 image_url.url');
      const image = parseImageDataUrl(url);
      parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
      continue;
    }
    if (typeof part.text === 'string' && part.text) parts.push({ text: part.text });
  }
  return parts;
}

function bodyHasJsonMode(body: Record<string, unknown>): boolean {
  const format = asRecord(body.response_format);
  return format?.type === 'json_object' || format?.type === 'json_schema';
}

/** 把现有 OpenAI 风格视觉请求体翻译为 Gemini generateContent 请求体。 */
export function buildGeminiChatBody(
  body: Record<string, unknown>,
  options: { jsonMode?: boolean } = {},
): { request: Record<string, unknown>; jsonMode: boolean } {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  const systemTexts: string[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message) continue;
    const role = typeof message.role === 'string' ? message.role : 'user';
    if (role === 'system' || role === 'developer') {
      const text = geminiTextFromContent(message.content);
      if (text) systemTexts.push(text);
      continue;
    }
    const parts = geminiPartsFromContent(message.content);
    if (parts.length === 0) continue;
    contents.push({ role: role === 'assistant' ? 'model' : 'user', parts });
  }
  const request: Record<string, unknown> = { contents };
  if (systemTexts.length > 0) {
    request.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
  }
  const generationConfig: Record<string, unknown> = {};
  const temperature = typeof body.temperature === 'number' && Number.isFinite(body.temperature)
    ? body.temperature
    : undefined;
  if (temperature !== undefined) generationConfig.temperature = temperature;
  const topP = typeof body.top_p === 'number' && Number.isFinite(body.top_p) ? body.top_p : undefined;
  if (topP !== undefined) generationConfig.topP = topP;
  const maxTokensRaw = body.max_tokens ?? body.max_completion_tokens;
  const maxOutputTokens = typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw)
    ? maxTokensRaw
    : undefined;
  if (maxOutputTokens !== undefined) generationConfig.maxOutputTokens = maxOutputTokens;
  if (typeof body.stop === 'string' && body.stop) {
    generationConfig.stopSequences = [body.stop];
  } else if (Array.isArray(body.stop)) {
    const sequences = body.stop.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (sequences.length > 0) generationConfig.stopSequences = sequences;
  }
  const jsonMode = bodyHasJsonMode(body) && options.jsonMode !== false;
  if (jsonMode) generationConfig.responseMimeType = 'application/json';
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig;
  return { request, jsonMode };
}

interface GeminiResponseInfo {
  text: string;
  finishReason?: string;
  blockReason?: string;
  responseId?: string;
  usage?: unknown;
  error?: string;
}

function geminiRootError(root: Record<string, unknown>): string | undefined {
  if (root.error === undefined || root.error === null) return undefined;
  const nested = asRecord(root.error);
  if (nested) {
    const bits: string[] = [];
    if (typeof nested.status === 'string' && nested.status) bits.push(nested.status);
    if (typeof nested.code === 'number' || typeof nested.code === 'string') {
      const code = String(nested.code);
      if (code) bits.push(`(${code})`);
    }
    const message = typeof nested.message === 'string' && nested.message ? nested.message : '';
    if (bits.length > 0 && message) return `${bits.join(' ')}: ${message}`;
    if (bits.length > 0) return bits.join(' ');
    if (message) return message;
  }
  if (typeof root.error === 'string' && root.error) return root.error;
  return '视觉模型返回错误';
}

function geminiPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const raw of parts) {
    const part = asRecord(raw);
    if (!part) continue;
    if (part.thought === true) continue;
    if (typeof part.text === 'string') text += part.text;
  }
  return text;
}

function extractGeminiResponse(root: Record<string, unknown>): GeminiResponseInfo {
  const error = geminiRootError(root);
  if (error) return { text: '', error };
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const candidate = asRecord(candidates[0]);
  const content = asRecord(candidate?.content);
  const text = content ? geminiPartsText(content.parts) : '';
  const finishRaw = candidate?.finishReason ?? candidate?.finish_reason;
  const finishReason = typeof finishRaw === 'string' && finishRaw ? finishRaw : undefined;
  const feedback = asRecord(root.promptFeedback ?? root.prompt_feedback);
  const blockRaw = feedback?.blockReason ?? feedback?.block_reason;
  const blockReason = typeof blockRaw === 'string' && blockRaw ? blockRaw : undefined;
  const idRaw = root.responseId ?? root.response_id;
  const responseId = typeof idRaw === 'string' && idRaw ? idRaw : undefined;
  const usage = root.usageMetadata ?? root.usage_metadata;
  return { text, finishReason, blockReason, responseId, usage };
}

function isGeminiFinishOk(finishReason: string | undefined): boolean {
  if (!finishReason) return true;
  const value = finishReason.trim().toUpperCase();
  return value === 'STOP' || value === 'FINISH_REASON_UNSPECIFIED';
}

function geminiReasonSuffix(info: { finishReason?: string; blockReason?: string }): string {
  const bits: string[] = [];
  if (info.finishReason) bits.push(`finishReason=${info.finishReason}`);
  if (info.blockReason) bits.push(`blockReason=${info.blockReason}`);
  return bits.length > 0 ? `（${bits.join(', ')}）` : '';
}

function geminiModelFromBody(config: AppConfig, body: Record<string, unknown>): string {
  const fromBody = typeof body.model === 'string' ? body.model.trim() : '';
  return fromBody || config.relay.visionModel?.trim() || '';
}

async function runGeminiChatCompletion(
  config: AppConfig,
  body: Record<string, unknown>,
  options: { timeoutMs?: number } = {},
): Promise<ChatCompletionResult> {
  const apiKey = resolveVisionApiKey(config.relay);
  if (!apiKey) throw new Error(VISION_KEY_MISSING_MESSAGE);
  const startedAt = Date.now();
  const model = geminiModelFromBody(config, body);
  if (!model) {
    return { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: '视觉模型名称不能为空' };
  }
  const timeoutMs = options.timeoutMs ?? Math.max(60_000, config.pollTimeoutMs);
  let jsonModeAllowed = true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let built: { request: Record<string, unknown>; jsonMode: boolean };
    try {
      built = buildGeminiChatBody(body, { jsonMode: jsonModeAllowed });
    } catch (error) {
      return {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        error: `视觉模型请求无效：${describeError(error)}`,
      };
    }
    let response: Awaited<ReturnType<typeof requestJson>>;
    try {
      response = await requestJson(
        buildGeminiVisionUrl(resolveVisionBaseUrl(config.relay), model),
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(built.request),
        },
        timeoutMs,
      );
    } catch (error) {
      return { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: describeError(error) };
    }
    const totalLatencyMs = Date.now() - startedAt;
    const raw = response.json ?? response.text;
    if (!response.ok) {
      if (response.status === 400 && built.jsonMode) {
        jsonModeAllowed = false;
        continue;
      }
      return {
        status: 'failed',
        totalLatencyMs,
        rawSubmit: raw,
        rawFinal: raw,
        error: `视觉模型请求失败 HTTP ${response.status}: ${errorSnippet(response)}`,
      };
    }
    const root = asRecord(response.json);
    if (!root) {
      return {
        status: 'failed',
        totalLatencyMs,
        rawSubmit: raw,
        rawFinal: raw,
        error: '视觉模型返回的不是合法 JSON',
      };
    }
    const info = extractGeminiResponse(root);
    if (info.error) {
      return { status: 'failed', totalLatencyMs, rawSubmit: raw, rawFinal: raw, error: info.error };
    }
    if (!isGeminiFinishOk(info.finishReason)) {
      return {
        status: 'failed',
        totalLatencyMs,
        rawSubmit: raw,
        rawFinal: raw,
        error: `视觉模型未正常完成${geminiReasonSuffix(info)}`,
      };
    }
    if (!info.text) {
      return {
        status: 'failed',
        totalLatencyMs,
        rawSubmit: raw,
        rawFinal: raw,
        error: `视觉模型没有返回文本内容${geminiReasonSuffix(info)}`,
      };
    }
    return {
      status: 'succeeded',
      providerTaskId: info.responseId,
      totalLatencyMs,
      rawSubmit: raw,
      rawFinal: raw,
      usage: info.usage,
      content: info.text,
    };
  }
  return {
    status: 'failed',
    totalLatencyMs: Date.now() - startedAt,
    error: '视觉模型请求重试次数过多',
  };
}

async function runGeminiStreamAttempt(
  config: AppConfig,
  model: string,
  body: Record<string, unknown>,
  startedAt: number,
  options: ChatCompletionStreamOptions,
): Promise<StreamAttempt> {
  const apiKey = resolveVisionApiKey(config.relay);
  if (!apiKey) {
    return {
      result: { status: 'failed', totalLatencyMs: 0, error: VISION_KEY_MISSING_MESSAGE },
      contentDelivered: false,
    };
  }

  const timeoutMs = options.timeoutMs ?? Math.max(60_000, config.pollTimeoutMs);
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const controller = new AbortController();
  let abortMessage = '';
  const abort = (message: string): void => {
    if (!abortMessage) abortMessage = message;
    controller.abort();
  };
  const onExternalAbort = (): void => abort('视觉模型请求已取消');
  if (options.signal) {
    if (options.signal.aborted) abort('视觉模型请求已取消');
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const overallTimer = setTimeout(() => abort('视觉模型请求超时'), timeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort('视觉模型响应超时'), idleTimeoutMs);
  };
  const cleanup = (): void => {
    clearTimeout(overallTimer);
    if (idleTimer) clearTimeout(idleTimer);
    options.signal?.removeEventListener('abort', onExternalAbort);
  };

  let content = '';
  let contentDelivered = false;
  let providerTaskId: string | undefined;
  let usage: unknown;
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  let streamError = '';
  const deliver = (delta: string): void => {
    if (!delta) return;
    content += delta;
    contentDelivered = true;
    try {
      options.onContent?.(delta);
    } catch (error) {
      streamError ||= `处理视觉模型输出失败：${describeError(error)}`;
    }
  };
  const handleEvent = (root: Record<string, unknown>): void => {
    const rootError = geminiRootError(root);
    if (rootError) {
      streamError ||= rootError;
      return;
    }
    const info = extractGeminiResponse(root);
    if (info.responseId) providerTaskId = info.responseId;
    if (info.usage !== undefined) usage = info.usage;
    if (info.finishReason) finishReason = info.finishReason;
    if (info.blockReason) blockReason = info.blockReason;
    if (info.text) deliver(info.text);
  };
  const handleSseData = (data: string): void => {
    if (data === '[DONE]') return;
    const parsed = parseJsonText(data);
    const root = asRecord(parsed);
    if (!root) {
      streamError ||= '视觉模型流式内容不是合法 JSON';
      return;
    }
    handleEvent(root);
  };
  const decoder = createSseDecoder(handleSseData);

  let response: Response;
  try {
    response = await fetch(buildGeminiVisionUrl(resolveVisionBaseUrl(config.relay), model, true), {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    cleanup();
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        error: abortMessage || `请求失败：${describeError(error)}`,
      },
      contentDelivered: false,
    };
  }

  if (!response.ok) {
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    cleanup();
    return {
      result: abortMessage
        ? { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: abortMessage }
        : httpErrorResult(response.status, text, startedAt),
      httpStatus: response.status,
      contentDelivered: false,
    };
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      cleanup();
      return {
        result: {
          status: 'failed',
          totalLatencyMs: Date.now() - startedAt,
          error: abortMessage || `读取视觉模型响应失败：${describeError(error)}`,
        },
        contentDelivered: false,
      };
    }
    const parsed = parseJsonText(text);
    const root = asRecord(parsed);
    if (root) {
      handleEvent(root);
    } else if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const record = asRecord(item);
        if (record) handleEvent(record);
      }
    } else {
      decoder.push(text);
      decoder.flush();
    }
  } else if (response.body) {
    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    resetIdle();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        resetIdle();
        if (done) break;
        decoder.push(textDecoder.decode(value, { stream: true }));
        if (streamError) {
          try {
            await reader.cancel();
          } catch {
            // 上游已经中断，忽略取消失败。
          }
          break;
        }
      }
      if (!streamError) {
        decoder.push(textDecoder.decode());
        decoder.flush();
      }
    } catch (error) {
      streamError ||= abortMessage || `读取视觉模型响应失败：${describeError(error)}`;
      try {
        await reader.cancel();
      } catch {
        // 忽略。
      }
    }
  } else {
    try {
      decoder.push(await response.text());
      decoder.flush();
    } catch (error) {
      streamError ||= abortMessage || `读取视觉模型响应失败：${describeError(error)}`;
    }
  }
  cleanup();

  if (streamError) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        rawFinal: content || undefined,
        error: streamError,
      },
      contentDelivered,
    };
  }
  if (!isGeminiFinishOk(finishReason)) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        rawFinal: content || undefined,
        error: `视觉模型未正常完成${geminiReasonSuffix({ finishReason, blockReason })}`,
      },
      contentDelivered,
    };
  }
  if (!contentDelivered) {
    return {
      result: {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        rawFinal: content || undefined,
        error: `视觉模型没有返回文本内容${geminiReasonSuffix({ finishReason, blockReason })}`,
      },
      contentDelivered: false,
    };
  }
  return {
    result: {
      status: 'succeeded',
      providerTaskId,
      totalLatencyMs: Date.now() - startedAt,
      rawFinal: content,
      usage,
      content,
    },
    contentDelivered: true,
  };
}

/**
 * 流式 Gemini 视觉调用。只在尚未交付真实文本时重试/回退：
 * JSON mode 被拒 → 去 responseMimeType 再试流式；流式端点被拒 → 回退非流式 generateContent。
 */
async function runGeminiChatCompletionStream(
  config: AppConfig,
  body: Record<string, unknown>,
  options: ChatCompletionStreamOptions = {},
): Promise<ChatCompletionResult> {
  const startedAt = Date.now();
  const model = geminiModelFromBody(config, body);
  if (!model) {
    return { status: 'failed', totalLatencyMs: Date.now() - startedAt, error: '视觉模型名称不能为空' };
  }
  let jsonModeAllowed = true;
  let jsonModeRemovable = bodyHasJsonMode(body);
  let fallbackTried = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let built: { request: Record<string, unknown>; jsonMode: boolean };
    try {
      built = buildGeminiChatBody(body, { jsonMode: jsonModeAllowed });
    } catch (error) {
      return {
        status: 'failed',
        totalLatencyMs: Date.now() - startedAt,
        error: `视觉模型请求无效：${describeError(error)}`,
      };
    }
    const outcome = await runGeminiStreamAttempt(config, model, built.request, startedAt, options);
    if (outcome.result.status === 'succeeded' || outcome.contentDelivered) return outcome.result;

    const status = outcome.httpStatus;
    if (status === 400 && built.jsonMode && jsonModeRemovable) {
      jsonModeAllowed = false;
      jsonModeRemovable = false;
      continue;
    }
    if (
      (status === 400 || status === 404 || status === 405 || status === 501)
      && !fallbackTried
    ) {
      fallbackTried = true;
      const fallback = await runGeminiChatCompletion(config, body, { timeoutMs: options.timeoutMs });
      if (fallback.status === 'succeeded' && fallback.content && options.onContent) {
        try {
          options.onContent(fallback.content);
        } catch (error) {
          return {
            status: 'failed',
            totalLatencyMs: Date.now() - startedAt,
            error: `处理视觉模型输出失败：${describeError(error)}`,
          };
        }
      }
      return { ...fallback, totalLatencyMs: Date.now() - startedAt };
    }
    return outcome.result;
  }
  return {
    status: 'failed',
    totalLatencyMs: Date.now() - startedAt,
    error: '视觉模型流式调用重试次数过多',
  };
}

function stripStreamFields(body: Record<string, unknown>): Record<string, unknown> {
  const clone = { ...body };
  delete clone.stream;
  delete clone.stream_options;
  return clone;
}

/** 流式视觉模型调用入口：按配置里的视觉协议分发。 */
export async function runChatCompletionStream(
  config: AppConfig,
  body: Record<string, unknown>,
  options: ChatCompletionStreamOptions = {},
): Promise<ChatCompletionResult> {
  if (visionProtocolOf(config.relay) === 'gemini') {
    return runGeminiChatCompletionStream(config, body, options);
  }
  return runChatCompletionStreamOpenAi(config, body, options);
}

/**
 * 流式 OpenAI 兼容 chat/completions 调用。只在任何内容到达前重试：
 * response_format 被拒 → 去 JSON 模式；stream_options 被拒 → 去 usage；
 * stream 被拒 → 回退非流式调用。收到内容后绝不重试，避免重复识别。
 */
async function runChatCompletionStreamOpenAi(
  config: AppConfig,
  body: Record<string, unknown>,
  options: ChatCompletionStreamOptions = {},
): Promise<ChatCompletionResult> {
  const startedAt = Date.now();
  let attemptBody: Record<string, unknown> = { ...body };
  let jsonModeRemovable = 'response_format' in attemptBody;
  let usageRemovable = 'stream_options' in attemptBody;
  let streamFallbackTried = false;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const outcome = await runStreamAttempt(config, attemptBody, startedAt, options);
    if (outcome.result.status === 'succeeded' || outcome.contentDelivered) return outcome.result;

    const status = outcome.httpStatus;
    const error = outcome.result.error ?? '';
    if (status === 400 && jsonModeRemovable && /response_format/i.test(error)) {
      attemptBody = { ...attemptBody };
      delete attemptBody.response_format;
      jsonModeRemovable = false;
      continue;
    }
    if (status === 400 && usageRemovable && /stream_options|include_usage/i.test(error)) {
      attemptBody = { ...attemptBody };
      delete attemptBody.stream_options;
      usageRemovable = false;
      continue;
    }
    if (status === 400 && !streamFallbackTried && /stream/i.test(error)) {
      streamFallbackTried = true;
      const fallbackBody = stripStreamFields(attemptBody);
      let fallback = await runChatCompletion(config, fallbackBody, { timeoutMs: options.timeoutMs });
      if (
        fallback.status === 'failed'
        && 'response_format' in fallbackBody
        && /HTTP 400/.test(fallback.error ?? '')
        && /response_format/i.test(fallback.error ?? '')
      ) {
        delete fallbackBody.response_format;
        fallback = await runChatCompletion(config, fallbackBody, { timeoutMs: options.timeoutMs });
      }
      if (fallback.status === 'succeeded' && fallback.content && options.onContent) {
        try {
          options.onContent(fallback.content);
        } catch (callbackError) {
          return {
            status: 'failed',
            totalLatencyMs: Date.now() - startedAt,
            error: `处理视觉模型输出失败：${describeError(callbackError)}`,
          };
        }
      }
      return { ...fallback, totalLatencyMs: Date.now() - startedAt };
    }
    return outcome.result;
  }
  return {
    status: 'failed',
    totalLatencyMs: Date.now() - startedAt,
    error: '视觉模型流式调用重试次数过多',
  };
}
