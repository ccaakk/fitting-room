import { describeError, redactUrlsInText } from './http.ts';
import type { LookSetItemStatus } from './looksets.ts';

export type LookSetJobOperation = 'render' | 'shots';
export type LookSetJobItemStatus = LookSetItemStatus;

export interface LookSetJobRunItem {
  key: string;
  status: LookSetJobItemStatus;
  runId?: string;
  error?: string;
}

export interface LookSetJobRun {
  id: string;
  setId: string;
  operation: LookSetJobOperation;
  startedAt: string;
  finishedAt?: string;
  active: boolean;
  items: LookSetJobRunItem[];
}

export interface LookSetJobRunResult {
  runId?: string;
}

/** 执行单个条目；抛出的错误会被记到条目上。 */
export type LookSetJobRunner = (item: LookSetJobRunItem) => Promise<LookSetJobRunResult | void>;

export interface LookSetJobRunOptions {
  /** 每次条目状态变化时回调（用于同步写 manifest）；回调异常不影响任务执行。 */
  onUpdate?: (job: LookSetJobRun) => void;
}

/** 完成后的任务保留多久供前端拉取最终结果。 */
export const LOOKSET_JOB_RETENTION_MS = 10 * 60_000;

export class LookSetJobConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'LookSetJobConflictError';
  }
}

/** 标记错误为致命：额度不足等后续条目也必然失败，剩余条目直接失败且不再调用厂商。 */
export function markLookSetJobFatal<T extends Error>(error: T): T {
  (error as T & { lookSetJobFatal?: boolean }).lookSetJobFatal = true;
  return error;
}

function isLookSetJobFatal(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { lookSetJobFatal?: boolean }).lookSetJobFatal);
}

interface LookSetJobEntry {
  job: LookSetJobRun;
  cancelled: boolean;
  onUpdate?: (job: LookSetJobRun) => void;
}

/**
 * 内存里的搭配集后台任务表：按 owner 分组，每个搭配集只保留最新一个任务。
 * 任务由 start 立即返回并在后台逐项执行；进程重启后任务表丢失，manifest 中的残留状态由 store 标记为失败。
 */
export class LookSetJobRegistry {
  private readonly owners = new Map<string, Map<string, LookSetJobEntry>>();
  private readonly now: () => number;
  private counter = 0;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  start(
    ownerKey: string,
    setId: string,
    operation: LookSetJobOperation,
    keys: string[],
    runner: LookSetJobRunner,
    options: LookSetJobRunOptions = {},
  ): LookSetJobRun {
    const bySet = this.ownerJobs(ownerKey);
    this.prune(bySet);
    const existing = bySet.get(setId);
    if (existing?.job.active) {
      throw new LookSetJobConflictError('这个搭配集正在生成，等它完成后再试');
    }
    this.counter += 1;
    const timestamp = this.now();
    const job: LookSetJobRun = {
      id: `lookjob-${timestamp.toString(36)}-${this.counter.toString(36)}`,
      setId,
      operation,
      startedAt: new Date(timestamp).toISOString(),
      active: true,
      items: keys.map((key) => ({ key, status: 'waiting' })),
    };
    const entry: LookSetJobEntry = { job, cancelled: false, onUpdate: options.onUpdate };
    bySet.set(setId, entry);
    void this.run(entry, runner);
    return snapshot(job);
  }

  list(ownerKey: string): LookSetJobRun[] {
    const bySet = this.owners.get(ownerKey);
    if (!bySet) return [];
    this.prune(bySet);
    return [...bySet.values()]
      .map((entry) => snapshot(entry.job))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  isActive(ownerKey: string, setId: string): boolean {
    return Boolean(this.owners.get(ownerKey)?.get(setId)?.job.active);
  }

  /** 取消任务：正在跑的这张跑完后，剩余条目标 cancelled 并结束。 */
  cancel(ownerKey: string, setId: string): void {
    const entry = this.owners.get(ownerKey)?.get(setId);
    if (!entry || !entry.job.active) return;
    entry.cancelled = true;
    for (const item of entry.job.items) {
      if (item.status === 'waiting') item.status = 'cancelled';
    }
    this.notify(entry);
  }

  private ownerJobs(ownerKey: string): Map<string, LookSetJobEntry> {
    let bySet = this.owners.get(ownerKey);
    if (!bySet) {
      bySet = new Map();
      this.owners.set(ownerKey, bySet);
    }
    return bySet;
  }

  private prune(bySet: Map<string, LookSetJobEntry>): void {
    const cutoff = this.now() - LOOKSET_JOB_RETENTION_MS;
    for (const [setId, entry] of bySet) {
      if (entry.job.active) continue;
      const finished = entry.job.finishedAt ? Date.parse(entry.job.finishedAt) : NaN;
      if (!Number.isFinite(finished) || finished < cutoff) bySet.delete(setId);
    }
  }

  private notify(entry: LookSetJobEntry): void {
    try {
      entry.onUpdate?.(snapshot(entry.job));
    } catch {
      // 持久化回调失败不能打断后台生成；manifest 会由调用方下一次更新或重启恢复兜底。
    }
  }

  private async run(entry: LookSetJobEntry, runner: LookSetJobRunner): Promise<void> {
    const { job } = entry;
    for (let index = 0; index < job.items.length; index += 1) {
      const item = job.items[index]!;
      if (entry.cancelled) {
        for (let rest = index; rest < job.items.length; rest += 1) {
          const pending = job.items[rest]!;
          if (pending.status === 'waiting' || pending.status === 'running') pending.status = 'cancelled';
        }
        this.notify(entry);
        break;
      }
      item.status = 'running';
      this.notify(entry);
      try {
        const result = await runner(item);
        if (result && result.runId !== undefined) item.runId = result.runId;
        item.status = 'succeeded';
      } catch (error) {
        item.status = 'failed';
        item.error = redactUrlsInText(describeError(error));
        if (isLookSetJobFatal(error)) {
          for (let rest = index + 1; rest < job.items.length; rest += 1) {
            const pending = job.items[rest]!;
            pending.status = 'failed';
            pending.error = item.error;
          }
          this.notify(entry);
          break;
        }
      }
      this.notify(entry);
    }
    job.active = false;
    job.finishedAt = new Date(this.now()).toISOString();
    this.notify(entry);
  }
}

function snapshot(job: LookSetJobRun): LookSetJobRun {
  return structuredClone(job);
}
