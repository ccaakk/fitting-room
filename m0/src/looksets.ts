import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { GarmentAttributes } from './garment-attributes.ts';
import type { ImageSize } from './sizes.ts';
import type { Category, ModelGender } from './types.ts';

export const LOOKSET_VERSION = 1;

export type LookSetKind = 'prebuy' | 'ootd';
export type LookSetItemStatus = 'waiting' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type LookSetJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export type LookSlot = 'look-1' | 'look-2' | 'look-3' | 'look-candidate';
export type OotdSceneId = 'street' | 'cafe' | 'studio';
export type PlanShotSlot = 'shot-1' | 'shot-2' | 'shot-3' | 'shot-4';
export type ShotSlot = PlanShotSlot | 'shot-street' | 'shot-cafe' | 'shot-studio';

export const OOTD_SCENE_IDS: readonly OotdSceneId[] = ['street', 'cafe', 'studio'];
export const OOTD_PLAN_COUNT = 4;
export const OOTD_MIN_SHOTS = 2;
export const OOTD_MAX_SHOTS = 4;

export interface CandidateGarment {
  /** 细分品类 id；空串表示尚未识别/填写，需要用户手动选择。 */
  subcategory: string;
  /** 由细分推导的大类；未填写时为空串。 */
  category: Category | '';
  color?: string;
  pattern?: string;
  source: 'vision' | 'manual';
  confidence?: number;
}

/** 买前试搭最多保留的候选件数，与照片导入单次识别上限一致。 */
export const MAX_PREBUY_CANDIDATES = 10;
export const PREBUY_CANDIDATE_IDS = [
  'candidate-1',
  'candidate-2',
  'candidate-3',
  'candidate-4',
  'candidate-5',
  'candidate-6',
  'candidate-7',
  'candidate-8',
  'candidate-9',
  'candidate-10',
] as const;
export type PrebuyCandidateId = (typeof PREBUY_CANDIDATE_IDS)[number];

export interface PrebuyCandidate {
  /** 同时是图片槽位名，文件为 candidate-N.jpg。 */
  id: PrebuyCandidateId;
  candidate: CandidateGarment;
  /** false 表示直接使用上传原图（未按 bbox 裁剪）。 */
  cropped: boolean;
  garmentAttributes?: GarmentAttributes;
}

export function isPrebuyCandidateId(value: string): value is PrebuyCandidateId {
  return (PREBUY_CANDIDATE_IDS as readonly string[]).includes(value);
}

export interface PrebuyProposalItem {
  itemId: string;
  variantId: string;
}

/** 「仅试穿候选」伪建议的 id：不搭配衣柜单品，单独试穿候选衣服。 */
export const CANDIDATE_ONLY_PROPOSAL_ID = 'candidate-only';
/** 仅试穿候选使用独立槽位，避免和搭配建议抢占 look-1。 */
export const CANDIDATE_LOOK_SLOT: LookSlot = 'look-candidate';

export interface PrebuyProposal {
  id: string;
  title: string;
  reason: string;
  /** candidate 表示不搭配衣柜单品的「仅试穿候选」伪建议（items 为空）。 */
  source: 'model' | 'rules' | 'candidate';
  items: PrebuyProposalItem[];
}

export interface PrebuyLook {
  proposalId: string;
  slot: LookSlot;
  status: LookSetItemStatus;
  runId?: string;
  error?: string;
}

/** 候选衣服存入临时衣柜后的关联；重复点击时据此更新同一件单品而不是新建。 */
export interface PrebuySavedWardrobe {
  itemId: string;
  savedAt: string;
}

export interface OotdPlanComposition {
  framing: string;
  subjectScale: string;
  cameraAngle: string;
  lensLook: string;
}

export interface OotdPlanShot {
  id: string;
  slot: PlanShotSlot;
  title: string;
  /** 画册里用的拉丁短标签。 */
  labelEn: string;
  scene: string;
  pose: string;
  composition: OotdPlanComposition;
  lighting: string;
  /** 给生图模型的英文摄影说明；人物/服装锁定由服务端固定追加。 */
  prompt: string;
}

export interface OotdShot {
  planId: string;
  slot: ShotSlot;
  status: LookSetItemStatus;
  runId?: string;
  error?: string;
}

export interface LegacyOotdShot {
  sceneId: OotdSceneId;
  slot: ShotSlot;
  status: LookSetItemStatus;
  runId?: string;
  error?: string;
}

/** 某张多拍图的精灵动图元数据；文件在固定槽位 `<shot slot>-sprite`。 */
export interface OotdSpriteMeta {
  /** 生成时的参考图签名（场景图 + 脸部特写）；参考图变化后旧图可据此识别过期。 */
  inputKey: string;
  cols: number;
  rows: number;
  frameMs: number;
  width: number;
  height: number;
  generatedAt: string;
  runId: string;
}

export interface LookSetJob {
  id: string;
  operation: 'plan' | 'render' | 'shots' | 'sprite';
  status: LookSetJobStatus;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** 精灵图任务的目标多拍槽位（如 shot-1）；其它任务没有。 */
  slot?: string;
}

interface LookSetBase {
  version: typeof LOOKSET_VERSION;
  id: string;
  kind: LookSetKind;
  createdAt: string;
  updatedAt: string;
  job?: LookSetJob;
}

export interface PrebuySet extends LookSetBase {
  kind: 'prebuy';
  candidate: CandidateGarment;
  /** 新搭配集保存全部识别候选；旧搭配集没有该字段，读取时按旧的单候选处理。 */
  candidates?: PrebuyCandidate[];
  /** 当前选中的候选 id；旧搭配集没有该字段。 */
  selectedCandidateId?: PrebuyCandidateId;
  modelId?: string;
  poseId?: string;
  recognition?: {
    status: 'succeeded' | 'failed' | 'skipped';
    error?: string;
  };
  proposals: PrebuyProposal[];
  looks: PrebuyLook[];
  /** 上次生成搭配建议因衣柜不足/凑不出 3 套失败；成功生成后清除。 */
  proposalsError?: { message: string; missing?: string[] };
  /** 生成当前 proposals 时使用的模特性别；缺失表示未按性别筛选。切换模特时据此让旧建议失效。 */
  proposalsGender?: ModelGender;
  savedWardrobe?: PrebuySavedWardrobe;
}

export interface OotdPlanSet extends LookSetBase {
  kind: 'ootd';
  mode: 'plan';
  sourceRunId: string;
  personName?: string;
  /** 生成源试衣结果的模特 id，用于多拍时找回模特的面部细节参考；不对外输出。 */
  personId?: string;
  planBatchId?: string;
  /** 历次拍摄方案分析（vision）的 runId，含失败与重跑；只用于派生费用计算，不对外输出。 */
  planRunIds?: string[];
  proposals: OotdPlanShot[];
  analysis?: string;
  shots: OotdShot[];
  /** 每张多拍图各自生成的精灵动图元数据，按 shot slot 索引；与 shots 对象分开，避免任务更新重建 shot 时丢失。 */
  shotSprites?: Record<string, OotdSpriteMeta>;
  cardKey?: string;
  /** 多拍出图尺寸；创建时锁定，重试/渲染沿用。旧搭配集没有该字段。 */
  imageSize?: ImageSize;
}

export interface LegacyOotdSet extends LookSetBase {
  kind: 'ootd';
  mode?: undefined;
  sourceRunId: string;
  personName?: string;
  /** 旧搭配集通常没有；有则用于找回模特的面部细节参考。 */
  personId?: string;
  shots: LegacyOotdShot[];
  /** 每张多拍图各自生成的精灵动图元数据，按 shot slot 索引。 */
  shotSprites?: Record<string, OotdSpriteMeta>;
  imageSize?: ImageSize;
}

export type OotdSet = OotdPlanSet | LegacyOotdSet;

export function isOotdPlanSet(set: LookSet): set is OotdPlanSet {
  return set.kind === 'ootd' && (set as { mode?: unknown }).mode === 'plan';
}

export type LookSet = PrebuySet | OotdSet;

const BASE_SLOT_FILES: Readonly<Record<string, string>> = {
  candidate: 'candidate.jpg',
  source: 'source.jpg',
  'look-1': 'look-1.jpg',
  'look-2': 'look-2.jpg',
  'look-3': 'look-3.jpg',
  'look-candidate': 'look-candidate.jpg',
  'shot-1': 'shot-1.jpg',
  'shot-2': 'shot-2.jpg',
  'shot-3': 'shot-3.jpg',
  'shot-4': 'shot-4.jpg',
  'shot-street': 'shot-street.jpg',
  'shot-cafe': 'shot-cafe.jpg',
  'shot-studio': 'shot-studio.jpg',
  'shot-1-sprite': 'shot-1-sprite.png',
  'shot-2-sprite': 'shot-2-sprite.png',
  'shot-3-sprite': 'shot-3-sprite.png',
  'shot-4-sprite': 'shot-4-sprite.png',
  'shot-street-sprite': 'shot-street-sprite.png',
  'shot-cafe-sprite': 'shot-cafe-sprite.png',
  'shot-studio-sprite': 'shot-studio-sprite.png',
  'shot-1-sprite-gif': 'shot-1-sprite.gif',
  'shot-2-sprite-gif': 'shot-2-sprite.gif',
  'shot-3-sprite-gif': 'shot-3-sprite.gif',
  'shot-4-sprite-gif': 'shot-4-sprite.gif',
  'shot-street-sprite-gif': 'shot-street-sprite.gif',
  'shot-cafe-sprite-gif': 'shot-cafe-sprite.gif',
  'shot-studio-sprite-gif': 'shot-studio-sprite.gif',
  card: 'card-v2.png',
  'card-plan': 'card-v3.png',
  'card-anim': 'card-anim.webp',
};

const PREBUY_CANDIDATE_SLOT_FILES: Readonly<Record<PrebuyCandidateId, string>> = {
  'candidate-1': 'candidate-1.jpg',
  'candidate-2': 'candidate-2.jpg',
  'candidate-3': 'candidate-3.jpg',
  'candidate-4': 'candidate-4.jpg',
  'candidate-5': 'candidate-5.jpg',
  'candidate-6': 'candidate-6.jpg',
  'candidate-7': 'candidate-7.jpg',
  'candidate-8': 'candidate-8.jpg',
  'candidate-9': 'candidate-9.jpg',
  'candidate-10': 'candidate-10.jpg',
};

const SLOT_FILES: Readonly<Record<string, string>> = {
  ...BASE_SLOT_FILES,
  ...PREBUY_CANDIDATE_SLOT_FILES,
};

const LOOKSET_ID = /^lookset-[a-z0-9]{6,40}$/;
const MANIFEST_FILE = 'manifest.json';

export function isLookSetId(id: string): boolean {
  return LOOKSET_ID.test(id);
}

/** 把槽位名映射到固定文件名；任何不在白名单里的名字都拒绝。 */
export function lookSetSlotFile(slot: string): string | undefined {
  return Object.hasOwn(SLOT_FILES, slot) ? SLOT_FILES[slot] : undefined;
}

export function lookSlotForIndex(index: number): LookSlot {
  if (index === 0) return 'look-1';
  if (index === 1) return 'look-2';
  return 'look-3';
}

export function shotSlotForScene(sceneId: OotdSceneId): ShotSlot {
  return `shot-${sceneId}`;
}

export function shotSlotForPlan(index: number): PlanShotSlot {
  if (!Number.isInteger(index) || index < 0 || index >= OOTD_PLAN_COUNT) {
    throw new Error(`无效的多拍方案序号：${index}`);
  }
  return `shot-${index + 1}` as PlanShotSlot;
}

export function isShotSlot(slot: string): slot is ShotSlot {
  return (
    slot === 'shot-1' ||
    slot === 'shot-2' ||
    slot === 'shot-3' ||
    slot === 'shot-4' ||
    slot === 'shot-street' ||
    slot === 'shot-cafe' ||
    slot === 'shot-studio'
  );
}

/** 某张多拍图的精灵图槽位名（如 shot-1 → shot-1-sprite）。 */
export function shotSpriteSlot(slot: ShotSlot): string {
  return `${slot}-sprite`;
}

/** 判断槽位是否是精灵图槽位，并返回它对应的多拍图槽位；不是则返回 undefined。 */
export function shotSlotOfSpriteSlot(slot: string): ShotSlot | undefined {
  if (!slot.endsWith('-sprite')) return undefined;
  const base = slot.slice(0, -'-sprite'.length);
  return isShotSlot(base) ? base : undefined;
}

/** 某张多拍图的精灵动图（GIF 缓存）槽位名（如 shot-1 → shot-1-sprite-gif）。 */
export function shotSpriteGifSlot(slot: ShotSlot): string {
  return `${slot}-sprite-gif`;
}

/** 判断槽位是否是精灵图 GIF 缓存槽位，并返回它对应的多拍图槽位；不是则返回 undefined。 */
export function shotSlotOfSpriteGifSlot(slot: string): ShotSlot | undefined {
  if (!slot.endsWith('-sprite-gif')) return undefined;
  const base = slot.slice(0, -'-sprite-gif'.length);
  return isShotSlot(base) ? base : undefined;
}

function newLookSetId(): string {
  return `lookset-${randomBytes(12).toString('hex')}`;
}

function newJobId(): string {
  return `lookjob-${randomBytes(8).toString('hex')}`;
}

export interface LookSetStoreOptions {
  now?: () => Date;
}

export interface PrebuyCandidateInput {
  candidate: CandidateGarment;
  image: Buffer;
  cropped?: boolean;
  garmentAttributes?: GarmentAttributes;
}

export type CreatePrebuyInput =
  | { candidate: CandidateGarment; candidateImage: Buffer }
  | { candidates: PrebuyCandidateInput[]; selectedIndex?: number };

/** 按用户隔离的文件型搭配集存储；目录内只使用固定文件名，不存客户端路径。 */
export class LookSetStore {
  readonly rootDir: string;
  private readonly now: () => Date;

  constructor(rootDir: string, options: LookSetStoreOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.now = options.now ?? (() => new Date());
  }

  private setDir(id: string): string {
    if (!isLookSetId(id)) throw new Error(`无效的搭配集 ID：${id}`);
    return resolve(this.rootDir, id);
  }

  slotPath(id: string, slot: string): string {
    const dir = this.setDir(id);
    const file = lookSetSlotFile(slot);
    if (!file) throw new Error(`无效的图片槽位：${slot}`);
    return join(dir, file);
  }

  hasSlot(id: string, slot: string): boolean {
    return existsSync(this.slotPath(id, slot));
  }

  writeSlot(id: string, slot: string, data: Buffer): void {
    const path = this.slotPath(id, slot);
    mkdirSync(this.setDir(id), { recursive: true });
    writeFileSync(path, data);
  }

  copySlot(id: string, slot: string, sourceFile: string): void {
    const path = this.slotPath(id, slot);
    mkdirSync(this.setDir(id), { recursive: true });
    copyFileSync(sourceFile, path);
  }

  createPrebuy(input: CreatePrebuyInput): PrebuySet {
    const items: PrebuyCandidateInput[] = 'candidates' in input
      ? input.candidates
      : [{ candidate: input.candidate, image: input.candidateImage, cropped: false }];
    if (items.length === 0 || items.length > MAX_PREBUY_CANDIDATES) {
      throw new Error(`买前试搭需要 1 到 ${MAX_PREBUY_CANDIDATES} 个候选`);
    }
    const selectedIndex = 'candidates' in input ? input.selectedIndex ?? 0 : 0;
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= items.length) {
      throw new Error('选中的候选不存在');
    }
    const candidates: PrebuyCandidate[] = items.map((item, index) => ({
      id: PREBUY_CANDIDATE_IDS[index]!,
      candidate: item.candidate,
      cropped: item.cropped === true,
      ...(item.garmentAttributes ? { garmentAttributes: item.garmentAttributes } : {}),
    }));
    const selected = candidates[selectedIndex]!;

    const id = newLookSetId();
    const timestamp = this.now().toISOString();
    const set: PrebuySet = {
      version: LOOKSET_VERSION,
      id,
      kind: 'prebuy',
      createdAt: timestamp,
      updatedAt: timestamp,
      candidate: selected.candidate,
      candidates,
      selectedCandidateId: selected.id,
      proposals: [],
      looks: [],
    };
    for (let index = 0; index < items.length; index += 1) {
      this.writeSlot(id, candidates[index]!.id, items[index]!.image);
    }
    this.writeSlot(id, 'candidate', items[selectedIndex]!.image);
    this.save(set);
    return set;
  }

  createOotd(input: {
    sourceRunId: string;
    sourceImage: Buffer;
    personName?: string;
    personId?: string;
    imageSize?: ImageSize;
  }): OotdPlanSet {
    const id = newLookSetId();
    const timestamp = this.now().toISOString();
    const set: OotdPlanSet = {
      version: LOOKSET_VERSION,
      id,
      kind: 'ootd',
      mode: 'plan',
      createdAt: timestamp,
      updatedAt: timestamp,
      sourceRunId: input.sourceRunId,
      ...(input.personName ? { personName: input.personName } : {}),
      ...(input.personId ? { personId: input.personId } : {}),
      ...(input.imageSize ? { imageSize: input.imageSize } : {}),
      proposals: [],
      shots: [],
    };
    this.writeSlot(id, 'source', input.sourceImage);
    this.save(set);
    return set;
  }

  get(id: string): LookSet | undefined {
    if (!isLookSetId(id)) return undefined;
    const file = join(this.setDir(id), MANIFEST_FILE);
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!isRecord(parsed) || parsed.id !== id || parsed.kind !== 'prebuy' && parsed.kind !== 'ootd') {
        return undefined;
      }
      return parsed as unknown as LookSet;
    } catch {
      return undefined;
    }
  }

  list(kind?: LookSetKind): LookSet[] {
    if (!existsSync(this.rootDir)) return [];
    const sets: LookSet[] = [];
    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isLookSetId(entry.name)) continue;
      const set = this.get(entry.name);
      if (!set) continue;
      if (kind && set.kind !== kind) continue;
      sets.push(set);
    }
    sets.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return sets;
  }

  save(set: LookSet): LookSet {
    const dir = this.setDir(set.id);
    mkdirSync(dir, { recursive: true });
    const next: LookSet = { ...set, updatedAt: this.now().toISOString() };
    const target = join(dir, MANIFEST_FILE);
    const temp = join(dir, `${MANIFEST_FILE}.tmp-${randomBytes(6).toString('hex')}`);
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(temp, target);
    return next;
  }

  update(id: string, updater: (current: LookSet) => LookSet): LookSet {
    const current = this.get(id);
    if (!current) throw new Error(`搭配集不存在：${id}`);
    const next = updater(current);
    return this.save({ ...next, id: current.id, kind: current.kind, createdAt: current.createdAt } as LookSet);
  }

  findOotdBySourceRun(sourceRunId: string): OotdSet | undefined {
    return this.list('ootd').find(
      (set): set is OotdSet => set.kind === 'ootd' && set.sourceRunId === sourceRunId,
    );
  }

  remove(id: string): void {
    const dir = this.setDir(id);
    rmSync(dir, { recursive: true, force: true });
  }

  /** 服务重启后，把上次进程留下的 running 任务和条目标成失败，便于前端重试。 */
  markStaleJobs(): number {
    const message = '服务已重启，任务已中断，可重试未完成项';
    let changed = 0;
    for (const set of this.list()) {
      if (set.job?.status !== 'running') continue;
      const timestamp = this.now().toISOString();
      const next: LookSet = {
        ...set,
        job: { ...set.job, status: 'failed', finishedAt: timestamp, error: message },
      };
      if (set.kind === 'prebuy') {
        (next as PrebuySet).looks = set.looks.map((look) =>
          look.status === 'waiting' || look.status === 'running'
            ? { ...look, status: 'failed', error: message }
            : look,
        );
      } else if (set.job.operation === 'shots') {
        if (isOotdPlanSet(set)) {
          (next as OotdPlanSet).shots = set.shots.map((shot) =>
            shot.status === 'waiting' || shot.status === 'running'
              ? { ...shot, status: 'failed', error: message }
              : shot,
          );
        } else {
          (next as LegacyOotdSet).shots = set.shots.map((shot) =>
            shot.status === 'waiting' || shot.status === 'running'
              ? { ...shot, status: 'failed', error: message }
              : shot,
          );
        }
      }
      this.save(next);
      changed += 1;
    }
    return changed;
  }
}

export function newLookSetJobId(): string {
  return newJobId();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
