import sharp, { type OutputInfo as SharpOutputInfo } from 'sharp';
import { describeError } from '../../http.ts';
import {
  analyzeAlpha,
  buildMotion,
  canvasBoxToWindow,
  expandBox,
  MIN_OPAQUE_RATIO,
  MIN_TRANSPARENT_RATIO,
  PET_SKIN_BASELINE_Y,
  PET_SKIN_CANVAS_H,
  PET_SKIN_CANVAS_W,
  PET_SKIN_TOP_PAD,
  PET_SKIN_WINDOW,
  unionBox,
} from '../frame.ts';
import type { PetActionSkinManifest } from '../manifest.ts';
import {
  ACTION_STEPS,
  PET_ACTION_CELL_PLAN,
  PET_ACTION_CELLS,
  PET_ACTION_CELL_H,
  PET_ACTION_CELL_W,
  PET_ACTION_COLS,
  PET_ACTION_ROWS,
  PET_ACTIONS,
  PET_ACTION_SHEET_H,
  PET_ACTION_SHEET_W,
} from './layout.ts';

export interface NormalizedPetActionSheet {
  png: Buffer;
  width: number;
  height: number;
}

/** 解码 → 要求 1:1 方图 → 统一为 2000×2000（8×5 格，每格 250×400）。 */
export async function normalizePetActionSheet(input: Buffer): Promise<NormalizedPetActionSheet> {
  let decoded: { data: Buffer; info: SharpOutputInfo };
  try {
    decoded = await sharp(input, { animated: false }).rotate().png().toBuffer({ resolveWithObject: true });
  } catch (error) {
    throw new Error(`动作表无法解码：${describeError(error)}`);
  }
  const { width, height } = decoded.info;
  if (Math.abs(width / height - PET_ACTION_SHEET_W / PET_ACTION_SHEET_H) > 0.015) {
    throw new Error(`动作表必须是 1:1 方图（实际 ${width}×${height}）`);
  }
  if (width < 1024 || height < 1024) {
    throw new Error(`动作表分辨率过低（${width}×${height}，至少需要约 1024×1024）`);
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

export interface PetActionSkinResult {
  manifest: PetActionSkinManifest;
  files: Map<string, Buffer>;
}

/**
 * 40 张已抠图的格子（行优先，按 PET_ACTION_CELL_PLAN 映射到动作/帧）→ 480×640 的 momoyu 皮肤帧。
 * 全表共用一套裁剪框/缩放；脚底基线以 idle 0 帧的下沿为准，保留跳跃时的相对位移。
 */
export async function composePetActionSkin(input: {
  cells: readonly Buffer[];
  slug: string;
  displayName: string;
}): Promise<PetActionSkinResult> {
  if (input.cells.length !== PET_ACTION_CELLS) {
    throw new Error(`动作表需要 ${PET_ACTION_CELLS} 格`);
  }
  const analyses = [];
  for (let index = 0; index < input.cells.length; index += 1) {
    const analysis = await analyzeAlpha(input.cells[index]!);
    if (analysis.opaqueRatio < MIN_OPAQUE_RATIO) throw new Error(`第 ${index + 1} 格几乎全是透明像素，抠图可能失败`);
    if (analysis.transparentRatio < MIN_TRANSPARENT_RATIO) throw new Error(`第 ${index + 1} 格没有透明背景，请先完成抠图`);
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
  for (const item of PET_ACTION_CELL_PLAN) {
    const extracted = await sharp(input.cells[item.index]!)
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
    files.set(`${item.key}.png`, frame);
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

  const frameKeys = PET_ACTION_CELL_PLAN.map((item) => item.key);
  const idleCycle = frameKeys.filter((key) => key.startsWith('idle_'));
  const actions: Record<string, string[]> = {};
  const actionSteps: Record<string, number> = {};
  for (const def of PET_ACTIONS) {
    if (def.name === 'idle') continue;
    actions[def.name] = frameKeys.filter((key) => key.startsWith(`${def.name}_`));
    actionSteps[def.name] = ACTION_STEPS[def.name] ?? 140;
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