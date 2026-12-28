import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import sharp, { type OutputInfo as SharpOutputInfo } from 'sharp';
import { ROOT, relayEstimateCostCny, type AppConfig, type RelayConfig } from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { OotdIdentityReference, OotdSource } from './ootd.ts';
import { assertPetMatteReady, mattePetPng } from './pet-matte.ts';
import {
  analyzeAlpha,
  buildMotion,
  canvasBoxToWindow,
  expandBox,
  PET_SKIN_BASELINE_Y,
  PET_SKIN_CANVAS_H,
  PET_SKIN_CANVAS_W,
  PET_SKIN_TOP_PAD,
  PET_SKIN_WINDOW,
  unionBox,
} from './pet-skin-export.ts';
import { buildPoseStyleRequest, composePrompt, downloadGenerated, REAL_PHOTO_LINES } from './pose-gen.ts';
import { actualRelayCost, runRelayRequest, sanitizeRelayRequest } from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { ImageSize } from './sizes.ts';
import type { OotdSpriteRunRecord, ProviderRunResult } from './types.ts';

/**
 * 一张 4×4 动作表：每行一个 momoyu 标准动作、4 帧，只调用 1 次生图。
 * 抠图走内部 matte 服务（本地 rembg），不产生外部生图/视觉请求。
 */
export const PET_ACTION_COLS = 4;
export const PET_ACTION_ROWS = 4;
export const PET_ACTION_FRAMES_PER_ROW = 4;
/** 归一化后的整表尺寸：4×4 格、每格 2:3（340×510）。 */
export const PET_ACTION_SHEET_W = 1360;
export const PET_ACTION_SHEET_H = 2040;
export const PET_ACTION_CELL_W = PET_ACTION_SHEET_W / PET_ACTION_COLS;
export const PET_ACTION_CELL_H = PET_ACTION_SHEET_H / PET_ACTION_ROWS;
export const PET_ACTION_SHEET_SIZE: ImageSize = { resolution: '2K', aspectRatio: '2:3' };
export const PET_ACTION_RECIPE = 'pet-action-sheet-v1';

export const PET_ACTIONS = [
  {
    name: 'idle',
    frames: [
      'relaxed neutral standing pose facing the camera, arms relaxed at the sides',
      'weight shifts onto one leg, shoulders relax, head turns very slightly toward the camera',
      'subtle head tilt and a small relaxed shift of the hips, hands stay at the sides',
      'returns smoothly to the starting neutral standing pose',
    ],
  },
  {
    name: 'waving',
    frames: [
      'raises one hand to shoulder height, palm open toward the camera, starting a friendly wave',
      'waves the raised hand outward to one side with a small smile',
      'waves the raised hand inward to the other side, still smiling',
      'lowers the hand back toward the neutral standing pose',
    ],
  },
  {
    name: 'jumping',
    frames: [
      'slight crouch preparing to jump, knees bent and arms drawn back a little',
      'pushes off the ground, body rising with arms lifting outward',
      'airborne at the top of a small joyful jump, legs slightly tucked and arms up',
      'soft landing with bent knees, returning toward the neutral stance',
    ],
  },
  {
    name: 'waiting',
    frames: [
      'looks slightly to one side with a patient, expectant expression, arms relaxed',
      'turns the gaze to the other side as if waiting for someone, hands still relaxed',
      'one hand rests on the hip while looking toward the camera with a calm smile',
      'returns to the neutral standing pose',
    ],
  },
] as const;

export type PetActionName = (typeof PET_ACTIONS)[number]['name'];

const ACTION_STEPS: Record<string, number> = { waving: 150, jumping: 110, waiting: 180 };

const PET_ACTION_SUBJECT_LINES = [
  'Every one of the sixteen cells must contain exactly one full-body person, photorealistic with natural hands, fingers, legs and feet.',
  'No extra people, no duplicated limbs, no extra fingers, no missing limbs; every body part and every shadow must stay inside its own cell and never cross into a neighbouring cell.',
  'There must be no borders, frames, gutters, white separators, grid lines, divider lines, numbers, labels, captions, arrows, text, logos, watermarks or collage decorations anywhere in the image.',
];

const PET_ACTION_GEOMETRY_LINES = [
  'Edit Image 1. Turn Image 1 into ONE single photographic action sheet (a contact sheet) of exactly sixteen photographs arranged in 4 equal-width columns and 4 equal-height rows, filling the whole vertical 2:3 image edge to edge with no outer margin. Each cell is a vertical 2:3 portrait photograph, and the sixteen cells sit directly next to each other. Read the cells left to right, top row first, then the next row.',
  'All sixteen cells show the exact same person and the exact same outfit: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories, layering, colours, patterns, logos and fabric details exactly as shown in Image 1. Do not add, remove, replace, recolour or restyle any garment, shoe or accessory.',
  'All sixteen cells use the same camera position, lens, distance, lighting and colour grade. Use a clean, plain, evenly lit seamless studio backdrop in every cell, with no props, furniture, scenery, walls with shadows or other objects, so each figure can be cleanly cut out. Keep the subject centred, full body from head to toe with a little headroom and the same subject scale in every cell.',
  'The pose sequence has four rows, one action per row. Each row is a four-frame loop. Do not draw any lines between rows; the rows are separated only by the poses. Row 1 (cells 1-4) = IDLE: {{IDLE}}. Row 2 (cells 5-8) = WAVING: {{WAVING}}. Row 3 (cells 9-12) = JUMPING: {{JUMPING}}. Row 4 (cells 13-16) = WAITING: {{WAITING}}. Only the pose, hands and a slight natural change of expression may change between cells.',
];

function actionSummary(index: number): string {
  const action = PET_ACTIONS[index]!;
  return action.frames.map((frame, i) => `cell ${index * 4 + i + 1}: ${frame}`).join('; ');
}

function buildActionLine(): string {
  return PET_ACTION_GEOMETRY_LINES[3]!
    .replace('{{IDLE}}', actionSummary(0))
    .replace('{{WAVING}}', actionSummary(1))
    .replace('{{JUMPING}}', actionSummary(2))
    .replace('{{WAITING}}', actionSummary(3));
}

const PET_ACTION_FACE_SUFFIX_BASE =
  'All sixteen cells show the exact same person and the exact same face; the facial features in every cell must match Image 1. This image must remain one 4-column × 4-row grid of exactly sixteen equal vertical 2:3 photographs with no borders, no grid lines, no gutters, no numbers and no text.';

const PET_ACTION_IDENTITY_LINES = [
  'Image 2 is a close-up facial-detail reference of the same person, supplied as a facial-features reference only — not a body, pose, hair, outfit or scene reference. Use Image 2 only for the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone. Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2.',
  "Every one of the sixteen cells must show the same face with facial features faithful to Image 2; the head angle, gaze and expression in each cell follow that cell's action. Never swap or blend faces between cells.",
];

export function buildPetActionSheetPrompt(identity?: OotdIdentityReference): string {
  const lines = [
    PET_ACTION_GEOMETRY_LINES[0]!,
    PET_ACTION_GEOMETRY_LINES[1]!,
    ...(identity ? PET_ACTION_IDENTITY_LINES : []),
    PET_ACTION_GEOMETRY_LINES[2]!,
    buildActionLine(),
    ...REAL_PHOTO_LINES,
  ];
  const faceSuffix = identity
    ? 'All sixteen cells show the exact same person and the exact same face; the facial features in every cell must match Image 2 and stay consistent with Image 1. This image must remain one 4-column × 4-row grid of exactly sixteen equal vertical 2:3 photographs with no borders, no grid lines, no gutters, no numbers and no text.'
    : PET_ACTION_FACE_SUFFIX_BASE;
  return composePrompt(lines, '', faceSuffix, PET_ACTION_SUBJECT_LINES);
}

/** Image 1 = 所选造型图；Image 2 = 模特面部细节（可选）。 */
export function buildPetActionSheetRequest(
  shot: OotdSource,
  config: RelayConfig,
  identity?: OotdIdentityReference,
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildPetActionSheetPrompt(identity),
    [
      { image: shot, label: 'scene' },
      ...(identity ? [{ image: identity, label: 'identity' }] : []),
    ],
    config,
    PET_ACTION_SHEET_SIZE,
  );
}

export interface NormalizedPetActionSheet {
  png: Buffer;
  width: number;
  height: number;
}

/** 解码 → 要求 2:3 → 统一为 1360×2040（4×4 格，每格 340×510）。 */
export async function normalizePetActionSheet(input: Buffer): Promise<NormalizedPetActionSheet> {
  let decoded: { data: Buffer; info: SharpOutputInfo };
  try {
    decoded = await sharp(input, { animated: false }).rotate().png().toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new Error(`动作表无法解码：${describeError(error)}`);
  }
  const { width, height } = decoded.info;
  if (Math.abs(width / height - 2 / 3) > 0.015) {
    throw new Error(`动作表必须是 2:3 竖图（实际 ${width}×${height}）`);
  }
  if (width < 1024 || height < 1290) {
    throw new Error(`动作表分辨率过低（${width}×${height}，至少需要约 1024×1290）`);
  }
  const png = await sharp(decoded.data)
    .resize({ width: PET_ACTION_SHEET_W, height: PET_ACTION_SHEET_H, fit: 'fill' })
    .png()
    .toBuffer();
  return { png, width: PET_ACTION_SHEET_W, height: PET_ACTION_SHEET_H };
}

export async function slicePetActionSheet(png: Buffer): Promise<Buffer[]> {
  const meta = await sharp(png).metadata();
  if (meta.width !== PET_ACTION_SHEET_W || meta.height !== PET_ACTION_SHEET_H) {
    throw new Error(`动作表尺寸应为 ${PET_ACTION_SHEET_W}×${PET_ACTION_SHEET_H}`);
  }
  const cells: Buffer[] = [];
  for (let row = 0; row < PET_ACTION_ROWS; row += 1) {
    for (let col = 0; col < PET_ACTION_COLS; col += 1) {
      cells.push(
        await sharp(png)
          .extract({
            left: col * PET_ACTION_CELL_W,
            top: row * PET_ACTION_CELL_H,
            width: PET_ACTION_CELL_W,
            height: PET_ACTION_CELL_H,
          })
          .png()
          .toBuffer(),
      );
    }
  }
  return cells;
}

export interface PetActionSkinManifest {
  schema: 1;
  id: string;
  display_name: string;
  window: { w: number; h: number };
  canvas: { w: number; h: number; baseline_y: number; center_x: number; align: string };
  scale: number;
  anchor: { bottom_y: number };
  head_box: [number, number, number, number];
  mouth_point: [number, number];
  bubble: { top: number; pad: number; max_width: number };
  safe_margin: { top: number; bottom: number; left: number; right: number };
  motion: Record<string, unknown>;
  outline: { color: string; threshold: number; grow: number };
  fx: { kind: string; count: [number, number]; colors: string[] };
  frames: Record<string, string>;
  idle_cycle: string[];
  actions: Record<string, string[]>;
  action_steps_ms: Record<string, number>;
  mini: string;
  source: { provider: string; slug: string; kind: string };
}

export interface PetActionSkinResult {
  manifest: PetActionSkinManifest;
  files: Map<string, Buffer>;
}

function frameKey(actionIndex: number, frameIndex: number): string {
  return `${PET_ACTIONS[actionIndex]!.name}_${frameIndex}`;
}

/**
 * 16 张已抠图的格子（行优先，行=动作，列=帧）→ 480×640 的 momoyu 皮肤帧。
 * 全表共用一套裁剪框/缩放；脚底基线以 idle 行第一帧的下沿为准，保留跳跃时的相对位移。
 */
export async function composePetActionSkin(input: {
  cells: readonly Buffer[];
  slug: string;
  displayName: string;
}): Promise<PetActionSkinResult> {
  if (input.cells.length !== PET_ACTION_COLS * PET_ACTION_ROWS) {
    throw new Error(`动作表需要 ${PET_ACTION_COLS * PET_ACTION_ROWS} 格`);
  }
  const analyses = [];
  for (let index = 0; index < input.cells.length; index += 1) {
    const analysis = await analyzeAlpha(input.cells[index]!);
    if (analysis.opaqueRatio < 0.01) throw new Error(`第 ${index + 1} 格几乎全是透明像素，抠图可能失败`);
    if (analysis.transparentRatio < 0.05) throw new Error(`第 ${index + 1} 格没有透明背景，请先完成抠图`);
    analyses.push(analysis);
  }
  const first = analyses[0]!;
  if (analyses.some((item) => item.width !== first.width || item.height !== first.height)) {
    throw new Error('动作表格子尺寸不一致');
  }
  const content = unionBox(analyses.map((item) => item.bbox));
  const crop = expandBox(content, first.width, first.height);
  const cropW = crop.right - crop.left;
  const cropH = crop.bottom - crop.top;
  const idleBottom = first.bbox.bottom;
  const above = Math.max(1, idleBottom - crop.top);
  const below = Math.max(0, crop.bottom - idleBottom);
  let scale = Math.min(
    PET_SKIN_CANVAS_W / cropW,
    (PET_SKIN_BASELINE_Y - PET_SKIN_TOP_PAD) / above,
  );
  if (below > 0) scale = Math.min(scale, (PET_SKIN_CANVAS_H - PET_SKIN_BASELINE_Y - 2) / below);
  const outW = Math.max(1, Math.round(cropW * scale));
  const outH = Math.max(1, Math.round(cropH * scale));
  const left = Math.round((PET_SKIN_CANVAS_W - outW) / 2);
  const top = Math.max(0, Math.round(PET_SKIN_BASELINE_Y - above * scale));

  const files = new Map<string, Buffer>();
  for (let row = 0; row < PET_ACTION_ROWS; row += 1) {
    for (let col = 0; col < PET_ACTION_FRAMES_PER_ROW; col += 1) {
      const index = row * PET_ACTION_COLS + col;
      const key = frameKey(row, col);
      const extracted = await sharp(input.cells[index]!)
        .ensureAlpha()
        .extract({ left: crop.left, top: crop.top, width: cropW, height: cropH })
        .resize({ width: outW, height: outH, fit: 'fill', kernel: 'lanczos3' })
        .png()
        .toBuffer();
      const frame = await sharp({
        create: {
          width: PET_SKIN_CANVAS_W,
          height: PET_SKIN_CANVAS_H,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([{ input: extracted, left, top }])
        .png()
        .toBuffer();
      files.set(`${key}.png`, frame);
    }
  }

  const base = await analyzeAlpha(files.get('idle_0.png')!);
  const headBox = canvasBoxToWindow(base.bbox);
  const mouthPoint: [number, number] = [
    Math.round((headBox[0] + headBox[2]) / 2),
    Math.max(8, Math.min(PET_SKIN_WINDOW.h - 8, Math.round(headBox[3] - 0.12 * (headBox[3] - headBox[1])))),
  ];
  const miniLeft = Math.max(0, headBox[0] * 2);
  const miniTop = Math.max(0, headBox[1] * 2);
  const miniW = Math.min(PET_SKIN_CANVAS_W - miniLeft, (headBox[2] - headBox[0]) * 2);
  const miniH = Math.min(PET_SKIN_CANVAS_H - miniTop, (headBox[3] - headBox[1]) * 2);
  const mini = await sharp(files.get('idle_0.png')!)
    .extract({ left: miniLeft, top: miniTop, width: miniW, height: miniH })
    .png()
    .toBuffer();
  files.set('mini.png', mini);

  const frameKeys: string[] = [];
  for (let row = 0; row < PET_ACTION_ROWS; row += 1) {
    for (let col = 0; col < PET_ACTION_FRAMES_PER_ROW; col += 1) frameKeys.push(frameKey(row, col));
  }
  const idleCycle = frameKeys.filter((key) => key.startsWith('idle_'));
  const actions: Record<string, string[]> = {};
  const actionSteps: Record<string, number> = {};
  for (let row = 0; row < PET_ACTION_ROWS; row += 1) {
    const name = PET_ACTIONS[row]!.name;
    if (name === 'idle') continue;
    actions[name] = frameKeys.filter((key) => key.startsWith(`${name}_`));
    actionSteps[name] = ACTION_STEPS[name] ?? 140;
  }
  const motion = { ...buildMotion(), idle_step_ms: 360, action_step_ms: 140 };

  const manifest: PetActionSkinManifest = {
    schema: 1,
    id: input.slug,
    display_name: input.displayName,
    window: { ...PET_SKIN_WINDOW },
    canvas: {
      w: PET_SKIN_CANVAS_W,
      h: PET_SKIN_CANVAS_H,
      baseline_y: PET_SKIN_BASELINE_Y,
      center_x: PET_SKIN_CANVAS_W / 2,
      align: 'canvas',
    },
    scale: 1.0,
    anchor: { bottom_y: 300 },
    head_box: headBox,
    mouth_point: mouthPoint,
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion,
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3', '#FFD1DC', '#B9E6FF'] },
    frames: Object.fromEntries(frameKeys.map((key) => [key, `${key}.png`])),
    idle_cycle: idleCycle,
    actions,
    action_steps_ms: actionSteps,
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: input.slug, kind: 'pet-action-sheet' },
  };
  return { manifest, files };
}

export type PetActionSheetExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;
export type PetMatteFn = (png: Buffer) => Promise<Buffer>;

export interface PetActionSheetInput {
  sourceRunId: string;
  setId: string;
  slot: string;
  slotLabel: string;
  shot: OotdSource;
  identity?: OotdIdentityReference;
  config: AppConfig;
  skinId: string;
  displayName: string;
  execute?: PetActionSheetExecutor;
  matte?: PetMatteFn;
  runsDir?: string;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
  recorder?: RunRecorder;
}

export interface PetActionSheetOutcome {
  record: OotdSpriteRunRecord;
  skin?: PetActionSkinResult;
  sheetPng?: Buffer;
  width?: number;
  height?: number;
}

function makePetSheetRunId(slot: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `petsheet-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 生成前的环境检查：生图 Key 必填；用内部 matte 服务时还要求配置 MATTE_URL（测试注入 matte 时免检）。 */
export function assertPetActionSheetReady(config: AppConfig, options: { matte?: boolean } = {}): void {
  if (!config.relay.apiKey) throw new RunBlockedError('生成桌宠动作表需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  if (options.matte !== false) assertPetMatteReady();
}

/**
 * 生成一张 4×4 桌宠动作表并合成 momoyu 皮肤：1 次生图 + 16 次内部抠图（不计外部费用）。
 * 复用 sprite 类运行记录走额度预留/结算与账本，失败也会结算。
 */
export async function runPetActionSheet(input: PetActionSheetInput): Promise<PetActionSheetOutcome> {
  const { config, slot } = input;
  assertPetActionSheetReady(config, { matte: !input.matte });

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const slotLabel = input.slotLabel || slot;
  const runId = makePetSheetRunId(slot);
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
  let sheet: NormalizedPetActionSheet | undefined;
  let skin: PetActionSkinResult | undefined;

  try {
    const body = buildPetActionSheetRequest(input.shot, config.relay, input.identity);
    writeJson(join(runDir, 'request.json'), sanitizeRelayRequest(body));
    const execute = input.execute ?? runRelayRequest;
    result = await execute(config, body);
    if (result.status === 'succeeded' && result.resultUrl) {
      const downloaded = await downloadGenerated(result.resultUrl);
      sheet = await normalizePetActionSheet(downloaded);
      writeFileSync(join(runDir, 'result.png'), sheet.png);

      const cells = await slicePetActionSheet(sheet.png);
      const matte = input.matte ?? ((png: Buffer) => mattePetPng(png));
      const mattedCells = await mapWithLimit(cells, 2, (cell) => matte(cell));
      skin = await composePetActionSkin({ cells: mattedCells, slug: input.skinId, displayName: input.displayName });
    } else if (result.status === 'succeeded') {
      throw new Error('中转返回成功但没有结果图片地址');
    }
  } catch (error) {
    skin = undefined;
    result = {
      ...result,
      status: 'failed',
      error: result.status === 'succeeded'
        ? `云端生成成功但桌宠动作表处理失败：${describeError(error)}`
        : (result.error ?? describeError(error)),
    };
  }

  let resultFile: string | undefined;
  if (sheet) {
    const absolute = join(runDir, 'result.png');
    resultFile = input.runsDir ? absolute : relative(ROOT, absolute).replaceAll('\\', '/');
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
    setId: input.setId,
    slot,
    label: slotLabel,
    provider: 'relay',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: skin ? 'succeeded' : 'failed',
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    resultFile,
    error,
    estimatedSummary: `桌宠动作表 ${slotLabel} · ${config.relay.model}`,
    cols: PET_ACTION_COLS,
    rows: PET_ACTION_ROWS,
    ...(sheet ? { width: sheet.width, height: sheet.height } : {}),
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, ...(skin ? { skin } : {}), ...(sheet ? { sheetPng: sheet.png, width: sheet.width, height: sheet.height } : {}) };
}
