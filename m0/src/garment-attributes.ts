import type { Category } from './types.ts';

/**
 * 衣服的版型、层次和遮挡属性：从照片里识别出来，存进衣柜，再写进单品图重生成和试衣提示词。
 * 所有字段可选、取值封闭，保证拼进提示词的内容可控；缺失时各处行为与没有这些字段时一致。
 */

export const GARMENT_FIT_VALUES = ['slim', 'regular', 'loose', 'oversized'] as const;
export type GarmentFit = (typeof GARMENT_FIT_VALUES)[number];

export const GARMENT_SILHOUETTE_VALUES = [
  'fitted',
  'straight',
  'boxy',
  'relaxed',
  'a-line',
  'flared',
  'wrap',
  'tapered',
] as const;
export type GarmentSilhouette = (typeof GARMENT_SILHOUETTE_VALUES)[number];

/** 下摆相对身体的位置。 */
export const GARMENT_HEM_LANDMARK_VALUES = [
  'waist',
  'high-hip',
  'hip',
  'upper-thigh',
  'knee',
  'mid-calf',
  'ankle',
  'floor',
] as const;
export type GarmentHemLandmark = (typeof GARMENT_HEM_LANDMARK_VALUES)[number];

export const GARMENT_SLEEVE_LENGTH_VALUES = [
  'sleeveless',
  'cap',
  'short',
  'elbow',
  'three-quarter',
  'long',
] as const;
export type GarmentSleeveLength = (typeof GARMENT_SLEEVE_LENGTH_VALUES)[number];

/** 袖口相对手臂的位置。 */
export const GARMENT_CUFF_LANDMARK_VALUES = ['upper-arm', 'elbow', 'forearm', 'wrist', 'hand'] as const;
export type GarmentCuffLandmark = (typeof GARMENT_CUFF_LANDMARK_VALUES)[number];

/** 面料垂坠感：挺括 / 中等 / 垂顺。 */
export const GARMENT_DRAPE_VALUES = ['structured', 'medium', 'fluid'] as const;
export type GarmentDrape = (typeof GARMENT_DRAPE_VALUES)[number];

/** 袜类筒长：袜口上沿落在腿上的位置。 */
export const GARMENT_SOCK_LENGTH_VALUES = ['no-show', 'ankle', 'mid-calf', 'knee', 'over-knee', 'waist'] as const;
export type GarmentSockLength = (typeof GARMENT_SOCK_LENGTH_VALUES)[number];

/** 袜类透感：薄透 / 半透 / 不透。 */
export const GARMENT_SOCK_SHEERNESS_VALUES = ['sheer', 'semi-sheer', 'opaque'] as const;
export type GarmentSockSheerness = (typeof GARMENT_SOCK_SHEERNESS_VALUES)[number];

/** 袜类款式 / 纹理。 */
export const GARMENT_SOCK_STYLE_VALUES = ['plain', 'fishnet', 'lace', 'ribbed', 'slouch'] as const;
export type GarmentSockStyle = (typeof GARMENT_SOCK_STYLE_VALUES)[number];

/** 细分缺省筒长：只用于推断袜类叠穿顺序，不会写进衣柜属性。 */
export const SOCK_LENGTH_DEFAULTS: Readonly<Record<string, GarmentSockLength>> = {
  tights: 'waist',
  stockings: 'over-knee',
  'knee-high-socks': 'knee',
  'crew-socks': 'mid-calf',
  socks: 'ankle',
};

export function defaultSockLengthOf(subcategory: string | undefined): GarmentSockLength | undefined {
  return subcategory ? SOCK_LENGTH_DEFAULTS[subcategory] : undefined;
}

/**
 * 袜类叠穿排名：覆盖越大排名越高（连裤袜在内、短袜/船袜在外）。
 * 优先用衣柜里显式设置的 sockLength，缺省按细分推断；未知返回 -1，排在可选的最外层。
 */
export function sockLayerRankOf(subcategory: string | undefined, attributes?: GarmentAttributes): number {
  const length = attributes?.sockLength ?? defaultSockLengthOf(subcategory);
  if (!length) return -1;
  return GARMENT_SOCK_LENGTH_VALUES.indexOf(length);
}

/** 会按品类裁剪的版型 / 袜类属性字段（不含层次和通用元信息）。 */
export const GARMENT_ATTRIBUTE_FIELD_KEYS = [
  'fit',
  'silhouette',
  'hemLandmark',
  'sleeveLength',
  'cuffLandmark',
  'drape',
  'sockLength',
  'sockSheerness',
  'sockStyle',
] as const;
export type GarmentAttributeField = (typeof GARMENT_ATTRIBUTE_FIELD_KEYS)[number];

const UPPER_BODY_ATTRIBUTE_FIELDS: readonly GarmentAttributeField[] = [
  'fit',
  'silhouette',
  'hemLandmark',
  'sleeveLength',
  'cuffLandmark',
  'drape',
];
const BOTTOM_ATTRIBUTE_FIELDS: readonly GarmentAttributeField[] = ['fit', 'silhouette', 'hemLandmark', 'drape'];
const SOCK_ATTRIBUTE_FIELDS: readonly GarmentAttributeField[] = ['sockLength', 'sockSheerness', 'sockStyle'];

/** 各品类可用的版型属性字段；鞋、帽、包、眼镜、围巾、首饰没有版型字段。 */
export function applicableGarmentAttributeFields(category: Category | undefined): readonly GarmentAttributeField[] {
  if (!category) return [];
  if (
    category === 'tops' ||
    category === 'outwear' ||
    category === 'dresses' ||
    category === 'tops_and_bottoms'
  ) {
    return UPPER_BODY_ATTRIBUTE_FIELDS;
  }
  if (category === 'bottoms') return BOTTOM_ATTRIBUTE_FIELDS;
  if (category === 'socks') return SOCK_ATTRIBUTE_FIELDS;
  return [];
}

/** 穿着层次：0 内搭，1 中间层，2 外层。 */
export const GARMENT_LAYER_VALUES = [0, 1, 2] as const;
export type GarmentLayer = (typeof GARMENT_LAYER_VALUES)[number];

/** 只有上装/外套参与穿着层次编排。 */
export function isUpperBodyCategory(category: Category | undefined): category is 'tops' | 'outwear' {
  return category === 'tops' || category === 'outwear';
}

export function defaultLayerOf(category: 'tops' | 'outwear'): GarmentLayer {
  return category === 'outwear' ? 2 : 0;
}

export interface GarmentLayerProfile {
  /** 这件衣服可以穿在哪些层，升序去重。 */
  allowed: GarmentLayer[];
  /** 默认优先使用的层次，一定在 allowed 内。 */
  preferred: GarmentLayer;
}

/** 外套本次试衣的穿着方式；只随单次请求传递，不存进衣柜属性。 */
export const OUTERWEAR_WEAR_VALUES = ['open', 'closed', 'half-open', 'draped'] as const;
export type OuterwearWearStyle = (typeof OUTERWEAR_WEAR_VALUES)[number];

/** 包包本次试衣的携带方式；只随单次请求传递，不存进衣柜属性。 */
export const BAG_CARRY_VALUES = [
  'shoulder',
  'crossbody',
  'handheld',
  'backpack',
  'forearm',
  'clutch',
  'wrist',
  'front',
] as const;
export type BagCarryStyle = (typeof BAG_CARRY_VALUES)[number];

/** 被外层衣服挡住时还能看到的部分。 */
export const GARMENT_VISIBLE_PART_VALUES = [
  'collar',
  'neckline',
  'cuff',
  'hem',
  'placket',
  'buttons',
  'shoulder-seam',
  'sleeve',
  'pocket',
  'print',
  'waistband',
  'zipper',
] as const;
export type GarmentVisiblePart = (typeof GARMENT_VISIBLE_PART_VALUES)[number];

export const MAX_VISIBLE_PARTS = 8;
export const MAX_RECONSTRUCTION_HINT_LENGTH = 200;
/** 遮挡物细分 id 的最大长度。 */
export const MAX_OCCLUDED_BY_LENGTH = 40;

/** 识别时对「被遮挡」判断的强度：strong = 能看到这件衣服自己的结构证据，weak = 只是推测。 */
export const OCCLUSION_CONFIDENCE_VALUES = ['strong', 'weak'] as const;
export type OcclusionConfidence = (typeof OCCLUSION_CONFIDENCE_VALUES)[number];

export interface GarmentAttributes {
  fit?: GarmentFit;
  silhouette?: GarmentSilhouette;
  hemLandmark?: GarmentHemLandmark;
  sleeveLength?: GarmentSleeveLength;
  cuffLandmark?: GarmentCuffLandmark;
  drape?: GarmentDrape;
  /** 袜类专属：筒长、透感、款式；其他品类不保存。 */
  sockLength?: GarmentSockLength;
  sockSheerness?: GarmentSockSheerness;
  sockStyle?: GarmentSockStyle;
  /** 识别时看到的层次 / 默认优先层次。 */
  layer?: GarmentLayer;
  /** 可穿层次能力；只有多个层次时才保存，缺省时按 layer 或品类默认单层处理。 */
  layers?: GarmentLayer[];
  /** 在照片里被其他衣服或配饰部分挡住。 */
  occluded?: boolean;
  /** 遮挡物的细分 id，例如 scarf、tie、outerwear；只在 occluded 时有效。 */
  occludedBy?: string;
  /** 识别时对遮挡判断的强度；外套/下装的遮挡补全只认 strong。 */
  occlusionConfidence?: OcclusionConfidence;
  /** 被遮挡时能看到的部位；不被遮挡时通常为空。 */
  visibleParts?: GarmentVisiblePart[];
  /** 用户对被遮挡部分补全的单行补充说明，只用于单品图重生成，不写进试衣提示词。 */
  reconstructionHint?: string;
  /** 单品图里有按可见部分推断补全的内容（只有重生成成功后才会置位）。 */
  reconstructed?: boolean;
}

function pickEnum<T extends string | number>(value: unknown, allowed: readonly T[]): T | undefined {
  if (typeof value === 'number') {
    return (allowed as readonly unknown[]).includes(value) ? (value as T) : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if ((allowed as readonly unknown[]).includes(trimmed)) return trimmed as T;
  // 只对数字枚举容忍 "0"/"1"/"2" 这种字符串形式。
  if (typeof allowed[0] === 'number' && /^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    return (allowed as readonly unknown[]).includes(num) ? (num as T) : undefined;
  }
  return undefined;
}

/** 宽松解析：只保留已知字段和合法值，非法字段直接丢弃而不是整单失败。 */
export function parseGarmentAttributes(raw: unknown): GarmentAttributes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const attrs: GarmentAttributes = {};

  const fit = pickEnum(record.fit, GARMENT_FIT_VALUES);
  if (fit !== undefined) attrs.fit = fit;
  const silhouette = pickEnum(record.silhouette, GARMENT_SILHOUETTE_VALUES);
  if (silhouette !== undefined) attrs.silhouette = silhouette;
  const hemLandmark = pickEnum(record.hemLandmark, GARMENT_HEM_LANDMARK_VALUES);
  if (hemLandmark !== undefined) attrs.hemLandmark = hemLandmark;
  const sleeveLength = pickEnum(record.sleeveLength, GARMENT_SLEEVE_LENGTH_VALUES);
  if (sleeveLength !== undefined) attrs.sleeveLength = sleeveLength;
  const cuffLandmark = pickEnum(record.cuffLandmark, GARMENT_CUFF_LANDMARK_VALUES);
  if (cuffLandmark !== undefined) attrs.cuffLandmark = cuffLandmark;
  const drape = pickEnum(record.drape, GARMENT_DRAPE_VALUES);
  if (drape !== undefined) attrs.drape = drape;
  const sockLength = pickEnum(record.sockLength, GARMENT_SOCK_LENGTH_VALUES);
  if (sockLength !== undefined) attrs.sockLength = sockLength;
  const sockSheerness = pickEnum(record.sockSheerness, GARMENT_SOCK_SHEERNESS_VALUES);
  if (sockSheerness !== undefined) attrs.sockSheerness = sockSheerness;
  const sockStyle = pickEnum(record.sockStyle, GARMENT_SOCK_STYLE_VALUES);
  if (sockStyle !== undefined) attrs.sockStyle = sockStyle;
  const layer = pickEnum(record.layer, GARMENT_LAYER_VALUES);
  if (layer !== undefined) attrs.layer = layer;

  if (Array.isArray(record.layers)) {
    const layers: GarmentLayer[] = [];
    for (const value of record.layers) {
      const parsedLayer = pickEnum(value, GARMENT_LAYER_VALUES);
      if (parsedLayer !== undefined && !layers.includes(parsedLayer)) layers.push(parsedLayer);
    }
    layers.sort((a, b) => a - b);
    if (layers.length === 1) {
      attrs.layer = layers[0]!;
    } else if (layers.length > 1) {
      attrs.layers = layers;
      if (attrs.layer !== undefined && !layers.includes(attrs.layer)) delete attrs.layer;
    }
  }

  if (typeof record.reconstructionHint === 'string') {
    const hint = record.reconstructionHint
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, MAX_RECONSTRUCTION_HINT_LENGTH)
      .trim();
    if (hint) attrs.reconstructionHint = hint;
  }

  if (typeof record.occluded === 'boolean') attrs.occluded = record.occluded;
  // 遮挡物和置信强度只在确实被遮挡时有意义，避免清掉 occluded 后残留脏字段。
  if (attrs.occluded === true) {
    if (typeof record.occludedBy === 'string') {
      const occludedBy = record.occludedBy.trim().replace(/\s+/g, ' ').slice(0, MAX_OCCLUDED_BY_LENGTH).trim();
      if (occludedBy) attrs.occludedBy = occludedBy;
    }
    const occlusionConfidence = pickEnum(record.occlusionConfidence, OCCLUSION_CONFIDENCE_VALUES);
    if (occlusionConfidence !== undefined) attrs.occlusionConfidence = occlusionConfidence;
  }
  if (typeof record.reconstructed === 'boolean') attrs.reconstructed = record.reconstructed;

  if (Array.isArray(record.visibleParts)) {
    const parts: GarmentVisiblePart[] = [];
    for (const value of record.visibleParts) {
      const part = pickEnum(value, GARMENT_VISIBLE_PART_VALUES);
      if (part && !parts.includes(part)) parts.push(part);
      if (parts.length >= MAX_VISIBLE_PARTS) break;
    }
    if (parts.length > 0) attrs.visibleParts = parts;
  }

  return Object.keys(attrs).length > 0 ? attrs : undefined;
}

/**
 * 解析上装/外套的层次能力：旧数据只有 layer 时视为只能穿那一层；
 * 多个可穿层时优先层必须在 allowed 内，否则回落到品类默认层或最高允许层。
 */
export function resolveLayerProfile(
  attrs: GarmentAttributes | undefined,
  category: Category | undefined,
): GarmentLayerProfile | undefined {
  if (!isUpperBodyCategory(category)) return undefined;
  const defaultLayer = defaultLayerOf(category);
  let allowed: GarmentLayer[];
  if (attrs?.layers && attrs.layers.length > 0) {
    allowed = [...new Set(attrs.layers)].sort((a, b) => a - b);
  } else if (attrs?.layer !== undefined) {
    allowed = [attrs.layer];
  } else {
    allowed = [defaultLayer];
  }
  const explicit = attrs?.layer;
  const preferred =
    explicit !== undefined && allowed.includes(explicit)
      ? explicit
      : allowed.includes(defaultLayer)
        ? defaultLayer
        : allowed[allowed.length - 1]!;
  return { allowed, preferred };
}

/** 没显式给层数时：外套最外、上装当内搭，其余品类不分层。 */
export function effectiveLayer(attrs: GarmentAttributes | undefined, category: Category): GarmentLayer | undefined {
  return resolveLayerProfile(attrs, category)?.preferred;
}

/** 被遮挡时必须有清晰可见证据才允许补全的大件：外套和下装（裤/裙）。 */
export function requiresStrongOcclusionEvidence(category: Category | undefined): boolean {
  return category === 'outwear' || category === 'bottoms';
}

/**
 * 这件单品是否按「被遮挡、按可见部分补全」处理：没标遮挡就不补全；
 * 外套和下装只在识别给出 strong 证据时补全，其他品类（如被外套遮住的内搭）照旧。
 */
export function canReconstructOccludedGarment(
  attrs: GarmentAttributes | undefined,
  category: Category | undefined,
): boolean {
  if (attrs?.occluded !== true) return false;
  if (!requiresStrongOcclusionEvidence(category)) return true;
  return attrs.occlusionConfidence === 'strong';
}

/**
 * 只保留该品类适用的版型 / 袜类字段，层次字段只留给上装/外套；
 * 遮挡、可见部位、补全说明等通用元信息不裁剪。
 */
export function filterGarmentAttributesByCategory(
  attrs: GarmentAttributes | undefined,
  category: Category | undefined,
): GarmentAttributes | undefined {
  if (!attrs) return undefined;
  const allowed = new Set<string>(applicableGarmentAttributeFields(category));
  const next: GarmentAttributes = { ...attrs };
  for (const field of GARMENT_ATTRIBUTE_FIELD_KEYS) {
    if (!allowed.has(field)) delete next[field];
  }
  if (!isUpperBodyCategory(category)) {
    delete next.layer;
    delete next.layers;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * 保存前规范化层次字段：只保留上装/外套的层次，去重排序；
 * 单层只写 layer，多层写 layers 并让 layer 保持在允许集合里。
 * 同时丢掉不属于该品类的版型 / 袜类字段。
 */
export function normalizeGarmentLayerAttributes(
  attrs: GarmentAttributes | undefined,
  category: Category | undefined,
): GarmentAttributes | undefined {
  if (!attrs) return undefined;
  const filtered = filterGarmentAttributesByCategory(attrs, category) ?? ({} as GarmentAttributes);
  const next: GarmentAttributes = { ...filtered };
  const hadLayer = attrs.layer !== undefined || attrs.layers !== undefined;
  delete next.layer;
  delete next.layers;
  if (isUpperBodyCategory(category) && hadLayer) {
    const profile = resolveLayerProfile(attrs, category);
    if (profile) {
      if (profile.allowed.length > 1) {
        next.layers = profile.allowed;
        next.layer = profile.preferred;
      } else {
        next.layer = profile.allowed[0]!;
      }
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

const FIT_PHRASES: Record<GarmentFit, string> = {
  slim: 'slim fit',
  regular: 'regular fit',
  loose: 'loose fit',
  oversized: 'oversized fit',
};

const SILHOUETTE_PHRASES: Record<GarmentSilhouette, string> = {
  fitted: 'fitted cut',
  straight: 'straight cut',
  boxy: 'boxy cut',
  relaxed: 'relaxed cut',
  'a-line': 'A-line cut',
  flared: 'flared cut',
  wrap: 'wrap cut',
  tapered: 'tapered cut',
};

const HEM_PHRASES: Record<GarmentHemLandmark, string> = {
  waist: 'hem ends at the waist',
  'high-hip': 'hem ends at the high hip',
  hip: 'hem ends at the hip',
  'upper-thigh': 'hem ends at the upper thigh',
  knee: 'hem ends at the knee',
  'mid-calf': 'hem ends at mid-calf',
  ankle: 'hem ends at the ankle',
  floor: 'hem reaches the floor',
};

const SLEEVE_PHRASES: Record<GarmentSleeveLength, string> = {
  sleeveless: 'sleeveless',
  cap: 'cap sleeves',
  short: 'short sleeves',
  elbow: 'elbow-length sleeves',
  'three-quarter': 'three-quarter sleeves',
  long: 'long sleeves',
};

const CUFF_PHRASES: Record<GarmentCuffLandmark, string> = {
  'upper-arm': 'cuffs end at the upper arm',
  elbow: 'cuffs end at the elbow',
  forearm: 'cuffs end at the forearm',
  wrist: 'cuffs end at the wrist',
  hand: 'cuffs cover the hand',
};

const DRAPE_PHRASES: Record<GarmentDrape, string> = {
  structured: 'structured fabric',
  medium: 'medium drape',
  fluid: 'fluid drape',
};

const SOCK_LENGTH_PHRASES: Record<GarmentSockLength, string> = {
  'no-show': 'no-show, hidden below the ankle',
  ankle: 'ankle-length',
  'mid-calf': 'mid-calf length',
  knee: 'knee-high',
  'over-knee': 'over-the-knee',
  waist: 'worn from the waist to the toes',
};

const SOCK_SHEERNESS_PHRASES: Record<GarmentSockSheerness, string> = {
  sheer: 'sheer and translucent, with the skin showing through',
  'semi-sheer': 'semi-sheer, partly showing the skin',
  opaque: 'opaque, not see-through',
};

const SOCK_STYLE_PHRASES: Record<GarmentSockStyle, string> = {
  plain: 'plain solid colour',
  fishnet: 'fishnet',
  lace: 'lace',
  ribbed: 'ribbed knit',
  slouch: 'slouchy, bunched at the ankle',
};

/** 英文版型短语，供单品图重生成和试衣提示词共用；没有可描述字段时返回空串。 */
export function describeGarmentAttributesEn(attrs: GarmentAttributes | undefined): string {
  if (!attrs) return '';
  const phrases: string[] = [];
  if (attrs.fit) phrases.push(FIT_PHRASES[attrs.fit]);
  if (attrs.silhouette) phrases.push(SILHOUETTE_PHRASES[attrs.silhouette]);
  if (attrs.hemLandmark) phrases.push(HEM_PHRASES[attrs.hemLandmark]);
  if (attrs.sleeveLength) phrases.push(SLEEVE_PHRASES[attrs.sleeveLength]);
  if (attrs.cuffLandmark) phrases.push(CUFF_PHRASES[attrs.cuffLandmark]);
  if (attrs.drape) phrases.push(DRAPE_PHRASES[attrs.drape]);
  if (attrs.sockLength) phrases.push(SOCK_LENGTH_PHRASES[attrs.sockLength]);
  if (attrs.sockSheerness) phrases.push(SOCK_SHEERNESS_PHRASES[attrs.sockSheerness]);
  if (attrs.sockStyle) phrases.push(SOCK_STYLE_PHRASES[attrs.sockStyle]);
  return phrases.join(', ');
}

const FIT_INSTRUCTIONS: Record<GarmentFit, string> = {
  slim: 'It is cut slim, sitting close to the body with almost no spare fabric.',
  regular: 'It has a small amount of ease, following the body without being tight or baggy.',
  loose: 'It hangs loosely away from the body, with visible spare fabric and natural folds.',
  oversized:
    'It is deliberately oversized: much wider than the body, shoulder seams falling beyond the natural shoulder toward the upper arms, and excess fabric hanging away from the torso in folds.',
};

const SILHOUETTE_INSTRUCTIONS: Record<GarmentSilhouette, string> = {
  fitted: 'Its shape is fitted, following the curves of the waist and torso.',
  straight: 'It is straight-sided from top to bottom, with no waist shaping.',
  boxy: 'Its torso is square and straight-sided, with a boxy outline and no waist shaping.',
  relaxed: 'It has an easy, slightly loose straight shape with soft drape.',
  'a-line': 'It is narrower at the shoulders and waist and widens toward the hem.',
  flared: 'It is fitted through the upper part and flares outward toward the hem.',
  wrap: 'Its front panels cross over each other diagonally.',
  tapered: 'It is wider at the top and narrows toward the bottom.',
};

const HEM_INSTRUCTIONS: Record<GarmentHemLandmark, string> = {
  waist: 'The hem must end exactly at the waist, not shorter and not longer.',
  'high-hip': 'The hem must end exactly at the high hip, not shorter and not longer.',
  hip: 'The hem must end exactly at the hip bone, not shorter and not longer.',
  'upper-thigh': 'The hem must end exactly at the upper thigh, not shorter and not longer.',
  knee: 'The hem must end exactly at the knee, not shorter and not longer.',
  'mid-calf': 'The hem must end exactly at mid-calf, halfway between the knee and the ankle — not at the knee, not at the ankle, and not shortened to hip length.',
  ankle: 'The hem must end exactly at the ankle, not shorter and not longer.',
  floor: 'The hem must reach the floor.',
};

const SLEEVE_INSTRUCTIONS: Record<GarmentSleeveLength, string> = {
  sleeveless: 'It has no sleeves; the shoulders and arms are bare.',
  cap: 'It has cap sleeves ending at the top of the shoulder.',
  short: 'It has short sleeves ending above the elbow.',
  elbow: 'It has sleeves ending exactly at the elbow.',
  'three-quarter': 'It has three-quarter sleeves ending below the elbow.',
  long: 'It has long sleeves reaching down the arm.',
};

const CUFF_INSTRUCTIONS: Record<GarmentCuffLandmark, string> = {
  'upper-arm': 'The cuffs must end at the upper arm.',
  elbow: 'The cuffs must end at the elbow.',
  forearm: 'The cuffs must end at the forearm.',
  wrist: 'The cuffs must end at the wrist.',
  hand: 'The cuffs must cover the hands.',
};

const DRAPE_INSTRUCTIONS: Record<GarmentDrape, string> = {
  structured: 'The fabric is structured and holds its own shape.',
  medium: 'The fabric has a medium drape and holds a soft shape.',
  fluid: 'The fabric is fluid and drapes softly, following gravity.',
};

const SOCK_LENGTH_INSTRUCTIONS: Record<GarmentSockLength, string> = {
  'no-show': 'The sock edge stays hidden inside the shoe, below the ankle.',
  ankle: 'The sock top must end exactly at the ankle, not higher and not lower.',
  'mid-calf': 'The sock top must end at mid-calf, halfway between the knee and the ankle.',
  knee: 'The sock top must end exactly at the knee, not lower and not higher.',
  'over-knee': 'The sock top must end above the knee on the lower thigh.',
  waist: 'The tights must cover the legs from the waist down to the toes.',
};

const SOCK_SHEERNESS_INSTRUCTIONS: Record<GarmentSockSheerness, string> = {
  sheer: 'The hosiery is sheer and translucent: the skin tone shows through evenly, and it must not be drawn as opaque fabric.',
  'semi-sheer': 'The hosiery is semi-sheer: the leg is partly visible through the fabric.',
  opaque: 'The hosiery is opaque and must not be drawn see-through.',
};

const SOCK_STYLE_INSTRUCTIONS: Record<GarmentSockStyle, string> = {
  plain: 'It is plain, solid-coloured hosiery with no pattern.',
  fishnet: 'It is fishnet hosiery with an open diamond mesh.',
  lace: 'It has a lace pattern.',
  ribbed: 'It is ribbed knit.',
  slouch: 'It is worn slouchy, bunched in folds around the ankle and lower leg.',
};

/**
 * 具体到画面几何的版型要求（试衣和单品图重生共用）。相比 "boxy cut" 这类标签，
 * 逐条写清宽度、肩线、下摆落点，图生图模型才更可能按文字而不是参考图像素走。
 */
export function describeGarmentShapeInstructionsEn(attrs: GarmentAttributes | undefined): string[] {
  if (!attrs) return [];
  const lines: string[] = [];
  if (attrs.fit) lines.push(FIT_INSTRUCTIONS[attrs.fit]);
  if (attrs.silhouette) lines.push(SILHOUETTE_INSTRUCTIONS[attrs.silhouette]);
  if (attrs.hemLandmark) lines.push(HEM_INSTRUCTIONS[attrs.hemLandmark]);
  if (attrs.sleeveLength) lines.push(SLEEVE_INSTRUCTIONS[attrs.sleeveLength]);
  if (attrs.cuffLandmark) lines.push(CUFF_INSTRUCTIONS[attrs.cuffLandmark]);
  if (attrs.drape) lines.push(DRAPE_INSTRUCTIONS[attrs.drape]);
  if (attrs.sockLength) lines.push(SOCK_LENGTH_INSTRUCTIONS[attrs.sockLength]);
  if (attrs.sockSheerness) lines.push(SOCK_SHEERNESS_INSTRUCTIONS[attrs.sockSheerness]);
  if (attrs.sockStyle) lines.push(SOCK_STYLE_INSTRUCTIONS[attrs.sockStyle]);
  return lines;
}

const LONG_HEM_LANDMARKS: ReadonlySet<GarmentHemLandmark> = new Set(['knee', 'mid-calf', 'ankle', 'floor']);

/**
 * 长下摆（膝以下）的刻意长度声明：图像模型对“卫衣/上装”有常规长度的类别先验，
 * 不明确说“这是刻意为之，不要退回常规长度”，模型会照单品照把衣服缩短。
 */
export function describeSilhouetteOverrideEn(attrs: GarmentAttributes | undefined): string {
  if (!attrs?.hemLandmark || !LONG_HEM_LANDMARKS.has(attrs.hemLandmark)) return '';
  return 'This length is deliberate and must be drawn exactly: do not shorten the garment or fall back to the usual length for this garment type (for example a normal hip-length version), even if its photo or a typical example looks shorter.';
}

/** 试衣提示词里内搭露出部位的说法，例如 "collar and cuffs"。 */
export function describeVisiblePartsEn(parts: GarmentVisiblePart[] | undefined): string {
  if (!parts || parts.length === 0) return '';
  return parts.map((part) => part.replace('-', ' ')).join(', ');
}

/** 上装/外套条目的排序依据：优先层次升序，平层时外套靠后（再按原顺序）。 */
export function upperBodyLayerRank(
  attrs: GarmentAttributes | undefined,
  categories: Category[],
): { layer: GarmentLayer; outerwearBias: number } {
  const isTop = categories.includes('tops');
  const isOuterwear = categories.includes('outwear');
  const category = isOuterwear ? 'outwear' : isTop ? 'tops' : undefined;
  const layer = resolveLayerProfile(attrs, category)?.preferred ?? 0;
  return { layer, outerwearBias: !isTop && isOuterwear ? 1 : 0 };
}

/**
 * 只重排上装/外套条目（其余品类位置不动），按穿着顺序从内到外排列；
 * 相同层保持原有先后顺序。返回新数组，不改入参。
 */
export function upperBodyLayerOrder<
  T extends { categories: Category[]; garmentAttributes?: GarmentAttributes },
>(garments: T[]): T[] {
  const upperIndices: number[] = [];
  for (let index = 0; index < garments.length; index += 1) {
    const categories = garments[index]!.categories;
    if (categories.includes('tops') || categories.includes('outwear')) upperIndices.push(index);
  }
  if (upperIndices.length < 2) return [...garments];

  const sorted = upperIndices
    .map((index) => ({
      index,
      rank: upperBodyLayerRank(garments[index]!.garmentAttributes, garments[index]!.categories),
    }))
    .sort(
      (a, b) =>
        a.rank.layer - b.rank.layer ||
        a.rank.outerwearBias - b.rank.outerwearBias ||
        a.index - b.index,
    );
  const next = [...garments];
  upperIndices.forEach((slot, position) => {
    next[slot] = garments[sorted[position]!.index]!;
  });
  return next;
}
