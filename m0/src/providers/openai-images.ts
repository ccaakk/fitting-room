import { asRecord, errorSnippet, requestJson } from '../http.ts';
import type { SampleImageSize } from '../sample-prompts.ts';

const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

export interface OpenAiImageRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  size: SampleImageSize;
  timeoutMs?: number;
}

export interface OpenAiImageResult {
  bytes: Buffer;
  source: 'b64_json' | 'url';
  durationMs: number;
  meta: {
    created?: unknown;
    usage?: unknown;
    entries: number;
  };
}

export function buildImagesEndpoint(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error('SAMPLE_API_BASE_URL 不是合法 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('SAMPLE_API_BASE_URL 必须是 http 或 https 地址');
  }

  const cleanPath = url.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/images/generations')) {
    url.pathname = cleanPath;
  } else {
    // Host-only relays normally expose the OpenAI route under /v1.
    const prefix = cleanPath === '' ? '/v1' : cleanPath;
    url.pathname = `${prefix}/images/generations`.replace(/\/{2,}/g, '/');
  }
  return url.toString();
}

export function extractImageReference(json: unknown): { b64Json?: string; url?: string } | undefined {
  const data = asRecord(json)?.data;
  if (!Array.isArray(data) || data.length === 0) return undefined;
  const first = asRecord(data[0]);
  if (!first) return undefined;
  if (typeof first.b64_json === 'string' && first.b64_json.trim().length > 0) {
    return { b64Json: first.b64_json };
  }
  if (typeof first.url === 'string' && first.url.trim().length > 0) {
    return { url: first.url };
  }
  return undefined;
}

function decodeBase64Image(value: string): Buffer {
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1;
  const payload = comma >= 0 ? value.slice(comma + 1) : value;
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length === 0) throw new Error('生图返回的 b64_json 解码后为空');
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('生图返回的图片超过 30MB 限制');
  return bytes;
}

async function downloadImage(url: string, timeoutMs: number): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('生图返回的图片 URL 不合法');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('生图返回的图片 URL 必须是 http 或 https');
  }

  const response = await fetch(parsed, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`下载生图结果失败 HTTP ${response.status}`);
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
    throw new Error('生图返回的图片超过 30MB 限制');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('生图返回的图片为空');
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('生图返回的图片超过 30MB 限制');
  return bytes;
}

export async function generateOpenAiImage(request: OpenAiImageRequest): Promise<OpenAiImageResult> {
  const startedAt = Date.now();
  const endpoint = buildImagesEndpoint(request.baseUrl);
  const response = await requestJson(
    endpoint,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${request.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: request.model,
        prompt: request.prompt,
        size: request.size,
        n: 1,
      }),
    },
    request.timeoutMs ?? 180_000,
  );

  if (!response.ok) {
    throw new Error(`生图请求失败 HTTP ${response.status}: ${errorSnippet(response)}`);
  }

  const reference = extractImageReference(response.json);
  if (!reference) {
    throw new Error(`生图响应中没有 data[0].b64_json 或 data[0].url：${errorSnippet(response)}`);
  }

  const bytes = reference.b64Json
    ? decodeBase64Image(reference.b64Json)
    : await downloadImage(reference.url!, 60_000);

  const root = asRecord(response.json);
  const data = root?.data;
  return {
    bytes,
    source: reference.b64Json ? 'b64_json' : 'url',
    durationMs: Date.now() - startedAt,
    meta: {
      created: root?.created,
      usage: root?.usage,
      entries: Array.isArray(data) ? data.length : 0,
    },
  };
}
