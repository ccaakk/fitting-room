import sharp from 'sharp';

/**
 * 把试衣间的 3×2 OOTD 精灵图转成 momoyu 可加载的皮肤素材。
 * 这里只做本地像素处理：不读服务配置、不调用中转、不写账本或 run 记录。
 */
export const PET_SKIN_SPRITE_COLS = 3;
export const PET_SKIN_SPRITE_ROWS = 2;
export const PET_SKIN_CANVAS_W = 480;
export const PET_SKIN_CANVAS_H = 640;
export const PET_SKIN_BASELINE_Y = 600;
export const PET_SKIN_TOP_PAD = 40;
export const PET_SKIN_WINDOW = { w: 240, h: 320 };
export const PET_SKIN_IDLE_STEP_MS = 420;

/** 六格里选三格做自然待机：基础站姿、重心变化、手放下回到站姿。 */
export const PET_SKIN_FRAME_SOURCES = [
  { key: 'idle_0', cell: 0 },
  { key: 'idle_sway_l', cell: 1 },
  { key: 'idle_sway_r', cell: 5 },
] as const;

export type PetSkinFrameKey = (typeof PET_SKIN_FRAME_SOURCES)[number]['key'];

export interface MattedPetFrame {
  key: PetSkinFrameKey;
  png: Buffer;
}

export interface PetSkinManifest {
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
  mini: string;
  source: { provider: string; slug: string; kind: string };
}

export interface PetSkinResult {
  manifest: PetSkinManifest;
  files: Map<string, Buffer>;
}

export interface AlphaBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const ALPHA_VISIBLE = 24;
const ALPHA_TRANSPARENT = 16;
const MIN_OPAQUE_RATIO = 0.01;
const MIN_TRANSPARENT_RATIO = 0.05;

/** 与 ootd-sprite 的 GIF 切格同口径：固定格宽高，忽略右侧/底部不足一格的零头。 */
export async function slicePetSkinSheet(png: Buffer): Promise<Buffer[]> {
  const meta = await sharp(png).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < PET_SKIN_SPRITE_COLS || height < PET_SKIN_SPRITE_ROWS) {
    throw new Error(`精灵图尺寸过小（${width}×${height}），无法切成 3×2 六格`);
  }
  const cellW = Math.floor(width / PET_SKIN_SPRITE_COLS);
  const cellH = Math.floor(height / PET_SKIN_SPRITE_ROWS);
  const cells: Buffer[] = [];
  for (let row = 0; row < PET_SKIN_SPRITE_ROWS; row += 1) {
    for (let col = 0; col < PET_SKIN_SPRITE_COLS; col += 1) {
      cells.push(
        await sharp(png)
          .extract({ left: col * cellW, top: row * cellH, width: cellW, height: cellH })
          .png()
          .toBuffer(),
      );
    }
  }
  return cells;
}

export function pickPetSkinCells(cells: readonly Buffer[]): Array<{ key: PetSkinFrameKey; png: Buffer }> {
  return PET_SKIN_FRAME_SOURCES.map(({ key, cell }) => {
    const png = cells[cell];
    if (!png) throw new Error(`精灵图缺少第 ${cell + 1} 格`);
    return { key, png };
  });
}

export interface FrameAnalysis {
  width: number;
  height: number;
  bbox: AlphaBox;
  opaqueRatio: number;
  transparentRatio: number;
}

export async function analyzeAlpha(png: Buffer): Promise<FrameAnalysis> {
  const { data, info } = await sharp(png)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error('抠图结果不是 RGBA 图片');
  let left = info.width;
  let top = info.height;
  let right = 0;
  let bottom = 0;
  let opaque = 0;
  let transparent = 0;
  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const alpha = data[(y * info.width + x) * 4 + 3] ?? 255;
      if (alpha >= ALPHA_VISIBLE) {
        if (x < left) left = x;
        if (y < top) top = y;
        if (x + 1 > right) right = x + 1;
        if (y + 1 > bottom) bottom = y + 1;
      }
      if (alpha >= 250) opaque += 1;
      if (alpha < ALPHA_TRANSPARENT) transparent += 1;
    }
  }
  if (right <= left || bottom <= top) throw new Error('抠图后没有可见人物');
  const total = info.width * info.height;
  return {
    width: info.width,
    height: info.height,
    bbox: { left, top, right, bottom },
    opaqueRatio: opaque / total,
    transparentRatio: transparent / total,
  };
}

export function unionBox(boxes: readonly AlphaBox[]): AlphaBox {
  return boxes.reduce((acc, box) => ({
    left: Math.min(acc.left, box.left),
    top: Math.min(acc.top, box.top),
    right: Math.max(acc.right, box.right),
    bottom: Math.max(acc.bottom, box.bottom),
  }));
}

export function expandBox(box: AlphaBox, width: number, height: number): AlphaBox {
  const padX = Math.max(12, Math.round((box.right - box.left) * 0.06));
  const padY = Math.max(12, Math.round((box.bottom - box.top) * 0.04));
  return {
    left: Math.max(0, box.left - padX),
    top: Math.max(0, box.top - padY),
    right: Math.min(width, box.right + padX),
    bottom: Math.min(height, box.bottom + padY),
  };
}

export function canvasBoxToWindow(box: AlphaBox): [number, number, number, number] {
  const w = (box.right - box.left) / 2;
  const h = (box.bottom - box.top) / 2;
  const x0 = box.left / 2;
  const y0 = box.top / 2;
  const head: [number, number, number, number] = [
    Math.max(2, Math.round(x0 + 0.06 * w)),
    Math.max(2, Math.round(y0 + 0.02 * h)),
    Math.min(PET_SKIN_WINDOW.w - 2, Math.round(x0 + 0.94 * w)),
    Math.min(PET_SKIN_WINDOW.h - 2, Math.round(y0 + 0.50 * h)),
  ];
  if (head[2] - head[0] < 24) {
    const mid = Math.round((head[0] + head[2]) / 2);
    head[0] = Math.max(2, mid - 12);
    head[2] = Math.min(PET_SKIN_WINDOW.w - 2, mid + 12);
  }
  if (head[3] - head[1] < 24) {
    head[3] = Math.min(PET_SKIN_WINDOW.h - 2, head[1] + 24);
  }
  return head;
}

export function buildMotion(): Record<string, unknown> {
  return {
    idle_step_ms: PET_SKIN_IDLE_STEP_MS,
    action_step_ms: 140,
    breath_sy: 1.012,
    bob_px: 0,
    press: {
      squash1: [1.02, 0.97],
      squash2: [1.03, 0.94],
      rebound: [0.99, 1.02],
    },
    jump: {
      stretch: [0.99, 1.03],
      lift_px: 16,
      land: [1.015, 0.975],
    },
  };
}

/**
 * 三帧必须由同一张精灵图抠出，共用同一个裁剪框、缩放和脚底基线；
 * 不按每帧自己的 alpha 外接框重新居中，避免播放时人物左右漂移。
 */
export async function composePetSkin(input: {
  frames: readonly MattedPetFrame[];
  slug: string;
  displayName: string;
  sourceSlug?: string;
}): Promise<PetSkinResult> {
  const expected = PET_SKIN_FRAME_SOURCES.map((frame) => frame.key);
  const byKey = new Map(input.frames.map((frame) => [frame.key, frame.png]));
  for (const key of expected) {
    if (!byKey.has(key)) throw new Error(`缺少待机帧 ${key}`);
  }

  const analyses = new Map<PetSkinFrameKey, FrameAnalysis>();
  for (const key of expected) {
    const png = byKey.get(key)!;
    const analysis = await analyzeAlpha(png);
    if (analysis.opaqueRatio < MIN_OPAQUE_RATIO) {
      throw new Error(`${key} 几乎全是透明像素，抠图可能失败`);
    }
    if (analysis.transparentRatio < MIN_TRANSPARENT_RATIO) {
      throw new Error(`${key} 没有透明背景，请先完成抠图`);
    }
    analyses.set(key, analysis);
  }

  const first = analyses.get('idle_0')!;
  const all = expected.map((key) => analyses.get(key)!);
  if (all.some((item) => item.width !== first.width || item.height !== first.height)) {
    throw new Error('三帧尺寸不一致，无法共用裁剪框');
  }

  const content = unionBox(all.map((item) => item.bbox));
  const crop = expandBox(content, first.width, first.height);
  const cropW = crop.right - crop.left;
  const cropH = crop.bottom - crop.top;
  const scale = Math.min(
    PET_SKIN_CANVAS_W / cropW,
    (PET_SKIN_BASELINE_Y - PET_SKIN_TOP_PAD) / cropH,
  );
  const outW = Math.max(1, Math.round(cropW * scale));
  const outH = Math.max(1, Math.round(cropH * scale));
  const left = Math.round((PET_SKIN_CANVAS_W - outW) / 2);
  // 裁剪框四周留了透明边，脚底基线要按人物内容的下沿而不是裁剪框下沿对齐。
  const top = Math.round(PET_SKIN_BASELINE_Y - (content.bottom - crop.top) * scale);

  const files = new Map<string, Buffer>();
  for (const key of expected) {
    const extracted = await sharp(byKey.get(key)!)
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

  const baseFinal = await analyzeAlpha(files.get('idle_0.png')!);
  const headBox = canvasBoxToWindow(baseFinal.bbox);
  const mouthPoint: [number, number] = [
    Math.round((headBox[0] + headBox[2]) / 2),
    Math.max(8, Math.min(PET_SKIN_WINDOW.h - 8, Math.round(headBox[3] - 0.12 * (headBox[3] - headBox[1])))),
  ];

  const mini = await sharp(files.get('idle_0.png')!)
    .extract({
      left: Math.max(0, headBox[0] * 2),
      top: Math.max(0, headBox[1] * 2),
      width: Math.min(PET_SKIN_CANVAS_W - Math.max(0, headBox[0] * 2), (headBox[2] - headBox[0]) * 2),
      height: Math.min(PET_SKIN_CANVAS_H - Math.max(0, headBox[1] * 2), (headBox[3] - headBox[1]) * 2),
    })
    .png()
    .toBuffer();
  files.set('mini.png', mini);

  const manifest: PetSkinManifest = {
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
    motion: buildMotion(),
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3', '#FFD1DC', '#B9E6FF'] },
    frames: Object.fromEntries(expected.map((key) => [key, `${key}.png`])),
    idle_cycle: [...expected],
    mini: 'mini.png',
    source: {
      provider: 'fitting-room',
      slug: input.sourceSlug ?? input.slug,
      kind: 'ootd-sprite',
    },
  };

  return { manifest, files };
}

/** momoyu 皮肤目录名只接受 ASCII，且不允许 Windows 保留名。 */
export function validatePetSkinSlug(raw: string): string | null {
  const slug = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(slug)) return null;
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  if (reserved.test(slug.split('.')[0] ?? '')) return null;
  return slug;
}
