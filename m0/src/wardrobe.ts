import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { ROOT } from './config.ts';
import {
  describeGarmentAttributesEn,
  normalizeGarmentLayerAttributes,
  parseGarmentAttributes,
  type GarmentAttributes,
} from './garment-attributes.ts';
import { normalizeUploadImage, UPLOAD_MAX_BYTES } from './image-prep.ts';
import type { Category, ModelGender } from './types.ts';

export const WARDROBE_DIR = join(ROOT, 'wardrobe');
export const WARDROBE_ITEMS_FILE = join(WARDROBE_DIR, 'items.json');
export const WARDROBE_IMAGES_DIR = join(WARDROBE_DIR, 'images');

/** 临时衣柜单品从创建起固定保留 7×24 小时，编辑和试衣都不续期。 */
export const TEMPORARY_WARDROBE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type WardrobeScope = 'permanent' | 'temporary';

export interface WardrobeCounts {
  permanent: number;
  temporary: number;
}

export function isWardrobeScope(value: unknown): value is WardrobeScope {
  return value === 'permanent' || value === 'temporary';
}

/** 有到期时间的是临时单品；旧数据和长期单品都没有这个字段。 */
export function wardrobeScopeOf(item: Pick<WardrobeItem, 'expiresAt'>): WardrobeScope {
  return item.expiresAt ? 'temporary' : 'permanent';
}

/** 到期时刻本身即视为过期；异常到期值也按过期处理，避免坏数据一直被展示。 */
export function isWardrobeItemExpired(item: Pick<WardrobeItem, 'expiresAt'>, now: Date = new Date()): boolean {
  if (!item.expiresAt) return false;
  const expiresAt = Date.parse(item.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= now.getTime();
}

/** 衣柜图片的槽位：正面、背面、原图（重生成前的照片，用于反复重生成不劣化）和若干细节。 */
export type WardrobeSlot = 'front' | 'back' | 'source' | `detail-${number}`;
export const WARDROBE_MAX_DETAILS = 4;
/** 单张原图上限，和试衣内联限制一致。 */
export const WARDROBE_IMAGE_MAX_BYTES = UPLOAD_MAX_BYTES;

export interface GarmentSubcategory {
  /** 细分 id，例如 tshirt、jeans。 */
  id: string;
  /** 中文名，页面展示用。 */
  name: string;
  /** 英文名，写进试衣提示词。 */
  en: string;
  /** 对应的试衣接口大类。 */
  category: Category;
  /** 仅推荐给女模特：男模特生成搭配建议时排除；缺省表示男女通用。不限制用户手动选择或试穿。 */
  femaleOnly?: boolean;
}

export interface GarmentGroup {
  id: string;
  name: string;
  /** 配饰大类：整组都是配饰，试衣时可和连衣裙 / 整套造型叠加。 */
  accessory?: boolean;
  subcategories: GarmentSubcategory[];
}

/**
 * 品类表：大类 → 细分。页面下拉、服务端校验、试衣提示词都用这一份，
 * 避免类别字符串散落在 web.ts / app.js 里。
 */
export const GARMENT_TAXONOMY: GarmentGroup[] = [
  {
    id: 'tops',
    name: '上装',
    subcategories: [
      { id: 'tshirt', name: 'T恤', en: 'T-shirt', category: 'tops' },
      { id: 'tank-top', name: '背心', en: 'tank top', category: 'tops' },
      { id: 'polo', name: 'Polo 衫', en: 'polo shirt', category: 'tops' },
      { id: 'shirt', name: '衬衫', en: 'shirt', category: 'tops' },
      { id: 'hoodie', name: '卫衣', en: 'hoodie', category: 'tops' },
      { id: 'knit', name: '针织衫', en: 'knitwear', category: 'tops' },
      { id: 'cardigan', name: '开衫', en: 'cardigan', category: 'outwear' },
      { id: 'vest', name: '马甲', en: 'vest', category: 'outwear' },
      { id: 'blazer', name: '西装外套', en: 'blazer', category: 'outwear' },
      { id: 'trench-coat', name: '风衣', en: 'trench coat', category: 'outwear' },
      { id: 'coat', name: '大衣', en: 'coat', category: 'outwear' },
      { id: 'down-jacket', name: '羽绒服', en: 'down jacket', category: 'outwear' },
      { id: 'leather-jacket', name: '皮夹克', en: 'leather jacket', category: 'outwear' },
      { id: 'outerwear', name: '外套', en: 'jacket', category: 'outwear' },
    ],
  },
  {
    id: 'bottoms',
    name: '下装',
    subcategories: [
      { id: 'jeans', name: '牛仔裤', en: 'jeans', category: 'bottoms' },
      { id: 'casual-pants', name: '休闲裤', en: 'casual trousers', category: 'bottoms' },
      { id: 'slacks', name: '西裤', en: 'dress trousers', category: 'bottoms' },
      { id: 'wide-leg-pants', name: '阔腿裤', en: 'wide-leg trousers', category: 'bottoms' },
      { id: 'straight-pants', name: '直筒裤', en: 'straight trousers', category: 'bottoms' },
      { id: 'cargo-pants', name: '工装裤', en: 'cargo trousers', category: 'bottoms' },
      { id: 'sweatpants', name: '运动裤', en: 'sweatpants', category: 'bottoms' },
      { id: 'leggings', name: '打底裤', en: 'leggings', category: 'bottoms' },
      { id: 'shorts', name: '短裤', en: 'shorts', category: 'bottoms' },
      { id: 'skirt', name: '半身裙', en: 'skirt', category: 'bottoms', femaleOnly: true },
      { id: 'high-low-skirt', name: '前短后长半身裙', en: 'high-low skirt', category: 'bottoms', femaleOnly: true },
      { id: 'a-line-skirt', name: 'A 字裙', en: 'A-line skirt', category: 'bottoms', femaleOnly: true },
      { id: 'pencil-skirt', name: '包臀裙', en: 'pencil skirt', category: 'bottoms', femaleOnly: true },
      { id: 'pleated-skirt', name: '百褶裙', en: 'pleated skirt', category: 'bottoms', femaleOnly: true },
      { id: 'wrap-skirt', name: '裹身裙', en: 'wrap skirt', category: 'bottoms', femaleOnly: true },
    ],
  },
  {
    id: 'dresses',
    name: '连衣裙',
    subcategories: [
      { id: 'dress', name: '连衣裙', en: 'dress', category: 'dresses', femaleOnly: true },
      { id: 'qipao-dress', name: '旗袍裙', en: 'qipao dress', category: 'dresses', femaleOnly: true },
      { id: 'high-low-dress', name: '前短后长连衣裙', en: 'high-low dress', category: 'dresses', femaleOnly: true },
      { id: 'slip-dress', name: '吊带裙', en: 'slip dress', category: 'dresses', femaleOnly: true },
      { id: 'shirt-dress', name: '衬衫裙', en: 'shirt dress', category: 'dresses', femaleOnly: true },
      { id: 'pinafore-dress', name: '背带裙', en: 'pinafore dress', category: 'dresses', femaleOnly: true },
    ],
  },
  {
    // 戏服 / Cosplay 这类整身造型不硬塞进具体单品：识别成一整套（含配饰和假发），
    // 试衣时整身替换，除了包、眼镜和假发以外和所有品类互斥。
    id: 'costumes',
    name: '整套造型',
    subcategories: [{ id: 'costume', name: '戏服 / Cosplay', en: 'costume', category: 'costume' }],
  },
  {
    id: 'shoes',
    name: '鞋',
    subcategories: [
      { id: 'sneakers', name: '运动鞋', en: 'sneakers', category: 'shoes' },
      { id: 'leather-shoes', name: '系带皮鞋', en: 'leather shoes', category: 'shoes' },
      { id: 'pumps', name: '浅口单鞋', en: 'pumps', category: 'shoes', femaleOnly: true },
      { id: 'flats', name: '平底鞋', en: 'flats', category: 'shoes', femaleOnly: true },
      { id: 'loafers', name: '乐福鞋', en: 'loafers', category: 'shoes' },
      { id: 'mary-janes', name: '玛丽珍鞋', en: 'Mary Jane shoes', category: 'shoes', femaleOnly: true },
      { id: 'boots', name: '靴子', en: 'boots', category: 'shoes' },
      { id: 'heels', name: '高跟鞋', en: 'high heels', category: 'shoes', femaleOnly: true },
      { id: 'sandals', name: '凉鞋', en: 'sandals', category: 'shoes' },
      { id: 'slippers', name: '拖鞋', en: 'slippers', category: 'shoes' },
      // 兜底：旧衣柜数据存的都是 shoes，识别不出具体鞋型时也用它。
      { id: 'shoes', name: '其他鞋', en: 'shoes', category: 'shoes' },
    ],
  },
  {
    id: 'hats',
    name: '帽子',
    accessory: true,
    subcategories: [
      { id: 'cap', name: '棒球帽', en: 'baseball cap', category: 'hats' },
      { id: 'bucket-hat', name: '渔夫帽', en: 'bucket hat', category: 'hats' },
      { id: 'beanie', name: '针织帽', en: 'knit beanie', category: 'hats' },
      { id: 'sun-hat', name: '遮阳帽', en: 'sun hat', category: 'hats' },
      { id: 'beret', name: '贝雷帽', en: 'beret', category: 'hats' },
      { id: 'fedora', name: '礼帽', en: 'fedora', category: 'hats' },
    ],
  },
  {
    id: 'bags',
    name: '包',
    accessory: true,
    subcategories: [
      { id: 'handbag', name: '手提包', en: 'handbag', category: 'bags' },
      { id: 'tote-bag', name: '托特包', en: 'tote bag', category: 'bags' },
      { id: 'shoulder-bag', name: '单肩包', en: 'shoulder bag', category: 'bags' },
      { id: 'crossbody-bag', name: '斜挎包', en: 'crossbody bag', category: 'bags' },
      { id: 'backpack', name: '双肩包', en: 'backpack', category: 'bags' },
      { id: 'bucket-bag', name: '水桶包', en: 'bucket bag', category: 'bags' },
      { id: 'clutch', name: '手拿包', en: 'clutch', category: 'bags' },
      { id: 'messenger-bag', name: '邮差包', en: 'messenger bag', category: 'bags' },
      { id: 'belt-bag', name: '腰包', en: 'belt bag', category: 'bags' },
    ],
  },
  {
    id: 'glasses',
    name: '眼镜',
    accessory: true,
    subcategories: [
      { id: 'eyeglasses', name: '框架眼镜', en: 'eyeglasses', category: 'glasses' },
      { id: 'sunglasses', name: '太阳镜', en: 'sunglasses', category: 'glasses' },
      { id: 'goggles', name: '护目镜', en: 'goggles', category: 'glasses' },
    ],
  },
  {
    id: 'scarves',
    name: '围巾',
    accessory: true,
    subcategories: [
      { id: 'scarf', name: '围巾', en: 'scarf', category: 'scarves' },
      { id: 'silk-scarf', name: '丝巾', en: 'silk scarf', category: 'scarves' },
      { id: 'bandana', name: '方巾', en: 'bandana', category: 'scarves' },
      { id: 'shawl', name: '披肩', en: 'shawl', category: 'scarves' },
    ],
  },
  {
    id: 'ties',
    name: '领带',
    accessory: true,
    subcategories: [
      { id: 'tie', name: '领带', en: 'tie', category: 'ties' },
      { id: 'bow-tie', name: '领结', en: 'bow tie', category: 'ties' },
      { id: 'ascot', name: '领巾', en: 'ascot', category: 'ties' },
    ],
  },
  {
    id: 'socks',
    name: '袜子',
    accessory: true,
    subcategories: [
      { id: 'socks', name: '短袜', en: 'socks', category: 'socks' },
      { id: 'no-show-socks', name: '船袜', en: 'no-show socks', category: 'socks' },
      { id: 'crew-socks', name: '中筒袜', en: 'crew socks', category: 'socks' },
      { id: 'knee-high-socks', name: '长筒袜', en: 'knee-high socks', category: 'socks', femaleOnly: true },
      { id: 'over-knee-socks', name: '过膝袜', en: 'over-knee socks', category: 'socks', femaleOnly: true },
      { id: 'slouch-socks', name: '堆堆袜', en: 'slouch socks', category: 'socks' },
      { id: 'stockings', name: '丝袜', en: 'stockings', category: 'socks', femaleOnly: true },
      { id: 'fishnet-stockings', name: '渔网袜', en: 'fishnet stockings', category: 'socks', femaleOnly: true },
      { id: 'tights', name: '连裤袜', en: 'tights', category: 'socks', femaleOnly: true },
    ],
  },
  {
    id: 'jewelry',
    name: '首饰',
    accessory: true,
    subcategories: [
      { id: 'necklace', name: '项链', en: 'necklace', category: 'necklaces' },
      { id: 'earrings', name: '耳环', en: 'earrings', category: 'earrings' },
      { id: 'bracelet', name: '手链 / 手镯', en: 'bracelet', category: 'bracelets' },
      { id: 'ring', name: '戒指', en: 'ring', category: 'rings' },
      { id: 'brooch', name: '胸针', en: 'brooch', category: 'brooches' },
    ],
  },
  {
    id: 'hair-accessories',
    name: '发饰',
    accessory: true,
    subcategories: [
      { id: 'hairband', name: '发箍', en: 'headband', category: 'hair-accessories', femaleOnly: true },
      { id: 'hair-clip', name: '发夹', en: 'hair clip', category: 'hair-accessories', femaleOnly: true },
      { id: 'hair-tie', name: '发圈', en: 'hair tie', category: 'hair-accessories', femaleOnly: true },
    ],
  },
  {
    // 假发是可穿戴单品，可配任意穿搭（含整套造型）；试衣时整顶替换人物发型。
    // 整套造型照里可见的假发仍属于 costume 的一部分，识别时另单独列一件假发。
    id: 'wigs',
    name: '假发',
    accessory: true,
    subcategories: [
      { id: 'wig', name: '整顶假发', en: 'wig', category: 'wigs' },
    ],
  },
];

/** 配饰大类对应的试衣接口 category；由品类表推导，前后端共用这一份。 */
const ACCESSORY_CATEGORIES: ReadonlySet<Category> = new Set(
  GARMENT_TAXONOMY.filter((group) => group.accessory).flatMap((group) =>
    group.subcategories.map((sub) => sub.category),
  ),
);

export function isAccessoryCategory(category: Category): boolean {
  return ACCESSORY_CATEGORIES.has(category);
}

/** 细分是否只推荐给女模特（发饰、裙装、高跟鞋、丝袜等）。未知细分按通用处理。 */
export function isSubcategoryFemaleOnly(subcategoryId: string): boolean {
  return findSubcategory(subcategoryId)?.femaleOnly === true;
}

/** 该细分是否适合推荐给指定性别的模特：女模特和未知性别全部放行，男模特排除 femaleOnly。 */
export function isSubcategorySuitableForGender(
  subcategoryId: string,
  gender?: ModelGender,
): boolean {
  if (gender !== 'male') return true;
  return !isSubcategoryFemaleOnly(subcategoryId);
}

/** 可与连衣裙同时选择的品类：配饰（含袜子）和鞋；上装、外套、下装、整套搭配不行。 */
export function isDressCompanionCategory(category: Category): boolean {
  return isAccessoryCategory(category) || category === 'shoes';
}

/**
 * 整套造型已经包含衣服、鞋袜、帽子、首饰、围巾、领带和假发；
 * 只有包、眼镜和假发可以另外搭配：单独选的假发会替换整套造型自带的发型。
 */
export function isCostumeCompanionCategory(category: Category): boolean {
  return category === 'bags' || category === 'glasses' || category === 'wigs';
}

/** 衣柜筛选按大类（组）匹配：首饰组含项链/耳环、上装组含外套(outwear)；未知细分回落到存储的 category。 */
export function groupIdOfItem(item: { category: string; subcategory: string }): string {
  return findGroupOfSubcategory(item.subcategory)?.id ?? item.category;
}

export function findSubcategory(id: string): GarmentSubcategory | undefined {
  for (const group of GARMENT_TAXONOMY) {
    const found = group.subcategories.find((item) => item.id === id);
    if (found) return found;
  }
  return undefined;
}

export function findGroupOfSubcategory(id: string): GarmentGroup | undefined {
  return GARMENT_TAXONOMY.find((group) => group.subcategories.some((item) => item.id === id));
}

/** 由细分 id 反推大类，例如 outerwear → outwear。 */
export function categoryOfSubcategory(id: string): Category {
  const found = findSubcategory(id);
  if (!found) throw new Error(`未知的衣服细分：${id}`);
  return found.category;
}

const PLURAL_NOUNS = new Set([
  'earrings',
  'socks',
  'no-show socks',
  'crew socks',
  'knee-high socks',
  'over-knee socks',
  'slouch socks',
  'stockings',
  'fishnet stockings',
  'tights',
  'sunglasses',
  'eyeglasses',
  'goggles',
  'wide-leg trousers',
  'straight trousers',
  'cargo trousers',
  'shorts',
  'sweatpants',
  'leggings',
  'shoes',
  'sneakers',
  'leather shoes',
  'boots',
  'high heels',
  'pumps',
  'flats',
  'loafers',
  'Mary Jane shoes',
  'sandals',
  'slippers',
]);

/**
 * 生成 “a black T-shirt” 这类英文描述，写进试衣提示词；有版型属性时追加短语，例如
 * “a white shirt, loose fit, straight cut, hem ends at the hip”。没有属性时输出与旧版一致。
 */
export function describeGarmentDetail(
  subcategoryId: string,
  color?: string,
  attributes?: GarmentAttributes,
  pattern?: string,
): string {
  const subcategory = findSubcategory(subcategoryId);
  const noun = subcategory?.en ?? 'garment';
  const isPlural = PLURAL_NOUNS.has(noun);
  const base = isPlural ? `a pair of ${noun}` : `a ${noun}`;
  const trimmed = color?.trim();
  let detail = base;
  if (trimmed) {
    // 英文颜色名直接拼；中文颜色原样带引号，模型也能理解。
    const looksEnglish = /^[A-Za-z\s-]+$/.test(trimmed);
    detail = !looksEnglish
      ? `${base} in "${trimmed}"`
      : isPlural
        ? `a ${trimmed.toLowerCase()} pair of ${noun}`
        : `a ${trimmed.toLowerCase()} ${noun}`;
  }
  const patternText = pattern?.trim();
  if (patternText) {
    const looksEnglish = /^[A-Za-z\s-]+$/.test(patternText);
    detail += looksEnglish ? ` with ${patternText.toLowerCase()}` : ` with a "${patternText}" pattern`;
  }
  const shape = describeGarmentAttributesEn(attributes);
  return shape ? `${detail}, ${shape}` : detail;
}

/** 前端/接口共用的展示名：品牌 + 型号，缺省回落到细分名。 */
export function wardrobeDisplayName(item: Pick<WardrobeItem, 'brand' | 'model' | 'subcategory'>): string {
  const parts = [item.brand?.trim(), item.model?.trim()].filter((part): part is string => Boolean(part));
  if (parts.length > 0) return parts.join(' ');
  return findSubcategory(item.subcategory)?.name ?? '未命名衣服';
}

/** 单条衣柜条目是否命中关键词；字段与前端旧 wardrobeMatches 保持一致。 */
function wardrobeMatchesQuery(item: WardrobeItem, query: string): boolean {
  if (!query) return true;
  const haystack = [
    item.brand,
    item.model,
    item.notes,
    findSubcategory(item.subcategory)?.name,
    wardrobeDisplayName(item),
    ...item.variants.flatMap((variant) => [variant.color, variant.pattern]),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

/** 衣柜分页查询条件。 */
export interface WardrobeQuery {
  /** 关键词：品牌、型号、颜色、备注、细分名或展示名。 */
  q?: string;
  /** 大类 id（如 tops），缺省或 'all' 表示全部。 */
  category?: string;
  /** 细分 id（见 GARMENT_TAXONOMY）；缺省表示不限。与 category 同时给出时两者都需命中。 */
  subcategory?: string;
  limit?: number;
  /** keyset 分页：上一页最后一行的 (created_at, id)。 */
  before?: { createdAt: string; id: string };
}

export interface WardrobePage {
  items: WardrobeItem[];
  /** 关键词 + 大类 + 细分命中的总条数（不受 limit/before 影响）。 */
  matched: number;
  /** 全部衣柜条数（不受筛选影响），供「我的衣柜 (N)」计数。 */
  total: number;
  hasMore: boolean;
  /** 全部衣柜去重后的非空颜色，供导入表单的颜色候选。 */
  colors: string[];
}

/**
 * 在内存里对衣柜做筛选、倒序排序与 keyset 分页。存储层本就全量加载，这里是纯函数、零 I/O。
 * 排序键 (createdAt desc, id desc) 与游标一致；新条目排在最前，和「新增置顶」统一。
 */
export function queryWardrobe(items: WardrobeItem[], query: WardrobeQuery = {}): WardrobePage {
  const q = (query.q ?? '').trim().toLowerCase();
  const category = query.category && query.category !== 'all' ? query.category : undefined;
  const subcategory = (query.subcategory ?? '').trim();

  const matched = items.filter(
    (item) =>
      (!category || groupIdOfItem(item) === category) &&
      (!subcategory || item.subcategory === subcategory) &&
      wardrobeMatchesQuery(item, q),
  );
  const sorted = [...matched].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
  const after = query.before
    ? sorted.filter(
        (item) =>
          item.createdAt < query.before!.createdAt ||
          (item.createdAt === query.before!.createdAt && item.id < query.before!.id),
      )
    : sorted;

  const limit = query.limit ?? 24;
  const page = after.slice(0, limit);

  const colors: string[] = [];
  const seenColors = new Set<string>();
  for (const item of items) {
    for (const variant of item.variants) {
      const color = variant.color?.trim();
      if (!color || seenColors.has(color)) continue;
      seenColors.add(color);
      colors.push(color);
    }
  }

  return { items: page, matched: matched.length, total: items.length, hasMore: after.length > limit, colors };
}

export const WARDROBE_PRIMARY_VARIANT_ID = 'main';

/** 同一款式下的一种配色/图案；图片、颜色、图案都只属于这个变体。 */
export interface WardrobeVariant {
  id: string;
  color?: string;
  pattern?: string;
  /** 槽位 → 相对 ROOT 的图片路径。front 必有，back/细节可选。 */
  images: Partial<Record<WardrobeSlot, string>>;
  /** 当前正面图对应的版型描述；undefined = 旧数据/未知，不提示过期。 */
  frontShapeText?: string;
}

export interface WardrobeItem {
  id: string;
  /** 试衣大类。 */
  category: Category;
  /** 细分 id，见 GARMENT_TAXONOMY。 */
  subcategory: string;
  brand?: string;
  model?: string;
  /** 主变体的颜色投影；读取兼容旧接口用，真实数据在 variants。 */
  color?: string;
  /** 购买链接只保存，不抓取。 */
  link?: string;
  notes?: string;
  /** 版型、层次、遮挡等属性；同一款式所有变体共用。 */
  garmentAttributes?: GarmentAttributes;
  /** 主变体 frontShapeText 的兼容投影。 */
  frontShapeText?: string;
  /** 主变体图片的兼容投影。 */
  images: Partial<Record<WardrobeSlot, string>>;
  /** 至少一个；第一个是主变体，旧接口的 color/images 由它派生。 */
  variants: WardrobeVariant[];
  /** 临时单品的绝对到期时间；缺省表示长期单品。 */
  expiresAt?: string;
  createdAt: string;
  /** 最近一次编辑时间；用于给替换后的图片地址加版本参数。 */
  updatedAt?: string;
}

export interface WardrobeItemInput {
  subcategory: string;
  brand?: string;
  model?: string;
  /** 兼容旧接口：只修改主变体的颜色和图案。 */
  color?: string;
  pattern?: string;
  link?: string;
  notes?: string;
  /** undefined = 请求里没带（编辑时保留原值）；null = 显式清空。 */
  garmentAttributes?: GarmentAttributes | null;
}

export interface WardrobeVariantInput {
  color?: string;
  pattern?: string;
}

export function wardrobeVariantLabel(variant: Pick<WardrobeVariant, 'color' | 'pattern'>, index = 0): string {
  const parts = [variant.color?.trim(), variant.pattern?.trim()].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : `配色 ${index + 1}`;
}

export function primaryWardrobeVariant(item: Pick<WardrobeItem, 'variants'>): WardrobeVariant {
  return item.variants[0]!;
}

export function findWardrobeVariant(
  item: Pick<WardrobeItem, 'variants'>,
  variantId: string | undefined,
): WardrobeVariant | undefined {
  return variantId ? item.variants.find((variant) => variant.id === variantId) : primaryWardrobeVariant(item);
}

/** 顶层旧字段始终是主变体的只读投影；所有写入都必须经过这里，避免两份状态漂移。 */
function withPrimaryProjection(item: WardrobeItem): WardrobeItem {
  const primary = primaryWardrobeVariant(item);
  return {
    ...item,
    color: primary.color,
    images: primary.images,
    frontShapeText: primary.frontShapeText,
  };
}

function normalizeStoredVariant(raw: unknown): WardrobeVariant {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('衣柜变体数据损坏');
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || !/^(main|wv-[a-z0-9]+)$/.test(record.id)) {
    throw new Error('衣柜变体 id 不合法');
  }
  const images = record.images;
  if (!images || typeof images !== 'object' || Array.isArray(images)) throw new Error('衣柜变体缺少图片数据');
  return {
    id: record.id,
    ...(typeof record.color === 'string' && record.color.trim() ? { color: record.color.trim() } : {}),
    ...(typeof record.pattern === 'string' && record.pattern.trim() ? { pattern: record.pattern.trim() } : {}),
    images: images as Partial<Record<WardrobeSlot, string>>,
    ...(typeof record.frontShapeText === 'string' ? { frontShapeText: record.frontShapeText } : {}),
  };
}

/** 读入旧单品或新格式单品；旧数据合成唯一的 main 变体，新数据损坏时明确报错而不是悄悄降级。 */
export function restoreWardrobeItem(raw: unknown): WardrobeItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('衣柜数据损坏');
  const record = raw as Record<string, unknown>;
  let variants: WardrobeVariant[];
  if (record.variants === undefined) {
    if (!record.images || typeof record.images !== 'object' || Array.isArray(record.images)) {
      throw new Error('衣柜条目缺少图片数据');
    }
    variants = [
      {
        id: WARDROBE_PRIMARY_VARIANT_ID,
        ...(typeof record.color === 'string' && record.color.trim() ? { color: record.color.trim() } : {}),
        images: record.images as Partial<Record<WardrobeSlot, string>>,
        ...(typeof record.frontShapeText === 'string' ? { frontShapeText: record.frontShapeText } : {}),
      },
    ];
  } else {
    if (!Array.isArray(record.variants) || record.variants.length === 0) throw new Error('衣柜变体数据损坏');
    variants = record.variants.map(normalizeStoredVariant);
    if (new Set(variants.map((variant) => variant.id)).size !== variants.length) {
      throw new Error('衣柜变体 id 重复');
    }
  }
  return withPrimaryProjection({ ...(record as unknown as WardrobeItem), variants });
}

export interface WardrobeImageInput {
  front: Buffer;
  back?: Buffer;
  details?: Buffer[];
}

/** 编辑时对图片槽位的变更：Buffer 表示替换/新增，null 表示删除。 */
export type WardrobeImageChanges = Partial<Record<WardrobeSlot, Buffer | null>>;

/** 校验并整理表单字段；不合法时抛中文错误。 */
export function normalizeWardrobeInput(raw: unknown): WardrobeItemInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('衣服信息必须是对象');
  const record = raw as Record<string, unknown>;
  const subcategory = typeof record.subcategory === 'string' ? record.subcategory.trim() : '';
  if (!subcategory) throw new Error('请选择衣服品类');
  if (!findSubcategory(subcategory)) throw new Error(`未知的衣服品类：${subcategory}`);

  const text = (key: string, max: number): string | undefined => {
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new Error(`${key} 必须是文本`);
    const trimmed = value.trim();
    if (trimmed.length > max) throw new Error(`${key} 不能超过 ${max} 个字符`);
    return trimmed || undefined;
  };

  const link = text('link', 500);
  if (link) {
    let parsed: URL;
    try {
      parsed = new URL(link);
    } catch {
      throw new Error('购买链接不是合法 URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('购买链接必须是 http 或 https');
    }
  }

  // 只有请求里带了这个键才处理：没带 = 不改，null = 清空，其余走宽松解析。
  let garmentAttributes: GarmentAttributes | null | undefined;
  if (Object.prototype.hasOwnProperty.call(record, 'garmentAttributes')) {
    const rawAttributes = record.garmentAttributes;
    if (rawAttributes === null || rawAttributes === undefined) {
      garmentAttributes = null;
    } else {
      const parsedAttributes = parseGarmentAttributes(rawAttributes);
      garmentAttributes =
        normalizeGarmentLayerAttributes(parsedAttributes, findSubcategory(subcategory)!.category) ?? null;
    }
  }

  return {
    subcategory,
    brand: text('brand', 60),
    model: text('model', 80),
    color: text('color', 40),
    pattern: text('pattern', 60),
    link,
    notes: text('notes', 500),
    ...(garmentAttributes !== undefined ? { garmentAttributes } : {}),
  };
}

/** 校验单个变体的颜色和图案；两者都可空，界面会回落到「配色 N」。 */
export function normalizeWardrobeVariantInput(raw: unknown): WardrobeVariantInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配色信息必须是对象');
  const record = raw as Record<string, unknown>;
  const text = (key: string, max: number): string | undefined => {
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new Error(`${key} 必须是文本`);
    const trimmed = value.trim();
    if (trimmed.length > max) throw new Error(`${key} 不能超过 ${max} 个字符`);
    return trimmed || undefined;
  };
  return { color: text('color', 40), pattern: text('pattern', 60) };
}

/** 校验图片数量与大小；正面必填，背面和细节可选，细节最多 4 张。 */
export function validateWardrobeImages(files: WardrobeImageInput): void {
  if (!files.front || files.front.length === 0) throw new Error('必须上传正面图');
  // 传了背面图就不能是空 Buffer；没传则跳过。
  if (files.back && files.back.length === 0) throw new Error('背面图不能为空');
  const details = files.details ?? [];
  if (details.length > WARDROBE_MAX_DETAILS) throw new Error(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`);
  const all = [files.front, ...(files.back ? [files.back] : []), ...details];
  if (all.some((buffer) => buffer.length === 0)) throw new Error('上传的图片不能为空');
  if (all.some((buffer) => buffer.length > WARDROBE_IMAGE_MAX_BYTES)) throw new Error('单张图片不能超过 10MB');
}

function slotFilename(slot: WardrobeSlot): string {
  return `${slot}.jpg`;
}

/** main 沿用旧目录，其余变体各用一个子目录，删除变体时不会碰到别的配色。 */
function variantImageDir(itemDir: string, variantId: string): string {
  return variantId === WARDROBE_PRIMARY_VARIANT_ID ? itemDir : join(itemDir, 'variants', variantId);
}

/** 校验编辑时的图片变更；在碰磁盘前调用。 */
export function validateWardrobeImageChanges(changes: WardrobeImageChanges): void {
  for (const [slot, value] of Object.entries(changes)) {
    if (!isWardrobeSlot(slot)) throw new Error(`未知的图片槽位：${slot}`);
    if (value === null) {
      if (slot === 'front') throw new Error('正面图不能删除');
      continue;
    }
    if (!Buffer.isBuffer(value)) throw new Error('图片数据不正确');
    if (value.length === 0) throw new Error('上传的图片不能为空');
    if (value.length > WARDROBE_IMAGE_MAX_BYTES) throw new Error('单张图片不能超过 10MB');
  }
}

/** 只允许记录里登记过的槽位；用于媒体路由白名单。 */
export function isWardrobeSlot(value: string): value is WardrobeSlot {
  if (value === 'front' || value === 'back' || value === 'source') return true;
  const match = /^detail-(\d+)$/.exec(value);
  if (!match) return false;
  const index = Number(match[1]);
  return Number.isInteger(index) && index >= 1 && index <= WARDROBE_MAX_DETAILS;
}

function toRootRelative(absolute: string): string {
  const root = resolve(ROOT) + sep;
  // 衣柜默认在 m0 目录内，存相对路径；测试用的临时目录在 ROOT 外，只能存绝对路径。
  return absolute.startsWith(root) ? absolute.slice(root.length).replaceAll('\\', '/') : absolute;
}

/** 连续快速编辑时也保证 updatedAt 严格递增，图片缓存参数才会刷新。 */
function nextUpdatedAt(item: Pick<WardrobeItem, 'updatedAt' | 'createdAt'>): string {
  const previous = Date.parse(item.updatedAt ?? item.createdAt ?? '') || 0;
  return new Date(Math.max(Date.now(), previous + 1)).toISOString();
}

function newVariantId(existing: string[]): string {
  let id = '';
  do {
    id = `wv-${Math.random().toString(36).slice(2, 10)}`;
  } while (existing.includes(id));
  return id;
}

/** 写入 JSON：先写临时文件再 rename，避免进程中断留下半截文件。 */
function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

/** 衣柜元数据的落盘方式：本地模式是 wardrobe/items.json，托管模式按用户写 SQLite。 */
export interface WardrobePersistence {
  load(): WardrobeItem[];
  save(items: WardrobeItem[]): void;
}

export class WardrobeStore {
  private items: WardrobeItem[];

  constructor(
    readonly dir: string = WARDROBE_DIR,
    private readonly persistence?: WardrobePersistence,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.items = persistence ? persistence.load() : this.load();
  }

  private get itemsFile(): string {
    return join(this.dir, 'items.json');
  }

  private get imagesDir(): string {
    return join(this.dir, 'images');
  }

  private load(): WardrobeItem[] {
    if (!existsSync(this.itemsFile)) return [];
    const parsed = JSON.parse(readFileSync(this.itemsFile, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) throw new Error('wardrobe/items.json 必须是数组');
    return parsed.map(restoreWardrobeItem);
  }

  /** 元数据落盘：托管模式写 SQLite，本地模式原子写 JSON 文件。 */
  private persist(items: WardrobeItem[]): void {
    if (this.persistence) {
      this.persistence.save(items);
      return;
    }
    writeJsonAtomic(this.itemsFile, items);
  }

  /** 只返回该范围里尚未到期的单品；清理内部仍可看到完整列表。 */
  list(scope: WardrobeScope = 'permanent'): WardrobeItem[] {
    const now = this.now();
    return this.items.filter((item) => wardrobeScopeOf(item) === scope && !isWardrobeItemExpired(item, now));
  }

  /** 两个范围的可展示数量，不受搜索、分类和分页影响。 */
  counts(): WardrobeCounts {
    const now = this.now();
    const counts: WardrobeCounts = { permanent: 0, temporary: 0 };
    for (const item of this.items) {
      if (isWardrobeItemExpired(item, now)) continue;
      counts[wardrobeScopeOf(item)] += 1;
    }
    return counts;
  }

  private findRaw(id: string): WardrobeItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  /** 对外的单品读取一律排除已到期记录。 */
  get(id: string): WardrobeItem | undefined {
    const item = this.findRaw(id);
    return item && !isWardrobeItemExpired(item, this.now()) ? item : undefined;
  }

  /** 只解析登记过的槽位，且路径必须落在衣柜目录内；不传 variantId 时使用主变体。 */
  resolveImage(id: string, slot: string, variantId?: string): string | undefined {
    const item = this.get(id);
    if (!item || !isWardrobeSlot(slot)) return undefined;
    const variant = findWardrobeVariant(item, variantId);
    if (!variant || (variantId && variant.id !== variantId)) return undefined;
    const relativePath = variant.images[slot];
    if (!relativePath) return undefined;
    const absolute = resolve(ROOT, relativePath);
    const wardrobeRoot = resolve(this.dir) + sep;
    return absolute.startsWith(wardrobeRoot) ? absolute : undefined;
  }

  async add(input: unknown, files: WardrobeImageInput, scope: WardrobeScope = 'permanent'): Promise<WardrobeItem> {
    if (!isWardrobeScope(scope)) throw new Error('衣柜范围只能是 permanent 或 temporary');
    const normalized = normalizeWardrobeInput(input);
    validateWardrobeImages(files);

    const id = `wd-${Math.random().toString(36).slice(2, 10)}`;
    const itemDir = join(this.imagesDir, id);
    mkdirSync(itemDir, { recursive: true });

    const images: Partial<Record<WardrobeSlot, string>> = {};
    const writeSlot = async (slot: WardrobeSlot, buffer: Buffer): Promise<void> => {
      const normalizedBytes = await normalizeUploadImage(buffer);
      const absolute = join(itemDir, slotFilename(slot));
      writeFileSync(absolute, normalizedBytes);
      images[slot] = toRootRelative(absolute);
    };

    try {
      await writeSlot('front', files.front);
      if (files.back) await writeSlot('back', files.back);
      for (const [index, detail] of (files.details ?? []).entries()) {
        await writeSlot(`detail-${index + 1}` as WardrobeSlot, detail);
      }
    } catch (error) {
      rmSync(itemDir, { recursive: true, force: true });
      throw error;
    }

    const createdAt = this.now();
    const primary: WardrobeVariant = {
      id: WARDROBE_PRIMARY_VARIANT_ID,
      ...(normalized.color ? { color: normalized.color } : {}),
      ...(normalized.pattern ? { pattern: normalized.pattern } : {}),
      images,
      // 新建时正面图和版型同时确定，视为已同步。
      frontShapeText: describeGarmentAttributesEn(normalized.garmentAttributes ?? undefined),
    };
    const item: WardrobeItem = withPrimaryProjection({
      id,
      category: categoryOfSubcategory(normalized.subcategory),
      subcategory: normalized.subcategory,
      brand: normalized.brand,
      model: normalized.model,
      color: normalized.color,
      link: normalized.link,
      notes: normalized.notes,
      ...(normalized.garmentAttributes ? { garmentAttributes: normalized.garmentAttributes } : {}),
      frontShapeText: primary.frontShapeText,
      images,
      variants: [primary],
      ...(scope === 'temporary'
        ? { expiresAt: new Date(createdAt.getTime() + TEMPORARY_WARDROBE_RETENTION_MS).toISOString() }
        : {}),
      createdAt: createdAt.toISOString(),
    });
    this.items.push(item);
    this.persist(this.items);
    return item;
  }

  async update(
    id: string,
    input: unknown,
    imageChanges: WardrobeImageChanges = {},
  ): Promise<WardrobeItem | undefined> {
    const existing = this.findRaw(id);
    if (!existing || isWardrobeItemExpired(existing, this.now())) return undefined;
    const normalized = normalizeWardrobeInput(input);
    validateWardrobeImageChanges(imageChanges);

    const currentPrimary = primaryWardrobeVariant(existing);
    const nextImages: Partial<Record<WardrobeSlot, string>> = { ...currentPrimary.images };
    const removedSlots: WardrobeSlot[] = [];
    for (const [slot, value] of Object.entries(imageChanges)) {
      if (value === null) {
        delete nextImages[slot as WardrobeSlot];
        removedSlots.push(slot as WardrobeSlot);
      }
    }
    if (!nextImages.front) throw new Error('正面图不能删除');
    const detailCount = Object.keys(nextImages).filter((slot) => slot.startsWith('detail-')).length;
    if (detailCount > WARDROBE_MAX_DETAILS) throw new Error(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`);

    // 所有新图片先完成规范化，再开始写文件。
    const prepared: Array<{ slot: WardrobeSlot; bytes: Buffer }> = [];
    for (const [slot, value] of Object.entries(imageChanges)) {
      if (value === null) continue;
      prepared.push({
        slot: slot as WardrobeSlot,
        bytes: await normalizeUploadImage(value as Buffer),
      });
    }

    // 等待图片规范化期间条目可能已被删除或到期清理。
    const currentIndex = this.items.findIndex((item) => item.id === id);
    if (currentIndex < 0) return undefined;
    const current = this.items[currentIndex]!;
    if (isWardrobeItemExpired(current, this.now())) return undefined;
    const itemDir = join(this.imagesDir, id);
    mkdirSync(itemDir, { recursive: true });

    const backups = new Map<string, Buffer>();
    const createdPaths: string[] = [];
    try {
      for (const { slot, bytes } of prepared) {
        const absolute = join(itemDir, slotFilename(slot));
        if (existsSync(absolute)) backups.set(absolute, readFileSync(absolute));
        else createdPaths.push(absolute);
        writeFileSync(absolute, bytes);
        nextImages[slot] = toRootRelative(absolute);
      }

      const previousStamp = Date.parse(current.updatedAt ?? current.createdAt ?? '') || 0;
      const updatedAt = new Date(Math.max(Date.now(), previousStamp + 1)).toISOString();
      // 请求没带 garmentAttributes 时保留原值；显式 null 才清空。
      const nextAttributes =
        normalized.garmentAttributes === null
          ? undefined
          : normalized.garmentAttributes ?? current.garmentAttributes;
      const oldShapeText = describeGarmentAttributesEn(current.garmentAttributes);
      const nextShapeText = describeGarmentAttributesEn(nextAttributes);
      const shapeChanged = oldShapeText !== nextShapeText;
      const frontReplaced =
        Object.prototype.hasOwnProperty.call(imageChanges, 'front') && imageChanges.front !== null;
      const variants = current.variants.map((variant, index) => {
        if (index === 0) {
          // 正面图换了（上传/重生成）就重新同步；只改版型属性不换图时保留旧描述，从而标记为过期。
          let frontShapeText = variant.frontShapeText;
          if (frontReplaced) frontShapeText = nextShapeText;
          else if (shapeChanged) frontShapeText = variant.frontShapeText !== undefined ? variant.frontShapeText : oldShapeText;
          return {
            ...variant,
            color: normalized.color,
            pattern: normalized.pattern,
            images: nextImages,
            ...(frontShapeText !== undefined ? { frontShapeText } : {}),
          };
        }
        // 共享版型变了，其他变体的旧图也要各自记为「尚未按新版型重生成」。
        if (shapeChanged && variant.frontShapeText === undefined) {
          return { ...variant, frontShapeText: oldShapeText };
        }
        return variant;
      });
      const { garmentAttributes: _oldAttributes, ...currentWithoutAttributes } = current;
      const updated = withPrimaryProjection({
        ...currentWithoutAttributes,
        category: categoryOfSubcategory(normalized.subcategory),
        subcategory: normalized.subcategory,
        brand: normalized.brand,
        model: normalized.model,
        link: normalized.link,
        notes: normalized.notes,
        variants,
        ...(nextAttributes ? { garmentAttributes: nextAttributes } : {}),
        updatedAt,
      });
      const nextItems = [...this.items];
      nextItems[currentIndex] = updated;
      this.persist(nextItems);
      this.items = nextItems;

      // JSON 写成功后再清理被删除槽位的文件；清理失败只留下不可达文件。
      const wardrobeRoot = resolve(this.dir) + sep;
      for (const slot of removedSlots) {
        const relativePath = currentPrimary.images[slot];
        if (!relativePath) continue;
        const absolute = resolve(ROOT, relativePath);
        if (absolute.startsWith(wardrobeRoot)) rmSync(absolute, { force: true });
      }
      return updated;
    } catch (error) {
      for (const [path, bytes] of backups) {
        try {
          writeFileSync(path, bytes);
        } catch {
          // 回滚尽力而为；JSON 未写入，原条目仍指向旧文件。
        }
      }
      for (const path of createdPaths) {
        try {
          rmSync(path, { force: true });
        } catch {
          // 同上，留给后续排查。
        }
      }
      throw error;
    }
  }

  /** 给现有款式增加一个配色/图案；新变体只写入自己的图片目录，不继承其他变体的图。 */
  async addVariant(
    itemId: string,
    input: unknown,
    files: WardrobeImageInput,
  ): Promise<WardrobeItem | undefined> {
    const existing = this.findRaw(itemId);
    if (!existing || isWardrobeItemExpired(existing, this.now())) return undefined;
    const normalized = normalizeWardrobeVariantInput(input);
    validateWardrobeImages(files);

    const variantId = newVariantId(existing.variants.map((variant) => variant.id));
    const itemDir = join(this.imagesDir, itemId);
    const directory = variantImageDir(itemDir, variantId);
    mkdirSync(directory, { recursive: true });
    const images: Partial<Record<WardrobeSlot, string>> = {};
    const writeSlot = async (slot: WardrobeSlot, buffer: Buffer): Promise<void> => {
      const normalizedBytes = await normalizeUploadImage(buffer);
      const absolute = join(directory, slotFilename(slot));
      writeFileSync(absolute, normalizedBytes);
      images[slot] = toRootRelative(absolute);
    };

    try {
      await writeSlot('front', files.front);
      if (files.back) await writeSlot('back', files.back);
      for (const [index, detail] of (files.details ?? []).entries()) {
        await writeSlot(`detail-${index + 1}` as WardrobeSlot, detail);
      }

      const currentIndex = this.items.findIndex((item) => item.id === itemId);
      if (currentIndex < 0) throw new Error('衣柜里没有这件衣服');
      const current = this.items[currentIndex]!;
      if (isWardrobeItemExpired(current, this.now())) throw new Error('这件衣服已到期');
      const variant: WardrobeVariant = {
        id: variantId,
        ...(normalized.color ? { color: normalized.color } : {}),
        ...(normalized.pattern ? { pattern: normalized.pattern } : {}),
        images,
        frontShapeText: describeGarmentAttributesEn(current.garmentAttributes),
      };
      const updated = withPrimaryProjection({
        ...current,
        variants: [...current.variants, variant],
        updatedAt: nextUpdatedAt(current),
      });
      const nextItems = [...this.items];
      nextItems[currentIndex] = updated;
      this.persist(nextItems);
      this.items = nextItems;
      return updated;
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  /** 修改一个变体的颜色、图案或图片；不触碰其他变体。 */
  async updateVariant(
    itemId: string,
    variantId: string,
    input: unknown,
    imageChanges: WardrobeImageChanges = {},
  ): Promise<WardrobeItem | undefined> {
    const existing = this.findRaw(itemId);
    if (!existing || isWardrobeItemExpired(existing, this.now())) return undefined;
    const currentVariant = findWardrobeVariant(existing, variantId);
    if (!currentVariant || currentVariant.id !== variantId) return undefined;
    const normalized = normalizeWardrobeVariantInput(input);
    validateWardrobeImageChanges(imageChanges);

    const nextImages: Partial<Record<WardrobeSlot, string>> = { ...currentVariant.images };
    const removedSlots: WardrobeSlot[] = [];
    for (const [slot, value] of Object.entries(imageChanges)) {
      if (value === null) {
        delete nextImages[slot as WardrobeSlot];
        removedSlots.push(slot as WardrobeSlot);
      }
    }
    if (!nextImages.front) throw new Error('正面图不能删除');
    const detailCount = Object.keys(nextImages).filter((slot) => slot.startsWith('detail-')).length;
    if (detailCount > WARDROBE_MAX_DETAILS) throw new Error(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`);

    const prepared: Array<{ slot: WardrobeSlot; bytes: Buffer }> = [];
    for (const [slot, value] of Object.entries(imageChanges)) {
      if (value === null) continue;
      prepared.push({ slot: slot as WardrobeSlot, bytes: await normalizeUploadImage(value as Buffer) });
    }

    const currentIndex = this.items.findIndex((item) => item.id === itemId);
    if (currentIndex < 0) return undefined;
    const current = this.items[currentIndex]!;
    if (isWardrobeItemExpired(current, this.now())) return undefined;
    const directory = variantImageDir(join(this.imagesDir, itemId), variantId);
    mkdirSync(directory, { recursive: true });

    const backups = new Map<string, Buffer>();
    const createdPaths: string[] = [];
    try {
      for (const { slot, bytes } of prepared) {
        const absolute = join(directory, slotFilename(slot));
        if (existsSync(absolute)) backups.set(absolute, readFileSync(absolute));
        else createdPaths.push(absolute);
        writeFileSync(absolute, bytes);
        nextImages[slot] = toRootRelative(absolute);
      }

      const frontReplaced =
        Object.prototype.hasOwnProperty.call(imageChanges, 'front') && imageChanges.front !== null;
      const nextVariant: WardrobeVariant = {
        ...currentVariant,
        color: normalized.color,
        pattern: normalized.pattern,
        images: nextImages,
        ...(frontReplaced
          ? { frontShapeText: describeGarmentAttributesEn(current.garmentAttributes) }
          : {}),
      };
      const updated = withPrimaryProjection({
        ...current,
        variants: current.variants.map((variant) => (variant.id === variantId ? nextVariant : variant)),
        updatedAt: nextUpdatedAt(current),
      });
      const nextItems = [...this.items];
      nextItems[currentIndex] = updated;
      this.persist(nextItems);
      this.items = nextItems;

      const wardrobeRoot = resolve(this.dir) + sep;
      for (const slot of removedSlots) {
        const relativePath = currentVariant.images[slot];
        if (!relativePath) continue;
        const absolute = resolve(ROOT, relativePath);
        if (absolute.startsWith(wardrobeRoot)) rmSync(absolute, { force: true });
      }
      return updated;
    } catch (error) {
      for (const [path, bytes] of backups) {
        try {
          writeFileSync(path, bytes);
        } catch {
          // 回滚尽力而为；JSON 未写入，原条目仍指向旧文件。
        }
      }
      for (const path of createdPaths) {
        try {
          rmSync(path, { force: true });
        } catch {
          // 同上，留给后续排查。
        }
      }
      throw error;
    }
  }

  /** 删除一个配色；最后一个不能单独删，删主变体时剩下的第一个自动成为主变体投影。 */
  removeVariant(itemId: string, variantId: string): WardrobeItem | undefined {
    const index = this.items.findIndex((item) => item.id === itemId);
    if (index < 0) return undefined;
    const current = this.items[index]!;
    if (isWardrobeItemExpired(current, this.now())) return undefined;
    const variant = current.variants.find((entry) => entry.id === variantId);
    if (!variant) return undefined;
    if (current.variants.length <= 1) throw new Error('至少保留一个配色；要删除整款请删除单品');

    const updated = withPrimaryProjection({
      ...current,
      variants: current.variants.filter((entry) => entry.id !== variantId),
      updatedAt: nextUpdatedAt(current),
    });
    const nextItems = [...this.items];
    nextItems[index] = updated;
    this.persist(nextItems);
    this.items = nextItems;

    if (variantId !== WARDROBE_PRIMARY_VARIANT_ID) {
      rmSync(variantImageDir(join(this.imagesDir, itemId), variantId), { recursive: true, force: true });
    } else {
      const wardrobeRoot = resolve(this.dir) + sep;
      for (const relativePath of Object.values(variant.images)) {
        if (!relativePath) continue;
        const absolute = resolve(ROOT, relativePath);
        if (absolute.startsWith(wardrobeRoot)) rmSync(absolute, { force: true });
      }
    }
    return updated;
  }

  private deleteRaw(ids: string[]): void {
    const toDelete = new Set(ids);
    const nextItems = this.items.filter((item) => !toDelete.has(item.id));
    // 先保存元数据，成功后再删图片；保存失败时内存和文件都保持原样。
    this.persist(nextItems);
    this.items = nextItems;
    for (const id of ids) {
      rmSync(join(this.imagesDir, id), { recursive: true, force: true });
    }
  }

  removeMany(ids: string[]): { deleted: string[]; missing: string[] } {
    const unique = [...new Set(ids)];
    const now = this.now();
    const availableIds = new Set(
      this.items.filter((item) => !isWardrobeItemExpired(item, now)).map((item) => item.id),
    );
    const deleted = unique.filter((id) => availableIds.has(id));
    const missing = unique.filter((id) => !availableIds.has(id));
    if (deleted.length > 0) this.deleteRaw(deleted);
    return { deleted, missing };
  }

  remove(id: string): boolean {
    const item = this.findRaw(id);
    if (!item || isWardrobeItemExpired(item, this.now())) return false;
    this.deleteRaw([id]);
    return true;
  }

  /** 临时转长期：只清空到期时间，保留 id、创建时间、图片和版本时间。 */
  promote(id: string): WardrobeItem | undefined {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return undefined;
    const item = this.items[index]!;
    if (isWardrobeItemExpired(item, this.now())) return undefined;
    if (!item.expiresAt) return item;
    const { expiresAt: _expiresAt, ...promoted } = item;
    const nextItems = [...this.items];
    nextItems[index] = promoted;
    this.persist(nextItems);
    this.items = nextItems;
    return promoted;
  }

  /** 物理删除已到期临时单品；准确到期由对外读取过滤保证，这里只做每日兜底清理。 */
  pruneExpired(now: Date = this.now()): { deleted: string[] } {
    const deleted = this.items
      .filter((item) => isWardrobeItemExpired(item, now))
      .map((item) => item.id);
    if (deleted.length > 0) this.deleteRaw(deleted);
    return { deleted };
  }
}

/** 版型属性改过但某个变体的正面图还没按新版型重生成；旧数据（无 frontShapeText）不算过期。 */
export function isWardrobeVariantFrontShapeStale(
  item: Pick<WardrobeItem, 'garmentAttributes'>,
  variant: Pick<WardrobeVariant, 'frontShapeText'>,
): boolean {
  if (variant.frontShapeText === undefined) return false;
  return variant.frontShapeText !== describeGarmentAttributesEn(item.garmentAttributes);
}

/** 主变体是否过期；保留旧签名给既有调用方。 */
export function isFrontShapeStale(
  item: Pick<WardrobeItem, 'garmentAttributes' | 'frontShapeText'>,
): boolean {
  if (item.frontShapeText === undefined) return false;
  return item.frontShapeText !== describeGarmentAttributesEn(item.garmentAttributes);
}

/** 测试和调试用：清空目录下的衣柜数据。 */
export function resetWardrobeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'images'), { recursive: true });
}
