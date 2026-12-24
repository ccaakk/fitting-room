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
import type { Category } from './types.ts';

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
}

export interface GarmentGroup {
  id: string;
  name: string;
  /** 配饰大类：整组都是配饰，试衣时可和连衣裙叠加。 */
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
  {
    id: 'hats',
    name: '帽子',
    accessory: true,
    subcategories: [
      { id: 'cap', name: '棒球帽', en: 'baseball cap', category: 'hats' },
      { id: 'bucket-hat', name: '渔夫帽', en: 'bucket hat', category: 'hats' },
      { id: 'beanie', name: '针织帽', en: 'knit beanie', category: 'hats' },
      { id: 'sun-hat', name: '遮阳帽', en: 'sun hat', category: 'hats' },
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
    ],
  },
  {
    id: 'glasses',
    name: '眼镜',
    accessory: true,
    subcategories: [
      { id: 'eyeglasses', name: '框架眼镜', en: 'eyeglasses', category: 'glasses' },
      { id: 'sunglasses', name: '太阳镜', en: 'sunglasses', category: 'glasses' },
    ],
  },
  {
    id: 'scarves',
    name: '围巾',
    accessory: true,
    subcategories: [
      { id: 'scarf', name: '围巾', en: 'scarf', category: 'scarves' },
      { id: 'shawl', name: '披肩', en: 'shawl', category: 'scarves' },
    ],
  },
  {
    id: 'socks',
    name: '袜子',
    accessory: true,
    subcategories: [
      { id: 'socks', name: '袜子', en: 'socks', category: 'socks' },
      { id: 'stockings', name: '丝袜', en: 'stockings', category: 'socks' },
    ],
  },
  {
    id: 'jewelry',
    name: '首饰',
    accessory: true,
    subcategories: [
      { id: 'necklace', name: '项链', en: 'necklace', category: 'necklaces' },
      { id: 'earrings', name: '耳环', en: 'earrings', category: 'earrings' },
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

const PLURAL_NOUNS = new Set(['earrings', 'socks', 'sunglasses', 'eyeglasses']);

/**
 * 生成 “a black T-shirt” 这类英文描述，写进试衣提示词；有版型属性时追加短语，例如
 * “a white shirt, loose fit, straight cut, hem ends at the hip”。没有属性时输出与旧版一致。
 */
export function describeGarmentDetail(subcategoryId: string, color?: string, attributes?: GarmentAttributes): string {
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
    item.color,
    item.notes,
    findSubcategory(item.subcategory)?.name,
    wardrobeDisplayName(item),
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
  limit?: number;
  /** keyset 分页：上一页最后一行的 (created_at, id)。 */
  before?: { createdAt: string; id: string };
}

export interface WardrobePage {
  items: WardrobeItem[];
  /** 关键词 + 大类命中的总条数（不受 limit/before 影响）。 */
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

  const matched = items.filter(
    (item) => (!category || groupIdOfItem(item) === category) && wardrobeMatchesQuery(item, q),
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
    const color = item.color?.trim();
    if (!color || seenColors.has(color)) continue;
    seenColors.add(color);
    colors.push(color);
  }

  return { items: page, matched: matched.length, total: items.length, hasMore: after.length > limit, colors };
}

export interface WardrobeItem {
  id: string;
  /** 试衣大类。 */
  category: Category;
  /** 细分 id，见 GARMENT_TAXONOMY。 */
  subcategory: string;
  brand?: string;
  model?: string;
  color?: string;
  /** 购买链接只保存，不抓取。 */
  link?: string;
  notes?: string;
  /** 版型、层次、遮挡等属性；旧条目可能没有。 */
  garmentAttributes?: GarmentAttributes;
  /** 当前正面单品图对应的版型描述（describeGarmentAttributesEn）；undefined = 旧数据/未知，不提示过期。 */
  frontShapeText?: string;
  /** 槽位 → 相对 ROOT 的图片路径。front 必有，back/细节可选。 */
  images: Partial<Record<WardrobeSlot, string>>;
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
  color?: string;
  link?: string;
  notes?: string;
  /** undefined = 请求里没带（编辑时保留原值）；null = 显式清空。 */
  garmentAttributes?: GarmentAttributes | null;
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
    link,
    notes: text('notes', 500),
    ...(garmentAttributes !== undefined ? { garmentAttributes } : {}),
  };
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
    return parsed as WardrobeItem[];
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

  /** 只解析登记过的槽位，且路径必须落在衣柜目录内。 */
  resolveImage(id: string, slot: string): string | undefined {
    const item = this.get(id);
    if (!item || !isWardrobeSlot(slot)) return undefined;
    const relativePath = item.images[slot];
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
    const item: WardrobeItem = {
      id,
      category: categoryOfSubcategory(normalized.subcategory),
      subcategory: normalized.subcategory,
      brand: normalized.brand,
      model: normalized.model,
      color: normalized.color,
      link: normalized.link,
      notes: normalized.notes,
      ...(normalized.garmentAttributes ? { garmentAttributes: normalized.garmentAttributes } : {}),
      // 新建时正面图和版型同时确定，视为已同步。
      frontShapeText: describeGarmentAttributesEn(normalized.garmentAttributes ?? undefined),
      images,
      ...(scope === 'temporary'
        ? { expiresAt: new Date(createdAt.getTime() + TEMPORARY_WARDROBE_RETENTION_MS).toISOString() }
        : {}),
      createdAt: createdAt.toISOString(),
    };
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

    const nextImages: Partial<Record<WardrobeSlot, string>> = { ...existing.images };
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
      const updated: WardrobeItem = {
        ...current,
        category: categoryOfSubcategory(normalized.subcategory),
        subcategory: normalized.subcategory,
        brand: normalized.brand,
        model: normalized.model,
        color: normalized.color,
        link: normalized.link,
        notes: normalized.notes,
        images: nextImages,
        updatedAt,
      };
      // 请求没带 garmentAttributes 时保留原值；显式 null 才清空。
      if (normalized.garmentAttributes === null) delete updated.garmentAttributes;
      else if (normalized.garmentAttributes !== undefined) updated.garmentAttributes = normalized.garmentAttributes;
      // 正面图换了（上传/重生成）就重新同步；只改版型属性不换图时保留旧描述，从而标记为过期。
      const nextShapeText = describeGarmentAttributesEn(updated.garmentAttributes);
      if (Object.prototype.hasOwnProperty.call(imageChanges, 'front') && imageChanges.front !== null) {
        updated.frontShapeText = nextShapeText;
      } else if (nextShapeText !== describeGarmentAttributesEn(current.garmentAttributes)) {
        updated.frontShapeText =
          current.frontShapeText !== undefined ? current.frontShapeText : describeGarmentAttributesEn(current.garmentAttributes);
      }
      const nextItems = [...this.items];
      nextItems[currentIndex] = updated;
      this.persist(nextItems);
      this.items = nextItems;

      // JSON 写成功后再清理被删除槽位的文件；清理失败只留下不可达文件。
      const wardrobeRoot = resolve(this.dir) + sep;
      for (const slot of removedSlots) {
        const relativePath = existing.images[slot];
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

/** 版型属性改过但正面单品图还没按新版型重生成；旧数据（无 frontShapeText）不算过期。 */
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
