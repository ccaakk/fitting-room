import sharp from 'sharp';
import {
  analyzeAlpha,
  buildMotion,
  canvasBoxToWindow,
  type FrameAnalysis,
  PET_SKIN_CANVAS,
  PET_SKIN_WINDOW,
  type PetSkinCanvasSpec,
} from '../frame.ts';
import { canvasWindowScale, isHiresCanvas, rowGenerationSpec } from '../canvas.ts';
import {
  computeSkinFrameLayout,
  normalizeCellSize,
  renderSkinFrame,
  type SkinFrameLayout,
  type StoredAtlasFrameLayout,
} from '../frame-layout.ts';
import type { PetActionSkinManifest } from '../manifest.ts';
import { assessAtlasCell, mirrorAtlasCell } from './chroma.ts';
import {
  ATLAS_GENERATED_ACTIONS,
  atlasAction,
  atlasFrameKey,
  PET_ATLAS_ACTIONS,
  PET_ATLAS_CELL_H,
  PET_ATLAS_CELL_W,
  PET_ATLAS_H,
  PET_ATLAS_W,
  petAtlasTracks,
} from './layout.ts';
import type { PetAtlasManifest } from './types.ts';

export {
  assessAtlasCell,
  cutoutAtlasCell,
  keyAtlasBackground,
  mirrorAtlasCell,
  sliceAtlasRowStrip,
  type AtlasCellAssessment,
  type CutoutResult,
} from './chroma.ts';
export {
  PET_ATLAS_ROW_CELL_H,
  PET_ATLAS_ROW_CELL_W,
  PET_ATLAS_ROW_H,
  PET_ATLAS_ROW_W,
} from './layout.ts';

export interface AtlasRowInput {
  action: string;
  /** 已抠好透明背景的 8 帧 PNG（同尺寸，行优先对应 4×2 拼图）。 */
  frames: readonly Buffer[];
}

export interface ComposeAtlasInput {
  rows: readonly AtlasRowInput[];
  slug: string;
  displayName: string;
  description?: string;
  /** 目标母版画布：缺省 480×640；960×1280 产出 webp 帧并写入高分辨率 canvas。 */
  canvas?: PetSkinCanvasSpec;
}

export interface ComposeAtlasReport {
  actions: string[];
  mirrored: string[];
  cellCount: number;
  meanKeyed: boolean;
}

export interface ComposeAtlasResult {
  manifest: PetActionSkinManifest;
  atlasManifest: PetAtlasManifest;
  files: Map<string, Buffer>;
  report: ComposeAtlasReport;
  /** 裁剪框/缩放/脚底基线/单格尺寸与画布规格，随 skin.json 持久化供追加动作复用。 */
  frameLayout: StoredAtlasFrameLayout;
}

function collectRows(rows: readonly AtlasRowInput[]): Map<string, readonly Buffer[]> {
  const byAction = new Map<string, readonly Buffer[]>();
  for (const row of rows) {
    if (!ATLAS_GENERATED_ACTIONS.includes(row.action)) {
      throw new Error(`未知或不需要单独生成的图集动作行：${row.action}`);
    }
    if (byAction.has(row.action)) throw new Error(`动作行重复：${row.action}`);
    if (row.frames.length !== 8) throw new Error(`动作 ${row.action} 需要 8 帧，实际 ${row.frames.length} 帧`);
    byAction.set(row.action, row.frames);
  }
  for (const action of ATLAS_GENERATED_ACTIONS) {
    if (!byAction.has(action)) throw new Error(`缺少动作行：${action}`);
  }
  return byAction;
}

async function validateCells(action: string, frames: readonly Buffer[]): Promise<void> {
  const firstMeta = await sharp(frames[0]!).metadata();
  for (let frame = 0; frame < frames.length; frame += 1) {
    const meta = await sharp(frames[frame]!).metadata();
    if (meta.width !== firstMeta.width || meta.height !== firstMeta.height) {
      throw new Error(`动作 ${action} 的帧尺寸不一致`);
    }
  }
  for (let frame = 0; frame < frames.length; frame += 1) {
    const assessment = await assessAtlasCell(frames[frame]!);
    if (!assessment.ok) {
      throw new Error(`动作 ${action} 第 ${frame + 1} 帧质检不通过：${assessment.problems.join('；')}`);
    }
  }
}

/** 图集单格的裁剪框与目标缩放（追加动作时复用同一换算，保证新格子与旧格子对齐）。 */
export function computeAtlasCellGeometry(layout: SkinFrameLayout): {
  crop: { left: number; top: number; width: number; height: number };
  size: { outW: number; outH: number; left: number; top: number };
} {
  const crop = {
    left: layout.crop.left,
    top: layout.crop.top,
    width: layout.cropW,
    height: layout.cropH,
  };
  const atlasMaxW = PET_ATLAS_CELL_W - 8;
  const atlasMaxH = PET_ATLAS_CELL_H - 10;
  const atlasScale = Math.min(atlasMaxW / layout.cropW, atlasMaxH / layout.cropH);
  const size = {
    outW: Math.max(1, Math.round(layout.cropW * atlasScale)),
    outH: Math.max(1, Math.round(layout.cropH * atlasScale)),
    left: 0,
    top: 0,
  };
  size.left = Math.round((PET_ATLAS_CELL_W - size.outW) / 2);
  size.top = Math.round((PET_ATLAS_CELL_H - size.outH) / 2);
  return { crop, size };
}

export async function renderAtlasCell(
  cell: Buffer,
  crop: { left: number; top: number; width: number; height: number },
  size: { outW: number; outH: number; left: number; top: number },
): Promise<Buffer> {
  const extracted = await sharp(cell)
    .ensureAlpha()
    .extract(crop)
    .resize({ width: size.outW, height: size.outH, fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();
  return sharp({
    create: {
      width: PET_ATLAS_CELL_W,
      height: PET_ATLAS_CELL_H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: extracted, left: size.left, top: size.top }])
    .png()
    .toBuffer();
}

async function buildMiniAndFace(idle0: Buffer, canvas: PetSkinCanvasSpec): Promise<{
  headBox: [number, number, number, number];
  mouthPoint: [number, number];
  mini: Buffer;
}> {
  const base = await analyzeAlpha(idle0);
  const headBox = canvasBoxToWindow(base.bbox, canvas);
  const mouthPoint: [number, number] = [
    Math.round((headBox[0] + headBox[2]) / 2),
    Math.max(8, Math.min(PET_SKIN_WINDOW.h - 8, Math.round(headBox[3] - 0.12 * (headBox[3] - headBox[1])))),
  ];
  const ratio = canvasWindowScale(canvas);
  const miniLeft = Math.max(0, headBox[0] * ratio);
  const miniTop = Math.max(0, headBox[1] * ratio);
  const miniW = Math.min(canvas.w - miniLeft, (headBox[2] - headBox[0]) * ratio);
  const miniH = Math.min(canvas.h - miniTop, (headBox[3] - headBox[1]) * ratio);
  const mini = await sharp(idle0).extract({ left: miniLeft, top: miniTop, width: miniW, height: miniH }).png().toBuffer();
  return { headBox, mouthPoint, mini };
}

/**
 * 把 8 个动作行的已抠图帧（每行 8 帧）+ 镜像派生的 running-left 合成：
 * - spritesheet.webp（1536×1872，8×9 格）+ atlas.json（Codex/dsh-pet 规格 + tracks）
 * - momoyu 兼容的 72 张 480×640 PNG + mini.png + pet.json manifest
 */
export async function composeAtlasSkin(input: ComposeAtlasInput): Promise<ComposeAtlasResult> {
  const canvas = input.canvas ?? PET_SKIN_CANVAS;
  const spec = rowGenerationSpec(canvas);
  const hires = isHiresCanvas(canvas);
  const frameExt = hires ? 'webp' : 'png';
  const byAction = collectRows(input.rows);
  for (const action of ATLAS_GENERATED_ACTIONS) {
    await validateCells(action, byAction.get(action)!);
  }
  const rightRun = byAction.get('running-right')!;
  const runningLeft = await Promise.all(rightRun.map((frame) => mirrorAtlasCell(frame)));

  const cellsByKey = new Map<string, Buffer>();
  for (const action of PET_ATLAS_ACTIONS) {
    const frames = action.mirrorOf ? runningLeft : byAction.get(action.name)!;
    for (let index = 0; index < frames.length; index += 1) {
      const key = atlasFrameKey(action.name, index);
      // 统一归一到目标母版的单格尺寸（不同来源/母版的格子混用时坐标一致）。
      cellsByKey.set(key, await normalizeCellSize(frames[index]!, spec.cellW, spec.cellH));
    }
  }

  const analyses = new Map<string, FrameAnalysis>();
  for (const [key, cell] of cellsByKey) analyses.set(key, await analyzeAlpha(cell));
  const orderedAnalyses = [...cellsByKey.keys()].map((key) => analyses.get(key)!);
  const skinLayout = computeSkinFrameLayout(orderedAnalyses, 0, canvas);

  const files = new Map<string, Buffer>();
  const frameKeys: string[] = [];
  let idleFramePng: Buffer | undefined;
  for (const action of PET_ATLAS_ACTIONS) {
    for (let frame = 0; frame < 8; frame += 1) {
      const key = atlasFrameKey(action.name, frame);
      frameKeys.push(key);
      const png = await renderSkinFrame(cellsByKey.get(key)!, skinLayout, canvas);
      if (key === 'idle_0') idleFramePng = png;
      // 960 母版帧用 webp（967×1280 级别的 72 张 PNG 会撑爆客户端 64MB 解压上限）。
      const out = hires ? await sharp(png).webp({ quality: 92 }).toBuffer() : png;
      files.set(`${key}.${frameExt}`, out);
    }
  }
  const { headBox, mouthPoint, mini } = await buildMiniAndFace(idleFramePng!, canvas);
  files.set('mini.png', mini);

  const { crop: cropRect, size: atlasSize } = computeAtlasCellGeometry(skinLayout);

  const atlasCells: Array<{ input: Buffer; left: number; top: number }> = [];
  for (let row = 0; row < PET_ATLAS_ACTIONS.length; row += 1) {
    const action = PET_ATLAS_ACTIONS[row]!;
    for (let col = 0; col < 8; col += 1) {
      const key = atlasFrameKey(action.name, col);
      const atlasCell = await renderAtlasCell(cellsByKey.get(key)!, cropRect, atlasSize);
      atlasCells.push({ input: atlasCell, left: col * PET_ATLAS_CELL_W, top: row * PET_ATLAS_CELL_H });
    }
  }
  const sheetPng = await sharp({
    create: {
      width: PET_ATLAS_W,
      height: PET_ATLAS_H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(atlasCells)
    .png()
    .toBuffer();
  files.set('spritesheet.webp', await sharp(sheetPng).webp({ lossless: true }).toBuffer());

  const tracks = petAtlasTracks();
  const atlasManifest: PetAtlasManifest = {
    id: input.slug,
    displayName: input.displayName,
    ...(input.description ? { description: input.description } : {}),
    spritesheetPath: 'spritesheet.webp',
    spriteVersionNumber: 1,
    tracks,
  };
  files.set('atlas.json', Buffer.from(`${JSON.stringify(atlasManifest, null, 2)}\n`, 'utf8'));

  const idleCycle = frameKeys.filter((key) => key.startsWith('idle_'));
  const actions: Record<string, string[]> = {};
  const actionSteps: Record<string, number> = {};
  for (const action of PET_ATLAS_ACTIONS) {
    if (action.name === 'idle') continue;
    actions[action.momoyuName] = frameKeys.filter((key) => key.startsWith(`${action.momoyuName}_`));
    actionSteps[action.momoyuName] = action.stepMs;
  }
  const manifest: PetActionSkinManifest = {
    schema: 1,
    id: input.slug,
    display_name: input.displayName,
    window: { ...PET_SKIN_WINDOW },
    canvas: {
      w: canvas.w,
      h: canvas.h,
      baseline_y: canvas.baselineY,
      center_x: canvas.w / 2,
      align: 'canvas',
    },
    scale: 1.0,
    anchor: { bottom_y: 300 },
    head_box: headBox,
    mouth_point: mouthPoint,
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion: {
      ...buildMotion(),
      idle_step_ms: atlasAction('idle').stepMs,
      action_step_ms: 140,
    },
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3', '#FFD1DC', '#B9E6FF'] },
    frames: Object.fromEntries(frameKeys.map((key) => [key, `${key}.${frameExt}`])),
    idle_cycle: idleCycle,
    actions,
    action_steps_ms: actionSteps,
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: input.slug, kind: 'pet-atlas' },
    render: {
      kind: 'atlas',
      version: 1,
      manifest: 'atlas.json',
      atlas: 'spritesheet.webp',
      files: ['atlas.json', 'spritesheet.webp'],
      actions: PET_ATLAS_ACTIONS.map((action) => action.name),
      tracks,
    },
  };
  return {
    manifest,
    atlasManifest,
    files,
    report: {
      actions: PET_ATLAS_ACTIONS.map((action) => action.name),
      mirrored: ['running-left'],
      cellCount: PET_ATLAS_ACTIONS.length * 8,
      meanKeyed: true,
    },
    frameLayout: {
      ...skinLayout,
      cellW: spec.cellW,
      cellH: spec.cellH,
      canvas: { ...canvas },
    },
  };
}
