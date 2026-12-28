import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Db } from './db.ts';
import { transaction } from './db.ts';
import { isLookSetId, LookSetStore } from './looksets.ts';
import { userPaths } from './user-data.ts';

/** 生成记录（试衣/姿势）的保留月数：超过的自然月记录连同结果图一起清理。 */
export const RETENTION_MONTHS = 3;

/** 每天执行清理的服务器本地时间；容器里通常是 UTC。 */
export const DEFAULT_DAILY_AT = { hour: 3, minute: 30 } as const;

export interface DailyAt {
  hour: number;
  minute: number;
}

/** run_id 只可能是字母数字/下划线/点/连字符开头的文件名，且不能含路径跳转。 */
const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isSafeRunId(runId: string): boolean {
  return SAFE_RUN_ID.test(runId) && !runId.includes('..');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * 保留期的截止时间：UTC 口径往前推 months 个自然月。
 * 日号按目标月的天数截断（5-31 往前 3 个月是 2-28，闰年是 2-29），时分秒毫秒保持不变。
 */
export function retentionCutoff(now: Date, months: number = RETENTION_MONTHS): Date {
  const targetFirst = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  const year = targetFirst.getUTCFullYear();
  const month = targetFirst.getUTCMonth();
  const daysInTargetMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(now.getUTCDate(), daysInTargetMonth);
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );
}

export interface RetentionOptions {
  now?: Date;
  months?: number;
  /** 汇总和错误日志输出；默认丢弃。 */
  log?: (line: string) => void;
  /** 删除目录/文件的实现；测试可注入以模拟失败。默认递归强制删除。 */
  removePath?: (absolutePath: string) => void;
}

export interface RetentionResult {
  /** 本次清理的截止时间（ISO）；早于它的记录被删。 */
  cutoff: string;
  runsDeleted: number;
  dirsDeleted: number;
  orphansDeleted: number;
  uploadsDeleted: number;
  setsDeleted: number;
  errors: number;
}

interface ExpiredRunRow {
  run_id: string;
  user_id: number;
}

/**
 * 清理超过保留期的生成记录，让数据库和磁盘保持一致：
 * 1. 删 runs 表里过期的 tryon/pose 行，以及每个 run 的目录（结果图、缩略图、请求/响应等）；
 * 2. 清掉数据库里已没有对应行的孤儿 run 目录（按目录 mtime 判断）；
 * 3. 清掉 runs/uploads/ 下过期的临时上传图。
 * 模特、衣柜、姿势库（models/、wardrobe/）是用户资产，一律不碰。
 * 任何一步失败只记日志并计入 errors，不抛错，不影响服务和其他路径的清理。
 */
export function pruneExpiredRuns(db: Db, dataDir: string, options: RetentionOptions = {}): RetentionResult {
  const now = options.now ?? new Date();
  const months = options.months ?? RETENTION_MONTHS;
  const log = options.log ?? (() => {});
  const remove =
    options.removePath ?? ((absolutePath: string) => rmSync(absolutePath, { recursive: true, force: true }));
  const cutoffDate = retentionCutoff(now, months);
  const cutoffMs = cutoffDate.getTime();
  const result: RetentionResult = {
    cutoff: cutoffDate.toISOString(),
    runsDeleted: 0,
    dirsDeleted: 0,
    orphansDeleted: 0,
    uploadsDeleted: 0,
    setsDeleted: 0,
    errors: 0,
  };

  let expired: ExpiredRunRow[];
  try {
    expired = db
      .prepare(`SELECT run_id, user_id FROM runs WHERE kind IN ('tryon', 'pose', 'vision', 'garment', 'shot', 'sprite', 'shape') AND started_at < ?`)
      .all(result.cutoff) as unknown as ExpiredRunRow[];
  } catch (error) {
    result.errors += 1;
    log(`[retention] 读取过期记录失败：${describeError(error)}`);
    return result;
  }

  const removable: Array<{ runId: string; userId: number }> = [];
  for (const row of expired) {
    if (!isSafeRunId(row.run_id)) {
      result.errors += 1;
      log(`[retention] 跳过不安全的 run_id：${JSON.stringify(row.run_id)}`);
      continue;
    }
    removable.push({ runId: row.run_id, userId: row.user_id });
  }

  try {
    transaction(db, () => {
      const del = db.prepare('DELETE FROM runs WHERE run_id = ? AND user_id = ?');
      for (const item of removable) {
        result.runsDeleted += Number(del.run(item.runId, item.userId).changes);
      }
    });
  } catch (error) {
    // 事务回滚：一条都没删成功，也不去动磁盘文件。
    result.runsDeleted = 0;
    result.errors += 1;
    log(`[retention] 删除过期记录失败：${describeError(error)}`);
    return result;
  }

  // 数据库提交后再删目录；单条失败只记日志。
  for (const item of removable) {
    const runsRoot = resolve(userPaths(dataDir, item.userId).runsDir);
    const dir = resolve(runsRoot, item.runId);
    if (dirname(dir) !== runsRoot) {
      result.errors += 1;
      log(`[retention] 跳过越界的运行目录：${JSON.stringify(item.runId)}`);
      continue;
    }
    if (!existsSync(dir)) continue;
    try {
      remove(dir);
      result.dirsDeleted += 1;
    } catch (error) {
      result.errors += 1;
      log(`[retention] 删除运行目录失败 ${dir}：${describeError(error)}`);
    }
  }

  const usersRoot = join(dataDir, 'users');
  let userDirNames: string[] = [];
  try {
    userDirNames = readdirSync(usersRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (!isNotFound(error)) {
      result.errors += 1;
      log(`[retention] 读取用户目录失败：${describeError(error)}`);
    }
  }

  for (const userDirName of userDirNames) {
    const userId = Number(userDirName);
    const paths = userPaths(dataDir, userId);

    // 孤儿 run 目录：数据库已没有这一行且目录本身早于截止时间。
    try {
      for (const entry of readdirSync(paths.runsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'uploads') continue;
        if (!isSafeRunId(entry.name)) continue;
        if (db.prepare('SELECT 1 FROM runs WHERE run_id = ? AND user_id = ?').get(entry.name, userId)) continue;
        const dir = join(paths.runsDir, entry.name);
        let mtimeMs: number;
        try {
          mtimeMs = statSync(dir).mtimeMs;
        } catch {
          continue;
        }
        if (mtimeMs >= cutoffMs) continue;
        try {
          remove(dir);
          result.orphansDeleted += 1;
        } catch (error) {
          result.errors += 1;
          log(`[retention] 删除孤儿目录失败 ${dir}：${describeError(error)}`);
        }
      }
    } catch (error) {
      if (!isNotFound(error)) {
        result.errors += 1;
        log(`[retention] 扫描运行目录失败 ${paths.runsDir}：${describeError(error)}`);
      }
    }

    // 临时上传图：按文件 mtime 清理，uploads 目录本身保留。
    try {
      for (const entry of readdirSync(paths.uploadsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const file = join(paths.uploadsDir, entry.name);
        let mtimeMs: number;
        try {
          mtimeMs = statSync(file).mtimeMs;
        } catch {
          continue;
        }
        if (mtimeMs >= cutoffMs) continue;
        try {
          remove(file);
          result.uploadsDeleted += 1;
        } catch (error) {
          result.errors += 1;
          log(`[retention] 删除临时上传图失败 ${file}：${describeError(error)}`);
        }
      }
    } catch (error) {
      if (!isNotFound(error)) {
        result.errors += 1;
        log(`[retention] 扫描临时上传目录失败 ${paths.uploadsDir}：${describeError(error)}`);
      }
    }

    // 搭配集：按 manifest 的 updatedAt 判断，运行中的任务不删；损坏目录按目录 mtime 清理。
    try {
      const sets = new LookSetStore(paths.setsDir);
      for (const set of sets.list()) {
        if (set.job?.status === 'running') continue;
        const updatedMs = Date.parse(set.updatedAt);
        if (!Number.isFinite(updatedMs) || updatedMs >= cutoffMs) continue;
        const dir = join(paths.setsDir, set.id);
        try {
          remove(dir);
          result.setsDeleted += 1;
        } catch (error) {
          result.errors += 1;
          log(`[retention] 删除搭配集失败 ${dir}：${describeError(error)}`);
        }
      }
      for (const entry of readdirSync(paths.setsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isLookSetId(entry.name)) continue;
        if (sets.get(entry.name)) continue;
        const dir = join(paths.setsDir, entry.name);
        let mtimeMs: number;
        try {
          mtimeMs = statSync(dir).mtimeMs;
        } catch {
          continue;
        }
        if (mtimeMs >= cutoffMs) continue;
        try {
          remove(dir);
          result.setsDeleted += 1;
        } catch (error) {
          result.errors += 1;
          log(`[retention] 删除损坏搭配集失败 ${dir}：${describeError(error)}`);
        }
      }
    } catch (error) {
      if (!isNotFound(error)) {
        result.errors += 1;
        log(`[retention] 扫描搭配集目录失败 ${paths.setsDir}：${describeError(error)}`);
      }
    }
  }

  log(
    `[retention] 清理 ${months} 个月前的生成记录：runs=${result.runsDeleted} dirs=${result.dirsDeleted} orphanDirs=${result.orphansDeleted} uploads=${result.uploadsDeleted} sets=${result.setsDeleted} errors=${result.errors}（cutoff=${result.cutoff}）`,
  );
  return result;
}

/** 距离下一个本地 dailyAt 时刻的毫秒数；刚过（或正好到）这个时刻就顺延到明天。 */
export function nextRetentionDelay(now: Date, at: DailyAt = DEFAULT_DAILY_AT): number {
  const next = new Date(now);
  next.setHours(at.hour, at.minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

export interface DailyScheduleOptions {
  /** 每次执行的任务；异常会记日志，不打断后续调度。 */
  run: () => void;
  dailyAt?: DailyAt;
  /** 服务启动后第一次执行的延迟，默认 30 秒后。 */
  initialDelayMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * 在服务进程内挂上每日任务：启动后先跑一次，之后每天 dailyAt 跑一次。
 * 定时器 unref 掉，不会拖住进程退出；返回 stop() 用于停止调度（测试或优雅退出）。
 */
export function startDailySchedule(options: DailyScheduleOptions): () => void {
  const dailyAt = options.dailyAt ?? DEFAULT_DAILY_AT;
  const initialDelayMs = options.initialDelayMs ?? 30_000;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const runOnce = (): void => {
    try {
      options.run();
    } catch (error) {
      log(`[schedule] 定时任务异常：${describeError(error)}`);
    }
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      runOnce();
      schedule(nextRetentionDelay(now(), dailyAt));
    }, delayMs);
    timer.unref();
  };

  schedule(initialDelayMs);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
}

export interface RetentionScheduleOptions {
  db: Db;
  dataDir: string;
  dailyAt?: DailyAt;
  /** 服务启动后第一次清理的延迟，默认 30 秒后。 */
  initialDelayMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

/** 生成记录的每日清理：启动后先跑一次，之后每天 dailyAt 跑一次。 */
export function startRetentionSchedule(options: RetentionScheduleOptions): () => void {
  const { db, dataDir } = options;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  return startDailySchedule({
    dailyAt: options.dailyAt,
    initialDelayMs: options.initialDelayMs,
    now,
    log,
    run: () => {
      try {
        pruneExpiredRuns(db, dataDir, { now: now(), log });
      } catch (error) {
        // pruneExpiredRuns 自己兜了错；这里再兜一层，防止日志回调等意外把调度打断。
        log(`[retention] 清理任务异常：${describeError(error)}`);
      }
    },
  });
}
