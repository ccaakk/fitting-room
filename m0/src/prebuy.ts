import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveVisionApiKey, visionEstimateCostCny, type AppConfig } from './config.ts';
import { extractJsonRecord, wantsJsonModeRetry } from './chat-json.ts';
import { asRecord, describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { CandidateGarment, PrebuyCandidateInput, PrebuyProposal } from './looksets.ts';
import { actualRelayCost } from './providers/relay-media.ts';
import {
  buildTextChatBody,
  runChatCompletion,
  sanitizeChatRequest,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';
import type { RunRecorder } from './run-store.ts';
import { MAX_TRYON_GARMENTS, validateTryonCategories } from './tryon-rules.ts';
import type { Category, ModelGender, WardrobeRunRecord } from './types.ts';
import {
  findSubcategory,
  isAccessoryCategory,
  isSubcategorySuitableForGender,
  isWardrobeItemExpired,
  wardrobeDisplayName,
  type WardrobeItem,
} from './wardrobe.ts';
import {
  runVisionRecognition,
  type VisionCandidate,
  type VisionExecutor,
} from './wardrobe-vision.ts';

const REASON_MAX = 200;
const TITLE_MAX = 40;
const MAX_CATALOG_ENTRIES = 240;

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeVisionRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `vision-${stamp}-${suffix}`;
}


// ---------- 候选衣服识别 ----------

export interface CandidateRecognitionInput {
  /** 已归一化的候选衣服/模特照片 JPEG。 */
  image: Buffer;
  config: AppConfig;
  execute?: VisionExecutor;
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  recorder?: RunRecorder;
}

export interface CandidateRecognitionOutcome {
  candidates: PrebuyCandidateInput[];
  record?: WardrobeRunRecord;
  error?: string;
  /** 视觉模型或凭证未配置：没有调用、没有记账，需要手动填写。 */
  skipped?: boolean;
}

function prebuyCandidateFromVision(vision: VisionCandidate): PrebuyCandidateInput {
  const found = vision.subcategory ? findSubcategory(vision.subcategory) : undefined;
  const color = vision.color.trim();
  const pattern = vision.pattern?.trim();
  const candidate: CandidateGarment = found
    ? {
        subcategory: found.id,
        category: found.category,
        ...(color ? { color } : {}),
        ...(pattern ? { pattern } : {}),
        source: 'vision',
      }
    : {
        subcategory: '',
        category: '',
        ...(color ? { color } : {}),
        ...(pattern ? { pattern } : {}),
        source: 'manual',
      };
  return {
    candidate,
    image: vision.image,
    cropped: vision.cropped,
    ...(vision.garmentAttributes ? { garmentAttributes: vision.garmentAttributes } : {}),
  };
}

/**
 * 买前候选识别：复用照片导入的多件识别，只读取候选，不写衣柜。
 * 未配置视觉模型、额度不足或识别失败都不抛错，由调用方标记为需要手动填写。
 */
export async function runCandidateRecognition(
  input: CandidateRecognitionInput,
): Promise<CandidateRecognitionOutcome> {
  const { config } = input;
  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel || !resolveVisionApiKey(config.relay)) {
    return { candidates: [], skipped: true, error: '视觉模型未配置，请手动填写品类和颜色' };
  }

  try {
    const outcome = await runVisionRecognition({
      image: input.image,
      config,
      ...(input.execute ? { execute: input.execute } : {}),
      ...(input.runsDir ? { runsDir: input.runsDir } : {}),
      ...(input.recordLedger ? { recordLedger: input.recordLedger } : {}),
      ...(input.recorder ? { recorder: input.recorder } : {}),
      withPoseReference: false,
      summaryLabel: '买前候选识别',
    });
    if (outcome.record.status !== 'succeeded') {
      return {
        candidates: [],
        record: outcome.record,
        error: outcome.record.error ?? '候选识别失败，请手动填写品类和颜色',
      };
    }
    const candidates = outcome.candidates.map(prebuyCandidateFromVision);
    return {
      candidates,
      record: outcome.record,
      ...(candidates.length === 0 ? { error: '没有识别出候选衣服，请手动填写' } : {}),
    };
  } catch (error) {
    return { candidates: [], error: `候选识别未执行：${describeError(error)}` };
  }
}

// ---------- 衣柜目录 ----------

export interface PrebuyCatalogEntry {
  itemId: string;
  variantId: string;
  subcategory: string;
  category: Category;
  color?: string;
  pattern?: string;
  /** 简短展示名：品牌 + 型号，缺省用细分名。 */
  name: string;
}

/** 只读取永久衣柜、未过期单品；每种配色/图案单独一条，方便模型选具体变体。 */
export function buildPrebuyCatalog(items: WardrobeItem[]): PrebuyCatalogEntry[] {
  const catalog: PrebuyCatalogEntry[] = [];
  for (const item of items) {
    if (item.expiresAt || isWardrobeItemExpired(item)) continue;
    for (const variant of item.variants) {
      if (catalog.length >= MAX_CATALOG_ENTRIES) return catalog;
      catalog.push({
        itemId: item.id,
        variantId: variant.id,
        subcategory: item.subcategory,
        category: item.category,
        ...(variant.color?.trim() ? { color: variant.color.trim() } : {}),
        ...(variant.pattern?.trim() ? { pattern: variant.pattern.trim() } : {}),
        name: wardrobeDisplayName(item),
      });
    }
  }
  return catalog;
}

/**
 * 按所选模特性别过滤搭配目录：男模特排除女款细分（裙装、高跟鞋、丝袜、发饰等）。
 * 候选衣服不在目录里，永远不会被过滤；女模特和未知性别原样返回。
 */
export function filterCatalogForModel(
  catalog: PrebuyCatalogEntry[],
  gender?: ModelGender,
): PrebuyCatalogEntry[] {
  if (gender !== 'male') return catalog;
  return catalog.filter((entry) => isSubcategorySuitableForGender(entry.subcategory, gender));
}

// ---------- 可行性与确定性兜底 ----------

export function isCandidateReady(
  candidate: CandidateGarment,
): candidate is CandidateGarment & { category: Category } {
  return Boolean(candidate.category && candidate.subcategory && findSubcategory(candidate.subcategory));
}

export class PrebuyFeasibilityError extends Error {
  readonly status = 422;
  readonly missing: string[];

  constructor(message: string, missing: string[] = []) {
    super(message);
    this.name = 'PrebuyFeasibilityError';
    this.missing = missing;
  }
}

/**
 * 一套搭配是否完整：整套造型可单独成立；连衣裙需配鞋；其余需要上装/外套 + 下装 + 鞋。
 * 候选是外套时还要求有一件内搭上装。
 */
export function isCompleteOutfit(candidateCategory: Category | '', categories: Category[]): boolean {
  if (!candidateCategory) return false;
  const set = new Set(categories);
  if (set.has('costume')) return true;
  if (set.has('dresses')) return set.has('shoes');
  if (candidateCategory === 'outwear' && !set.has('tops')) return false;
  const hasUpper = set.has('tops') || set.has('outwear');
  return hasUpper && set.has('bottoms') && set.has('shoes');
}

/** 候选衣服要组成完整搭配还缺哪些大类；available 应包含候选自身的大类。 */
function missingCategoriesFor(candidateCategory: Category, available: Set<Category>): string[] {
  if (candidateCategory === 'costume') return [];
  if (candidateCategory === 'bags' || candidateCategory === 'glasses' || candidateCategory === 'wigs') {
    if (available.has('costume')) return [];
  }
  const missing: string[] = [];
  const hasShoes = available.has('shoes');
  const hasDress = available.has('dresses');
  const hasTops = available.has('tops');
  const hasOuter = available.has('outwear');
  const hasBottoms = available.has('bottoms');
  const hasUpper = hasTops || hasOuter;

  if (candidateCategory === 'dresses') {
    if (!hasShoes) missing.push('鞋');
    return missing;
  }
  if (candidateCategory === 'outwear') {
    if (!hasTops) missing.push('上装');
    if (!hasBottoms) missing.push('下装');
    if (!hasShoes) missing.push('鞋');
    return missing;
  }
  if (candidateCategory === 'tops') {
    if (!hasBottoms) missing.push('下装');
    if (!hasShoes) missing.push('鞋');
    return missing;
  }
  if (candidateCategory === 'bottoms') {
    if (!hasUpper) missing.push('上装');
    if (!hasShoes) missing.push('鞋');
    return missing;
  }
  if (candidateCategory === 'shoes') {
    if (hasDress) return [];
    if (!hasUpper) missing.push('上装');
    if (!hasBottoms) missing.push('下装');
    return missing;
  }
  // 配饰类：需要连衣裙 + 鞋，或上装/外套 + 下装 + 鞋。
  if (!hasShoes) missing.push('鞋');
  if (!hasDress) {
    if (!hasUpper) missing.push('上装');
    if (!hasBottoms) missing.push('下装');
  }
  return missing;
}

interface CatalogPools {
  tops: PrebuyCatalogEntry[];
  outwear: PrebuyCatalogEntry[];
  bottoms: PrebuyCatalogEntry[];
  shoes: PrebuyCatalogEntry[];
  dresses: PrebuyCatalogEntry[];
  costumes: PrebuyCatalogEntry[];
  accessories: PrebuyCatalogEntry[];
}

const POOL_CAP = 6;
const ACCESSORY_POOL_CAP = 8;

function catalogPools(catalog: PrebuyCatalogEntry[]): CatalogPools {
  const byCategory = (category: Category): PrebuyCatalogEntry[] =>
    catalog.filter((entry) => entry.category === category);
  // 假发容易被大量配饰挤出配饰池：先保留最多 2 件假发，再按顺序补足其余配饰。
  const accessories: PrebuyCatalogEntry[] = [];
  for (const entry of catalog) {
    if (entry.category !== 'wigs') continue;
    if (accessories.length >= 2) break;
    accessories.push(entry);
  }
  for (const entry of catalog) {
    if (!isAccessoryCategory(entry.category) || entry.category === 'wigs') continue;
    if (accessories.length >= ACCESSORY_POOL_CAP) break;
    accessories.push(entry);
  }
  return {
    tops: byCategory('tops').slice(0, POOL_CAP),
    outwear: byCategory('outwear').slice(0, POOL_CAP),
    bottoms: byCategory('bottoms').slice(0, POOL_CAP),
    shoes: byCategory('shoes').slice(0, POOL_CAP),
    dresses: byCategory('dresses').slice(0, POOL_CAP),
    costumes: byCategory('costume').slice(0, 3),
    accessories,
  };
}

function baseSetsForCandidate(candidateCategory: Category, pools: CatalogPools): PrebuyCatalogEntry[][] {
  const { tops, outwear, bottoms, shoes, dresses, costumes } = pools;
  const uppers = [...tops, ...outwear];
  const bases: PrebuyCatalogEntry[][] = [];
  switch (candidateCategory) {
    case 'costume':
      bases.push([]);
      break;
    case 'dresses':
      for (const shoe of shoes) bases.push([shoe]);
      break;
    case 'tops':
      for (const bottom of bottoms) {
        for (const shoe of shoes) bases.push([bottom, shoe]);
      }
      break;
    case 'outwear':
      for (const top of tops) {
        for (const bottom of bottoms) {
          for (const shoe of shoes) bases.push([top, bottom, shoe]);
        }
      }
      break;
    case 'bottoms':
      for (const upper of uppers) {
        for (const shoe of shoes) bases.push([upper, shoe]);
      }
      break;
    case 'shoes':
      for (const dress of dresses) bases.push([dress]);
      for (const upper of uppers) {
        for (const bottom of bottoms) bases.push([upper, bottom]);
      }
      break;
    default: {
      const costumeCompanion = candidateCategory === 'bags' || candidateCategory === 'glasses' || candidateCategory === 'wigs';
      if (costumeCompanion) {
        for (const costume of costumes) bases.push([costume]);
      }
      for (const dress of dresses) {
        for (const shoe of shoes) bases.push([dress, shoe]);
      }
      for (const upper of uppers) {
        for (const bottom of bottoms) {
          for (const shoe of shoes) bases.push([upper, bottom, shoe]);
        }
      }
      break;
    }
  }
  return bases;
}

function outfitKey(entries: PrebuyCatalogEntry[]): string {
  return entries
    .map((entry) => `${entry.itemId}:${entry.variantId}`)
    .sort()
    .join('|');
}

function entriesValidForCandidate(
  candidate: CandidateGarment & { category: Category },
  entries: PrebuyCatalogEntry[],
): boolean {
  const itemIds = entries.map((entry) => entry.itemId);
  if (new Set(itemIds).size !== itemIds.length) return false;
  if (entries.length + 1 > MAX_TRYON_GARMENTS) return false;
  const categories: Category[] = [candidate.category, ...entries.map((entry) => entry.category)];
  try {
    validateTryonCategories(categories, [candidate, ...entries].map((item) => ({ subcategory: item.subcategory })));
  } catch {
    return false;
  }
  return isCompleteOutfit(candidate.category, categories);
}

function entryLabel(entry: PrebuyCatalogEntry): string {
  const subcategory = findSubcategory(entry.subcategory)?.name ?? entry.subcategory;
  const color = entry.color?.trim();
  return `${color ? `${color} ` : ''}${subcategory}`;
}

function proposalFromEntries(
  candidate: CandidateGarment,
  entries: PrebuyCatalogEntry[],
  index: number,
): PrebuyProposal {
  const candidateName = findSubcategory(candidate.subcategory)?.name ?? '候选单品';
  const candidateLabel = `${candidate.color?.trim() ? `${candidate.color.trim()} ` : ''}${candidateName}`;
  const labels = entries.map(entryLabel);
  const hasOuter = entries.some((entry) => entry.category === 'outwear');
  const hasAccessory = entries.some((entry) => isAccessoryCategory(entry.category));
  const hasDress = entries.some((entry) => entry.category === 'dresses');
  const hasCostume = entries.some((entry) => entry.category === 'costume');
  let title = '基础日常';
  if (hasCostume) title = '整套造型';
  else if (hasDress) title = '轻盈裙装';
  else if (hasOuter) title = '叠穿层次';
  else if (hasAccessory) title = '配饰点睛';
  const pairing = labels.length > 0 ? labels.join('、') : '完整造型';
  const extra = hasOuter
    ? '外套叠穿增加层次感'
    : hasAccessory
      ? '配饰让整体更有重点'
      : hasDress
        ? '裙装比例轻盈'
        : hasCostume
          ? '整套造型风格统一'
          : '配色和版型干净耐看';
  return {
    id: `rules-${index + 1}`,
    title,
    reason: `用${candidateLabel}搭配${pairing}，${extra}。`,
    source: 'rules',
    items: entries.map((entry) => ({ itemId: entry.itemId, variantId: entry.variantId })),
  };
}

export interface FallbackComposition {
  proposals: PrebuyProposal[];
  /** 衣柜里缺少的大类（用于 422 提示）；数量不够但品类齐全时为空。 */
  missing: string[];
}

/** 确定性兜底组合器：先找出能成立的基础搭配，再用外套和配饰补足到 limit 套互不重复的完整搭配。 */
export function composeFallbackProposals(
  candidate: CandidateGarment,
  catalog: PrebuyCatalogEntry[],
  limit = 1,
): FallbackComposition {
  const available = new Set<Category>(catalog.map((entry) => entry.category));
  if (candidate.category) available.add(candidate.category);
  const missing = candidate.category ? missingCategoriesFor(candidate.category, available) : [];
  if (!isCandidateReady(candidate)) return { proposals: [], missing };

  const pools = catalogPools(catalog);
  const bases = baseSetsForCandidate(candidate.category, pools);
  const seen = new Set<string>();
  const proposals: PrebuyProposal[] = [];

  const consider = (entries: PrebuyCatalogEntry[]): void => {
    if (proposals.length >= limit) return;
    if (!entriesValidForCandidate(candidate, entries)) return;
    const key = outfitKey(entries);
    if (seen.has(key)) return;
    seen.add(key);
    proposals.push(proposalFromEntries(candidate, entries, proposals.length));
  };

  // 候选本身是上装时，基础搭配里没有 tops，但外套仍然可以叠穿；候选是外套则不再加第二件外套。
  const canLayerOuter = (base: PrebuyCatalogEntry[]): boolean =>
    candidate.category !== 'outwear' &&
    !base.some((entry) => entry.category === 'outwear') &&
    (candidate.category === 'tops' || base.some((entry) => entry.category === 'tops'));

  // 1) 基础搭配
  for (const base of bases) consider(base);
  // 2) 加一件外套
  for (const base of bases) {
    if (proposals.length >= limit) break;
    if (!canLayerOuter(base)) continue;
    for (const outer of pools.outwear) consider([...base, outer]);
  }
  // 3) 加一件配饰
  for (const base of bases) {
    if (proposals.length >= limit) break;
    for (const accessory of pools.accessories) consider([...base, accessory]);
  }
  // 4) 外套 + 配饰
  for (const base of bases) {
    if (proposals.length >= limit) break;
    if (!canLayerOuter(base)) continue;
    for (const outer of pools.outwear) {
      for (const accessory of pools.accessories) {
        consider([...base, outer, accessory]);
      }
    }
  }
  return { proposals, missing };
}

const PREBUY_PROPOSAL_COUNT = 1;

const MALE_GENDER_FILTER_NOTE =
  '（男模特不会推荐裙装、高跟鞋、丝袜、发饰等女款单品，请先在衣柜添加男款或男女通用单品后再试）';

function assertFallbackFeasible(
  candidate: CandidateGarment,
  catalog: PrebuyCatalogEntry[],
  options: { genderFiltered?: boolean } = {},
): PrebuyProposal[] {
  if (!isCandidateReady(candidate)) {
    throw new PrebuyFeasibilityError('请先选择候选衣服的品类');
  }
  const fallback = composeFallbackProposals(candidate, catalog, PREBUY_PROPOSAL_COUNT);
  if (fallback.proposals.length < PREBUY_PROPOSAL_COUNT) {
    const note = options.genderFiltered ? MALE_GENDER_FILTER_NOTE : '';
    if (fallback.missing.length > 0) {
      throw new PrebuyFeasibilityError(
        `衣柜里还缺少${fallback.missing.join('、')}，无法配出一套完整搭配${note}`,
        fallback.missing,
      );
    }
    throw new PrebuyFeasibilityError(
      `衣柜里的单品还不足以配出一套完整搭配，请再添加一些单品${note}`,
    );
  }
  return fallback.proposals;
}

// ---------- 文本模型搭配建议 ----------

export function buildProposalPrompt(
  candidate: CandidateGarment,
  catalog: PrebuyCatalogEntry[],
  modelGender?: ModelGender,
): string {
  const subcategory = findSubcategory(candidate.subcategory);
  const candidateInfo = {
    subcategory: candidate.subcategory,
    category: candidate.category,
    name: subcategory?.name ?? candidate.subcategory,
    ...(candidate.color ? { color: candidate.color } : {}),
    ...(candidate.pattern ? { pattern: candidate.pattern } : {}),
  };
  const catalogText = JSON.stringify(
    catalog.map((entry) => ({
      itemId: entry.itemId,
      variantId: entry.variantId,
      subcategory: entry.subcategory,
      category: entry.category,
      ...(entry.color ? { color: entry.color } : {}),
      ...(entry.pattern ? { pattern: entry.pattern } : {}),
      name: entry.name,
    })),
  );
  return [
    'You are a practical fashion stylist. Build 1 complete outfit from the user wardrobe that includes the candidate garment.',
    `Candidate garment (always included, not listed in itemId): ${JSON.stringify(candidateInfo)}`,
    `Wardrobe catalog (use ONLY itemId + variantId pairs that appear here): ${catalogText}`,
    'Rules for every outfit:',
    '- Use only itemId/variantId pairs from the catalog; never invent ids; do not repeat the same itemId in one outfit.',
    '- Include the candidate garment plus 1 to 8 catalog items (candidate + items total at most 9).',
    '- A complete outfit is: a costume alone (only bags, glasses or a wig may be added), OR a dress with shoes (only accessories, shoes or a wig may be added), OR a top/outerwear with bottoms and shoes. A wig may accompany any of these: it replaces the hairstyle and may be used at most once per outfit.',
    '- If the candidate is outerwear, also include a top as the inner layer.',
    '- At most 2 socks, and at most 1 of them may be tights or waist-length socks (never two pairs of tights). Do not mix a dress with tops/bottoms/outerwear.',
    ...(modelGender === 'male'
      ? ['- The selected model is male; the catalog already excludes dresses, skirts, high heels, stockings, tights and hair accessories. Never mention or suggest them.']
      : []),
    'Prefer color coordination and a complete, wearable look.',
    'Return strict JSON with this exact shape and Chinese titles/reasons:',
    '{"proposals":[{"title":"<short Chinese title>","reason":"<one Chinese sentence explaining the styling>","items":[{"itemId":"...","variantId":"..."}]}]}',
    'Do not add explanations or any text outside the JSON.',
  ].join('\n');
}

export interface ProposalValidationResult {
  proposals: PrebuyProposal[];
  error?: string;
}

/** 严格校验模型给出的搭配：ID/变体存在、品类规则、完整度、件数、去重；不合格的整套丢弃。 */
export function validateProposalText(
  text: string,
  candidate: CandidateGarment,
  catalog: PrebuyCatalogEntry[],
): ProposalValidationResult {
  if (!isCandidateReady(candidate)) return { proposals: [], error: '请先选择候选衣服的品类' };
  const extracted = extractJsonRecord(text);
  if (!extracted.ok) return { proposals: [], error: extracted.error };
  const rawProposals = extracted.record.proposals;
  if (!Array.isArray(rawProposals)) {
    return { proposals: [], error: '模型返回的 JSON 缺少 proposals 数组' };
  }
  const byKey = new Map(catalog.map((entry) => [`${entry.itemId}:${entry.variantId}`, entry]));
  const seen = new Set<string>();
  const proposals: PrebuyProposal[] = [];
  for (const raw of rawProposals) {
    if (proposals.length >= PREBUY_PROPOSAL_COUNT) break;
    const record = asRecord(raw);
    if (!record || !Array.isArray(record.items)) continue;
    const entries: PrebuyCatalogEntry[] = [];
    let valid = true;
    for (const rawItem of record.items) {
      const itemRecord = asRecord(rawItem);
      const itemId = typeof itemRecord?.itemId === 'string' ? itemRecord.itemId : '';
      const variantId = typeof itemRecord?.variantId === 'string' ? itemRecord.variantId : '';
      const entry = byKey.get(`${itemId}:${variantId}`);
      if (!entry) {
        valid = false;
        break;
      }
      entries.push(entry);
    }
    if (!valid || entries.length === 0) continue;
    if (!entriesValidForCandidate(candidate, entries)) continue;
    const key = outfitKey(entries);
    if (seen.has(key)) continue;
    seen.add(key);
    const title =
      typeof record.title === 'string' && record.title.trim()
        ? record.title.trim().slice(0, TITLE_MAX)
        : `AI 搭配 ${proposals.length + 1}`;
    const reason =
      typeof record.reason === 'string' && record.reason.trim()
        ? record.reason.trim().slice(0, REASON_MAX)
        : '按品类和配色搭配出的一套完整造型。';
    proposals.push({
      id: `model-${proposals.length + 1}`,
      title,
      reason,
      source: 'model',
      items: entries.map((entry) => ({ itemId: entry.itemId, variantId: entry.variantId })),
    });
  }
  if (proposals.length === 0) return { proposals: [], error: '模型没有返回可用的搭配建议' };
  return { proposals };
}

export interface ProposalGenerationInput {
  candidate: CandidateGarment;
  catalog: PrebuyCatalogEntry[];
  /** 所选模特的性别；男模特会先过滤掉女款单品再生成建议，未传则不过滤。 */
  modelGender?: ModelGender;
  config: AppConfig;
  execute?: VisionExecutor;
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  recorder?: RunRecorder;
}

export interface ProposalGenerationOutcome {
  proposals: PrebuyProposal[];
  record?: WardrobeRunRecord;
  warning?: string;
}

function proposalItemsKey(proposal: PrebuyProposal): string {
  return proposal.items
    .map((item) => `${item.itemId}:${item.variantId}`)
    .sort()
    .join('|');
}

function renumberProposals(proposals: PrebuyProposal[]): PrebuyProposal[] {
  return proposals.map((proposal, index) => ({ ...proposal, id: `proposal-${index + 1}` }));
}

/**
 * 生成 1 套买前搭配：先做确定性可行性检查（不可行时 422 且不调用模型），
 * 再尝试纯文本模型；模型失败或返回无效时用规则组合兜底。
 */
export async function generatePrebuyProposals(
  input: ProposalGenerationInput,
): Promise<ProposalGenerationOutcome> {
  const { candidate, config, modelGender } = input;
  const catalog = filterCatalogForModel(input.catalog, modelGender);
  const genderFiltered = modelGender === 'male' && catalog.length < input.catalog.length;
  const fallbackProposals = assertFallbackFeasible(candidate, catalog, { genderFiltered });

  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel || !resolveVisionApiKey(config.relay)) {
    return {
      proposals: renumberProposals(fallbackProposals),
      warning: '视觉模型未配置，已使用基础搭配建议',
    };
  }

  const estimatedCostCny = visionEstimateCostCny(config.relay);
  const runId = makeVisionRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  // 额度不足直接抛出（403），不悄悄降级成规则建议。
  input.recorder?.reserve({
    runId,
    kind: 'vision',
    provider: 'relay',
    model: visionModel,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  const runsRoot = input.runsDir ?? RUNS_DIR;
  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const prompt = buildProposalPrompt(candidate, catalog, modelGender);
  const execute = input.execute ?? runChatCompletion;
  let result: ChatCompletionResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let modelProposals: PrebuyProposal[] = [];

  try {
    let body = buildTextChatBody({ model: visionModel, prompt });
    writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
    result = await execute(config, body);
    if (wantsJsonModeRetry(result)) {
      body = buildTextChatBody({ model: visionModel, prompt, jsonMode: false });
      writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
      result = await execute(config, body);
    }
    if (result.status === 'succeeded') {
      const parsed = validateProposalText(result.content ?? '', candidate, catalog);
      if (parsed.error) {
        result = { ...result, status: 'failed', error: parsed.error };
      } else {
        modelProposals = parsed.proposals;
      }
    }
  } catch (error) {
    result = { status: 'failed', totalLatencyMs: Date.now() - startedAtMs, error: describeError(error) };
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
    estimatedSummary: `买前搭配建议 ${modelProposals.length} 套 · ${visionModel}`,
    itemCount: modelProposals.length,
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);

  if (modelProposals.length === 0) {
    return {
      proposals: renumberProposals(fallbackProposals),
      record,
      warning: `AI 搭配生成失败（${error ?? '没有有效建议'}），已使用基础搭配建议`,
    };
  }

  const combined = [...modelProposals];
  const seen = new Set(combined.map(proposalItemsKey));
  for (const proposal of fallbackProposals) {
    if (combined.length >= PREBUY_PROPOSAL_COUNT) break;
    const key = proposalItemsKey(proposal);
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(proposal);
  }
  return {
    proposals: renumberProposals(combined.slice(0, PREBUY_PROPOSAL_COUNT)),
    record,
  };
}
