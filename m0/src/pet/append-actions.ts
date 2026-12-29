import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import type { AppConfig } from '../config.ts';
import { analyzeAlpha, expandBox, type PetSkinCanvasSpec, unionBox } from './frame.ts';
import { isHiresCanvas, rowGenerationSpec } from './canvas.ts';
import { normalizeCellSize, renderSkinFrame, type StoredAtlasFrameLayout } from './frame-layout.ts';
import type { PetActionSkinManifest } from './manifest.ts';
import {
  ATLAS_APPEND_LABELS,
  atlasAction,
  atlasFrameKey,
  PET_ATLAS_CELL_H,
  PET_ATLAS_CELL_W,
  PET_ATLAS_FRAMES,
  PET_ATLAS_MAX_ROWS,
  PET_ATLAS_W,
  petAtlasTracks,
  type PetAtlasTrack,
} from './atlas/layout.ts';
import { computeAtlasCellGeometry, renderAtlasCell } from './atlas/compose.ts';
import type { AtlasCostTracker, PetAtlasExecutor, PetMatteFn } from './atlas/row-types.ts';
import { generateAtlasActionRow } from './atlas/rows.ts';
import type { PetAtlasManifest } from './atlas/types.ts';
import { expectedBundleFiles } from './bundle.ts';
import { accumulatePetSkinCost, completePetSkin, petSkinBasePath, petSkinDir, type PetSkinRecord } from './skins.ts';

/**
 * 给已生成的图集皮肤追加新动作行（dance/eat/sleep）：
 * 用成品目录保留的 base.png 生图 4×2 条带 → 按既有 frameLayout 渲染帧与图集格 →
 * 扩展 spritesheet.webp / atlas.json / pet.json 并重建 bundle.zip 与 skin.json。
 * 任何失败都只留在 runsDir，不动旧皮肤文件（completePetSkin 是唯一写成品目录的入口）。
 */

export interface AppendActionProgress {
  done: number;
  total: number;
  current?: string;
  message?: string;
}

export interface AppendActionsInput {
  petsDir: string;
  skinId: string;
  record: PetSkinRecord;
  actions: readonly string[];
  prompt?: string;
  config: AppConfig;
  /** 本次任务的运行目录（每行生图写在其下的 <action>/ 子目录）。 */
  runsDir: string;
  execute: PetAtlasExecutor;
  matte: PetMatteFn;
  costs: AtlasCostTracker;
  onProgress?: (progress: AppendActionProgress) => void;
}

export interface AppendActionsResult {
  bundleSha256: string;
  bundleBytes: number;
  record: PetSkinRecord;
}

function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** 从 pet.json 的 canvas 字段还原画布规格（老皮肤无 topPad：按 baseline_y/15 推算 40 或 80）。 */
export function canvasFromManifest(manifest: Pick<PetActionSkinManifest, 'canvas'>): PetSkinCanvasSpec {
  const baselineY = manifest.canvas.baseline_y;
  return {
    w: manifest.canvas.w,
    h: manifest.canvas.h,
    baselineY,
    topPad: Math.max(0, Math.round(baselineY / 15)),
  };
}

function existingAtlasActions(manifest: PetActionSkinManifest, atlasManifest: PetAtlasManifest): string[] {
  if (manifest.render?.kind === 'atlas' && manifest.render.actions.length > 0) return [...manifest.render.actions];
  return Object.entries(atlasManifest.tracks ?? {})
    .sort((a, b) => a[1].row - b[1].row)
    .map(([name]) => name);
}

function maxExistingRow(manifest: PetActionSkinManifest, atlasManifest: PetAtlasManifest): number {
  const tracks: Record<string, PetAtlasTrack> = atlasManifest.tracks ?? manifest.render?.tracks ?? {};
  return Object.values(tracks).reduce((max, track) => Math.max(max, track.row), -1);
}

/**
 * 旧版本生成的皮肤没有 frameLayout：用既有 idle_0 帧的可见高度定缩放、
 * 用新动作行的格子定裁剪框，让追加帧与旧帧的占比和脚底基线近似对齐。
 */
async function deriveLegacyLayout(input: {
  dir: string;
  manifest: PetActionSkinManifest;
  canvas: PetSkinCanvasSpec;
  firstCells: readonly Buffer[];
  cellW: number;
  cellH: number;
}): Promise<StoredAtlasFrameLayout> {
  const idleFile = input.manifest.frames['idle_0'];
  if (!idleFile) throw new Error('现有皮肤缺少 idle_0 帧，无法推导布局');
  const oldIdle = await analyzeAlpha(readFileSync(join(input.dir, idleFile)));
  const oldHeight = Math.max(1, oldIdle.bbox.bottom - oldIdle.bbox.top);
  const analyses = await Promise.all(input.firstCells.map((cell) => analyzeAlpha(cell)));
  const first = analyses[0]!;
  const firstHeight = Math.max(1, first.bbox.bottom - first.bbox.top);
  const content = unionBox(analyses.map((item) => item.bbox));
  const crop = expandBox(content, first.width, first.height);
  const cropW = crop.right - crop.left;
  const cropH = crop.bottom - crop.top;
  const above = Math.max(1, first.bbox.bottom - crop.top);
  const below = Math.max(0, crop.bottom - first.bbox.bottom);
  let scale = oldHeight / firstHeight;
  scale = Math.min(scale, input.canvas.w / cropW);
  if (below > 0) scale = Math.min(scale, (input.canvas.h - input.canvas.baselineY - 2) / below);
  const outW = Math.max(1, Math.round(cropW * scale));
  const outH = Math.max(1, Math.round(cropH * scale));
  return {
    crop,
    cropW,
    cropH,
    scale,
    outW,
    outH,
    left: Math.round((input.canvas.w - outW) / 2),
    top: Math.max(0, Math.round(input.canvas.baselineY - above * scale)),
    cellW: input.cellW,
    cellH: input.cellH,
    canvas: { ...input.canvas },
  };
}

/** 追加动作主流程：生图 → 渲染新帧与新图集格 → 重建清单/bundle/skin.json。 */
export async function appendActionsToAtlas(input: AppendActionsInput): Promise<AppendActionsResult> {
  const { petsDir, skinId, record } = input;
  const dir = petSkinDir(petsDir, skinId);
  const manifest = readJsonFile<PetActionSkinManifest>(join(dir, 'pet.json'));
  const atlasManifest = readJsonFile<PetAtlasManifest>(join(dir, 'atlas.json'));
  const basePath = petSkinBasePath(petsDir, skinId);
  if (!basePath) throw new Error('这个桌宠皮肤缺少标准底图 base.png，请重新生成皮肤后再追加动作');
  const baseBytes = readFileSync(basePath);
  const canvas = record.frameLayout?.canvas ?? canvasFromManifest(manifest);
  const spec = rowGenerationSpec(canvas);
  const hires = isHiresCanvas(canvas);
  const frameExt = hires ? 'webp' : 'png';
  const existingActions = existingAtlasActions(manifest, atlasManifest);
  const nextRow = maxExistingRow(manifest, atlasManifest) + 1;
  if (nextRow + input.actions.length > PET_ATLAS_MAX_ROWS) {
    throw new Error(`动作数量已达上限（图集最多 ${PET_ATLAS_MAX_ROWS} 行）`);
  }

  const cellsByAction = new Map<string, Buffer[]>();
  let done = 0;
  for (const name of input.actions) {
    const label = ATLAS_APPEND_LABELS[name] ?? name;
    input.onProgress?.({
      done,
      total: input.actions.length,
      current: name,
      message: `正在生成「${label}」（${done + 1}/${input.actions.length}）…`,
    });
    const row = await generateAtlasActionRow({
      action: name,
      base: { bytes: baseBytes, mime: 'image/png' },
      config: input.config,
      execute: input.execute,
      matte: input.matte,
      runDir: join(input.runsDir, name),
      costs: input.costs,
      canvas,
      ...(input.prompt ? { extraPrompt: input.prompt } : {}),
    });
    const cells: Buffer[] = [];
    for (const frame of row.frames) cells.push(await normalizeCellSize(frame, spec.cellW, spec.cellH));
    cellsByAction.set(name, cells);
    done += 1;
    input.onProgress?.({ done, total: input.actions.length, message: `已生成「${label}」` });
  }

  const firstCells = cellsByAction.get(input.actions[0]!)!;
  const layout: StoredAtlasFrameLayout =
    record.frameLayout ??
    (await deriveLegacyLayout({ dir, manifest, canvas, firstCells, cellW: spec.cellW, cellH: spec.cellH }));

  input.onProgress?.({ done, total: input.actions.length, message: '正在写入新动作帧与图集…' });
  const { crop, size } = computeAtlasCellGeometry(layout);
  const sheetName = atlasManifest.spritesheetPath || 'spritesheet.webp';
  const oldSheet = readFileSync(join(dir, sheetName));
  const oldSheetMeta = await sharp(oldSheet).metadata();
  if (!oldSheetMeta.width || !oldSheetMeta.height) throw new Error('现有图集图片无法读取');
  const sheetRows = Math.max(Math.ceil(oldSheetMeta.height / PET_ATLAS_CELL_H), nextRow + input.actions.length);

  const updates = new Map<string, Buffer>();
  const tracks: Record<string, PetAtlasTrack> = { ...(atlasManifest.tracks ?? petAtlasTracks()) };
  const actionsOut: Record<string, string[]> = { ...manifest.actions };
  const stepsOut: Record<string, number> = { ...manifest.action_steps_ms };
  const framesOut: Record<string, string> = { ...manifest.frames };
  const labelsOut: Record<string, string> = { ...(manifest.action_labels ?? {}) };
  const newAtlasCells: Array<{ input: Buffer; left: number; top: number }> = [];
  let rowIndex = nextRow;
  for (const name of input.actions) {
    const action = atlasAction(name);
    const cells = cellsByAction.get(name)!;
    const keys: string[] = [];
    for (let frame = 0; frame < PET_ATLAS_FRAMES; frame += 1) {
      const key = atlasFrameKey(name, frame);
      keys.push(key);
      const framePng = await renderSkinFrame(cells[frame]!, layout, canvas);
      updates.set(`${key}.${frameExt}`, hires ? await sharp(framePng).webp({ quality: 92 }).toBuffer() : framePng);
      framesOut[key] = `${key}.${frameExt}`;
      const atlasCell = await renderAtlasCell(cells[frame]!, crop, size);
      newAtlasCells.push({ input: atlasCell, left: frame * PET_ATLAS_CELL_W, top: rowIndex * PET_ATLAS_CELL_H });
    }
    actionsOut[action.momoyuName] = keys;
    stepsOut[action.momoyuName] = action.stepMs;
    labelsOut[action.momoyuName] = ATLAS_APPEND_LABELS[name] ?? name;
    tracks[name] = { row: rowIndex, frames: PET_ATLAS_FRAMES, stepMs: action.stepMs, loop: action.loop };
    rowIndex += 1;
  }

  const sheetPng = await sharp({
    create: {
      width: PET_ATLAS_W,
      height: sheetRows * PET_ATLAS_CELL_H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: oldSheet, left: 0, top: 0 }, ...newAtlasCells])
    .png()
    .toBuffer();
  updates.set(sheetName, await sharp(sheetPng).webp({ lossless: true }).toBuffer());
  const nextAtlasManifest: PetAtlasManifest = { ...atlasManifest, tracks };
  updates.set('atlas.json', Buffer.from(`${JSON.stringify(nextAtlasManifest, null, 2)}\n`, 'utf8'));

  const renderActions = existingActions.concat(input.actions);
  const nextManifest: PetActionSkinManifest = {
    ...manifest,
    frames: framesOut,
    actions: actionsOut,
    action_steps_ms: stepsOut,
    action_labels: labelsOut,
    render:
      manifest.render?.kind === 'atlas'
        ? { ...manifest.render, actions: renderActions, tracks }
        : {
            kind: 'atlas',
            version: 1,
            manifest: 'atlas.json',
            atlas: sheetName,
            files: ['atlas.json', sheetName],
            actions: renderActions,
            tracks,
          },
  };

  const files = new Map<string, Buffer>();
  for (const name of expectedBundleFiles(nextManifest)) {
    if (name === 'pet.json') continue;
    const updated = updates.get(name);
    files.set(name, updated ?? readFileSync(join(dir, name)));
  }
  accumulatePetSkinCost(petsDir, skinId, input.costs.total());
  const updatedRecord = completePetSkin(petsDir, skinId, {
    manifest: nextManifest,
    files,
    frameLayout: layout,
  });
  return {
    bundleSha256: updatedRecord.bundleSha256 ?? '',
    bundleBytes: updatedRecord.bundleBytes ?? 0,
    record: updatedRecord,
  };
}