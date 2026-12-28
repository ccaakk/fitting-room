import type { GarmentAttributes, GarmentSockLength } from './garment-attributes.ts';
import { sockCoverageOf, effectiveSockLengthOf } from './sock-profile.ts';
import { describeGarmentDetail } from './wardrobe.ts';

const SOCK_PRODUCT_LENGTH_LINES: Record<GarmentSockLength, string> = {
  'no-show': 'These are low-cut no-show socks: the top edge sits very low on the foot, just below the ankle toward the toes — a short foot-only sock, not an ankle or longer sock.',
  ankle:
    'These are ankle-length socks: a short cuff ending at the ankle — not crew, knee-high or longer socks.',
  'mid-calf':
    'These are mid-calf socks: the cuff ends halfway between the ankle and the knee — not ankle socks and not knee-high.',
  knee: 'These are knee-high socks: the top band sits at knee height — not mid-calf and not over-the-knee.',
  'over-knee':
    'These are over-the-knee socks: the top band sits above the knee on the lower thigh — not knee-high.',
  waist:
    'These are full-length tights (pantyhose): one waistband, two full legs and closed toes, from the waist down to the toe tips.',
};

function sockMaterialLine(subcategory: string, attributes?: GarmentAttributes): string {
  const fishnet = subcategory === 'fishnet-stockings' || attributes?.sockStyle === 'fishnet';
  if (fishnet) {
    return 'Keep the open diamond mesh texture exactly as shown: the mesh continues over the toes and closes at the toe tip. Do not replace the mesh with solid or opaque fabric.';
  }
  const sheerness = attributes?.sockSheerness;
  if (sheerness === 'sheer' || sheerness === 'semi-sheer') {
    return `Keep the ${sheerness === 'sheer' ? 'sheer, translucent' : 'semi-sheer'} fabric as shown: it continues over the toes and closes at the toe tip. Do not draw it as opaque or solid.`;
  }
  return '';
}

function sockDetailBlock(detailCount: number): string[] {
  if (detailCount === 0) return [];
  return [
    `${detailCount === 1 ? 'Image 2 is a close-up detail photo' : `Images 2-${detailCount + 1} are close-up detail photos`} of the same socks. Use ${detailCount === 1 ? 'it' : 'them'} to reproduce the exact fabric texture, knit or mesh, pattern, colour, seams, trims and cuff band ${detailCount === 1 ? 'it shows' : 'they show'}. Where a detail photo and Image 1 show the same detail differently, follow the detail photo. ${detailCount === 1 ? 'It only describes' : 'They only describe'} details: the socks' overall shape, length and closed toe still come from Image 1 and the length instruction below. Do not copy the background, feet, toes, skin, legs, hands, footwear or props from the detail ${detailCount === 1 ? 'photo' : 'photos'}.`,
  ];
}

/**
 * 袜子/丝袜的独立白底单品图提示词。
 * 通用单品提示词不要求闭合袜头，参考图若取自穿着照很容易留下脚、皮肤或开趾，
 * 试衣模型会照抄；这里强制去掉脚和皮肤并把袜头补成闭合袜料。
 */
export function buildSockGarmentPrompt(
  subcategory: string,
  color?: string,
  pattern?: string,
  attributes?: GarmentAttributes,
  detailCount = 0,
): string {
  const detail = describeGarmentDetail(subcategory, color, undefined, pattern);
  const coverage = sockCoverageOf(subcategory, attributes);
  const isTights = coverage === 'tights';
  const length = isTights ? 'waist' : effectiveSockLengthOf(subcategory, attributes);
  const material = sockMaterialLine(subcategory, attributes);
  return [
    `Extract only the socks from Image 1 and turn it into a clean standalone white-background product photo of ${detail}.`,
    'Image 1 may show the socks worn on feet or legs, held in a hand, or lying with other clothing. Remove the person, legs, feet, toes, skin, shoes, mannequin or sock form, hangers, other clothing and the background completely; keep only the socks themselves.',
    isTights
      ? 'Show the single pair of tights laid flat and fully extended, both legs and the waistband fully visible, from the waistband down to the closed toes. Never crop the waistband or the toes.'
      : 'Show the complete matching pair side by side, laid flat and fully extended, from the cuff or top edge down to the closed toes. Never crop the cuff or the toes.',
    "CLOSED TOE — HIGHEST PRIORITY: every sock must end in a closed, rounded toe box made of the same sock fabric. Do not draw an open toe, a hole, split or separated toes, or a foot, toes, skin or leg shape inside or showing at the toe end. If Image 1 shows the toe end open, worn, or with bare toes or a foot inside, do not copy that: reconstruct the unseen closed toe end from the sock's own colour, knit or mesh and design. The toe end must be one smooth rounded fabric pouch with the toes wrapped together: do not draw individual toe outlines, separated toe bumps or toe shapes showing through the fabric.",
    ...(material ? [material] : []),
    'Keep the exact same colour, pattern, print, knit or mesh texture, seams, trims, cuff band and design details as in Image 1. Do not redesign these details.',
    ...(length ? [SOCK_PRODUCT_LENGTH_LINES[length]] : []),
    ...sockDetailBlock(detailCount),
    'Pure plain white background with soft, even studio lighting and a subtle natural shadow. Photorealistic fabric texture.',
    'No text, no logo, no watermark, no props, no extra items, no people, no feet, no toes, no legs, no skin.',
    'Output a square product photo.',
  ].join('\n');
}