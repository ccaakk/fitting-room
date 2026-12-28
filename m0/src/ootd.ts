import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  hasRelayBaseUrl,
  RELAY_BASE_URL_MISSING_MESSAGE,
  ROOT,
  relayEstimateCostCny,
  type AppConfig,
  type RelayConfig,
} from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeResultImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { OotdPlanShot, OotdSceneId } from './looksets.ts';
import { buildPoseStyleRequest, composePrompt, downloadGenerated, REAL_PHOTO_LINES } from './pose-gen.ts';
import {
  actualRelayCost,
  BODY_LOCK_LINE,
  FACE_IDENTITY_SUFFIX,
  faceIdentitySuffixForReference,
  runRelayRequest,
  sanitizeRelayRequest,
  tryonSmallFaceLine,
} from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { ImageSize } from './sizes.ts';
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

/** 多拍身份参考：只接受已保存的面部细节或从原图裁出的头肩照（都只取五官，不带原服装/姿势）。 */
export interface OotdIdentityReference {
  bytes: Buffer;
  mime: string;
  source: 'face-detail' | 'headshot-crop';
}

/** 带面部细节参考时的身份约束：Image 2 只供五官，姿势/表情/发型/服装都按 Image 1。 */
const OOTD_IDENTITY_LINES = [
  'Image 2 is a close-up facial-detail reference of the same person, supplied as a facial-features reference only — not a body, pose, hair or outfit reference. Copy only the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone — from Image 2. Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2.',
  "Keep the head angle, gaze, expression, hairstyle and hair colour from Image 1, and keep the body pose and outfit from Image 1; only the facial features come from Image 2. If matching the facial features from Image 2 conflicts with Image 1's pose, head angle, gaze or expression, keep Image 1 and approximate the facial features — never change the pose, head angle, gaze, expression or limb positions to match Image 2.",
  'Image 1 is the only source for the outfit, shoes, accessories, pose, body and scene; never copy, blend or replace them with anything from Image 2.',
];

const OOTD_IDENTITY_BODY_LINE =
  `${BODY_LOCK_LINE} Image 2 is not a body reference; never take body proportions, pose, outfit, framing, lighting or background from it.`;

/** 方案版多拍可能拍特写，不能限定「full-body shot」里脸小。 */
const OOTD_IDENTITY_PLAN_FACE_LINE =
  'Copy every facial feature faithfully from Image 2 instead of inventing a generic face, whether the face is small in the frame or shown close-up, while keeping the head angle, gaze, expression and pose from Image 1.';

const OOTD_IDENTITY_OUTFIT_LOCK =
  'KEEP THE EXACT OUTFIT: Keep the same hairstyle, hair colour, body proportions, outfit, shoes, accessories, layering, colors, patterns, logos, fabric details and overall styling exactly as shown in Image 1. Do not add, remove, replace, recolor or restyle any garment, shoe or accessory.';

const OOTD_IDENTITY_FACE_SUFFIX = faceIdentitySuffixForReference(2, { headshot: true });

/**
 * 多拍提示词：只允许改姿势、背景、光线和拍摄感，人物和整套服装必须原样保留。
 * 传 identity 时附上 Image 2 面部细节参考：五官按 Image 2，姿势/表情/发型/服装仍按 Image 1。
 * 不复用姿势生成里的 studio 分支（那会把衣服换成白 T 恤），也不复用试衣提示词（会锁死背景）。
 */
export function buildOotdPrompt(scene: OotdScene, identity?: OotdIdentityReference): string {
  if (identity) {
    const lines = [
      'Edit Image 1. Image 1 is a finished full-body outfit photo of exactly one person and the only source for the pose, head angle, gaze, expression, hairstyle, hair colour, body proportions, outfit, shoes, accessories and scene.',
      OOTD_IDENTITY_OUTFIT_LOCK,
      ...OOTD_IDENTITY_LINES,
      `CHANGE ONLY THE POSE, BACKGROUND, LIGHTING AND PHOTOGRAPHIC TREATMENT: ${scene.prompt}`,
      'Keep the entire body from head to toe inside the frame, with the full outfit and shoes visible.',
      OOTD_IDENTITY_BODY_LINE,
      ...REAL_PHOTO_LINES,
      tryonSmallFaceLine(2),
    ];
    return composePrompt(lines, '', OOTD_IDENTITY_FACE_SUFFIX, OOTD_SUBJECT_LINES);
  }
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

/**
 * AI 方案的多拍提示词：场景、姿势、景别、人物占比、机位和构图都来自方案，
 * 不再强制全身入镜；人物和整套服装的锁定仍由服务端固定追加并且优先级最高。
 * 传 identity 时附上 Image 2 面部细节参考：五官按 Image 2，姿势/表情/发型/服装仍按 Image 1。
 */
export function buildOotdPlanPrompt(
  plan: Pick<OotdPlanShot, 'prompt'>,
  identity?: OotdIdentityReference,
): string {
  if (identity) {
    const lines = [
      'Edit Image 1. Image 1 is a finished outfit photo of exactly one person and the only source for the pose, head angle, gaze, expression, hairstyle, hair colour, body proportions, outfit, shoes, accessories and scene.',
      OOTD_IDENTITY_OUTFIT_LOCK,
      ...OOTD_IDENTITY_LINES,
      `CHANGE ONLY THE POSE, CAMERA, FRAMING, BACKGROUND, LIGHTING AND PHOTOGRAPHIC TREATMENT AS DESCRIBED: ${plan.prompt}`,
      'Follow the requested shot size, the requested scale and placement of the person within the scene, the requested camera angle and the requested composition. The outfit must remain the subject of the photo and clearly recognizable. Framing or cropping is allowed only as the requested composition requires; every part of the outfit visible in the frame must match Image 1. Do not force a full-body shot when the requested composition is different.',
      'If any instruction in the photography description conflicts with keeping the facial features as in Image 2 or the pose, head angle, gaze, expression, hairstyle and outfit exactly as in Image 1, the identity, pose and outfit lock always wins.',
      OOTD_IDENTITY_BODY_LINE,
      ...REAL_PHOTO_LINES,
      OOTD_IDENTITY_PLAN_FACE_LINE,
    ];
    return composePrompt(lines, '', OOTD_IDENTITY_FACE_SUFFIX, OOTD_SUBJECT_LINES);
  }
  const lines = [
    'Edit Image 1. Image 1 is a finished outfit photo of exactly one person and is the only source for who the person is and what they are wearing.',
    'KEEP THE EXACT OUTFIT: Keep the same person, face, facial features, hair, hairstyle, skin tone, body proportions, outfit, shoes, accessories, layering, colors, patterns, logos, fabric details and overall styling exactly as shown in Image 1. Do not add, remove, replace, recolor or restyle any garment, shoe or accessory.',
    `CHANGE ONLY THE POSE, CAMERA, FRAMING, BACKGROUND, LIGHTING AND PHOTOGRAPHIC TREATMENT AS DESCRIBED: ${plan.prompt}`,
    'Follow the requested shot size, the requested scale and placement of the person within the scene, the requested camera angle and the requested composition. The outfit must remain the subject of the photo and clearly recognizable. Framing or cropping is allowed only as the requested composition requires; every part of the outfit visible in the frame must match Image 1. Do not force a full-body shot when the requested composition is different.',
    'If any instruction in the photography description conflicts with keeping the person and the outfit exactly as in Image 1, the identity and outfit lock always wins.',
    BODY_LOCK_LINE,
    ...REAL_PHOTO_LINES,
  ];
  return composePrompt(lines, '', FACE_IDENTITY_SUFFIX, OOTD_SUBJECT_LINES);
}

/** 一套多拍暂时固定出图尺寸：不受试衣所选尺寸与后端尺寸目录影响。 */
export const OOTD_IMAGE_SIZE: ImageSize = { resolution: '2K', aspectRatio: '2:3' };

export interface OotdSource {
  bytes: Buffer;
  mime: string;
}

function ootdRequestImages(
  source: OotdSource,
  identity?: OotdIdentityReference,
): Array<{ image: OotdSource; label: string }> {
  return [
    { image: source, label: 'source' },
    ...(identity ? [{ image: identity, label: 'identity' }] : []),
  ];
}

export function buildOotdRequest(
  scene: OotdScene,
  source: OotdSource,
  config: RelayConfig,
  identity?: OotdIdentityReference,
  imageSize?: ImageSize,
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildOotdPrompt(scene, identity),
    ootdRequestImages(source, identity),
    config,
    imageSize,
  );
}

export function buildOotdPlanRequest(
  plan: Pick<OotdPlanShot, 'prompt'>,
  source: OotdSource,
  config: RelayConfig,
  identity?: OotdIdentityReference,
  imageSize?: ImageSize,
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildOotdPlanPrompt(plan, identity),
    ootdRequestImages(source, identity),
    config,
    imageSize,
  );
}

export type OotdExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

export interface OotdShotInput {
  sourceRunId: string;
  /** 旧版固定三场景重试使用。与 plan 二选一。 */
  scene?: OotdScene;
  /** 新方案模式使用。 */
  plan?: OotdPlanShot;
  source: OotdSource;
  /** 模特面部细节参考图（Image 2）：有则五官按它锁，服装/姿势仍按 Image 1。 */
  identity?: OotdIdentityReference;
  /** 出图尺寸；缺省沿用 2:3 / 2K 旧默认。 */
  imageSize?: ImageSize;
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
  if (!hasRelayBaseUrl(config.relay)) {
    throw new RunBlockedError(RELAY_BASE_URL_MISSING_MESSAGE);
  }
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
  const { scene, plan, source, config } = input;
  if (!scene && !plan) throw new Error('缺少多拍场景或方案');
  assertOotdReady(config);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const targetId = plan ? plan.id : scene!.id;
  const targetLabel = plan ? plan.title : scene!.label;
  const runId = makeShotRunId(targetId);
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
    const body = plan
      ? buildOotdPlanRequest(plan, source, config.relay, input.identity, input.imageSize)
      : buildOotdRequest(scene!, source, config.relay, input.identity, input.imageSize);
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
    sceneId: targetId,
    label: targetLabel,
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
    estimatedSummary: `OOTD 多拍 ${targetLabel} · ${config.relay.model}`,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}
