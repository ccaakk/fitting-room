import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import sharp, { type OutputInfo as SharpOutputInfo } from 'sharp';
import {
  hasRelayBaseUrl,
  RELAY_BASE_URL_MISSING_MESSAGE,
  ROOT,
  relayEstimateCostCny,
  type AppConfig,
  type RelayConfig,
} from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { OotdIdentityReference, OotdSource } from './ootd.ts';
import { buildPoseStyleRequest, composePrompt, downloadGenerated, REAL_PHOTO_LINES } from './pose-gen.ts';
import { actualRelayCost, runRelayRequest, sanitizeRelayRequest } from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { ImageSize } from './sizes.ts';
import type { OotdSpriteRunRecord, ProviderRunResult } from './types.ts';

/** 精灵图：一张 1:1 方图里 3 列 × 2 行共 6 格，每格 2:3 竖版，播放时逐格切帧。 */
export const OOTD_SPRITE_COLS = 3;
export const OOTD_SPRITE_ROWS = 2;
export const OOTD_SPRITE_FRAME_COUNT = OOTD_SPRITE_COLS * OOTD_SPRITE_ROWS;
export const OOTD_SPRITE_FRAME_MS = 220;
/** 固定 2K + 1:1（3×2 个 2:3 格子正好是正方形），不受搭配集锁定的出图尺寸影响。 */
export const OOTD_SPRITE_SIZE: ImageSize = { resolution: '2K', aspectRatio: '1:1' };
export const OOTD_SPRITE_RECIPE = 'ootd-shot-sprite-v1';

const SPRITE_MIN_EDGE = 1024;
const SPRITE_MAX_EDGE = 4096;
const SPRITE_ASPECT_TOLERANCE = 0.01;

const SPRITE_SUBJECT_LINES = [
  'Each of the six cells must contain exactly one person, photorealistic with natural hands, fingers, legs and feet.',
  'No extra people, no duplicated limbs, no extra fingers, no missing limbs; every body part, shadow and background object must stay inside its own cell and never cross into a neighbouring cell.',
  'There must be no borders, frames, picture frames, gutters, white separators, grid lines, divider lines, numbers, labels, captions, arrows, text, logos, watermarks or collage decorations anywhere in the image.',
];

const SPRITE_FACE_SUFFIX =
  'All six cells show the exact same person and the exact same face; the facial features in every cell must match Image 1. This image must remain one 3-column × 2-row grid of exactly six equal vertical 2:3 photographs with no borders, no grid lines, no gutters, no numbers and no text.';

const SPRITE_FACE_SUFFIX_WITH_IDENTITY =
  'All six cells show the exact same person and the exact same face; the facial features in every cell must match Image 2 and stay consistent with Image 1. This image must remain one 3-column × 2-row grid of exactly six equal vertical 2:3 photographs with no borders, no grid lines, no gutters, no numbers and no text.';

const SPRITE_GEOMETRY_LINES = [
  'Edit Image 1. Turn Image 1 into ONE single square 1:1 sprite sheet (a contact sheet) of exactly six photographs arranged in 3 equal-width columns and 2 equal-height rows, filling the whole square edge to edge with no outer margin. Each cell is a vertical 2:3 portrait photograph, and the six cells sit directly next to each other. Read the cells left to right, top row first, then bottom row.',
  'All six cells are six consecutive moments of the same photo shoot in the same place: identical camera position, lens, distance, lighting, background, colour grade and overall composition. Do not change the scene, props, zoom or crop between cells.',
  'Framing in every cell: show the same composition as Image 1 reframed to a vertical 2:3 cell, with the same subject scale and the same parts of the outfit visible. If Image 1 is not vertical, extend the existing scene naturally upward and downward to fill the 2:3 cell without adding new objects. Keep the person centred; where Image 1 shows the whole person, keep the entire body from head to toe inside every cell. Keep the head height, floor line and margins consistent across all six cells. Never zoom in or out from cell to cell.',
  'POSE SEQUENCE (a six-frame loop; only the pose and a slight natural change of expression may change between cells): cell 1 (top-left) = the exact pose from Image 1; cell 2 (top-middle) = weight shifts onto one leg and the head turns slightly toward the camera; cell 3 (top-right) = one hand rests on the hip; cell 4 (bottom-left) = that same hand is raised to shoulder height in a small friendly wave; cell 5 (bottom-middle) = slight head tilt while holding the wave; cell 6 (bottom-right) = the hand lowers back toward the starting stance so the loop returns naturally to cell 1. No walking, no sitting, no leaning against objects, no new props, no scene change; keep hands and fingers natural and anatomically correct.',
];

const SPRITE_IDENTITY_LINES = [
  'Image 2 is a close-up facial-detail reference of the same person, supplied as a facial-features reference only — not a body, pose, hair, outfit or scene reference. Use Image 2 only for the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone. Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2.',
  "Every one of the six cells must show the same face with facial features faithful to Image 2; the head angle, gaze and expression in each cell follow that cell's action. Never swap or blend faces between cells, and never copy Image 2's outfit, hairstyle or background.",
];

/**
 * OOTD 场景图精灵动图提示词：把 Image 1（用户点的那张场景图）改写成 3×2 六格换姿势小连拍。
 * 不复用多拍的 OOTD_SUBJECT_LINES（“exactly one person” 与六格冲突），也不用锁头部角度的身份后缀。
 * 传 identity 时 Image 2 只提供五官细节；不传时提示词里不出现 Image 2。
 */
export function buildOotdSpritePrompt(identity?: OotdIdentityReference): string {
  const lines = [
    SPRITE_GEOMETRY_LINES[0]!,
    'Image 1 is a finished outfit photo of exactly one person and the only source for the person, face, hairstyle, hair colour, body proportions, outfit, shoes, accessories, pose, camera, framing, lens, scene, background, props, lighting and colour grade. KEEP THE EXACT OUTFIT in all six cells: keep the same hairstyle, hair colour, body proportions, outfit, shoes, accessories, layering, colors, patterns, logos, fabric details and overall styling exactly as shown in Image 1. Do not add, remove, replace, recolor or restyle any garment, shoe or accessory, and keep the same background and props as Image 1 in all six cells.',
    ...(identity ? SPRITE_IDENTITY_LINES : []),
    ...SPRITE_GEOMETRY_LINES.slice(1),
    ...REAL_PHOTO_LINES,
  ];
  return composePrompt(lines, '', identity ? SPRITE_FACE_SUFFIX_WITH_IDENTITY : SPRITE_FACE_SUFFIX, SPRITE_SUBJECT_LINES);
}

/** 精灵图请求：Image 1 = 该场景图，Image 2 = 模特脸部特写（可选）；尺寸固定 2K + 1:1。 */
export function buildOotdSpriteRequest(
  shot: OotdSource,
  config: RelayConfig,
  identity?: OotdIdentityReference,
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildOotdSpritePrompt(identity),
    [
      { image: shot, label: 'scene' },
      ...(identity ? [{ image: identity, label: 'identity' }] : []),
    ],
    config,
    OOTD_SPRITE_SIZE,
  );
}

export interface NormalizedOotdSprite {
  png: Buffer;
  width: number;
  height: number;
}

/**
 * 精灵图落盘前的确定性校验与转码：解码/自动旋转 → PNG；要求 1:1 方图、最小边长 1024；
 * 超过 4096 等比缩小。明显非方图或过小直接失败（保留旧图，用户可重新生成）。
 */
export async function normalizeOotdSprite(input: Buffer): Promise<NormalizedOotdSprite> {
  let decoded: { data: Buffer; info: SharpOutputInfo };
  try {
    decoded = await sharp(input, { animated: false }).rotate().png().toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new Error(`精灵图无法解码：${describeError(error)}`);
  }
  const { width, height } = decoded.info;
  if (Math.abs(width / height - 1) > SPRITE_ASPECT_TOLERANCE) {
    throw new Error(`精灵图必须是 1:1 方图（实际 ${width}×${height}）`);
  }
  if (Math.min(width, height) < SPRITE_MIN_EDGE) {
    throw new Error(`精灵图分辨率过低（${width}×${height}，至少 ${SPRITE_MIN_EDGE}）`);
  }
  if (Math.max(width, height) <= SPRITE_MAX_EDGE) {
    return { png: decoded.data, width, height };
  }
  const resized = await sharp(decoded.data)
    .resize({ width: SPRITE_MAX_EDGE, height: SPRITE_MAX_EDGE, fit: 'inside' })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { png: resized.data, width: resized.info.width, height: resized.info.height };
}

export interface OotdSpriteGifOptions {
  cols: number;
  rows: number;
  frameMs: number;
}

/**
 * 把 3×2 精灵图切成等大的格子并按帧时长合成无限循环 GIF（下载用）。
 * 各帧取固定 cellW × cellH（忽略右侧/底部不足一格的零头像素），保证 GIF 帧尺寸一致。
 */
export async function composeOotdSpriteGif(png: Buffer, options: OotdSpriteGifOptions): Promise<Buffer> {
  const { cols, rows, frameMs } = options;
  if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
    throw new Error('精灵图行列数不合法');
  }
  if (cols * rows < 2) throw new Error('合成动图至少需要 2 帧');
  if (!Number.isFinite(frameMs) || frameMs <= 0) throw new Error('帧时长不合法');
  const meta = await sharp(png).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < cols || height < rows) throw new Error(`精灵图尺寸过小（${width}×${height}），无法切格合成动图`);
  const cellW = Math.floor(width / cols);
  const cellH = Math.floor(height / rows);
  const frames: Buffer[] = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      frames.push(
        await sharp(png)
          .extract({ left: col * cellW, top: row * cellH, width: cellW, height: cellH })
          .png()
          .toBuffer(),
      );
    }
  }
  const delay = Math.max(1, Math.round(frameMs));
  return sharp(frames, { join: { animated: true } })
    .gif({ delay: frames.map(() => delay), loop: 0 })
    .toBuffer();
}

function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 精灵图的参考图签名：场景图 + 可选脸部特写；与搭配集其它字段无关。 */
export function ootdSpriteInputKey(shotBytes: Buffer, identity?: OotdIdentityReference): string {
  const parts = [OOTD_SPRITE_RECIPE, sha256Hex(shotBytes)];
  parts.push(identity ? `${identity.source}:${sha256Hex(identity.bytes)}` : 'none');
  return sha256Hex(parts.join('|'));
}

export function assertOotdSpriteReady(config: AppConfig): void {
  if (!hasRelayBaseUrl(config.relay)) {
    throw new RunBlockedError(RELAY_BASE_URL_MISSING_MESSAGE);
  }
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成灵动图需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

export type OotdSpriteExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

export interface OotdShotSpriteInput {
  sourceRunId: string;
  setId?: string;
  /** 目标多拍图槽位（如 shot-1 / shot-street）。 */
  slot: string;
  /** 多拍图可读名称，用于记录 label。 */
  slotLabel: string;
  /** Image 1：用户点的那张场景图。 */
  shot: OotdSource;
  /** Image 2：模特面部细节（可选）。 */
  identity?: OotdIdentityReference;
  config: AppConfig;
  execute?: OotdSpriteExecutor;
  runsDir?: string;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
  recorder?: RunRecorder;
}

export interface OotdShotSpriteOutcome {
  record: OotdSpriteRunRecord;
  png?: Buffer;
  width?: number;
  height?: number;
}

function makeSpriteRunId(slot: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `sprite-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * 生成一张场景图的精灵动图：凭证检查 → 预留 → 脱敏请求 → 调用中转 → 下载并校验转码 → 写记录和账本。
 * 结果只落在 runs 目录，由调用方复制进搭配集槽位；失败也落记录并结算（已发出的调用保守计费）。
 */
export async function runOotdShotSprite(input: OotdShotSpriteInput): Promise<OotdShotSpriteOutcome> {
  const { config, slot } = input;
  assertOotdSpriteReady(config);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const slotLabel = input.slotLabel || slot;
  const runId = makeSpriteRunId(slot);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = relayEstimateCostCny(config.relay);

  input.recorder?.reserve({
    runId,
    kind: 'sprite',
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
  let sprite: NormalizedOotdSprite | undefined;

  try {
    const body = buildOotdSpriteRequest(input.shot, config.relay, input.identity);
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
      sprite = await normalizeOotdSprite(downloaded);
      const absolute = join(runDir, 'result.png');
      writeFileSync(absolute, sprite.png);
      resultFile = input.runsDir ? absolute : relative(ROOT, absolute).replaceAll('\\', '/');
    } catch (error) {
      sprite = undefined;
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

  const record: OotdSpriteRunRecord = {
    kind: 'sprite',
    runId,
    sourceRunId: input.sourceRunId,
    ...(input.setId ? { setId: input.setId } : {}),
    slot,
    label: slotLabel,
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
    estimatedSummary: `OOTD 精灵动图 ${slotLabel} · ${config.relay.model}`,
    cols: OOTD_SPRITE_COLS,
    rows: OOTD_SPRITE_ROWS,
    ...(sprite ? { width: sprite.width, height: sprite.height } : {}),
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, ...(sprite ? { png: sprite.png, width: sprite.width, height: sprite.height } : {}) };
}
