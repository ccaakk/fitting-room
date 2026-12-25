import { describeError, redactUrlsInText } from './http.ts';

/** 单个姿势任务的条目状态。 */
export type PoseJobItemStatus = 'waiting' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** 提交任务时的条目：预设或自定义动作。 */
export interface PoseJobItemSpec {
  presetId: string;
  label: string;
  customPrompt?: string;
  /** 自定义动作的展示标签（如照片识别出的中文动作名）。 */
  customLabel?: string;
  /** 照片参考图（Image 2）：只在内存任务里传给生成器，不随任务快照回传前端。 */
  poseReference?: Buffer;
}

/** 运行中的任务条目：成功后带上可回传前端的姿势对象。 */
export interface PoseJobItem extends PoseJobItemSpec {
  key: string;
  status: PoseJobItemStatus;
  error?: string;
  pose?: Record<string, unknown>;
  sourcePoseId?: string;
}

/** 一个模特的后台生成任务；每个模特只保留最新一个。 */
export interface PoseJob {
  id: string;
  modelId: string;
  startedAt: string;
  finishedAt?: string;
  active: boolean;
  items: PoseJobItem[];
}

export interface PoseJobRunResult {
  pose: Record<string, unknown>;
  sourcePoseId?: string;
}

/** 执行单个条目；抛出的错误会被记到条目上。 */
export type PoseJobRunner = (item: PoseJobItem) => Promise<PoseJobRunResult>;

/** 完成后的任务保留多久供前端拉取最终结果。 */
export const POSE_JOB_RETENTION_MS = 10 * 60_000;

/** 一个模特能同时进行的任务上限（重复启动时的冲突，由调用方转成 409）。 */
export class PoseJobConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'PoseJobConflictError';
  }
}

/**
 * 标记错误为“致命”：额度不足之类的问题后续条目也必然失败，
 * 任务会把剩余条目直接标成失败并结束，不再逐张调用。
 */
export function markPoseJobFatal<T extends Error>(error: T): T {
  (error as T & { poseJobFatal?: boolean }).poseJobFatal = true;
  return error;
}

function isPoseJobFatal(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { poseJobFatal?: boolean }).poseJobFatal);
}

interface PoseJobEntry {
  job: PoseJob;
  cancelled: boolean;
}

/**
 * 内存里的姿势后台任务表：按 owner（托管用户 / 本地）分组，每组按 modelId 存最新任务。
 * 任务由 `start` 立即返回并在后台逐项执行；进程重启后任务表丢失，已完成的姿势已落盘。
 */
export class PoseJobRegistry {
  private readonly owners = new Map<string, Map<string, PoseJobEntry>>();
  private readonly now: () => number;
  private counter = 0;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  /** 启动一个任务；同一模特已有进行中的任务时抛 PoseJobConflictError。 */
  start(ownerKey: string, modelId: string, specs: PoseJobItemSpec[], runner: PoseJobRunner): PoseJob {
    const byModel = this.ownerJobs(ownerKey);
    this.prune(byModel);
    const existing = byModel.get(modelId);
    if (existing?.job.active) {
      throw new PoseJobConflictError('这个模特正在生成姿势，等它完成后再试');
    }
    this.counter += 1;
    const timestamp = this.now();
    const job: PoseJob = {
      id: `posejob-${modelId.replace(/[^A-Za-z0-9_-]/g, '_')}-${timestamp.toString(36)}-${this.counter.toString(36)}`,
      modelId,
      startedAt: new Date(timestamp).toISOString(),
      active: true,
      items: specs.map((spec, index) => ({
        key: `${index}:${spec.presetId}`,
        presetId: spec.presetId,
        label: spec.label,
        ...(spec.customPrompt ? { customPrompt: spec.customPrompt } : {}),
        ...(spec.customLabel ? { customLabel: spec.customLabel } : {}),
        ...(spec.poseReference ? { poseReference: spec.poseReference } : {}),
        status: 'waiting',
      })),
    };
    const entry: PoseJobEntry = { job, cancelled: false };
    byModel.set(modelId, entry);
    void this.run(entry, runner);
    return snapshot(job);
  }

  /** 该 owner 的所有最新任务（含完成后保留 10 分钟的结果）。 */
  list(ownerKey: string): PoseJob[] {
    const byModel = this.owners.get(ownerKey);
    if (!byModel) return [];
    this.prune(byModel);
    return [...byModel.values()]
      .map((entry) => snapshot(entry.job))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** 删除模特时取消它的任务：正在跑的这张跑完后，剩余条目标 cancelled 并结束。 */
  cancel(ownerKey: string, modelId: string): void {
    const entry = this.owners.get(ownerKey)?.get(modelId);
    if (!entry || !entry.job.active) return;
    entry.cancelled = true;
    for (const item of entry.job.items) {
      if (item.status === 'waiting') item.status = 'cancelled';
    }
  }

  private ownerJobs(ownerKey: string): Map<string, PoseJobEntry> {
    let byModel = this.owners.get(ownerKey);
    if (!byModel) {
      byModel = new Map();
      this.owners.set(ownerKey, byModel);
    }
    return byModel;
  }

  private prune(byModel: Map<string, PoseJobEntry>): void {
    const cutoff = this.now() - POSE_JOB_RETENTION_MS;
    for (const [modelId, entry] of byModel) {
      if (entry.job.active) continue;
      const finished = entry.job.finishedAt ? Date.parse(entry.job.finishedAt) : NaN;
      if (!Number.isFinite(finished) || finished < cutoff) byModel.delete(modelId);
    }
  }

  private async run(entry: PoseJobEntry, runner: PoseJobRunner): Promise<void> {
    const { job } = entry;
    for (let index = 0; index < job.items.length; index += 1) {
      const item = job.items[index]!;
      if (entry.cancelled) {
        for (let rest = index; rest < job.items.length; rest += 1) {
          const pending = job.items[rest]!;
          if (pending.status === 'waiting' || pending.status === 'running') pending.status = 'cancelled';
        }
        break;
      }
      item.status = 'running';
      try {
        const result = await runner(item);
        item.pose = result.pose;
        if (result.sourcePoseId !== undefined) item.sourcePoseId = result.sourcePoseId;
        item.status = 'succeeded';
      } catch (error) {
        item.status = 'failed';
        item.error = redactUrlsInText(describeError(error));
        if (isPoseJobFatal(error)) {
          for (let rest = index + 1; rest < job.items.length; rest += 1) {
            const pending = job.items[rest]!;
            pending.status = 'failed';
            pending.error = item.error;
          }
          break;
        }
      }
    }
    job.active = false;
    job.finishedAt = new Date(this.now()).toISOString();
  }
}

/** 任务快照：回传前端前剥掉参考图 Buffer，避免 base64 字节被序列化进每次轮询响应。 */
function snapshot(job: PoseJob): PoseJob {
  return structuredClone({
    ...job,
    items: job.items.map((item) => {
      const { poseReference: _poseReference, ...rest } = item;
      return rest;
    }),
  });
}
