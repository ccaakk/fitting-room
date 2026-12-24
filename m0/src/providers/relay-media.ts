import type { AppConfig } from '../config.ts';
import { relayEstimateCostCny, relayVersionParam, type RelayConfig } from '../config.ts';
import {
  describeGarmentAttributesEn,
  describeGarmentShapeInstructionsEn,
  describeVisiblePartsEn,
  type GarmentVisiblePart,
  type BagCarryStyle,
  type OuterwearWearStyle,
} from '../garment-attributes.ts';
import { asRecord, describeError, errorSnippet, HttpError, requestJson, sleep } from '../http.ts';
import type { ProviderRunResult, TestCase } from '../types.ts';

export const RELAY_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const RELAY_MAX_TOTAL_BASE64_BYTES = 30 * 1024 * 1024;
export const RELAY_MAX_BODY_BYTES = 50 * 1024 * 1024;
export const RELAY_MAX_IMAGES = 10;
export const RELAY_MAX_GARMENTS = RELAY_MAX_IMAGES - 1;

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

export function planRelay(testCase: TestCase): RelayPlan {
  const images = testCase.garmentImages;
  if (images.length === 0) fail('至少需要 1 张衣服图');
  if (images.length > RELAY_MAX_GARMENTS) fail(`relay 通道最多 ${RELAY_MAX_GARMENTS} 张衣服图（人物图之外）`);
  if (testCase.identityReference && images.length + 2 > RELAY_MAX_IMAGES) {
    fail(`带身份参考图时最多 ${RELAY_MAX_GARMENTS - 1} 张衣服图（人物图与身份参考图之外）`);
  }
  if (testCase.mode === 'single' && images.length !== 1) fail('single 模式只能有 1 张衣服图');
  if (testCase.mode === 'outfit' && images.length > RELAY_MAX_GARMENTS) fail(`outfit 模式最多 ${RELAY_MAX_GARMENTS} 张衣服图`);

  const aspectRatio = testCase.options?.relayAspectRatio ?? '2:3';
  const resolution = testCase.options?.relayResolution ?? '1K';
  const imageCount = images.length + 1 + (testCase.identityReference ? 1 : 0);
  return { imageCount, aspectRatio, resolution };
}

export function estimateRelayCost(config: AppConfig): number {
  return relayEstimateCostCny(config.relay);
}

export function toDataUrl(bytes: Buffer, mime: string): string {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

/** 上装/外套叠穿时，外层衣服需要知道的「内层是谁、哪些部位要露出来」。 */
interface UpperLayerContext {
  innerImageNo: number;
  innerVisibleParts?: GarmentVisiblePart[];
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
  innerImageNo?: number,
  innerVisibleParts?: GarmentVisiblePart[],
): string {
  const detail = garment.detail?.trim();
  const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
  const start = `Image ${imageNo}: ${detail ?? 'an outerwear piece'}.`;
  const inner = innerImageNo
    ? `the garment in Image ${innerImageNo} (the inner layer)`
    : `the person's existing top`;
  const keepInner = innerImageNo
    ? `Keep the inner garment on the person; do not replace, remove or restyle it.`
    : `Keep the person's pose, body and the rest of their outfit unchanged.`;

  if (style === 'closed') {
    const covered = innerImageNo
      ? `Keep the inner garment on but mostly covered; let it show only where it naturally peeks out at the collar, cuffs or hem.`
      : `The existing top is mostly covered and should show only where it naturally peeks out at the collar, cuffs or hem.`;
    return `${start} Put this jacket or coat on over ${inner} and wear it fully closed: fasten its buttons or zip it up according to its own closure so the front is closed. ${covered} ${keepInner} Do not copy this garment's fabric, colour or collar over the inner garment. Show natural thickness and folds, matching this garment's ${phrase}.`;
  }
  if (style === 'half-open') {
    const opening = innerImageNo
      ? `leaving an open section that shows the inner garment underneath. Keep the inner garment on and visible through the opening; do not replace, remove or restyle it.`
      : `leaving part of the person's existing top visible through the opening. Keep the existing top otherwise unchanged.`;
    return `${start} Put this jacket or coat on over ${inner} and wear it half-open: fasten or zip only part of the front (for example, button or zip it halfway), ${opening} Do not copy this garment's fabric, colour or collar over the inner garment. Show real layering with natural thickness and folds, matching this garment's ${phrase}.`;
  }
  if (style === 'draped') {
    const visible = describeVisiblePartsEn(innerVisibleParts) || 'collar, cuffs and hem where they show';
    const innerRule = innerImageNo
      ? `Keep the inner garment on and visible, including its ${visible}; do not replace, remove or restyle it.`
      : `Keep the existing top visible and unchanged.`;
    return `${start} Drape this jacket or coat over the person's shoulders without putting the arms through the sleeves; both sleeves hang naturally down at the sides and the front stays open. ${innerRule} Keep the person's arms and hands as in Image 1. Match this garment's ${phrase}.`;
  }
  return start;
}

/** 指定包包的携带方式；未指定时沿用旧的「自然携带」文案。 */
function bagCarryLine(
  imageNo: number,
  detail: string | undefined,
  style: BagCarryStyle,
): string {
  const actions: Record<BagCarryStyle, string> = {
    shoulder: 'Wear this bag on one shoulder, with the strap resting on the shoulder and the bag hanging at the person\'s side.',
    crossbody: 'Wear this bag crossbody, with the strap crossing the torso diagonally and the bag resting at the opposite hip.',
    handheld: 'Have the person hold this bag by its top handle in one hand, with the bag hanging at their side.',
    backpack: 'Have the person wear this bag on their back with both shoulder straps on.',
    forearm: 'Carry this bag hooked over the forearm at the crook of the elbow, with the handles resting at the inner elbow.',
    clutch: 'Have the person hold this bag in one hand or tuck it under the arm against the body.',
    wrist: 'Hang this bag from the person\'s wrist by its strap or short handle.',
    front: 'Wear this bag crossbody with the strap crossing the torso and the bag positioned in front of the chest.',
  };
  return `Image ${imageNo}: ${detail ?? 'a bag'}. ${actions[style]} Keep the bag's color, shape and details exact. Adjust only the arm or shoulder position needed to carry it; keep the rest of the pose, body and clothing unchanged. Do not add other bags or props.`;
}

function layeredGarmentLine(
  garment: TestCase['garmentImages'][number],
  imageNo: number,
  context: UpperLayerContext,
): string | undefined {
  const has = (category: string): boolean => garment.categories.includes(category as never);
  const detail = garment.detail?.trim();
  const innerNo = context.innerImageNo;
  const visible = describeVisiblePartsEn(context.innerVisibleParts) || 'collar, cuffs and hem where they show';
  const phrase = matchDetailsPhrase(describeGarmentAttributesEn(garment.garmentAttributes) !== '');
  const rules = `Keep that inner garment on the person; do not replace, remove, hide or restyle it. Keep the inner garment's ${visible} visible; do not copy this garment's fabric, colour or collar over the inner garment's visible parts. Show real layering with natural thickness and folds at the neckline, cuffs and hem, matching this garment's ${phrase}.`;
  if (has('outwear')) {
    if (garment.wearStyle && garment.wearStyle !== 'open') {
      return styledOuterwearLine(garment, imageNo, garment.wearStyle, innerNo, context.innerVisibleParts);
    }
    return `Image ${imageNo}: ${detail ?? 'an outerwear piece'}. Put this jacket or coat on over the garment in Image ${innerNo} (the inner layer). ${rules}`;
  }
  if (has('tops')) {
    return `Image ${imageNo}: ${detail ?? 'a top garment'}. Layer this garment over the garment in Image ${innerNo} (the inner layer). ${rules}`;
  }
  return undefined;
}

function describeGarmentBase(
  garment: TestCase['garmentImages'][number],
  index: number,
  layer?: UpperLayerContext,
): string {
  const imageNo = index + 2; // image 1 is the person
  const categories = garment.categories;
  const has = (category: string): boolean => categories.includes(category as never);
  // detail 由衣柜细分和颜色生成，例如 "a navy dress"；直接替代泛称，避免提示词重复。
  const detail = garment.detail?.trim();

  if (has('dresses')) {
    return `Image ${imageNo}: ${detail ?? 'a dress'}. Replace the person's entire outfit with this dress, keeping the person's legs and footwear visible and natural.`;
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
  if (has('necklaces') || has('earrings')) {
    return `Image ${imageNo}: ${detail ?? 'a piece of jewelry'}. Have the person wear this jewelry in its natural place (necklace around the neck, earrings on the ears), matching its color and size. Keep the person's clothing unchanged.`;
  }
  if (has('scarves')) {
    return `Image ${imageNo}: ${detail ?? 'a scarf'}. Put this scarf around the person's neck over the existing clothing, matching its color, pattern and details. Keep the rest of the outfit unchanged.`;
  }
  if (has('bags')) {
    if (garment.carryStyle) return bagCarryLine(imageNo, detail, garment.carryStyle);
    return `Image ${imageNo}: ${detail ?? 'a bag'}. Have the person carry this bag naturally (on the shoulder, across the body or in hand as the pose allows), matching its color, shape and details. Do not change the pose, clothing or hands otherwise.`;
  }
  if (has('socks')) {
    return `Image ${imageNo}: ${detail ?? 'socks'}. Put these socks on the person's feet, matching their color and details. Keep the person's shoes and the rest of the outfit unchanged.`;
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

/** 全身照里脸很小，明确要求逐项复制而不是生成一张通用脸。 */
export const TRYON_SMALL_FACE_LINE =
  'The face is small in a full-body shot: copy every facial feature faithfully instead of inventing a generic face.';

/** 试衣时衣服按描述上身：带版型属性以属性为准，没有属性时按参考图；身体不为了迁就衣服而改变。 */
export const TRYON_FIT_LINES = [
  'Fit every garment as its description states it: its width, length, cut, sleeve length, and where the hem and cuffs sit on the body. Where the GARMENT FIT AND SHAPE section or a garment line gives a fit or shape description, that description is authoritative and overrides the reference photo; otherwise match the reference photo exactly. Do not slim, shorten, lengthen, crop, tuck in, blouse, flare or restyle a garment beyond its described shape to make it look more flattering or to make it fit better.',
  'Keep shoulder seams at the natural shoulder unless a garment is explicitly described as oversized or dropped-shoulder. A loose or oversized garment must keep visible excess fabric and natural folds; a slim garment stays slim without altering the person. Preserve natural wrinkles and imperfect drape, and use each garment\'s described shape, or the reference photo\'s own proportions when none is given, rather than a generic ideal silhouette.',
  'Clothing conforms to this unchanged body; never change the body to make a garment look better or to make it fit. If the described garment fits loosely or tightly, show that on the body as it is.',
];

export function buildRelayPrompt(testCase: TestCase): string {
  // 上装/外套按数组顺序从内到外排列（buildTryonCase 已按层排序）；后面的每一层都叠在上一层之上。
  const upperIndices = testCase.garmentImages
    .map((garment, index) => ({ garment, index }))
    .filter(({ garment }) => garment.categories.includes('tops') || garment.categories.includes('outwear'))
    .map(({ index }) => index);
  const layerByIndex = new Map<number, UpperLayerContext>();
  for (let position = 1; position < upperIndices.length; position += 1) {
    const current = upperIndices[position]!;
    const inner = upperIndices[position - 1]!;
    layerByIndex.set(current, {
      innerImageNo: inner + 2,
      innerVisibleParts: testCase.garmentImages[inner]!.garmentAttributes?.visibleParts,
    });
  }
  const garments = testCase.garmentImages.map((garment, index) =>
    describeGarmentBase(garment, index, layerByIndex.get(index)),
  );
  // 版型要求单独成块，放到提示词靠后（在身体/脸锁定之前）：模型对末尾指令更敏感，
  // 且带版型属性的单品已在上面去掉了「按参考图抄 cut」的说法，这里明确以文字为准。
  const shapeLines = testCase.garmentImages.flatMap((garment, index) => {
    const instructions = describeGarmentShapeInstructionsEn(garment.garmentAttributes);
    if (instructions.length === 0) return [];
    const detail = garment.detail?.trim() || 'this garment';
    return [`- Image ${index + 2} (${detail}): ${instructions.join(' ')}`];
  });
  const shapeBlock =
    shapeLines.length > 0
      ? [
          'GARMENT FIT AND SHAPE — HIGHEST PRIORITY. These requirements override the width, cut and length visible in the garment reference photos:',
          ...shapeLines,
          "Draw every listed garment on the person with exactly this shape, even where its reference photo shows a different cut; do not keep the reference photo's proportions for these garments.",
        ]
      : [];

  const preservePrompt = testCase.options?.preservePrompt?.trim() ?? '';
  // 选中的姿势不是原图时，最后一张是同一人的原始全身照，只用来锁身份；服装图编号不变。
  const identityImageNo = testCase.identityReference ? testCase.garmentImages.length + 2 : undefined;
  const garmentRange =
    testCase.garmentImages.length === 1
      ? 'Image 2 is a garment reference photo'
      : `Images 2-${testCase.garmentImages.length + 1} are garment reference photos`;
  const introLine = identityImageNo
    ? `You are editing a fashion photo. Image 1 is the person in the chosen pose; ${garmentRange}; the last image (Image ${identityImageNo}) is the original photo of the same person and is used only as an identity reference.`
    : 'You are editing a fashion photo. Image 1 is the person; the other images are garment reference photos.';
  const identityBlock = identityImageNo
    ? [
        `Image ${identityImageNo} is the original photo of the same person, supplied as the identity reference. Use it only to copy the person's identity — the face, facial structure, hairline, hairstyle, skin tone and skin texture must match Image ${identityImageNo} exactly. Do not copy its pose, clothing or background.`,
        `Where the face in Image 1 differs from Image ${identityImageNo}, keep the original identity from Image ${identityImageNo}.`,
      ]
    : [];
  const lockImageNo = identityImageNo ?? 1;

  return [
    introLine,
    TRYON_EDIT_SCOPE_LINE,
    'Keep the same pose, viewing angle, hands, feet and background as Image 1.',
    ...identityBlock,
    'Make it look like an unedited real photo straight out of a camera, not AI-generated: natural skin with visible pores, fine texture and small imperfections, slight natural asymmetry, individual hair strands.',
    'No beauty filter, no airbrushed or plastic or waxy skin, no glowing complexion, no over-sharpening, no HDR, no oversaturated colors, no perfectly symmetrical face or exaggeratedly perfect features.',
    'Take every garment\'s color, pattern, print and texture only from that garment\'s own reference image. Keep its true colors as shown in the reference image; do not tint, lighten, darken or recolor the garment to match the original clothing or the background of image 1.',
    'Where a garment replaces what the person is wearing in image 1, remove the original clothing completely, including collar, sleeves, cuffs and hem; do not let the original color, pattern or logo show through or blend into the new garment.',
    'Apply each garment image independently; never copy or swap colors, patterns or logos between different garment images.',
    ...TRYON_FIT_LINES,
    'Apply only the changes described below; keep the person\'s other clothing and accessories unchanged:',
    ...garments.map((line) => `- ${line}`),
    'The final image must show exactly one person, full body, keeping the pose and viewing angle from image 1, photorealistic and unretouched like a real photograph taken with a real camera.',
    'No text, no logo, no watermark, no extra people, no duplicated limbs or hands.',
    ...shapeBlock,
    ...(preservePrompt
      ? [
          `Additional requirements from the user (they may be in Chinese; follow them strictly together with the constraints above and keep the face unchanged): ${preservePrompt}`,
        ]
      : []),
    TRYON_SMALL_FACE_LINE,
    bodyLockLine(lockImageNo),
    faceIdentitySuffix(lockImageNo),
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
): Record<string, unknown> {
  const plan = planRelay(testCase);
  if (images.length !== plan.imageCount) {
    fail(`期望 ${plan.imageCount} 张图，实际 ${images.length} 张`);
  }

  // Gemini 协议：同步 generateContent，参考图直接内联为 inlineData。
  if (config.protocol === 'gemini') {
    return buildGeminiImageBody(buildRelayPrompt(testCase), images, {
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
    prompt: buildRelayPrompt(testCase),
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
): Promise<ProviderRunResult> {
  const body = buildRelayRequest(testCase, config.relay, images);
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
      buildGeminiUrl(config.relay.baseUrl, model),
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

/** 按当前中转协议分发：gemini 走同步 generateContent，media 走原 /v1/media/generate 任务轮询。 */
export async function runRelayRequest(
  config: AppConfig,
  body: Record<string, unknown>,
  model: string = config.relay.model,
): Promise<ProviderRunResult> {
  if (config.relay.protocol === 'gemini') return runGeminiGenerate(config, body, model);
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
      `${config.relay.baseUrl}/v1/media/generate`,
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
        `${config.relay.baseUrl}/v1/media/status?task_id=${encodeURIComponent(taskId)}`,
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
