import type { AppConfig } from '../config.ts';
import { asRecord, describeError, errorSnippet, requestJson } from '../http.ts';
import type { ProviderRunResult } from '../types.ts';

export function buildChatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
}

export interface VisionChatBodyInput {
  model: string;
  prompt: string;
  imageDataUrl: string;
  /** 默认 true；部分中转不支持 response_format 时传 false 重试。 */
  jsonMode?: boolean;
}

/** OpenAI 兼容 chat/completions 请求体：提示词 + 一张 data URL 图片，要求返回 JSON。 */
export function buildVisionChatBody(input: VisionChatBodyInput): Record<string, unknown> {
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
  if (!config.relay.apiKey) throw new Error('缺少 RELAY_API_KEY（未设置时会回退到 SAMPLE_API_KEY）');
  const startedAt = Date.now();
  const headers = {
    Authorization: `Bearer ${config.relay.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let response: Awaited<ReturnType<typeof requestJson>>;
  try {
    response = await requestJson(
      buildChatCompletionsUrl(config.relay.baseUrl),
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
