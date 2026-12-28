import sharp from 'sharp';
import {
  analyzeAlpha,
  buildMotion,
  canvasBoxToWindow,
  type FrameAnalysis,
  PET_SKIN_BASELINE_Y,
  PET_SKIN_CANVAS_H,
  PET_SKIN_CANVAS_W,
  PET_SKIN_WINDOW,
} from '../frame.ts';
import { computeSkinFrameLayout, renderSkinFrame } from '../frame-layout.ts';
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

async function renderAtlasCell(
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

async function buildMiniAndFace(idle0: Buffer): Promise<{
  headBox: [number, number, number, number];
  mouthPoint: [number, number];
  mini: Buffer;
}> {
  const base = await analyzeAlpha(idle0);
  const headBox = canvasBoxToWindow(base.bbox);
  const mouthPoint: [number, number] = [
    Math.round((headBox[0] + headBox[2]) / 2),
    Math.max(8, Math.min(PET_SKIN_WINDOW.h - 8, Math.round(headBox[3] - 0.12 * (headBox[3] - headBox[1])))),
  ];
  const miniLeft = Math.max(0, headBox[0] * 2);
  const miniTop = Math.max(0, headBox[1] * 2);
  const miniW = Math.min(PET_SKIN_CANVAS_W - miniLeft, (headBox[2] - headBox[0]) * 2);
  const miniH = Math.min(PET_SKIN_CANVAS_H - miniTop, (headBox[3] - headBox[1]) * 2);
  const mini = await sharp(idle0).extract({ left: miniLeft, top: miniTop, width: miniW, height: miniH }).png().toBuffer();
  return { headBox, mouthPoint, mini };
}

/**
 * 把 8 个动作行的已抠图帧（每行 8 帧）+ 镜像派生的 running-left 合成：
 * - spritesheet.webp（1536×1872，8×9 格）+ atlas.json（Codex/dsh-pet 规格 + tracks）
 * - momoyu 兼容的 72 张 480×640 PNG + mini.png + pet.json manifest
 */
export async function composeAtlasSkin(input: ComposeAtlasInput): Promise<ComposeAtlasResult> {
  const byAction = collectRows(input.rows);
  for (const action of ATLAS_GENERATED_ACTIONS) {
    await validateCells(action, byAction.get(action)!);
  }
  const rightRun = byAction.get('running-right')!;
  const runningLeft = await Promise.all(rightRun.map((frame) => mirrorAtlasCell(frame)));

  const cellsByKey = new Map<string, Buffer>();
  for (const action of PET_ATLAS_ACTIONS) {
    const frames = action.mirrorOf ? runningLeft : byAction.get(action.name)!;
    frames.forEach((frame, index) => cellsByKey.set(atlasFrameKey(action.name, index), frame));
  }

  const analyses = new Map<string, FrameAnalysis>();
  for (const [key, cell] of cellsByKey) analyses.set(key, await analyzeAlpha(cell));
  const orderedAnalyses = [...cellsByKey.keys()].map((key) => analyses.get(key)!);
  const skinLayout = computeSkinFrameLayout(orderedAnalyses, 0);

  const files = new Map<string, Buffer>();
  const frameKeys: string[] = [];
  for (const action of PET_ATLAS_ACTIONS) {
    for (let frame = 0; frame < 8; frame += 1) {
      const key = atlasFrameKey(action.name, frame);
      frameKeys.push(key);
      files.set(`${key}.png`, await renderSkinFrame(cellsByKey.get(key)!, skinLayout));
    }
  }
  const { headBox, mouthPoint, mini } = await buildMiniAndFace(files.get('idle_0.png')!);
  files.set('mini.png', mini);

  const cropRect = {
    left: skinLayout.crop.left,
    top: skinLayout.crop.top,
    width: skinLayout.cropW,
    height: skinLayout.cropH,
  };
  const atlasMaxW = PET_ATLAS_CELL_W - 8;
  const atlasMaxH = PET_ATLAS_CELL_H - 10;
  const atlasScale = Math.min(atlasMaxW / skinLayout.cropW, atlasMaxH / skinLayout.cropH);
  const atlasSize = {
    outW: Math.max(1, Math.round(skinLayout.cropW * atlasScale)),
    outH: Math.max(1, Math.round(skinLayout.cropH * atlasScale)),
    left: 0,
    top: 0,
  };
  atlasSize.left = Math.round((PET_ATLAS_CELL_W - atlasSize.outW) / 2);
  atlasSize.top = Math.round((PET_ATLAS_CELL_H - atlasSize.outH) / 2);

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
    motion: {
      ...buildMotion(),
      idle_step_ms: atlasAction('idle').stepMs,
      action_step_ms: 140,
    },
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3', '#FFD1DC', '#B9E6FF'] },
    frames: Object.fromEntries(frameKeys.map((key) => [key, `${key}.png`])),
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
  };
}
