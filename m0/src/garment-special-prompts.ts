import type { GarmentAttributes } from './garment-attributes.ts';
import { buildSockGarmentPrompt } from './garment-sock-prompt.ts';
import type { Category } from './types.ts';
import { describeGarmentDetail } from './wardrobe.ts';

const LEG_ACCESSORIES =
  'leg accessories (garter belts, garters, leg rings, thigh straps, ankle chains or anklets, leg bands or ribbons)';
const COSTUME_LOOK_PARTS =
  `the upper-body garments, the lower-body garments (trousers, skirt or shorts), socks or stockings, shoes, ${LEG_ACCESSORIES}, headwear or headpiece, jewelry, scarf, tie, and the wig or hairstyle`;
const COSTUME_LOOK_PARTS_WITHOUT_LEGWEAR =
  `the upper-body garments, the lower-body garments (trousers, skirt or shorts), shoes, ${LEG_ACCESSORIES}, headwear or headpiece, jewelry, scarf, tie, and the wig or hairstyle`;

/**
 * 整套造型（戏服 / Cosplay）的整身单品图提示词。
 * 整套是一整身 look，不能用单件衣服的措辞（single garment / 下摆 / 袖子 / 版型），
 * 也不能套单件版型蓝图，否则模型会把下装、鞋袜、头饰和假发全部裁掉，只剩上半身。
 */
function buildCostumeGarmentPrompt(
  color: string | undefined,
  pattern: string | undefined,
  detailCount: number,
  legsBare?: boolean,
): string {
  const detail = describeGarmentDetail('costume', color, undefined, pattern);
  const detailBlock = detailCount === 0
    ? []
    : [
        `${detailCount === 1 ? 'Image 2 is a close-up detail photo' : `Images 2-${detailCount + 1} are close-up detail photos`} of the same look. Use ${detailCount === 1 ? 'it' : 'them'} to reproduce the exact fabric texture, weave or knit, pattern, print, buttons, zipper, trims, stitching and labels ${detailCount === 1 ? 'it shows' : 'they show'}. Where a detail photo and Image 1 show the same detail differently, follow the detail photo. Do not copy the background, hands, hangers or props from the detail ${detailCount === 1 ? 'photo' : 'photos'}.`,
      ];
  // 腿部规则：裸腿是身体不是造型，不能画进参考图；袜子/丝袜/连裤袜才是要保留的衣物，
  // 且只保留到它在腿上的实际高度（短袜、及膝袜、过膝袜、连裤袜），袜口之外露出的皮肤不能画。
  const legsRule = legsBare === true
    ? 'LEGS AND SKIN — HIGHEST PRIORITY: the person\'s legs in Image 1 are bare skin, not part of the outfit. Remove the legs together with the person\'s body: do NOT draw any legs, bare skin, mannequin legs, tights, stockings or white/pale leg shapes in the output. Never turn pale, white, smooth or body-painted bare legs into white stockings, white leggings or white legs. There is no legwear in this look — do not add any socks, stockings or tights. Keep any leg accessories worn in Image 1 (garter belts, garters, leg rings, thigh straps, ankle chains or anklets, leg bands or ribbons) as part of the look: show them on their own at the same position in the outfit, floating or laid flat, with no leg, skin or leg-shaped form inside or under them — they are accessories, not legs.'
    : legsBare === false
      ? 'LEGS AND SKIN — HIGHEST PRIORITY: Image 1 shows legwear (socks, stockings or tights) as part of this look. Keep exactly the legwear that is visibly worn, ending at the same height on the leg as in Image 1 — ankle socks, crew socks, knee-high or over-knee socks, thigh-high stockings, or waist-high tights or pantyhose. Keep only the legwear itself: do NOT draw the bare legs, knees, thighs or skin above, below or beyond it (for knee-high or thigh-high legwear the bare leg above the top band must not appear). Never show a person, bare legs or skin, and do not lengthen short socks into tights or shorten tights into shorter socks. Keep any leg accessories worn in Image 1 (garter belts, garters, leg rings, thigh straps, ankle chains or anklets, leg bands or ribbons) as part of the look, shown on their own with no leg or skin under them, even when they sit above knee-high or thigh-high legwear.'
      : 'LEGS AND SKIN — HIGHEST PRIORITY: bare legs are the person\'s body, not clothing — never reproduce bare legs or bare skin in the outfit photo. Keep socks, stockings or tights only when they are clearly worn legwear in Image 1 (a visible top band or edge, mesh or knit texture, or an opaque legwear surface distinct from the skin), ending where they end on the leg (ankle, knee, over-knee or thigh); if the legs are bare, remove them with the body and do not draw any legs, mannequin legs, tights, stockings or white leg shapes. Keep any leg accessories worn in Image 1 (garter belts, garters, leg rings, thigh straps, ankle chains or anklets, leg bands or ribbons) as part of the look, shown on their own with no leg or skin under them.';
  return [
    `Extract the complete look from Image 1 and turn it into a clean standalone white-background full-body outfit photo of ${detail}.`,
    'Image 1 shows a complete coordinated look. Remove the person, face, hands, body and the background completely, but keep the whole look together as one outfit.',
    `Keep every piece of the look in the output: ${legsBare === true ? COSTUME_LOOK_PARTS_WITHOUT_LEGWEAR : COSTUME_LOOK_PARTS}. Never drop, crop, hide or replace any piece, never turn it into only the upper-body garment, and never replace it with a single dress.`,
    'If the look has a wig or hairstyle, keep it as part of the outfit — do not remove it as hair.',
    legsRule,
    legsBare === true
      ? 'Show the whole outfit from head to shoes — headwear or hair at the top and shoes at the bottom — laid out together in a flat-lay or on an invisible clothing form, in one full-length front view, centered, filling about 80% of the frame. Never draw a person, a mannequin body, mannequin legs or any skin; between the lower garment and the shoes leave the leg area empty of legs and skin, with no leg-shaped surface of any colour — only leg accessories, if the look has any, are shown in that area as standalone items with no leg or skin under them.'
      : 'Show the whole outfit from head to shoes — headwear or hair at the top and shoes at the bottom — laid out together or on an invisible clothing form, in one full-length front view, centered, filling about 80% of the frame. Never draw a person, a visible mannequin body, bare legs or skin.',
    'Keep the exact same color, pattern, print, fabric texture and design details as in Image 1. Do not redesign these design details.',
    ...detailBlock,
    'Pure plain white background with soft, even studio lighting and a subtle natural shadow. Photorealistic fabric texture.',
    'No text, no logo, no watermark, no props, no extra items, no people.',
    'Output a square product photo.',
  ].join('\n');
}

/**
 * 整顶假发的白底单品图提示词：参考图可能是人物佩戴、头模、支架或平铺，
 * 只保留假发本身，去掉脸、头模、支架和身体，避免试衣参考图把别人的人脸带进来。
 */
function buildWigGarmentPrompt(
  color: string | undefined,
  pattern: string | undefined,
  detailCount: number,
): string {
  const detail = describeGarmentDetail('wig', color, undefined, pattern);
  const detailBlock = detailCount === 0
    ? []
    : [
        `${detailCount === 1 ? 'Image 2 is a close-up detail photo' : `Images 2-${detailCount + 1} are close-up detail photos`} of the same wig. Use ${detailCount === 1 ? 'it' : 'them'} to reproduce the exact fibre, colour, highlights, bangs and parting ${detailCount === 1 ? 'it shows' : 'they show'}. Where a detail photo and Image 1 show the same detail differently, follow the detail photo. Do not copy the background, face, hands, stand or mannequin head from the detail ${detailCount === 1 ? 'photo' : 'photos'}.`,
      ];
  return [
    `Extract only the wig from Image 1 and turn it into a clean standalone white-background product photo of ${detail}.`,
    'Image 1 may show the wig worn by a person, on a mannequin head, on a wig stand, or laid flat. Remove the person, face, head, mannequin, stand, body, hands, clothing, natural hair and background completely; keep only the wig itself.',
    "Keep the wig's exact colour, highlights, roots, length, cut, bangs, parting, curls or waves, ponytail or bun, fibre and volume. Do not shorten, thin, restyle or redesign the hair. Keep hair accessories that are attached to or part of the wig; do not add accessories that are not shown.",
    "Never include the person's face, scalp, ears, neck or natural hair. If Image 1 shows the wig on a head, do not reproduce that head or face — show only the wig, front view, centered, filling about 80% of the frame.",
    'Show the whole wig from the crown and hairline to the ends, including long strands, bangs, ponytail or bun; never crop the ends.',
    ...detailBlock,
    'Pure plain white background with soft, even studio lighting and a subtle natural shadow. Photorealistic hair fibre texture.',
    'No text, no logo, no watermark, no props, no extra items, no people, no mannequins, no stands.',
    'Output a square product photo.',
  ].join('\n');
}

export interface SpecialGarmentPromptInput {
  subcategory: string;
  color?: string;
  pattern?: string;
  attributes?: GarmentAttributes;
  detailCount: number;
  legsBare?: boolean;
}

/** 有专属单品图提示词的品类分派：假发、整套造型、袜子；其余品类返回 undefined 走通用提示词。 */
export function buildSpecialGarmentPrompt(
  category: Category | undefined,
  input: SpecialGarmentPromptInput,
): string | undefined {
  if (category === 'wigs') return buildWigGarmentPrompt(input.color, input.pattern, input.detailCount);
  if (category === 'costume') return buildCostumeGarmentPrompt(input.color, input.pattern, input.detailCount, input.legsBare);
  if (category === 'socks') {
    return buildSockGarmentPrompt(input.subcategory, input.color, input.pattern, input.attributes, input.detailCount);
  }
  return undefined;
}