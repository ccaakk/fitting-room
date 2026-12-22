export interface JsonResponse {
  status: number;
  ok: boolean;
  json: unknown;
  text: string;
}

export class HttpError extends Error {
  readonly status?: number;
  readonly bodySnippet?: string;

  constructor(message: string, options?: { status?: number; bodySnippet?: string }) {
    super(message);
    this.name = 'HttpError';
    this.status = options?.status;
    this.bodySnippet = options?.bodySnippet;
  }
}

export async function requestJson(url: string, init: RequestInit, timeoutMs: number): Promise<JsonResponse> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HttpError(`请求失败：${message}`);
  }

  const text = await response.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, ok: response.ok, json, text };
}

export function errorSnippet(response: JsonResponse): string {
  const record = asRecord(response.json);
  const bits: string[] = [];
  if (record) {
    for (const key of ['code', 'Code', 'message', 'Message', 'request_id', 'RequestId']) {
      const value = record[key];
      if (typeof value === 'string' && value) bits.push(`${key}=${value}`);
    }
    const nested = asRecord(record.error);
    if (nested) {
      for (const key of ['type', 'code', 'message']) {
        const value = nested[key];
        if (typeof value === 'string' && value) bits.push(`${key}=${value}`);
      }
    }
  }
  if (bits.length > 0) return bits.join(', ');
  return response.text.slice(0, 300);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function stripUrlQuery(raw: string): string {
  try {
    const url = new URL(raw);
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return raw;
  }
}

/** Strip signed-URL queries from free text such as provider error messages. */
export function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/g, (match) => stripUrlQuery(match));
}

/** Strip query strings from URL-like strings before persisting requests/responses. */
export function redactUrlsDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return stripUrlQuery(value);
    return value;
  }
  if (Array.isArray(value)) return value.map(redactUrlsDeep);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (lower === 'authorization' || lower === 'signature' || lower === 'ossaccesskeyid') {
        output[key] = '[redacted]';
      } else {
        output[key] = redactUrlsDeep(item);
      }
    }
    return output;
  }
  return value;
}
