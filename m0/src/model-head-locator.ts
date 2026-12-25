import type { AppConfig } from './config.ts';
import { normalizeFaceDetailBox, normalizeUploadImage, type NormalizedImageBox } from './image-prep.ts';
import { toDataUrl } from './providers/relay-media.ts';
import {
  buildVisionChatBody,
  runChatCompletion,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';

export type HeadLocateExecutor = (
  config: AppConfig,
  body: Record<string, unknown>,
) => Promise<ChatCompletionResult>;

export interface LocateModelHeadInput {
  /** 已解码的模特原始照片。 */
  image: Buffer;
  config: AppConfig;
  /** 测试注入；默认走真实中转 chat/completions。 */
  execute?: HeadLocateExecutor;
}

const HEAD_BOX_PROMPT = [
  'You are locating the head of the main person in a full-body photo for a face-detail crop.',
  'Return strict JSON: {"headBox":[x0,y0,x1,y1]} on a 0-1000 normalized scale,',
  'where the box tightly covers the entire head of the main person.',
  'Include the whole head from the top of the hair to the chin and both sides of the face.',
  'Do not include the torso, shoulders, arms, legs, clothing details, or unrelated background.',
  'If there is no clearly visible person, the head is cut off by the image edge, or you are not sure,',
  'return null: {"headBox":null}. Do not guess.',
].join(' ');

function wantsJsonModeRetry(result: ChatCompletionResult): boolean {
  const error = result.error ?? '';
  return result.status === 'failed' && /HTTP 400/.test(error) && /response_format/i.test(error);
}

function extractJsonObject(content: string): Record<string, unknown> | undefined {
  const trimmed = content.trim();
  const candidates = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) candidates.push(fenced[1]!.trim());
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 尝试下一种候选格式。
    }
  }
  return undefined;
}

function parseHeadBox(content: string | undefined): NormalizedImageBox | undefined {
  if (!content) return undefined;
  const parsed = extractJsonObject(content);
  if (!parsed) return undefined;
  return normalizeFaceDetailBox(parsed.headBox);
}

/**
 * 调一次视觉模型定位模特原图里主要人物的整个头部，返回 0-1000 归一化框。
 * 未配置视觉模型、请求失败、返回非法框或找不到头部时一律返回 undefined，绝不抛出。
 */
export async function locateModelHead(
  input: LocateModelHeadInput,
): Promise<NormalizedImageBox | undefined> {
  const visionModel = input.config.relay.visionModel?.trim();
  if (!visionModel || !input.config.relay.apiKey) return undefined;

  let normalized: Buffer;
  try {
    normalized = await normalizeUploadImage(input.image);
  } catch {
    return undefined;
  }

  const imageDataUrl = toDataUrl(normalized, 'image/jpeg');
  const execute = input.execute ?? runChatCompletion;
  try {
    let body = buildVisionChatBody({ model: visionModel, prompt: HEAD_BOX_PROMPT, imageDataUrl });
    let result = await execute(input.config, body);
    if (wantsJsonModeRetry(result)) {
      body = buildVisionChatBody({
        model: visionModel,
        prompt: HEAD_BOX_PROMPT,
        imageDataUrl,
        jsonMode: false,
      });
      result = await execute(input.config, body);
    }
    if (result.status !== 'succeeded') return undefined;
    return parseHeadBox(result.content);
  } catch {
    return undefined;
  }
}