import type { AppConfig } from '../config.ts';
import { relayEstimateCostCny, relayVersionParam, requireRelayBaseUrl, type RelayConfig } from '../config.ts';
import {
  describeGarmentAttributesEn,
  describeGarmentShapeInstructionsEn,
  describeSilhouetteOverrideEn,
  describeVisiblePartsEn,
  filterGarmentAttributesByCategory,
  type GarmentAttributes,
  type GarmentVisiblePart,
  type BagCarryStyle,
  type OuterwearWearStyle,
  type ScarfWearStyle,
  type TieWearStyle,
} from '../garment-attributes.ts';
import { describeFitAdjustmentOverrideEn, normalizeFitAdjustment } from '../garment-fit-adjust.ts';
import { asRecord, describeError, errorSnippet, HttpError, requestJson, sleep } from '../http.ts';
import type { Category, ProviderRunResult, TestCase } from '../types.ts';
import { buildShapeBlueprint, buildShapeBlueprintSheet } from '../garment-shape-spec.ts';
import { BAG_CARRY_RULES, collectCarryExceptions, renderCarryExceptions } from './carry-exceptions.ts';
import { runOpenAiImages, runOpenAiImagesSync } from './relay-openai-images.ts';
import { RELAY_MAX_GARMENTS, RELAY_MAX_IMAGES, type RelayContinuationContext } from './relay-stages.ts';

export const RELAY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const RELAY_MAX_TOTAL_BASE64_BYTES = 30 * 1024 * 1024;
export const RELAY_MAX_BODY_BYTES = 50 * 1024 * 1024;
/**
 * 中转参考图总上限：1 姿势人物图 + 最多 9 张单品照 + 每件衣服/裤子一张版型蓝图 + 1 张身份原图。
 * 单品照上限单独固定为 9，不因姿势图 / 蓝图 / 原图占位而减少；蓝图名额再按 16 张上限滚动计算。
 */
export { RELAY_MAX_GARMENTS, RELAY_MAX_IMAGES };

export interface RelayImage {
  label: string;
  mime: string;
  bytes: Buffer;
}

export interface RelayPlan {
  imageCount: number;
  aspectRatio: string;
  resolution: string;
}

export interface RelayImageLayout {
  garmentImageNos: number[];
  /** 每件单品的蓝图图片编号，与 garmentImageNos 同序；没有蓝图的单品为 undefined。 */
  blueprintImageNos: Array<number | undefined>;
  identityImageNo?: number;
  imageCount: number;
}

/**
 * 试衣请求的图片顺序：人物 → 各单品照 → 各单品蓝图（可选，每件衣服/裤子一张）→ 身份参考（可选）。
 * 所有编号（提示词、请求校验、runner 加载）都从这里取，避免各处 index + 2 漂移。
 */
export function buildRelayImageLayout(
  testCase: TestCase,
  blueprintGarmentIndexes: number[] = [],
): RelayImageLayout {
  const garmentCount = testCase.garmentImages.length;
  const garmentImageNos = testCase.garmentImages.map((_, index) => index + 2);
  const blueprintSet = new Set<number>();
  for (const index of blueprintGarmentIndexes) {
    if (!Number.isInteger(index) || index < 0 || index >= garmentCount) {
      fail(`版型蓝图的单品序号 ${index} 超出范围`);
    }
    blueprintSet.add(index);
  }
  const blueprintImageNos: Array<number | undefined> = new Array(garmentCount).fill(undefined);
  let nextImageNo = garmentCount + 2;
  for (let index = 0; index < garmentCount; index += 1) {
    if (blueprintSet.has(index)) blueprintImageNos[index] = nextImageNo++;
  }
  const imageCount = 1 + garmentCount + blueprintSet.size + (testCase.identityReference ? 1 : 0);
  if (imageCount > RELAY_MAX_IMAGES) {
    fail(`姿势人物图、单品照、版型蓝图和身份原图共需要 ${imageCount} 张图，超过 ${RELAY_MAX_IMAGES} 张上限`);
  }
  const identityImageNo = testCase.identityReference ? imageCount : undefined;
  return {
    garmentImageNos,
    blueprintImageNos,
    ...(identityImageNo !== undefined ? { identityImageNo } : {}),
    imageCount,
  };
}

export interface RelayShapePanel {
  /** 这张蓝图在请求里的图片编号。 */
  imageNo: number;
  /** 对应单品照在请求里的图片编号。 */
  garmentImageNo: number;
  garmentIndex: number;
  signature: string;
  png: Buffer;
}

export interface RelayShapeContext {
  /** 仅用于开启核对时的修补请求，不再随主出图请求发送。 */
  sheet: { png: Buffer; signature: string };
  panels: RelayShapePanel[];
}

export interface RelayShapePreparation {
  context?: RelayShapeContext;
  skipped?: 'no-capacity';
}

/** 按规划好的下标生成蓝图；不做“放不下就丢”的截断，容量不足直接抛错。 */
export async function prepareRelayStageShape(
  testCase: TestCase,
  blueprintGarmentIndexes: number[],
): Promise<RelayShapePreparation> {
  const candidates: Array<{ garmentIndex: number; signature: string; png: Buffer }> = [];
  for (const index of blueprintGarmentIndexes) {
    if (!Number.isInteger(index) || index < 0 || index >= testCase.garmentImages.length) {
      fail(`版型蓝图的单品序号 ${index} 超出范围`);
    }
    const garment = testCase.garmentImages[index]!;
    const blueprint = await buildShapeBlueprint({
      categories: garment.categories,
      attributes: garment.garmentAttributes,
      subcategory: garment.subcategory,
    });
    if (!blueprint) continue;
    candidates.push({ garmentIndex: index, signature: blueprint.signature, png: blueprint.png });
  }
  if (candidates.length === 0) return {};
  const layout = buildRelayImageLayout(testCase, candidates.map((candidate) => candidate.garmentIndex));
  const panels: RelayShapePanel[] = candidates.map((candidate) => ({
    imageNo: layout.blueprintImageNos[candidate.garmentIndex]!,
    garmentImageNo: candidate.garmentIndex + 2,
    garmentIndex: candidate.garmentIndex,
    signature: candidate.signature,
    png: candidate.png,
  }));
  const png = await buildShapeBlueprintSheet(
    panels.map((panel, index) => ({ key: String.fromCharCode(65 + index), png: panel.png })),
  );
  return {
    context: {
      sheet: { png, signature: panels.map((panel) => panel.signature).join('+') },
      panels,
    },
  };
}

/** 按单品顺序给最多 `slots` 件衣服/裤子生成蓝图；配饰/袜子不会产生蓝图。 */
export async function prepareRelayShape(testCase: TestCase): Promise<RelayShapePreparation> {
  const candidates: Array<{ garmentIndex: number; signature: string; png: Buffer }> = [];
  for (const [index, garment] of testCase.garmentImages.entries()) {
    if (normalizeFitAdjustment(garment.fitAdjustmentOverrides)) continue;
    const blueprint = await buildShapeBlueprint({
      categories: garment.categories,
      attributes: garment.garmentAttributes,
      subcategory: garment.subcategory,
    });
    if (!blueprint) continue;
    candidates.push({ garmentIndex: index, signature: blueprint.signature, png: blueprint.png });
  }
  if (candidates.length === 0) return {};
  // 1 张人物 + 各单品照 + 可选身份原图之外，剩下的名额给蓝图。
  const slots =
    RELAY_MAX_IMAGES - (1 + testCase.garmentImages.length + (testCase.identityReference ? 1 : 0));
  if (slots <= 0) return { skipped: 'no-capacity' };
  const kept = candidates.slice(0, slots);
  let layout: RelayImageLayout;
  try {
    layout = buildRelayImageLayout(testCase, kept.map((candidate) => candidate.garmentIndex));
  } catch {
    return { skipped: 'no-capacity' };
  }
  const panels: RelayShapePanel[] = kept.map((candidate, panelIndex) => ({
    imageNo: layout.blueprintImageNos[candidate.garmentIndex]!,
    garmentImageNo: candidate.garmentIndex + 2,
    garmentIndex: candidate.garmentIndex,
    signature: candidate.signature,
    png: candidate.png,
  }));
  const png = await buildShapeBlueprintSheet(
    panels.map((panel, index) => ({ key: String.fromCharCode(65 + index), png: panel.png })),
  );
  return {
    context: {
      sheet: { png, signature: panels.map((panel) => panel.signature).join('+') },
      panels,
    },
  };
}

export interface RelayStatus {
  state: 'pending' | 'running' | 'success' | 'failed' | 'unknown';
  isFinal: boolean;
  resultUrl?: string;
  resultUrls: string[];
  error?: string;
  refunded?: boolean;
  refundedAmount?: number;
  cost?: number;
  channelGroup?: string;
  durationSeconds?: number;
}

function fail(message: string): never {
  throw new Error(`[relay] ${message}`);
}

export function planRelay(testCase: TestCase, blueprintGarmentIndexes: number[] = []): RelayPlan {
  const images = testCase.garmentImages;
  if (images.length === 0) fail('至少需要 1 张衣服图');
  if (images.length > RELAY_MAX_GARMENTS) {
    fail(`relay 通道最多 ${RELAY_MAX_GARMENTS} 张单品图（姿势人物图、版型蓝图、身份原图之外）`);
  }
  if (testCase.mode === 'single' && images.length !== 1) fail('single 模式只能有 1 张衣服图');
  if (testCase.mode === 'outfit' && images.length > RELAY_MAX_GARMENTS) {
    fail(`outfit 模式最多 ${RELAY_MAX_GARMENTS} 张单品图`);
  }

  const aspectRatio = testCase.options?.relayAspectRatio ?? '2:3';
  const resolution = testCase.options?.relayResolution ?? '1K';
  const imageCount = buildRelayImageLayout(testCase, blueprintGarmentIndexes).imageCount;
  return { imageCount, aspectRatio, resolution };
}

export function estimateRelayCost(config: AppConfig): number {
  return relayEstimateCostCny(config.relay);
}

export function toDataUrl(bytes: Buffer, mime: string): string {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

/** 上装/外套叠穿时，这件衣服在整组上装里的绝对位置和所有内层图片。 */
interface UpperLayerContext {
  position: number;
  total: number;
  innerImageNo: number;
  outerImageNo?: number;
  innerImageNos: number[];
  innerVisibleParts?: GarmentVisiblePart[];
}

/** 袜类叠穿时，这件袜子在整组袜类里的位置（0 内层 / 1 外层）和另一件的图片编号。 */
interface LegwearLayerContext {
  position: number;
  total: number;
  otherImageNo: number;
}

function imageList(imageNos: number[]): string {
  if (imageNos.length === 1) return `Image ${imageNos[0]}`;
  if (imageNos.length === 2) return `Images ${imageNos[0]} and ${imageNos[1]}`;
  return `Images ${imageNos.slice(0, -1).join(', ')} and ${imageNos[imageNos.length - 1]}`;
}

function upperLayerRole(context: UpperLayerContext): string {
  if (context.position === 0) return context.total === 2 ? 'inner' : 'innermost';
  if (context.position === context.total - 1) return context.total === 2 ? 'outer' : 'outermost';
  return 'middle';
}

/** 用绝对位置描述这件上装，避免中间层对外层时也被叫成含糊的 "the inner layer"。 */
function upperLayerPlacementLine(context: UpperLayerContext): string {
  const role = upperLayerRole(context);
  if (context.position === 0) {
    return `This is the ${role} of ${context.total} upper-body layers; Image ${context.outerImageNo} is worn over it.`;
  }
  const under = context.outerImageNo ? ` and under Image ${context.outerImageNo}` : '';
  return `This is the ${role} of ${context.total} upper-body layers: wear it over ${imageList(context.innerImageNos)}${under}.`;
}

function innerLayerReference(context: UpperLayerContext): string {
  return context.innerImageNos.length === 1
    ? `the inner garment in Image ${context.innerImageNos[0]}`
    : `the inner layers in ${imageList(context.innerImageNos)}`;
}

function layeredRules(
  garment: TestCase['garmentImages'][number],
  context: UpperLayerContext,
): string {
  const visible = describeVisiblePartsEn(context.innerVisibleParts) || 'collar, cuffs and hem';
  const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
  const inner = innerLayerReference(context);
  const innerCount = context.innerImageNos.length;
  const keep = innerCount === 1
    ? `Keep ${inner} on the person underneath; do not replace, remove or restyle it. Let its ${visible} remain recognizable only where this garment naturally leaves them exposed.`
    : `Keep ${inner} on the person underneath; do not replace, remove, swap or merge them. Let the inner layers remain recognizable only where this garment naturally leaves them exposed.`;
  const innerGarments = innerCount === 1 ? 'the inner garment' : 'the inner garments';
  return `${keep} Never draw an inner layer over this garment. Do not copy this garment's fabric, colour or collar over ${innerGarments}. Show real layering with natural thickness and folds at the neckline, cuffs and hem, matching this garment's ${phrase}.`;
}

/** 带版型属性时不写 "cut"，避免模型照参考图抄剪裁；剪裁由提示词末尾的版型区块指定。 */
function matchDetailsPhrase(hasShape: boolean): string {
  return hasShape ? 'color, pattern and details' : 'color, pattern, cut and details';
}

/** 敞开以外的外套穿着方式；没有内搭时覆盖人物原有着装，而不是保留内搭。 */
function styledOuterwearLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  style: OuterwearWearStyle,
  context?: UpperLayerContext,
): string {
  const detail = garment.detail?.trim();
  const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
  const start = `Image ${imageNo}: ${detail ?? 'an outerwear piece'}.`;
  const placement = context ? ` ${upperLayerPlacementLine(context)}` : '';
  const inner = context ? innerLayerReference(context) : `the person's existing top`;
  const innerCount = context?.innerImageNos.length ?? 0;
  const innerPronoun = innerCount > 1 ? 'them' : 'it';
  const innerGarment = innerCount > 1 ? 'the inner garments' : 'the inner garment';
  const keepInner = context
    ? `Keep ${inner} on underneath; do not replace, remove, swap or merge ${innerPronoun}; never draw an inner layer over this garment.`
    : `Keep the person's pose, body and the rest of their outfit unchanged.`;

  if (style === 'closed') {
    const covered = context
      ? `Keep ${inner} on but mostly covered by this closed layer; let ${innerPronoun} show only where ${innerPronoun} naturally peeks out at the collar, cuffs or hem. Do not open the garment or expose the inner layers just to prove they exist.`
      : `The existing top is mostly covered and should show only where it naturally peeks out at the collar, cuffs or hem.`;
    return `${start}${placement} Put this jacket or coat on over ${inner} and wear it fully closed: fasten its buttons or zip it up according to its own closure so the front is closed. ${covered} ${keepInner} Do not copy this garment's fabric, colour or collar over ${innerGarment}. Show natural thickness and folds, matching this garment's ${phrase}.`;
  }
  if (style === 'half-open') {
    const opening = context
      ? `leaving an open section that shows ${inner} underneath. Keep ${inner} on underneath and visible only through the actual opening; do not draw an inner layer over this garment.`
      : `leaving part of the person's existing top visible through the opening. Keep the existing top otherwise unchanged.`;
    return `${start}${placement} Put this jacket or coat on over ${inner} and wear it half-open: fasten or zip only part of the front (for example, button or zip it halfway), ${opening} ${keepInner} Do not copy this garment's fabric, colour or collar over ${innerGarment}. Show real layering with natural thickness and folds, matching this garment's ${phrase}.`;
  }
  return start;
}

/** 指定包包只做识别；具体动作集中在 CARRY EXCEPTIONS，姿势锁只对该区块让路。 */
function bagCarryLine(
  imageNo: number,
  detail: string | undefined,
  style: BagCarryStyle,
): string {
  return `Image ${imageNo}: ${detail ?? 'a bag'}. Apply the ${BAG_CARRY_RULES[style].title} instruction for Image ${imageNo} in CARRY EXCEPTIONS. Keep the bag's color, shape and details exact. Do not add other bags or props.`;
}

/** 围巾 / 披肩的穿法说明；围巾永远在最外层，不要求打开外套。 */
const SCARF_WEAR_INSTRUCTIONS: Record<ScarfWearStyle, (piece: string) => string> = {
  draped: (piece) =>
    `Put this ${piece} around the back of the person's neck with both ends hanging naturally down the front of the chest, one on each side. Do not loop it around the neck, cross the ends or tie them.`,
  looped: (piece) =>
    `Wrap this ${piece} once around the person's neck so it forms a single loop, with both ends hanging down the front of the chest. Keep it to one turn, not a thick coil, and do not tie the ends.`,
  knotted: (piece) =>
    `Put this ${piece} around the person's neck and tie the two ends together in one simple knot at the front of the neck near the collarbone, with both ends hanging down from the knot. Do not tie a bow or add a decorative knot.`,
  shawl: (piece) =>
    `Drape this ${piece} over the person's shoulders so it covers both shoulders and the upper back, with the two ends hanging down at the sides of the body. Do not put the arms through it and do not wrap it around the neck.`,
};

const SCARF_WEAR_SUFFIX =
  "It sits on top of all clothing, including any coat or outerwear, with its ends lying over the outer layer. Match its color, pattern, and its width and length where described, and keep the person's pose, arms, hands and the rest of the outfit unchanged.";

/** 领带系法说明；领带在衬衫之上、外套和围巾之下，外层扣上时自然被遮住。 */
const TIE_WEAR_INSTRUCTIONS: Record<TieWearStyle, string> = {
  classic:
    "Put this tie around the person's neck with the shirt collar fully buttoned at the top and the knot snug against the collar, centred; the blade hangs straight down the centre front over the shirt. The tip ends at the waistband unless the tie's described length places it higher or lower.",
  loose:
    "Put this tie around the person's neck with the top shirt button undone and the collar open; slide the knot about 2-3 cm down from the collar so a small gap shows at the throat, let the blade hang slightly loose, and allow it to sit slightly off-centre. The tip sits about 2-3 cm lower than the tie's length landmark; for a standard-length tie that is slightly below the waistband.",
};

const TIE_WEAR_SUFFIX =
  "It is worn under any coat, jacket or scarf; never draw the tie over an outer layer. If an outer layer is closed, the tie stays hidden underneath it. Match its color, pattern, and its width and length where described, and keep the person's pose and the rest of the outfit unchanged.";

function scarfWearLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  detail: string | undefined,
): string {
  const piece = garment.subcategory === 'shawl' ? 'shawl' : 'scarf';
  const instruction = garment.scarfWear ? SCARF_WEAR_INSTRUCTIONS[garment.scarfWear] : undefined;
  if (!instruction) {
    return `Image ${imageNo}: ${detail ?? 'a scarf'}. Put this scarf around the person's neck over the existing clothing, matching its color, pattern and details. Keep the rest of the outfit unchanged.`;
  }
  return `Image ${imageNo}: ${detail ?? `a ${piece}`}. ${instruction(piece)} ${SCARF_WEAR_SUFFIX}`;
}

function tieWearLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  detail: string | undefined,
): string {
  const instruction = garment.tieWear ? TIE_WEAR_INSTRUCTIONS[garment.tieWear] : undefined;
  if (!instruction) {
    return `Image ${imageNo}: ${detail ?? 'a tie'}. Put this tie around the person's neck with the knot at the shirt collar and the blade hanging down the front over the existing top, matching its color, pattern and width. Keep the rest of the outfit unchanged.`;
  }
  return `Image ${imageNo}: ${detail ?? 'a tie'}. ${instruction} ${TIE_WEAR_SUFFIX}`;
}

function layeredGarmentLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  context: UpperLayerContext,
): string | undefined {
  const has = (category: string): boolean => garment.categories.includes(category as never);
  const detail = garment.detail?.trim();
  const placement = upperLayerPlacementLine(context);
  const inner = innerLayerReference(context);
  const rules = layeredRules(garment, context);
  if (has('outwear')) {
    if (garment.wearStyle && garment.wearStyle !== 'open') {
      return styledOuterwearLine(garment, imageNo, garment.wearStyle, context);
    }
    return `Image ${imageNo}: ${detail ?? 'an outerwear piece'}. ${placement} Put this jacket or coat on over ${inner}. ${rules}`;
  }
  if (has('tops')) {
    return `Image ${imageNo}: ${detail ?? 'a top garment'}. ${placement} Layer this garment over ${inner}. ${rules}`;
  }
  return undefined;
}

/** 鞋的三种处理方式：本步选了鞋 / 整单选了袜子但没选鞋 / 其余保留模特照里的鞋。 */
type FootwearMode = 'selected' | 'barefoot' | 'keep';

/** 整单选了袜子，但没有自带鞋的品类（鞋 / 整套造型 / 整套搭配）时默认不穿鞋。 */
function socksWithoutShoesIn(garments: TestCase['garmentImages']): boolean {
  const has = (category: Category): boolean =>
    garments.some((garment) => garment.categories.includes(category));
  return has('socks') && !(has('shoes') || has('costume') || has('tops_and_bottoms'));
}

/**
 * 鞋的处理方式：本步选了鞋（或自带鞋的整套造型 / 整套搭配）按参考图替换；
 * 整单选了袜子但没选鞋时默认不穿鞋；其余情况保留模特照里的鞋。
 * 多步拆分时由 CaseOptions.socksWithoutShoes 带上完整选择的判断。
 */
function footwearModeOf(testCase: TestCase): FootwearMode {
  const has = (category: Category): boolean =>
    testCase.garmentImages.some((garment) => garment.categories.includes(category));
  if (has('shoes') || has('costume') || has('tops_and_bottoms')) return 'selected';
  return (testCase.options?.socksWithoutShoes ?? socksWithoutShoesIn(testCase.garmentImages))
    ? 'barefoot'
    : 'keep';
}

/** 鞋的最终约束：不穿鞋时明确脱鞋 / 保持不穿鞋；保留原鞋时明确不能换鞋。 */
function footwearLockLines(
  footwear: FootwearMode,
  options: { socksInStep: boolean; costumeOrSetSelected: boolean },
): string[] {
  if (footwear === 'barefoot') {
    return [
      options.socksInStep
        ? 'NO SHOES — HIGHEST PRIORITY. The person wears no shoes: remove the shoes shown in Image 1 completely — no part of them may remain — and do not draw, keep or add any shoes, sandals, slippers or other footwear. Keep the selected legwear visible on the feet.'
        : 'NO SHOES — HIGHEST PRIORITY. The person wears no shoes: keep the feet without shoes and do not draw, keep or add any shoes, sandals, slippers or other footwear.',
    ];
  }
  if (footwear === 'keep' && !options.costumeOrSetSelected) {
    return [
      'KEEP FOOTWEAR — the person keeps the shoes from Image 1 exactly as they are; do not remove, replace or restyle them.',
    ];
  }
  return [];
}

/** 袜类单品：连裤袜/丝袜穿在腿上，普通袜子穿在脚上。 */
function socksLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  detail: string | undefined,
  legwearLayer?: LegwearLayerContext,
  footwear: FootwearMode = 'keep',
): string {
  const attrs = garment.garmentAttributes;
  const length = attrs?.sockLength;
  const isTights = garment.subcategory === 'tights' || length === 'waist';
  const isLegLength =
    isTights ||
    garment.subcategory === 'stockings' ||
    garment.subcategory === 'knee-high-socks' ||
    length === 'knee' ||
    length === 'over-knee';
  // 同时选了鞋时，鞋由自己的参考图替换；选了袜子但没选鞋时不穿鞋，把原来的鞋脱掉。
  const keepRest = footwear === 'selected'
    ? 'Keep the rest of the outfit unchanged; the shoes are applied from their own reference image.'
    : footwear === 'barefoot'
      ? `${
          isTights
            ? 'Remove the shoes from Image 1: the person wears these tights on the feet, with no shoes.'
            : isLegLength
              ? 'Remove the shoes from Image 1: the person wears this legwear on the feet, with no shoes.'
              : 'Remove the shoes from Image 1: the person wears only these socks on bare feet, with no shoes.'
        } Keep the rest of the outfit unchanged.`
      : "Keep the person's shoes and the rest of the outfit unchanged.";
  let base: string;
  if (isTights) {
    base = `Image ${imageNo}: ${detail ?? 'tights'}. Put this legwear on the person's legs from the waist to the toes, matching their color, sheerness and details. ${keepRest}`;
  } else if (isLegLength) {
    base = `Image ${imageNo}: ${detail ?? 'stockings'}. Put this legwear on the person's legs, matching the length (where the top edge ends), color and details described above. ${keepRest}`;
  } else {
    base = `Image ${imageNo}: ${detail ?? 'socks'}. Put these socks on the person's feet, matching their color and details. ${keepRest}`;
  }
  if (!legwearLayer) return base;
  if (legwearLayer.position === 0) {
    return `${base} This is the inner legwear; Image ${legwearLayer.otherImageNo} is worn over it. Keep this legwear visible wherever Image ${legwearLayer.otherImageNo} does not cover it.`;
  }
  return `${base} This is the outer legwear: put it on over the inner legwear in Image ${legwearLayer.otherImageNo}; keep the inner legwear visible wherever the outer legwear does not cover it.`;
}

/** 整套造型是一整身 look，旧数据里残留的单件版型字段不能写进试衣提示词。 */
function garmentShapeAttributes(garment: TestCase['garmentImages'][number]): GarmentAttributes | undefined {
  if (!garment.categories.includes('costume')) return garment.garmentAttributes;
  const filtered = filterGarmentAttributesByCategory(garment.garmentAttributes, 'costume');
  return filtered && Object.keys(filtered).length > 0 ? filtered : undefined;
}

function accessoryPlacementLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  detail?: string,
): string {
  const product = detail ?? 'an accessory';
  const subcategory = garment.subcategory;
  const category = garment.categories[0];
  const kind = subcategory ?? category;
  const match = 'matching its color, material and size';

  if (kind === 'necklace' || kind === 'necklaces') {
    return `Image ${imageNo}: ${product}. Place this necklace around the neck, ${match}. Keep the person's clothing unchanged.`;
  }
  if (kind === 'earrings') {
    return `Image ${imageNo}: ${product}. Put these earrings on the ears, ${match}. Keep the person's face, hair and clothing unchanged.`;
  }
  if (kind === 'bracelet' || kind === 'bracelets') {
    return `Image ${imageNo}: ${product}. Wear this bracelet around the wrist, ${match}. Keep the person's clothing and hands otherwise unchanged.`;
  }
  if (kind === 'ring' || kind === 'rings') {
    return `Image ${imageNo}: ${product}. Put this ring on a finger, ${match}. Keep the person's clothing and hands otherwise unchanged.`;
  }
  if (kind === 'brooch' || kind === 'brooches') {
    return `Image ${imageNo}: ${product}. Pin this brooch onto the garment at the position shown in its reference image, ${match}. Do not wear it as a necklace and do not move the clothing.`;
  }
  if (kind === 'hairband') {
    return `Image ${imageNo}: ${product}. Place this headband across the top of the head as shown, ${match}. Keep the hairstyle and clothing unchanged; you may adjust only the hair touching the headband.`;
  }
  if (kind === 'hair-clip') {
    return `Image ${imageNo}: ${product}. This hair clip must be clipped into the hair on the same side as its reference image, ${match}. Keep the hairstyle and clothing unchanged; you may part only the hair needed to show the clip.`;
  }
  if (kind === 'hair-tie') {
    return `Image ${imageNo}: ${product}. Wrap this hair tie around the base of the ponytail or bun shown in its reference image, ${match}. Keep the hairstyle and clothing unchanged; do not restyle the hair.`;
  }
  return `Image ${imageNo}: ${product}. Put this hair accessory on the head or in the hair at the position shown in its reference image, ${match}. Keep the person's face, hairstyle and clothing unchanged.`;
}

function describeGarmentBase(
  garment: TestCase['garmentImages'][number],
  index: number,
  layer?: UpperLayerContext,
  legwearLayer?: LegwearLayerContext,
  footwear: FootwearMode = 'keep',
  separateAccessoriesSelected = false,
  wigSelected = false,
): string {
  const imageNo = index + 2; // image 1 is the person
  const categories = garment.categories;
  const has = (category: string): boolean => categories.includes(category as never);
  // detail 由衣柜细分和颜色生成，例如 "a navy dress"；直接替代泛称，避免提示词重复。
  const detail = garment.detail?.trim();

  // 整套造型包含衣服、鞋袜、帽子、首饰、围巾、领带和假发：整身替换，发型也跟着整套走。
  if (has('costume')) {
    const keepAccessories = separateAccessoriesSelected
      ? ' Keep any bag or glasses that are applied from their own reference images.'
      : '';
    // 另选了独立假发时，整套造型只替换衣服等非头发部分，头发由假发参考图替换。
    if (wigSelected) {
      return `Image ${imageNo}: ${detail ?? 'a costume'}. Replace the person's outfit with this costume — clothing, footwear, socks, headwear, jewelry, scarf, tie and the non-hair parts of the look in its reference image. Keep the person's body natural and unchanged. Do not take the hairstyle or hair colour from this costume reference: the separate wig replaces the hair. Keep every non-hair part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or jewelry.${keepAccessories} The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1. If the reference photo happens to show a person, take only the costume from it and never copy their head, hands, body, skin or bare legs. Any leg accessories in its reference image (garters, leg rings, thigh straps, anklets, leg chains) are part of the costume: wear them on the person's legs at the same height, without copying bare legs or skin.`;
    }
    return `Image ${imageNo}: ${detail ?? 'a costume'}. Replace the person's outfit and hair with this costume — clothing, footwear, socks, headwear, jewelry, scarf, tie and the wig/hairstyle shown in its reference image. Keep the person's body natural and unchanged. Keep every part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or hair.${keepAccessories} The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1. If the reference photo happens to show a person, take only the costume from it and never copy their head, hands, body, skin or bare legs. Any leg accessories in its reference image (garters, leg rings, thigh straps, anklets, leg chains) are part of the costume: wear them on the person's legs at the same height, without copying bare legs or skin.`;
  }
  // 独立假发：整顶替换人物原发型；参考图可能只有假发在支架/头模上，只取假发。
  if (has('wigs')) {
    return `Image ${imageNo}: ${detail ?? 'a wig'}. Replace the person's original hairstyle completely with this wig — remove all original hair, including the old hairline, fringe, ponytail or bun, and keep only the wig shown in its reference image with the same colour, length, cut, bangs, parting, curls, ponytail or bun, fibre and volume. Keep the person's face, facial features, skin, expression and clothing unchanged. The wig reference photo may show only the wig on a stand, a mannequin head or laid flat: take only the wig and never add the stand, mannequin head or face. This wig wins over any other instruction to keep the hairstyle or hair unchanged.`;
  }
  if (has('dresses')) {
    // 同时选了鞋时，鞋由自己的参考图应用；选了袜子但没选鞋时不穿鞋，不能再要求保留原来的鞋。
    const keepLegs = footwear === 'selected'
      ? "keeping the person's legs visible and natural; the shoes are applied separately from their own reference image"
      : footwear === 'barefoot'
        ? "keeping the person's legs visible and natural; the person wears no shoes"
        : "keeping the person's legs and footwear visible and natural";
    return `Image ${imageNo}: ${detail ?? 'a dress'}. Replace the person's entire outfit with this dress, ${keepLegs}.`;
  }
  if (has('tops') && (has('bottoms') || has('shoes'))) {
    const items = ['top', 'bottom', 'shoes'].filter((item) => (item === 'top' ? has('tops') : item === 'bottom' ? has('bottoms') : has('shoes')));
    const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
    return `Image ${imageNo}: a set of items. Dress the person in every item shown in this image (${items.join(', ')}), matching each item's ${phrase}.`;
  }
  // 已有内层上装/外套时，外层必须叠在内层之上，不能再说「替换上衣」。
  if (layer) {
    const layered = layeredGarmentLine(garment, imageNo, layer);
    if (layered) return layered;
  }
  if (has('outwear')) {
    if (garment.wearStyle && garment.wearStyle !== 'open') {
      return styledOuterwearLine(garment, imageNo, garment.wearStyle);
    }
    return `Image ${imageNo}: ${detail ?? 'an outerwear piece'}. Put this jacket or coat over the person's existing top, keeping the top underneath visible.`;
  }
  if (has('tops')) {
    const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
    return `Image ${imageNo}: ${detail ?? 'a top garment'}. Replace the person's top with this garment, matching its ${phrase}.`;
  }
  if (has('bottoms')) {
    const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
    return `Image ${imageNo}: ${detail ?? 'a bottom garment'}. Replace the person's trousers or skirt with this garment, matching its ${phrase}.`;
  }
  if (has('shoes')) {
    return `Image ${imageNo}: ${detail ?? 'shoes'}. Replace the person's footwear with these shoes, matching their color and details.`;
  }
  if (has('hats')) {
    return `Image ${imageNo}: ${detail ?? 'a hat'}. Put this hat on the person's head, matching its color, shape and details. Keep the person's face, hair and clothing unchanged.`;
  }
  if (has('glasses')) {
    return `Image ${imageNo}: ${detail ?? 'glasses'}. Put these glasses on the person's face over the eyes, matching their shape and color. Keep the person's face, expression and clothing unchanged.`;
  }
  if (
    has('necklaces') ||
    has('earrings') ||
    has('bracelets') ||
    has('rings') ||
    has('brooches') ||
    has('hair-accessories')
  ) {
    return accessoryPlacementLine(garment, imageNo, detail);
  }
  if (has('scarves')) {
    return scarfWearLine(garment, imageNo, detail);
  }
  if (has('ties')) {
    return tieWearLine(garment, imageNo, detail);
  }
  if (has('bags')) {
    if (garment.carryStyle) return bagCarryLine(imageNo, detail, garment.carryStyle);
    return `Image ${imageNo}: ${detail ?? 'a bag'}. Have the person carry this bag naturally (on the shoulder, across the body or in hand as the pose allows), matching its color, shape and details. Do not change the pose, clothing or hands otherwise.`;
  }
  if (has('socks')) {
    return socksLine(garment, imageNo, detail, legwearLayer, footwear);
  }
  return `Image ${imageNo}: ${detail ?? 'an item to wear'}. Put this item on the person, matching its color, pattern and details. Keep the person's other clothing unchanged.`;
}

/**
 * 锁脸后缀：只要生成图里有真人，就把它放在提示词的最末尾。模型对末尾的指令更敏感，
 * 短而直接的 “保持这些、不要美化” 比前文一长串逐项约束更容易被执行。
 * imageNo 指向身份参考图：试衣带原始全身照时指向原图，其余情况是 Image 1。
 */
export function faceIdentitySuffix(imageNo = 1): string {
  return `Keep the person's face, facial structure, freckles, moles, skin texture, age, expression and hairstyle exactly as in Image ${imageNo}. Do not beautify, smooth, slim, or restyle them; the face must stay unambiguously the same person.`;
}

export const FACE_IDENTITY_SUFFIX = faceIdentitySuffix(1);

/**
 * 自定义姿势带表情描述时用：脸和身份锁定，但表情按动作指令来。
 * 内置预设仍用 FACE_IDENTITY_SUFFIX，保持原来的「表情也照原图」。
 */
export function faceIdentitySuffixForExpression(imageNo = 1): string {
  return `Keep the person's face, facial structure, freckles, moles, skin texture, age and hairstyle exactly as in Image ${imageNo}. Do not beautify, smooth, slim, or restyle them; the face must stay unambiguously the same person. The only exception is facial expression: apply the facial expression described in the pose instruction above; if no expression is described, keep the expression from Image ${imageNo}.`;
}

/** 整套造型自带假发/发型时用：只锁脸和五官，发型发色跟随整套参考图。 */
export function faceIdentitySuffixForCostume(imageNo = 1): string {
  return `Keep the person's face, facial structure, freckles, moles, skin texture, age and expression exactly as in Image ${imageNo}. Do not beautify, smooth, slim, or restyle the face; the face must stay unambiguously the same person. Hairstyle and hair colour follow the costume reference image, not Image ${imageNo}.`;
}

/** 选了独立假发时用：只锁脸和五官，原发型完全由假发参考图替换。 */
export function faceIdentitySuffixForWig(imageNo = 1): string {
  return `Keep the person's face, facial structure, freckles, moles, skin texture, age and expression exactly as in Image ${imageNo}. Do not beautify, smooth, slim, or restyle the face; the face must stay unambiguously the same person. Replace the person's original hairstyle completely with the wig from its reference image: hairstyle and hair colour follow the wig reference image, not Image ${imageNo}.`;
}

/**
 * 带身份参考图时用：五官/身份按身份参考图，表情、视线、头部角度按 Image 1；
 * 明确禁止从身份参考图取姿势、头部角度、表情、身体和构图，否则模型会把原图全身姿势一起搬过来。
 * headshot 为 true 时身份参考图只有头和肩：只取五官，发型也按 Image 1（整套造型按整套参考图，独立假发按假发参考图）。
 */
export function faceIdentitySuffixForReference(
  imageNo: number,
  options: { costume?: boolean; wig?: boolean; headshot?: boolean } = {},
): string {
  const { costume = false, wig = false, headshot = false } = options;
  const hairChanged = costume || wig;
  const features = headshot
    ? 'facial features — face shape, facial structure, freckles, moles, skin texture and age —'
    : hairChanged
      ? 'face, facial structure, freckles, moles, skin texture and age'
      : 'face, facial structure, freckles, moles, skin texture, age and hairstyle';
  const hair = wig
    ? ` Hairstyle and hair colour follow the wig reference image, not Image ${imageNo}.`
    : costume
      ? ` Hairstyle and hair colour follow the costume reference image, not Image ${imageNo}.`
      : headshot
        ? ' Keep the hairstyle and hair colour from Image 1.'
        : '';
  return `Keep the person's ${features} exactly as in Image ${imageNo}; keep the expression, gaze and head angle from Image 1.${hair} Do not beautify, smooth, slim, or restyle the face; the face must stay unambiguously the same person. Use Image ${imageNo} only for those facial features; never take its pose, head angle, gaze, expression, body, limbs, framing, lighting or background.`;
}

/** 身份参考图已裁成头肩照时的锁脸后缀。 */
export function faceIdentitySuffixForHeadshot(imageNo: number, costume = false, wig = false): string {
  return faceIdentitySuffixForReference(imageNo, { costume, headshot: true, wig });
}

/** 体型锁定：姿势和衣服可以换，骨架和比例必须来自原图。姿势生成和试衣共用同一份措辞。 */
export function bodyLockLine(imageNo = 1): string {
  return `Keep the same real body: same height, shoulder width, waist, hips, leg length and body proportions as in Image ${imageNo}. Do not slim the body, lengthen the legs, or make the figure more idealized.`;
}

export const BODY_LOCK_LINE = bodyLockLine(1);

/**
 * 试衣是换装不是换脸：先把头和脸划成只读区域，避免模型在重画整身衣服时把脸一起重画。
 * 姿势生成只有一处身份约束，这里只用于试衣提示词。
 */
export const TRYON_EDIT_SCOPE_LINE =
  "This is a clothing edit, not a face edit: treat the person's head, face and hair as a locked, read-only region. Do not redraw, reshape, beautify or restyle the face while fitting the garments.";

/** 整套造型的试衣范围：头发不锁，假发/发型是整套造型的一部分。 */
export const TRYON_EDIT_SCOPE_COSTUME_LINE =
  "This is a clothing edit, not a face edit: treat the person's face as a locked, read-only region. Do not redraw, reshape, beautify or restyle the face while fitting the costume; the costume's wig or hairstyle is part of the costume and comes from its reference image.";

/** 独立假发的试衣范围：脸锁，原发型不锁，发型完全由假发参考图替换。 */
export const TRYON_EDIT_SCOPE_WIG_LINE =
  "This is a clothing and hair edit, not a face edit: treat the person's face as a locked, read-only region. Do not redraw, reshape, beautify or restyle the face; the person's original hairstyle is not locked and is replaced completely by the wig from its reference image.";

/** 选了假发时放在提示词里，压过帽子/发饰/整套造型行里「保持发型不变」或「发型随整套参考图」的说法。 */
export const WIG_HAIR_PRIORITY_LINE =
  "HAIR PRIORITY — the wig from its reference image replaces the person's original hairstyle completely. Where any instruction says to keep the hairstyle or hair unchanged, or to take the hairstyle or hair from a costume reference image, the wig reference wins for the hair.";

/** 整套造型参考图是无人穿着的整套单品图（没有头、手和身体）：手臂和双手只来自 Image 1，不能被裙摆/荷叶边/袖子/披风盖住或吞掉。 */
export const TRYON_COSTUME_HANDS_LINE =
  "Hands and arms come from Image 1 only: the costume reference photo shows the outfit on its own, with no person, head, hands or body — take only the costume from it. Keep both arms, wrists, hands and fingers in the same positions as in Image 1, fully visible and separate from the costume: where a hand is visible in Image 1, it must stay fully visible in the result with a natural wrist and all five fingers. Draw the costume's skirt, hem, ruffles, tiers, sleeves, cuffs, cape, wings and other parts around the hands — never over them: never cover, hide, crop, clip, shorten, duplicate or merge the hands or fingers into the fabric, and never let an arm end in a ruffle, hem, cuff or sleeve without the hand visible.";

/** 全身照里脸很小，明确要求逐项复制而不是生成一张通用脸。 */
export const TRYON_SMALL_FACE_LINE =
  'The face is small in a full-body shot: copy every facial feature faithfully instead of inventing a generic face.';

/** 带身份参考图时：五官从身份参考图复制，但头部角度、视线和姿势仍按 Image 1。 */
export function tryonSmallFaceLine(identityImageNo?: number): string {
  if (identityImageNo === undefined) return TRYON_SMALL_FACE_LINE;
  return `The face is small in a full-body shot: copy every facial feature faithfully from Image ${identityImageNo} instead of inventing a generic face, while keeping the head angle, gaze and pose from Image 1.`;
}

/** 试衣时衣服按描述上身：带版型属性以属性为准，没有属性时按参考图；身体不为了迁就衣服而改变。 */
export const TRYON_FIT_LINES = [
  'Fit every garment as its description states it: its width, length, cut, sleeve length, and where the hem and cuffs sit on the body. Where the GARMENT FIT AND SHAPE section, the ADDITIONAL SHAPE REQUIREMENTS section or a garment line gives a fit or shape description, that description is authoritative and overrides the reference photo; otherwise match the reference photo exactly. Do not slim, shorten, lengthen, crop, tuck in, blouse, flare or restyle a garment beyond its described shape to make it look more flattering or to make it fit better.',
  'Keep shoulder seams at the natural shoulder unless a garment is explicitly described as oversized or dropped-shoulder. A loose or oversized garment must keep visible excess fabric and natural folds; a slim garment stays slim without altering the person. Preserve natural wrinkles and imperfect drape, and use each garment\'s described shape, or the reference photo\'s own proportions when none is given, rather than a generic ideal silhouette.',
  'Clothing conforms to this unchanged body; never change the body to make a garment look better or to make it fit. If the described garment fits loosely or tightly, show that on the body as it is.',
];

/**
 * 有版型蓝图时的合身约束：形状来自蓝图面板轮廓；布面的自然褶皱、堆积和垂坠
 * 不算改剪裁，必须保留（否则模型会把蓝图当目标把衣服画平）。
 */
export const TRYON_BLUEPRINT_FIT_LINES = [
  'Fit each garment that has a blueprint image to the silhouette in its blueprint image: the same width, length, shoulder seam position, sleeve length, and hem and cuff landing shown there. Fit each pair of shoes that has a blueprint image to the side-view outline in its blueprint image: the same toe shape, sole thickness, heel height and boot shaft height, standing flat on the ground. Do not shorten, lengthen, crop, flare or change that overall cut to make it look more flattering. Natural gathering, folds, wrinkles and the weight of the cloth are not a change of cut: keep them. The blueprint outline, not the garment photo and not the usual length for this garment type, decides how long each garment is: if the outline is unusually long for the garment (for example a hoodie whose hem reaches mid-calf), draw it that full length and never shorten it to a standard hip-length or knee-length version. Items without a blueprint image (accessories such as scarves and ties, and legwear) have no blueprint to follow: use their own text size and shape requirements instead.',
  'Keep shoulder seams at the natural shoulder unless a garment is explicitly described as oversized or dropped-shoulder. A loose or oversized garment must keep visible excess fabric and natural folds; a slim garment stays slim without altering the person. Preserve natural wrinkles and imperfect drape, and use each garment\'s described shape rather than a generic ideal silhouette.',
  'Clothing conforms to this unchanged body; never change the body to make a garment look better or to make it fit. If the described garment fits loosely or tightly, show that on the body as it is.',
];

export function buildRelayPrompt(testCase: TestCase, shape?: RelayShapeContext): string {
  const layout = buildRelayImageLayout(testCase, shape ? shape.panels.map((panel) => panel.garmentIndex) : []);
  const carryExceptions = collectCarryExceptions(testCase.garmentImages);
  const carryBlock = renderCarryExceptions(carryExceptions);
  const poseAuthorityNote = carryExceptions.length > 0
    ? ', except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS'
    : '';
  // 上装/外套按数组顺序从内到外排列（buildTryonCase 已按层排序）；后面的每一层都叠在上一层之上。
  const upperIndices = testCase.garmentImages
    .map((garment, index) => ({ garment, index }))
    .filter(({ garment }) => garment.categories.includes('tops') || garment.categories.includes('outwear'))
    .map(({ index }) => index);
  const layerByIndex = new Map<number, UpperLayerContext>();
  for (let position = 1; position < upperIndices.length; position += 1) {
    const current = upperIndices[position]!;
    const inner = upperIndices[position - 1]!;
    const outer = upperIndices[position + 1];
    layerByIndex.set(current, {
      position,
      total: upperIndices.length,
      innerImageNo: inner + 2,
      innerImageNos: upperIndices.slice(0, position).map((index) => index + 2),
      ...(outer !== undefined ? { outerImageNo: outer + 2 } : {}),
      innerVisibleParts: testCase.garmentImages[inner]!.garmentAttributes?.visibleParts,
    });
  }
  // 袜类叠穿按数组顺序从内到外排列（buildTryonCase 已按筒长排序）；两件时互相引用图片编号。
  const sockIndices = testCase.garmentImages
    .map((garment, index) => ({ garment, index }))
    .filter(({ garment }) => garment.categories.includes('socks'))
    .map(({ index }) => index);
  const legwearByIndex = new Map<number, LegwearLayerContext>();
  if (sockIndices.length >= 2) {
    sockIndices.forEach((index, position) => {
      const other = position === 0 ? sockIndices[1]! : sockIndices[0]!;
      legwearByIndex.set(index, {
        position,
        total: sockIndices.length,
        otherImageNo: other + 2,
      });
    });
  }
  // 鞋的处理：本步有鞋按参考图替换；整单选了袜子但没选鞋时不穿鞋；其余保留模特照里的鞋。
  const footwear = footwearModeOf(testCase);
  const barefoot = footwear === 'barefoot';
  const socksSelected = testCase.garmentImages.some((garment) => garment.categories.includes('socks'));
  const costumeSelected = testCase.garmentImages.some((garment) => garment.categories.includes('costume'));
  const wigSelected = testCase.garmentImages.some((garment) => garment.categories.includes('wigs'));
  const hairChanged = costumeSelected || wigSelected;
  const hairReferenceLabel = wigSelected ? 'wig' : 'costume';
  const wholeSetSelected = testCase.garmentImages.some((garment) => garment.categories.includes('tops_and_bottoms'));
  // 整套造型会和包、眼镜同选；这两条由各自参考图应用，整套造型行不能说把配饰全部替换掉。
  const separateAccessoriesSelected = testCase.garmentImages.some(
    (garment) => garment.categories.includes('bags') || garment.categories.includes('glasses'),
  );
  const garments = testCase.garmentImages.map((garment, index) =>
    describeGarmentBase(
      garment,
      index,
      layerByIndex.get(index),
      legwearByIndex.get(index),
      footwear,
      separateAccessoriesSelected,
      wigSelected,
    ),
  );
  // 有蓝图时：形状目标来自每件蓝图图的红色虚线轮廓（纯标注，不含布料外观），
  // 颜色、面料、纹理和自然褶皱仍来自单品照 + 属性文字。没有蓝图时保留旧的纯文字版型区块。
  const blueprintBlock = shape && shape.panels.length > 0
    ? (() => {
        const blueprintNos = shape.panels.map((panel) => panel.imageNo);
        const listText = blueprintNos.length === 1
          ? `Image ${blueprintNos[0]} is a target-silhouette line diagram`
          : `Images ${blueprintNos.join(', ')} are target-silhouette line diagrams`;
        return [
          'SHAPE BLUEPRINTS — GEOMETRY SOURCE, OUTLINE ONLY.',
          'LENGTH AND SILHOUETTE OVERRIDE — HIGHEST PRIORITY FOR SHAPE. The blueprint outline is authoritative even when it is longer, shorter or wider than the garment photo or than a normal garment of that type. A deliberately long shape — for example a hoodie with its hem at mid-calf — must be drawn at exactly that length; never revert to the photo\'s proportions or to the typical category length. For shoes, the heel height and boot shaft height in the outline are authoritative even when they differ from the shoe photo or from a typical shoe of that type.',
          `${listText}, one per garment listed below. Each one is a flat annotation drawing with a red dashed outline. For clothing, it shows light-grey body landmarks plus the garment's target width, length, shoulder seam position, sleeve length and where the hem and cuffs land. For shoes, it is a side view next to a light-grey leg and ground guide, marking the toe shape, sole thickness, heel height and boot shaft height. Each has no fabric, no texture, no shading, no folds and no colour; it shows a shape target, not how the garment looks.`,
          'Treat each blueprint image only as a geometry reference: take the outline proportions (for clothing: width, length, shoulder seam, sleeve length, hem and cuff landing; for shoes: toe shape, sole thickness, heel height and boot shaft height) from that garment\'s blueprint, and nothing else. Never copy or imitate its flat outline-only look, its white background, the body diagram, guide lines or any text (for shoes, the leg and ground guides only show where the shoe sits). Render each garment as real three-dimensional cloth, or as real footwear for shoes: its fabric, weave or knit, thickness, surface texture, natural wrinkles and folds come from that garment\'s own photo and its drape and fit description, not from the blueprint.',
          'For each pair below, draw the garment from its garment photo with the outline shown in its blueprint image. Use the garment\'s own photo for colour, pattern, surface texture, fabric, natural folds and design details; its overall cut, and above all its length, follows its blueprint, not what the photo appears to show and not the usual length for this type of garment. For a pair of shoes, follow the blueprint for toe shape, sole thickness, heel height and boot shaft height.',
          ...shape.panels.flatMap((panel) => {
            const garment = testCase.garmentImages[panel.garmentIndex];
            if (!garment) return [];
            const detail = garment.detail?.trim() || 'this garment';
            const summary = describeGarmentAttributesEn(garmentShapeAttributes(garment));
            return [`- Image ${panel.imageNo} is the outline guide for Image ${panel.garmentImageNo} (${detail})${summary ? `: ${summary}` : ''}.`];
          }),
        ];
      })()
    : [];
  const shapeEntries = testCase.garmentImages.flatMap((garment, index) => {
    const shapeAttributes = garmentShapeAttributes(garment);
    const instructions = describeGarmentShapeInstructionsEn(shapeAttributes);
    const adjustment = describeFitAdjustmentOverrideEn(garment.fitAdjustmentOverrides);
    if (instructions.length === 0 && !adjustment) return [];
    const detail = garment.detail?.trim() || 'this garment';
    const override = describeSilhouetteOverrideEn(shapeAttributes);
    const parts = [...instructions, ...(override ? [override] : []), ...(adjustment ? [adjustment] : [])];
    return [
      {
        garmentIndex: index,
        line: `- Image ${index + 2} (${detail}): ${parts.join(' ')}`,
      },
    ];
  });
  // 有蓝图时只把有蓝图单品的形状要求归到「蓝图里画出的属性」，配饰/袜类等没有蓝图的单品单列文字区块。
  const blueprintIndexes = new Set(shape?.panels.map((panel) => panel.garmentIndex) ?? []);
  const blueprintShapeLines = shapeEntries
    .filter((entry) => blueprintIndexes.has(entry.garmentIndex))
    .map((entry) => entry.line);
  const textOnlyShapeLines = shapeEntries
    .filter((entry) => !blueprintIndexes.has(entry.garmentIndex))
    .map((entry) => entry.line);
  const shapeBlock =
    blueprintBlock.length > 0
      ? [
          ...blueprintBlock,
          ...(blueprintShapeLines.length > 0
            ? [
                'GARMENT SHAPE AND DRAPE — the same attributes drawn in the blueprint, spelled out (fabric behaviour and natural folds included):',
                ...blueprintShapeLines,
              ]
            : []),
          ...(textOnlyShapeLines.length > 0
            ? [
                'ADDITIONAL SHAPE REQUIREMENTS — text-only, for items without a blueprint. These override the width, length and proportions visible in their reference photos:',
                ...textOnlyShapeLines,
              ]
            : []),
        ]
      : shapeEntries.length > 0
        ? [
            'GARMENT FIT AND SHAPE — HIGHEST PRIORITY. These requirements override the width, cut and length visible in the garment reference photos:',
            ...shapeEntries.map((entry) => entry.line),
            "Draw every listed garment on the person with exactly this shape, even where its reference photo shows a different cut; do not keep the reference photo's proportions for these garments.",
          ]
        : [];

  const layeringLock = upperIndices.length >= 2
    ? (() => {
        const layerOrder = upperIndices
          .map((index, position) => {
            const role =
              position === 0
                ? upperIndices.length === 2 ? 'inner' : 'innermost'
                : position === upperIndices.length - 1
                  ? upperIndices.length === 2 ? 'outer' : 'outermost'
                  : 'middle';
            return `Image ${index + 2} (${role})`;
          })
          .join(' → ');
        const outermostImageNo = upperIndices[upperIndices.length - 1]! + 2;
        return [
          `UPPER-BODY LAYERING LOCK — HIGHEST PRIORITY. Wear all ${upperIndices.length} upper-body layers together, from innermost to outermost: ${layerOrder}.`,
          `Every one of these upper-body garments must appear on the person. Do not omit, replace, swap, merge or flatten any layer. Image ${outermostImageNo} must be worn over the inner layers; no inner layer may be drawn outside it.`,
          'If an outer layer is closed, inner layers may be hidden except where they naturally peek out at the collar, cuffs or hem; they are still worn underneath.',
        ];
      })()
    : [];

  const legwearLock = sockIndices.length >= 2
    ? (() => {
        const order = sockIndices
          .map((index, position) => {
            const role = position === 0
              ? sockIndices.length === 2 ? 'inner' : 'innermost'
              : position === sockIndices.length - 1
                ? sockIndices.length === 2 ? 'outer' : 'outermost'
                : 'middle';
            return `Image ${index + 2} (${role})`;
          })
          .join(' → ');
        const innermostImageNo = sockIndices[0]! + 2;
        const outermostImageNo = sockIndices[sockIndices.length - 1]! + 2;
        return [
          `LEGWEAR LAYERING LOCK — HIGHEST PRIORITY. Wear all ${sockIndices.length} legwear items together, from inner to outer: ${order}.`,
          `Every legwear item must appear on the person. Do not omit, replace, swap or merge them into one garment. Image ${outermostImageNo} is worn over Image ${innermostImageNo}; keep the inner legwear visible wherever the outer legwear does not cover it (for example sheer tights above short socks). ${barefoot ? 'Do not put shoes on: the person wears only this legwear on the feet, with no shoes.' : "Put the person's shoes on over all legwear."}`,
        ];
      })()
    : [];

  const preservePrompt = testCase.options?.preservePrompt?.trim() ?? '';
  // 选中的姿势不是原图时，最后一张是同一人的原始全身照（竖图裁成头肩照），只用来锁五官；
  // 服装图编号不变。整张原图会把原图姿势一起带进结果，所以只取五官、不取身体和姿势。
  const identityImageNo = layout.identityImageNo;
  const identityHeadshot = Boolean(testCase.options?.identityHeadshot);
  const garmentRange =
    testCase.garmentImages.length === 1
      ? 'Image 2 is a garment reference photo'
      : `Images 2-${testCase.garmentImages.length + 1} are garment reference photos`;
  const blueprintImageNos = shape ? shape.panels.map((panel) => panel.imageNo) : [];
  const blueprintSentence = blueprintImageNos.length === 0
    ? ''
    : blueprintImageNos.length === 1
      ? `Image ${blueprintImageNos[0]} is a shape blueprint, not a garment.`
      : `Images ${blueprintImageNos.join(', ')} are shape blueprints, not garments.`;
  const identityIntro = identityImageNo
    ? identityHeadshot
      ? `${blueprintSentence ? 'The last image' : 'the last image'} (Image ${identityImageNo}) is a head-and-shoulders crop of the original photo of the same person, supplied as a facial-features reference only — not as a source for pose, head angle, gaze, expression, body, scene or outfit.`
      : `${blueprintSentence ? 'The last image' : 'the last image'} (Image ${identityImageNo}) is the original photo of the same person and is used only as an identity reference, not as a second scene, pose or outfit.`
    : '';
  const introLine = identityImageNo
    ? `You are editing a fashion photo. Image 1 is the person in the chosen pose and the only source for the scene, background, lighting, camera angle, framing, head angle, gaze, expression and pose${poseAuthorityNote}; ${garmentRange};${blueprintSentence ? ` ${blueprintSentence}` : ''} ${identityIntro}`
    : `You are editing a fashion photo. Image 1 is the person and the only source for the scene, background, lighting, camera angle, framing and pose${poseAuthorityNote}; ${blueprintSentence ? `${garmentRange}; ${blueprintSentence}` : 'the other images are garment reference photos.'}`;
  const footwearLock = footwearLockLines(footwear, {
    socksInStep: socksSelected,
    costumeOrSetSelected: costumeSelected || wholeSetSelected,
  });
  const identityBlock = identityImageNo
    ? [
        identityHeadshot
          ? `Image ${identityImageNo} is a head-and-shoulders crop of the original photo of the same person, supplied as a facial-features reference only. Copy only the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone — from Image ${identityImageNo}. Never take its head angle, gaze, expression, hairstyle, body, pose, limb positions, framing, lighting or background.`
          : `Image ${identityImageNo} is the original photo of the same person, supplied as the identity reference. Copy only the person's facial identity — ${
              hairChanged
                ? 'the face, facial structure, skin tone and skin texture'
                : 'the face, facial structure, hairline, hairstyle, skin tone and skin texture'
            } — from Image ${identityImageNo}. Never take its head angle, gaze, expression, body, pose, limb positions, clothing, framing, lighting or background.`,
        ...(hairChanged
          ? [`Do not copy the hairstyle or hair colour from Image ${identityImageNo}: the hairstyle, hair colour and any wig come from the ${hairReferenceLabel} reference image.`]
          : []),
        `Keep the head angle, gaze, expression and body pose of Image 1; only the facial features come from Image ${identityImageNo}. If matching the facial features from Image ${identityImageNo} conflicts with Image 1's pose, head angle, gaze or limb positions, keep Image 1's pose and approximate the facial features — never change the pose, head angle, gaze or limb positions to match Image ${identityImageNo}.`,
      ]
    : [];
  const faceSuffix = identityImageNo
    ? faceIdentitySuffixForReference(identityImageNo, { costume: costumeSelected, wig: wigSelected, headshot: identityHeadshot })
    : wigSelected
      ? faceIdentitySuffixForWig(1)
      : costumeSelected
        ? faceIdentitySuffixForCostume(1)
        : faceIdentitySuffix(1);
  const bodyLine = identityImageNo
    ? identityHeadshot
      ? `${bodyLockLine(1)} Image ${identityImageNo} is not a body reference; never take body proportions, pose, background, framing or lighting from it.`
      : `${bodyLockLine(identityImageNo)} Use Image ${identityImageNo} only for body proportions; never take its pose, background, framing or lighting.`
    : bodyLockLine(1);
  const faceLine = faceSuffix;
  const sceneLock = [
    'SCENE AND POSE LOCK — HIGHEST PRIORITY.',
    `Image 1 is the only source for the background, setting, lighting, camera angle, framing, head angle, gaze, expression and pose; keep all of them exactly as in Image 1${poseAuthorityNote}.`,
    ...(identityImageNo
      ? [identityHeadshot
          ? `Image ${identityImageNo} supplies only facial features; never copy, blend, extend or infer its pose, head angle, gaze, expression, body, limbs, framing, lighting or background.`
          : `Image ${identityImageNo} supplies only facial identity and body proportions; never copy, blend, extend or infer its pose, head angle, gaze, expression, framing, lighting or background.`]
      : []),
    `No other image may supply, blend or replace the background, setting or lighting. If any instruction or reference conflicts, Image 1 wins for the scene, pose, head angle, gaze, expression, framing and lighting${poseAuthorityNote}.${carryExceptions.length > 0 ? ' No other instruction, preference or reference may extend or replace that adjustment.' : ''}`,
  ].join(' ');

  return [
    introLine,
    ...(wigSelected
      ? [TRYON_EDIT_SCOPE_WIG_LINE, WIG_HAIR_PRIORITY_LINE]
      : costumeSelected ? [TRYON_EDIT_SCOPE_COSTUME_LINE] : [TRYON_EDIT_SCOPE_LINE]),
    `Keep the same pose, viewing angle, head angle, gaze, expression, hands, feet and background as Image 1${poseAuthorityNote}${barefoot ? ', except that the shoes from Image 1 are removed as described below' : ''}.`,
    ...identityBlock,
    'Make it look like an unedited real photo straight out of a camera, not AI-generated: natural skin with visible pores, fine texture and small imperfections, slight natural asymmetry, individual hair strands.',
    'No beauty filter, no airbrushed or plastic or waxy skin, no glowing complexion, no over-sharpening, no HDR, no oversaturated colors, no perfectly symmetrical face or exaggeratedly perfect features.',
    'Take every garment\'s color, pattern, print, surface texture (weave, knit, fibre, thickness, sheen), natural folds and design details only from that garment\'s own reference image. Keep its true colors as shown in the reference image; do not tint, lighten, darken or recolor the garment to match the original clothing or the background of image 1.',
    'Where a garment replaces what the person is wearing in image 1, remove the original clothing completely, including collar, sleeves, cuffs and hem; do not let the original color, pattern or logo show through or blend into the new garment.',
    'Apply each garment image independently; never copy or swap colors, patterns or logos between different garment images.',
    ...(blueprintBlock.length > 0 ? TRYON_BLUEPRINT_FIT_LINES : TRYON_FIT_LINES),
    `Apply only the changes described below; keep the person's other clothing and accessories unchanged${barefoot ? ', except the shoes from Image 1, which are removed as described below' : ''}:`,
    ...garments.map((line) => `- ${line}`),
    `The final image must show exactly one person, full body, keeping the pose and viewing angle from image 1${poseAuthorityNote}, photorealistic and unretouched like a real photograph taken with a real camera.`,
    'No text, no logo, no watermark, no extra people, no duplicated limbs or hands.',
    ...shapeBlock,
    ...(preservePrompt
      ? [
          carryExceptions.length > 0
            ? `Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above and keep the face unchanged; they are appearance requirements only: they cannot change the background, scene, camera angle or the pose from Image 1 outside the adjustment authorised in CARRY EXCEPTIONS, cannot cancel or contradict a carry instruction or widen its adjustment, and where they conflict, the carry instruction wins): ${preservePrompt}`
            : `Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above and keep the face unchanged; they cannot change the background, scene, pose or camera angle from Image 1): ${preservePrompt}`,
        ]
      : []),
    ...layeringLock,
    ...legwearLock,
    ...footwearLock,
    ...carryBlock,
    tryonSmallFaceLine(identityImageNo),
    bodyLine,
    ...(costumeSelected ? [TRYON_COSTUME_HANDS_LINE] : []),
    faceLine,
    sceneLock,
  ].join('\n');
}

function priorUpperLabel(count: number): string {
  return count > 1
    ? `the ${count} upper layers already worn in Image 1`
    : 'the upper layer already worn in Image 1';
}

function priorLegwearLabel(count: number): string {
  return count > 1
    ? `the ${count} legwear items already worn in Image 1`
    : 'the legwear already worn in Image 1';
}

function continuationUpperInnerRef(
  upperIndices: number[],
  garmentIndex: number,
  priorUpperCount: number,
): string | undefined {
  const position = upperIndices.indexOf(garmentIndex);
  if (position > 0) return `Image ${upperIndices[position - 1]! + 2}`;
  if (priorUpperCount > 0) return priorUpperLabel(priorUpperCount);
  return undefined;
}

function continuationLegwearInnerRef(
  sockIndices: number[],
  garmentIndex: number,
  priorLegwearCount: number,
): string | undefined {
  const position = sockIndices.indexOf(garmentIndex);
  if (position > 0) return `Image ${sockIndices[position - 1]! + 2}`;
  if (priorLegwearCount > 0) return priorLegwearLabel(priorLegwearCount);
  return undefined;
}

function continuationGarmentLine(
  garment: TestCase['garmentImages'][number],
  index: number,
  continuation: RelayContinuationContext,
  upperIndices: number[],
  sockIndices: number[],
  footwear: FootwearMode = 'keep',
  separateAccessoriesSelected = false,
  wigSelected = false,
): string {
  const imageNo = index + 2;
  const detail = garment.detail?.trim();
  const has = (category: string): boolean => garment.categories.includes(category as never);
  const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');

  if (has('costume')) {
    const keepAccessories = separateAccessoriesSelected
      ? ' Keep any bag or glasses that are applied from their own reference images.'
      : '';
    // 另选了独立假发时，整套造型只替换非头发部分，头发由假发参考图替换。
    if (wigSelected) {
      return `Image ${imageNo}: ${detail ?? 'a costume'}. Replace the clothing, accessories and non-hair parts currently worn in Image 1 with this costume — including its footwear, headwear, jewelry and scarf/tie — and do not keep the previously worn non-hair accessories. Do not take the hairstyle or hair colour from this costume reference: the separate wig replaces the hair. Keep every non-hair part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or jewelry.${keepAccessories} The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1. If the reference photo happens to show a person, take only the costume from it and never copy their head, hands, body, skin or bare legs. Any leg accessories in its reference image (garters, leg rings, thigh straps, anklets, leg chains) are part of the costume: wear them on the person's legs at the same height, without copying bare legs or skin.`;
    }
    return `Image ${imageNo}: ${detail ?? 'a costume'}. Replace the clothing, accessories and hair currently worn in Image 1 with this costume — including its footwear, headwear, jewelry and wig/hairstyle — and do not keep the previously worn accessories. Keep every part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or hair.${keepAccessories} The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1. If the reference photo happens to show a person, take only the costume from it and never copy their head, hands, body, skin or bare legs. Any leg accessories in its reference image (garters, leg rings, thigh straps, anklets, leg chains) are part of the costume: wear them on the person's legs at the same height, without copying bare legs or skin.`;
  }
  // 独立假发（续步）：把 Image 1 里当前发型整体换成假发参考图。
  if (has('wigs')) {
    return `Image ${imageNo}: ${detail ?? 'a wig'}. Replace the hairstyle currently shown in Image 1 with this wig — remove the hair currently shown completely and keep only the wig from its reference image with the same colour, length, cut, bangs, parting and fibre. Keep the person's face, skin, expression and clothing unchanged. The wig reference photo may show only the wig on a stand, a mannequin head or laid flat: take only the wig and never add the stand, mannequin head or face. This wig wins over any instruction to keep the existing hairstyle unchanged.`;
  }
  if (has('dresses')) {
    const keepLegs = footwear === 'selected'
      ? "keeping the person's legs visible and natural; the shoes are applied separately from their own reference image"
      : footwear === 'barefoot'
        ? "keeping the person's legs visible and natural; the person wears no shoes"
        : "keeping the person's legs and footwear visible and natural";
    return `Image ${imageNo}: ${detail ?? 'a dress'}. Replace the clothing currently worn in Image 1 with this dress, ${keepLegs}. Keep any accessories already worn in Image 1.`;
  }
  if (has('tops') && (has('bottoms') || has('shoes'))) {
    const items = ['top', 'bottom', 'shoes'].filter((item) =>
      item === 'top' ? has('tops') : item === 'bottom' ? has('bottoms') : has('shoes'));
    return `Image ${imageNo}: a set of items. Dress the person in every item shown in this image (${items.join(', ')}), matching each item's ${phrase}. Keep all other clothing already worn in Image 1 unchanged.`;
  }
  if (has('outwear')) {
    const inner = continuationUpperInnerRef(upperIndices, index, continuation.priorUpperCount)
      ?? 'the top already worn in Image 1';
    const style = garment.wearStyle === 'closed'
      ? 'wear it fully closed, fastening its own buttons or zip'
      : garment.wearStyle === 'half-open'
        ? 'wear it half-open, fastening or zipping only part of the front'
        : 'wear it open';
    return `Image ${imageNo}: ${detail ?? 'an outerwear piece'}. Put this jacket or coat on over ${inner}, ${style}; keep ${inner} on underneath and do not remove or replace it. Keep it visible only where this outer layer naturally leaves it exposed. Match this garment's ${phrase}.`;
  }
  if (has('tops')) {
    const inner = continuationUpperInnerRef(upperIndices, index, continuation.priorUpperCount);
    if (inner) {
      return `Image ${imageNo}: ${detail ?? 'a top garment'}. Put this top on over ${inner}; keep ${inner} on underneath and do not replace or remove it. Let the inner layer remain recognizable only where this top naturally leaves it exposed. Match this garment's ${phrase}.`;
    }
    return `Image ${imageNo}: ${detail ?? 'a top garment'}. Replace the top currently worn in Image 1 with this garment, matching its ${phrase}.`;
  }
  if (has('bottoms')) {
    return `Image ${imageNo}: ${detail ?? 'a bottom garment'}. Replace the trousers or skirt currently worn in Image 1 with this garment, matching its ${phrase}.`;
  }
  if (has('shoes')) {
    const legwearPresent = continuation.priorLegwearCount > 0 || sockIndices.length > 0;
    if (legwearPresent) {
      return `Image ${imageNo}: ${detail ?? 'shoes'}. Put these shoes on over the legwear already worn in Image 1; keep the legwear visible above the shoes. Do not remove the legwear.`;
    }
    return `Image ${imageNo}: ${detail ?? 'shoes'}. Replace the footwear currently worn in Image 1 with these shoes, matching their color and details.`;
  }
  if (has('socks')) {
    const base = socksLine(garment, imageNo, detail, undefined, footwear);
    const inner = continuationLegwearInnerRef(sockIndices, index, continuation.priorLegwearCount);
    if (inner) {
      return `${base} This legwear is worn over ${inner}; keep the inner legwear visible wherever this legwear does not cover it.`;
    }
    if (sockIndices.length >= 2) {
      const outerImageNo = sockIndices[sockIndices.indexOf(index) + 1]! + 2;
      return `${base} This is the inner legwear; Image ${outerImageNo} is worn over it. Keep this legwear visible wherever Image ${outerImageNo} does not cover it.`;
    }
    return base;
  }

  return `${describeGarmentBase(garment, index, undefined, undefined, footwear, separateAccessoriesSelected, wigSelected)} Keep the clothing already worn in Image 1 unchanged.`;
}

function continuationShapeBlock(
  testCase: TestCase,
  shape?: RelayShapeContext,
): string[] {
  const shapeEntries = testCase.garmentImages.flatMap((garment, index) => {
    const shapeAttributes = garmentShapeAttributes(garment);
    const instructions = describeGarmentShapeInstructionsEn(shapeAttributes);
    const adjustment = describeFitAdjustmentOverrideEn(garment.fitAdjustmentOverrides);
    if (instructions.length === 0 && !adjustment) return [];
    const detail = garment.detail?.trim() || 'this garment';
    const parts = [...instructions, ...(adjustment ? [adjustment] : [])];
    return [{ garmentIndex: index, line: `- Image ${index + 2} (${detail}): ${parts.join(' ')}` }];
  });

  const blueprintBlock = shape && shape.panels.length > 0
    ? (() => {
        const blueprintNos = shape.panels.map((panel) => panel.imageNo);
        const listText = blueprintNos.length === 1
          ? `Image ${blueprintNos[0]} is a target-silhouette line diagram`
          : `Images ${blueprintNos.join(', ')} are target-silhouette line diagrams`;
        return [
          'SHAPE BLUEPRINTS FOR THE NEW GARMENTS — GEOMETRY SOURCE, OUTLINE ONLY.',
          'LENGTH AND SILHOUETTE OVERRIDE — HIGHEST PRIORITY FOR SHAPE. The blueprint outline is authoritative for each new garment even when it differs from the garment photo.',
          `${listText}, one per new garment listed below. Each is a flat annotation drawing with a red dashed outline (clothing: a body landmark diagram; shoes: a side view next to a light-grey leg and ground guide); it has no fabric, texture, colour or folds.`,
          'Treat each blueprint only as a geometry reference. Never copy its flat outline-only look, white background, body diagram, guide lines or text. Render the new garment as real three-dimensional cloth (or as real footwear for shoes) using its own photo and attributes.',
          ...shape.panels.flatMap((panel) => {
            const garment = testCase.garmentImages[panel.garmentIndex];
            if (!garment) return [];
            const detail = garment.detail?.trim() || 'this garment';
            const summary = describeGarmentAttributesEn(garmentShapeAttributes(garment));
            return [`- Image ${panel.imageNo} is the outline guide for Image ${panel.garmentImageNo} (${detail})${summary ? `: ${summary}` : ''}.`];
          }),
        ];
      })()
    : [];

  const blueprintIndexes = new Set(shape?.panels.map((panel) => panel.garmentIndex) ?? []);
  const blueprintShapeLines = shapeEntries
    .filter((entry) => blueprintIndexes.has(entry.garmentIndex))
    .map((entry) => entry.line);
  const textOnlyShapeLines = shapeEntries
    .filter((entry) => !blueprintIndexes.has(entry.garmentIndex))
    .map((entry) => entry.line);

  if (blueprintBlock.length > 0) {
    return [
      ...blueprintBlock,
      ...(blueprintShapeLines.length > 0
        ? [
            'GARMENT SHAPE AND DRAPE — the same attributes drawn in the blueprint, spelled out:',
            ...blueprintShapeLines,
          ]
        : []),
      ...(textOnlyShapeLines.length > 0
        ? [
            'ADDITIONAL SHAPE REQUIREMENTS — text-only, for new items without a blueprint. These override the width, length and proportions visible in their reference photos:',
            ...textOnlyShapeLines,
          ]
        : []),
    ];
  }
  if (shapeEntries.length > 0) {
    return [
      'GARMENT FIT AND SHAPE — HIGHEST PRIORITY FOR THE NEW GARMENTS. These requirements override the width, cut and length visible in the new garment reference photos:',
      ...shapeEntries.map((entry) => entry.line),
    ];
  }
  return [];
}

/**
 * 多步试衣的后续步骤提示词：Image 1 是上一步结果，只追加本步新单品。
 * 单步提示词仍走 buildRelayPrompt，避免影响现有出图。
 */
export function buildRelayContinuationPrompt(
  testCase: TestCase,
  shape: RelayShapeContext | undefined,
  continuation: RelayContinuationContext,
): string {
  const layout = buildRelayImageLayout(
    testCase,
    shape ? shape.panels.map((panel) => panel.garmentIndex) : [],
  );
  const carryExceptions = collectCarryExceptions(testCase.garmentImages);
  const carryBlock = renderCarryExceptions(carryExceptions);
  const poseAuthorityNote = carryExceptions.length > 0
    ? ', except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS'
    : '';

  const upperIndices = testCase.garmentImages
    .map((garment, index) => ({ garment, index }))
    .filter(({ garment }) => garment.categories.includes('tops') || garment.categories.includes('outwear'))
    .map(({ index }) => index);
  const sockIndices = testCase.garmentImages
    .map((garment, index) => ({ garment, index }))
    .filter(({ garment }) => garment.categories.includes('socks'))
    .map(({ index }) => index);

  // 鞋的处理：本步有鞋按参考图替换；整单选了袜子但没选鞋时不穿鞋；其余保留模特照里的鞋。
  const footwear = footwearModeOf(testCase);
  const barefoot = footwear === 'barefoot';
  const socksSelected = sockIndices.length > 0;
  const costumeSelected = testCase.garmentImages.some((garment) => garment.categories.includes('costume'));
  const wigSelected = testCase.garmentImages.some((garment) => garment.categories.includes('wigs'));
  const hairChanged = costumeSelected || wigSelected;
  const hairReferenceLabel = wigSelected ? 'wig' : 'costume';
  const wholeSetSelected = testCase.garmentImages.some((garment) => garment.categories.includes('tops_and_bottoms'));
  const separateAccessoriesSelected = testCase.garmentImages.some(
    (garment) => garment.categories.includes('bags') || garment.categories.includes('glasses'),
  );
  const garments = testCase.garmentImages.map((garment, index) =>
    continuationGarmentLine(
      garment,
      index,
      continuation,
      upperIndices,
      sockIndices,
      footwear,
      separateAccessoriesSelected,
      wigSelected,
    ));

  const identityImageNo = layout.identityImageNo;
  const identityHeadshot = Boolean(testCase.options?.identityHeadshot);
  const garmentRange = testCase.garmentImages.length === 1
    ? 'Image 2 is a new garment reference photo'
    : `Images 2-${testCase.garmentImages.length + 1} are new garment reference photos`;
  const blueprintImageNos = shape ? shape.panels.map((panel) => panel.imageNo) : [];
  const blueprintSentence = blueprintImageNos.length === 0
    ? ''
    : blueprintImageNos.length === 1
      ? `Image ${blueprintImageNos[0]} is a shape blueprint for a new garment, not a garment.`
      : `Images ${blueprintImageNos.join(', ')} are shape blueprints for new garments, not garments.`;
  const identitySentence = identityImageNo
    ? identityHeadshot
      ? ` Image ${identityImageNo} is a head-and-shoulders crop of the original photo of the same person, supplied as a facial-features reference only — not as a source for pose, head angle, gaze, expression, body, scene or outfit.`
      : ` Image ${identityImageNo} is the original photo of the same person and is used only as an identity reference, not as a second scene, pose or outfit.`
    : '';
  const introLine = `You are editing a fashion photo. Image 1 is the current try-on result from the previous step and the only source for the person, pose, scene, background, lighting, camera angle, framing, head angle, gaze, expression and every garment already worn in Image 1${poseAuthorityNote}; ${garmentRange};${blueprintSentence ? ` ${blueprintSentence}` : ''}${identitySentence}`;

  const footwearLock = footwearLockLines(footwear, {
    socksInStep: socksSelected,
    costumeOrSetSelected: costumeSelected || wholeSetSelected,
  });
  const identityBlock = identityImageNo
    ? [
        identityHeadshot
          ? `Image ${identityImageNo} is a head-and-shoulders crop of the original photo of the same person, supplied as a facial-features reference only. Copy only the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone — from Image ${identityImageNo}. Never take its head angle, gaze, expression, hairstyle, body, pose, limb positions, framing, lighting or background.`
          : `Image ${identityImageNo} is the original photo of the same person, supplied as the identity reference. Copy only the person's facial identity — ${
              hairChanged
                ? 'the face, facial structure, skin tone and skin texture'
                : 'the face, facial structure, hairline, hairstyle, skin tone and skin texture'
            } — from Image ${identityImageNo}. Never take its head angle, gaze, expression, body, pose, limb positions, clothing, framing, lighting or background.`,
        ...(hairChanged
          ? [`Do not copy the hairstyle or hair colour from Image ${identityImageNo}: the hairstyle, hair colour and any wig come from the ${hairReferenceLabel} reference image.`]
          : []),
        `Keep the head angle, gaze, expression and body pose of Image 1; only the facial features come from Image ${identityImageNo}. If matching the facial features from Image ${identityImageNo} conflicts with Image 1's pose, head angle, gaze or limb positions, keep Image 1's pose and approximate the facial features — never change the pose, head angle, gaze or limb positions to match Image ${identityImageNo}.`,
      ]
    : [];
  const faceSuffix = identityImageNo
    ? faceIdentitySuffixForReference(identityImageNo, { costume: costumeSelected, wig: wigSelected, headshot: identityHeadshot })
    : wigSelected
      ? faceIdentitySuffixForWig(1)
      : costumeSelected
        ? faceIdentitySuffixForCostume(1)
        : faceIdentitySuffix(1);
  const bodyLine = identityImageNo
    ? identityHeadshot
      ? `${bodyLockLine(1)} Image ${identityImageNo} is not a body reference; never take body proportions, pose, background, framing or lighting from it.`
      : `${bodyLockLine(identityImageNo)} Use Image ${identityImageNo} only for body proportions; never take its pose, background, framing or lighting.`
    : bodyLockLine(1);
  const faceLine = faceSuffix;

  const upperOrder = [
    ...(continuation.priorUpperCount > 0 ? [priorUpperLabel(continuation.priorUpperCount)] : []),
    ...upperIndices.map((index) => `Image ${index + 2}`),
  ];
  const upperTotal = continuation.priorUpperCount + upperIndices.length;
  const layeringLock = upperTotal >= 2 && upperIndices.length > 0
    ? [
        `UPPER-BODY LAYERING LOCK — HIGHEST PRIORITY. Wear all ${upperTotal} upper-body layers together, from innermost to outermost: ${upperOrder.join(' → ')}.`,
        'Every one of these upper-body garments must appear on the person. Do not omit, replace, swap, merge or flatten any layer.',
        ...(continuation.priorUpperCount > 0
          ? [`Keep ${priorUpperLabel(continuation.priorUpperCount)} on underneath; every new upper garment in this step is worn over them.`]
          : ['The first new upper garment replaces the top currently worn in Image 1; every later new upper garment is worn over it.']),
      ]
    : [];

  const legwearOrder = [
    ...(continuation.priorLegwearCount > 0 ? [priorLegwearLabel(continuation.priorLegwearCount)] : []),
    ...sockIndices.map((index) => `Image ${index + 2}`),
  ];
  const legwearTotal = continuation.priorLegwearCount + sockIndices.length;
  const legwearLock = legwearTotal >= 2 && sockIndices.length > 0
    ? [
        `LEGWEAR LAYERING LOCK — HIGHEST PRIORITY. Wear all ${legwearTotal} legwear items together, from inner to outer: ${legwearOrder.join(' → ')}.`,
        'Every legwear item must appear on the person. Do not omit, replace, swap or merge them into one garment.',
        ...(continuation.priorLegwearCount > 0
          ? [`Keep ${priorLegwearLabel(continuation.priorLegwearCount)} on underneath; every new legwear item in this step is worn over them.`]
          : []),
      ]
    : [];

  const preservePrompt = testCase.options?.preservePrompt?.trim() ?? '';
  return [
    introLine,
    `KEEP THE EXISTING OUTFIT. Keep the person, face, body, pose, hands, feet, framing and every garment already worn in Image 1 exactly as they are${wigSelected ? ', except the hairstyle, which the wig line below replaces completely' : ''}. Do not remove, replace, recolor, restyle or regenerate existing clothing except where a new garment line below explicitly says it ${barefoot ? 'replaces or removes' : 'replaces'} that item. Apply only the new garments described below.${barefoot ? ' The shoes from Image 1 are removed as described in the legwear line below.' : ''}`,
    ...(wigSelected
      ? [TRYON_EDIT_SCOPE_WIG_LINE, WIG_HAIR_PRIORITY_LINE]
      : costumeSelected ? [TRYON_EDIT_SCOPE_COSTUME_LINE] : [TRYON_EDIT_SCOPE_LINE]),
    `Keep the same pose, viewing angle, head angle, gaze, expression, hands, feet and background as Image 1${poseAuthorityNote}${barefoot ? ', except that the shoes from Image 1 are removed as described below' : ''}.`,
    ...identityBlock,
    'Make it look like an unedited real photo straight out of a camera, not AI-generated: natural skin with visible pores, fine texture and small imperfections, slight natural asymmetry, individual hair strands.',
    'No beauty filter, no airbrushed or plastic or waxy skin, no glowing complexion, no over-sharpening, no HDR, no oversaturated colors, no perfectly symmetrical face or exaggeratedly perfect features.',
    'Take every new garment\'s color, pattern, print, surface texture, natural folds and design details only from that garment\'s own reference image. Do not tint, lighten, darken or recolor it to match Image 1.',
    'Where a new garment line says it replaces an item in Image 1, remove only that item completely, including collar, sleeves, cuffs and hem; do not let the replaced item show through or blend into the new garment. Where a new garment is layered over an item in Image 1, keep the inner item and do not remove it.',
    'Apply each new garment image independently; never copy or swap colors, patterns or logos between different garment images or onto the existing outfit.',
    ...(shape && shape.panels.length > 0 ? TRYON_BLUEPRINT_FIT_LINES : TRYON_FIT_LINES),
    `Apply only the changes described below; keep every garment already worn in Image 1 unchanged except where a new garment line explicitly ${barefoot ? 'replaces or removes' : 'replaces'} that item:`,
    ...garments.map((line) => `- ${line}`),
    `The final image must show exactly one person, full body, keeping the pose and viewing angle from image 1${poseAuthorityNote}, photorealistic and unretouched like a real photograph taken with a real camera.`,
    'No text, no logo, no watermark, no extra people, no duplicated limbs or hands.',
    ...continuationShapeBlock(testCase, shape),
    ...(preservePrompt
      ? [
          carryExceptions.length > 0
            ? `Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above and keep the face unchanged; they are appearance requirements only: they cannot change the background, scene, camera angle or the pose from Image 1 outside the adjustment authorised in CARRY EXCEPTIONS, cannot cancel or contradict a carry instruction or widen its adjustment, and where they conflict, the carry instruction wins): ${preservePrompt}`
            : `Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above and keep the face unchanged; they cannot change the background, scene, pose or camera angle from Image 1): ${preservePrompt}`,
        ]
      : []),
    ...layeringLock,
    ...legwearLock,
    ...footwearLock,
    ...carryBlock,
    tryonSmallFaceLine(identityImageNo),
    bodyLine,
    ...(costumeSelected ? [TRYON_COSTUME_HANDS_LINE] : []),
    faceLine,
    [
      'SCENE, POSE AND EXISTING OUTFIT LOCK — HIGHEST PRIORITY.',
      `Image 1 is the only source for the background, setting, lighting, camera angle, framing, head angle, gaze, expression, pose and clothing already worn; keep all of them exactly as in Image 1${poseAuthorityNote}${barefoot ? ', except that the shoes from Image 1 are removed as described above' : ''}.`,
      ...(identityImageNo
        ? [identityHeadshot
            ? `Image ${identityImageNo} supplies only facial features; never copy, blend, extend or infer its pose, head angle, gaze, expression, body, limbs, framing, lighting or background.`
            : `Image ${identityImageNo} supplies only facial identity and body proportions; never copy, blend, extend or infer its pose, head angle, gaze, expression, framing, lighting or background.`]
        : []),
      `No other image may supply, blend or replace the background, setting, lighting or existing outfit. If any instruction or reference conflicts, Image 1 wins for the scene, pose, head angle, gaze, expression, framing, lighting and existing clothing${poseAuthorityNote}.`,
    ].join(' '),
  ].join('\n');
}

export interface GeminiImageBodyOptions {
  aspectRatio: string;
  imageSize: string;
}

/** Gemini 兼容接口的图片编辑请求体：参考图按顺序内联为 inlineData，提示词放在最后。 */
export function buildGeminiImageBody(
  prompt: string,
  images: RelayImage[],
  options: GeminiImageBodyOptions,
): Record<string, unknown> {
  const parts: Record<string, unknown>[] = [];
  let totalBase64 = 0;
  for (const image of images) {
    if (image.bytes.length === 0) fail(`图片 ${image.label} 为空`);
    if (image.bytes.length > RELAY_MAX_IMAGE_BYTES) {
      fail(`图片 ${image.label} 超过单张 10MB 限制`);
    }
    const data = image.bytes.toString('base64');
    totalBase64 += data.length;
    parts.push({ inlineData: { mimeType: image.mime, data } });
  }
  if (totalBase64 > RELAY_MAX_TOTAL_BASE64_BYTES) fail('所有内联图片合计超过 30MB 限制');
  parts.push({ text: prompt });

  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: options.aspectRatio, imageSize: options.imageSize },
    },
  };

  const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bodyBytes > RELAY_MAX_BODY_BYTES) fail('请求体超过 50MB 限制');
  return body;
}

export function buildRelayRequest(
  testCase: TestCase,
  config: RelayConfig,
  images: RelayImage[],
  shape?: RelayShapeContext,
  promptOverride?: string,
): Record<string, unknown> {
  const plan = planRelay(testCase, shape ? shape.panels.map((panel) => panel.garmentIndex) : []);
  if (images.length !== plan.imageCount) {
    fail(`期望 ${plan.imageCount} 张图，实际 ${images.length} 张`);
  }
  const prompt = promptOverride ?? buildRelayPrompt(testCase, shape);

  // Gemini 协议：同步 generateContent，参考图直接内联为 inlineData。
  if (config.protocol === 'gemini') {
    return buildGeminiImageBody(prompt, images, {
      aspectRatio: plan.aspectRatio,
      imageSize: plan.resolution,
    });
  }

  const dataUrls = images.map((image) => {
    if (image.bytes.length === 0) fail(`图片 ${image.label} 为空`);
    if (image.bytes.length > RELAY_MAX_IMAGE_BYTES) {
      fail(`图片 ${image.label} 超过单张 10MB 限制`);
    }
    return toDataUrl(image.bytes, image.mime);
  });

  const totalBase64 = dataUrls.reduce((sum, url) => sum + url.length, 0);
  if (totalBase64 > RELAY_MAX_TOTAL_BASE64_BYTES) fail('所有内联图片合计超过 30MB 限制');

  const model = testCase.options?.relayModel ?? config.model;
  const isBanana = /banana/i.test(model);
  const version = testCase.options?.relayVersion ?? config.version;

  const params: Record<string, unknown> = {
    images: dataUrls,
    ...(isBanana
      ? { aspectRatio: plan.aspectRatio, imageSize: plan.resolution }
      : { aspect_ratio: plan.aspectRatio, resolution: plan.resolution, quality: 'auto' }),
  };
  const versionParam = relayVersionParam(model, version);
  if (versionParam) params.version = versionParam;

  const body = {
    model,
    prompt,
    params,
  };

  const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bodyBytes > RELAY_MAX_BODY_BYTES) fail('请求体超过 50MB 限制');
  return body;
}

function summarizeBase64Bytes(value: string): string {
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1;
  const payload = comma >= 0 ? value.slice(comma + 1) : value;
  return `<${Buffer.from(payload, 'base64').length} bytes>`;
}

/** Replace inline Base64 with size summaries so request snapshots never contain image bytes. */
export function sanitizeRelayRequest(body: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(body) as Record<string, unknown>;
  const params = asRecord(clone.params);
  if (params && Array.isArray(params.images)) {
    params.images = params.images.map((value, index) => {
      if (typeof value !== 'string') return value;
      const comma = value.indexOf(',');
      const header = comma >= 0 ? value.slice(0, comma) : 'data:unknown';
      const payload = comma >= 0 ? value.slice(comma + 1) : '';
      // 只统计字节数，不保留任何 Base64 内容。
      const decodedBytes = Buffer.from(payload, 'base64').length;
      return `${header},<${decodedBytes} bytes>`;
    });
    clone.params = params;
  }
  if (Array.isArray(clone.contents)) {
    for (const content of clone.contents) {
      const record = asRecord(content);
      const parts = record?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        const partRecord = asRecord(part);
        if (!partRecord) continue;
        for (const key of ['inlineData', 'inline_data']) {
          const inline = asRecord(partRecord[key]);
          if (inline && typeof inline.data === 'string') {
            inline.data = summarizeBase64Bytes(inline.data);
          }
        }
      }
    }
  }
  return clone;
}

export interface GeminiImageResult {
  resultUrl: string;
  responseId?: string;
  usage?: unknown;
}

export function sniffImageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  return undefined;
}

function decodeBase64Payload(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:')) {
    const comma = trimmed.indexOf(',');
    if (comma >= 0) return trimmed.slice(comma + 1);
  }
  return trimmed;
}

function unwrapGeminiRoot(json: unknown): Record<string, unknown> | undefined {
  const root = asRecord(json);
  if (!root) return undefined;
  if (!Array.isArray(root.candidates) && asRecord(root.data)) return asRecord(root.data);
  return root;
}

function readGeminiResponseId(root: Record<string, unknown>): string | undefined {
  const value = root.responseId ?? root.response_id;
  return typeof value === 'string' && value ? value : undefined;
}

/** 从 Gemini generateContent 响应中取出第一张图片：支持 inlineData/inline_data 与 fileData URL。 */
export function extractGeminiImage(json: unknown): GeminiImageResult | undefined {
  const root = unwrapGeminiRoot(json);
  if (!root) return undefined;
  const responseId = readGeminiResponseId(root);
  const usage = root.usageMetadata ?? root.usage_metadata;
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  for (const candidate of candidates) {
    const content = asRecord(asRecord(candidate)?.content);
    const parts = Array.isArray(content?.parts) ? content!.parts : [];
    for (const part of parts) {
      const record = asRecord(part);
      if (!record) continue;
      const inline = asRecord(record.inlineData) ?? asRecord(record.inline_data);
      if (inline && typeof inline.data === 'string') {
        const payload = decodeBase64Payload(inline.data).replace(/\s+/g, '');
        if (!payload) continue;
        const bytes = Buffer.from(payload, 'base64');
        if (bytes.length === 0 || bytes.length > RELAY_MAX_IMAGE_BYTES) continue;
        const declared =
          typeof inline.mimeType === 'string'
            ? inline.mimeType
            : typeof inline.mime_type === 'string'
              ? inline.mime_type
              : '';
        const mime = /^image\/[a-z0-9.+-]+$/i.test(declared)
          ? declared.toLowerCase()
          : (sniffImageMime(bytes) ?? 'image/png');
        return { resultUrl: `data:${mime};base64,${bytes.toString('base64')}`, responseId, usage };
      }
      const fileData = asRecord(record.fileData) ?? asRecord(record.file_data);
      const fileUri = fileData && (fileData.fileUri ?? fileData.file_uri);
      if (typeof fileUri === 'string' && /^https?:\/\//i.test(fileUri)) {
        return { resultUrl: fileUri, responseId, usage };
      }
    }
  }
  return undefined;
}

/** 脱敏 Gemini 响应：inlineData/inline_data 里的 base64 图片替换为字节数摘要。 */
export function sanitizeGeminiResponse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeGeminiResponse(item));
  const record = asRecord(value);
  if (!record) return value;
  const clone: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === 'inlineData' || key === 'inline_data') {
      const inline = asRecord(item);
      if (inline) {
        const nextInline: Record<string, unknown> = { ...inline };
        if (typeof nextInline.data === 'string') nextInline.data = summarizeBase64Bytes(nextInline.data);
        clone[key] = nextInline;
        continue;
      }
    }
    clone[key] = sanitizeGeminiResponse(item);
  }
  return clone;
}

function safeJsonSnippet(value: unknown): string {
  try {
    return JSON.stringify(value).slice(0, 300);
  } catch {
    return '';
  }
}

/** 说明 Gemini 响应为何没有可用图片（拦截、finishReason、错误信息或响应片段）。 */
export function describeGeminiFailure(json: unknown): string {
  const root = unwrapGeminiRoot(json);
  if (!root) {
    const raw = typeof json === 'string' ? json.trim() : '';
    return raw ? `Gemini 响应不是有效对象：${raw.slice(0, 300)}` : 'Gemini 响应不是有效对象';
  }
  const reasons: string[] = [];
  const error = root.error;
  if (typeof error === 'string' && error) {
    reasons.push(error);
  } else {
    const errorRecord = asRecord(error);
    if (errorRecord) {
      const message = errorRecord.message;
      const status = errorRecord.status ?? errorRecord.code;
      if (typeof message === 'string' && message) {
        reasons.push(typeof status !== 'undefined' ? `${String(status)}: ${message}` : message);
      }
    }
  }
  const feedback = asRecord(root.promptFeedback) ?? asRecord(root.prompt_feedback);
  const blockReason = feedback?.blockReason ?? feedback?.block_reason;
  if (typeof blockReason === 'string' && blockReason) {
    reasons.push(`提示词被拦截 blockReason=${blockReason}`);
  }
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const texts: string[] = [];
  for (const candidate of candidates) {
    const record = asRecord(candidate);
    if (!record) continue;
    const finishReason = record.finishReason ?? record.finish_reason;
    if (typeof finishReason === 'string' && finishReason && finishReason !== 'STOP') {
      reasons.push(`finishReason=${finishReason}`);
    }
    const parts = asRecord(record.content)?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const text = asRecord(part)?.text;
        if (typeof text === 'string' && text.trim()) texts.push(text.trim());
      }
    }
  }
  if (typeof root.code !== 'undefined' && Number(root.code) !== 200 && Number(root.code) !== 0 && reasons.length === 0) {
    reasons.push(`code=${String(root.code)}`);
  }
  if (texts.length > 0) reasons.push(texts.join(' ').slice(0, 300));
  if (reasons.length > 0) return `Gemini 未返回图片：${reasons.join('；')}`;
  const snippet = safeJsonSnippet(sanitizeGeminiResponse(root));
  return `Gemini 未返回图片${snippet ? `：${snippet}` : ''}`;
}

export function extractRelayTaskId(json: unknown): string {
  const root = asRecord(json);
  if (!root) fail('中转响应不是对象');
  if (root.code !== undefined && Number(root.code) !== 200) {
    fail(`中转创建任务失败 code=${String(root.code)}：${errorSnippet({ status: 200, ok: false, json, text: '' })}`);
  }
  const data = asRecord(root.data);
  const taskId =
    (typeof data?.task_id === 'string' && data.task_id) ||
    (typeof data?.task_id === 'number' && String(data.task_id)) ||
    (typeof root.task_id === 'string' && root.task_id) ||
    (typeof root.task_id === 'number' && String(root.task_id));
  if (!taskId) fail(`中转响应中没有 task_id：${errorSnippet({ status: 200, ok: false, json, text: '' })}`);
  return taskId;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseRelayStatus(json: unknown): RelayStatus {
  const root = asRecord(json) ?? {};
  const data = asRecord(root.data) ?? root;
  const stateRaw = typeof data.state === 'string' ? data.state.toLowerCase() : 'unknown';
  const state = (['pending', 'running', 'success', 'failed'].includes(stateRaw) ? stateRaw : 'unknown') as RelayStatus['state'];

  const resultUrls = Array.isArray(data.result_urls)
    ? data.result_urls.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : [];
  const resultUrl =
    (typeof data.result_url === 'string' && data.result_url) || resultUrls[0] || undefined;

  return {
    state,
    isFinal: data.is_final === true,
    resultUrl,
    resultUrls,
    error: typeof data.error === 'string' && data.error ? data.error : undefined,
    refunded: typeof data.refunded === 'boolean' ? data.refunded : undefined,
    refundedAmount: readNumber(data.refunded_amount),
    cost: readNumber(data.cost),
    channelGroup: typeof data.channel_group === 'string' ? data.channel_group : undefined,
    durationSeconds: readNumber(data.duration_seconds),
  };
}

/**
 * 从结果 usage 里取实际扣费（元）：media 协议终态带 cost / refunded / refundedAmount，
 * 退款按金额扣减（整单退款为 0）。Gemini 协议只有 token 用量等拿不到钱数的 usage，
 * 或没有 usage 时返回 undefined，调用方回退到预估。
 */
export function actualRelayCost(usage: unknown): number | undefined {
  const record = asRecord(usage);
  if (!record) return undefined;
  const cost = readNumber(record.cost);
  const refundedAmount = readNumber(record.refundedAmount);
  const refunded = record.refunded === true;
  if (cost === undefined) return refunded ? 0 : undefined;
  const refund = refunded ? (refundedAmount ?? cost) : 0;
  return Math.round(Math.max(0, cost - refund) * 10000) / 10000;
}

export async function runRelay(
  testCase: TestCase,
  config: AppConfig,
  images: RelayImage[],
  shape?: RelayShapeContext,
  promptOverride?: string,
): Promise<ProviderRunResult> {
  const body = buildRelayRequest(testCase, config.relay, images, shape, promptOverride);
  const model = testCase.options?.relayModel ?? config.relay.model;
  return runRelayRequest(config, body, model);
}

export function buildGeminiUrl(baseUrl: string, model: string): string {
  const clean = model.trim().replace(/^models\//, '');
  return `${baseUrl}/v1beta/models/${encodeURIComponent(clean)}:generateContent`;
}

/** Gemini 兼容接口：同步 generateContent，用 x-goog-api-key 鉴权，图片以 data URL 形式返回。 */
export async function runGeminiGenerate(
  config: AppConfig,
  body: Record<string, unknown>,
  model: string,
): Promise<ProviderRunResult> {
  const baseUrl = requireRelayBaseUrl(config.relay);
  if (!config.relay.apiKey) throw new Error('缺少 RELAY_API_KEY（未设置时会回退到 SAMPLE_API_KEY）');

  const startedAt = Date.now();
  const headers = {
    'x-goog-api-key': config.relay.apiKey,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let response: Awaited<ReturnType<typeof requestJson>>;
  const submitStartedAt = Date.now();
  try {
    response = await requestJson(
      buildGeminiUrl(baseUrl, model),
      { method: 'POST', headers, body: JSON.stringify(body) },
      Math.max(60_000, config.pollTimeoutMs),
    );
  } catch (error) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }
  const submitLatencyMs = Date.now() - submitStartedAt;
  const safe = sanitizeGeminiResponse(response.json ?? response.text);

  if (!response.ok) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: safe,
      rawFinal: safe,
      error: `Gemini 请求失败 HTTP ${response.status}: ${errorSnippet({
        status: response.status,
        ok: response.ok,
        json: asRecord(safe) ? safe : null,
        text: typeof safe === 'string' ? safe.slice(0, 300) : '',
      })}`,
    };
  }

  const extracted = extractGeminiImage(response.json);
  if (!extracted) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: safe,
      rawFinal: safe,
      error: describeGeminiFailure(response.json),
    };
  }

  return {
    status: 'succeeded',
    providerTaskId: extracted.responseId,
    resultUrl: extracted.resultUrl,
    submitLatencyMs,
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit: safe,
    rawFinal: safe,
    usage: extracted.usage,
  };
}

/** 按当前中转协议分发：gemini 走同步 generateContent，openai-images 走 /v1/images 下的 generations|edits async 提交 + tasks 轮询，openai-images-sync 走同步 /v1/images/generations|edits，media 走原 /v1/media/generate 任务轮询。 */
export async function runRelayRequest(
  config: AppConfig,
  body: Record<string, unknown>,
  model: string = config.relay.model,
): Promise<ProviderRunResult> {
  requireRelayBaseUrl(config.relay);
  if (config.relay.protocol === 'gemini') return runGeminiGenerate(config, body, model);
  if (config.relay.protocol === 'openai-images') return runOpenAiImages(config, body, model);
  if (config.relay.protocol === 'openai-images-sync') return runOpenAiImagesSync(config, body, model);
  return runRelayMedia(config, body);
}

/**
 * 提交任意媒体生成请求并轮询到终态。试衣和姿势生成共用这一段，
 * 调用方只负责组装请求体。
 */
export async function runRelayMedia(
  config: AppConfig,
  body: Record<string, unknown>,
): Promise<ProviderRunResult> {
  const baseUrl = requireRelayBaseUrl(config.relay);
  if (!config.relay.apiKey) throw new Error('缺少 RELAY_API_KEY（未设置时会回退到 SAMPLE_API_KEY）');

  const startedAt = Date.now();
  const headers = {
    Authorization: `Bearer ${config.relay.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let submit: Awaited<ReturnType<typeof requestJson>>;
  const submitStartedAt = Date.now();
  try {
    submit = await requestJson(
      `${baseUrl}/v1/media/generate`,
      { method: 'POST', headers, body: JSON.stringify(body) },
      90_000,
    );
  } catch (error) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }
  const submitLatencyMs = Date.now() - submitStartedAt;

  if (!submit.ok) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json ?? submit.text,
      error: `提交失败 HTTP ${submit.status}: ${errorSnippet(submit)}`,
    };
  }

  let taskId: string;
  try {
    taskId = extractRelayTaskId(submit.json);
  } catch (error) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json,
      error: describeError(error),
    };
  }

  const deadline = startedAt + config.pollTimeoutMs;
  const interval = Math.max(5000, config.pollIntervalMs);
  let rawFinal: unknown = submit.json;
  let lastStatus: RelayStatus | undefined;

  while (Date.now() < deadline) {
    await sleep(interval);

    let poll: Awaited<ReturnType<typeof requestJson>>;
    try {
      poll = await requestJson(
        `${baseUrl}/v1/media/status?task_id=${encodeURIComponent(taskId)}`,
        { method: 'GET', headers: { Authorization: `Bearer ${config.relay.apiKey}` } },
        30_000,
      );
    } catch (error) {
      if (error instanceof HttpError) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        error: describeError(error),
      };
    }

    rawFinal = poll.json ?? poll.text;
    if (!poll.ok) {
      if (poll.status >= 500 || poll.status === 429) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        error: `查询失败 HTTP ${poll.status}: ${errorSnippet(poll)}`,
      };
    }

    const status = parseRelayStatus(poll.json);
    lastStatus = status;
    if (!status.isFinal) continue;

    const usage = {
      cost: status.cost,
      refunded: status.refunded,
      refundedAmount: status.refundedAmount,
      channelGroup: status.channelGroup,
      durationSeconds: status.durationSeconds,
    };

    if (status.state === 'success' && status.resultUrl) {
      return {
        status: 'succeeded',
        providerTaskId: taskId,
        resultUrl: status.resultUrl,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        usage,
      };
    }

    return {
      status: 'failed',
      providerTaskId: taskId,
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json,
      rawFinal,
      usage,
      error: status.error ?? (status.state === 'success' ? '任务成功但响应中没有结果图片 URL' : `任务状态 ${status.state}`),
    };
  }

  return {
    status: 'failed',
    providerTaskId: taskId,
    submitLatencyMs,
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit: submit.json,
    rawFinal,
    usage: lastStatus
      ? {
          cost: lastStatus.cost,
          channelGroup: lastStatus.channelGroup,
          durationSeconds: lastStatus.durationSeconds,
        }
      : undefined,
    error: `轮询超时（${config.pollTimeoutMs}ms），任务可能仍在处理，请按 task_id 人工核对`,
  };
}
