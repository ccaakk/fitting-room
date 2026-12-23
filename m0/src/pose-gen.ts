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
 * 两种姿势风格共用的锁脸约束：身份保真放第一位，五官逐项列出，禁止美颜/平均化成通用脸。
 * 2K 分辨率下脸部像素更多，配合这些约束减少生成姿势的脸部漂移。
 */
const IDENTITY_LOCK_LINES = [
  'Identity preservation is the top priority: this is an edit of the source photo, not generating a new person.',
  'Keep exactly the same person as in Image 1: same face shape, cheekbones, jawline and chin, eye shape, eye color and eye spacing, eyebrows, nose shape and width, lip shape, ears, hairline, hairstyle, skin tone, skin texture, and any moles or marks.',
  'Keep the exact same real body shape, height, shoulder width, waist, hips, leg length and body proportions. Do not slim the body, lengthen the legs, or make the figure more idealized.',
  'Do not beautify or retouch the person: do not slim the face, enlarge the eyes, smooth or lighten the skin, change age, or replace, blend or average the face into a generic or idealized face.',
  'Do not change the facial proportions or expression, and keep the head and face at the same scale relative to the body and the frame as in Image 1.',
];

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
  const withPreserve = (lines: string[]): string => {
    if (extra) {
      lines.push(`Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above): ${extra}`);
    }
    return lines.join('\n');
  };
  // 自定义动作的文字可能是中文，追加一句解释性提示，避免被忽略。
  const customLine = preset.custom
    ? 'The pose instruction above is a user description that may be written in Chinese; interpret it faithfully and apply it as the body pose while keeping every constraint above unchanged.'
    : null;

  if (style === 'studio') {
    return withPreserve([
      'You are editing a full-body source photo of one person to create a clean studio catalog photo.',
      ...IDENTITY_LOCK_LINES,
      'Replace the entire outfit with a plain white crew-neck T-shirt, plain dark straight-leg trousers and plain white low-top sneakers. Remove the original clothing, hats, bags, jewelry and other accessories.',
      'Place the person in front of a seamless plain bright white studio backdrop with soft, even studio lighting and a subtle natural floor shadow. Remove the original background completely.',
      `Use this pose: ${preset.prompt}`,
      ...(customLine ? [customLine] : []),
      'Show the whole body from the top of the head to the feet, centered, with a little space above the head and below the feet. Do not crop the body.',
      'The result must contain exactly one person, photorealistic and unretouched like a real fashion catalog photograph, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
      'No text, no logo, no watermark, no props, no extra people, no duplicated limbs, no extra fingers.',
    ]);
  }

  return withPreserve([
    'You are editing a full-body fashion photo. Image 1 is the source photo of one person.',
    ...IDENTITY_LOCK_LINES,
    'Keep the same outfit, shoes and accessories, with their exact colors, patterns, fit and details. Do not change the clothing.',
    'Keep the same background, lighting and photographic style.',
    `Change only the pose: ${preset.prompt}`,
    ...(customLine ? [customLine] : []),
    'Show the whole body from the top of the head to the feet, with a little space above the head and below the feet. Do not crop the body.',
    'The result must contain exactly one person, photorealistic and unretouched like a real photograph, with natural skin texture, realistic body proportions, natural hands, fingers, legs and feet.',
    'No text, no logo, no watermark, no extra people, no duplicated limbs, no extra fingers.',
  ]);
}

export function buildPoseRequest(
  preset: PosePreset,
  source: PoseSource,
  config: RelayConfig,
  style: ModelStyle = 'original',
  preservePrompt = '',
): Record<string, unknown> {
  if (source.bytes.length === 0) fail('原图为空');
  if (source.bytes.length > RESULT_MAX_BYTES) fail('原图超过 10MB 限制');

  const model = config.model;
  const prompt = buildPosePrompt(preset, style, preservePrompt);
  if (config.protocol === 'gemini') {
    return buildGeminiImageBody(
      prompt,
      [{ label: 'source', mime: source.mime, bytes: source.bytes }],
      { aspectRatio: POSE_ASPECT_RATIO, imageSize: POSE_RESOLUTION },
    );
  }

  const isBanana = /banana/i.test(model);
  const params: Record<string, unknown> = {
    images: [toDataUrl(source.bytes, source.mime)],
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
