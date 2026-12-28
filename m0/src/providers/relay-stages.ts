import { buildShapeBlueprintSvg } from '../garment-shape-spec.ts';
import { normalizeFitAdjustment } from '../garment-fit-adjust.ts';
import type { Category, TestCase } from '../types.ts';

/** 服务商单次请求最多 16 张参考图（人物 + 单品照 + 版型蓝图 + 身份原图）。 */
export const RELAY_MAX_IMAGES = 16;
/** 单步最多 9 件单品；网页端选择上限也沿用这个值。 */
export const RELAY_MAX_GARMENTS = 9;

export interface RelayStagePlan {
  index: number;
  /** 指向原始 TestCase.garmentImages 的下标，顺序即本步应用顺序。 */
  garmentIndexes: number[];
  /** 本步内部的蓝图下标（对应 garmentIndexes 的位置）。 */
  blueprintIndexes: number[];
  /** 本步实际发给服务商的图片总数，含人物基础图、身份原图和蓝图。 */
  imageCount: number;
  /** 第 1 步用原始人物图，之后用上一步结果。 */
  base: 'original-person' | 'previous-result';
}

export interface RelayStageChain {
  stages: RelayStagePlan[];
  split: boolean;
  totalImageCount: number;
  garmentCount: number;
  blueprintCount: number;
}

export interface RelayContinuationContext {
  priorGarmentCount: number;
  priorUpperCount: number;
  priorLegwearCount: number;
  priorShoeCount: number;
  priorCategories: Category[];
}

type Garment = TestCase['garmentImages'][number];

/** 和实际渲染共用同一个判定：有版型属性且品类支持蓝图；无属性锚点的相对版型微调只走文字，不送蓝图。 */
export function hasRelayBlueprint(garment: Garment): boolean {
  if (normalizeFitAdjustment(garment.fitAdjustmentOverrides)) return false;
  return buildShapeBlueprintSvg({
    categories: garment.categories,
    attributes: garment.garmentAttributes,
    subcategory: garment.subcategory,
  }) !== undefined;
}

/**
 * 多步时按穿着依赖稳定排序：袜子 → 基础衣物（保持上装内到外顺序）→ 鞋 → 领带/围巾 → 其他配饰。
 * 单步不排序，保持原有提示词和图片编号不变。
 */
function stageRank(garment: Garment): number {
  const has = (category: Category): boolean => garment.categories.includes(category);
  if (has('socks')) return 0;
  if (has('dresses') || has('costume') || has('bottoms') || has('tops') || has('outwear') || has('tops_and_bottoms')) return 1;
  if (has('shoes')) return 2;
  if (has('ties') || has('scarves')) return 3;
  return 4;
}

function makeStage(
  index: number,
  garmentIndexes: number[],
  blueprints: boolean[],
  identityCount: number,
): RelayStagePlan {
  const blueprintIndexes = garmentIndexes
    .map((originalIndex, localIndex) => (blueprints[originalIndex] ? localIndex : -1))
    .filter((localIndex) => localIndex >= 0);
  return {
    index,
    garmentIndexes,
    blueprintIndexes,
    imageCount: 1 + garmentIndexes.length + blueprintIndexes.length + identityCount,
    base: index === 0 ? 'original-person' : 'previous-result',
  };
}

export function planRelayStages(testCase: TestCase): RelayStageChain {
  const garments = testCase.garmentImages;
  const identityCount = testCase.identityReference ? 1 : 0;
  const blueprints = garments.map(hasRelayBlueprint);
  const blueprintCount = blueprints.filter(Boolean).length;
  const totalImageCount = 1 + garments.length + blueprintCount + identityCount;

  if (totalImageCount <= RELAY_MAX_IMAGES && garments.length <= RELAY_MAX_GARMENTS) {
    return {
      stages: [makeStage(0, garments.map((_, index) => index), blueprints, identityCount)],
      split: false,
      totalImageCount,
      garmentCount: garments.length,
      blueprintCount,
    };
  }

  const order = garments
    .map((garment, index) => ({ index, rank: stageRank(garment) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.index);

  const capacity = RELAY_MAX_IMAGES - 1 - identityCount;
  const groups: number[][] = [];
  let current: number[] = [];
  let usedSlots = 0;
  const flush = (): void => {
    if (current.length > 0) {
      groups.push(current);
      current = [];
      usedSlots = 0;
    }
  };

  for (const originalIndex of order) {
    const cost = 1 + (blueprints[originalIndex] ? 1 : 0);
    if (
      current.length > 0
      && (current.length >= RELAY_MAX_GARMENTS || usedSlots + cost > capacity)
    ) {
      flush();
    }
    current.push(originalIndex);
    usedSlots += cost;
  }
  flush();

  const stages = groups.map((indices, index) => makeStage(index, indices, blueprints, identityCount));
  return {
    stages,
    split: true,
    totalImageCount,
    garmentCount: garments.length,
    blueprintCount,
  };
}

export function buildStageCase(testCase: TestCase, stage: RelayStagePlan): TestCase {
  const garmentImages = stage.garmentIndexes.map((index) => testCase.garmentImages[index]!);
  // 多步拆分后袜子所在的一步可能看不到排在后面的鞋，所以按完整选择判断是否默认不穿鞋。
  // 整套造型 / 整套搭配自带鞋，不算「没选鞋」。
  const hasCategory = (category: Category): boolean =>
    testCase.garmentImages.some((garment) => garment.categories.includes(category));
  const hasSocks = hasCategory('socks');
  const hasFootwear = hasCategory('shoes') || hasCategory('costume') || hasCategory('tops_and_bottoms');
  const socksWithoutShoes = testCase.options?.socksWithoutShoes ?? (hasSocks && !hasFootwear);
  // 没有袜子的用例保持原 options 引用，避免改变既有用例和快照。
  const options =
    hasSocks || testCase.options?.socksWithoutShoes !== undefined
      ? { ...testCase.options, socksWithoutShoes }
      : testCase.options;
  return {
    ...testCase,
    mode: garmentImages.length === 1 ? 'single' : 'outfit',
    garmentImages,
    ...(options ? { options } : {}),
  };
}

export function continuationContext(
  testCase: TestCase,
  chain: RelayStageChain,
  stageIndex: number,
): RelayContinuationContext {
  const priorIndexes = chain.stages
    .slice(0, stageIndex)
    .flatMap((stage) => stage.garmentIndexes);
  const priorGarments = priorIndexes.map((index) => testCase.garmentImages[index]!);
  const priorCategories = [...new Set(priorGarments.flatMap((garment) => garment.categories))];
  const has = (garment: Garment, category: Category): boolean => garment.categories.includes(category);
  return {
    priorGarmentCount: priorGarments.length,
    priorUpperCount: priorGarments.filter((garment) => has(garment, 'tops') || has(garment, 'outwear')).length,
    priorLegwearCount: priorGarments.filter((garment) => has(garment, 'socks')).length,
    priorShoeCount: priorGarments.filter((garment) => has(garment, 'shoes')).length,
    priorCategories,
  };
}
