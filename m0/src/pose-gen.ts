import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, relayEstimateCostCny, relayVersionParam, type AppConfig, type RelayConfig } from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeResultImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { ModelStyle } from './models.ts';
import type { PosePreset } from './model-presets.ts';
import {
  buildGeminiImageBody,
  runRelayRequest,
  actualRelayCost,
  sanitizeRelayRequest,
  toDataUrl,
} from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { PoseRunRecord, ProviderRunResult } from './types.ts';

export const POSE_ASPECT_RATIO = '2:3';
export const POSE_RESOLUTION = '2K';
const RESULT_MAX_BYTES = 10 * 1024 * 1024;

export interface PoseSource {
  bytes: Buffer;
  mime: string;
}

export type PoseExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

function fail(message: string): never {
  throw new Error(`[pose] ${message}`);
}

/**
 * 两种姿势风格共用的锁脸约束：把头和脸当作 Image 1 的只读区域做最小编辑，身份保真放第一位，
 * 五官逐项列出，禁止美颜/平均化成通用脸。2K 分辨率下脸部像素更多，配合这些约束减少脸部漂移。
 */
const IDENTITY_LOCK_LINES = [
  'Image 1 is the only person reference. Treat the head, face and hair as a locked, read-only region copied from Image 1.',
  'This is a minimal edit of Image 1, not generating a new person. Identity preservation is the top priority.',
  'Keep exactly the same face as in Image 1: same face shape, cheekbones, jawline and chin, eye shape, eye color and eye spacing, eyebrows, nose shape and width, lip shape, ears, hairline, hairstyle, skin tone, skin texture, and any moles or marks.',
  'Do not beautify or retouch the person, and do not redraw, blend or average the face into a generic or idealized face: do not slim the face, enlarge the eyes, smooth or lighten the skin, change age, or make the face more symmetrical.',
  'Do not change the facial proportions, and keep the head and face at the same scale relative to the body and the frame as in Image 1.',
  'Keep the exact same real body shape, height, shoulder width, waist, hips, leg length and body proportions. Do not slim the body, lengthen the legs, or make the figure more idealized.',
  'The face is small in a full-body shot: still copy every facial feature faithfully from Image 1 instead of inventing a generic face.',
  'Keep the head orientation, head tilt, gaze direction and facial expression as close as possible to Image 1; the pose change should come mostly from the body and limbs, so the face does not need to be redrawn.',
];

/** 去 AI 味：要求真实相机直出质感，明确拒绝塑料皮肤、磨皮、HDR 等。 */
const REAL_PHOTO_LINES = [
  'Make it look like an unedited real photo straight out of a camera, not AI-generated: natural skin with visible pores, fine texture and small imperfections, slight natural asymmetry, individual hair strands.',
  'No beauty filter, no airbrushed or plastic or waxy skin, no glowing complexion, no over-sharpening, no HDR, no oversaturated colors, no perfectly symmetrical face or exaggeratedly perfect features.',
];

const FINAL_FACE_CHECK =
  'Final check: compare the face with Image 1 — it must be unambiguously the same individual; if not, redo the face so that it is.';

function joinWithPreserve(lines: string[], extra: string): string {
  if (extra) {
    lines.push(`Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above): ${extra}`);
  }
  lines.push(FINAL_FACE_CHECK);
  return lines.join('\n');
}

/**
 * original：身份、服装、背景都不变，只改姿势；
 * studio：保留身份，整体换成白底棚拍和统一基础装，再摆姿势。
 * preservePrompt 是导入模特时填写的保真补充关键词，附加在提示词末尾。
 * 自定义动作（preset.custom）的描述可能是中文，额外补一句提示让模型按语义执行。
 */
export function buildPosePrompt(
  preset: PosePreset,
  style: ModelStyle = 'original',
  preservePrompt = '',
): string {
  const extra = preservePrompt.trim();
  // 自定义动作的文字可能是中文，追加一句解释性提示，避免被忽略。
  const customLine = preset.custom
    ? 'The pose instruction above is a user description that may be written in Chinese; interpret it faithfully and apply it as the body pose while keeping every constraint above unchanged.'
    : null;

  if (style === 'studio') {
    return joinWithPreserve([
      'Edit Image 1 into a clean studio photo of the exact same person. Image 1 is the source photo and the only person reference.',
      ...IDENTITY_LOCK_LINES,
      'Change ONLY these three things, and nothing else:',
      '1) Outfit: replace the entire outfit with a plain white crew-neck T-shirt, plain dark straight-leg trousers and plain white low-top sneakers. Remove the original clothing, hats, bags, jewelry and other accessories.',
      '2) Background: Remove the original background completely. Place the person in front of a seamless plain bright white studio backdrop with soft, even studio lighting and a subtle natural floor shadow.',
      `3) Pose: ${preset.prompt}`,
      ...(customLine ? [customLine] : []),
      'Everything else stays exactly as in Image 1: the head, face, hair, skin tone and body shape are copied from Image 1, not regenerated.',
      ...REAL_PHOTO_LINES,
      'Show the whole body from the top of the head to the feet, centered, with a little space above the head and below the feet. Do not crop the body.',
      'The result must contain exactly one person, photorealistic and unretouched like a real photograph taken with a real camera, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
      'No text, no logo, no watermark, no props, no extra people, no duplicated limbs, no extra fingers.',
    ], extra);
  }

  return joinWithPreserve([
    'Edit Image 1. Image 1 is the source photo of one person and the only person reference.',
    ...IDENTITY_LOCK_LINES,
    `Change only the pose: ${preset.prompt}`,
    ...(customLine ? [customLine] : []),
    'Keep the same outfit, shoes and accessories, with their exact colors, patterns, fit and details. Do not change the clothing.',
    'Keep the same background, lighting, camera angle and photographic style.',
    'Everything else stays exactly as in Image 1: the head, face, hair, skin tone and body shape are copied from Image 1, not regenerated.',
    ...REAL_PHOTO_LINES,
    'Show the whole body from the top of the head to the feet, with a little space above the head and below the feet. Do not crop the body.',
    'The result must contain exactly one person, photorealistic and unretouched like a real photograph taken with a real camera, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
    'No text, no logo, no watermark, no extra people, no duplicated limbs, no extra fingers.',
  ], extra);
}

export function buildPoseRequest(
  preset: PosePreset,
  source: PoseSource,
  config: RelayConfig,
  style: ModelStyle = 'original',
  preservePrompt = '',
): Record<string, unknown> {
  return buildPoseStyleRequest(buildPosePrompt(preset, style, preservePrompt), source, config, 'source');
}

/**
 * 二次修脸提示词：Image 1 是原始全身照（唯一身份参考），Image 2 是刚生成的姿势图（要改的图）。
 * 只把 Image 2 的头、脸、头发换成 Image 1 的，其余（姿势、身体、衣服、背景、构图）都保持 Image 2。
 */
export function buildFaceFixPrompt(preservePrompt = ''): string {
  const lines = [
    'Image 1 is the original source photo of the person and the only identity reference.',
    'Image 2 is the target image: the same person in a new pose. Edit Image 2 only. This is a face restoration pass, not a new photo.',
    'Replace the head, face and hair in Image 2 with the exact head, face and hair from Image 1, so that Image 2 shows unambiguously the same individual as Image 1.',
    'Keep every facial feature identical to Image 1: same face shape, cheekbones, jawline and chin, eye shape, eye color and eye spacing, eyebrows, nose shape and width, lip shape, ears, hairline, hairstyle, hair color, skin tone, skin texture, and any moles or marks.',
    'Do not beautify or retouch the face, and do not redraw, blend or average it into a generic or idealized face: do not slim the face, enlarge the eyes, smooth or lighten the skin, change age, or make the face more symmetrical.',
    'Do not change the facial proportions. Match the head size to the body in Image 2 so the head sits naturally on Image 2\'s neck and shoulders.',
    'Everything except the head, face and hair must stay exactly as in Image 2: same body, body pose, arms, hands, legs, feet, outfit, shoes, accessories, background, lighting, camera angle, framing and image size.',
    'Do not take the pose, body, clothing, accessories or background from Image 1.',
    ...REAL_PHOTO_LINES,
    'Keep the whole body visible from the top of the head to the feet, with the same framing as Image 2. Do not crop the body.',
    'The result must contain exactly one person, photorealistic and unretouched like a real photograph taken with a real camera, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
    'No text, no logo, no watermark, no props, no extra people, no duplicated limbs, no extra fingers.',
  ];
  const extra = preservePrompt.trim();
  if (extra) {
    lines.push(`Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above): ${extra}`);
  }
  lines.push(FINAL_FACE_CHECK);
  return lines.join('\n');
}

/** 姿势图和修脸图共用：按协议组装请求体，images 的顺序就是提示词里的 Image 1、Image 2…… */
function buildPoseStyleRequest(
  prompt: string,
  image: PoseSource,
  config: RelayConfig,
  label: string,
  secondImage?: PoseSource,
): Record<string, unknown> {
  if (image.bytes.length === 0) fail('原图为空');
  if (image.bytes.length > RESULT_MAX_BYTES) fail('原图超过 10MB 限制');
  if (secondImage && secondImage.bytes.length === 0) fail('图片为空');
  if (secondImage && secondImage.bytes.length > RESULT_MAX_BYTES) fail('图片超过 10MB 限制');

  const model = config.model;
  if (config.protocol === 'gemini') {
    const images = [{ label, mime: image.mime, bytes: image.bytes }];
    if (secondImage) images.push({ label: 'pose', mime: secondImage.mime, bytes: secondImage.bytes });
    return buildGeminiImageBody(prompt, images, { aspectRatio: POSE_ASPECT_RATIO, imageSize: POSE_RESOLUTION });
  }

  const isBanana = /banana/i.test(model);
  const dataUrls = [toDataUrl(image.bytes, image.mime)];
  if (secondImage) dataUrls.push(toDataUrl(secondImage.bytes, secondImage.mime));
  const params: Record<string, unknown> = {
    images: dataUrls,
    ...(isBanana
      ? { aspectRatio: POSE_ASPECT_RATIO, imageSize: POSE_RESOLUTION }
      : { aspect_ratio: POSE_ASPECT_RATIO, resolution: POSE_RESOLUTION, quality: 'auto' }),
  };
  const version = relayVersionParam(model, config.version);
  if (version) params.version = version;

  return { model, prompt, params };
}

/** 二次修脸请求：Image 1 是原图，Image 2 是要修的姿势图。 */
export function buildFaceFixRequest(
  reference: PoseSource,
  pose: PoseSource,
  config: RelayConfig,
  preservePrompt = '',
): Record<string, unknown> {
  return buildPoseStyleRequest(buildFaceFixPrompt(preservePrompt), reference, config, 'original', pose);
}

/** 调用前检查凭证；缺 Key 时抛 RunBlockedError（400）。 */
export function assertPoseReady(config: AppConfig): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成姿势需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

async function downloadGenerated(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载生成图片失败 HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > RESULT_MAX_BYTES) throw new Error('生成的图片超过 10MB 限制');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('下载的生成图片为空');
  if (bytes.length > RESULT_MAX_BYTES) throw new Error('生成的图片超过 10MB 限制');
  return bytes;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makePoseRunId(modelId: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `pose-${modelId.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

export interface PoseGenerationInput {
  modelId: string;
  preset: PosePreset;
  source: PoseSource;
  config: AppConfig;
  /** 由服务端从模特记录决定，不能由网页请求直接指定。 */
  style?: ModelStyle;
  /** 导入模特时填写的保真补充关键词，由服务端从模特记录读取。 */
  preservePrompt?: string;
  /**
   * 设置后本次不是生成姿势而是二次修脸：`source` 是要修的姿势图（Image 2），
   * `faceFix.reference` 是原始全身照（Image 1，身份参考）。
   */
  faceFix?: { reference: PoseSource };
  /** 测试注入；默认走真实中转。 */
  execute?: PoseExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: PoseRunRecord) => void;
  /** 托管模式的记账/配额钩子；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
}

export interface PoseGenerationOutcome {
  record: PoseRunRecord;
  /** 成功时为规范化后的 JPEG；失败时为空。 */
  image?: Buffer;
}

export interface PoseWithFaceFixOutcome extends PoseGenerationOutcome {
  /** 二次修脸是否成功并把脸换回原图；初版就失败时为 false。 */
  refined: boolean;
  /** 二次修脸失败的原因（不影响初版姿势图返回）。 */
  faceFixError?: string;
}

/**
 * 生成一张姿势图：凭证检查 → 保存脱敏请求 → 提交轮询 → 下载规范化 → 写运行记录和账本。
 * 每次尝试无论成败都记账；图片是否写入模特库由调用方决定。
 */
export async function runPoseGeneration(input: PoseGenerationInput): Promise<PoseGenerationOutcome> {
  const { modelId, preset, source, config } = input;
  const style: ModelStyle = input.style === 'studio' ? 'studio' : 'original';
  assertPoseReady(config);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makePoseRunId(modelId);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = relayEstimateCostCny(config.relay);

  // 付费前预留额度：超限时在这里抛出，厂商调用不会发生，也不建运行目录。
  input.recorder?.reserve({
    runId,
    kind: 'pose',
    provider: 'relay',
    model: config.relay.model,
    version: config.relay.version,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  let requestSnapshot: unknown;
  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let image: Buffer | undefined;

  try {
    const body = input.faceFix
      ? buildFaceFixRequest(input.faceFix.reference, source, config.relay, input.preservePrompt ?? '')
      : buildPoseRequest(preset, source, config.relay, style, input.preservePrompt ?? '');
    requestSnapshot = sanitizeRelayRequest(body);
    writeJson(join(runDir, 'request.json'), requestSnapshot);
    const execute = input.execute ?? runRelayRequest;
    result = await execute(config, body);
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  let resultFile: string | undefined;
  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      const downloaded = await downloadGenerated(result.resultUrl);
      image = await normalizeResultImage(downloaded);
      const absolute = join(runDir, 'result.jpg');
      writeFileSync(absolute, image);
      resultFile = input.runsDir ? absolute : relative(ROOT, absolute).replaceAll('\\', '/');
    } catch (error) {
      image = undefined;
      result = {
        ...result,
        status: 'failed',
        error: `云端生成成功但结果图片处理失败：${describeError(error)}`,
      };
    }
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(join(runDir, 'response.json'), redactUrlsDeep({
    providerTaskId: result.providerTaskId,
    status: result.status,
    usage: result.usage,
    error,
    rawSubmit: result.rawSubmit,
    rawFinal: result.rawFinal,
  }));

  const record: PoseRunRecord = {
    kind: 'pose',
    runId,
    modelId,
    presetId: preset.id,
    style,
    provider: 'relay',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    resultFile,
    error,
    estimatedSummary: input.faceFix
      ? `${style === 'studio' ? '棚拍' : ''}姿势修脸 ${preset.name} · ${config.relay.model}`
      : `${style === 'studio' ? '棚拍姿势生成' : '姿势生成'} ${preset.name} · ${config.relay.model}`,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}

/**
 * 生成姿势并自动做一次二次修脸：先用原图生成姿势，成功后用「原图（Image 1）+ 刚生成的姿势图（Image 2）」
 * 再调一次模型，只把脸和头发换回原图。修脸失败（含配额不足）时保留初版姿势图，不阻塞出图。
 * 两次调用各自记账，费用约为单次的两倍。
 */
export async function runPoseWithFaceFix(input: PoseGenerationInput): Promise<PoseWithFaceFixOutcome> {
  const first = await runPoseGeneration(input);
  if (first.record.status !== 'succeeded' || !first.image) {
    return { ...first, refined: false };
  }
  try {
    const fixed = await runPoseGeneration({
      ...input,
      source: { bytes: first.image, mime: 'image/jpeg' },
      faceFix: { reference: input.source },
    });
    if (fixed.record.status === 'succeeded' && fixed.image) {
      return { record: fixed.record, image: fixed.image, refined: true };
    }
    return {
      record: first.record,
      image: first.image,
      refined: false,
      faceFixError: redactUrlsInText(fixed.record.error ?? '修脸没有返回图片'),
    };
  } catch (error) {
    return {
      record: first.record,
      image: first.image,
      refined: false,
      faceFixError: redactUrlsInText(describeError(error)),
    };
  }
}
