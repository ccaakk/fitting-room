import { describeError, redactUrlsInText } from './http.ts';
import type { RunRecord } from './types.ts';

/** 后台试衣任务状态：执行中 / 拿到记录（记录本身也可能是失败）/ 执行抛错。 */
export type TryonJobStatus = 'running' | 'succeeded' | 'failed';

/** 任务完成后的结果：与旧同步接口返回的试衣结果一致。 */
export interface TryonJobResult {
  record: RunRecord;
  resultUrl?: string;
  downloadUrl?: string;
}

/** 一个用户的后台试衣任务；每个用户只保留最新一个。 */
export interface TryonJob {
  id: string;
  status: TryonJobStatus;
  startedAt: string;
  finishedAt?: string;
  /** 多步试衣的当前步骤（1-based）；单步或尚未开始时没有。 */
  progress?: { current: number; total: number };
  result?: TryonJobResult;
  error?: string;
}

/** 每步开始前上报进度。 */
export type TryonJobProgress = (current: number, total: number) => void;

/** 执行一次试衣；抛出的错误会被记到任务上（快照脱敏，原始错误留给同步接口重抛）。 */
export type TryonJobRunner = (reportProgress: TryonJobProgress) => Promise<TryonJobResult>;

/** 完成后的任务保留多久供前端拉取最终结果。 */
export const TRYON_JOB_RETENTION_MS = 10 * 60_000;

/** 同一用户已有进行中的试衣任务时抛出（由调用方转成 409）。 */
export class TryonJobConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'TryonJobConflictError';
  }
}

/** wait 找不到对应任务（不存在、不属于该用户或已过期）。 */
export class TryonJobNotFoundError extends Error {
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = 'TryonJobNotFoundError';
  }
}

interface TryonJobEntry {
  job: TryonJob;
  done: Promise<TryonJobResult>;
  resolveDone: (result: TryonJobResult) => void;
  rejectDone: (error: unknown) => void;
  originalError?: unknown;
}

/**
 * 内存里的试衣后台任务表：按 owner（托管用户 / 本地）只存最新一个任务。
 * 任务由 `start` 立即返回并在后台执行；刷新页面不会中断，进程重启后任务表丢失（记录仍落 runs 表）。
 */
export class TryonJobRegistry {
  private readonly entries = new Map<string, TryonJobEntry>();
  private readonly now: () => number;
  private counter = 0;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  /** 启动一个后台试衣任务；该 owner 已有进行中的任务时抛 TryonJobConflictError。 */
  start(ownerKey: string, runner: TryonJobRunner): TryonJob {
    this.prune(ownerKey);
    const existing = this.entries.get(ownerKey);
    if (existing?.job.status === 'running') {
      throw new TryonJobConflictError('上一张试衣还在生成中，请稍候');
    }
    this.counter += 1;
    const timestamp = this.now();
    const job: TryonJob = {
      id: `tryonjob-${timestamp.toString(36)}-${this.counter.toString(36)}`,
      status: 'running',
      startedAt: new Date(timestamp).toISOString(),
    };
    let resolveDone!: (result: TryonJobResult) => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise<TryonJobResult>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // 后台任务失败时没人 await 这个 promise，先挂一个空 catch 避免未处理拒绝；wait 的调用方仍能收到拒绝。
    done.catch(() => {});
    const entry: TryonJobEntry = { job, done, resolveDone, rejectDone };
    this.entries.set(ownerKey, entry);
    void this.run(entry, runner, (current, total) => {
      job.progress = { current, total };
    });
    return snapshot(job);
  }

  /** 该 owner 的最新任务（含完成后保留 10 分钟的结果）；没有则返回空数组。 */
  list(ownerKey: string): TryonJob[] {
    this.prune(ownerKey);
    const entry = this.entries.get(ownerKey);
    return entry ? [snapshot(entry.job)] : [];
  }

  /** 等某个任务结束：成功返回结果，失败以原始错误拒绝。供旧的同步试衣接口复用。 */
  wait(ownerKey: string, jobId: string): Promise<TryonJobResult> {
    const entry = this.entries.get(ownerKey);
    if (!entry || entry.job.id !== jobId) {
      return Promise.reject(new TryonJobNotFoundError('试衣任务不存在或已过期'));
    }
    return entry.done;
  }

  private prune(ownerKey: string): void {
    const entry = this.entries.get(ownerKey);
    if (!entry || entry.job.status === 'running') return;
    const finished = entry.job.finishedAt ? Date.parse(entry.job.finishedAt) : NaN;
    if (!Number.isFinite(finished) || finished < this.now() - TRYON_JOB_RETENTION_MS) {
      this.entries.delete(ownerKey);
    }
  }

  private async run(
    entry: TryonJobEntry,
    runner: TryonJobRunner,
    reportProgress: TryonJobProgress,
  ): Promise<void> {
    const { job } = entry;
    try {
      const result = await runner(reportProgress);
      job.result = result;
      job.status = 'succeeded';
      job.finishedAt = new Date(this.now()).toISOString();
      entry.resolveDone(result);
    } catch (error) {
      entry.originalError = error;
      job.status = 'failed';
      job.error = redactUrlsInText(describeError(error));
      job.finishedAt = new Date(this.now()).toISOString();
      entry.rejectDone(error);
    }
  }
}

function snapshot(job: TryonJob): TryonJob {
  return structuredClone(job);
}
