import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, relayEstimateCostCny, type AppConfig, type RelayConfig } from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeResultImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { OotdSceneId } from './looksets.ts';
import { buildPoseStyleRequest, composePrompt, downloadGenerated, REAL_PHOTO_LINES } from './pose-gen.ts';
import {
  actualRelayCost,
  BODY_LOCK_LINE,
  FACE_IDENTITY_SUFFIX,
  runRelayRequest,
  sanitizeRelayRequest,
} from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { ProviderRunResult, ShotRunRecord } from './types.ts';

export interface OotdScene {
  id: OotdSceneId;
  label: string;
  /** 画册里用的拉丁标签，避免镜像缺少中文字体。 */
  labelEn: string;
  /** 只描述要改变的姿势、背景和光线；服装/人物锁定由 buildOotdPrompt 负责。 */
  prompt: string;
}

export const OOTD_SCENES: readonly OotdScene[] = [
  {
    id: 'street',
    label: '街头漫步',
    labelEn: 'STREET',
    prompt:
      'The person is walking naturally toward the camera on a city street in soft daylight, mid-stride, with a gently blurred street and buildings behind them.',
  },
  {
    id: 'cafe',
    label: '咖啡馆',
    labelEn: 'CAFE',
    prompt:
      'The person is standing relaxed near a cafe window or entrance with warm indoor light, weight on one leg and a gentle natural smile, with a softly blurred cafe background.',
  },
  {
    id: 'studio',
    label: '棚拍',
    labelEn: 'STUDIO',
    prompt:
      'The person is standing in a relaxed natural full-body pose in a clean solid-color studio backdrop with soft studio lighting and a simple uncluttered floor.',
  },
];

export function findOotdScene(id: string): OotdScene | undefined {
  return OOTD_SCENES.find((scene) => scene.id === id);
}

/** 多拍允许背景里的街道/家具作为场景的一部分，但不允许新增手持道具或配饰。 */
const OOTD_SUBJECT_LINES = [
  'The result must contain exactly one person, photorealistic with natural hands, fingers, legs and feet.',
  'No text, no logo, no watermark, no extra people, no duplicated limbs, no extra fingers.',
  'Background architecture or furniture may appear only as part of the requested setting; do not add any hand-held props or new accessories.',
];

/**
 * 多拍提示词：只允许改姿势、背景、光线和拍摄感，人物和整套服装必须原样保留。
 * 不复用姿势生成里的 studio 分支（那会把衣服换成白 T 恤），也不复用试衣提示词（会锁死背景）。
 */
export function buildOotdPrompt(scene: OotdScene): string {
  const lines = [
    'Edit Image 1. Image 1 is a finished full-body outfit photo of exactly one person and is the only source for who the person is and what they are wearing.',
    'KEEP THE EXACT OUTFIT: Keep the same person, face, facial features, hair, hairstyle, skin tone, body proportions, outfit, shoes, accessories, layering, colors, patterns, logos, fabric details and overall styling exactly as shown in Image 1. Do not add, remove, replace, recolor or restyle any garment, shoe or accessory.',
    `CHANGE ONLY THE POSE, BACKGROUND, LIGHTING AND PHOTOGRAPHIC TREATMENT: ${scene.prompt}`,
    'Keep the entire body from head to toe inside the frame, with the full outfit and shoes visible.',
    BODY_LOCK_LINE,
    ...REAL_PHOTO_LINES,
  ];
  return composePrompt(lines, '', FACE_IDENTITY_SUFFIX, OOTD_SUBJECT_LINES);
}

export interface OotdSource {
  bytes: Buffer;
  mime: string;
}

export function buildOotdRequest(
  scene: OotdScene,
  source: OotdSource,
  config: RelayConfig,
): Record<string, unknown> {
  return buildPoseStyleRequest(buildOotdPrompt(scene), [{ image: source, label: 'source' }], config);
}

export type OotdExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

export interface OotdShotInput {
  sourceRunId: string;
  scene: OotdScene;
  source: OotdSource;
  config: AppConfig;
  execute?: OotdExecutor;
  runsDir?: string;
  recordLedger?: (record: ShotRunRecord) => void;
  recorder?: RunRecorder;
}

export interface OotdShotOutcome {
  record: ShotRunRecord;
  image?: Buffer;
}

export function assertOotdReady(config: AppConfig): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成多拍需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

function makeShotRunId(sceneId: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `shot-${sceneId.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * 生成一张 OOTD 多拍：凭证检查 → 预留 → 脱敏请求 → 调用中转 → 下载规范化 → 写 shot 记录和账本。
 * 结果只落在 runs 目录，由调用方复制进搭配集；不写模特姿势库。
 */
export async function runOotdShot(input: OotdShotInput): Promise<OotdShotOutcome> {
  const { scene, source, config } = input;
  assertOotdReady(config);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makeShotRunId(scene.id);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = relayEstimateCostCny(config.relay);

  input.recorder?.reserve({
    runId,
    kind: 'shot',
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

  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let image: Buffer | undefined;

  try {
    const body = buildOotdRequest(scene, source, config.relay);
    writeJson(join(runDir, 'request.json'), sanitizeRelayRequest(body));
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
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    }),
  );

  const record: ShotRunRecord = {
    kind: 'shot',
    runId,
    sourceRunId: input.sourceRunId,
    sceneId: scene.id,
    label: scene.label,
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
    estimatedSummary: `OOTD 多拍 ${scene.label} · ${config.relay.model}`,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}
