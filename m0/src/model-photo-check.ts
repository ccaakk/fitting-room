import sharp from 'sharp';
import {
  hasVisionBaseUrl,
  resolveVisionApiKey,
  VISION_BASE_URL_MISSING_MESSAGE,
  visionEstimateCostCny,
  type AppConfig,
} from './config.ts';
import { describeError, redactUrlsInText } from './http.ts';
import { normalizeFaceDetailBox, normalizeUploadImage, type NormalizedImageBox } from './image-prep.ts';
import { appendLedger } from './ledger.ts';
import { actualRelayCost, toDataUrl } from './providers/relay-media.ts';
import {
  buildVisionChatBody,
  runChatCompletion,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';
import type { RunRecorder } from './run-store.ts';
import { RunBlockedError } from './run-service.ts';
import type { ModelGender, WardrobeRunRecord } from './types.ts';
import type { VisionExecutor } from './wardrobe-vision.ts';

export type ModelPhotoIssueCode =
  | 'no-person'
  | 'head-incomplete'
  | 'upper-body-incomplete'
  | 'lower-body-incomplete'
  | 'feet-incomplete'
  | 'body-incomplete';

export interface ModelPhotoCheckInput {
  /** 上传的原始字节；模块内部负责 normalizeUploadImage。 */
  image: Buffer;
  config: AppConfig;
  /** 导入模特时允许角色设定图/精灵图/三视图等建模图，只要头部和上半身可辨认。 */
  allowModeledFigure?: boolean;
  /** 托管模式的按用户记账器；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
  /** 测试注入记账，避免写真实 ledger；默认 appendLedger。 */
  recordLedger?: (record: WardrobeRunRecord) => void;
  /** 测试注入视觉执行器；默认走真实中转 chat/completions。 */
  execute?: VisionExecutor;
}

export type ModelPhotoCheckResult =
  | {
      status: 'passed';
      imageSize: { width: number; height: number };
      headBox?: NormalizedImageBox;
      /** 视觉模型判断的主体性别；线索不足或不确定时缺失。仅在导入模特时用于默认性别。 */
      subjectGender?: ModelGender;
    }
  | { status: 'rejected'; issues: ModelPhotoIssueCode[]; message: string }
  | { status: 'failed'; reason: 'request-failed' | 'invalid-response'; message: string };

export type ModelPhotoCheckFn = (input: ModelPhotoCheckInput) => Promise<ModelPhotoCheckResult>;

const PHOTO_CHECK_PROMPT_LINES = [
  'You are checking whether an uploaded photo is usable as a full-body model or pose reference for a virtual fitting room.',
  'Be lenient: ordinary phone full-body photos are acceptable. The goal is to block clearly incomplete photos (for example half-body shots, a missing head, or a frame that ends above the ankles), not to require studio perfection.',
  'Return strict JSON only:',
  '{"personCount": <integer>, "headInFrame": <boolean>, "upperBodyInFrame": <boolean>, "lowerBodyInFrame": <boolean>, "feetInFrame": <boolean>, "fullBodyInFrame": <boolean>, "issues": [<issue codes>], "headBox": [x0,y0,x1,y1] or null, "subjectGender": "female"|"male"|"unknown"}',
  'Rules:',
  '- personCount is the total number of clearly visible real people; ignore tiny distant background passersby. More than one person is allowed.',
  '- Identify the main subject: the largest, most prominent person in the foreground. Judge only the main subject; other people in the background or near the edges do not matter, even if they are cropped or partly out of frame. Ignore mirror reflections, people in posters, photos or screens, and background passersby; do not treat reflections as extra people or let them make the main subject unclear.',
  '- headInFrame: true when the main subject\'s head and face are visible; the top of the hair may touch or be slightly cropped by the top edge.',
  '- upperBodyInFrame: true when the main subject\'s shoulders and torso are visible; arms or hands may be cropped or hidden.',
  '- lowerBodyInFrame: true when the main subject\'s hips and legs are visible down to the ankles or feet; long pants and long skirts are fine.',
  '- feetInFrame: true when the main subject\'s feet or shoes are visible, or clearly extend under long pants or a skirt; soles touching or slightly cropped by the bottom edge, wide-leg pants covering part of the shoes, or one foot hidden behind the other still count as true. Only false when the frame clearly cuts off at or above the ankles and no feet are visible at all.',
  '- fullBodyInFrame: true when the main subject is recognizable from head to feet overall, even if hair tips or soles are slightly cropped or the person is small in the scene. Only false when a major body region is clearly missing (for example half-body, head out of frame, or the frame ends above the ankles).',
  '- Set a part field to false only when that major body region is clearly missing or clearly cut off. Do not reject for minor edge cropping, blur, background clutter, other people, mirror reflections, hands, footwear coverage, or a non-studio setting.',
  '- Do not guess about whether a major body region is missing; when in doubt about fine details such as soles, hair tips or hands, prefer true.',
  '- Hands and fingers do not need to be fully visible: hands in pockets, behind the back, or naturally hidden by the body do not make the photo invalid.',
  '- The main subject may face the camera or show their back.',
  '- issues: choose any that apply from ["no-person","head-incomplete","upper-body-incomplete","lower-body-incomplete","feet-incomplete","body-incomplete"].',
  '- headBox: [x0,y0,x1,y1] on a 0-1000 normalized scale tightly covering the head of the main subject from the top of the hair to the chin and both sides of the face; otherwise null.',
  '- subjectGender: the apparent gender of the main subject from visible cues (face, hairstyle, build, overall presentation): "female", "male", or "unknown". Use "unknown" whenever cues are mixed or weak, when the main subject is a child, when only the back is visible, or when a modeled/illustrated character\'s gender is unclear. A wrong guess is worse than "unknown"; this only selects compatible styling categories.',
];

const PHOTO_CHECK_PROMPT = PHOTO_CHECK_PROMPT_LINES.join('\n');

const MODELED_FIGURE_PROMPT_RULES = [
  'Modeled-figure rules (these override the real-person and poster/screen wording above only when the main subject is a modeled character):',
  '- isModeledFigure: true when the main subject is a modeled, rendered, illustrated, or game-style humanoid character rather than a photographed real person. This includes 3D/CG character renders, digital humans, concept art, character model sheets, orthographic three-view/turnaround sheets, sprite sheets, expression sheets, and multi-panel or multi-pose art of the same character.',
  '- For a modeled figure, repeated views, poses, or animation frames of the same character are one character, not extra people; personCount may be 0. Evaluate headInFrame, upperBodyInFrame, fullBodyInFrame, and headBox on the clearest single character view, preferring a view that shows the head and upper torso. headBox must tightly cover only that one view\'s head, never span multiple panels or heads.',
  '- For a modeled figure, a full body is not required: it is acceptable when the character\'s head and upper body (shoulders and torso) are clearly visible. Lower body, feet, and full body may be false without making it invalid.',
  '- A modeled figure missing either the head or the upper body is not acceptable.',
  '- Set isModeledFigure to false for ordinary photographs of real people, including photo collages. Also false for clothing-only or garment-only 3D renders, garments on hangers or invisible/headless mannequins, isolated accessories, props, objects, animals, or any image without a recognizable humanoid head and upper torso. Do not mark an image as modeled merely because it has multiple panels.',
  '- When isModeledFigure is false, apply the original real-person full-body rules unchanged.',
];

function buildPhotoCheckPrompt(allowModeledFigure: boolean): string {
  if (!allowModeledFigure) return PHOTO_CHECK_PROMPT;
  const lines = [...PHOTO_CHECK_PROMPT_LINES];
  const jsonLine = lines.findIndex((line) => line.startsWith('{"personCount"'));
  lines[jsonLine] = lines[jsonLine]!.replace(
    '"fullBodyInFrame": <boolean>,',
    '"fullBodyInFrame": <boolean>, "isModeledFigure": <boolean>,',
  );
  lines.push(...MODELED_FIGURE_PROMPT_RULES);
  return lines.join('\n');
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

function wantsJsonModeRetry(result: ChatCompletionResult): boolean {
  const error = result.error ?? '';
  return result.status === 'failed' && /HTTP 400/.test(error) && /response_format/i.test(error);
}

function makeCheckRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `check-${stamp}-${suffix}`;
}

const PART_ISSUE_MESSAGES: Record<ModelPhotoIssueCode, string> = {
  'no-person': '画面里没有看到清晰的人物',
  'head-incomplete': '主体人物的头部没有完整入镜',
  'upper-body-incomplete': '主体人物的上半身没有完整入镜',
  'lower-body-incomplete': '主体人物的下半身没有完整入镜',
  'feet-incomplete': '主体人物的双脚（含鞋底）没有完整入镜',
  'body-incomplete': '主体人物的整个身体没有完整入镜',
};

function rejectedMessage(issues: ModelPhotoIssueCode[]): string {
  if (issues.includes('no-person')) {
    return '照片未导入：画面里没有看到清晰的人物。请上传主体人物从头部到脚部能完整辨认的全身照。';
  }
  const reasons = issues.map((code) => PART_ISSUE_MESSAGES[code]).join('、');
  return `照片未导入：${reasons}。请上传主体人物从头部到脚部能完整辨认的全身照，不要裁掉头部或脚部后重试。`;
}

function modeledFigureRejectedMessage(): string {
  return '照片未导入：建模图/精灵图/三视图里至少要能辨认出人物的头部和上半身。请换一张能看清角色头部和上半身的图片后重试。';
}

type ParsedVerdict =
  | {
      ok: true;
      personCount: number;
      parts: Partial<Record<ModelPhotoIssueCode, boolean>>;
      fullBody: boolean;
      modeledFigure: boolean;
      subjectGender?: ModelGender;
      headBox?: NormalizedImageBox;
    }
  | { ok: false };

function parseVerdict(content: string | undefined): ParsedVerdict {
  if (!content) return { ok: false };
  const parsed = extractJsonObject(content);
  if (!parsed) return { ok: false };
  const personCount = parsed.personCount;
  if (typeof personCount !== 'number' || !Number.isInteger(personCount) || personCount < 0) return { ok: false };
  const flags = ['headInFrame', 'upperBodyInFrame', 'lowerBodyInFrame', 'feetInFrame', 'fullBodyInFrame'] as const;
  for (const key of flags) {
    if (typeof parsed[key] !== 'boolean') return { ok: false };
  }
  const rawGender = typeof parsed.subjectGender === 'string' ? parsed.subjectGender.trim().toLowerCase() : '';
  const subjectGender: ModelGender | undefined = rawGender === 'female' || rawGender === 'male' ? rawGender : undefined;
  return {
    ok: true,
    personCount,
    parts: {
      'head-incomplete': parsed.headInFrame === true,
      'upper-body-incomplete': parsed.upperBodyInFrame === true,
      'lower-body-incomplete': parsed.lowerBodyInFrame === true,
      'feet-incomplete': parsed.feetInFrame === true,
    },
    fullBody: parsed.fullBodyInFrame === true,
    modeledFigure: parsed.isModeledFigure === true,
    ...(subjectGender ? { subjectGender } : {}),
    headBox: normalizeFaceDetailBox(parsed.headBox),
  };
}

function passedResult(
  parsed: ParsedVerdict & { ok: true },
  imageSize: { width: number; height: number },
): ModelPhotoCheckResult {
  return {
    status: 'passed',
    imageSize,
    ...(parsed.headBox ? { headBox: parsed.headBox } : {}),
    ...(parsed.subjectGender ? { subjectGender: parsed.subjectGender } : {}),
  };
}

function decide(
  parsed: ParsedVerdict & { ok: true },
  imageSize: { width: number; height: number },
  allowModeledFigure: boolean,
): ModelPhotoCheckResult {
  if (allowModeledFigure && parsed.modeledFigure) {
    const issues: ModelPhotoIssueCode[] = [];
    if (!parsed.parts['head-incomplete']) issues.push('head-incomplete');
    if (!parsed.parts['upper-body-incomplete']) issues.push('upper-body-incomplete');
    if (issues.length === 0) return passedResult(parsed, imageSize);
    return { status: 'rejected', issues, message: modeledFigureRejectedMessage() };
  }
  if (parsed.personCount === 0) {
    const issues: ModelPhotoIssueCode[] = ['no-person'];
    return { status: 'rejected', issues, message: rejectedMessage(issues) };
  }
  if (parsed.fullBody) return passedResult(parsed, imageSize);
  const issues: ModelPhotoIssueCode[] = [];
  for (const [code, inFrame] of Object.entries(parsed.parts) as Array<[ModelPhotoIssueCode, boolean]>) {
    if (!inFrame) issues.push(code);
  }
  if (issues.length === 0) issues.push('body-incomplete');
  return { status: 'rejected', issues, message: rejectedMessage(issues) };
}

function failedResult(reason: 'request-failed' | 'invalid-response', allowModeledFigure = false): ModelPhotoCheckResult {
  return {
    status: 'failed',
    reason,
    message:
      reason === 'request-failed'
        ? '照片校验失败：视觉模型暂时不可用，本次没有导入，请稍后重试。'
        : allowModeledFigure
          ? '照片校验失败：无法确认照片是否适合作模特，本次没有导入，请换一张主体清晰的全身照或建模图后重试。'
          : '照片校验失败：无法确认照片中的主体人物是否从头到脚完整入镜，本次没有导入，请换一张主体人物清晰、从头部到脚都能辨认的照片后重试。',
  };
}

function assertPhotoCheckVisionReady(config: AppConfig): string {
  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel) {
    throw new RunBlockedError('视觉模型未配置，请联系管理员在“模型设置”中填写', 409);
  }
  if (!hasVisionBaseUrl(config.relay)) {
    throw new RunBlockedError(VISION_BASE_URL_MISSING_MESSAGE, 409);
  }
  if (!resolveVisionApiKey(config.relay)) {
    throw new RunBlockedError('照片校验需要视觉模型 API Key 或中转 API Key');
  }
  return visionModel;
}

/**
 * 调用一次视觉模型校验上传照片的主体人物是否完整全身入镜，同时返回主体头部框用于自动裁剪面部细节。
 * 视觉模型未配置/缺 Key/坏图/额度不足时抛出带状态码的阻断错误；模型调用本身失败或结果无法确认时返回 failed。
 * 不创建运行目录，只预留额度并结算一条 vision 账本记录。
 */
export async function checkModelPhoto(input: ModelPhotoCheckInput): Promise<ModelPhotoCheckResult> {
  const { config } = input;
  const allowModeledFigure = input.allowModeledFigure === true;
  const visionModel = assertPhotoCheckVisionReady(config);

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
  const imageSize = { width, height };

  const runId = makeCheckRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = visionEstimateCostCny(config.relay);
  input.recorder?.reserve({
    runId,
    kind: 'vision',
    provider: 'relay',
    model: visionModel,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  const imageDataUrl = toDataUrl(normalized, 'image/jpeg');
  const execute = input.execute ?? runChatCompletion;
  let result: ChatCompletionResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let outcome: ModelPhotoCheckResult;
  try {
    const prompt = buildPhotoCheckPrompt(allowModeledFigure);
    let body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl });
    result = await execute(config, body);
    if (wantsJsonModeRetry(result)) {
      body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl, jsonMode: false });
      result = await execute(config, body);
    }
    if (result.status !== 'succeeded') {
      outcome = failedResult('request-failed', allowModeledFigure);
    } else {
      const parsed = parseVerdict(result.content);
      outcome = parsed.ok ? decide(parsed, imageSize, allowModeledFigure) : failedResult('invalid-response', allowModeledFigure);
    }
  } catch (error) {
    result = { status: 'failed', totalLatencyMs: Date.now() - startedAtMs, error: describeError(error) };
    outcome = failedResult('request-failed', allowModeledFigure);
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  const rejected = outcome.status === 'rejected';
  const invalid = outcome.status === 'failed' && outcome.reason === 'invalid-response';
  const record: WardrobeRunRecord = {
    kind: 'vision',
    runId,
    provider: 'relay',
    model: visionModel,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: outcome.status === 'failed' ? 'failed' : 'succeeded',
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    ...(result.providerTaskId ? { providerTaskId: result.providerTaskId } : {}),
    ...(error || invalid
      ? { error: error ?? (allowModeledFigure ? '返回结果无法确认照片是否适合作模特' : '返回结果无法确认主体人物是否完整全身入镜') }
      : {}),
    estimatedSummary: `模特照片校验：${outcome.status === 'passed' ? '合格' : rejected ? '不合格' : '失败'} · ${visionModel}`,
  };
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return outcome;
}
