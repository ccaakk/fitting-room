import { createHash } from 'node:crypto';
import sharp, { type OverlayOptions } from 'sharp';
import type { GarmentAttributes } from './garment-attributes.ts';
import type { Category } from './types.ts';

/**
 * 版型蓝图：把 GarmentAttributes 画成一张确定性的示意图（人体地标 + 目标衣服轮廓）。
 * 图像模型照参考图像素走，文字"覆盖参考图"几乎无效；蓝图给模型一个能直接看到的形状目标。
 * 纯本地计算，不调用模型；同一组属性签名相同，可缓存复用。
 */

export type ShapeFamily = 'tops' | 'bottoms' | 'dresses';

export const BLUEPRINT_WIDTH = 720;
export const BLUEPRINT_HEIGHT = 960;

const CX = BLUEPRINT_WIDTH / 2;
const BODY = {
  shoulderY: 140,
  bustY: 235,
  waistY: 320,
  hipY: 415,
  kneeY: 660,
  ankleY: 860,
  floorY: 900,
  shoulderHalf: 92,
  bustHalf: 82,
  waistHalf: 66,
  hipHalf: 94,
  neckHalf: 30,
  armSlope: 0.2,
  wristY: 600,
  crotchY: 470,
} as const;

const HEM_Y: Record<string, number> = {
  waist: BODY.waistY + 12,
  'high-hip': BODY.hipY - 42,
  hip: BODY.hipY + 8,
  'upper-thigh': 510,
  knee: BODY.kneeY,
  'mid-calf': 760,
  ankle: BODY.ankleY,
  floor: BODY.floorY,
};

const SLEEVE_FRACTION: Record<string, number> = {
  sleeveless: 0,
  cap: 0.12,
  short: 0.34,
  elbow: 0.55,
  'three-quarter': 0.75,
  long: 0.95,
};

const CUFF_FRACTION: Record<string, number> = {
  'upper-arm': 0.3,
  elbow: 0.55,
  forearm: 0.78,
  wrist: 0.95,
  hand: 1.06,
};

const FIT_SCALE: Record<string, number> = { slim: 0.9, regular: 1.02, loose: 1.2, oversized: 1.42 };
const FIT_SHOULDER_EXTRA: Record<string, number> = { slim: -4, regular: 4, loose: 16, oversized: 34 };
const FIT_ORDER = ['slim', 'regular', 'loose', 'oversized'] as const;

export interface ShapeGeometry {
  family: ShapeFamily;
  /** 上装/连衣裙用：肩、胸、腰、下摆半宽和落点。 */
  shoulderHalf: number;
  bustHalf: number;
  waistHalf: number;
  hipHalf: number;
  hemHalf: number;
  hemY: number;
  /** 袖子终点；没有袖长/袖口属性时为 undefined（蓝图不替用户决定袖子）。 */
  sleeveEndY?: number;
  silhouette?: string;
  drape?: string;
  wrap: boolean;
  /** 原始适用字段，供签名和调试。 */
  fields: Partial<GarmentAttributes>;
}

export function shapeFamilyOf(categories: Category[]): ShapeFamily | undefined {
  if (categories.includes('dresses')) return 'dresses';
  if (categories.includes('tops') || categories.includes('outwear')) return 'tops';
  if (categories.includes('bottoms')) return 'bottoms';
  return undefined;
}

function applicableFields(family: ShapeFamily, attributes?: GarmentAttributes): Partial<GarmentAttributes> | undefined {
  if (!attributes) return undefined;
  const fields: Partial<GarmentAttributes> = {};
  if (attributes.fit) fields.fit = attributes.fit;
  if (attributes.silhouette) fields.silhouette = attributes.silhouette;
  if (attributes.hemLandmark) fields.hemLandmark = attributes.hemLandmark;
  if (family !== 'bottoms') {
    if (attributes.sleeveLength) fields.sleeveLength = attributes.sleeveLength;
    if (attributes.cuffLandmark) fields.cuffLandmark = attributes.cuffLandmark;
  }
  if (attributes.drape) fields.drape = attributes.drape;
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** 签名只取该品类适用字段，按固定顺序求哈希，不受对象键顺序影响。 */
export function shapeSignature(categories: Category[], attributes?: GarmentAttributes): string | undefined {
  const family = shapeFamilyOf(categories);
  if (!family) return undefined;
  const fields = applicableFields(family, attributes);
  if (!fields) return undefined;
  const tuple = [
    family,
    fields.fit ?? '',
    fields.silhouette ?? '',
    fields.hemLandmark ?? '',
    fields.sleeveLength ?? '',
    fields.cuffLandmark ?? '',
    fields.drape ?? '',
  ];
  return createHash('sha256').update(tuple.join('|')).digest('hex').slice(0, 16);
}

function defaultHemY(family: ShapeFamily): number {
  if (family === 'bottoms') return BODY.ankleY;
  if (family === 'dresses') return BODY.kneeY;
  return BODY.hipY + 8;
}

export function shapeGeometryFor(
  categories: Category[],
  attributes?: GarmentAttributes,
): ShapeGeometry | undefined {
  const family = shapeFamilyOf(categories);
  if (!family) return undefined;
  const fields = applicableFields(family, attributes);
  if (!fields) return undefined;

  const fit = fields.fit;
  const scale = fit ? FIT_SCALE[fit]! : 1.02;
  const silhouette = fields.silhouette;

  let bustHalf: number;
  let waistHalf: number;
  let hemHalf: number;
  const shoulderHalf = Math.max(
    40,
    BODY.shoulderHalf + (fit ? FIT_SHOULDER_EXTRA[fit]! : 4),
  );

  if (family === 'bottoms') {
    waistHalf = Math.max(44, BODY.waistHalf * scale);
    bustHalf = BODY.hipHalf * scale;
    const legFactor =
      silhouette === 'tapered' ? 0.42
        : silhouette === 'flared' || silhouette === 'a-line' ? 0.68
          : silhouette === 'relaxed' || silhouette === 'boxy' ? 0.58
            : 0.55;
    hemHalf = Math.max(22, bustHalf * legFactor);
  } else {
    bustHalf = Math.max(44, BODY.bustHalf * scale);
    const waistFollow = Math.max(44, BODY.waistHalf * scale);
    switch (silhouette) {
      case 'fitted':
        waistHalf = waistFollow;
        hemHalf = Math.max(44, bustHalf * 0.92);
        break;
      case 'straight':
        waistHalf = bustHalf * 0.92;
        hemHalf = bustHalf * 0.92;
        break;
      case 'boxy':
        waistHalf = bustHalf;
        hemHalf = bustHalf;
        break;
      case 'relaxed':
        waistHalf = bustHalf * 0.9;
        hemHalf = bustHalf * 0.95;
        break;
      case 'a-line':
        waistHalf = Math.max(44, bustHalf * 0.8);
        hemHalf = bustHalf * 1.28;
        break;
      case 'flared':
        waistHalf = waistFollow;
        hemHalf = bustHalf * 1.36;
        break;
      case 'wrap':
        waistHalf = bustHalf * 0.86;
        hemHalf = bustHalf * 0.92;
        break;
      case 'tapered':
        waistHalf = bustHalf * 0.9;
        hemHalf = Math.max(30, bustHalf * 0.68);
        break;
      default:
        waistHalf = bustHalf * 0.9;
        hemHalf = bustHalf * 0.95;
    }
  }

  const hemY = fields.hemLandmark ? (HEM_Y[fields.hemLandmark] ?? defaultHemY(family)) : defaultHemY(family);

  let sleeveEndY: number | undefined;
  if (family !== 'bottoms') {
    const fraction = fields.cuffLandmark
      ? CUFF_FRACTION[fields.cuffLandmark]
      : fields.sleeveLength
        ? SLEEVE_FRACTION[fields.sleeveLength]
        : undefined;
    if (fraction !== undefined && fraction > 0) {
      sleeveEndY = BODY.shoulderY + fraction * (BODY.wristY - BODY.shoulderY);
    }
  }

  return {
    family,
    shoulderHalf,
    bustHalf,
    waistHalf,
    hipHalf: BODY.hipHalf * scale,
    hemHalf,
    hemY,
    ...(sleeveEndY !== undefined ? { sleeveEndY } : {}),
    ...(silhouette ? { silhouette } : {}),
    ...(fields.drape ? { drape: fields.drape } : {}),
    wrap: silhouette === 'wrap',
    fields,
  };
}

function n(value: number): string {
  return String(Math.round(value * 10) / 10);
}

function armCenterX(side: -1 | 1, y: number, shoulderHalf: number): number {
  return CX + side * (shoulderHalf - 4 + (y - BODY.shoulderY) * BODY.armSlope);
}

function sleevePath(side: -1 | 1, geometry: ShapeGeometry): string {
  if (geometry.sleeveEndY === undefined) return '';
  const startY = BODY.shoulderY + 8;
  const endY = geometry.sleeveEndY;
  const startX = armCenterX(side, startY, geometry.shoulderHalf);
  const endX = armCenterX(side, endY, geometry.shoulderHalf);
  return (
    `M ${n(startX - 25)} ${n(startY)} L ${n(startX + 25)} ${n(startY)} ` +
    `L ${n(endX + 20)} ${n(endY)} L ${n(endX - 20)} ${n(endY)} Z`
  );
}

function folds(geometry: ShapeGeometry): string {
  const lines: string[] = [];
  const count = geometry.drape === 'structured' ? 1 : geometry.drape === 'fluid' ? 4 : 2;
  const top = BODY.bustY + 30;
  const bottom = Math.min(geometry.hemY - 20, top + 260);
  if (bottom <= top + 20) return '';
  for (let i = 0; i < count; i += 1) {
    const x = CX - geometry.bustHalf * 0.55 + (i + 0.5) * ((geometry.bustHalf * 1.1) / count);
    const sway = geometry.drape === 'fluid' ? 14 : geometry.drape === 'structured' ? 2 : 7;
    lines.push(
      `<path d="M ${n(x)} ${n(top)} Q ${n(x + sway)} ${n((top + bottom) / 2)} ${n(x - sway / 2)} ${n(bottom)}" ` +
        `fill="none" stroke="#4b5563" stroke-width="3" stroke-linecap="round" opacity="0.55"/>`,
    );
  }
  return lines.join('\n');
}

function bodySvg(): string {
  const legs = [-1, 1]
    .map(
      (side) =>
        `<path d="M ${n(CX + side * 42)} ${n(BODY.hipY)} L ${n(CX + side * 34)} ${n(BODY.kneeY)} L ${n(CX + side * 30)} ${n(BODY.ankleY)}" ` +
        `fill="none" stroke="#c7ccd4" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>`,
    )
    .join('\n');
  const arms = ([-1, 1] as const)
    .map((side) => {
      const sx = armCenterX(side, BODY.shoulderY + 10, BODY.shoulderHalf);
      const ex = armCenterX(side, BODY.wristY, BODY.shoulderHalf);
      return `<path d="M ${n(sx)} ${n(BODY.shoulderY + 10)} L ${n(ex)} ${n(BODY.wristY)}" fill="none" stroke="#c7ccd4" stroke-width="22" stroke-linecap="round"/>`;
    })
    .join('\n');
  const guides = [BODY.shoulderY, BODY.bustY, BODY.waistY, BODY.hipY, BODY.kneeY, BODY.ankleY]
    .map(
      (y) =>
        `<line x1="24" y1="${y}" x2="${BLUEPRINT_WIDTH - 24}" y2="${y}" stroke="#dbe3ee" stroke-width="2" stroke-dasharray="10 8"/>`,
    )
    .join('\n');
  return [
    guides,
    `<circle cx="${CX}" cy="66" r="30" fill="#eef1f5" stroke="#c7ccd4" stroke-width="5"/>`,
    `<path d="M ${CX - BODY.neckHalf} 100 L ${CX - BODY.shoulderHalf} ${BODY.shoulderY + 8} L ${CX - 58} ${BODY.bustY} L ${CX - 48} ${BODY.waistY} L ${CX - 66} ${BODY.hipY} Z" fill="#f3f5f8" stroke="#c7ccd4" stroke-width="5" stroke-linejoin="round"/>`,
    `<path d="M ${CX + BODY.neckHalf} 100 L ${CX + BODY.shoulderHalf} ${BODY.shoulderY + 8} L ${CX + 58} ${BODY.bustY} L ${CX + 48} ${BODY.waistY} L ${CX + 66} ${BODY.hipY} Z" fill="#f3f5f8" stroke="#c7ccd4" stroke-width="5" stroke-linejoin="round"/>`,
    legs,
    arms,
    `<path d="M ${CX - 66} ${BODY.hipY} L ${CX - 4} ${BODY.hipY + 58} L ${CX + 4} ${BODY.hipY + 58} L ${CX + 66} ${BODY.hipY} Z" fill="#f3f5f8" stroke="#c7ccd4" stroke-width="5" stroke-linejoin="round"/>`,
  ].join('\n');
}

function topPath(geometry: ShapeGeometry): string {
  const y = BODY.shoulderY;
  const hemY = geometry.hemY;
  const waistY = hemY < BODY.waistY ? hemY : BODY.waistY;
  const hipOrHemY = hemY;
  const shoulder = { x: geometry.shoulderHalf, y: y + 6 };
  return [
    `M ${n(CX - BODY.neckHalf)} ${y}`,
    `Q ${CX} ${y + 22} ${n(CX + BODY.neckHalf)} ${y}`,
    `L ${n(CX + shoulder.x)} ${n(shoulder.y)}`,
    `L ${n(CX + geometry.bustHalf)} ${BODY.bustY}`,
    waistY > BODY.waistY + 4 ? `L ${n(CX + geometry.waistHalf)} ${BODY.waistY}` : `L ${n(CX + geometry.waistHalf)} ${n(waistY)}`,
    `L ${n(CX + geometry.hemHalf)} ${n(hipOrHemY)}`,
    `L ${n(CX - geometry.hemHalf)} ${n(hipOrHemY)}`,
    waistY > BODY.waistY + 4 ? `L ${n(CX - geometry.waistHalf)} ${BODY.waistY}` : `L ${n(CX - geometry.waistHalf)} ${n(waistY)}`,
    `L ${n(CX - geometry.bustHalf)} ${BODY.bustY}`,
    `L ${n(CX - shoulder.x)} ${n(shoulder.y)}`,
    'Z',
  ].join(' ');
}

function bottomsPath(geometry: ShapeGeometry): string {
  const topY = BODY.waistY - 4;
  const crotchY = Math.min(BODY.crotchY, geometry.hemY - 14);
  const waist = geometry.waistHalf;
  const hip = geometry.bustHalf;
  const leg = geometry.hemHalf;
  return [
    `M ${n(CX - waist)} ${topY}`,
    `L ${n(CX + waist)} ${topY}`,
    `L ${n(CX + hip)} ${BODY.hipY}`,
    `L ${n(CX + leg + 8)} ${n(geometry.hemY)}`,
    `L ${n(CX + 6)} ${n(geometry.hemY)}`,
    `L ${CX} ${n(crotchY)}`,
    `L ${n(CX - 6)} ${n(geometry.hemY)}`,
    `L ${n(CX - leg - 8)} ${n(geometry.hemY)}`,
    `L ${n(CX - hip)} ${BODY.hipY}`,
    'Z',
  ].join(' ');
}

function wrapLines(geometry: ShapeGeometry): string {
  if (!geometry.wrap) return '';
  return [
    `<path d="M ${n(CX - BODY.neckHalf)} ${BODY.shoulderY} L ${n(CX + geometry.waistHalf * 0.7)} ${BODY.waistY}" fill="none" stroke="#111827" stroke-width="4"/>`,
    `<path d="M ${n(CX + BODY.neckHalf)} ${BODY.shoulderY} L ${n(CX - geometry.waistHalf * 0.7)} ${BODY.waistY}" fill="none" stroke="#111827" stroke-width="4"/>`,
  ].join('\n');
}

function garmentSvg(geometry: ShapeGeometry): string {
  const outline = geometry.family === 'bottoms' ? bottomsPath(geometry) : topPath(geometry);
  const sleeves =
    geometry.family === 'bottoms'
      ? ''
      : `<path d="${sleevePath(-1, geometry)}" fill="#d9dde4" fill-opacity="0.72" stroke="#111827" stroke-width="6" stroke-linejoin="round"/>` +
        `<path d="${sleevePath(1, geometry)}" fill="#d9dde4" fill-opacity="0.72" stroke="#111827" stroke-width="6" stroke-linejoin="round"/>`;
  return [
    sleeves,
    `<path d="${outline}" fill="#dfe3ea" fill-opacity="0.78" stroke="#111827" stroke-width="7" stroke-linejoin="round"/>`,
    wrapLines(geometry),
    folds(geometry),
  ].join('\n');
}

export interface ShapeBlueprintSvg {
  signature: string;
  geometry: ShapeGeometry;
  svg: string;
}

export function buildShapeBlueprintSvg(input: {
  categories: Category[];
  attributes?: GarmentAttributes;
}): ShapeBlueprintSvg | undefined {
  const geometry = shapeGeometryFor(input.categories, input.attributes);
  const signature = shapeSignature(input.categories, input.attributes);
  if (!geometry || !signature) return undefined;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BLUEPRINT_WIDTH}" height="${BLUEPRINT_HEIGHT}" viewBox="0 0 ${BLUEPRINT_WIDTH} ${BLUEPRINT_HEIGHT}">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    bodySvg(),
    garmentSvg(geometry),
    '</svg>',
  ].join('\n');
  return { signature, geometry, svg };
}

const pngCache = new Map<string, Promise<Buffer>>();

export interface ShapeBlueprint {
  signature: string;
  svg: string;
  png: Buffer;
  geometry: ShapeGeometry;
}

export async function buildShapeBlueprint(input: {
  categories: Category[];
  attributes?: GarmentAttributes;
}): Promise<ShapeBlueprint | undefined> {
  const built = buildShapeBlueprintSvg(input);
  if (!built) return undefined;
  let cached = pngCache.get(built.signature);
  if (!cached) {
    cached = sharp(Buffer.from(built.svg)).png().toBuffer();
    pngCache.set(built.signature, cached);
  }
  const png = await cached;
  return { signature: built.signature, svg: built.svg, png, geometry: built.geometry };
}

export interface ShapeBlueprintPanel {
  key: string;
  png: Buffer;
}

const SHEET_CELL_WIDTH = 420;
const SHEET_CELL_HEIGHT = 620;
const SHEET_PANEL_HEIGHT = 560;
const SHEET_COLUMNS = 4;

/** 试衣一单多件时合成一张蓝图：每个面板左上角标 A/B/C…，按行排列。 */
export async function buildShapeBlueprintSheet(panels: ShapeBlueprintPanel[]): Promise<Buffer> {
  if (panels.length === 0) throw new Error('[shape] 至少需要 1 个蓝图面板');
  const columns = Math.min(panels.length, SHEET_COLUMNS);
  const rows = Math.ceil(panels.length / columns);
  const width = columns * SHEET_CELL_WIDTH;
  const height = rows * SHEET_CELL_HEIGHT;
  const composites: OverlayOptions[] = [];
  const labels: string[] = [];
  for (const [index, panel] of panels.entries()) {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const resized = await sharp(panel.png)
      .resize(SHEET_CELL_WIDTH, SHEET_PANEL_HEIGHT, { fit: 'contain', background: '#ffffff' })
      .png()
      .toBuffer();
    composites.push({
      input: resized,
      left: column * SHEET_CELL_WIDTH,
      top: row * SHEET_CELL_HEIGHT + 40,
    });
    labels.push(
      `<text x="${column * SHEET_CELL_WIDTH + 24}" y="${row * SHEET_CELL_HEIGHT + 38}" ` +
        `font-family="Arial, Helvetica, sans-serif" font-size="40" font-weight="700" fill="#b91c1c">${panel.key}</text>`,
    );
  }
  const guides = Array.from({ length: rows }, (_, row) =>
    Array.from({ length: columns - 1 }, (__, column) => {
      const x = (column + 1) * SHEET_CELL_WIDTH;
      return `<line x1="${x}" y1="${row * SHEET_CELL_HEIGHT}" x2="${x}" y2="${(row + 1) * SHEET_CELL_HEIGHT}" stroke="#d1d5db" stroke-width="2"/>`;
    }).join(''),
  ).join('');
  const overlay = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${guides}${labels.join('')}</svg>`,
  );
  composites.push({ input: overlay, left: 0, top: 0 });
  return sharp({
    create: { width, height, channels: 4, background: '#ffffff' },
  })
    .composite(composites)
    .png()
    .toBuffer();
}
