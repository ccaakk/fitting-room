import type { Category } from './types.ts';
import {
  GARMENT_FIT_VALUES,
  GARMENT_HEM_LANDMARK_VALUES,
  GARMENT_SLEEVE_LENGTH_VALUES,
  type GarmentAttributes,
} from './garment-attributes.ts';

/**
 * 本次试衣的版型微调：相对衣柜属性 / 衣服参考图做步进，只对当前这一次试衣生效。
 * 有属性锚点时直接改属性副本（蓝图、提示词、版型核对目标随之变化）；
 * 没有锚点（内置样图、上传图或衣柜缺字段）时保留相对指令，由提示词覆盖参考图比例。
 */

export const FIT_ADJUSTMENT_SOURCES = ['builtin', 'wardrobe', 'upload'] as const;
export type FitAdjustmentSource = (typeof FIT_ADJUSTMENT_SOURCES)[number];

export type FitAdjustmentAxis = 'fit' | 'length' | 'sleeve';

export const FIT_ADJUSTMENT_AXIS_LIMITS: Readonly<Record<FitAdjustmentAxis, number>> = {
  fit: 2,
  length: 1,
  sleeve: 1,
};

export interface FitAdjustment {
  /** 正数更宽松，负数更修身；最多两步。 */
  fit?: number;
  /** 正数下摆 / 裤长加长，负数缩短；最多一步。 */
  length?: number;
  /** 正数袖子加长，负数缩短；最多一步。 */
  sleeve?: number;
}

export interface FitAdjustmentSelection extends FitAdjustment {
  source: FitAdjustmentSource;
  id?: string;
}

export interface AppliedFitAdjustment {
  attributes: GarmentAttributes | undefined;
  unanchored: FitAdjustment;
}

/** 这些剪裁描述直接对应宽松度，改了 fit 后保留会和新松紧矛盾。 */
const WIDTH_BEARING_SILHOUETTES = new Set(['fitted', 'boxy', 'relaxed']);

/** 下摆、开衩和身体位置的统一排序，用来判断下摆和开衩上端的相对高低。 */
const BODY_LANDMARK_RANK: Readonly<Record<string, number>> = {
  waist: 0,
  'high-hip': 1,
  hip: 2,
  'upper-thigh': 3,
  knee: 4,
  'mid-calf': 5,
  ankle: 6,
  floor: 7,
};

/** 哪些品类支持本次版型微调，以及各自能调哪些轴。 */
export function applicableFitAdjustmentFields(category: Category | undefined): readonly FitAdjustmentAxis[] {
  if (category === 'tops' || category === 'outwear' || category === 'dresses') {
    return ['fit', 'length', 'sleeve'];
  }
  if (category === 'bottoms') return ['fit', 'length'];
  return [];
}

export function isFitAdjustmentAxisApplicable(
  category: Category | undefined,
  axis: FitAdjustmentAxis,
): boolean {
  return applicableFitAdjustmentFields(category).includes(axis);
}

/** 去掉值为 0 / undefined 的字段；没有有效调整时返回 undefined。 */
export function normalizeFitAdjustment(input: FitAdjustment | undefined): FitAdjustment | undefined {
  if (!input) return undefined;
  const next: FitAdjustment = {};
  for (const axis of ['fit', 'length', 'sleeve'] as const) {
    const value = input[axis];
    if (typeof value === 'number' && Number.isInteger(value) && value !== 0) next[axis] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** 是否是合法的本次调整：各轴为范围内整数，且至少一项非零。 */
export function isValidFitAdjustment(input: unknown): input is FitAdjustment {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  let hasValue = false;
  for (const axis of ['fit', 'length', 'sleeve'] as const) {
    const value = record[axis];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isInteger(value)) return false;
    if (Math.abs(value) > FIT_ADJUSTMENT_AXIS_LIMITS[axis]) return false;
    if (value !== 0) hasValue = true;
  }
  for (const key of Object.keys(record)) {
    if (key !== 'source' && key !== 'id' && key !== 'fit' && key !== 'length' && key !== 'sleeve') {
      return false;
    }
  }
  return hasValue;
}

function stepValue<T>(values: readonly T[], current: T, delta: number): T {
  const index = values.indexOf(current);
  if (index < 0) return current;
  const nextIndex = Math.min(values.length - 1, Math.max(0, index + delta));
  return values[nextIndex]!;
}

/**
 * 把本次调整应用到属性副本。返回的 attributes 永远是新对象，调用方可以放心继续往里写。
 * 没有对应属性的轴会原样进入 unanchored，不猜默认值。
 */
export function applyFitAdjustment(
  attributes: GarmentAttributes | undefined,
  category: Category | undefined,
  adjustment: FitAdjustment | undefined,
): AppliedFitAdjustment {
  const allowed = applicableFitAdjustmentFields(category);
  const normalized = normalizeFitAdjustment(adjustment);
  const unanchored: FitAdjustment = {};
  if (!normalized) {
    return { attributes: attributes ? { ...attributes } : undefined, unanchored };
  }
  const next: GarmentAttributes = attributes ? { ...attributes } : {};

  if (normalized.fit !== undefined && allowed.includes('fit')) {
    if (next.fit) {
      const previous = next.fit;
      const fit = stepValue(GARMENT_FIT_VALUES, previous, normalized.fit);
      next.fit = fit;
      if (fit !== previous && next.silhouette && WIDTH_BEARING_SILHOUETTES.has(next.silhouette)) {
        delete next.silhouette;
      }
    } else {
      unanchored.fit = normalized.fit;
    }
  }

  if (normalized.length !== undefined && allowed.includes('length')) {
    if (next.hemLandmark) {
      const previous = next.hemLandmark;
      const hemLandmark = stepValue(GARMENT_HEM_LANDMARK_VALUES, previous, normalized.length);
      next.hemLandmark = hemLandmark;
      if (hemLandmark !== previous) {
        if (next.hemShape === 'high-low' && next.backHemLandmark) {
          let backHemLandmark = stepValue(GARMENT_HEM_LANDMARK_VALUES, next.backHemLandmark, normalized.length);
          if (
            (BODY_LANDMARK_RANK[backHemLandmark] ?? 0) <= (BODY_LANDMARK_RANK[hemLandmark] ?? 0)
          ) {
            const frontIndex = GARMENT_HEM_LANDMARK_VALUES.indexOf(hemLandmark);
            backHemLandmark = GARMENT_HEM_LANDMARK_VALUES[Math.min(GARMENT_HEM_LANDMARK_VALUES.length - 1, frontIndex + 1)]!;
          }
          next.backHemLandmark = backHemLandmark;
        }
        if (next.slitLandmark) {
          const hemRank = BODY_LANDMARK_RANK[hemLandmark] ?? 0;
          const slitRank = BODY_LANDMARK_RANK[next.slitLandmark] ?? 0;
          if (hemRank <= slitRank) delete next.slitLandmark;
        }
      }
    } else {
      unanchored.length = normalized.length;
    }
  }

  if (normalized.sleeve !== undefined && allowed.includes('sleeve')) {
    if (!next.sleeveLength) {
      unanchored.sleeve = normalized.sleeve;
    } else if (next.sleeveLength !== 'sleeveless') {
      const previous = next.sleeveLength;
      const sleeveLength = stepValue(GARMENT_SLEEVE_LENGTH_VALUES, previous, normalized.sleeve);
      if (sleeveLength !== previous) {
        next.sleeveLength = sleeveLength;
        delete next.cuffLandmark;
      }
    }
    // 无袖不能靠步进变成有袖，这是改款不是调版型：安静地不处理。
  }

  return {
    attributes: Object.keys(next).length > 0 ? next : undefined,
    unanchored,
  };
}

function describeFitStepZh(delta: number): string {
  const magnitude = Math.abs(delta);
  if (delta > 0) return magnitude >= 2 ? '更宽松（两档）' : '更宽松';
  return magnitude >= 2 ? '更修身（两档）' : '更修身';
}

function describeLengthStepZh(delta: number): string {
  return delta > 0 ? '下摆加长' : '下摆缩短';
}

function describeSleeveStepZh(delta: number): string {
  return delta > 0 ? '袖长加长' : '袖长缩短';
}

/** 组合栏 / 历史备注里的中文摘要，例如「更宽松、下摆加长」。 */
export function describeFitAdjustmentLabelZh(adjustment: FitAdjustment | undefined): string {
  const normalized = normalizeFitAdjustment(adjustment);
  if (!normalized) return '';
  const parts: string[] = [];
  if (normalized.fit !== undefined) parts.push(describeFitStepZh(normalized.fit));
  if (normalized.length !== undefined) parts.push(describeLengthStepZh(normalized.length));
  if (normalized.sleeve !== undefined) parts.push(describeSleeveStepZh(normalized.sleeve));
  return parts.join('、');
}

function describeFitStepEn(delta: number): string {
  const magnitude = Math.abs(delta);
  if (delta > 0) {
    return magnitude >= 2
      ? 'make the fit two steps looser than the garment photo shows (clearly oversized, with generous extra room through the body)'
      : 'make the fit one step looser than the garment photo shows (more ease through the chest, waist and body)';
  }
  return magnitude >= 2
    ? 'make the fit two steps slimmer than the garment photo shows (much closer to the body, with very little ease)'
    : 'make the fit one step slimmer than the garment photo shows (closer to the body, with less ease)';
}

function describeLengthStepEn(delta: number): string {
  return delta > 0
    ? 'make the hem one body-landmark step longer than the garment photo shows (the hem sits lower on the body)'
    : 'make the hem one body-landmark step shorter than the garment photo shows (the hem sits higher on the body)';
}

function describeSleeveStepEn(delta: number): string {
  return delta > 0
    ? 'make the sleeves one step longer than the garment photo shows (the sleeve ends sit lower on the arm)'
    : 'make the sleeves one step shorter than the garment photo shows (the sleeve ends sit higher on the arm)';
}

/**
 * 没有属性锚点时的英文相对指令：明确是用户本次主动要求，覆盖参考图的比例；
 * 颜色、图案、面料和设计细节仍然来自参考图。
 */
export function describeFitAdjustmentOverrideEn(adjustment: FitAdjustment | undefined): string {
  const normalized = normalizeFitAdjustment(adjustment);
  if (!normalized) return '';
  const parts: string[] = [];
  if (normalized.fit !== undefined) parts.push(describeFitStepEn(normalized.fit));
  if (normalized.length !== undefined) parts.push(describeLengthStepEn(normalized.length));
  if (normalized.sleeve !== undefined) parts.push(describeSleeveStepEn(normalized.sleeve));
  return `This is an intentional fit adjustment requested by the user for this look, overriding the proportions shown in the garment reference photo: ${parts.join('; ')}. Keep the same color, pattern, fabric and design details.`;
}
