import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { openDb } from '../src/db.ts';
import { LookSetStore } from '../src/looksets.ts';
import {
  nextRetentionDelay,
  pruneExpiredRuns,
  retentionCutoff,
  startDailySchedule,
  startRetentionSchedule,
} from '../src/retention.ts';
import { userPaths } from '../src/user-data.ts';
import { createUserWithPassword } from '../src/users.ts';

interface RetentionCtx {
  dataDir: string;
  db: ReturnType<typeof openDb>;
  userId: number;
  cleanup: (options?: { keepDbOpen?: boolean }) => void;
}

async function setup(): Promise<RetentionCtx> {
  const dataDir = mkdtempSync(join(tmpdir(), 'fr-retention-'));
  const db = openDb(join(dataDir, 'fr.sqlite'));
  const userId = (await createUserWithPassword(db, { username: 'alice', password: 'secret-password' })).id;
  return {
    dataDir,
    db,
    userId,
    cleanup: (options) => {
      if (!options?.keepDbOpen) {
        try {
          db.close();
        } catch {
          // 测试里可能已经手动关过库。
        }
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function insertRun(
  db: ReturnType<typeof openDb>,
  runId: string,
  userId: number,
  kind: 'tryon' | 'pose' | 'vision' | 'garment' | 'shot' | 'sprite',
  startedAt: string,
  status = 'succeeded',
): void {
  db.prepare(
    `INSERT INTO runs (run_id, user_id, kind, provider, status, estimated_cost_cny, started_at)
     VALUES (?, ?, ?, 'relay', ?, 0.05, ?)`,
  ).run(runId, userId, kind, status, startedAt);
}

/** 把文件或目录的 mtime/atime 拨到指定时间（再删/留都按这个时间判断）。 */
function age(path: string, at: Date): void {
  utimesSync(path, at, at);
}

function writeAgedFile(path: string, content: string, at: Date): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  age(path, at);
}

function rowExists(db: ReturnType<typeof openDb>, runId: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM runs WHERE run_id = ?').get(runId));
}

const NOW = new Date('2026-12-23T04:00:00.000Z');
const OLD = new Date('2026-08-01T00:00:00.000Z');
const RECENT = new Date('2026-12-01T00:00:00.000Z');

test('retentionCutoff 往前推 3 个自然月并按目标月天数截断', () => {
  assert.equal(retentionCutoff(new Date('2026-12-23T04:31:07.715Z')).toISOString(), '2026-09-23T04:31:07.715Z');
  assert.equal(retentionCutoff(new Date('2026-05-31T12:34:56.789Z')).toISOString(), '2026-02-28T12:34:56.789Z');
  assert.equal(retentionCutoff(new Date('2028-05-31T12:34:56.789Z')).toISOString(), '2028-02-29T12:34:56.789Z');
  assert.equal(retentionCutoff(new Date('2026-01-15T00:00:00.000Z')).toISOString(), '2025-10-15T00:00:00.000Z');
  assert.equal(retentionCutoff(new Date('2026-04-30T10:00:00.000Z')).toISOString(), '2026-01-30T10:00:00.000Z');
});

test('nextRetentionDelay 指向下一个本地 03:30', () => {
  assert.equal(nextRetentionDelay(new Date(2026, 11, 23, 3, 29, 0, 0)), 60_000);
  assert.equal(nextRetentionDelay(new Date(2026, 11, 23, 3, 30, 0, 0)), 24 * 60 * 60 * 1000);
  assert.equal(nextRetentionDelay(new Date(2026, 11, 23, 4, 0, 0, 0)), 23.5 * 60 * 60 * 1000);
  assert.equal(nextRetentionDelay(new Date(2026, 11, 23, 0, 0, 0, 0), { hour: 1, minute: 5 }), 65 * 60 * 1000);
});

test('pruneExpiredRuns 删除过期记录、run 目录和上传图，保留近期记录与用户资产', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);

    // 过期的 tryon 和 pose（含失败记录）。
    insertRun(ctx.db, 'web-old-1', ctx.userId, 'tryon', '2026-08-01T00:00:00.000Z');
    insertRun(ctx.db, 'pose-old-2', ctx.userId, 'pose', '2026-08-15T00:00:00.000Z', 'failed');
    const oldTryonDir = join(paths.runsDir, 'web-old-1');
    writeAgedFile(join(oldTryonDir, 'result.png'), 'img', OLD);
    writeAgedFile(join(oldTryonDir, 'result.png.thumb-320.jpg'), 'thumb', OLD);
    writeAgedFile(join(oldTryonDir, 'summary.json'), '{}', OLD);
    age(oldTryonDir, OLD);
    const oldPoseDir = join(paths.runsDir, 'pose-old-2');
    writeAgedFile(join(oldPoseDir, 'result.jpg'), 'img', OLD);
    age(oldPoseDir, OLD);

    // 三个月内的记录不动。
    insertRun(ctx.db, 'web-new-1', ctx.userId, 'tryon', '2026-12-01T00:00:00.000Z');
    const recentDir = join(paths.runsDir, 'web-new-1');
    writeAgedFile(join(recentDir, 'result.jpg'), 'img', RECENT);

    // 临时上传图：过期的删，近期的留。
    writeAgedFile(join(paths.uploadsDir, 'old-upload.jpg'), 'img', OLD);
    writeAgedFile(join(paths.uploadsDir, 'new-upload.jpg'), 'img', RECENT);

    // 孤儿目录（数据库没有对应行）：旧的删，新的留。
    const orphanOld = join(paths.runsDir, 'orphan-old');
    writeAgedFile(join(orphanOld, 'result.jpg'), 'img', OLD);
    age(orphanOld, OLD);
    const orphanNew = join(paths.runsDir, 'orphan-new');
    writeAgedFile(join(orphanNew, 'result.jpg'), 'img', RECENT);

    // 模特、衣柜和姿势库是用户资产，再老也不删。
    const modelFile = join(paths.modelsDir, 'images', 'md-1', 'pose.jpg');
    writeAgedFile(modelFile, 'model', OLD);
    const wardrobeFile = join(paths.wardrobeDir, 'images', 'w-1', 'front.jpg');
    writeAgedFile(wardrobeFile, 'wardrobe', OLD);

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, { now: NOW });

    assert.equal(result.cutoff, '2026-09-23T04:00:00.000Z');
    assert.equal(result.runsDeleted, 2);
    assert.equal(result.dirsDeleted, 2);
    assert.equal(result.orphansDeleted, 1);
    assert.equal(result.uploadsDeleted, 1);
    assert.equal(result.errors, 0);

    assert.equal(rowExists(ctx.db, 'web-old-1'), false);
    assert.equal(rowExists(ctx.db, 'pose-old-2'), false);
    assert.equal(rowExists(ctx.db, 'web-new-1'), true);

    assert.equal(existsSync(oldTryonDir), false);
    assert.equal(existsSync(oldPoseDir), false);
    assert.equal(existsSync(recentDir), true);
    assert.equal(existsSync(orphanOld), false);
    assert.equal(existsSync(orphanNew), true);
    assert.equal(existsSync(join(paths.uploadsDir, 'old-upload.jpg')), false);
    assert.equal(existsSync(join(paths.uploadsDir, 'new-upload.jpg')), true);
    assert.equal(existsSync(paths.uploadsDir), true);
    assert.equal(existsSync(modelFile), true);
    assert.equal(existsSync(wardrobeFile), true);

    // 幂等：再跑一次无事可做。
    const again = pruneExpiredRuns(ctx.db, ctx.dataDir, { now: NOW });
    assert.deepEqual(
      {
        runsDeleted: again.runsDeleted,
        dirsDeleted: again.dirsDeleted,
        orphansDeleted: again.orphansDeleted,
        uploadsDeleted: again.uploadsDeleted,
        errors: again.errors,
      },
      { runsDeleted: 0, dirsDeleted: 0, orphansDeleted: 0, uploadsDeleted: 0, errors: 0 },
    );
  } finally {
    ctx.cleanup();
  }
});

test('pruneExpiredRuns 清理过期的精灵图和多拍记录及目录', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);
    insertRun(ctx.db, 'sprite-old', ctx.userId, 'sprite', '2026-08-01T00:00:00.000Z');
    insertRun(ctx.db, 'shot-old', ctx.userId, 'shot', '2026-08-02T00:00:00.000Z');
    insertRun(ctx.db, 'sprite-new', ctx.userId, 'sprite', '2026-12-01T00:00:00.000Z');
    const oldSpriteDir = join(paths.runsDir, 'sprite-old');
    writeAgedFile(join(oldSpriteDir, 'result.png'), 'png', OLD);
    age(oldSpriteDir, OLD);
    const oldShotDir = join(paths.runsDir, 'shot-old');
    writeAgedFile(join(oldShotDir, 'result.jpg'), 'jpg', OLD);
    age(oldShotDir, OLD);
    const newSpriteDir = join(paths.runsDir, 'sprite-new');
    writeAgedFile(join(newSpriteDir, 'result.png'), 'png', RECENT);

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, { now: NOW });
    assert.equal(result.runsDeleted, 2);
    assert.equal(rowExists(ctx.db, 'sprite-old'), false);
    assert.equal(rowExists(ctx.db, 'shot-old'), false);
    assert.equal(rowExists(ctx.db, 'sprite-new'), true);
    assert.equal(existsSync(oldSpriteDir), false);
    assert.equal(existsSync(oldShotDir), false);
    assert.equal(existsSync(newSpriteDir), true);
  } finally {
    ctx.cleanup();
  }
});

test('pruneExpiredRuns 清理过期搭配集，保留近期和运行中的搭配集', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);
    const candidate = {
      subcategory: 'tshirt',
      category: 'tops' as const,
      color: '黑色',
      source: 'vision' as const,
    };
    const oldSet = new LookSetStore(paths.setsDir, { now: () => OLD }).createPrebuy({
      candidate,
      candidateImage: Buffer.from('old'),
    });
    const recentSet = new LookSetStore(paths.setsDir, { now: () => RECENT }).createPrebuy({
      candidate,
      candidateImage: Buffer.from('recent'),
    });
    const runningStore = new LookSetStore(paths.setsDir, { now: () => OLD });
    const runningSet = runningStore.createPrebuy({ candidate, candidateImage: Buffer.from('running') });
    runningStore.save({
      ...runningSet,
      job: {
        id: 'job-running',
        operation: 'render',
        status: 'running',
        startedAt: OLD.toISOString(),
      },
    });

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, { now: NOW });

    assert.equal(result.setsDeleted, 1);
    assert.equal(result.errors, 0);
    assert.equal(existsSync(join(paths.setsDir, oldSet.id)), false);
    assert.equal(existsSync(join(paths.setsDir, recentSet.id)), true);
    assert.equal(existsSync(join(paths.setsDir, runningSet.id)), true);
  } finally {
    ctx.cleanup();
  }
});

test('pruneExpiredRuns 清理过期的视觉识别和单品图记录及目录', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);
    insertRun(ctx.db, 'vision-old-1', ctx.userId, 'vision', '2026-08-01T00:00:00.000Z');
    insertRun(ctx.db, 'garment-old-2', ctx.userId, 'garment', '2026-08-15T00:00:00.000Z');
    const visionDir = join(paths.runsDir, 'vision-old-1');
    writeAgedFile(join(visionDir, 'summary.json'), '{}', OLD);
    age(visionDir, OLD);
    const garmentDir = join(paths.runsDir, 'garment-old-2');
    writeAgedFile(join(garmentDir, 'summary.json'), '{}', OLD);
    age(garmentDir, OLD);
    insertRun(ctx.db, 'vision-new-1', ctx.userId, 'vision', '2026-12-01T00:00:00.000Z');

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, { now: NOW });

    assert.equal(result.runsDeleted, 2);
    assert.equal(result.dirsDeleted, 2);
    assert.equal(result.errors, 0);
    assert.equal(rowExists(ctx.db, 'vision-old-1'), false);
    assert.equal(rowExists(ctx.db, 'garment-old-2'), false);
    assert.equal(rowExists(ctx.db, 'vision-new-1'), true);
    assert.equal(existsSync(visionDir), false);
    assert.equal(existsSync(garmentDir), false);
  } finally {
    ctx.cleanup();
  }
});

test('pruneExpiredRuns 跳过不安全的 run_id，不删目录外的文件', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);
    const modelFile = join(paths.modelsDir, 'images', 'md-1', 'source.jpg');
    writeAgedFile(modelFile, 'model', OLD);
    age(join(paths.modelsDir, 'images', 'md-1'), OLD);
    age(paths.modelsDir, OLD);

    for (const bad of ['../models', 'a/b', '.hidden', 'a..b']) {
      insertRun(ctx.db, bad, ctx.userId, 'tryon', '2026-08-01T00:00:00.000Z');
    }
    insertRun(ctx.db, 'safe-run', ctx.userId, 'tryon', '2026-08-01T00:00:00.000Z');

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, { now: NOW });

    assert.equal(result.runsDeleted, 1);
    assert.equal(result.errors, 4);
    for (const bad of ['../models', 'a/b', '.hidden', 'a..b']) {
      assert.equal(rowExists(ctx.db, bad), true);
    }
    assert.equal(rowExists(ctx.db, 'safe-run'), false);
    assert.equal(existsSync(modelFile), true);
  } finally {
    ctx.cleanup();
  }
});

test('pruneExpiredRuns 单个目录删除失败不影响其余清理', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);
    insertRun(ctx.db, 'web-fail-a', ctx.userId, 'tryon', '2026-08-01T00:00:00.000Z');
    insertRun(ctx.db, 'web-ok-b', ctx.userId, 'tryon', '2026-08-01T00:00:00.000Z');
    const failDir = join(paths.runsDir, 'web-fail-a');
    const okDir = join(paths.runsDir, 'web-ok-b');
    writeAgedFile(join(failDir, 'result.jpg'), 'img', OLD);
    writeAgedFile(join(okDir, 'result.jpg'), 'img', OLD);
    const logs: string[] = [];

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, {
      now: NOW,
      log: (line) => logs.push(line),
      removePath: (abs) => {
        if (abs === failDir) throw new Error('磁盘忙');
        rmSync(abs, { recursive: true, force: true });
      },
    });

    assert.equal(result.runsDeleted, 2);
    assert.equal(result.dirsDeleted, 1);
    assert.equal(result.errors, 1);
    assert.equal(existsSync(failDir), true);
    assert.equal(existsSync(okDir), false);
    assert.equal(rowExists(ctx.db, 'web-fail-a'), false);
    assert.equal(rowExists(ctx.db, 'web-ok-b'), false);
    assert.ok(logs.some((line) => line.includes('磁盘忙')));
  } finally {
    ctx.cleanup();
  }
});

test('pruneExpiredRuns 数据库不可用时不抛错也不动文件', async () => {
  const ctx = await setup();
  try {
    const paths = userPaths(ctx.dataDir, ctx.userId);
    const dir = join(paths.runsDir, 'web-broken');
    writeAgedFile(join(dir, 'result.jpg'), 'img', OLD);
    ctx.db.close();
    const logs: string[] = [];

    const result = pruneExpiredRuns(ctx.db, ctx.dataDir, {
      now: NOW,
      log: (line) => logs.push(line),
    });

    assert.ok(result.errors >= 1);
    assert.equal(result.runsDeleted, 0);
    assert.equal(result.dirsDeleted, 0);
    assert.equal(existsSync(join(dir, 'result.jpg')), true);
    assert.ok(logs.length > 0);
  } finally {
    ctx.cleanup({ keepDbOpen: true });
  }
});

test('startDailySchedule 启动后运行回调并可停止', async () => {
  let runs = 0;
  const stop = startDailySchedule({
    run: () => {
      runs += 1;
    },
    initialDelayMs: 0,
    now: () => new Date(2026, 11, 23, 3, 0, 0, 0),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    stop();
  }
  assert.equal(runs, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 1);
});

test('startRetentionSchedule 启动后先跑一次并输出一行汇总，可停止后续调度', async () => {
  const ctx = await setup();
  try {
    insertRun(ctx.db, 'web-old-1', ctx.userId, 'tryon', '2026-08-01T00:00:00.000Z');
    const logs: string[] = [];
    const stop = startRetentionSchedule({
      db: ctx.db,
      dataDir: ctx.dataDir,
      initialDelayMs: 0,
      now: () => new Date(2026, 11, 23, 3, 0, 0, 0),
      log: (line) => logs.push(line),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      stop();
    }
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /^\[retention\] /);
    assert.match(logs[0]!, /runs=1/);
    assert.equal(rowExists(ctx.db, 'web-old-1'), false);
  } finally {
    ctx.cleanup();
  }
});
