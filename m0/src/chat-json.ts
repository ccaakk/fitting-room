import { asRecord } from './http.ts';
import type { ChatCompletionResult } from './providers/relay-vision.ts';

export function wantsJsonModeRetry(result: ChatCompletionResult): boolean {
  const error = result.error ?? '';
  return result.status === 'failed' && /HTTP 400/.test(error) && /response_format/i.test(error);
}

/** 从模型文本里取出 JSON 对象：兼容 Markdown 代码围栏和前后说明文字。 */
export function extractJsonRecord(
  text: string,
): { ok: true; record: Record<string, unknown> } | { ok: false; error: string } {
  let cleaned = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fence) cleaned = fence[1]!.trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: '模型没有返回 JSON' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return { ok: false, error: '模型返回的 JSON 无法解析' };
  }
  const record = asRecord(parsed);
  if (!record) return { ok: false, error: '模型返回的 JSON 不是对象' };
  return { ok: true, record };
}