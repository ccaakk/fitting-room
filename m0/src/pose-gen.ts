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
  BODY_LOCK_LINE,
  FACE_IDENTITY_SUFFIX,
  faceIdentitySuffixForExpression,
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

/** 去 AI 味：要求真实相机直出质感，明确拒绝塑料皮肤、磨皮、HDR 等。 */
const REAL_PHOTO_LINES = [
  'Make it look like an unedited real photo straight out of a camera, not AI-generated: natural skin with visible pores, fine texture and small imperfections, slight natural asymmetry, individual hair strands.',
  'No beauty filter, no airbrushed or plastic or waxy skin, no glowing complexion, no over-sharpening, no HDR, no oversaturated colors, no perfectly symmetrical face or exaggeratedly perfect features.',
];

const SUBJECT_LINES = [
  'The result must contain exactly one person, photorealistic with natural hands, fingers, legs and feet.',
  'No text, no logo, no watermark, no props, no extra people, no duplicated limbs, no extra fingers.',
];

/**
 * 提示词按「先说改什么 → 再说保持什么 → 最后锁脸」的顺序拼装。
 * 锁脸后缀永远压在最后一行：脸是最容易漂移的部分，模型对末尾指令最敏感。
 */
function composePrompt(lines: string[], extra: string, faceSuffix = FACE_IDENTITY_SUFFIX): string {
  const all = [...lines, ...SUBJECT_LINES];
  if (extra) {
    all.push(`Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above): ${extra}`);
  }
  all.push(faceSuffix);
  return all.join('\n');
}

/**
 * original：身份、服装、背景都不变，只改姿势；
 * studio：保留身份，整体换成白底棚拍和统一基础装，再摆姿势。
 * preservePrompt 是导入模特时填写的保真补充关键词，附加在锁脸后缀之前。
 * 自定义动作（preset.custom）的描述可能是中文，额外补一句提示让模型按语义执行。
 */
export function buildPosePrompt(
  preset: PosePreset,
  style: ModelStyle = 'original',
  preservePrompt = '',
): string {
  const extra = preservePrompt.trim();
  // 自定义动作的文字可能是中文，追加一句解释性提示，避免被忽略；自定义动作可同时描述表情。
  // 只有自定义动作允许按描述改表情：内置预设照旧锁定原图表情。
  const customLine = preset.custom
    ? 'The pose instruction above is a user description that may be written in Chinese; interpret it faithfully and reproduce the described pose, plus any facial expression it describes, as closely as possible while keeping every other constraint above unchanged. If it describes a facial expression, that expression replaces the reference expression; if it describes none, keep the reference expression from Image 1.'
    : null;
  const poseLine = preset.custom
    ? `Change only the pose and any facial expression described here: ${preset.prompt}`
    : `Change only the pose: ${preset.prompt}`;
  const studioPoseLine = preset.custom
    ? `3) Pose and any facial expression described here: ${preset.prompt}`
    : `3) Pose: ${preset.prompt}`;
  const faceSuffix = preset.custom ? faceIdentitySuffixForExpression() : FACE_IDENTITY_SUFFIX;

  if (style === 'studio') {
    return composePrompt([
      'Edit Image 1 into a clean studio photo of the exact same person. Image 1 is the source photo and the only person reference.',
      'Change ONLY these three things, and nothing else:',
      '1) Outfit: replace the entire outfit with a plain white crew-neck T-shirt, plain dark straight-leg trousers and plain white low-top sneakers. Remove the original clothing, hats, bags, jewelry and other accessories.',
      '2) Background: Remove the original background completely. Place the person in front of a seamless plain bright white studio backdrop with soft, even studio lighting and a subtle natural floor shadow.',
      studioPoseLine,
      ...(customLine ? [customLine] : []),
      'Keep everything else exactly as in Image 1: the same hair, skin tone and body shape.',
      BODY_LOCK_LINE,
      ...REAL_PHOTO_LINES,
      'Show the whole body from the top of the head to the feet, centered, with a little space above the head and below the feet. Do not crop the body.',
    ], extra, faceSuffix);
  }

  return composePrompt([
    'Edit Image 1. Image 1 is the source photo of one person and the only person reference.',
    poseLine,
    ...(customLine ? [customLine] : []),
    'Keep the same outfit, shoes and accessories, with their exact colors, patterns, fit and details. Do not change the clothing.',
    'Keep the same background, lighting, camera angle and photographic style.',
    BODY_LOCK_LINE,
    ...REAL_PHOTO_LINES,
    'Show the whole body from the top of the head to the feet, with a little space above the head and below the feet. Do not crop the body.',
  ], extra, faceSuffix);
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

/** 按协议组装请求体，images 的顺序就是提示词里的 Image 1…… */
function buildPoseStyleRequest(
  prompt: string,
  image: PoseSource,
  config: RelayConfig,
  label: string,
): Record<string, unknown> {
  if (image.bytes.length === 0) fail('原图为空');
  if (image.bytes.length > RESULT_MAX_BYTES) fail('原图超过 10MB 限制');

  const model = config.model;
  if (config.protocol === 'gemini') {
    const images = [{ label, mime: image.mime, bytes: image.bytes }];
    return buildGeminiImageBody(prompt, images, { aspectRatio: POSE_ASPECT_RATIO, imageSize: POSE_RESOLUTION });
  }

  const isBanana = /banana/i.test(model);
  const dataUrls = [toDataUrl(image.bytes, image.mime)];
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

/** 调用前检查凭证；缺 Key 时抛 RunBlockedError（400）。 */
export function assertPoseReady(config: AppConfig): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成姿势需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

export async function downloadGenerated(url: string): Promise<Buffer> {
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
    const body = buildPoseRequest(preset, source, config.relay, style, input.preservePrompt ?? '');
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
    estimatedSummary: `${style === 'studio' ? '棚拍姿势生成' : '姿势生成'} ${preset.name} · ${config.relay.model}`,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}
