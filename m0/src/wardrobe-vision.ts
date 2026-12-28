import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  hasVisionBaseUrl,
  resolveVisionApiKey,
  VISION_BASE_URL_MISSING_MESSAGE,
  visionEstimateCostCny,
  type AppConfig,
} from './config.ts';
import {
  GARMENT_BOOT_SHAFT_VALUES,
  GARMENT_CUFF_LANDMARK_VALUES,
  GARMENT_DRAPE_VALUES,
  GARMENT_FIT_VALUES,
  GARMENT_HEEL_HEIGHT_VALUES,
  GARMENT_HEM_LANDMARK_VALUES,
  GARMENT_HEM_SHAPE_VALUES,
  GARMENT_SILHOUETTE_VALUES,
  GARMENT_SLIT_LANDMARK_VALUES,
  GARMENT_SLIT_VALUES,
  GARMENT_SLEEVE_LENGTH_VALUES,
  GARMENT_SCARF_LENGTH_VALUES,
  GARMENT_SCARF_WIDTH_VALUES,
  GARMENT_SOCK_LENGTH_VALUES,
  GARMENT_SOCK_SHEERNESS_VALUES,
  GARMENT_SOCK_STYLE_VALUES,
  GARMENT_TIE_LENGTH_VALUES,
  GARMENT_TIE_WIDTH_VALUES,
  GARMENT_VISIBLE_PART_VALUES,
  canReconstructOccludedGarment,
  filterGarmentAttributesByCategory,
  parseGarmentAttributes,
  type GarmentAttributes,
} from './garment-attributes.ts';
import { asRecord, describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { MAX_CUSTOM_POSE_PROMPT_LENGTH } from './model-presets.ts';
import {
  buildVisionChatBody,
  runChatCompletion,
  sanitizeChatRequest,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';
import { actualRelayCost, toDataUrl } from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { Category, WardrobeRunRecord } from './types.ts';
import { findSubcategory, GARMENT_TAXONOMY } from './wardrobe.ts';

/** 一次照片解析最多保留的单品数。 */
export const MAX_VISION_ITEMS = 10;
/** 识别出的颜色最多保留的字符数（和衣柜 color 字段上限一致）。 */
export const VISION_COLOR_MAX_LENGTH = 40;
/** 识别出的图案最多保留的字符数（和候选图案字段上限一致）。 */
export const VISION_PATTERN_MAX_LENGTH = 40;
/** 裁剪出的单品图长边上限。 */
export const VISION_CROP_MAX_EDGE = 1024;
/** 识别出的动作中文标签最多保留的字符数。 */
export const VISION_ACTION_LABEL_MAX_LENGTH = 20;
/** 模型只给了动作指令没给标签时的回退标签。 */
export const VISION_ACTION_LABEL_FALLBACK = '照片动作';
/** 一次动作最多保留的道具数。 */
export const MAX_VISION_PROPS = 3;
/** 识别出的道具中文标签最多保留的字符数。 */
export const VISION_PROP_LABEL_MAX_LENGTH = 12;
/** 识别出的道具英文描述最多保留的字符数。 */
export const VISION_PROP_DESCRIPTION_MAX_LENGTH = 120;

/** 动作里用到的道具：中文标签用于展示，英文描述和 bbox 用于参考图裁剪与诊断。 */
export interface VisionProp {
  label: string;
  description: string;
  /** 道具在整图里的位置（0-1000 归一化坐标）；缺失或非法时没有。 */
  bbox?: [number, number, number, number];
}

/** 照片里主体的动作：中文标签用于展示，英文姿势指令直接拼进姿势提示词。 */
export interface VisionAction {
  label: string;
  prompt: string;
  /** 动作实际用到的道具；没有时为空数组。 */
  props: VisionProp[];
}

/** 照片主体类型：人物穿搭的主人物、无人物时的展示衣物，或没有可识别主体。 */
export type VisionSubjectType = 'person' | 'garment' | 'none';

/** 视觉模型先确认的照片主体；主体之外的物品会被过滤掉。 */
export interface VisionSubject {
  type: VisionSubjectType;
  /** 主体的一句描述，只作诊断用，不参与过滤。 */
  description?: string;
  /** 主体范围（0-1000 归一化坐标），已交换反序并 clamp；none 或缺失时没有。 */
  bbox?: [number, number, number, number];
}

/** 主体描述最多保留的字符数。 */
const VISION_SUBJECT_DESCRIPTION_MAX_LENGTH = 120;

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 提示词由品类表动态生成，避免品类表和提示词各维护一份。 */
export function buildVisionPrompt(): string {
  const taxonomyLines = GARMENT_TAXONOMY.map((group) => {
    const subs = group.subcategories.map((sub) => `${sub.id} (${sub.name} / ${sub.en})`).join(', ');
    return `- ${group.name}: ${subs}`;
  });
  const single = (values: readonly (string | number)[]): string => values.map((value) => `"${value}"`).join(', ');
  // 外套和下装是「大件」：被遮挡时必须有清晰证据才允许列出，提示词和 planVisionCandidates 共用这一份判断。
  const strictSubcategories = GARMENT_TAXONOMY.flatMap((group) =>
    group.subcategories.filter((sub) => sub.category === 'outwear' || sub.category === 'bottoms'),
  );
  const strictList = strictSubcategories.map((sub) => `${sub.id} (${sub.name})`).join(', ');
  // 动作描述较长，放在 items 之后，避免模型先写完整段动作才输出第一件单品。
  const actionExample = `"action":{"label":"坐椅比耶","prompt":"Sit upright on a plain wooden chair, body angled 30 degrees to the viewer's right, torso turned toward the viewer; rest her right hand on her right hip, elbow out, raise her left hand beside her face in a V sign; both feet flat on the floor, knees together; head tilted slightly to the viewer's left, chin level, gaze at the viewer, bright open-mouth smile with teeth showing, eyes slightly narrowed.","props":[{"label":"木椅","description":"a plain light-brown wooden chair with a slatted back and four straight legs","bbox":[280,520,760,980]}]}`;
  return [
    'You are analyzing a photo to build a personal wardrobe. First confirm the photo\'s subject as described below, then list every wearable garment and accessory that belongs to that subject, and describe the pose of the main person if a person is visible.',
    'STEP 1 — CONFIRM THE SUBJECT before you list anything. Decide what the photo mainly presents and return it in a top-level "subject" object: {"type": "person" | "garment" | "none", "description": a few English words about what the photo mainly shows, "bbox": [x0, y0, x1, y1] on the same 0-1000 normalized scale as item boxes}.',
    '- "person": the photo mainly shows one or more people wearing clothes. The subject is the main person — the largest, most central, fully visible person in the foreground. "bbox" encloses that person from the top of the hair, wig or headwear down to the feet (or to the frame edge when cut off); "description" says what they wear (for example "woman in a beige cardigan"). Ignore every other person.',
    '- "garment": no person is wearing the presented clothes. The subject is the garment or outfit the photo presents — a piece on a hanger, laid flat, or on a mannequin, or a few pieces laid out together as one outfit. "bbox" must enclose that garment or all pieces of the outfit; "description" names it (for example "white shirt on a hanger", "plaid shirt and jeans laid flat"). The subject may also be a wig presented on its own — on a wig stand, on a mannequin head or laid flat: "bbox" encloses the wig itself, from the crown to the ends, never the stand, the mannequin head or its face.',
    '- "none": no wearable garment is presented.',
    'If the photo shows multiple people, the subject is the main person in the foreground; describe only that person and ignore everyone else.',
    'List only items that belong to the subject: worn or carried by the subject person, or — for type "garment" — part of the presented garment or outfit. Never list clothing hanging on a rack, shelf, bed, chair or sofa; clothes seen in a mirror, reflection, photograph, screen or poster; background mannequins; other people\'s clothes; or a garment held up separately — unless that is the confirmed subject itself.',
    'Only include clothing, shoes, bags, hats, glasses, scarves, ties, socks, jewelry, hair accessories and wigs. Do NOT include the person, body, natural hair, background, furniture or any other non-wearable object. Natural hair growing from the person\'s scalp is never a wig and is never listed separately; a visible real wig or hairpiece is a wearable item and is listed separately with subcategory "wig", even when it is worn as part of a costume look.',
    'COSTUME LOOKS (整套造型 — 戏服 / Cosplay) — decide this before the legwear audit and before you list items. Use subcategory "costume" for a cosplay or costume look: an anime, game or film character cosplay, a mascot suit, armour, a stage or performance costume, a character-uniform costume (for example a JK / school-uniform cosplay, a maid costume, a nurse or witch costume), a traditional-style or hanfu-style character costume, or a fantasy full-body look. A cosplay look is one costume even when its pieces look like ordinary garments. Do NOT use "costume" for an ordinary everyday outfit that is not a cosplay or costume: a normal dress is "dress", a jacket is "outerwear", a skirt is "skirt", a shirt with jeans is "shirt" + "jeans". If it is unclear whether the look is a cosplay, use "costume" when you see costume-only elements (headpiece, armour, wings, tail, animal ears, horns, mask or a character-style uniform); otherwise list the ordinary pieces. A wig alone does not make an everyday outfit a costume: a person in ordinary clothes wearing a cosplay wig is listed as the ordinary garments plus one separate "wig" item; a full cosplay look that also has a wig is one "costume" item plus that separate "wig" item.',
    'When the look is a costume, list the ENTIRE look as exactly ONE item with subcategory "costume" and one bbox around the whole look, from the top of the headwear or hair down to the soles of the shoes: the clothing plus every worn piece that belongs to it — upper garments, lower garments (trousers, skirt or shorts), socks or stockings, shoes or boots, leg accessories (garter belts, garters, leg rings, thigh straps, ankle chains or anklets), gloves, scarf, tie, belt, cape, armour, wings, tail, animal ears or horns, hat or headpiece, jewelry (earrings, necklace, bracelet, ring, brooch), hair accessories — and the wig or hairstyle shown (the bbox covers the hair too; never discard a wig because hair is normally not a wearable item). Check every one of these parts against the photo before you answer and include every part that is actually visible: never omit visible jewelry or a visible wig, and never add socks, stockings, tights, leg accessories, gloves, headwear, jewelry or any other piece that is not in the photo. When a real wig is visible, also list it as its own "wig" item as described under WIGS below. Do not list any of those pieces separately except that one separate "wig" item, do not split it into top, skirt, trousers, armour or other pieces, and for this look skip the legwear, layering and accessory splitting rules above.',
    'Costume bbox and color: the bbox must start above the top of the wig, headpiece or hair — never at the neck or shoulders — so the crop keeps the wig, headpiece, earrings and necklace; make it wide enough to include a cape, wings or tail, and stop at the frame edge when the look is cut off. Give one Chinese color name for the whole look (at most 20 characters): the dominant color of the costume clothing, not the skin, hair, wig, props or background. Do NOT include bags or glasses in the costume: list a bag or glasses as their own items with the "bags" / "glasses" subcategory when visible. Handheld props such as weapons, wands, staffs, brooms, plush toys or signs are not wearable — never list them and do not extend the costume bbox to cover them.',
    'A costume photo without a person (on a hanger, on a mannequin or laid flat, subject type "garment") is also ONE costume item with one bbox around the whole costume; a costume that is partly cut off by the frame is still ONE costume item with the bbox around the visible part — never guess pieces outside the frame. When the presented costume visibly includes a wig, also list that wig as a separate "wig" item as described under WIGS. For a costume look still report "legwearCheck" honestly: report "legsVisible" as usual. Set "hosiery" to "none" when the legs are bare skin; set it to the 袜子 subcategory id (for example "tights", "stockings", "knee-high-socks", "socks") when the costume visibly includes worn socks, stockings or tights on the legs, using the same strong and supporting cues as the LEGWEAR AUDIT below (a waistband or stocking edge, mesh or knit texture, an opaque legwear surface distinct from the skin, uniformly matte or greyer legs with no natural knee shading, or fabric creases). For a costume look only, bare, smooth, shiny, even-toned, hairless, retouched or body-painted legs are bare skin — do not judge them as legwear in a costume look. This costume bare-leg rule never applies to an ordinary outfit: ordinary outfits with skin-toned hosiery or 光腿神器 follow the LEGWEAR AUDIT and report and list them as legwear. Either way never list legwear as a separate item: any socks, stockings or tights are part of the costume item. Put the specific observations in "evidence". A costume has no single-garment shape attributes: omit "garmentAttributes" for a costume, or output only occluded / visibleParts when relevant.',
    'WIGS (假发) — a visible wig is a wearable item and gets its own item with subcategory "wig". A wig is artificial hair worn on or attached to the head: a full cosplay wig, a wig with a visible wig cap, lace front, hairline edge or synthetic fibre sheen, a colour or cut that differs from the natural hair visible at the temples, nape or ears, character-shaped hair, or a ponytail, bun or bangs hairpiece clearly separate from the natural hair. A wig presented on a wig stand, a mannequin head or laid flat is also a wig item. Natural hair growing from the person\'s scalp is never a wig, even when it is dyed, styled, long or vividly coloured; if you cannot tell whether the hair is a wig or natural hair, do not list a wig.',
    'In a COSTUME LOOK, still list the costume exactly as described above, and ALSO list its visible real wig as a separate "wig" item. This duplication is intended: the costume keeps its own wig/hairstyle, and the separate wig lets the same hairstyle be worn with other outfits. The costume bbox must still start above the top of the wig and include the hair in the costume crop; the "wig" item has its own tight bbox around only the wig, from the crown and bangs to the ends of the hair, never the face, shoulders or body. Give the wig item its own hair colour (for example 银色), not the clothing colour.',
    'In an ordinary outfit, list a visible real wig as one separate "wig" item alongside the ordinary garments, with its own hair colour and a tight bbox around only the wig. For a standalone wig photo (subject type "garment" — on a wig stand, a mannequin head or laid flat), list one "wig" item; both the subject bbox and the item bbox cover the wig itself, not the stand, the mannequin head or its face. List at most one "wig" item: never list natural hair as a wig, and never list two wigs for one head.',
    'LEGWEAR AUDIT — required before you answer for an ordinary outfit (skip it for a costume look — see COSTUME LOOKS above). Look at the subject person\'s legs and feet as one whole surface, from the hem down to the shoes and toes, and decide whether they are bare skin or covered by legwear. Report this in a top-level "legwearCheck" object: {"legsVisible": true or false, "hosiery": "none" or the subcategory id of the legwear you see, "evidence": the specific observations you relied on, naming the body area when possible}. "hosiery" is "none" or one of the 袜子 group ids (for example "tights", "stockings", "knee-high-socks", "crew-socks", "socks"). Set "legsVisible" to false when the legs are hidden by trousers, a long skirt, the frame edge, or the subject is not a person. An isolated highlight on the shin or knee, smoothness, even tone or retouching alone is NOT legwear evidence: bare legs are often smooth and shiny, have natural shading at the knees and ankles, and vary in tone. Skin-toned hosiery (肉色丝袜, 裸色丝袜, 连裤袜) and fleece-lined skin-tone leggings ("光腿神器") are easy to miss because they can show no edge, seam or sheer shine; judge instead whether the whole leg looks like one even manufactured surface and compare it with exposed skin such as the hands, arms or face under the same light. STRONG cues — any one is enough: a stocking edge, top band or waistband; thick horizontal folds behind a bent knee or fabric bunching at the ankle; a reinforced toe seam, darker toe cap or compressed toes; visible mesh or knit texture; or a sheen or opacity that stops at a clear line. SUPPORTING cues — at least two from different areas or types are needed: colour and finish identical from thigh to ankle with no natural knee redness, knee-back shadow or ankle-bone shading; the leg is distinctly greyer, paler or more yellow than the hands or face in the same light; the whole leg lacks pores, veins, moles or hair while exposed skin shows them; a sheen lies evenly over the leg like a layer instead of following the shin and knee, or both silhouette edges of the leg are slightly darker; or a thick matte, slightly stiff fleece-like surface with rounded knee and ankle contours. If any strong cue is present, or at least two supporting cues from different areas or types are present, "hosiery" must not be "none", "evidence" must name the cues and where you saw them, and the legwear must also be listed as an item in "items". When the whole photo is heavily retouched or beauty-filtered, do not count "no skin detail" as a supporting cue; rely on colour mismatch, fabric folds, contour changes or silhouette edges. If there is only a highlight or smoothness, or only one supporting cue, set "hosiery" to "none" and do not add a legwear item. This audit applies only when "subject"."type" is "person" and the look is an ordinary outfit (not a costume). For a costume look do not list legwear items and do not apply these cues to decide bare legs vs legwear; report "legwearCheck" as described under COSTUME LOOKS instead.',
    'For an ordinary outfit only (never for a costume look): Legwear and hosiery: sheer, nude or skin-toned stockings, pantyhose and tights (肉色丝袜, 裸色丝袜, 连裤袜) — and fleece-lined skin-tone leggings ("光腿神器") — can look like bare legs and are easy to miss. They may be completely opaque and matte with no visible edge, seam or sheer shine, so never decide from the absence of a stocking edge alone. Apply the same strong and supporting cues as in the legwear audit: when a strong cue or at least two supporting cues from different areas are present, list the legwear as a separate item with color (for example 肉色) and sock attributes: use "tights" for waist-to-toe pantyhose or leggings and "stockings" for sheer legwear ending on the thigh. Never omit them as body, and never list legs with only a highlight, smoothness or a single supporting cue as legwear. The costume bare-leg rule (smooth, even-toned or pale legs are bare skin) never applies to an ordinary outfit: when the weighted cues are present, report the hosiery in "legwearCheck" and list it as a separate 袜子 item even when the leg has no visible edge. For a costume look the legwear is part of the costume item and is never listed separately.',
    'Socks and stockings worn under shoes or trousers are still separate items when any part of them is visible at the ankle, above the shoe, or between a hem and the shoe. For a costume look they are part of the costume item and are never listed separately.',
    'For an ordinary outfit only: Layered legwear: socks can be worn over stockings, pantyhose or tights. When you see socks over hosiery, list BOTH as separate items in the 袜子 group — the inner hosiery (for example tights or stockings) and the outer socks — each with its own subcategory, color and sockLength / sockSheerness / sockStyle. Never merge them into one item, and never omit the inner hosiery just because the feet are covered by the outer socks: the inner hosiery visible above or around the outer socks (for example sheer or skin-toned tights on the legs above short socks) must still be listed whenever that leg area shows a strong cue or at least two supporting cues from the legwear audit, even when no edge or boundary is visible. Do not add inner hosiery from smoothness or shine alone. Example: 肉色连裤袜 with 白色短袜 worn over them → two items, one "tights" (color 肉色) and one "socks" (color 白色). For a costume look, never list layered legwear separately; it is part of the costume item.',
    'For an ordinary outfit, Layered outfits: an inner garment that is mostly covered by another garment is still a separate item when it shows at the collar, neckline, cuffs, hem or waist. List it separately; never merge it into the garment covering it.',
    'Accessories over clothes: a scarf, shawl, tie, bag strap or long hair can cover parts of an upper-body or lower-body garment. Never assume a hidden jacket, coat, trousers or skirt is there just because an accessory covers the area.',
    `Outerwear and bottoms are large items — ${strictList} — and they must never be guessed: list one with "occluded": true only when you clearly see its own construction — for outerwear a collar or lapel, shoulder seam, front opening or zip, sleeve, cuff or hem; for bottoms a waistband, fly or closure, pocket, leg or hem. If you can see no such evidence of that garment, do not list it at all.`,
    'For each item choose exactly one subcategory id from this list:',
    ...taxonomyLines,
    'Prefer the most specific skirt or dress style when it is clearly visible: qipao-dress (mandarin collar, diagonal placket, knot buttons), high-low-dress or high-low-skirt (a high-low hem is the defining style), slip-dress, shirt-dress, pinafore-dress, a-line-skirt, pencil-skirt, pleated-skirt, wrap-skirt. Use "dress" or "skirt" only when no specific style clearly fits. Choosing a style category never replaces the hem and slit attributes below.',
    'For the 鞋 group, classify by shoe construction first, not by heel height: sneakers (lace-up, canvas, running or chunky), leather-shoes (oxfords, derbies), pumps (closed-toe, low-cut, slip-on pumps with a pointed or round toe), flats (ballet flats), loafers, mary-janes (closed toe with a strap), boots, sandals (open-toe or strappy shoes, including heeled sandals), slippers (indoor slippers, flip-flops, slides). Record heel height separately in "heelHeight". Do not choose "heels" just because the shoe has a high heel: a closed-toe, low-cut, slip-on shoe with a high heel is "pumps", and an open or strappy high-heeled shoe is "sandals". Use "heels" only when the construction is truly unclear, and "shoes" only when none of these fits.',
    'For the 上装 group, classify tops and outerwear by construction: cardigan (knit, open front), vest (sleeveless layer), blazer (lapels and structured shoulders), trench-coat (belted, water-resistant), coat (heavy long outerwear), down-jacket (quilted padding), leather-jacket (leather). Use "outerwear" only for another jacket that fits none of these. Use "tank-top" for a sleeveless inner top and "polo" for a collared short-sleeve shirt with a placket.',
    'For the 下装 group, choose by the cut that defines the garment: wide-leg-pants, straight-pants, cargo-pants (utility pockets), sweatpants (soft knit, ribbed cuffs or drawstring), leggings (skin-tight), or shorts. Still use jeans, slacks (formal) or casual-pants when fabric or occasion is the defining feature. For shorts, set hemLandmark to upper-thigh or knee, never a full-length hem.',
    'For hats, bags, scarves, ties and glasses, choose by clear structure: beret (soft round flat cap), fedora (brim with pinched crown); bucket-bag (drawstring top), clutch (held in hand, no strap), messenger-bag (flap with long strap), belt-bag (small waist pack); silk-scarf (small smooth square scarf), bandana (printed triangular or square cotton scarf); bow-tie (bow-knot tie), ascot (loosely knotted wide neck scarf); goggles (sports or protective eyewear). Fall back to the generic hat, bag, scarf, tie or glasses type only when no listed structure fits.',
    'For the 袜子 group, choose no-show-socks, over-knee-socks (above the knee), slouch-socks (bunched folds), fishnet-stockings (open mesh) when their length or texture is visible; otherwise keep the existing sock types. List no-show socks only when a visible edge shows at the shoe opening — never assume hidden socks. Still record sockLength and sockStyle from what you see.',
    'Select jewelry by where it is worn, not by its motif: bracelet on the wrist, ring on a finger, brooch pinned to clothing (not a necklace pendant). A brooch is attached to fabric and must not be listed as a necklace. Earrings worn as a left and right pair are one item; separately visible rings or bracelets at different places are separate items.',
    'For the 发饰 group, hairband is a headband worn across the top of the head, hair-clip is clipped into the hair on one side, and hair-tie holds a ponytail or bun. List hair accessories only when clearly visible. A costume still includes its jewelry and hair accessories: keep them inside the costume item and do not list them separately, while bags and glasses stay separate. Hair accessories that are attached to or part of a wig stay inside its "wig" item; removable decorative hair accessories are still listed separately.',
    'Use "costume" (整套造型) as described in COSTUME LOOKS above: a cosplay or costume look is listed as ONE item with subcategory "costume", including every worn piece — socks or stockings, shoes, leg accessories (garter belts, garters, leg rings, thigh straps, ankle chains or anklets), hat or headpiece, jewelry, tie, scarf, gloves — and the wig or hairstyle shown (the bbox covers the hair too; never discard a wig because hair is normally not a wearable item); never list those pieces separately except a visible real wig, which is also listed as its own "wig" item; and Do NOT include bags or glasses in the costume: list a bag or glasses as their own items with the "bags" / "glasses" subcategory when visible. Never use "costume" for an ordinary garment that matches a normal subcategory (a normal dress is "dress", a jacket is "outerwear", a skirt is "skirt").',
    'Classify an occluded item only from its own visible evidence (its collar, cuffs, hem, fabric, buttons, pattern). Never give it the subcategory of the garment covering it. For an inner top hidden under another garment, if the evidence is weak, choose the closest subcategory and still mark it occluded with "occlusionConfidence":"weak". Never do this for outerwear or bottoms: list them only with "occlusionConfidence":"strong", otherwise leave them out.',
    'Also give a short color name in Chinese (for example 白色, 黑色, 牛仔蓝; use 肉色 or 裸色 for skin-toned hosiery), at most 20 characters.',
    'Also give a short pattern name in Chinese (for example 纯色, 条纹, 碎花), or an empty string when the item is plain.',
    'Also give a bounding box around that item in the original photo: [x0, y0, x1, y1], where (x0, y0) is the top-left corner and (x1, y1) is the bottom-right corner, normalized to 0-1000 by the full image width and height (0 = left/top edge, 1000 = right/bottom edge).',
    'For a high-low skirt or dress, the item bbox must include the lowest point of the back hem or train, not stop at the front hem, so the crop does not cut off the back panel.',
    'For an occluded item, draw the box tight around the visible parts that identify it (for example only the collar and cuffs), not around the whole hidden area and never around the garment covering it. Boxes of layered garments may overlap.',
    'List each item once. If the photo shows a single garment on its own (subject type "garment"), return a subject bbox and one item box covering the garment, not the surrounding clothes or objects.',
    'At most 10 items. If there are no wearable items, return an empty items array.',
    'For each item also give a "garmentAttributes" object describing the garment as it really is, not an idealized version:',
    `- "layer": only for tops and outerwear: 0 for an inner/base layer, 1 for a middle layer, 2 for an outer layer, judged by how the garment is actually worn in this photo. Omit it when the photo gives no layering evidence.`,
    `- "layers": an editable suggestion of every layer this garment could plausibly be worn in, judged by garment type, thickness, front opening and construction, not just this photo. Use a sorted array of values from 0, 1, 2 (0 inner, 1 middle, 2 outer); include the observed layer if you gave one. Only output "layers" for tops and outerwear. Examples: cardigan, overshirt, shirt-jacket or lightweight jacket [1, 2]; thin knit or shirt [0, 1]; heavy coat usually [2]; a plain T-shirt [0]. If unsure, return a single layer.`,
    `- "occluded": true if part of this garment is hidden behind or covered by another garment or accessory. "visibleParts": the parts you can actually see, any of ${single(GARMENT_VISIBLE_PART_VALUES)}. When "occluded" is true also give "occlusionConfidence": "strong" or "weak" ("strong" only when the visible parts you can name clearly establish this garment and its type; "weak" when you are partly guessing), and "occludedBy": the subcategory id of the item covering it (for example "scarf", "tie", "outerwear"); omit "occludedBy" when a body part, hair or an object outside the list covers it.`,
    `- For tops, outerwear, dresses and bottoms only: "fit": one of ${single(GARMENT_FIT_VALUES)}; "silhouette": one of ${single(GARMENT_SILHOUETTE_VALUES)}.`,
    `- For tops, outerwear, dresses and bottoms only: "hemLandmark": where the hem ends on the body, one of ${single(GARMENT_HEM_LANDMARK_VALUES)}.`,
    `- For dresses and bottoms only: "hemShape", one of ${single(GARMENT_HEM_SHAPE_VALUES)}. "even" means the front and back hems end at the same level; "high-low" means the front hem is visibly shorter than the back; "asymmetrical" means the left and right sides are uneven. Judge the front and back separately and never average them. When "hemShape" is "high-low", put the shorter FRONT hem in "hemLandmark" and the longer BACK hem in "backHemLandmark" (same values). Give "high-low" only when the back panel is visible extending below the front; if you can see only the front and not the back, omit "hemShape".`,
    `- For dresses and bottoms only: "slit", one of ${single(GARMENT_SLIT_VALUES)}. Inspect the hem for real openings: "side" for one side seam, "both-sides" for both side seams (common on qipao skirts and dresses), "front", "back", or "none" when clearly no slit. Ruffle tiers, pleats and layered hems are not slits. When "slit" is not "none", also give "slitLandmark": where the top of the opening lands on the leg, one of ${single(GARMENT_SLIT_LANDMARK_VALUES)}.`,
    `- For dresses and bottoms only: "backHemLandmark": the back hem landing point when "hemShape" is "high-low", one of ${single(GARMENT_HEM_LANDMARK_VALUES)}; omit it for every other hem shape.`,
    `- For tops, outerwear and dresses only: "sleeveLength": one of ${single(GARMENT_SLEEVE_LENGTH_VALUES)}; "cuffLandmark": where the cuff ends on the arm, one of ${single(GARMENT_CUFF_LANDMARK_VALUES)}.`,
    `- For tops, outerwear, dresses and bottoms only: "drape": how the fabric hangs, one of ${single(GARMENT_DRAPE_VALUES)}.`,
    `- For items in the 袜子 group only: "sockLength" (where the sock or stocking top ends on the leg), one of ${single(GARMENT_SOCK_LENGTH_VALUES)}; "sockSheerness" (how much skin shows through), one of ${single(GARMENT_SOCK_SHEERNESS_VALUES)}; "sockStyle", one of ${single(GARMENT_SOCK_STYLE_VALUES)}.`,
    `- For items in the 围巾 group only: "scarfLength" (where the hanging ends reach when the scarf hangs freely around the neck), one of ${single(GARMENT_SCARF_LENGTH_VALUES)}; "scarfWidth" (the width of the fabric), one of ${single(GARMENT_SCARF_WIDTH_VALUES)}.`,
    `- For items in the 领带 group only: "tieWidth" (the width of the blade), one of ${single(GARMENT_TIE_WIDTH_VALUES)}; "tieLength" (where the tip ends when the knot sits at the collar), one of ${single(GARMENT_TIE_LENGTH_VALUES)}.`,
    `- For items in the 鞋 group only: "heelHeight" (how high the heel is), one of ${single(GARMENT_HEEL_HEIGHT_VALUES)}; "bootShaftHeight" (where the top of the boot shaft ends on the leg; boots only), one of ${single(GARMENT_BOOT_SHAFT_VALUES)}.`,
    'Never output fit, silhouette, hemLandmark, sleeveLength, cuffLandmark or drape for items in the 袜子 group, and never output sockLength, sockSheerness or sockStyle for any other group. Never output scarfLength or scarfWidth for items outside the 围巾 group, and never output tieWidth or tieLength for items outside the 领带 group. Never output heelHeight or bootShaftHeight for items outside the 鞋 group. Never output fit, silhouette, hemLandmark, sleeveLength, cuffLandmark or drape for a costume: a costume is a whole look with several parts and has no single garment shape attributes. Never output sockLength, sockSheerness, sockStyle, heelHeight or bootShaftHeight for a costume either. Never output hemShape, backHemLandmark, slit or slitLandmark for tops, outerwear, costume, wigs, shoes, accessories or socks: these four fields belong only to dresses and bottoms. Hats, bags, glasses, jewelry and wigs have no shape attributes, and shoes have only heelHeight and bootShaftHeight: output only occluded / visibleParts for them when relevant. Never output any shape attribute for a wig.',
    'Only include fit, silhouette, hemLandmark, sleeveLength, cuffLandmark, drape, sockLength, sockSheerness, sockStyle, scarfLength, scarfWidth, tieWidth, tieLength, heelHeight and bootShaftHeight when that part of the garment is clearly visible enough to judge. Omit any attribute you cannot see; never guess typical proportions from the category. "layers" is the exception: it is an editable capability suggestion based on garment type, so still suggest it for tops and outerwear when the garment type is clear. An occluded inner garment usually has only layer/layers, occluded and visibleParts.',
    'For a scarf or tie, give a length only when the hanging ends or the tie tip are visible enough to judge where they land: if the scarf is knotted, tucked, covered or cut off by the frame, omit "scarfLength"; if the tie tip is hidden or cut off by the frame, omit "tieLength". Width can be given whenever the fabric or blade is clearly visible.',
    'Example legwear item, only when a strong cue or two supporting cues are present: {"subcategory":"tights","color":"黑色","bbox":[320,420,680,920],"garmentAttributes":{"sockLength":"waist","sockSheerness":"sheer","sockStyle":"plain"}}.',
    'Bare-leg contrast example (do not list): smooth legs with a highlight along the shins, but natural shading at the knees and ankles and no colour mismatch with the hands → "legwearCheck":{"legsVisible":true,"hosiery":"none","evidence":"shin highlight only; natural knee and ankle shading; leg matches the hands"}.',
    'Skin-toned hosiery / 光腿神器 contrast example (list even without a visible edge): the whole leg is uniformly matte and greyer than her hands, knee shading is gone, and fabric creases at the ankle → "legwearCheck":{"legsVisible":true,"hosiery":"tights","evidence":"uniform grey matte finish vs hands; no knee shading; fabric creases at ankle"} plus a "tights" item with color 肉色.',
    'Example for an ordinary outfit with skin-toned hosiery (光腿神器, list the tights item even without a visible edge): {"subject":{"type":"person","description":"woman in a beige knit top, navy pleated skirt and black loafers with skin-toned tights","bbox":[100,40,900,980]},"legwearCheck":{"legsVisible":true,"hosiery":"tights","evidence":"whole legs uniformly matte and paler than her hands; no knee shading; fabric creases at the ankle"},"items":[{"subcategory":"knit","color":"米色","bbox":[200,150,800,480],"garmentAttributes":{"layer":0,"fit":"regular","silhouette":"straight","hemLandmark":"waist","sleeveLength":"long","cuffLandmark":"wrist","drape":"medium"}},{"subcategory":"pleated-skirt","color":"藏青","bbox":[240,440,760,660],"garmentAttributes":{"fit":"regular","silhouette":"a-line","hemLandmark":"knee"}},{"subcategory":"loafers","color":"黑色","bbox":[300,820,700,960]},{"subcategory":"tights","color":"肉色","bbox":[280,560,720,960],"garmentAttributes":{"sockLength":"waist","sockSheerness":"opaque","sockStyle":"plain"}}],"action":{"label":"正面站立","prompt":"Stand facing the viewer with feet together and arms relaxed at the sides, weight even on both legs, head level, gaze at the viewer with a soft closed-mouth smile.","props":[]}}.',
    'When "subject"."type" is "person", also describe the main person\'s body pose/action, facial expression and any props they use in an "action" object:',
    '- "label": a short Chinese label for the pose, at most 12 characters (for example 侧身叉腰, 正面站立, 坐椅比耶).',
    '- "prompt": one detailed English pose instruction for an image editing model that reproduces the main person\'s pose, facial expression and prop interaction exactly as seen. Write about 55-80 words of plain, concrete English as direct imperative sentences, and never more than 500 characters (budget room for the prop wording). Describe only what is visible: the overall body orientation and angle to the viewer, torso twist or lean, shoulder tilt and hip shift; each arm and hand separately, including elbow bend, where the hand rests and any visible wrist or finger gesture; the leg stance, which leg carries the weight, any bent knee, and the position and direction of each visible foot; head tilt or turn, chin height and gaze direction; and the facial expression, including whether they smile, whether the lips are closed or parted, whether teeth show, how open the eyes are, where they look, and the brow position; for any prop the person uses, name it and say where the hands, feet or body contact it and what supports the weight. Make every left/right explicit as "viewer\'s left/right" or "her/his own left/right"; never leave "left" or "right" ambiguous. If a limb, foot or the face is hidden, turned away or too small to read, describe only what is visible and never guess. Do NOT mention clothing, accessories, hairstyle, background, lighting, camera type, lens, framing or image quality, and do not use vague mood words without a visible cue. Never invent props or actions that need props not visible in the photo; name only props listed in "props", and name every prop listed in "props" in "prompt".',
    '- "props": an array of the inanimate, non-wearable objects the main person visibly holds, sits or stands on, leans against or otherwise uses as part of the pose (for example chair, stool, bicycle, umbrella, book, cup, phone, musical instrument). Always include the array; use [] when there are none. At most 3 props. Exclude clothing, shoes, bags, hats, glasses, jewelry and other wardrobe items (those stay in "items"), background furniture the person does not touch, fixed architecture such as walls, floors, stairs and railings, other people and animals, and large vehicles or buildings. Each prop is {"label": a short Chinese name of at most 12 characters, "description": one English phrase of at most 120 characters describing its type, material, color and shape, "bbox": [x0, y0, x1, y1] on the same 0-1000 normalized scale, enclosing the whole prop including chair legs or bicycle wheels}.',
    '- If the subject is not a person (type "garment" or "none"), set "label" and "prompt" to empty strings and "props" to an empty array.',
    'FINAL CHECK before writing the JSON: (1) for an ordinary outfit, if "legwearCheck"."hosiery" is not "none", "items" must contain that legwear item with its own bbox and sock attributes (sockLength, sockSheerness, sockStyle); for a costume look no legwear item may be listed, and "legwearCheck"."hosiery" is "none" for bare legs or the 袜子 subcategory id when the costume visibly includes worn legwear; (2) if the legs show a strong legwear cue, or at least two supporting cues from different areas or types, "legwearCheck"."hosiery" must not be "none"; if the sighting is only smooth or shiny skin, or only one supporting cue, it must not produce a legwear item; a missing stocking edge is not a reason to set "hosiery" to "none" when the weighted cues are present; (3) a legwear item\'s bbox covers the legs or feet it occupies; (4) "subject" is present and every item in "items" belongs to the subject, with its bbox inside the subject bbox or overlapping it for an item worn at the edge (such as a bag in the hand); (5) "legwearCheck" and "action" describe only the subject person, "action" is empty when the subject is not a person, every prop in "action"."props" is named in "action"."prompt", and every prop named in "action"."prompt" is listed in "action"."props"; (6) a costume look lists exactly one "costume" item and no separate legwear, shoe, hat, headwear, jewelry, hair accessory, scarf, tie, glove or clothing item — only bags and glasses stay separate, plus one separate "wig" item when a real wig is visible; the costume bbox still covers the whole look including the wig, headpiece and jewelry, from the top of the wig or headwear to the soles of the shoes; (7) a "wig" item appears only when a real wig is visible, never for natural hair, and its bbox covers only the wig (never the face, shoulders or body); in a costume look the wig item must not replace or shorten the costume bbox.',
    'Reply with JSON only, no markdown, no explanation, in exactly this shape (subject and legwearCheck first, items next, action last so items arrive as early as possible):',
    `{"subject":{"type":"person","description":"woman in a beige cardigan standing in a clothing store","bbox":[80,40,920,980]},"legwearCheck":{"legsVisible":true,"hosiery":"tights","evidence":"waistband above the hem and a stocking edge at the ankle"},"items":[{"subcategory":"knit","color":"米色","bbox":[100,180,900,640],"garmentAttributes":{"layer":2,"layers":[1,2],"fit":"loose","silhouette":"boxy","hemLandmark":"hip","sleeveLength":"long","cuffLandmark":"wrist","drape":"medium"}},{"subcategory":"shirt","color":"白色","bbox":[360,180,640,280],"garmentAttributes":{"layer":0,"occluded":true,"visibleParts":["collar","cuff"],"occlusionConfidence":"weak","occludedBy":"outerwear"}},{"subcategory":"outerwear","color":"藏青","bbox":[120,260,880,560],"garmentAttributes":{"layer":2,"layers":[1,2],"occluded":true,"occlusionConfidence":"strong","occludedBy":"scarf","visibleParts":["collar","sleeve","hem"],"silhouette":"boxy","hemLandmark":"hip"}},{"subcategory":"tights","color":"黑色","bbox":[320,600,680,960],"garmentAttributes":{"sockLength":"waist","sockSheerness":"sheer","sockStyle":"plain"}}],${actionExample}}`,
    'Example for a bare-legged cosplay look (ONE costume item plus the separate wig item, bare legs are skin, "hosiery" is "none", no separate legwear or shoe items): {"subject":{"type":"person","description":"cosplayer in a red costume with a silver wig, gold earrings and a necklace","bbox":[60,20,940,990]},"legwearCheck":{"legsVisible":true,"hosiery":"none","evidence":"bare legs with natural knee shading and no stocking edge"},"items":[{"subcategory":"costume","color":"红色","bbox":[70,30,930,980]},{"subcategory":"wig","color":"银色","bbox":[300,30,700,260]}],"action":{"label":"正面站立","prompt":"Stand facing the viewer with feet together and arms relaxed at the sides, weight even on both legs, head level, gaze at the viewer with a soft closed-mouth smile.","props":[]}}.',
    'Example for a cosplay look that visibly includes stockings (ONE costume item plus the separate wig item, "hosiery" names the legwear seen on the legs, still no separate legwear item): {"subject":{"type":"person","description":"cosplayer in a white costume with a silver wig","bbox":[60,20,940,990]},"legwearCheck":{"legsVisible":true,"hosiery":"tights","evidence":"white opaque tights evenly covering the legs with a waistband above the hem and no natural knee shading"},"items":[{"subcategory":"costume","color":"白色","bbox":[70,30,930,980]},{"subcategory":"wig","color":"银色","bbox":[300,30,700,260]}],"action":{"label":"正面站立","prompt":"Stand facing the viewer with feet together and arms relaxed at the sides, weight even on both legs, head level, gaze at the viewer with a soft closed-mouth smile.","props":[]}}.',
    `Example for a single garment photo: {"subject":{"type":"garment","description":"white shirt on a hanger","bbox":[240,120,760,880]},"legwearCheck":{"legsVisible":false,"hosiery":"none","evidence":"no person visible"},"items":[{"subcategory":"shirt","color":"白色","bbox":[250,130,750,870]}],"action":{"label":"","prompt":"","props":[]}}.`,
    `Example for a standalone wig photo: {"subject":{"type":"garment","description":"silver cosplay wig on a wig stand","bbox":[180,60,820,940]},"legwearCheck":{"legsVisible":false,"hosiery":"none","evidence":"no person visible"},"items":[{"subcategory":"wig","color":"银色","bbox":[180,60,820,940]}],"action":{"label":"","prompt":"","props":[]}}.`,
  ].join('\n');
}

/** 模型在输出顶层给出的腿部核查结果：腿上是否露出、看到什么袜类、依据。 */
export interface VisionLegwearCheck {
  legsVisible?: boolean;
  hosiery?: string;
  evidence?: string;
}

/** 宽松解析 legwearCheck：只保留类型正确的字段；没有任何有效字段时返回 undefined。 */
export function parseLegwearCheck(raw: unknown): VisionLegwearCheck | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const check: VisionLegwearCheck = {};
  if (typeof record.legsVisible === 'boolean') check.legsVisible = record.legsVisible;
  if (typeof record.hosiery === 'string') {
    const hosiery = record.hosiery.trim().toLowerCase();
    if (hosiery) check.hosiery = hosiery;
  }
  if (typeof record.evidence === 'string') {
    const evidence = record.evidence.trim();
    if (evidence) check.evidence = evidence.slice(0, 120);
  }
  return Object.keys(check).length > 0 ? check : undefined;
}

/** 宽松解析顶层 subject：type 必须是 person / garment / none，其余整段丢弃。 */
export function parseVisionSubject(raw: unknown): VisionSubject | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const type = typeof record.type === 'string' ? record.type.trim().toLowerCase() : '';
  if (type !== 'person' && type !== 'garment' && type !== 'none') return undefined;
  if (type === 'none') return { type: 'none' };
  const subject: VisionSubject = { type };
  const description = normalizeActionText(record.description);
  if (description) subject.description = description.slice(0, VISION_SUBJECT_DESCRIPTION_MAX_LENGTH);
  const bbox = normalizedBbox(record.bbox);
  if (bbox && bbox[2] > bbox[0] && bbox[3] > bbox[1]) subject.bbox = bbox;
  return subject;
}

export type VisionOutputParse =
  | {
      ok: true;
      items: unknown[];
      action: VisionAction | null;
      legwearCheck?: VisionLegwearCheck;
      subject?: VisionSubject;
    }
  | { ok: false; error: string };

function normalizeActionText(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

/** 从视觉模型输出里取动作道具：中文标签 + 英文描述 + 可选 bbox；缺标签或非法的项丢弃。 */
export function parseVisionProps(raw: unknown): VisionProp[] {
  if (!Array.isArray(raw)) return [];
  const props: VisionProp[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (props.length >= MAX_VISION_PROPS) break;
    const record = asRecord(value);
    if (!record) continue;
    const label = normalizeActionText(record.label).slice(0, VISION_PROP_LABEL_MAX_LENGTH);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const description = normalizeActionText(record.description).slice(0, VISION_PROP_DESCRIPTION_MAX_LENGTH);
    const bbox = normalizedBbox(record.bbox);
    const validBbox = bbox && bbox[2] > bbox[0] && bbox[3] > bbox[1] ? bbox : undefined;
    props.push({ label, description, ...(validBbox ? { bbox: validBbox } : {}) });
  }
  return props;
}

/** 从视觉模型输出里取动作：中文标签 + 英文姿势指令 + 道具；没有有效指令时返回 null。 */
export function parseVisionAction(raw: unknown): VisionAction | null {
  const record = asRecord(raw);
  if (!record) return null;
  const prompt = normalizeActionText(record.prompt).slice(0, MAX_CUSTOM_POSE_PROMPT_LENGTH);
  if (!prompt) return null;
  const label =
    normalizeActionText(record.label).slice(0, VISION_ACTION_LABEL_MAX_LENGTH) || VISION_ACTION_LABEL_FALLBACK;
  return { label, prompt, props: parseVisionProps(record.props) };
}

/** 从模型文本里取出 JSON：兼容 Markdown 代码围栏和前后说明文字。 */
export function parseVisionOutput(text: string): VisionOutputParse {
  let cleaned = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fence) cleaned = fence[1]!.trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: '视觉模型没有返回 JSON' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return { ok: false, error: '视觉模型返回的 JSON 无法解析' };
  }
  const record = asRecord(parsed);
  if (!record || !Array.isArray(record.items)) {
    return { ok: false, error: '视觉模型返回的 JSON 缺少 items 数组' };
  }
  const legwearCheck = parseLegwearCheck(record.legwearCheck);
  const subject = parseVisionSubject(record.subject);
  return {
    ok: true,
    items: record.items,
    action: parseVisionAction(record.action),
    ...(legwearCheck ? { legwearCheck } : {}),
    ...(subject ? { subject } : {}),
  };
}

/**
 * 模型在 legwearCheck 里判断腿上有袜类、却没把它列进 items 时给一条核对提示；
 * 已列出袜类、判断为 none、腿没露出来、主体不是人物或 hosiery 不是袜类细分时不给提示。
 */
export function legwearAuditWarnings(
  check: VisionLegwearCheck | undefined,
  candidates: ReadonlyArray<{ category: Category | null; subcategory?: string | null }>,
  subject?: VisionSubject,
): string[] {
  if (subject && subject.type !== 'person') return [];
  if (!check || check.legsVisible === false || !check.hosiery || check.hosiery === 'none') return [];
  const legwear = findSubcategory(check.hosiery);
  if (!legwear || legwear.category !== 'socks') return [];
  // 整套造型把袜子算在整套里，不算漏袜类。
  if (candidates.some((candidate) => candidate.subcategory === 'costume')) return [];
  if (candidates.some((candidate) => candidate.category === 'socks')) return [];
  return [`识别提示：模型判断腿部穿着${legwear.name}，但没有列为单品，请核对是否漏了袜类`];
}

/**
 * 整套造型候选的裸腿结论：人物照片、腿露出且没判出袜类 → true（裸腿是身体，不应画进造型参考图）；
 * 判出袜类 → false（袜类是造型的一部分，要保留）；腿没露出、非人物或缺结论 → undefined（不约束）。
 */
export function costumeLegsBare(
  check: VisionLegwearCheck | undefined,
  subject?: VisionSubject,
): boolean | undefined {
  if (subject && subject.type !== 'person') return undefined;
  if (!check || check.legsVisible === false || !check.hosiery) return undefined;
  if (check.hosiery === 'none') return true;
  const legwear = findSubcategory(check.hosiery);
  if (!legwear || legwear.category !== 'socks') return undefined;
  return false;
}

/**
 * 归一化 bbox（0-1000）→ 像素裁剪区域：反序交换、clamp、最小尺寸、外扩 6% 留边、贴边时向内平移。
 * bbox 不是 4 个有限数字时返回 undefined。
 */
export function resolveBbox(bbox: unknown, imageWidth: number, imageHeight: number): CropRect | undefined {
  if (!Array.isArray(bbox) || bbox.length !== 4) return undefined;
  if (!bbox.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined;
  if (!(imageWidth > 0) || !(imageHeight > 0)) return undefined;

  let [x0, y0, x1, y1] = bbox as [number, number, number, number];
  if (x1 < x0) [x0, x1] = [x1, x0];
  if (y1 < y0) [y0, y1] = [y1, y0];
  const clamp = (value: number): number => Math.min(1000, Math.max(0, value));
  x0 = clamp(x0);
  x1 = clamp(x1);
  y0 = clamp(y0);
  y1 = clamp(y1);

  let left = Math.floor((x0 / 1000) * imageWidth);
  let top = Math.floor((y0 / 1000) * imageHeight);
  let right = Math.ceil((x1 / 1000) * imageWidth);
  let bottom = Math.ceil((y1 / 1000) * imageHeight);

  const minWidth = Math.max(48, Math.round(imageWidth * 0.04));
  const minHeight = Math.max(48, Math.round(imageHeight * 0.04));
  if (right - left < minWidth) {
    left = Math.round((left + right) / 2 - minWidth / 2);
    right = left + minWidth;
  }
  if (bottom - top < minHeight) {
    top = Math.round((top + bottom) / 2 - minHeight / 2);
    bottom = top + minHeight;
  }

  let width = right - left;
  let height = bottom - top;
  const padX = Math.round(width * 0.06);
  const padY = Math.round(height * 0.06);
  left -= padX;
  top -= padY;
  width += padX * 2;
  height += padY * 2;

  if (width >= imageWidth) {
    left = 0;
    width = imageWidth;
  } else if (left < 0) {
    left = 0;
  } else if (left + width > imageWidth) {
    left = imageWidth - width;
  }
  if (height >= imageHeight) {
    top = 0;
    height = imageHeight;
  } else if (top < 0) {
    top = 0;
  } else if (top + height > imageHeight) {
    top = imageHeight - height;
  }
  if (width <= 0 || height <= 0) return undefined;
  return { left, top, width, height };
}

/**
 * 姿势参考图的裁剪范围：主体人物 bbox 与动作道具 bbox 的并集。
 * 没有道具时只裁主体；有道具但任一道具缺 bbox 时返回 undefined，由调用方使用整张原图，避免只裁人物把道具切掉。
 */
export function resolvePoseReferenceRect(
  subject: VisionSubject | undefined,
  props: readonly VisionProp[],
  imageWidth: number,
  imageHeight: number,
): CropRect | undefined {
  if (!subject?.bbox) return undefined;
  if (props.length === 0) return resolveBbox(subject.bbox, imageWidth, imageHeight);
  const propBoxes = props.map((prop) => prop.bbox);
  if (propBoxes.some((bbox) => !bbox)) return undefined;
  const boxes = [subject.bbox, ...(propBoxes as [number, number, number, number][])];
  const union: [number, number, number, number] = [
    Math.min(...boxes.map((bbox) => bbox[0])),
    Math.min(...boxes.map((bbox) => bbox[1])),
    Math.max(...boxes.map((bbox) => bbox[2])),
    Math.max(...boxes.map((bbox) => bbox[3])),
  ];
  return resolveBbox(union, imageWidth, imageHeight);
}

export interface VisionCandidatePlan {
  subcategory: string | null;
  category: Category | null;
  color: string;
  pattern?: string;
  garmentAttributes?: GarmentAttributes;
  /** 仅整套造型候选：true 表示照片里腿是裸腿，false 表示造型自带袜类；缺省表示无法判断。 */
  legsBare?: boolean;
  /** null 表示不裁剪，直接用整张规范化图。 */
  rect: CropRect | null;
}

export interface VisionPlanResult {
  candidates: VisionCandidatePlan[];
  warnings: string[];
  /** 是否需要按 bbox 裁剪（多件，或主体为单件衣物且主体框明显小于整图时为 true）。 */
  cropped: boolean;
}

/**
 * 识别阶段的属性：不保留 reconstructed（只有单品图重生成成功后才会由前端置位），
 * 丢掉不属于该品类的字段，并校验遮挡物确实是品类表里的细分（也不能是它自己）。
 */
function parseVisionAttributes(
  raw: unknown,
  category: Category | undefined,
  subcategoryId: string | undefined,
): GarmentAttributes | undefined {
  const parsed = parseGarmentAttributes(raw);
  if (!parsed) return undefined;
  delete parsed.reconstructed;
  if (parsed.occludedBy !== undefined) {
    const occluder = findSubcategory(parsed.occludedBy);
    if (!occluder || occluder.id === subcategoryId) delete parsed.occludedBy;
  }
  const filtered = filterGarmentAttributesByCategory(parsed, category);
  return filtered && Object.keys(filtered).length > 0 ? filtered : undefined;
}

/** 归一化原始 bbox（只做反序交换和 clamp），用于叠穿重叠判断，不受裁剪外扩影响。 */
function normalizedBbox(bbox: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(bbox) || bbox.length !== 4) return undefined;
  if (!bbox.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined;
  let [x0, y0, x1, y1] = bbox as [number, number, number, number];
  if (x1 < x0) [x0, x1] = [x1, x0];
  if (y1 < y0) [y0, y1] = [y1, y0];
  const clamp = (value: number): number => Math.min(1000, Math.max(0, value));
  return [clamp(x0), clamp(y0), clamp(x1), clamp(y1)];
}

/** 主体过滤：主体框四边外扩比例（与裁剪留边一致）和归一化坐标下的绝对下限。 */
const SUBJECT_FILTER_MARGIN_RATIO = 0.06;
const SUBJECT_FILTER_MARGIN_MIN = 24;
/** 单品框至少这么大比例的面积落在（外扩后的）主体框内才算属于主体。 */
const SUBJECT_FILTER_INSIDE_RATIO = 0.6;
/** 主体为单件衣物时，主体框面积达到整图该比例就不裁剪，继续用整张原图。 */
const SINGLE_SUBJECT_CROP_SKIP_AREA_RATIO = 0.95;

/** 把归一化 bbox 四边外扩后 clamp 到 0-1000。 */
function expandNormalizedBbox(
  bbox: [number, number, number, number],
  ratio: number,
  min: number,
): [number, number, number, number] {
  const [x0, y0, x1, y1] = bbox;
  const padX = Math.max(min, (x1 - x0) * ratio);
  const padY = Math.max(min, (y1 - y0) * ratio);
  const clamp = (value: number): number => Math.min(1000, Math.max(0, value));
  return [clamp(x0 - padX), clamp(y0 - padY), clamp(x1 + padX), clamp(y1 + padY)];
}

/** 判断单品原始 bbox 是否属于主体；零面积框按中心点判断。 */
function isItemInsideSubject(
  itemBbox: [number, number, number, number],
  subjectBbox: [number, number, number, number],
): boolean {
  const [ix0, iy0, ix1, iy1] = itemBbox;
  const [sx0, sy0, sx1, sy1] = subjectBbox;
  const itemArea = (ix1 - ix0) * (iy1 - iy0);
  if (itemArea <= 0) {
    const cx = (ix0 + ix1) / 2;
    const cy = (iy0 + iy1) / 2;
    return cx >= sx0 && cx <= sx1 && cy >= sy0 && cy <= sy1;
  }
  const overlapX = Math.max(0, Math.min(ix1, sx1) - Math.max(ix0, sx0));
  const overlapY = Math.max(0, Math.min(iy1, sy1) - Math.max(iy0, sy0));
  return (overlapX * overlapY) / itemArea >= SUBJECT_FILTER_INSIDE_RATIO;
}

interface SubjectFilterResult {
  active: boolean;
  items: unknown[];
  dropped: number;
}

/** 按确认的主体过滤 items：能判定落在主体之外的丢弃；没有可判定 bbox 的保留。 */
function filterItemsBySubject(rawItems: unknown[], subject: VisionSubject | undefined): SubjectFilterResult {
  if (!subject || subject.type === 'none' || !subject.bbox) {
    return { active: false, items: rawItems, dropped: 0 };
  }
  const subjectBbox = normalizedBbox(subject.bbox);
  if (!subjectBbox) return { active: false, items: rawItems, dropped: 0 };
  const expanded = expandNormalizedBbox(subjectBbox, SUBJECT_FILTER_MARGIN_RATIO, SUBJECT_FILTER_MARGIN_MIN);
  const items: unknown[] = [];
  let dropped = 0;
  for (const raw of rawItems) {
    const record = asRecord(raw);
    const itemBbox = record ? normalizedBbox(record.bbox) : undefined;
    if (itemBbox && !isItemInsideSubject(itemBbox, expanded)) {
      dropped += 1;
      continue;
    }
    items.push(raw);
  }
  return { active: true, items, dropped };
}

interface ParsedVisionItem {
  subcategory: string | null;
  category: Category | null;
  color: string;
  pattern?: string;
  garmentAttributes?: GarmentAttributes;
  rect: CropRect | undefined;
  bbox: [number, number, number, number] | undefined;
}

/** 单件原始识别结果 → 品类、颜色、属性和裁剪框；整批和流式规划共用。 */
function parseVisionRawItem(raw: unknown, imageWidth: number, imageHeight: number): ParsedVisionItem {
  const record = asRecord(raw) ?? {};
  const subRaw = typeof record.subcategory === 'string' ? record.subcategory.trim() : '';
  const sub = subRaw ? findSubcategory(subRaw) : undefined;
  const colorRaw = typeof record.color === 'string' ? record.color.trim() : '';
  const patternRaw = typeof record.pattern === 'string' ? record.pattern.trim().replace(/\s+/g, ' ') : '';
  const rect = resolveBbox(record.bbox, imageWidth, imageHeight);
  return {
    subcategory: sub?.id ?? null,
    category: sub?.category ?? null,
    color: colorRaw.slice(0, VISION_COLOR_MAX_LENGTH),
    ...(patternRaw ? { pattern: patternRaw.slice(0, VISION_PATTERN_MAX_LENGTH) } : {}),
    garmentAttributes: parseVisionAttributes(record.garmentAttributes, sub?.category, sub?.id),
    rect,
    bbox: rect ? normalizedBbox(record.bbox) : undefined,
  };
}

/**
 * 叠穿提示：一框大部分落在另一框内时，提示可能是内搭/外层关系；
 * 只提示，不自动改品类或层数。
 */
function layeredWarnings(items: ParsedVisionItem[]): string[] {
  const warnings: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i]!;
      const b = items[j]!;
      if (!a.bbox || !b.bbox) continue;
      const [ax0, ay0, ax1, ay1] = a.bbox;
      const [bx0, by0, bx1, by1] = b.bbox;
      const areaA = (ax1 - ax0) * (ay1 - ay0);
      const areaB = (bx1 - bx0) * (by1 - by0);
      if (areaA <= 0 || areaB <= 0) continue;
      const ix = Math.max(0, Math.min(ax1, bx1) - Math.max(ax0, bx0));
      const iy = Math.max(0, Math.min(ay1, by1) - Math.max(ay0, by0));
      const intersection = ix * iy;
      if (intersection <= 0) continue;
      const smallArea = Math.min(areaA, areaB);
      const largeArea = Math.max(areaA, areaB);
      // 小框至少六成落在另一框里，且两框大小有明显差距（近乎相同的框不算叠穿）。
      if (intersection / smallArea < 0.6 || largeArea / smallArea < 1.05) continue;

      const occluded = a.garmentAttributes?.occluded === true || b.garmentAttributes?.occluded === true;
      const upperA = a.category === 'tops' || a.category === 'outwear';
      const upperB = b.category === 'tops' || b.category === 'outwear';
      if (occluded) {
        warnings.push(`第 ${i + 1} 件和第 ${j + 1} 件区域重叠，疑似叠穿：请核对内外层和品类`);
      } else if (upperA && upperB) {
        warnings.push(`第 ${i + 1} 件和第 ${j + 1} 件区域重叠但都没有标记被遮挡：可能漏了一件内搭，请核对品类`);
      }
      if (
        occluded &&
        a.subcategory &&
        a.subcategory === b.subcategory
      ) {
        warnings.push(`第 ${i + 1} 件和第 ${j + 1} 件品类相同且互相重叠：被遮挡的内搭可能被认成了外层，请核对品类`);
      }
    }
  }
  return warnings;
}

/**
 * 单件候选的裁剪决定：只有主体为单件衣物、且裁剪后明显小于整图时才裁；
 * 人物照单件、无主体或衣服本来就占满整图时继续用整张原图。
 */
function planSingleCandidate(
  item: ParsedVisionItem,
  cropToSubject: boolean,
  imageArea: number,
): { rect: CropRect | null; warning?: string } {
  if (!cropToSubject) return { rect: null };
  if (!item.rect) {
    return { rect: null, warning: '识别到单件衣物但没有有效的位置信息，已使用整张照片作为正面图' };
  }
  if (item.rect.width * item.rect.height >= imageArea * SINGLE_SUBJECT_CROP_SKIP_AREA_RATIO) return { rect: null };
  return { rect: item.rect };
}

/** 把内部解析结果转成对外的候选计划。 */
function toCandidatePlan(item: ParsedVisionItem, rect: CropRect | null, legsBare?: boolean): VisionCandidatePlan {
  return {
    subcategory: item.subcategory,
    category: item.category,
    color: item.color,
    ...(item.pattern ? { pattern: item.pattern } : {}),
    ...(item.garmentAttributes ? { garmentAttributes: item.garmentAttributes } : {}),
    ...(item.subcategory === 'costume' && legsBare !== undefined ? { legsBare } : {}),
    rect,
  };
}

/** 校验模型输出、映射品类、计算裁剪区域；人物照单件不裁剪，主体为单件衣物时裁到主体。 */
export function planVisionCandidates(
  rawItems: unknown[],
  imageWidth: number,
  imageHeight: number,
  subject?: VisionSubject,
  legwearCheck?: VisionLegwearCheck,
): VisionPlanResult {
  const legsBare = costumeLegsBare(legwearCheck, subject);
  const warnings: string[] = [];
  let items = rawItems;
  // 先按确认的主体过滤，再截断：主体之外的物品不占 10 件名额，也不触发遮挡跳过提示。
  const filtered = filterItemsBySubject(rawItems, subject);
  if (filtered.active && filtered.dropped > 0) {
    warnings.push(
      filtered.items.length === 0
        ? `识别到的 ${filtered.dropped} 件单品都不属于画面主体，已全部忽略；请确认照片主体完整或手动添加单品`
        : `已忽略 ${filtered.dropped} 件不属于画面主体的单品（可能来自背景、其他人物或周围物品），只保留主体上的单品；如有遗漏请手动添加`,
    );
  }
  if (filtered.active) items = filtered.items;
  if (items.length > MAX_VISION_ITEMS) {
    warnings.push(`识别到 ${items.length} 件单品，只保留前 ${MAX_VISION_ITEMS} 件`);
    items = items.slice(0, MAX_VISION_ITEMS);
  }

  const parsed: ParsedVisionItem[] = items.map((raw) => parseVisionRawItem(raw, imageWidth, imageHeight));

  // 被遮挡的外套/下装没有强证据时直接不列候选：不靠补全提示词凭空生成一整件。
  const kept: ParsedVisionItem[] = [];
  for (const item of parsed) {
    if (
      item.garmentAttributes?.occluded === true &&
      !canReconstructOccludedGarment(item.garmentAttributes, item.category ?? undefined)
    ) {
      const name = findSubcategory(item.subcategory ?? '')?.name ?? '单品';
      warnings.push(
        `已跳过一件被遮挡的${item.color ? `${item.color}` : ''}${name}：可见特征不足，无法确认款式；如确有这件单品请手动添加`,
      );
      continue;
    }
    kept.push(item);
  }

  const cropSingle = subject?.type === 'garment';
  const imageArea = imageWidth * imageHeight;

  if (kept.length === 0) return { candidates: [], warnings, cropped: false };
  // 单件照片：人物照仍用整张原图；主体为单件衣物时裁到主体范围。
  if (kept.length === 1) {
    const only = kept[0]!;
    const single = planSingleCandidate(only, cropSingle, imageArea);
    if (single.warning) warnings.push(single.warning);
    return {
      candidates: [toCandidatePlan(only, single.rect, legsBare)],
      warnings,
      cropped: single.rect !== null,
    };
  }

  const valid = kept.filter((item) => item.rect !== undefined);
  const invalidCount = kept.length - valid.length;
  if (invalidCount > 0) warnings.push(`${invalidCount} 件单品的裁剪区域无效，已跳过`);
  if (valid.length === 0) {
    warnings.push('没有识别到有效的单品位置');
    return { candidates: [], warnings, cropped: false };
  }
  if (valid.length === 1) {
    const only = valid[0]!;
    const single = planSingleCandidate(only, cropSingle, imageArea);
    if (single.warning) warnings.push(single.warning);
    return {
      candidates: [toCandidatePlan(only, single.rect, legsBare)],
      warnings,
      cropped: single.rect !== null,
    };
  }
  warnings.push(...layeredWarnings(valid));
  return {
    candidates: valid.map((item) => toCandidatePlan(item, item.rect!, legsBare)),
    warnings,
    cropped: true,
  };
}

/**
 * 流式视觉识别的增量候选规划。单件/多件的裁剪规则依赖整份 items，
 * 因此先持有可用候选，直到第二件可用候选出现或 items 数组闭合，保证结果与整批规划一致。
 */
export class VisionCandidateStreamPlanner {
  private subjectResolved = false;
  private subject: VisionSubject | undefined;
  private legwearRaw: unknown;
  private legwearResolved = false;
  private legsBare: boolean | undefined;
  private pending: unknown[] = [];
  private itemsClosed = false;
  private done = false;
  private accepted = 0;
  private kept: ParsedVisionItem[] = [];
  private usable: ParsedVisionItem[] = [];
  private multi = false;

  constructor(
    private readonly imageWidth: number,
    private readonly imageHeight: number,
  ) {}

  /** 顶层 subject 完整到达后调用；之前缓存的单品会按主体归属重新处理。 */
  setSubject(raw: unknown): VisionCandidatePlan[] {
    if (!this.subjectResolved) {
      this.subjectResolved = true;
      this.subject = parseVisionSubject(raw);
      if (this.legwearResolved) {
        this.legsBare = costumeLegsBare(parseLegwearCheck(this.legwearRaw), this.subject);
      }
    }
    return this.flush();
  }

  /** 顶层 legwearCheck 到达后调用（提示词里它在 items 之前）；只影响后续释放的整套造型候选。 */
  setLegwearCheck(raw: unknown): void {
    this.legwearRaw = raw;
    this.legwearResolved = true;
    if (this.subjectResolved) {
      this.legsBare = costumeLegsBare(parseLegwearCheck(raw), this.subject);
    }
  }

  pushItem(raw: unknown): VisionCandidatePlan[] {
    if (this.done || this.itemsClosed) return [];
    if (!this.subjectResolved) {
      this.pending.push(raw);
      return [];
    }
    return this.accept(raw);
  }

  /** items 数组闭合；只有此时才能按最终件数决定单件规则。 */
  closeItems(): VisionCandidatePlan[] {
    if (this.done) return [];
    this.itemsClosed = true;
    return this.subjectResolved ? this.flush() : [];
  }

  /** 流结束时兜底：若 subject 从未出现，用整批解析出的 subject 解锁剩余候选。 */
  finish(subjectRaw?: unknown): VisionCandidatePlan[] {
    if (this.done) return [];
    if (!this.subjectResolved) {
      this.subjectResolved = true;
      this.subject = parseVisionSubject(subjectRaw);
      if (this.legwearResolved) {
        this.legsBare = costumeLegsBare(parseLegwearCheck(this.legwearRaw), this.subject);
      }
    }
    return this.flush();
  }

  private flush(): VisionCandidatePlan[] {
    const released: VisionCandidatePlan[] = [];
    const pending = this.pending;
    this.pending = [];
    for (const raw of pending) released.push(...this.accept(raw));
    if (this.itemsClosed) released.push(...this.finalizeRemaining());
    return released;
  }

  private accept(raw: unknown): VisionCandidatePlan[] {
    if (this.done) return [];
    const filtered = filterItemsBySubject([raw], this.subject);
    if (filtered.active && filtered.dropped > 0) return [];
    if (this.accepted >= MAX_VISION_ITEMS) return [];
    this.accepted += 1;

    const item = parseVisionRawItem(raw, this.imageWidth, this.imageHeight);
    if (
      item.garmentAttributes?.occluded === true
      && !canReconstructOccludedGarment(item.garmentAttributes, item.category ?? undefined)
    ) {
      return [];
    }
    this.kept.push(item);
    if (!item.rect) return [];
    this.usable.push(item);

    if (!this.multi) {
      if (this.usable.length < 2) return [];
      this.multi = true;
      return this.usable.map((usable) => toCandidatePlan(usable, usable.rect!, this.legsBare));
    }
    return [toCandidatePlan(item, item.rect!, this.legsBare)];
  }

  private finalizeRemaining(): VisionCandidatePlan[] {
    this.done = true;
    if (this.multi || this.kept.length === 0) return [];
    const cropToSubject = this.subject?.type === 'garment';
    const imageArea = this.imageWidth * this.imageHeight;

    if (this.kept.length === 1) {
      const only = this.kept[0]!;
      return [toCandidatePlan(only, planSingleCandidate(only, cropToSubject, imageArea).rect, this.legsBare)];
    }
    if (this.usable.length !== 1) return [];
    // 多件里只有一件有有效位置时，整批规则也回到单件裁剪。
    const only = this.usable[0]!;
    return [toCandidatePlan(only, planSingleCandidate(only, cropToSubject, imageArea).rect, this.legsBare)];
  }
}

export async function cropCandidate(image: Buffer, rect: CropRect): Promise<Buffer> {
  return sharp(image)
    .extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
    .resize({ width: VISION_CROP_MAX_EDGE, height: VISION_CROP_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

/** 调用前检查凭证与视觉模型配置；未配置时抛 RunBlockedError（409）。 */
export function assertVisionReady(config: AppConfig): void {
  if (!config.relay.visionModel?.trim()) {
    throw new RunBlockedError('视觉模型未配置，请联系管理员在“模型设置”中填写', 409);
  }
  if (!hasVisionBaseUrl(config.relay)) {
    throw new RunBlockedError(VISION_BASE_URL_MISSING_MESSAGE, 409);
  }
  if (!resolveVisionApiKey(config.relay)) {
    throw new RunBlockedError('照片解析需要视觉模型 API Key 或中转 API Key');
  }
}

export type VisionExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ChatCompletionResult>;

export interface VisionParseInput {
  /** 用户上传图片的原始字节（已从 data URL 解码）。 */
  image: Buffer;
  config: AppConfig;
  /** 测试注入；默认走真实中转 chat/completions。 */
  execute?: VisionExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  /** 托管模式的记账/配额钩子；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
}

export interface VisionCandidate {
  subcategory: string | null;
  category: Category | null;
  color: string;
  pattern?: string;
  garmentAttributes?: GarmentAttributes;
  /** 仅整套造型候选：true 表示照片里腿是裸腿，false 表示造型自带袜类；缺省表示无法判断。 */
  legsBare?: boolean;
  /** true 表示图片是按 bbox 从原图裁出来的；false 表示直接用整张原图。 */
  cropped: boolean;
  image: Buffer;
}

export interface VisionParseOutcome {
  record: WardrobeRunRecord;
  candidates: VisionCandidate[];
  warnings: string[];
  /** 照片里主体的动作；没有人物、解析失败或识别方不需要动作时为 null。 */
  action: VisionAction | null;
  /** 照片主体人物的裁剪图（长边 ≤1024 的 JPEG），作为自定义姿势生成时的 Image 2 姿势参考；无动作、跳过或裁剪失败时为 undefined。 */
  poseReference?: Buffer;
}

export interface VisionRecognitionInput {
  /** 已经规范化过的 JPEG；模型、坐标和裁剪共用这同一张图。 */
  image: Buffer;
  /** 图片宽高；省略时由共享核心读取 metadata。 */
  width?: number;
  height?: number;
  config: AppConfig;
  /** 测试注入；默认走真实中转 chat/completions。 */
  execute?: VisionExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  /** 托管模式的记账/配额钩子；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
  /** 是否解析动作并裁剪姿势参考图；买前候选识别不需要，默认 true。 */
  withPoseReference?: boolean;
  /** 账本摘要前缀，默认“视觉识别”。 */
  summaryLabel?: string;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeVisionRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `vision-${stamp}-${suffix}`;
}

function wantsJsonModeRetry(result: ChatCompletionResult): boolean {
  const error = result.error ?? '';
  return result.status === 'failed' && /HTTP 400/.test(error) && /response_format/i.test(error);
}

/**
 * 共享视觉识别核心：一次视觉调用 → 解析/裁剪所有单品 → 写运行记录和账本。
 * 入参图片必须已经规范化；凭证检查与图片规范化由调用方按各自的失败语义处理。
 */
export async function runVisionRecognition(input: VisionRecognitionInput): Promise<VisionParseOutcome> {
  const { config, image: normalized } = input;
  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel) {
    throw new RunBlockedError('视觉模型未配置，请联系管理员在“模型设置”中填写', 409);
  }
  if (!hasVisionBaseUrl(config.relay)) {
    throw new RunBlockedError(VISION_BASE_URL_MISSING_MESSAGE, 409);
  }
  if (!resolveVisionApiKey(config.relay)) {
    throw new RunBlockedError('照片解析需要视觉模型 API Key 或中转 API Key', 409);
  }
  let width = input.width ?? 0;
  let height = input.height ?? 0;
  if (!width || !height) {
    const meta = await sharp(normalized).metadata();
    width = meta.width ?? 0;
    height = meta.height ?? 0;
  }
  if (!width || !height) throw new RunBlockedError('上传内容不是可识别的图片', 400);
  const withPoseReference = input.withPoseReference !== false;
  const summaryLabel = input.summaryLabel ?? '视觉识别';

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makeVisionRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = visionEstimateCostCny(config.relay);

  // 付费前预留额度：超限时在这里抛出，模型调用不会发生，也不建运行目录。
  input.recorder?.reserve({
    runId,
    kind: 'vision',
    provider: 'relay',
    model: visionModel,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  const runsRootDir = input.runsDir;
  if (runsRootDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const prompt = buildVisionPrompt();
  const imageDataUrl = toDataUrl(normalized, 'image/jpeg');
  const execute = input.execute ?? runChatCompletion;
  let result: ChatCompletionResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let candidates: VisionCandidate[] = [];
  let warnings: string[] = [];
  let action: VisionAction | null = null;
  let poseReference: Buffer | undefined;

  try {
    let body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl });
    writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
    result = await execute(config, body);
    // 部分中转不支持 response_format：明确是 400 且提到它时去掉重试一次。
    if (wantsJsonModeRetry(result)) {
      body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl, jsonMode: false });
      writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
      result = await execute(config, body);
    }

    if (result.status === 'succeeded') {
      const parsed = parseVisionOutput(result.content ?? '');
      if (!parsed.ok) {
        result = { ...result, status: 'failed', error: parsed.error };
      } else {
        const plan = planVisionCandidates(parsed.items, width, height, parsed.subject, parsed.legwearCheck);
        warnings = [...plan.warnings, ...legwearAuditWarnings(parsed.legwearCheck, plan.candidates, parsed.subject)];
        action = withPoseReference && parsed.subject && parsed.subject.type !== 'person' ? null : parsed.action;
        // 动作参考图：按主体人物和动作道具的并集裁剪（没有主体 bbox 或道具缺 bbox 时用整张图），同样压到长边 1024 控制响应体积。
        if (withPoseReference && action) {
          try {
            const rect = resolvePoseReferenceRect(parsed.subject, action.props, width, height);
            poseReference = await cropCandidate(
              normalized,
              rect ?? { left: 0, top: 0, width, height },
            );
          } catch {
            poseReference = undefined;
          }
        }
        for (const candidate of plan.candidates) {
          try {
            const image = candidate.rect ? await cropCandidate(normalized, candidate.rect) : normalized;
            candidates.push({
              subcategory: candidate.subcategory,
              category: candidate.category,
              color: candidate.color,
              ...(candidate.pattern ? { pattern: candidate.pattern } : {}),
              ...(candidate.garmentAttributes ? { garmentAttributes: candidate.garmentAttributes } : {}),
              ...(candidate.legsBare !== undefined ? { legsBare: candidate.legsBare } : {}),
              cropped: candidate.rect !== null,
              image,
            });
          } catch (error) {
            warnings.push(`一件单品的裁剪失败，已跳过：${describeError(error)}`);
          }
        }
        if (plan.candidates.length > 0 && candidates.length === 0) {
          result = { ...result, status: 'failed', error: '单品裁剪失败，请重试' };
        }
      }
    }
  } catch (error) {
    result = { status: 'failed', totalLatencyMs: Date.now() - startedAtMs, error: describeError(error) };
  }

  if (result.status !== 'succeeded') {
    candidates = [];
    action = null;
    poseReference = undefined;
  }
  if (!withPoseReference) {
    action = null;
    poseReference = undefined;
  }
  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      raw: result.rawFinal ?? result.rawSubmit,
    }),
  );

  const record: WardrobeRunRecord = {
    kind: 'vision',
    runId,
    provider: 'relay',
    model: visionModel,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    error,
    estimatedSummary: `${summaryLabel} ${candidates.length} 件 · ${visionModel}`,
    itemCount: candidates.length,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, candidates, warnings, action, ...(poseReference ? { poseReference } : {}) };
}

/**
 * 照片解析一次尝试：凭证检查 → 规范化图片 → 调共享识别核心 → 写运行记录和账本。
 * 模型看的图、坐标依据的图和裁剪用的图是同一张规范化后的 Buffer。
 */
export async function runWardrobeVisionParse(input: VisionParseInput): Promise<VisionParseOutcome> {
  const { config } = input;
  assertVisionReady(config);

  let normalized: Buffer;
  try {
    normalized = await normalizeUploadImage(input.image);
  } catch (error) {
    throw new RunBlockedError(describeError(error), 400);
  }
  const meta = await sharp(normalized).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new RunBlockedError('上传内容不是可识别的图片', 400);

  return runVisionRecognition({
    image: normalized,
    width,
    height,
    config,
    ...(input.execute ? { execute: input.execute } : {}),
    ...(input.runsDir ? { runsDir: input.runsDir } : {}),
    ...(input.recordLedger ? { recordLedger: input.recordLedger } : {}),
    ...(input.recorder ? { recorder: input.recorder } : {}),
  });
}
