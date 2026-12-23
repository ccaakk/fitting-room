import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { visionEstimateCostCny, type AppConfig } from './config.ts';
import { asRecord, describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { MAX_CUSTOM_POSE_PROMPT_LENGTH } from './model-presets.ts';
import {
  buildVisionChatBody,
  runChatCompletion,
  sanitizeChatRequest,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';
import { actualRelayCost, toDataUrl } from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { Category, WardrobeRunRecord } from './types.ts';
import { findSubcategory, GARMENT_TAXONOMY } from './wardrobe.ts';

/** 一次照片解析最多保留的单品数。 */
export const MAX_VISION_ITEMS = 10;
/** 识别出的颜色最多保留的字符数（和衣柜 color 字段上限一致）。 */
export const VISION_COLOR_MAX_LENGTH = 40;
/** 裁剪出的单品图长边上限。 */
export const VISION_CROP_MAX_EDGE = 1024;
/** 识别出的动作中文标签最多保留的字符数。 */
export const VISION_ACTION_LABEL_MAX_LENGTH = 20;
/** 模型只给了动作指令没给标签时的回退标签。 */
export const VISION_ACTION_LABEL_FALLBACK = '照片动作';

/** 照片里主体的动作：中文标签用于展示，英文姿势指令直接拼进姿势提示词。 */
export interface VisionAction {
  label: string;
  prompt: string;
}

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 提示词由品类表动态生成，避免品类表和提示词各维护一份。 */
export function buildVisionPrompt(): string {
  const taxonomyLines = GARMENT_TAXONOMY.map((group) => {
    const subs = group.subcategories.map((sub) => `${sub.id} (${sub.name} / ${sub.en})`).join(', ');
    return `- ${group.name}: ${subs}`;
  });
  return [
    'You are analyzing a photo to build a personal wardrobe. List every wearable garment and accessory visible in the photo, and describe the pose of the main person if a person is visible.',
    'If the photo shows multiple people, describe only the main person in the foreground.',
    'Only include clothing, shoes, bags, hats, glasses, scarves, socks and jewelry. Do NOT include the person, body, hair, background, furniture or any other non-wearable object.',
    'For each item choose exactly one subcategory id from this list:',
    ...taxonomyLines,
    'Also give a short color name in Chinese (for example 白色, 黑色, 牛仔蓝), at most 20 characters.',
    'Also give a bounding box around that item in the original photo: [x0, y0, x1, y1], where (x0, y0) is the top-left corner and (x1, y1) is the bottom-right corner, normalized to 0-1000 by the full image width and height (0 = left/top edge, 1000 = right/bottom edge).',
    'List each item once. If the photo shows a single garment on its own, return that one item with a box covering the garment.',
    'At most 10 items. If there are no wearable items, return an empty items array.',
    'Also describe the main person\'s body pose/action in an "action" object:',
    '- "label": a short Chinese label for the pose, at most 12 characters (for example 侧身叉腰, 正面站立).',
    '- "prompt": one English pose instruction for an image editing model, under 30 words. Describe only the body posture: body orientation, arm and hand positions, leg stance, and head or gaze direction. Do NOT mention clothing, background, lighting, camera type, lens or framing, and do not describe actions that need furniture or props that are not visible in the photo.',
    '- If no person is visible in the photo, set both "label" and "prompt" to empty strings.',
    'Reply with JSON only, no markdown, no explanation, in exactly this shape:',
    '{"action":{"label":"侧身叉腰","prompt":"standing with the body angled 45 degrees to the left, right hand on hip, left arm relaxed, weight on the right leg, looking toward the camera"},"items":[{"subcategory":"tshirt","color":"白色","bbox":[120,210,480,560]}]}',
  ].join('\n');
}

export type VisionOutputParse =
  | { ok: true; items: unknown[]; action: VisionAction | null }
  | { ok: false; error: string };

function normalizeActionText(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

/** 从视觉模型输出里取动作：中文标签 + 英文姿势指令；没有有效指令时返回 null。 */
export function parseVisionAction(raw: unknown): VisionAction | null {
  const record = asRecord(raw);
  if (!record) return null;
  const prompt = normalizeActionText(record.prompt).slice(0, MAX_CUSTOM_POSE_PROMPT_LENGTH);
  if (!prompt) return null;
  const label =
    normalizeActionText(record.label).slice(0, VISION_ACTION_LABEL_MAX_LENGTH) || VISION_ACTION_LABEL_FALLBACK;
  return { label, prompt };
}

/** 从模型文本里取出 JSON：兼容 Markdown 代码围栏和前后说明文字。 */
export function parseVisionOutput(text: string): VisionOutputParse {
  let cleaned = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fence) cleaned = fence[1]!.trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: '视觉模型没有返回 JSON' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return { ok: false, error: '视觉模型返回的 JSON 无法解析' };
  }
  const record = asRecord(parsed);
  if (!record || !Array.isArray(record.items)) {
    return { ok: false, error: '视觉模型返回的 JSON 缺少 items 数组' };
  }
  return { ok: true, items: record.items, action: parseVisionAction(record.action) };
}

/**
 * 归一化 bbox（0-1000）→ 像素裁剪区域：反序交换、clamp、最小尺寸、外扩 6% 留边、贴边时向内平移。
 * bbox 不是 4 个有限数字时返回 undefined。
 */
export function resolveBbox(bbox: unknown, imageWidth: number, imageHeight: number): CropRect | undefined {
  if (!Array.isArray(bbox) || bbox.length !== 4) return undefined;
  if (!bbox.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined;
  if (!(imageWidth > 0) || !(imageHeight > 0)) return undefined;

  let [x0, y0, x1, y1] = bbox as [number, number, number, number];
  if (x1 < x0) [x0, x1] = [x1, x0];
  if (y1 < y0) [y0, y1] = [y1, y0];
  const clamp = (value: number): number => Math.min(1000, Math.max(0, value));
  x0 = clamp(x0);
  x1 = clamp(x1);
  y0 = clamp(y0);
  y1 = clamp(y1);

  let left = Math.floor((x0 / 1000) * imageWidth);
  let top = Math.floor((y0 / 1000) * imageHeight);
  let right = Math.ceil((x1 / 1000) * imageWidth);
  let bottom = Math.ceil((y1 / 1000) * imageHeight);

  const minWidth = Math.max(48, Math.round(imageWidth * 0.04));
  const minHeight = Math.max(48, Math.round(imageHeight * 0.04));
  if (right - left < minWidth) {
    left = Math.round((left + right) / 2 - minWidth / 2);
    right = left + minWidth;
  }
  if (bottom - top < minHeight) {
    top = Math.round((top + bottom) / 2 - minHeight / 2);
    bottom = top + minHeight;
  }

  let width = right - left;
  let height = bottom - top;
  const padX = Math.round(width * 0.06);
  const padY = Math.round(height * 0.06);
  left -= padX;
  top -= padY;
  width += padX * 2;
  height += padY * 2;

  if (width >= imageWidth) {
    left = 0;
    width = imageWidth;
  } else if (left < 0) {
    left = 0;
  } else if (left + width > imageWidth) {
    left = imageWidth - width;
  }
  if (height >= imageHeight) {
    top = 0;
    height = imageHeight;
  } else if (top < 0) {
    top = 0;
  } else if (top + height > imageHeight) {
    top = imageHeight - height;
  }
  if (width <= 0 || height <= 0) return undefined;
  return { left, top, width, height };
}

export interface VisionCandidatePlan {
  subcategory: string | null;
  category: Category | null;
  color: string;
  /** null 表示不裁剪，直接用整张规范化图。 */
  rect: CropRect | null;
}

export interface VisionPlanResult {
  candidates: VisionCandidatePlan[];
  warnings: string[];
  /** 是否需要按 bbox 裁剪（多件时为 true）。 */
  cropped: boolean;
}

/** 校验模型输出、映射品类、计算裁剪区域；单件时不裁剪。 */
export function planVisionCandidates(rawItems: unknown[], imageWidth: number, imageHeight: number): VisionPlanResult {
  const warnings: string[] = [];
  let items = rawItems;
  if (items.length > MAX_VISION_ITEMS) {
    warnings.push(`识别到 ${items.length} 件单品，只保留前 ${MAX_VISION_ITEMS} 件`);
    items = items.slice(0, MAX_VISION_ITEMS);
  }

  const parsed = items.map((raw) => {
    const record = asRecord(raw) ?? {};
    const subRaw = typeof record.subcategory === 'string' ? record.subcategory.trim() : '';
    const sub = subRaw ? findSubcategory(subRaw) : undefined;
    const colorRaw = typeof record.color === 'string' ? record.color.trim() : '';
    return {
      subcategory: sub?.id ?? null,
      category: sub?.category ?? null,
      color: colorRaw.slice(0, VISION_COLOR_MAX_LENGTH),
      rect: resolveBbox(record.bbox, imageWidth, imageHeight),
    };
  });

  if (parsed.length === 0) return { candidates: [], warnings, cropped: false };
  // 单件照片：整张原图就是这件单品的正面图，不裁剪。
  if (parsed.length === 1) {
    const only = parsed[0]!;
    return {
      candidates: [{ subcategory: only.subcategory, category: only.category, color: only.color, rect: null }],
      warnings,
      cropped: false,
    };
  }

  const valid = parsed.filter((item) => item.rect !== undefined);
  const invalidCount = parsed.length - valid.length;
  if (invalidCount > 0) warnings.push(`${invalidCount} 件单品的裁剪区域无效，已跳过`);
  if (valid.length === 0) {
    warnings.push('没有识别到有效的单品位置');
    return { candidates: [], warnings, cropped: false };
  }
  if (valid.length === 1) {
    const only = valid[0]!;
    return {
      candidates: [{ subcategory: only.subcategory, category: only.category, color: only.color, rect: null }],
      warnings,
      cropped: false,
    };
  }
  return {
    candidates: valid.map((item) => ({
      subcategory: item.subcategory,
      category: item.category,
      color: item.color,
      rect: item.rect!,
    })),
    warnings,
    cropped: true,
  };
}

export async function cropCandidate(image: Buffer, rect: CropRect): Promise<Buffer> {
  return sharp(image)
    .extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
    .resize({ width: VISION_CROP_MAX_EDGE, height: VISION_CROP_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

/** 调用前检查凭证与视觉模型配置；未配置时抛 RunBlockedError（409）。 */
export function assertVisionReady(config: AppConfig): void {
  if (!config.relay.visionModel?.trim()) {
    throw new RunBlockedError('视觉模型未配置，请联系管理员在“模型设置”中填写', 409);
  }
  if (!config.relay.apiKey) {
    throw new RunBlockedError('照片解析需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

export type VisionExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ChatCompletionResult>;

export interface VisionParseInput {
  /** 用户上传图片的原始字节（已从 data URL 解码）。 */
  image: Buffer;
  config: AppConfig;
  /** 测试注入；默认走真实中转 chat/completions。 */
  execute?: VisionExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  /** 托管模式的记账/配额钩子；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
}

export interface VisionCandidate {
  subcategory: string | null;
  category: Category | null;
  color: string;
  /** true 表示图片是按 bbox 从原图裁出来的；false 表示直接用整张原图。 */
  cropped: boolean;
  image: Buffer;
}

export interface VisionParseOutcome {
  record: WardrobeRunRecord;
  candidates: VisionCandidate[];
  warnings: string[];
  /** 照片里主体的动作；没有人物或解析失败时为 null。 */
  action: VisionAction | null;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeVisionRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `vision-${stamp}-${suffix}`;
}

function wantsJsonModeRetry(result: ChatCompletionResult): boolean {
  const error = result.error ?? '';
  return result.status === 'failed' && /HTTP 400/.test(error) && /response_format/i.test(error);
}

/**
 * 照片解析一次尝试：凭证检查 → 规范化图片 → 预留额度 → 调视觉模型 → 解析/裁剪 → 写运行记录和账本。
 * 模型看的图、坐标依据的图和裁剪用的图是同一张规范化后的 Buffer。
 */
export async function runWardrobeVisionParse(input: VisionParseInput): Promise<VisionParseOutcome> {
  const { config } = input;
  assertVisionReady(config);
  const visionModel = config.relay.visionModel!.trim();

  let normalized: Buffer;
  try {
    normalized = await normalizeUploadImage(input.image);
  } catch (error) {
    throw new RunBlockedError(describeError(error), 400);
  }
  const meta = await sharp(normalized).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new RunBlockedError('上传内容不是可识别的图片', 400);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makeVisionRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = visionEstimateCostCny(config.relay);

  // 付费前预留额度：超限时在这里抛出，模型调用不会发生，也不建运行目录。
  input.recorder?.reserve({
    runId,
    kind: 'vision',
    provider: 'relay',
    model: visionModel,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const prompt = buildVisionPrompt();
  const imageDataUrl = toDataUrl(normalized, 'image/jpeg');
  const execute = input.execute ?? runChatCompletion;
  let result: ChatCompletionResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let candidates: VisionCandidate[] = [];
  let warnings: string[] = [];
  let action: VisionAction | null = null;

  try {
    let body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl });
    writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
    result = await execute(config, body);
    // 部分中转不支持 response_format：明确是 400 且提到它时去掉重试一次。
    if (wantsJsonModeRetry(result)) {
      body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl, jsonMode: false });
      writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
      result = await execute(config, body);
    }

    if (result.status === 'succeeded') {
      const parsed = parseVisionOutput(result.content ?? '');
      if (!parsed.ok) {
        result = { ...result, status: 'failed', error: parsed.error };
      } else {
        const plan = planVisionCandidates(parsed.items, width, height);
        warnings = [...plan.warnings];
        action = parsed.action;
        for (const candidate of plan.candidates) {
          try {
            const image = candidate.rect ? await cropCandidate(normalized, candidate.rect) : normalized;
            candidates.push({
              subcategory: candidate.subcategory,
              category: candidate.category,
              color: candidate.color,
              cropped: candidate.rect !== null,
              image,
            });
          } catch (error) {
            warnings.push(`一件单品的裁剪失败，已跳过：${describeError(error)}`);
          }
        }
        if (plan.candidates.length > 0 && candidates.length === 0) {
          result = { ...result, status: 'failed', error: '单品裁剪失败，请重试' };
        }
      }
    }
  } catch (error) {
    result = { status: 'failed', totalLatencyMs: Date.now() - startedAtMs, error: describeError(error) };
  }

  if (result.status !== 'succeeded') {
    candidates = [];
    action = null;
  }
  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      raw: result.rawFinal ?? result.rawSubmit,
    }),
  );

  const record: WardrobeRunRecord = {
    kind: 'vision',
    runId,
    provider: 'relay',
    model: visionModel,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    error,
    estimatedSummary: `视觉识别 ${candidates.length} 件 · ${visionModel}`,
    itemCount: candidates.length,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, candidates, warnings, action };
}
