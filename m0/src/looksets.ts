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
import type { Category } from './types.ts';

export const LOOKSET_VERSION = 1;

export type LookSetKind = 'prebuy' | 'ootd';
export type LookSetItemStatus = 'waiting' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type LookSetJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export type LookSlot = 'look-1' | 'look-2' | 'look-3';
export type OotdSceneId = 'street' | 'cafe' | 'studio';
export type ShotSlot = 'shot-street' | 'shot-cafe' | 'shot-studio';

export const OOTD_SCENE_IDS: readonly OotdSceneId[] = ['street', 'cafe', 'studio'];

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

export interface PrebuyProposalItem {
  itemId: string;
  variantId: string;
}

export interface PrebuyProposal {
  id: string;
  title: string;
  reason: string;
  source: 'model' | 'rules';
  items: PrebuyProposalItem[];
}

export interface PrebuyLook {
  proposalId: string;
  slot: LookSlot;
  status: LookSetItemStatus;
  runId?: string;
  error?: string;
}

export interface OotdShot {
  sceneId: OotdSceneId;
  slot: ShotSlot;
  status: LookSetItemStatus;
  runId?: string;
  error?: string;
}

export interface LookSetJob {
  id: string;
  operation: 'render' | 'shots';
  status: LookSetJobStatus;
  startedAt: string;
  finishedAt?: string;
  error?: string;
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
  modelId?: string;
  poseId?: string;
  recognition?: {
    status: 'succeeded' | 'failed' | 'skipped';
    error?: string;
  };
  proposals: PrebuyProposal[];
  looks: PrebuyLook[];
}

export interface OotdSet extends LookSetBase {
  kind: 'ootd';
  sourceRunId: string;
  personName?: string;
  shots: OotdShot[];
}

export type LookSet = PrebuySet | OotdSet;

const SLOT_FILES: Readonly<Record<string, string>> = {
  candidate: 'candidate.jpg',
  source: 'source.jpg',
  'look-1': 'look-1.jpg',
  'look-2': 'look-2.jpg',
  'look-3': 'look-3.jpg',
  'shot-street': 'shot-street.jpg',
  'shot-cafe': 'shot-cafe.jpg',
  'shot-studio': 'shot-studio.jpg',
  card: 'card-v2.png',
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

function newLookSetId(): string {
  return `lookset-${randomBytes(12).toString('hex')}`;
}

function newJobId(): string {
  return `lookjob-${randomBytes(8).toString('hex')}`;
}

export interface LookSetStoreOptions {
  now?: () => Date;
}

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

  createPrebuy(input: { candidate: CandidateGarment; candidateImage: Buffer }): PrebuySet {
    const id = newLookSetId();
    const timestamp = this.now().toISOString();
    const set: PrebuySet = {
      version: LOOKSET_VERSION,
      id,
      kind: 'prebuy',
      createdAt: timestamp,
      updatedAt: timestamp,
      candidate: input.candidate,
      proposals: [],
      looks: [],
    };
    this.writeSlot(id, 'candidate', input.candidateImage);
    this.save(set);
    return set;
  }

  createOotd(input: { sourceRunId: string; sourceImage: Buffer; personName?: string }): OotdSet {
    const id = newLookSetId();
    const timestamp = this.now().toISOString();
    const set: OotdSet = {
      version: LOOKSET_VERSION,
      id,
      kind: 'ootd',
      createdAt: timestamp,
      updatedAt: timestamp,
      sourceRunId: input.sourceRunId,
      ...(input.personName ? { personName: input.personName } : {}),
      shots: OOTD_SCENE_IDS.map((sceneId) => ({
        sceneId,
        slot: shotSlotForScene(sceneId),
        status: 'waiting' as const,
      })),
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
      if (next.kind === 'prebuy') {
        next.looks = next.looks.map((look) =>
          look.status === 'waiting' || look.status === 'running'
            ? { ...look, status: 'failed', error: message }
            : look,
        );
      } else {
        next.shots = next.shots.map((shot) =>
          shot.status === 'waiting' || shot.status === 'running'
            ? { ...shot, status: 'failed', error: message }
            : shot,
        );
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
