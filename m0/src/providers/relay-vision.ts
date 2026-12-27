import { resolveVisionApiKey, type AppConfig, type RelayConfig } from '../config.ts';
import { asRecord, describeError, errorSnippet, requestJson } from '../http.ts';
import type { ProviderRunResult } from '../types.ts';

export function buildChatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
}

/** 视觉请求优先用单独的 visionBaseUrl；未设置时沿用当前图像中转地址。 */
export function resolveVisionBaseUrl(relay: Pick<RelayConfig, 'baseUrl' | 'visionBaseUrl'>): string {
  return relay.visionBaseUrl || relay.baseUrl;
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

/** OpenAI 兼容 chat/completions 调用：Bearer 鉴权，返回文本内容与 usage。 */
export async function runChatCompletion(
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

function stripStreamFields(body: Record<string, unknown>): Record<string, unknown> {
  const clone = { ...body };
  delete clone.stream;
  delete clone.stream_options;
  return clone;
}

/**
 * 流式 OpenAI 兼容 chat/completions 调用。只在任何内容到达前重试：
 * response_format 被拒 → 去 JSON 模式；stream_options 被拒 → 去 usage；
 * stream 被拒 → 回退非流式调用。收到内容后绝不重试，避免重复识别。
 */
export async function runChatCompletionStream(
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
