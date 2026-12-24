import type { GarmentLayer } from './garment-attributes.ts';

/** 试衣中的一件上装/外套，以及本次编排需要的层次信息。 */
export interface UpperLayerItem {
  key: string;
  /** 可穿层次，调用方应保证去重升序且非空。 */
  allowed: GarmentLayer[];
  preferred: GarmentLayer;
  /** 当前自动编排层次，用于尽量保持已有单品位置。 */
  previous?: GarmentLayer;
  /** 本次试衣手动指定的层次；只影响这一单，不写回衣柜。 */
  fixed?: GarmentLayer;
}

export type UpperLayerPlacement = Record<string, GarmentLayer>;

export interface UpperLayerPlan {
  placement: UpperLayerPlacement;
  /** 本次操作被替换掉的上装 key。 */
  dropped: string[];
}

const LAYER_VALUES: readonly GarmentLayer[] = [0, 1, 2];

function uniqAllowed(item: UpperLayerItem): GarmentLayer[] {
  return [...new Set(item.allowed)].sort((a, b) => a - b);
}

function currentLayerOf(item: UpperLayerItem): GarmentLayer | undefined {
  return item.fixed ?? item.previous;
}

interface CandidateChoice {
  layers: GarmentLayer[];
  score: number[];
}

function compareScore(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = a[index]! - b[index]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface UpperLayerSolveOptions {
  /** 真正新增的单品：优先满足它的首选层，再考虑保持已有自动层次。 */
  prioritizeKey?: string;
}

function scoreChoice(
  items: UpperLayerItem[],
  layers: GarmentLayer[],
  prioritizeKey?: string,
): number[] {
  let movedExisting = 0;
  let movement = 0;
  let prioritizedOffPreferred = 0;
  let newcomerOffPreferred = 0;
  let preferenceDistance = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const layer = layers[index]!;
    if (item.fixed === undefined && item.previous !== undefined) {
      if (layer !== item.previous) {
        movedExisting += 1;
        movement += Math.abs(layer - item.previous);
      }
    }
    if (item.fixed === undefined) {
      if (item.previous === undefined && layer !== item.preferred) {
        newcomerOffPreferred += 1;
        if (item.key === prioritizeKey) prioritizedOffPreferred += 1;
      }
      preferenceDistance += Math.abs(layer - item.preferred);
    }
  }

  // 新增单品先拿到首选层（否则新外套会被已有可多穿开衫压到中间层），
  // 再保持已有自动层次、减少移动/偏离；最后逐件按层次升序打破平局。
  return [prioritizedOffPreferred, movedExisting, newcomerOffPreferred, movement, preferenceDistance, ...layers];
}

/**
 * 在最多 3 件上装里找最优层次分配：每件落在可穿层次内、每层最多一件、
 * 手动指定层必须满足。无解或输入异常时返回 undefined。
 */
export function solveUpperLayerPlacement(
  items: UpperLayerItem[],
  options: UpperLayerSolveOptions = {},
): UpperLayerPlacement | undefined {
  if (items.length > LAYER_VALUES.length) return undefined;
  const keys = new Set<string>();
  for (const item of items) {
    if (keys.has(item.key)) return undefined;
    keys.add(item.key);
  }

  const choicesByItem = items.map((item) => {
    const allowed = uniqAllowed(item);
    if (item.fixed !== undefined) {
      const fixed = item.fixed;
      return allowed.includes(fixed) ? [fixed] : [];
    }
    return allowed;
  });
  if (choicesByItem.some((choices) => choices.length === 0)) return undefined;

  let best: CandidateChoice | undefined;
  const used = new Set<GarmentLayer>();
  const current: GarmentLayer[] = new Array(items.length);

  const visit = (index: number): void => {
    if (index === items.length) {
      const score = scoreChoice(items, current, options.prioritizeKey);
      if (!best || compareScore(score, best.score) < 0) {
        best = { layers: [...current], score };
      }
      return;
    }
    for (const layer of choicesByItem[index]!) {
      if (used.has(layer)) continue;
      used.add(layer);
      current[index] = layer;
      visit(index + 1);
      used.delete(layer);
    }
  };
  visit(0);
  if (!best) return undefined;

  const placement: UpperLayerPlacement = {};
  items.forEach((item, index) => {
    placement[item.key] = best!.layers[index]!;
  });
  return placement;
}

/**
 * 加入一件上装：先尝试把已选上装和新单品一起排，优先让已有可多穿单品让位；
 * 实在放不下时替换新单品优先层上的现有单品。
 */
export function planUpperLayerAdd(
  existing: UpperLayerItem[],
  incoming: UpperLayerItem,
): UpperLayerPlan | undefined {
  if (incoming.allowed.length === 0) return undefined;
  const all = [...existing, incoming];
  const options: UpperLayerSolveOptions =
    incoming.previous === undefined && incoming.fixed === undefined ? { prioritizeKey: incoming.key } : {};
  const direct = solveUpperLayerPlacement(all, options);
  if (direct) return { placement: direct, dropped: [] };

  const preferred = incoming.preferred;
  const victimIndex = existing.findIndex(
    (item) => currentLayerOf(item) === preferred || (currentLayerOf(item) === undefined && item.preferred === preferred),
  );
  const order =
    victimIndex >= 0
      ? [victimIndex, ...existing.keys()].filter((value, index, list) => list.indexOf(value) === index)
      : [...existing.keys()];
  for (const removeIndex of order) {
    const remaining = existing.filter((_, index) => index !== removeIndex);
    const placement = solveUpperLayerPlacement([...remaining, incoming], options);
    if (placement) {
      return { placement, dropped: [existing[removeIndex]!.key] };
    }
  }

  // 异常输入兜底：逐件移除仍无解时，至少给新单品找到合法位置。
  const onlyIncoming = solveUpperLayerPlacement([incoming], options);
  if (!onlyIncoming) return undefined;
  return { placement: onlyIncoming, dropped: existing.map((item) => item.key) };
}

/**
 * 本次手动指定某件上装的层次：优先让该层原有可多穿单品移到别层，
 * 移不开才替换该层原有单品。
 */
export function planUpperLayerOverride(
  items: UpperLayerItem[],
  key: string,
  layer: GarmentLayer,
): UpperLayerPlan | undefined {
  const target = items.find((item) => item.key === key);
  if (!target || !uniqAllowed(target).includes(layer)) return undefined;
  const withFixed = items.map((item) => (item.key === key ? { ...item, fixed: layer } : item));

  const direct = solveUpperLayerPlacement(withFixed);
  if (direct) return { placement: direct, dropped: [] };

  const occupant = items.find((item) => item.key !== key && currentLayerOf(item) === layer);
  if (!occupant) return undefined;
  const remaining = withFixed.filter((item) => item.key !== occupant.key);
  const placement = solveUpperLayerPlacement(remaining);
  if (!placement) return undefined;
  return { placement, dropped: [occupant.key] };
}

/** 清除本次手动指定，回到自动编排；优先保持当前所在层次。 */
export function planUpperLayerClearOverride(
  items: UpperLayerItem[],
  key: string,
): UpperLayerPlan | undefined {
  const target = items.find((item) => item.key === key);
  if (!target) return undefined;
  const withAuto = items.map((item) =>
    item.key === key
      ? {
          ...item,
          fixed: undefined,
          previous: item.fixed ?? item.previous,
        }
      : item,
  );
  const placement = solveUpperLayerPlacement(withAuto);
  if (!placement) return undefined;
  return { placement, dropped: [] };
}

/** 层数取值是否合法（供解析请求和前端校验共用）。 */
export function isGarmentLayer(value: unknown): value is GarmentLayer {
  return typeof value === 'number' && (LAYER_VALUES as readonly unknown[]).includes(value);
}
