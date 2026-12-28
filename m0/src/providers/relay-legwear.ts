import { sockCoverageOf, type SockCoverage } from '../sock-profile.ts';
import type { Category, GarmentImageSpec, TestCase } from '../types.ts';

/** 鞋的三种处理方式：本步选了鞋 / 整单选了袜子但没选鞋 / 其余保留模特照里的鞋。 */
export type FootwearMode = 'selected' | 'barefoot' | 'keep';

/** 袜类叠穿时，这件袜子在整组袜类里的位置（0 内层 / 1 外层）和另一件的图片编号。 */
export interface LegwearLayerContext {
  position: number;
  total: number;
  otherImageNo: number;
}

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
export function footwearModeOf(testCase: TestCase): FootwearMode {
  const has = (category: Category): boolean =>
    testCase.garmentImages.some((garment) => garment.categories.includes(category));
  if (has('shoes') || has('costume') || has('tops_and_bottoms')) return 'selected';
  return (testCase.options?.socksWithoutShoes ?? socksWithoutShoesIn(testCase.garmentImages))
    ? 'barefoot'
    : 'keep';
}

/** 鞋的最终约束：不穿鞋时明确脱鞋 / 保持不穿鞋；保留原鞋时明确不能换鞋。 */
export function footwearLockLines(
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

function isFishnet(garment: GarmentImageSpec): boolean {
  return garment.subcategory === 'fishnet-stockings' || garment.garmentAttributes?.sockStyle === 'fishnet';
}

function isSheer(garment: GarmentImageSpec): boolean {
  const sheerness = garment.garmentAttributes?.sockSheerness;
  return sheerness === 'sheer' || sheerness === 'semi-sheer';
}

/**
 * 全脚覆盖：袜子必须包住脚跟、脚背、每根脚趾和趾尖，袜头闭合。
 * 薄透和渔网不能用「不露皮肤」的措辞，否则模型会把它们画成不透明或开趾。
 */
function footCoverageLine(garment: GarmentImageSpec): string {
  if (isFishnet(garment)) {
    return 'The sock covers the whole foot — heel, instep, every toe and each toe tip — inside its closed toe end: the open diamond mesh continues over and around the toes and closes at the toe tip, with every toe inside the mesh. Do not leave bare toes, separate toe shapes or an open toe outside the mesh, and do not replace the mesh with solid fabric. The mesh wraps the toes together as one closed rounded toe shape; do not draw separate bare toes or individual toe outlines under or outside the mesh.';
  }
  if (isSheer(garment)) {
    return 'The sock covers the whole foot — heel, instep, every toe and each toe tip — inside its closed toe end: the sheer fabric continues over the toes, and skin tone may show evenly through it, but every toe stays inside the fabric. Do not leave bare toes, separate toe shapes or an open toe, and do not draw the hosiery opaque. The toe end is one smooth continuous fabric shape with the toes wrapped together; do not draw separate toes, toe outlines or bare toe detail through the fabric.';
  }
  return 'The sock covers the whole foot — heel, instep, every toe and each toe tip — inside a closed rounded toe end made of the sock fabric. Do not leave bare toes, separate toe shapes, exposed foot skin or an open toe; no toe may sit outside the sock. The toe end is one smooth rounded fabric shape with the toes wrapped together; do not draw individual toe outlines, separated toe bumps or toe shapes showing through the fabric.';
}

/** 试衣参考图隔离：参考图只提供袜子本身的颜色、织纹和袜口，不复制里面的脚/皮肤/开趾。 */
function sockReferenceLine(imageNo: number): string {
  return `Image ${imageNo} is used only for the sock's colour, pattern, knit or mesh, sheerness, seams and top-edge band. If the reference photo shows a foot, toes, leg, bare skin, a shoe or a wearer, ignore those completely and never copy bare toes, a foot shape or an open toe. The closed toe end comes from the sock itself, not from any foot or toes in the reference photo; never copy toe separation, individual toes or a foot pose from it.`;
}

/** 袜类单品：按覆盖范围分为连裤袜、腿长袜、只包脚的短袜/船袜。 */
export function socksLine(
  garment: GarmentImageSpec,
  imageNo: number,
  detail: string | undefined,
  legwearLayer?: LegwearLayerContext,
  footwear: FootwearMode = 'keep',
): string {
  const coverage = sockCoverageOf(garment.subcategory, garment.garmentAttributes);
  const isTights = coverage === 'tights';
  const isLegLength = coverage === 'leg';
  // 同时选了鞋时，鞋由自己的参考图替换；选了袜子但没选鞋时不穿鞋，把原来的鞋脱掉。
  const keepRest = footwear === 'selected'
    ? 'Keep the rest of the outfit unchanged; the shoes are applied from their own reference image.'
    : footwear === 'barefoot'
      ? `${
          isTights
            ? 'Remove the shoes from Image 1: the person wears these tights on the feet, with no shoes.'
            : isLegLength
              ? 'Remove the shoes from Image 1: the person wears this legwear on the legs and feet, with no shoes.'
              : 'Remove the shoes from Image 1: the person wears only these socks on the feet, with no shoes.'
        } Keep the rest of the outfit unchanged.`
      : "Keep the person's shoes and the rest of the outfit unchanged.";
  let base: string;
  if (isTights) {
    base = `Image ${imageNo}: ${detail ?? 'tights'}. Put this legwear on the person's legs from the waist to the toes, matching their color, sheerness and details. ${keepRest}`;
  } else if (isLegLength) {
    base = `Image ${imageNo}: ${detail ?? 'stockings'}. Put this legwear on the person's legs and feet, matching the length (where the top edge ends), color and details described above. Do not shorten it into a foot-only sock. ${keepRest}`;
  } else {
    base = `Image ${imageNo}: ${detail ?? 'socks'}. Put these socks on the person's feet, matching their color and details. Cover only the foot from the sock edge to the toe tips, keep the lower legs above the edge as in Image 1, and do not lengthen these socks into tights. ${keepRest}`;
  }
  const full = `${base} ${footCoverageLine(garment)} ${sockReferenceLine(imageNo)}`;
  if (!legwearLayer) return full;
  if (legwearLayer.position === 0) {
    return `${full} This is the inner legwear; Image ${legwearLayer.otherImageNo} is worn over it. Keep this legwear visible wherever Image ${legwearLayer.otherImageNo} does not cover it.`;
  }
  return `${full} This is the outer legwear: put it on over the inner legwear in Image ${legwearLayer.otherImageNo}; keep the inner legwear visible wherever the outer legwear does not cover it.`;
}

export function priorLegwearLabel(count: number): string {
  return count > 1
    ? `the ${count} legwear items already worn in Image 1`
    : 'the legwear already worn in Image 1';
}

function coverageLockText(coverage: SockCoverage): string {
  if (coverage === 'tights') {
    return 'These tights cover the legs from the waist down to the toes, including the heel, instep, every toe and each toe tip; do not leave the legs or feet bare.';
  }
  if (coverage === 'leg') {
    return 'This legwear covers the legs from its top edge down over the whole foot, including the heel, instep, every toe and each toe tip; do not shorten it into a foot-only sock.';
  }
  return 'This sock covers the whole foot from the sock edge to the toe tips, including the heel, instep, every toe and each toe tip; keep the lower legs above the edge as in Image 1 and do not lengthen it into tights.';
}

const TOE_COVERAGE_LOCK =
  'Every toe and toe tip stays inside one smooth, closed, rounded sock toe box (for sheer or mesh, the fabric or mesh continues over the toes as one closed toe end); the toes are wrapped together, and no bare toes, separate toe shapes, individual toe outlines, toenails, gaps between toes or open toe may show on or through the fabric — do not reproduce toe shapes from Image 1 inside or through the sock.';

/**
 * 袜类锁定：单只袜子的「必须出现」、多只叠穿顺序、以及续接步骤里保护上一阶段已有的袜子。
 * 放在提示词靠后的位置，压过连衣裙/下装整身替换和姿势锁里「保持双脚」的措辞。
 */
export function legwearLockLines(input: {
  socks: Array<{ garment: GarmentImageSpec; imageNo: number }>;
  priorLegwearCount: number;
  footwear: FootwearMode;
}): string[] {
  const { socks, priorLegwearCount, footwear } = input;
  const total = priorLegwearCount + socks.length;
  if (total === 0) return [];
  if (socks.length === 0) {
    const prior = priorLegwearLabel(priorLegwearCount);
    return [
      `LEGWEAR KEEP LOCK — HIGHEST PRIORITY. Keep ${prior} on the person's legs and feet exactly as shown in Image 1. Do not remove, replace, recolour, shorten or redraw the legwear, and do not redraw the legs, feet or toes as bare while applying the new garments below. The legwear may be naturally hidden where a new garment covers it, but the feet and toes stay covered by it. The toes stay wrapped together inside a smooth closed sock toe; do not restore bare toes, separate toe shapes or individual toe outlines from Image 1.`,
    ];
  }
  if (total === 1) {
    const sock = socks[0]!;
    const coverage = sockCoverageOf(sock.garment.subcategory, sock.garment.garmentAttributes);
    const shoes = footwear === 'selected'
      ? ' The sock is worn under the shoes from their reference image, not over them.'
      : '';
    return [
      `LEGWEAR LOCK — HIGHEST PRIORITY. Image ${sock.imageNo} must be worn on the person: the sock may not be omitted, skipped, replaced or merged into another garment, and the legs and feet may not be drawn bare or half-bare. ${coverageLockText(coverage)} ${TOE_COVERAGE_LOCK}${shoes}`,
    ];
  }
  const labels = [
    ...(priorLegwearCount > 0 ? [priorLegwearLabel(priorLegwearCount)] : []),
    ...socks.map((sock) => `Image ${sock.imageNo}`),
  ];
  const order = labels
    .map((label, position) => {
      const role = position === 0
        ? total === 2 ? 'inner' : 'innermost'
        : position === total - 1
          ? total === 2 ? 'outer' : 'outermost'
          : 'middle';
      return `${label} (${role})`;
    })
    .join(' → ');
  const innermost = priorLegwearCount > 0 ? priorLegwearLabel(priorLegwearCount) : `Image ${socks[0]!.imageNo}`;
  const outermost = `Image ${socks[socks.length - 1]!.imageNo}`;
  return [
    `LEGWEAR LAYERING LOCK — HIGHEST PRIORITY. Wear all ${total} legwear items together, from inner to outer: ${order}.`,
    `Every legwear item must appear on the person. Do not omit, replace, swap or merge them into one garment. ${outermost} is worn over ${innermost}; keep the inner legwear visible wherever the outer legwear does not cover it (for example sheer tights above short socks). ${footwear === 'barefoot' ? 'Do not put shoes on: the person wears only this legwear on the feet, with no shoes.' : "Put the person's shoes on over all legwear."}`,
    ...(priorLegwearCount > 0
      ? [`Keep ${priorLegwearLabel(priorLegwearCount)} on underneath; every new legwear item in this step is worn over them.`]
      : []),
    TOE_COVERAGE_LOCK,
  ];
}

/** 连衣裙行：有袜类时不能说「保持双腿裸露自然」，要保留所选/上一阶段的袜子并禁止画回光腿。 */
export function dressLegwearLine(input: {
  imageNo: number;
  detail: string | undefined;
  footwear: FootwearMode;
  legwearKept: boolean;
  continuation: boolean;
}): string {
  const { imageNo, detail, footwear, legwearKept, continuation } = input;
  const lead = continuation
    ? `Image ${imageNo}: ${detail ?? 'a dress'}. Replace the clothing currently worn in Image 1 with this dress`
    : `Image ${imageNo}: ${detail ?? 'a dress'}. Replace the person's entire outfit with this dress`;
  const tail = continuation ? ' Keep any accessories already worn in Image 1.' : '';
  if (!legwearKept) {
    const keepLegs = footwear === 'selected'
      ? "keeping the person's legs visible and natural; the shoes are applied separately from their own reference image"
      : footwear === 'barefoot'
        ? "keeping the person's legs visible and natural; the person wears no shoes"
        : "keeping the person's legs and footwear visible and natural";
    return `${lead}, ${keepLegs}.${tail}`;
  }
  const keepLegs = footwear === 'selected'
    ? "keeping the legwear on the person's legs and feet as described in the legwear line; the shoes are applied separately from their own reference image"
    : footwear === 'barefoot'
      ? "keeping the legwear on the person's legs and feet as described in the legwear line; the person wears no shoes"
      : "keeping the legwear on the person's legs and feet as described in the legwear line and keeping the person's shoes as they are";
  return `${lead}, ${keepLegs}. Do not remove the legwear or redraw the legs, feet or toes as bare.${tail}`;
}

/** 姿势锁的脚部例外：袜子会改变脚/脚趾外观，但脚的位置和姿势不变；barefoot 时保留脱鞋例外。 */
export function feetPoseException(input: { socksSelected: boolean; barefoot: boolean }): string {
  const parts: string[] = [];
  if (input.barefoot) {
    parts.push('the shoes from Image 1 are removed as described below');
  }
  if (input.socksSelected) {
    parts.push('the feet and toes are covered by the selected legwear as described below without changing the foot pose; the toes are wrapped together inside the closed sock toe, not kept as separate toe shapes from Image 1');
  }
  if (parts.length === 0) return '';
  return `, except that ${parts.length === 2 ? `${parts[0]}, and ${parts[1]}` : parts[0]}`;
}
/** 最后一道场景/姿势锁的袜类例外：防止文末的「保持 Image 1 姿势」把裸趾或分趾形状带回来。 */
export function legwearSceneException(legwearPresent: boolean, trailingException = false): string {
  if (!legwearPresent) return '';
  const lead = trailingException ? ', and that' : ', except that';
  return `${lead} the feet and toes are covered by the legwear as described in the legwear lock above, with the toes wrapped together inside the closed sock toe and no bare toes or separate toe shapes copied from Image 1`;
}
