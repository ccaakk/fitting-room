import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hasRelayBaseUrl,
  RELAY_BASE_URL_MISSING_MESSAGE,
  relayEstimateCostCny,
  relayVersionParam,
  type AppConfig,
  type RelayConfig,
} from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { downloadGenerated } from './pose-gen.ts';
import {
  buildGeminiImageBody,
  runRelayRequest,
  actualRelayCost,
  sanitizeRelayRequest,
  toDataUrl,
} from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { Category, ProviderRunResult, WardrobeRunRecord } from './types.ts';
import {
  canReconstructOccludedGarment,
  describeGarmentShapeInstructionsEn,
  describeSilhouetteOverrideEn,
  describeVisiblePartsEn,
  type GarmentAttributes,
} from './garment-attributes.ts';
import { describeGarmentDetail, findSubcategory, WARDROBE_MAX_DETAILS } from './wardrobe.ts';
import { buildShapeBlueprint } from './garment-shape-spec.ts';
import {
  buildShapeEditRequest,
  buildShapeRepairPrompt,
  checkGeneratedShape,
  isShapeCheckSkipReason,
  targetShapeFields,
  type ShapeVisionExecutor,
} from './shape-check.ts';
import type { ShapeCheckSummary, ShapeRepairSummary } from './types.ts';

export const GARMENT_ASPECT_RATIO = '1:1';
export const GARMENT_RESOLUTION = '1K';

export interface GarmentSource {
  bytes: Buffer;
  mime: string;
}

export type GarmentExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

export interface GarmentPromptOptions {
  /** 有版型蓝图时，Image 1 是蓝图（决定剪裁），Image 2 才是原单品照（只提供颜色/细节）。 */
  blueprint?: boolean;
  /** 图案（手动填写，例如 条纹 / stripes），和试衣提示词一样拼进单品英文描述。 */
  pattern?: string;
  /** 仅整套造型：true 表示照片里腿是裸腿（不能画进造型图），false 表示造型自带袜类（只保留袜类本身）；缺省按图判断。 */
  legsBare?: boolean;
}

const JACKET_STRUCTURE =
  'a jacket or coat: a collar or neckline, a full-length front opening (buttons, a zip or a placket), a body, two sleeves with cuffs, and a hem';
const TROUSERS_STRUCTURE =
  'a pair of trousers: a waistband, a front fly or closure, two legs with pockets, and two hems';
const SKIRT_STRUCTURE = 'a skirt: a waistband and one continuous skirt body ending at the hem';

/** 遮挡补全时的品类结构模板：按细分给（裤子和裙子不同），缺细分时按大类兜底。 */
function garmentStructureTemplateEn(subcategory: string, category: Category | undefined): string | undefined {
  if (subcategory === 'outerwear') return JACKET_STRUCTURE;
  if (subcategory === 'jeans' || subcategory === 'casual-pants' || subcategory === 'slacks') return TROUSERS_STRUCTURE;
  if (subcategory === 'skirt') return SKIRT_STRUCTURE;
  if (category === 'outwear') return JACKET_STRUCTURE;
  if (category === 'bottoms') return TROUSERS_STRUCTURE;
  return undefined;
}

/** 遮挡物的英文名词（如 "a scarf"），来自品类表；未知时返回空串，走通用措辞。 */
function occluderReferenceEn(attributes: GarmentAttributes | undefined): string {
  const id = attributes?.occludedBy?.trim();
  if (!id || !findSubcategory(id)) return '';
  return describeGarmentDetail(id);
}

/** 遮挡补全时追加在「按可见部分补全」之后的品类结构模板。 */
function garmentStructureTemplateLine(template: string): string {
  return `STRUCTURE OF THE COMPLETE GARMENT — fill the hidden parts with the standard construction of this garment type: ${template}. Keep the same colour, fabric, weave or knit, trims and construction as the visible parts. Where a visible part clearly differs (for example a short sleeve or a cropped hem), follow the visible part and the garment attributes above.`;
}

/**
 * 有版型蓝图时的提示词：蓝图负责形状，原照只负责颜色、面料和设计细节。
 * 不再让模型"推翻参考照片的剪裁"——参考图换成蓝图本身，模型照它画即可。
 */
function buildBlueprintGarmentPrompt(
  subcategory: string,
  color: string | undefined,
  attributes: GarmentAttributes | undefined,
  detailCount: number,
  pattern?: string,
): string {
  const detail = describeGarmentDetail(subcategory, color, undefined, pattern);
  const category = findSubcategory(subcategory)?.category;
  const shoes = category === 'shoes';
  const occluded = canReconstructOccludedGarment(attributes, category);
  const visibleParts = describeVisiblePartsEn(attributes?.visibleParts);
  const occluder = occluded ? occluderReferenceEn(attributes) : '';
  const template = occluded ? garmentStructureTemplateEn(subcategory, category) : undefined;
  const hint = occluded ? attributes?.reconstructionHint?.replace(/\s+/g, ' ').trim() : '';
  const shapeInstructions = describeGarmentShapeInstructionsEn(attributes);
  const shapeOverride = describeSilhouetteOverrideEn(attributes);
  const detailBlock = detailCount === 0
    ? []
    : [
        `${detailCount === 1 ? 'Image 3 is a close-up detail photo' : `Images 3-${detailCount + 2} are close-up detail photos`} of the same garment. Use ${detailCount === 1 ? 'it' : 'them'} to reproduce the exact fabric texture, weave or knit, pattern, print, buttons, zipper, trims, stitching and labels ${detailCount === 1 ? 'it shows' : 'they show'}. Where a detail photo and Image 2 show the same detail differently, follow the detail photo. ${detailCount === 1 ? 'It only describes' : 'They only describe'} details: the overall cut comes from Image 1, while colour and design details come from Image 2. Do not copy the background, hands, hangers or props from the detail ${detailCount === 1 ? 'photo' : 'photos'}.`,
      ];
  return [
    shoes
      ? `Draw ${detail} as a clean standalone white-background product photo, using the side-view shoe blueprint in Image 1 as its exact shape.`
      : `Draw ${detail} as a clean standalone white-background product photo, using the silhouette blueprint in Image 1 as its exact shape.`,
    shoes
      ? 'Image 1 is a geometry guide only: a flat, outline-only side-view line diagram of a shoe that shows the toe shape, sole thickness, heel height and boot shaft height, next to a simple grey leg and ground guide. It has no colour, fabric, texture, shading or folds and is not the shoe. Copy only its outer silhouette proportions from Image 1; do not reproduce the grey leg, ground line, guide lines, labels, caption or any text from Image 1 in the output, and do not render the shoes as a flat or vector-like shape.'
      : 'Image 1 is a geometry guide only: a flat, outline-only line diagram that shows the target width, length, shoulder seam position, sleeve length and where the hem and cuffs land on a simple body diagram. It has no colour, fabric, texture, shading or folds and is not the garment. Copy only its outer silhouette proportions from Image 1; do not reproduce the body diagram, guide lines, labels, caption or any text from Image 1 in the output, and do not render the garment as a flat or vector-like shape.',
    occluded
      ? `Image 2 shows only the visible parts of this garment${visibleParts ? ` (${visibleParts})` : ''}, with ${occluder || 'other clothing or the wearer'} covering the rest.`
      : shoes
        ? 'Image 2 shows the shoes themselves; if a person is wearing or holding them, remove the person, feet, legs, hands, other clothing and the background completely.'
        : 'Image 2 shows the garment itself; if a person is wearing or holding it, remove the person, hands, body, other clothing and the background completely.',
    occluded
      ? 'Reconstruct a complete, coherent garment, inferring the hidden portions only from the material, colour, construction and design shown in the visible parts of Image 2.'
      : shoes
        ? 'Keep only this single pair of shoes.'
        : 'Keep only this single garment.',
    ...(template ? [garmentStructureTemplateLine(template)] : []),
    ...(hint
      ? [
          `USER NOTES FOR THE HIDDEN PARTS — the user knows this garment and may be adding their own judgment: "${hint}". Apply these notes to the portions covered in Image 2 and treat them as authoritative over guesses from the visible parts. They do not override clear evidence in Image 2: keep every visible colour and design detail exactly as shown, and do not add features the notes do not ask for.`,
        ]
      : []),
    shoes
      ? 'Image 2 is the reference photo of the actual shoes. Take colour, pattern, print, material, texture, stitching, laces, buckles, zips, soles and every design detail from Image 2; do not redesign them. The overall shape, heel height and boot shaft height come from Image 1, not from Image 2. Render the shoes as real, three-dimensional footwear, never flat like the diagram.'
      : 'Image 2 is the reference photo of the actual garment. Take colour, pattern, print, buttons, zipper, collar, fabric texture, weave or knit, thickness, natural folds and every design detail from Image 2; do not redesign them. The overall cut comes from Image 1, not from Image 2. Render the garment as real cloth with natural folds and drape, never flat like the diagram.',
    shoes
      ? 'HEIGHT AND SILHOUETTE OVERRIDE — Image 1\'s outline is deliberate: draw the heel at exactly the heel height shown and, for boots, the shaft ending at exactly the height shown. Do not flatten a heel, shorten a boot shaft, or let the shoes in Image 2 pull the outline back to a standard version.'
      : 'LENGTH AND SILHOUETTE OVERRIDE — Image 1\'s outline is deliberate even when it is unusually long for the garment type (for example a hoodie with its hem at mid-calf). Reproduce its full length exactly: do not shorten it to the usual length for this garment type, and do not let the cut or length of the garment in Image 2 pull it back to a standard hip-length or knee-length version.',
    ...(shapeInstructions.length > 0
      ? [
          'GARMENT SHAPE AND DRAPE — apply these together with the Image 1 silhouette:',
          ...shapeInstructions.map((line) => `- ${line}`),
          ...(shapeOverride ? [`- ${shapeOverride}`] : []),
        ]
      : []),
    ...detailBlock,
    shoes
      ? 'Show the pair of shoes side by side in side view or a slight three-quarter angle, standing on an invisible ground line, centered, filling about 80% of the frame.'
      : 'Show it flat-laid or naturally standing upright, front view, centered, filling about 80% of the frame, with realistic fabric weight and natural folds.',
    ...(occluded
      ? [
          'The garment covering it is NOT part of this garment. Never copy the covering garment\'s colour, knit or fabric texture, collar, cuffs or shape; the result must be this garment itself, not the covering garment or a hybrid.',
          'Do not add decoration, logos or design features that the visible parts do not support. If the visible evidence does not establish the full outline, use the simplest continuous garment consistent with it.',
        ]
      : []),
    'Pure plain white background with soft, even studio lighting and a subtle natural shadow. Photorealistic fabric texture.',
    'No text, no logo, no watermark, no props, no extra items, no people.',
    'Output a square product photo.',
  ].join('\n');
}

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

/**
 * 把裁剪图/单品照还原成干净的白底商品图。
 * 带版型属性时以属性为准重塑版型（用户可在衣柜里改属性）；没有版型属性时保留 Image 1 的真实版型。
 * 被遮挡的单品按可见部分补全，绝不抄外层衣服。
 * detailCount > 0 时说明 Image 2..N 是同一件衣服的细节特写，细节以它们为准。
 */
export function buildGarmentPrompt(
  subcategory: string,
  color?: string,
  attributes?: GarmentAttributes,
  detailCount = 0,
  options: GarmentPromptOptions = {},
): string {
  const category = findSubcategory(subcategory)?.category;
  // 假发只保留假发本身（去脸/头模/支架），不套单件版型蓝图和通用单件衣物的措辞。
  if (category === 'wigs') {
    return buildWigGarmentPrompt(color, options.pattern, detailCount);
  }
  // 整套造型是一整身 look，有自己的整身提示词；即使旧数据带了单件版型属性或蓝图也不使用。
  if (category === 'costume') {
    return buildCostumeGarmentPrompt(color, options.pattern, detailCount, options.legsBare);
  }
  if (options.blueprint)
    return buildBlueprintGarmentPrompt(subcategory, color, attributes, detailCount, options.pattern);
  const detail = describeGarmentDetail(subcategory, color, undefined, options.pattern);
  const shape = describeGarmentShapeInstructionsEn(attributes);
  // 围巾 / 领带只谈尺寸与宽度，鞋只谈鞋跟/靴筒，不提肩缝、袖长、下摆这类上衣措辞。
  const accessoryShape = category === 'scarves' || category === 'ties' || category === 'shoes';
  const occluded = canReconstructOccludedGarment(attributes, category);
  const visibleParts = describeVisiblePartsEn(attributes?.visibleParts);
  const occluder = occluded ? occluderReferenceEn(attributes) : '';
  const template = occluded ? garmentStructureTemplateEn(subcategory, category) : undefined;
  const hint = occluded ? attributes?.reconstructionHint?.replace(/\s+/g, ' ').trim() : '';
  const lines = [
    `Extract the garment from Image 1 and turn it into a clean standalone product photo of ${detail}.`,
    occluded
      ? `Image 1 shows only the visible parts of this garment${visibleParts ? ` (${visibleParts})` : ''}, with ${occluder || 'other clothing or the wearer'} covering the rest.`
      : 'If a person is wearing or holding the garment, remove the person, hands, body, other clothing and the background completely.',
    occluded
      ? 'Reconstruct a complete, coherent garment, inferring the hidden portions only from the material, colour, construction and design shown in the visible parts.'
      : 'Keep only this single garment.',
    ...(template ? [garmentStructureTemplateLine(template)] : []),
    ...(hint
      ? [
          `USER NOTES FOR THE HIDDEN PARTS — the user knows this garment and may be adding their own judgment: "${hint}". Apply these notes to the portions covered in Image 1 and treat them as authoritative over guesses from the visible parts. They do not override clear evidence in Image 1: keep every visible color and design detail exactly as shown, and do not add features the notes do not ask for or invent hidden details the notes rule out.`,
        ]
      : []),
    'Show it flat-laid or naturally standing upright, front view, centered, filling about 80% of the frame.',
    'Keep the exact same color, pattern, print, buttons, zipper, collar, fabric texture and design details as in Image 1. Do not redesign these design details.',
    ...(detailCount > 0
      ? [
          `${detailCount === 1 ? 'Image 2 is a close-up detail photo' : `Images 2-${detailCount + 1} are close-up detail photos`} of the same garment. Use ${detailCount === 1 ? 'it' : 'them'} to reproduce the exact fabric texture, weave or knit, pattern, print, buttons, zipper, trims, stitching and labels ${detailCount === 1 ? 'it shows' : 'they show'}. Where a detail photo and Image 1 show the same detail differently, follow the detail photo. ${detailCount === 1 ? 'It only describes' : 'They only describe'} details: the garment's overall cut, color and shape still come from Image 1 and any fit/shape instructions below. Do not copy the background, hands, hangers or props from the detail ${detailCount === 1 ? 'photo' : 'photos'}.`,
        ]
      : []),
    shape.length > 0
      ? accessoryShape
        ? [
            'GARMENT SIZE AND PROPORTIONS — HIGHEST PRIORITY. This description is authoritative and overrides the width and length visible in Image 1: draw the item at the width and length described below, even where the photo appears different.',
            ...shape,
            'The resulting width and length must be clearly visible in the product photo.',
          ].join(' ')
        : [
            "GARMENT FIT AND SHAPE — HIGHEST PRIORITY. This description is authoritative and overrides the cut visible in Image 1: reshape the garment's silhouette, width, length, shoulder seam position, sleeve length, cuff position and hem landing to match it, even where the photo shows a different cut.",
            ...shape,
            'The resulting shape must be clearly visible in the product photo.',
          ].join(' ')
      : accessoryShape
        ? 'Preserve the real size and proportions seen in Image 1: the same width and length. Do not shorten, lengthen, widen or reshape it into a more standard or flattering product silhouette.'
        : 'Preserve the real cut and proportions seen in Image 1: the same width, length, shoulder seam position, sleeve length, cuff position and hem landing. Do not slim, taper, lengthen, shorten, crop, flare or reshape it into a more standard or flattering product silhouette. A garment that looks loose, boxy, short or asymmetric must stay that way.',
    ...(occluded
      ? [
          'The garment covering it is NOT part of this garment. Never copy the covering garment\'s colour, knit or fabric texture, collar, cuffs or shape; the result must be this garment itself, not the covering garment or a hybrid.',
          'Do not add decoration, logos or design features that the visible parts do not support. If the visible evidence does not establish the full outline, use the simplest continuous garment consistent with it.',
        ]
      : []),
    'Pure plain white background with soft, even studio lighting and a subtle natural shadow. Photorealistic fabric texture.',
    'No text, no logo, no watermark, no props, no extra items, no people.',
    'Output a square product photo.',
  ];
  return lines.join('\n');
}

/**
 * 按当前中转协议组装请求体：gemini 走 inlineData，media 走 params.images（与姿势生成一致）。
 * 带版型蓝图时顺序为 蓝图 → 原单品照 → 细节图；否则仍是 原单品照 → 细节图。
 */
export function buildGarmentRequest(
  prompt: string,
  source: GarmentSource,
  config: RelayConfig,
  detailImages: GarmentSource[] = [],
  blueprint?: GarmentSource,
): Record<string, unknown> {
  if (source.bytes.length === 0) throw new Error('[garment] 参考图为空');
  if (blueprint && blueprint.bytes.length === 0) throw new Error('[garment] 版型蓝图为空');
  if (detailImages.length > WARDROBE_MAX_DETAILS) {
    throw new Error(`[garment] 细节图最多 ${WARDROBE_MAX_DETAILS} 张`);
  }
  for (const detail of detailImages) {
    if (detail.bytes.length === 0) throw new Error('[garment] 细节图为空');
  }

  const ordered: GarmentSource[] = blueprint ? [blueprint, source, ...detailImages] : [source, ...detailImages];
  const model = config.model;
  if (config.protocol === 'gemini') {
    const labels = blueprint ? ['shape blueprint', 'source'] : ['source'];
    const images = ordered.map((image, index) => ({
      label: labels[index] ?? `detail ${index - labels.length + 1}`,
      mime: image.mime,
      bytes: image.bytes,
    }));
    return buildGeminiImageBody(prompt, images, {
      aspectRatio: GARMENT_ASPECT_RATIO,
      imageSize: GARMENT_RESOLUTION,
    });
  }

  const isBanana = /banana/i.test(model);
  const params: Record<string, unknown> = {
    images: ordered.map((image) => toDataUrl(image.bytes, image.mime)),
    ...(isBanana
      ? { aspectRatio: GARMENT_ASPECT_RATIO, imageSize: GARMENT_RESOLUTION }
      : { aspect_ratio: GARMENT_ASPECT_RATIO, resolution: GARMENT_RESOLUTION, quality: 'auto' }),
  };
  const version = relayVersionParam(model, config.version);
  if (version) params.version = version;
  return { model, prompt, params };
}

/** 调用前检查凭证；缺 Key 时抛 RunBlockedError（400）。 */
export function assertGarmentReady(config: AppConfig): void {
  if (!hasRelayBaseUrl(config.relay)) {
    throw new RunBlockedError(RELAY_BASE_URL_MISSING_MESSAGE);
  }
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成单品图需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeGarmentRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `garment-${stamp}-${suffix}`;
}

export interface GarmentGenerationInput {
  /** 参考图：通常是照片里裁出来的单品图。 */
  image: Buffer;
  /** 同一件衣服的细节特写，作为附加参考图（Image 2..N），最多 4 张。 */
  detailImages?: Buffer[];
  subcategory: string;
  color?: string;
  pattern?: string;
  garmentAttributes?: GarmentAttributes;
  /** 仅整套造型：true 表示照片里腿是裸腿，false 表示造型自带袜类；缺省按图判断。 */
  legsBare?: boolean;
  config: AppConfig;
  /** 测试注入；默认走真实中转。 */
  execute?: GarmentExecutor;
  /** 测试注入：生成后的版型校验；默认走中转视觉模型。 */
  shapeVisionExecute?: ShapeVisionExecutor;
  /** 测试注入：版型修补；默认走真实中转生图。 */
  shapeRepairExecute?: GarmentExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  /** 托管模式的记账/配额钩子；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
}

export interface GarmentGenerationOutcome {
  record: WardrobeRunRecord;
  /** 成功时为规范化后的 JPEG；失败时为空。 */
  image?: Buffer;
}

/**
 * 重新生成单品图：凭证检查 → 预留额度 → 保存脱敏请求 → 调中转生图 → 下载规范化 → 写运行记录和账本。
 * 结果只返回给调用方，不落 result 文件（用户保存后由衣柜自己落盘）。
 */
export async function runGarmentImageGeneration(input: GarmentGenerationInput): Promise<GarmentGenerationOutcome> {
  const { config, subcategory } = input;
  assertGarmentReady(config);

  const rawDetails = input.detailImages ?? [];
  if (rawDetails.length > WARDROBE_MAX_DETAILS) {
    throw new RunBlockedError(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`, 400);
  }
  let source: Buffer;
  let details: Buffer[];
  try {
    source = await normalizeUploadImage(input.image);
    details = [];
    for (const [index, raw] of rawDetails.entries()) {
      try {
        details.push(await normalizeUploadImage(raw));
      } catch (error) {
        throw new Error(`细节图 ${index + 1}：${describeError(error)}`);
      }
    }
  } catch (error) {
    throw new RunBlockedError(describeError(error), 400);
  }

  const color = input.color?.trim() ?? '';
  const pattern = input.pattern?.trim();
  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makeGarmentRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = relayEstimateCostCny(config.relay);

  // 付费前预留额度：超限时在这里抛出，中转调用不会发生，也不建运行目录。
  input.recorder?.reserve({
    runId,
    kind: 'garment',
    provider: 'relay',
    model: config.relay.model,
    version: config.relay.version,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let image: Buffer | undefined;
  let blueprintUsed = false;

  const subcategoryEntry = findSubcategory(subcategory);
  let blueprint: Awaited<ReturnType<typeof buildShapeBlueprint>>;
  try {
    blueprint = subcategoryEntry
      ? await buildShapeBlueprint({
          categories: [subcategoryEntry.category],
          attributes: input.garmentAttributes,
          subcategory,
        })
      : undefined;
  } catch {
    blueprint = undefined;
  }
  if (blueprint) {
    writeFileSync(join(runDir, 'shape-blueprint.png'), blueprint.png);
    blueprintUsed = true;
  }

  try {
    const body = buildGarmentRequest(
      buildGarmentPrompt(subcategory, color || undefined, input.garmentAttributes, details.length, {
        blueprint: blueprintUsed,
        pattern,
        ...(input.legsBare !== undefined ? { legsBare: input.legsBare } : {}),
      }),
      { bytes: source, mime: 'image/jpeg' },
      config.relay,
      details.map((bytes) => ({ bytes, mime: 'image/jpeg' })),
      blueprint ? { bytes: blueprint.png, mime: 'image/png' } : undefined,
    );
    writeJson(join(runDir, 'request.json'), sanitizeRelayRequest(body));
    const execute = input.execute ?? runRelayRequest;
    result = await execute(config, body);
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      const downloaded = await downloadGenerated(result.resultUrl);
      image = await normalizeUploadImage(downloaded);
    } catch (error) {
      image = undefined;
      result = {
        ...result,
        status: 'failed',
        error: `云端生成成功但结果图片处理失败：${describeError(error)}`,
      };
    }
  }

  // 生成后校验：只看结果图上能看清的版型字段；不一致时用结果图 + 蓝图修一次，绝不再发旧单品照。
  let shapeCheck: ShapeCheckSummary | undefined;
  let shapeRepair: ShapeRepairSummary | undefined;
  if (blueprintUsed && blueprint && image && subcategoryEntry) {
    const targets = targetShapeFields([subcategoryEntry.category], input.garmentAttributes);
    if (targets.length > 0) {
      const label = describeGarmentDetail(subcategory, color || undefined, undefined, pattern);
      const checked = await checkGeneratedShape({
        image,
        mime: 'image/jpeg',
        targets,
        config,
        garmentLabel: label,
        ...(input.shapeVisionExecute ? { execute: input.shapeVisionExecute } : {}),
      });
      // 核对默认关闭（或没配视觉模型）：直接跳过，不写无意义的 unverifiable 记录。
      if (!isShapeCheckSkipReason(checked.reason)) {
        shapeCheck = {
          status: checked.status,
          checkedFields: checked.checkedFields,
          ...(checked.unverifiableFields.length > 0 ? { unverifiableFields: checked.unverifiableFields } : {}),
          mismatches: checked.mismatches,
          ...(checked.reason ? { reason: checked.reason } : {}),
          ...(checked.costCny !== undefined ? { costCny: checked.costCny } : {}),
        };
        if (checked.status === 'mismatch' && checked.mismatches.length > 0) {
          const fields = [...new Set(checked.mismatches.map((mismatch) => mismatch.field))];
          try {
            const prompt = buildShapeRepairPrompt({ mismatches: checked.mismatches, blueprintImageNo: 2 });
            const repairBody = buildShapeEditRequest(
              prompt,
              [
                { bytes: image, mime: 'image/jpeg' },
                { bytes: blueprint.png, mime: 'image/png' },
              ],
              config.relay,
              { aspectRatio: GARMENT_ASPECT_RATIO, resolution: GARMENT_RESOLUTION },
            );
            writeJson(join(runDir, 'shape-repair-request.json'), sanitizeRelayRequest(repairBody));
            const repairExecute = input.shapeRepairExecute ?? runRelayRequest;
            const repairResult = await repairExecute(config, repairBody);
            writeJson(join(runDir, 'shape-repair-response.json'), redactUrlsDeep({
              providerTaskId: repairResult.providerTaskId,
              status: repairResult.status,
              usage: repairResult.usage,
              error: repairResult.error,
            }));
            if (repairResult.status === 'succeeded' && repairResult.resultUrl) {
              const repairedBytes = await normalizeUploadImage(await downloadGenerated(repairResult.resultUrl));
              image = repairedBytes;
              shapeRepair = {
                attempted: true,
                status: 'succeeded',
                fields,
                ...(actualRelayCost(repairResult.usage) !== undefined
                  ? { costCny: actualRelayCost(repairResult.usage) }
                  : {}),
              };
            } else {
              shapeRepair = {
                attempted: true,
                status: 'failed',
                fields,
                ...(repairResult.error ? { error: redactUrlsInText(repairResult.error) } : {}),
              };
            }
          } catch (repairError) {
            shapeRepair = { attempted: true, status: 'failed', fields, error: describeError(repairError) };
          }
        }
      }
    }
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    }),
  );

  const subcategoryName = findSubcategory(subcategory)?.name ?? subcategory;
  const record: WardrobeRunRecord = {
    kind: 'garment',
    runId,
    provider: 'relay',
    model: config.relay.model,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    error,
    estimatedSummary: `单品图 ${subcategoryName}${color ? ` ${color}` : ''} · ${config.relay.model}`,
    subcategory,
    ...(color ? { color } : {}),
    ...(blueprintUsed ? { blueprintUsed: true } : {}),
    ...(shapeCheck ? { shapeCheck } : {}),
    ...(shapeRepair ? { shapeRepair } : {}),
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}
