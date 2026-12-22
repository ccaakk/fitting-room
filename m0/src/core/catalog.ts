/** 衣服品类表：命令行、网页和 Android App 共用，不依赖 Node 或 DOM。 */
export type GarmentCategory = 'tops' | 'bottoms' | 'dresses' | 'shoes' | 'outwear';

export interface GarmentSubcategory {
  /** 细分 id，例如 tshirt、jeans。 */
  id: string;
  /** 中文名，页面展示用。 */
  name: string;
  /** 英文名，写进试衣提示词。 */
  en: string;
  /** 对应的试衣接口大类。 */
  category: GarmentCategory;
}

export interface GarmentGroup {
  id: string;
  name: string;
  subcategories: GarmentSubcategory[];
}

export const GARMENT_TAXONOMY: GarmentGroup[] = [
  {
    id: 'tops',
    name: '上装',
    subcategories: [
      { id: 'tshirt', name: 'T恤', en: 'T-shirt', category: 'tops' },
      { id: 'shirt', name: '衬衫', en: 'shirt', category: 'tops' },
      { id: 'hoodie', name: '卫衣', en: 'hoodie', category: 'tops' },
      { id: 'knit', name: '针织衫', en: 'knitwear', category: 'tops' },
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
      { id: 'skirt', name: '半身裙', en: 'skirt', category: 'bottoms' },
    ],
  },
  {
    id: 'dresses',
    name: '连衣裙',
    subcategories: [{ id: 'dress', name: '连衣裙', en: 'dress', category: 'dresses' }],
  },
  {
    id: 'shoes',
    name: '鞋',
    subcategories: [{ id: 'shoes', name: '鞋', en: 'shoes', category: 'shoes' }],
  },
];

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
export function categoryOfSubcategory(id: string): GarmentCategory {
  const found = findSubcategory(id);
  if (!found) throw new Error(`未知的衣服细分：${id}`);
  return found.category;
}

/** 生成 “a black T-shirt” 这类英文描述，写进试衣提示词。 */
export function describeGarmentDetail(subcategoryId: string, color?: string): string {
  const subcategory = findSubcategory(subcategoryId);
  const noun = subcategory?.en ?? 'garment';
  const trimmed = color?.trim();
  if (!trimmed) return `a ${noun}`;
  // 英文颜色名直接拼；中文颜色原样带引号，模型也能理解。
  const looksEnglish = /^[A-Za-z\s-]+$/.test(trimmed);
  return looksEnglish ? `a ${trimmed.toLowerCase()} ${noun}` : `a ${noun} in "${trimmed}"`;
}

/** 前端的展示名：品牌 + 型号，缺省回落到细分名。 */
export function wardrobeDisplayName(item: {
  brand?: string;
  model?: string;
  subcategory: string;
}): string {
  const parts = [item.brand?.trim(), item.model?.trim()].filter((part): part is string => Boolean(part));
  if (parts.length > 0) return parts.join(' ');
  return findSubcategory(item.subcategory)?.name ?? '未命名衣服';
}
