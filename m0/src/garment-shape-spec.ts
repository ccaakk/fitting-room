import { createHash } from 'node:crypto';
import sharp, { type OverlayOptions } from 'sharp';
import type { GarmentAttributes, GarmentBootShaft, GarmentHeelHeight } from './garment-attributes.ts';
import type { Category } from './types.ts';

/**
 * 版型蓝图：把 GarmentAttributes 画成一张确定性的示意图（人体地标 + 目标衣服轮廓）。
 * 图像模型照参考图像素走，文字"覆盖参考图"几乎无效；蓝图给模型一个能直接看到的形状目标。
 * 只画红色虚线轮廓，不填色、不画褶皱线：蓝图是几何标注，不是衣服长什么样，避免被照抄成平面布料。
 * 纯本地计算，不调用模型；同一组属性签名相同，可缓存复用。
 */

export type ShapeFamily = 'tops' | 'bottoms' | 'dresses' | 'shoes';

export const BLUEPRINT_WIDTH = 720;
export const BLUEPRINT_HEIGHT = 960;

const CX = BLUEPRINT_WIDTH / 2;
/** 目标轮廓用红色虚线：明确是标注，不能被当成布面或缝线。 */
const OUTLINE_COLOR = '#b91c1c';
const OUTLINE_DASH = '16 10';
const BODY = {
  shoulderY: 140,
  bustY: 235,
  waistY: 320,
  hipY: 415,
  kneeY: 660,
  midCalfY: 760,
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
  'mid-calf': BODY.midCalfY,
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

/**
 * 鞋类侧视蓝图的固定画布坐标（720×960）：地面线、鞋头/鞋跟 X、鞋底厚度和腿部参考线。
 * 鞋跟抬升与靴筒上沿由 heelHeight / bootShaftHeight 映射到像素（见下方两张表）。
 */
const SHOE = {
  groundY: 700,
  heelX: 190,
  toeX: 600,
  soleThickness: 24,
  heelWidth: 52,
  legX: 258,
  ankleGuideY: 600,
  midCalfGuideY: 460,
  kneeGuideY: 320,
  overKneeGuideY: 200,
} as const;

const SHOE_HEEL_LIFT: Record<GarmentHeelHeight, number> = { flat: 0, low: 18, mid: 46, high: 82 };

const SHOE_SHAFT_TOP_Y: Record<GarmentBootShaft, number> = {
  ankle: 540,
  'mid-calf': 460,
  knee: 320,
  'over-knee': 200,
};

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
  /** 前短后长时后摆落点；没有 high-low 时为 undefined。 */
  backHemY?: number;
  /** 开衩上端 Y；没有开衩时为 undefined。 */
  slitTopY?: number;
  /** 开衩位置；与 attributes.slit 一致。 */
  slit?: string;
  /** 鞋类用：鞋跟抬升像素（后跟座离地高度）；没有 heelHeight 时为 undefined。 */
  heelLift?: number;
  /** 鞋类用：靴筒上沿 Y；没有 bootShaftHeight（或不是靴子）时为 undefined。 */
  shaftTopY?: number;
  /** 鞋类用：决定鞋面轮廓的鞋型细分。 */
  shoeStyle?: string;
  wrap: boolean;
  /** 原始适用字段，供签名和调试。 */
  fields: Partial<GarmentAttributes>;
}

export function shapeFamilyOf(categories: Category[]): ShapeFamily | undefined {
  // 整套造型是一整身 look（含下装、鞋袜、头饰和假发），没有单件下摆/袖长/版型，
  // 不画单件蓝图，形状完全由参考图决定。
  if (categories.includes('dresses')) return 'dresses';
  if (categories.includes('tops') || categories.includes('outwear')) return 'tops';
  if (categories.includes('bottoms')) return 'bottoms';
  if (categories.includes('shoes')) return 'shoes';
  return undefined;
}

function applicableFields(family: ShapeFamily, attributes?: GarmentAttributes): Partial<GarmentAttributes> | undefined {
  if (!attributes) return undefined;
  const fields: Partial<GarmentAttributes> = {};
  if (family === 'shoes') {
    // 鞋只画鞋跟高度和靴筒高度；fit/下摆/袖子对鞋没有意义。
    if (attributes.heelHeight) fields.heelHeight = attributes.heelHeight;
    if (attributes.bootShaftHeight) fields.bootShaftHeight = attributes.bootShaftHeight;
    return Object.keys(fields).length > 0 ? fields : undefined;
  }
  if (attributes.fit) fields.fit = attributes.fit;
  if (attributes.silhouette) fields.silhouette = attributes.silhouette;
  if (attributes.hemLandmark) fields.hemLandmark = attributes.hemLandmark;
  if (attributes.hemShape) fields.hemShape = attributes.hemShape;
  if (attributes.hemShape === 'high-low' && attributes.backHemLandmark) {
    fields.backHemLandmark = attributes.backHemLandmark;
  }
  if (attributes.slit) fields.slit = attributes.slit;
  if (attributes.slit && attributes.slit !== 'none' && attributes.slitLandmark) {
    fields.slitLandmark = attributes.slitLandmark;
  }
  if (family !== 'bottoms') {
    if (attributes.sleeveLength) fields.sleeveLength = attributes.sleeveLength;
    if (attributes.cuffLandmark) fields.cuffLandmark = attributes.cuffLandmark;
  }
  // 垂坠感是面料行为，不改变轮廓；蓝图只画轮廓，drape 留在文字指令里。
  return Object.keys(fields).length > 0 ? fields : undefined;
}

const SHOE_STYLES = new Set([
  'sneakers',
  'leather-shoes',
  'pumps',
  'flats',
  'loafers',
  'mary-janes',
  'boots',
  'heels',
  'sandals',
  'slippers',
  'shoes',
]);

function shoeStyleOf(family: ShapeFamily, subcategory?: string): string | undefined {
  if (family !== 'shoes' || !subcategory) return undefined;
  return SHOE_STYLES.has(subcategory) ? subcategory : undefined;
}

/** 签名只取该品类适用字段，按固定顺序求哈希，不受对象键顺序影响。 */
export function shapeSignature(
  categories: Category[],
  attributes?: GarmentAttributes,
  subcategory?: string,
): string | undefined {
  const family = shapeFamilyOf(categories);
  if (!family) return undefined;
  const fields = applicableFields(family, attributes);
  if (!fields) return undefined;
  const tuple = [
    family,
    fields.fit ?? '',
    fields.silhouette ?? '',
    fields.hemLandmark ?? '',
    fields.hemShape ?? '',
    fields.backHemLandmark ?? '',
    fields.slit ?? '',
    fields.slitLandmark ?? '',
    fields.sleeveLength ?? '',
    fields.cuffLandmark ?? '',
    fields.heelHeight ?? '',
    fields.bootShaftHeight ?? '',
    shoeStyleOf(family, subcategory) ?? '',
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
  subcategory?: string,
): ShapeGeometry | undefined {
  const family = shapeFamilyOf(categories);
  if (!family) return undefined;
  const fields = applicableFields(family, attributes);
  if (!fields) return undefined;

  if (family === 'shoes') {
    const shoeStyle = shoeStyleOf(family, subcategory);
    return {
      family,
      shoulderHalf: 0,
      bustHalf: 0,
      waistHalf: 0,
      hipHalf: 0,
      hemHalf: 0,
      hemY: SHOE.groundY,
      ...(fields.heelHeight ? { heelLift: SHOE_HEEL_LIFT[fields.heelHeight] } : {}),
      ...(fields.bootShaftHeight ? { shaftTopY: SHOE_SHAFT_TOP_Y[fields.bootShaftHeight] } : {}),
      ...(shoeStyle ? { shoeStyle } : {}),
      wrap: false,
      fields,
    };
  }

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
  const backHemY =
    fields.hemShape === 'high-low' && fields.backHemLandmark
      ? HEM_Y[fields.backHemLandmark]
      : undefined;
  const slitTopY =
    fields.slit && fields.slit !== 'none' && fields.slitLandmark
      ? HEM_Y[fields.slitLandmark]
      : undefined;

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
    ...(backHemY !== undefined ? { backHemY } : {}),
    ...(slitTopY !== undefined ? { slitTopY } : {}),
    ...(fields.slit && fields.slit !== 'none' ? { slit: fields.slit } : {}),
    ...(sleeveEndY !== undefined ? { sleeveEndY } : {}),
    ...(silhouette ? { silhouette } : {}),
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

function captionSvg(): string {
  return (
    `<text x="${CX}" y="944" text-anchor="middle" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" ` +
    `font-size="24" font-weight="700" letter-spacing="2" fill="${OUTLINE_COLOR}">OUTLINE GUIDE - NOT FABRIC</text>`
  );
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
  const guides = [BODY.shoulderY, BODY.bustY, BODY.waistY, BODY.hipY, BODY.kneeY, BODY.midCalfY, BODY.ankleY]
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

/** 鞋类参考图：地面线 + 踝/小腿中/膝/膝上水平参考线 + 浅灰小腿和侧视脚形。 */
function shoeGuideSvg(): string {
  const guides = [SHOE.ankleGuideY, SHOE.midCalfGuideY, SHOE.kneeGuideY, SHOE.overKneeGuideY]
    .map(
      (y) =>
        `<line x1="24" y1="${y}" x2="${BLUEPRINT_WIDTH - 24}" y2="${y}" stroke="#dbe3ee" stroke-width="2" stroke-dasharray="10 8"/>`,
    )
    .join('\n');
  const leg = `<path d="M ${SHOE.legX} 110 L ${SHOE.legX} ${SHOE.ankleGuideY}" fill="none" stroke="#e6e9ee" stroke-width="76" stroke-linecap="round"/>`;
  const foot = `<path d="M ${SHOE.legX - 38} ${SHOE.ankleGuideY} Q ${SHOE.legX - 44} ${SHOE.groundY - 40} ${SHOE.heelX + 70} ${SHOE.groundY - 16} L ${SHOE.toeX - 60} ${SHOE.groundY - 16} Q ${SHOE.toeX - 10} ${SHOE.groundY - 22} ${SHOE.toeX - 8} ${SHOE.groundY - 48} L ${SHOE.legX + 34} ${SHOE.ankleGuideY - 6} Z" fill="#f3f5f8" stroke="#c7ccd4" stroke-width="5" stroke-linejoin="round"/>`;
  const ground = `<line x1="24" y1="${SHOE.groundY}" x2="${BLUEPRINT_WIDTH - 24}" y2="${SHOE.groundY}" stroke="#c7ccd4" stroke-width="5"/>`;
  return [guides, ground, leg, foot].join('\n');
}

/** 侧视鞋轮廓：鞋头 → 鞋底/足弓 → 鞋跟块（高度 heelLift）→ 后帮或靴筒（上沿 shaftTopY）→ 鞋背 → 鞋头。 */
function shoePath(geometry: ShapeGeometry): string {
  const lift = geometry.heelLift ?? 0;
  const groundY = SHOE.groundY;
  const sole = SHOE.soleThickness;
  const heelX = SHOE.heelX;
  const toeX = SHOE.toeX;
  const ballX = toeX - 160;
  const seatX = heelX + SHOE.heelWidth;
  const collarY = groundY - sole - 112;
  const vampY = groundY - sole - 96;
  const toeTopY = groundY - sole - 32;
  const shaftTopY = geometry.shaftTopY;
  const parts: string[] = [`M ${n(toeX)} ${n(groundY)}`, `L ${n(ballX)} ${n(groundY)}`];
  if (lift > 0) {
    // 足弓从鞋掌上扬到鞋跟座，鞋跟块再落回地面。
    parts.push(`Q ${n(seatX + 150)} ${n(groundY - lift * 0.55)} ${n(seatX)} ${n(groundY - lift)}`);
    parts.push(`L ${n(seatX - 6)} ${n(groundY)}`);
    parts.push(`L ${n(heelX)} ${n(groundY)}`);
    parts.push(`L ${n(heelX)} ${n(groundY - lift)}`);
  } else {
    parts.push(`L ${n(heelX)} ${n(groundY)}`);
  }
  if (shaftTopY !== undefined) {
    parts.push(`L ${n(heelX)} ${n(shaftTopY)}`);
    parts.push(`L ${n(heelX + 86)} ${n(shaftTopY)}`);
    parts.push(`L ${n(heelX + 104)} ${n(groundY - sole - 78)}`);
  } else {
    parts.push(`L ${n(heelX + 8)} ${n(collarY)}`);
    parts.push(`L ${n(heelX + 142)} ${n(vampY)}`);
  }
  parts.push(`Q ${n(heelX + 250)} ${n(toeTopY)} ${n(toeX - 20)} ${n(toeTopY)}`);
  parts.push(`L ${n(toeX)} ${n(toeTopY + 18)}`);
  parts.push('Z');
  return parts.join(' ');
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
  const stroke = `fill="none" stroke="${OUTLINE_COLOR}" stroke-width="4" stroke-dasharray="10 7" stroke-linecap="round"`;
  return [
    `<path d="M ${n(CX - BODY.neckHalf)} ${BODY.shoulderY} L ${n(CX + geometry.waistHalf * 0.7)} ${BODY.waistY}" ${stroke}/>`,
    `<path d="M ${n(CX + BODY.neckHalf)} ${BODY.shoulderY} L ${n(CX - geometry.waistHalf * 0.7)} ${BODY.waistY}" ${stroke}/>`,
  ].join('\n');
}

/** 鞋面结构不同，侧视蓝图就不能一律画成闭合浅口鞋。 */
function shoeStructureSvg(geometry: ShapeGeometry): string {
  const style = geometry.shoeStyle ?? 'shoes';
  const stroke =
    `fill="none" stroke="${OUTLINE_COLOR}" stroke-width="6" stroke-dasharray="${OUTLINE_DASH}" ` +
    'stroke-linejoin="round" stroke-linecap="round"';
  const lift = geometry.heelLift ?? 0;
  const groundY = SHOE.groundY;
  const { heelX, toeX } = SHOE;
  const ballX = toeX - 160;
  const seatX = heelX + SHOE.heelWidth;
  const open = style === 'sandals' || style === 'slippers';
  if (open) {
    const sole = [
      `M ${n(heelX)} ${n(groundY)}`,
      ...(lift > 0
        ? [
            `L ${n(heelX)} ${n(groundY - lift)}`,
            `L ${n(seatX)} ${n(groundY - lift)}`,
            `Q ${n(seatX + 150)} ${n(groundY - lift * 0.55)} ${n(ballX)} ${n(groundY)}`,
          ]
        : [`L ${n(ballX)} ${n(groundY)}`]),
      `L ${n(toeX)} ${n(groundY)}`,
      `L ${n(toeX - 10)} ${n(groundY - 18)}`,
      `L ${n(ballX)} ${n(groundY - 18)}`,
      ...(lift > 0
        ? [
            `Q ${n(seatX + 140)} ${n(groundY - lift * 0.55 - 18)} ${n(seatX)} ${n(groundY - lift - 18)}`,
            `L ${n(heelX + 10)} ${n(groundY - lift - 18)}`,
          ]
        : []),
      'Z',
    ].join(' ');
    const toeStrap =
      `<path d="M ${n(ballX + 30)} ${n(groundY - 18)} Q ${n(ballX + 70)} ${n(groundY - 78)} ${n(ballX + 100)} ${n(groundY - 18)}" ${stroke}/>`;
    const ankleStrap = style === 'sandals'
      ? `<path d="M ${n(SHOE.legX + 26)} ${n(SHOE.ankleGuideY)} L ${n(seatX + 68)} ${n(groundY - lift - 18)}" ${stroke}/>`
      : '';
    return [
      `<g data-shoe-style="${style}">`,
      `<path d="${sole}" ${stroke}/>`,
      toeStrap,
      ankleStrap,
      '</g>',
    ].filter(Boolean).join('\n');
  }
  let detail = '';
  if (style === 'mary-janes') {
    detail = `<path d="M ${n(heelX + 180)} ${n(groundY - 140)} Q ${n(heelX + 260)} ${n(groundY - 126)} ${n(toeX - 150)} ${n(groundY - 104)}" ${stroke}/>`;
  } else if (style === 'loafers') {
    detail = `<path d="M ${n(heelX + 150)} ${n(groundY - 120)} L ${n(heelX + 270)} ${n(groundY - 104)}" ${stroke}/>`;
  } else if (style === 'leather-shoes' || style === 'sneakers') {
    detail = [
      `<path d="M ${n(heelX + 190)} ${n(groundY - 130)} L ${n(heelX + 250)} ${n(groundY - 104)}" ${stroke}/>`,
      `<path d="M ${n(heelX + 220)} ${n(groundY - 142)} L ${n(heelX + 280)} ${n(groundY - 116)}" ${stroke}/>`,
    ].join('\n');
  }
  return [
    `<g data-shoe-style="${style}">`,
    `<path d="${shoePath(geometry)}" ${stroke}/>`,
    detail,
    '</g>',
  ].filter(Boolean).join('\n');
}

/** 前短后长：前摆轮廓之外，再用虚线画出垂到后摆落点的后片。 */
function backHemOutlineSvg(geometry: ShapeGeometry): string {
  if (geometry.backHemY === undefined) return '';
  const width = geometry.hemHalf;
  const topY = BODY.hipY;
  return (
    `<path data-back-hem="high-low" d="M ${n(CX - width)} ${n(topY)} L ${n(CX - width)} ${n(geometry.backHemY)} ` +
    `L ${n(CX + width)} ${n(geometry.backHemY)} L ${n(CX + width)} ${n(topY)}" fill="none" ` +
    `stroke="${OUTLINE_COLOR}" stroke-width="5" stroke-dasharray="8 8" stroke-linejoin="round"/>`
  );
}

/** 开衩必须是轮廓上的真实缺口：先用白色遮出开口，再画两条开衩边。 */
function slitOverlaySvg(geometry: ShapeGeometry): string {
  if (!geometry.slit || geometry.slit === 'none') return '';
  const top = Math.max(BODY.waistY, Math.min(geometry.slitTopY ?? geometry.hemY - 40, geometry.hemY));
  const edge = `stroke="${OUTLINE_COLOR}" stroke-width="4" stroke-dasharray="8 6" stroke-linecap="round"`;
  if (geometry.slit === 'side' || geometry.slit === 'both-sides') {
    const sides = geometry.slit === 'both-sides' ? ([-1, 1] as const) : ([-1] as const);
    return `<g data-slit="${geometry.slit}">${sides
      .map((side) => {
        const x = CX + side * geometry.hemHalf;
        return (
          `<line x1="${n(x)}" y1="${n(top)}" x2="${n(x)}" y2="${n(geometry.hemY)}" stroke="#ffffff" stroke-width="18"/>` +
          `<line x1="${n(x - 7)}" y1="${n(top)}" x2="${n(x - 7)}" y2="${n(geometry.hemY)}" ${edge}/>` +
          `<line x1="${n(x + 7)}" y1="${n(top)}" x2="${n(x + 7)}" y2="${n(geometry.hemY)}" ${edge}/>`
        );
      })
      .join('\n')}</g>`;
  }
  if (geometry.slit === 'front') {
    return (
      `<g data-slit="front">` +
      `<path d="M ${n(CX - 10)} ${n(geometry.hemY)} L ${CX} ${n(top)} L ${n(CX + 10)} ${n(geometry.hemY)} Z" fill="#ffffff"/>` +
      `<line x1="${n(CX - 10)}" y1="${n(geometry.hemY)}" x2="${CX}" y2="${n(top)}" ${edge}/>` +
      `<line x1="${CX}" y1="${n(top)}" x2="${n(CX + 10)}" y2="${n(geometry.hemY)}" ${edge}/>` +
      `</g>`
    );
  }
  // 后中开衩正面看不到布料开口，用后片虚线位置标出高度，提示模型不要封死。
  return (
    `<g data-slit="back">` +
    `<line x1="${CX}" y1="${n(top)}" x2="${CX}" y2="${n(geometry.hemY)}" ${edge}/>` +
    `</g>`
  );
}

function garmentSvg(geometry: ShapeGeometry): string {
  const stroke =
    `fill="none" stroke="${OUTLINE_COLOR}" stroke-width="6" stroke-dasharray="${OUTLINE_DASH}" ` +
    'stroke-linejoin="round" stroke-linecap="round"';
  if (geometry.family === 'shoes') {
    return [shoeStructureSvg(geometry), captionSvg()].join('\n');
  }
  const outline = geometry.family === 'bottoms' ? bottomsPath(geometry) : topPath(geometry);
  const sleeves =
    geometry.family === 'bottoms'
      ? []
      : ([-1, 1] as const)
          .map((side) => {
            const d = sleevePath(side, geometry);
            return d ? `<path d="${d}" ${stroke}/>` : '';
          })
          .filter(Boolean);
  return [
    backHemOutlineSvg(geometry),
    ...sleeves,
    `<path d="${outline}" ${stroke}/>`,
    wrapLines(geometry),
    slitOverlaySvg(geometry),
    captionSvg(),
  ].filter(Boolean).join('\n');
}

export interface ShapeBlueprintSvg {
  signature: string;
  geometry: ShapeGeometry;
  svg: string;
}

export function buildShapeBlueprintSvg(input: {
  categories: Category[];
  attributes?: GarmentAttributes;
  subcategory?: string;
}): ShapeBlueprintSvg | undefined {
  const geometry = shapeGeometryFor(input.categories, input.attributes, input.subcategory);
  const signature = shapeSignature(input.categories, input.attributes, input.subcategory);
  if (!geometry || !signature) return undefined;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BLUEPRINT_WIDTH}" height="${BLUEPRINT_HEIGHT}" viewBox="0 0 ${BLUEPRINT_WIDTH} ${BLUEPRINT_HEIGHT}">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
    geometry.family === 'shoes' ? shoeGuideSvg() : bodySvg(),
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
  subcategory?: string;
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
        `font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="40" font-weight="700" fill="#b91c1c">${panel.key}</text>`,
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
