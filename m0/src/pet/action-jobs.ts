import { randomBytes } from 'node:crypto';
import { describeError, redactUrlsInText } from '../http.ts';

/**
 * 追加动作的后台任务注册表（内存，进程重启即丢；成品皮肤以 skin.json 为准）：
 * - 同一皮肤同时只允许一个在途任务；同 requestId 幂等重放既有任务
 * - 已完成任务保留 10 分钟供客户端轮询/重放，超时清理
 */

export type PetActionJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface PetActionJobProgress {
  done: number;
  total: number;
  current?: string;
}

export interface PetActionJobSnapshot {
  jobId: string;
  skinId: string;
  actions: string[];
  requestId?: string;
  status: PetActionJobStatus;
  progress: PetActionJobProgress;
  message?: string;
  startedAt: string;
  finishedAt?: string;
  bundleSha256?: string;
  bundleBytes?: number;
  skin?: Record<string, unknown>;
  error?: string;
}

export interface PetActionJobRunResult {
  bundleSha256: string;
  bundleBytes: number;
  skin: Record<string, unknown>;
}

export type PetActionJobReport = (progress: PetActionJobProgress & { message?: string }) => void;

export interface StartPetActionJobInput {
  petsDir: string;
  skinId: string;
  actions: readonly string[];
  requestId?: string;
  run: (report: PetActionJobReport) => Promise<PetActionJobRunResult>;
}

export type StartPetActionJobOutcome =
  | { status: 'started' | 'reused'; job: PetActionJobSnapshot }
  | { status: 'busy'; job: PetActionJobSnapshot };

const JOB_RETENTION_MS = 10 * 60 * 1000;

interface PetActionJobEntry {
  key: string;
  snapshot: PetActionJobSnapshot;
  active: boolean;
  finishedAtMs?: number;
}

const jobs = new Map<string, PetActionJobEntry>();
/** 当前在途任务：皮肤 key → jobId（同一皮肤同时只跑一个追加动作任务）。 */
const activeBySkin = new Map<string, string>();

function skinKeyOf(petsDir: string, skinId: string): string {
  return `${petsDir}\0${skinId}`;
}

function pruneExpired(nowMs: number): void {
  for (const [jobId, entry] of jobs) {
    if (!entry.active && entry.finishedAtMs !== undefined && nowMs - entry.finishedAtMs > JOB_RETENTION_MS) {
      jobs.delete(jobId);
    }
  }
}

function cloneSnapshot(snapshot: PetActionJobSnapshot): PetActionJobSnapshot {
  return {
    ...snapshot,
    actions: [...snapshot.actions],
    progress: { ...snapshot.progress },
    ...(snapshot.skin ? { skin: snapshot.skin } : {}),
  };
}

/** 按 jobId 取该皮肤上的任务快照（含 10 分钟保留期内的已完成任务）；不存在返回 undefined。 */
export function findPetActionJob(petsDir: string, skinId: string, jobId: string): PetActionJobSnapshot | undefined {
  pruneExpired(Date.now());
  const entry = jobs.get(jobId);
  if (!entry || entry.key !== skinKeyOf(petsDir, skinId)) return undefined;
  return cloneSnapshot(entry.snapshot);
}

/** 按 requestId 找该皮肤上已存在（在途或保留期内已完成）的任务，用于幂等重放。 */
export function findPetActionJobByRequest(
  petsDir: string,
  skinId: string,
  requestId: string,
): PetActionJobSnapshot | undefined {
  pruneExpired(Date.now());
  const key = skinKeyOf(petsDir, skinId);
  for (const entry of jobs.values()) {
    if (entry.key === key && entry.snapshot.requestId === requestId) return cloneSnapshot(entry.snapshot);
  }
  return undefined;
}

/** DELETE 前检查：该皮肤是否有在途的追加动作任务。 */
export function hasActivePetActionJob(petsDir: string, skinId: string): boolean {
  return activeBySkin.has(skinKeyOf(petsDir, skinId));
}

/** 取该皮肤当前在途（排队/运行中）的追加动作任务快照；没有在途任务返回 undefined。 */
export function activePetActionJob(petsDir: string, skinId: string): PetActionJobSnapshot | undefined {
  const jobId = activeBySkin.get(skinKeyOf(petsDir, skinId));
  const entry = jobId ? jobs.get(jobId) : undefined;
  return entry ? cloneSnapshot(entry.snapshot) : undefined;
}

/** 创建并立即启动一个后台追加动作任务；同皮肤在途任务会返回 busy，同 requestId 返回 reused。 */
export function startPetActionJob(input: StartPetActionJobInput): StartPetActionJobOutcome {
  const nowMs = Date.now();
  pruneExpired(nowMs);
  const key = skinKeyOf(input.petsDir, input.skinId);
  const activeId = activeBySkin.get(key);
  const activeEntry = activeId ? jobs.get(activeId) : undefined;
  if (activeEntry) {
    if (input.requestId && activeEntry.snapshot.requestId === input.requestId) {
      return { status: 'reused', job: cloneSnapshot(activeEntry.snapshot) };
    }
    return { status: 'busy', job: cloneSnapshot(activeEntry.snapshot) };
  }
  if (input.requestId) {
    const previous = findPetActionJobByRequest(input.petsDir, input.skinId, input.requestId);
    if (previous) return { status: 'reused', job: previous };
  }
  const jobId = `pact-${randomBytes(8).toString('hex')}`;
  const entry: PetActionJobEntry = {
    key,
    active: true,
    snapshot: {
      jobId,
      skinId: input.skinId,
      actions: [...input.actions],
      ...(input.requestId ? { requestId: input.requestId } : {}),
      status: 'queued',
      progress: { done: 0, total: input.actions.length },
      message: '已排队，等待生成新动作',
      startedAt: new Date(nowMs).toISOString(),
    },
  };
  jobs.set(jobId, entry);
  activeBySkin.set(key, jobId);

  const patch = (
    changes: Partial<Omit<PetActionJobSnapshot, 'progress'>> & { progress?: Partial<PetActionJobProgress> },
  ): void => {
    const { progress, ...rest } = changes;
    entry.snapshot = {
      ...entry.snapshot,
      ...rest,
      ...(progress ? { progress: { ...entry.snapshot.progress, ...progress } } : {}),
    };
  };
  const report: PetActionJobReport = (progress) => {
    patch({
      status: 'running',
      progress: { done: progress.done, total: progress.total, current: progress.current },
      ...(progress.message !== undefined ? { message: progress.message } : {}),
    });
  };
  const finish = (
    changes: Partial<Omit<PetActionJobSnapshot, 'progress'>> & { progress?: Partial<PetActionJobProgress> },
  ): void => {
    const finishedAtMs = Date.now();
    entry.finishedAtMs = finishedAtMs;
    patch({ ...changes, finishedAt: new Date(finishedAtMs).toISOString() });
    entry.active = false;
    if (activeBySkin.get(key) === jobId) activeBySkin.delete(key);
  };
  void (async () => {
    patch({ status: 'running', message: '正在准备生成新动作…' });
    try {
      const result = await input.run(report);
      finish({
        status: 'succeeded',
        progress: { done: input.actions.length, total: input.actions.length },
        bundleSha256: result.bundleSha256,
        bundleBytes: result.bundleBytes,
        skin: result.skin,
        message: '新动作已生成并写入皮肤',
      });
    } catch (error) {
      finish({
        status: 'failed',
        error: redactUrlsInText(describeError(error)),
        message: '新动作生成失败，原皮肤保持不变',
      });
    }
  })();
  return { status: 'started', job: cloneSnapshot(entry.snapshot) };
}