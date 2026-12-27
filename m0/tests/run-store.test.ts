import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDb } from '../src/db.ts';
import { findPosePreset } from '../src/model-presets.ts';
import { planCase } from '../src/plan.ts';
import { runPoseGeneration } from '../src/pose-gen.ts';
import { executeCase, AssetUrlResolver } from '../src/runner.ts';
import {
  assertQuotaAvailable,
  dbRunRecorder,
  deleteMatchingRuns,
  getRunById,
  listAdminRuns,
  listRuns,
  listShotRunsBySourceRunIds,
  listSpriteRunsBySourceRunIds,
  markInterruptedRuns,
  monthlySpendCny,
  QuotaExceededError,
  reserveRun,
  settleRun,
} from '../src/run-store.ts';
import type { AppConfig } from '../src/config.ts';
import type { AssetMap, OotdSpriteRunRecord, PoseRunRecord, ProviderRunResult, RunRecord, ShotRunRecord, WardrobeRunRecord } from '../src/types.ts';
import { createUserWithPassword } from '../src/users.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
    ...overrides,
  };
}

const ASSETS: AssetMap = {
  modelFemale: { file: 'fixtures/models/female-front.jpg' },
  topTee: { file: 'fixtures/garments/top-tee.jpg' },
};

async function setup(): Promise<{
  dir: string;
  db: ReturnType<typeof openDb>;
  alice: number;
  bob: number;
  cleanup: () => void;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-runs-'));
  const db = openDb(join(dir, 'test.sqlite'));
  const alice = (await createUserWithPassword(db, { username: 'alice', password: 'secret-password' })).id;
  const bob = (await createUserWithPassword(db, { username: 'bob', password: 'secret-password' })).id;
  return {
    dir,
    db,
    alice,
    bob,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function tryonRecord(runId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  const now = new Date().toISOString();
  return {
    kind: 'tryon',
    runId,
    caseId: 'case-1',
    provider: 'relay',
    mode: 'single',
    startedAt: now,
    finishedAt: now,
    durationMs: 100,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: 'test summary',
    ...overrides,
  };
}

test('reserveRun inserts a reserved row and settleRun completes it', async () => {
  const ctx = await setup();
  try {
    const record = tryonRecord('run-1');
    reserveRun(ctx.db, {
      runId: record.runId,
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      model: 'tt-image-2.5',
      version: 'flare',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: record.startedAt,
      monthlyCapCny: null,
    });
    const reserved = listRuns(ctx.db, ctx.alice);
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]!.status, 'reserved');

    settleRun(ctx.db, record);
    const settled = listRuns(ctx.db, ctx.alice);
    assert.equal(settled[0]!.status, 'succeeded');
    assert.equal(settled[0]!.runId, 'run-1');
    assert.equal(monthlySpendCny(ctx.db, ctx.alice), 0.05);

    // 别的用户看不到。
    assert.equal(listRuns(ctx.db, ctx.bob).length, 0);
    assert.equal(monthlySpendCny(ctx.db, ctx.bob), 0);
  } finally {
    ctx.cleanup();
  }
});

test('settled actual cost is stored and monthly spend prefers it over the estimate', async () => {
  const ctx = await setup();
  try {
    const reserve = (runId: string, startedAt: string) =>
      reserveRun(ctx.db, {
        runId,
        userId: ctx.alice,
        kind: 'tryon',
        provider: 'relay',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt,
        monthlyCapCny: null,
      });

    reserve('run-actual', '2026-12-21T10:00:00.000Z');
    settleRun(ctx.db, tryonRecord('run-actual', {
      startedAt: '2026-12-21T10:00:00.000Z',
      finishedAt: '2026-12-21T10:00:01.000Z',
      actualCostCny: 0.0228,
    }));
    reserve('run-estimate', '2026-12-21T11:00:00.000Z');
    settleRun(ctx.db, tryonRecord('run-estimate', {
      startedAt: '2026-12-21T11:00:00.000Z',
      finishedAt: '2026-12-21T11:00:01.000Z',
    }));

    const rows = listRuns(ctx.db, ctx.alice);
    assert.equal(rows.find((row) => row.runId === 'run-actual')!.actualCostCny, 0.0228);
    assert.equal(rows.find((row) => row.runId === 'run-estimate')!.actualCostCny, undefined);
    // 0.0228（实际）+ 0.05（无实际值回退预估）。
    assert.equal(monthlySpendCny(ctx.db, ctx.alice, new Date('2026-12-22T00:00:00.000Z')), 0.0728);
  } finally {
    ctx.cleanup();
  }
});

test('listAdminRuns exposes actual cost and sums it in preference to the estimate', async () => {
  const ctx = await setup();
  try {
    reserveRun(ctx.db, {
      runId: 'run-admin-actual',
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: new Date().toISOString(),
      monthlyCapCny: null,
    });
    settleRun(ctx.db, tryonRecord('run-admin-actual', { actualCostCny: 0.0228 }));

    const page = listAdminRuns(ctx.db);
    assert.equal(page.rows[0]!.actualCostCny, 0.0228);
    assert.equal(page.spendCny, 0.0228);
  } finally {
    ctx.cleanup();
  }
});

test('quota blocks the reservation that would exceed the monthly cap', async () => {
  const ctx = await setup();
  try {
    const now = new Date().toISOString();
    const base = {
      userId: ctx.alice,
      kind: 'tryon' as const,
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: now,
      monthlyCapCny: 0.1,
    };
    reserveRun(ctx.db, { ...base, runId: 'run-a' });
    reserveRun(ctx.db, { ...base, runId: 'run-b' });
    assert.throws(
      () => reserveRun(ctx.db, { ...base, runId: 'run-c' }),
      (error: unknown) => error instanceof QuotaExceededError && error.status === 403,
    );
    // 被拒绝的请求没有插入行，也没有占用额度。
    assert.equal(listRuns(ctx.db, ctx.alice).length, 2);
    assert.equal(monthlySpendCny(ctx.db, ctx.alice), 0.1);
  } finally {
    ctx.cleanup();
  }
});

test('monthly spend only counts the current month and includes failed runs', async () => {
  const ctx = await setup();
  try {
    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();
    reserveRun(ctx.db, {
      runId: 'old',
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.5,
      estimatedCostCny: 0.5,
      startedAt: lastMonth,
      monthlyCapCny: null,
    });
    const thisMonth = new Date().toISOString();
    reserveRun(ctx.db, {
      runId: 'new',
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: thisMonth,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, tryonRecord('new', { status: 'failed', error: 'boom', startedAt: thisMonth }));
    assert.equal(monthlySpendCny(ctx.db, ctx.alice), 0.05);
  } finally {
    ctx.cleanup();
  }
});

test('markInterruptedRuns flags stale reservations but not fresh ones', async () => {
  const ctx = await setup();
  try {
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    reserveRun(ctx.db, {
      runId: 'stale',
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: old,
      monthlyCapCny: null,
    });
    reserveRun(ctx.db, {
      runId: 'fresh',
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: fresh,
      monthlyCapCny: null,
    });
    markInterruptedRuns(ctx.db);
    const rows = listRuns(ctx.db, ctx.alice);
    const stale = rows.find((row) => row.runId === 'stale')!;
    const freshRow = rows.find((row) => row.runId === 'fresh')!;
    assert.equal(stale.status, 'failed');
    assert.match(stale.error ?? '', /中断/);
    assert.equal(freshRow.status, 'reserved');
    // 中断的预留和还在预留中的那一笔都计入花费（保守记账）。
    assert.equal(monthlySpendCny(ctx.db, ctx.alice), 0.1);
  } finally {
    ctx.cleanup();
  }
});

test('executeCase reserves before calling the provider and settles the outcome', async () => {
  const ctx = await setup();
  try {
    const config = makeConfig();
    const testCase = {
      id: 'case-web',
      provider: 'relay' as const,
      mode: 'single' as const,
      person: 'modelFemale',
      garmentImages: [{ asset: 'topTee', categories: ['tops' as const] }],
    };
    const plan = planCase(testCase, ASSETS, config);
    const runsDir = join(ctx.dir, 'users', String(ctx.alice), 'runs');
    let reservedBeforeCall = false;

    // 额度为 0：预留阶段就被拒绝，不应走到厂商调用。
    const recorder = dbRunRecorder(ctx.db, ctx.alice, 0);
    await assert.rejects(
      () =>
        executeCase(plan, config, new AssetUrlResolver(config, ASSETS), {
          runsDir,
          recorder: {
            reserve(input) {
              reservedBeforeCall = true;
              recorder.reserve(input);
            },
            settle(record) {
              recorder.settle(record);
            },
          },
        }),
      (error: unknown) => error instanceof QuotaExceededError && error.status === 403,
    );
    assert.equal(reservedBeforeCall, true);
    assert.equal(listRuns(ctx.db, ctx.alice).length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('runPoseGeneration reserves before executing and settles the pose record', async () => {
  const ctx = await setup();
  try {
    const config = makeConfig();
    const preset = findPosePreset('hand-hip')!;
    const runsDir = join(ctx.dir, 'users', String(ctx.alice), 'runs');
    let executed = false;
    const execute = async (): Promise<ProviderRunResult> => {
      executed = true;
      return { status: 'failed', totalLatencyMs: 5, error: 'fake failure' };
    };

    const recorder = dbRunRecorder(ctx.db, ctx.alice, 0);
    await assert.rejects(
      () =>
        runPoseGeneration({
          modelId: 'md-test',
          preset,
          source: { bytes: Buffer.from('not-a-real-image'), mime: 'image/jpeg' },
          config,
          runsDir,
          execute,
          recorder,
        }),
      (error: unknown) => error instanceof QuotaExceededError,
    );
    assert.equal(executed, false);

    // 放开额度后正常预留并结算（失败也记账）。
    const okRecorder = dbRunRecorder(ctx.db, ctx.alice, null);
    const outcome = await runPoseGeneration({
      modelId: 'md-test',
      preset,
      source: { bytes: Buffer.from('not-a-real-image'), mime: 'image/jpeg' },
      config,
      runsDir,
      execute,
      recorder: okRecorder,
    });
    assert.equal(outcome.record.status, 'failed');
    const rows = listRuns(ctx.db, ctx.alice);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, 'failed');
    assert.equal(rows[0]!.runId, outcome.record.runId);
    assert.equal(monthlySpendCny(ctx.db, ctx.alice), 0.05);
    const stored = ctx.db.prepare('SELECT kind, error FROM runs WHERE run_id = ?').get(outcome.record.runId) as {
      kind: string;
      error: string;
    };
    assert.equal(stored.kind, 'pose');
    assert.match(stored.error, /fake failure/);
  } finally {
    ctx.cleanup();
  }
});

test('listRuns reconstructs records from summary_json including pose records', async () => {
  const ctx = await setup();
  try {
    const poseRecord: PoseRunRecord = {
      kind: 'pose',
      runId: 'pose-1',
      modelId: 'md-1',
      presetId: 'hand-hip',
      provider: 'relay',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: '姿势生成',
    };
    reserveRun(ctx.db, {
      runId: poseRecord.runId,
      userId: ctx.alice,
      kind: 'pose',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: poseRecord.startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, poseRecord);
    const all = listRuns(ctx.db, ctx.alice);
    assert.equal(all.length, 1);
    assert.equal(all[0]!.kind, 'pose');
    assert.equal(listRuns(ctx.db, ctx.alice, { kind: 'tryon' }).length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('listRuns reconstructs shot records and filters by shot kind', async () => {
  const ctx = await setup();
  try {
    const shotRecord: ShotRunRecord = {
      kind: 'shot',
      runId: 'shot-1',
      sourceRunId: 'run-source',
      sceneId: 'street',
      provider: 'relay',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      resultFile: 'runs/shot-1/result.jpg',
      estimatedSummary: 'OOTD 多拍：街头',
    };
    reserveRun(ctx.db, {
      runId: shotRecord.runId,
      userId: ctx.alice,
      kind: 'shot',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: shotRecord.startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, shotRecord);
    const shots = listRuns(ctx.db, ctx.alice, { kind: 'shot' });
    assert.equal(shots.length, 1);
    assert.equal(shots[0]!.kind, 'shot');
    assert.equal((shots[0] as unknown as ShotRunRecord).sourceRunId, 'run-source');
    assert.equal(listRuns(ctx.db, ctx.alice, { kind: 'tryon' }).length, 0);

    reserveRun(ctx.db, {
      runId: 'shot-reserved',
      userId: ctx.alice,
      kind: 'shot',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: new Date().toISOString(),
      monthlyCapCny: null,
    });
    const reserved = listRuns(ctx.db, ctx.alice, { kind: 'shot' }).find((row) => row.runId === 'shot-reserved');
    assert.equal(reserved?.kind, 'shot', '没有 summary_json 时也要保留 shot 类型');
  } finally {
    ctx.cleanup();
  }
});

test('listRuns keyset paginates without gaps or duplicates and getRunById is user-scoped', async () => {
  const ctx = await setup();
  try {
    const reserve = (runId: string, userId: number, startedAt: string) => {
      reserveRun(ctx.db, {
        runId,
        userId,
        kind: 'tryon',
        provider: 'relay',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt,
        monthlyCapCny: null,
      });
    };
    // 5 条记录，前两条 started_at 相同，验证 (started_at, run_id) 游标稳定。
    reserve('run-a', ctx.alice, '2026-01-01T00:00:00.000Z');
    reserve('run-b', ctx.alice, '2026-01-01T00:00:00.000Z');
    reserve('run-c', ctx.alice, '2026-01-02T00:00:00.000Z');
    reserve('run-d', ctx.alice, '2026-01-03T00:00:00.000Z');
    reserve('run-e', ctx.alice, '2026-01-04T00:00:00.000Z');

    const page1 = listRuns(ctx.db, ctx.alice, { limit: 2 });
    assert.deepEqual(page1.map((row) => row.runId), ['run-e', 'run-d']);
    const last1 = page1[page1.length - 1]!;
    const page2 = listRuns(ctx.db, ctx.alice, {
      limit: 2,
      before: { startedAt: last1.startedAt, runId: last1.runId },
    });
    assert.deepEqual(page2.map((row) => row.runId), ['run-c', 'run-b']);
    const last2 = page2[page2.length - 1]!;
    const page3 = listRuns(ctx.db, ctx.alice, {
      limit: 2,
      before: { startedAt: last2.startedAt, runId: last2.runId },
    });
    assert.deepEqual(page3.map((row) => row.runId), ['run-a']);
    const collected = [...page1, ...page2, ...page3].map((row) => row.runId);
    assert.equal(new Set(collected).size, 5);

    // getRunById 命中本人记录；他用户和不存在都返回 undefined。
    assert.equal(getRunById(ctx.db, ctx.alice, 'run-c')?.runId, 'run-c');
    assert.equal(getRunById(ctx.db, ctx.bob, 'run-c'), undefined);
    assert.equal(getRunById(ctx.db, ctx.alice, 'run-missing'), undefined);
  } finally {
    ctx.cleanup();
  }
});

test('listAdminRuns lists all users, searches and filters across users', async () => {
  const ctx = await setup();
  try {
    const underscoreUser = (await createUserWithPassword(ctx.db, { username: 'a_b', password: 'secret-password' })).id;
    const axbUser = (await createUserWithPassword(ctx.db, { username: 'axb', password: 'secret-password' })).id;

    const reserve = (runId: string, userId: number, startedAt: string, kind: 'tryon' | 'pose', model: string | null) => {
      reserveRun(ctx.db, {
        runId,
        userId,
        kind,
        provider: 'relay',
        model: model ?? undefined,
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt,
        monthlyCapCny: null,
      });
    };
    const finish = (startedAt: string, overrides: Partial<RunRecord> & { runId: string }) => {
      settleRun(ctx.db, {
        kind: 'tryon',
        caseId: 'case-1',
        provider: 'relay',
        mode: 'single',
        startedAt,
        finishedAt: startedAt,
        durationMs: 100,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: 'test summary',
        ...overrides,
      });
    };

    // 1) alice 试衣成功（带结果文件与 caseId）
    const alphaAt = '2026-12-20T10:00:00.000Z';
    reserve('run-alpha-1', ctx.alice, alphaAt, 'tryon', 'tt-image-2.5');
    finish(alphaAt, {
      runId: 'run-alpha-1',
      caseId: 'case-alpha',
      estimatedSummary: '白底棚拍试衣 第一条',
      resultFile: 'runs/run-alpha-1/result.jpg',
    });

    // 2) bob 姿势生成失败（中文错误信息）
    const betaAt = '2026-12-21T10:00:00.000Z';
    reserve('run-beta-2', ctx.bob, betaAt, 'pose', 'nano-banana-pro');
    settleRun(ctx.db, {
      kind: 'pose',
      runId: 'run-beta-2',
      modelId: 'model-1',
      presetId: 'hand-hip',
      provider: 'relay',
      startedAt: betaAt,
      finishedAt: betaAt,
      durationMs: 200,
      status: 'failed',
      estimatedCostCny: 0.05,
      estimatedSummary: '姿势生成 侧面',
      error: '中转 500 错误',
    } satisfies PoseRunRecord);

    // 3) alice 中断（归入 failed）
    const gammaAt = '2026-12-22T10:00:00.000Z';
    reserve('run-gamma-3', ctx.alice, gammaAt, 'tryon', 'tt-image-2.5');
    ctx.db.prepare("UPDATE runs SET status = 'interrupted', error = ? WHERE run_id = ?").run('服务中断', 'run-gamma-3');

    // 4) a_b 预留中（无 summary）
    const deltaAt = '2026-12-22T12:00:00.000Z';
    reserve('run-delta-4', underscoreUser, deltaAt, 'tryon', 'tt-image-3');

    // 5) axb 成功（用于通配符转义验证）
    const epsAt = '2026-12-19T10:00:00.000Z';
    reserve('run-eps-5', axbUser, epsAt, 'tryon', 'tt-image-2');
    finish(epsAt, { runId: 'run-eps-5', caseId: 'case-eps', estimatedSummary: '占位摘要' });

    const all = listAdminRuns(ctx.db);
    assert.deepEqual(
      all.rows.map((row) => row.runId),
      ['run-delta-4', 'run-gamma-3', 'run-beta-2', 'run-alpha-1', 'run-eps-5'],
    );
    assert.equal(all.matched, 5);
    assert.equal(Math.round(all.spendCny * 100) / 100, 0.25);
    const byId = new Map(all.rows.map((row) => [row.runId, row]));
    assert.equal(byId.get('run-alpha-1')!.username, 'alice');
    assert.equal(byId.get('run-alpha-1')!.caseId, 'case-alpha');
    assert.equal(byId.get('run-alpha-1')!.summary, '白底棚拍试衣 第一条');
    assert.equal(byId.get('run-alpha-1')!.hasResult, true);
    assert.equal(Object.hasOwn(byId.get('run-alpha-1')!, 'resultFile'), false);
    assert.equal(byId.get('run-beta-2')!.username, 'bob');
    assert.equal(byId.get('run-beta-2')!.kind, 'pose');
    assert.equal(byId.get('run-beta-2')!.status, 'failed');
    assert.equal(byId.get('run-beta-2')!.error, '中转 500 错误');
    assert.equal(byId.get('run-gamma-3')!.status, 'failed');
    assert.equal(byId.get('run-delta-4')!.status, 'reserved');
    assert.equal(byId.get('run-delta-4')!.summary, '');
    assert.equal(byId.get('run-delta-4')!.hasResult, false);

    // 关键词：用户名 / run_id / 模型（ASCII 不区分大小写）/ 错误信息 / summary_json 里的 caseId 与中文摘要
    assert.deepEqual(listAdminRuns(ctx.db, { q: 'alice' }).rows.map((row) => row.runId), ['run-gamma-3', 'run-alpha-1']);
    assert.deepEqual(listAdminRuns(ctx.db, { q: 'run-beta' }).rows.map((row) => row.runId), ['run-beta-2']);
    assert.deepEqual(listAdminRuns(ctx.db, { q: 'NANO' }).rows.map((row) => row.runId), ['run-beta-2']);
    assert.deepEqual(listAdminRuns(ctx.db, { q: '中转 500' }).rows.map((row) => row.runId), ['run-beta-2']);
    assert.deepEqual(listAdminRuns(ctx.db, { q: 'case-alpha' }).rows.map((row) => row.runId), ['run-alpha-1']);
    assert.deepEqual(listAdminRuns(ctx.db, { q: '白底棚拍' }).rows.map((row) => row.runId), ['run-alpha-1']);

    // LIKE 通配符转义：a_b 不应匹配 axb；% 不作通配符。
    assert.deepEqual(listAdminRuns(ctx.db, { q: 'a_b' }).rows.map((row) => row.runId), ['run-delta-4']);
    assert.deepEqual(listAdminRuns(ctx.db, { q: 'axb' }).rows.map((row) => row.runId), ['run-eps-5']);
    assert.equal(listAdminRuns(ctx.db, { q: '%' }).matched, 0);

    // 类型 / 状态 / 组合筛选
    assert.deepEqual(listAdminRuns(ctx.db, { kind: 'pose' }).rows.map((row) => row.runId), ['run-beta-2']);
    assert.deepEqual(
      listAdminRuns(ctx.db, { status: 'failed' }).rows.map((row) => row.runId),
      ['run-gamma-3', 'run-beta-2'],
    );
    assert.deepEqual(
      listAdminRuns(ctx.db, { status: 'succeeded' }).rows.map((row) => row.runId),
      ['run-alpha-1', 'run-eps-5'],
    );
    assert.deepEqual(listAdminRuns(ctx.db, { status: 'reserved' }).rows.map((row) => row.runId), ['run-delta-4']);
    assert.deepEqual(
      listAdminRuns(ctx.db, { kind: 'tryon', status: 'failed' }).rows.map((row) => row.runId),
      ['run-gamma-3'],
    );
    assert.equal(listAdminRuns(ctx.db, { q: '没有这个词' }).matched, 0);
    assert.equal(listAdminRuns(ctx.db, { q: '没有这个词' }).rows.length, 0);

    // 分页：matched / spendCny 不受 limit 影响；keyset 翻页不重不漏。
    const page1 = listAdminRuns(ctx.db, { limit: 2 });
    assert.equal(page1.rows.length, 2);
    assert.equal(page1.matched, 5);
    assert.equal(Math.round(page1.spendCny * 100) / 100, 0.25);
    const last1 = page1.rows[page1.rows.length - 1]!;
    const page2 = listAdminRuns(ctx.db, {
      limit: 2,
      before: { startedAt: last1.startedAt, runId: last1.runId },
    });
    assert.deepEqual(page2.rows.map((row) => row.runId), ['run-beta-2', 'run-alpha-1']);
    const last2 = page2.rows[page2.rows.length - 1]!;
    const page3 = listAdminRuns(ctx.db, {
      limit: 2,
      before: { startedAt: last2.startedAt, runId: last2.runId },
    });
    assert.deepEqual(page3.rows.map((row) => row.runId), ['run-eps-5']);
    const collected = [...page1.rows, ...page2.rows, ...page3.rows].map((row) => row.runId);
    assert.equal(new Set(collected).size, 5);

    // 坏掉的 summary_json 不影响整页。
    ctx.db.prepare("UPDATE runs SET summary_json = '{bad json' WHERE run_id = 'run-eps-5'").run();
    const broken = listAdminRuns(ctx.db, { q: 'run-eps-5' });
    assert.equal(broken.rows.length, 1);
    assert.equal(broken.rows[0]!.summary, '');
  } finally {
    ctx.cleanup();
  }
});

test('assertQuotaAvailable applies the same monthly cap rule as reserveRun', () => {
  assert.doesNotThrow(() => assertQuotaAvailable(0, 0.05, null));
  assert.doesNotThrow(() => assertQuotaAvailable(9.95, 0.05, 10));
  assert.throws(
    () => assertQuotaAvailable(9.96, 0.05, 10),
    (error: unknown) =>
      error instanceof QuotaExceededError &&
      error.status === 403 &&
      error.message === '本月额度不足：上限 ¥10.00，已用 ¥9.96，本次预估 ¥0.05',
  );
});

test('vision and garment runs keep their own kind in lists and admin rows', async () => {
  const ctx = await setup();
  try {
    const records: WardrobeRunRecord[] = [
      {
        kind: 'vision',
        runId: 'vision-1',
        provider: 'relay',
        model: 'gemini-2.5-flash',
        startedAt: new Date(Date.now() - 120000).toISOString(),
        finishedAt: new Date(Date.now() - 115000).toISOString(),
        durationMs: 5000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '视觉识别 2 件 · gemini-2.5-flash',
        itemCount: 2,
      },
      {
        kind: 'garment',
        runId: 'garment-1',
        provider: 'relay',
        model: 'tt-image-2.5',
        startedAt: new Date(Date.now() - 60000).toISOString(),
        finishedAt: new Date(Date.now() - 30000).toISOString(),
        durationMs: 30000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '单品图 白色 T恤 · tt-image-2.5',
        subcategory: 'tshirt',
        color: '白色',
      },
    ];
    for (const record of records) {
      reserveRun(ctx.db, {
        runId: record.runId,
        userId: ctx.alice,
        kind: record.kind,
        provider: 'relay',
        model: record.model,
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt: record.startedAt,
        monthlyCapCny: null,
      });
      settleRun(ctx.db, record);
    }

    assert.equal(listRuns(ctx.db, ctx.alice, { kind: 'tryon' }).length, 0);
    assert.deepEqual(listRuns(ctx.db, ctx.alice, { kind: 'vision' }).map((row) => row.kind), ['vision']);
    assert.deepEqual(listRuns(ctx.db, ctx.alice, { kind: 'garment' }).map((row) => row.kind), ['garment']);

    const admin = listAdminRuns(ctx.db, {});
    assert.deepEqual(
      admin.rows.map((row) => [row.runId, row.kind]),
      [
        ['garment-1', 'garment'],
        ['vision-1', 'vision'],
      ],
    );
    assert.equal(admin.rows.every((row) => row.hasResult === false), true);
    assert.deepEqual(listAdminRuns(ctx.db, { kind: 'vision' }).rows.map((row) => row.runId), ['vision-1']);
    assert.equal(monthlySpendCny(ctx.db, ctx.alice), 0.1);
  } finally {
    ctx.cleanup();
  }
});

test('deleteMatchingRuns deletes only the matching rows of the current user', async () => {
  const ctx = await setup();
  try {
    const seed = (
      userId: number,
      runId: string,
      startedAt: string,
      overrides: Partial<RunRecord> = {},
    ) => {
      const record = tryonRecord(runId, { startedAt, finishedAt: startedAt, ...overrides });
      reserveRun(ctx.db, {
        runId,
        userId,
        kind: 'tryon',
        provider: 'relay',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt,
        monthlyCapCny: null,
      });
      settleRun(ctx.db, record);
    };
    seed(ctx.alice, 'a1', '2026-12-21T00:00:00.000Z', { personName: '林一', personId: 'person-lin' });
    seed(ctx.alice, 'a2', '2026-12-22T00:00:00.000Z', { personName: '林一', status: 'failed', error: '失败' });
    seed(ctx.alice, 'a3', '2026-12-23T00:00:00.000Z', { personName: '苏禾' });
    seed(ctx.alice, 'a6', '2026-06-01T00:00:00.000Z', { personName: '林一' });
    seed(ctx.bob, 'b1', '2026-12-22T00:00:00.000Z', { personName: '林一' });
    // 进行中的预留行（reserved）和其它 kind 的记录都不属于历史结果。
    reserveRun(ctx.db, {
      runId: 'a4',
      userId: ctx.alice,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: '2026-12-24T00:00:00.000Z',
      monthlyCapCny: null,
    });
    const shot: ShotRunRecord = {
      kind: 'shot',
      runId: 'a5',
      sourceRunId: 'a1',
      sceneId: 'street',
      provider: 'relay',
      startedAt: '2026-12-22T00:00:00.000Z',
      finishedAt: '2026-12-22T00:00:00.000Z',
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: 'shot',
    };
    reserveRun(ctx.db, {
      runId: 'a5',
      userId: ctx.alice,
      kind: 'shot',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: shot.startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, shot);

    // 空 runIds 什么都不删。
    assert.deepEqual(deleteMatchingRuns(ctx.db, ctx.alice, { runIds: [] }), []);
    // 按 runId 单删：只删本用户的这一条；别的用户传同一个 id 删不掉。
    assert.deepEqual(deleteMatchingRuns(ctx.db, ctx.bob, { runIds: ['a1'] }), []);
    assert.deepEqual(deleteMatchingRuns(ctx.db, ctx.alice, { kind: 'tryon', excludeReserved: true, runIds: ['a1'] }), ['a1']);
    assert.equal(getRunById(ctx.db, ctx.alice, 'a1'), undefined);

    // 按模特关键词批量删：只删 alice 命中「林一」的 tryon 非 reserved 行，不动其它 kind。
    assert.deepEqual(
      deleteMatchingRuns(ctx.db, ctx.alice, { kind: 'tryon', excludeReserved: true, person: '林一' }).sort(),
      ['a2', 'a6'],
    );
    assert.deepEqual(listRuns(ctx.db, ctx.alice, { kind: 'tryon', excludeReserved: true }).map((row) => row.runId), ['a3']);
    assert.equal(getRunById(ctx.db, ctx.alice, 'a4')?.status, 'reserved');
    assert.equal(getRunById(ctx.db, ctx.alice, 'a5')?.runId, 'a5');
    // 别的用户的记录始终不受影响。
    assert.equal(getRunById(ctx.db, ctx.bob, 'b1')?.runId, 'b1');

    // 时间范围 + 状态筛选。
    seed(ctx.alice, 'a7', '2026-12-23T12:00:00.000Z', { status: 'failed', error: '失败' });
    assert.deepEqual(
      deleteMatchingRuns(ctx.db, ctx.alice, {
        kind: 'tryon',
        excludeReserved: true,
        status: 'failed',
        from: '2026-12-23T00:00:00.000Z',
      }),
      ['a7'],
    );
    assert.deepEqual(listRuns(ctx.db, ctx.alice, { kind: 'tryon', excludeReserved: true }).map((row) => row.runId), ['a3']);
  } finally {
    ctx.cleanup();
  }
});

test('listShotRunsBySourceRunIds returns only this user shot attempts for the given source runs', async () => {
  const ctx = await setup();
  try {
    const settle = (userId: number, record: ShotRunRecord, actualCostCny?: number): void => {
      reserveRun(ctx.db, {
        runId: record.runId,
        userId,
        kind: record.kind,
        provider: 'relay',
        unitCostCny: record.estimatedCostCny,
        estimatedCostCny: record.estimatedCostCny,
        startedAt: record.startedAt,
        monthlyCapCny: null,
      });
      settleRun(ctx.db, actualCostCny === undefined ? record : { ...record, actualCostCny });
    };
    const shot = (runId: string, sourceRunId: string, startedAt: string, overrides: Partial<ShotRunRecord> = {}) =>
      ({
        kind: 'shot',
        runId,
        sourceRunId,
        sceneId: 'plan-1',
        provider: 'relay',
        startedAt,
        finishedAt: startedAt,
        durationMs: 100,
        status: 'succeeded',
        estimatedCostCny: 0.2,
        estimatedSummary: 'shot',
        ...overrides,
      }) satisfies ShotRunRecord;

    // alice 同一源 run 的成功 + 失败重试；另一源 run 的 shot 不混入。
    settle(ctx.alice, shot('s1', 'run-a', '2026-12-02T00:00:02.000Z'), 0.18);
    settle(ctx.alice, shot('s2', 'run-a', '2026-12-02T00:00:01.000Z', { status: 'failed' }), 0);
    settle(ctx.alice, shot('s3', 'run-b', '2026-12-02T00:00:03.000Z'));
    // 非 shot 记录即使 summary 带 sourceRunId 也不返回。
    reserveRun(ctx.db, {
      runId: 'v1',
      userId: ctx.alice,
      kind: 'vision',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: '2026-12-02T00:00:04.000Z',
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'vision',
      runId: 'v1',
      provider: 'relay',
      model: 'vision-model',
      startedAt: '2026-12-02T00:00:04.000Z',
      finishedAt: '2026-12-02T00:00:04.000Z',
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: 'vision',
      sourceRunId: 'run-a',
    } as WardrobeRunRecord);
    // 进行中的 reserved 行没有 summary_json，不返回。
    reserveRun(ctx.db, {
      runId: 's-reserved',
      userId: ctx.alice,
      kind: 'shot',
      provider: 'relay',
      unitCostCny: 0.2,
      estimatedCostCny: 0.2,
      startedAt: '2026-12-02T00:00:05.000Z',
      monthlyCapCny: null,
    });
    // bob 的同源 shot 对 alice 不可见。
    settle(ctx.bob, shot('b1', 'run-a', '2026-12-02T00:00:00.000Z'));

    const rows = listShotRunsBySourceRunIds(ctx.db, ctx.alice, ['run-a']);
    assert.deepEqual(rows.map((row) => row.runId), ['s2', 's1']);
    assert.equal(rows[0]!.actualCostCny, 0);
    assert.equal(rows[0]!.status, 'failed');
    assert.equal(rows[1]!.actualCostCny, 0.18);
    assert.equal(rows[1]!.sourceRunId, 'run-a');
    assert.equal(rows[1]!.label, undefined);

    assert.deepEqual(listShotRunsBySourceRunIds(ctx.db, ctx.alice, []), []);
    assert.deepEqual(listShotRunsBySourceRunIds(ctx.db, ctx.alice, ['run-missing']), []);

    // 超过 50 个源 runId 时分批查询，不重不漏。
    const ids = Array.from({ length: 60 }, (_, index) => `run-many-${index}`);
    settle(ctx.alice, shot('many-first', ids[0]!, '2026-12-03T00:00:01.000Z'));
    settle(ctx.alice, shot('many-last', ids[59]!, '2026-12-03T00:00:02.000Z'));
    assert.deepEqual(
      listShotRunsBySourceRunIds(ctx.db, ctx.alice, ids).map((row) => row.runId),
      ['many-first', 'many-last'],
    );
  } finally {
    ctx.cleanup();
  }
});

test('listSpriteRunsBySourceRunIds returns only this user sprite attempts for the given source runs', async () => {
  const ctx = await setup();
  try {
    const settle = (userId: number, record: OotdSpriteRunRecord, actualCostCny?: number): void => {
      reserveRun(ctx.db, {
        runId: record.runId,
        userId,
        kind: record.kind,
        provider: 'relay',
        unitCostCny: record.estimatedCostCny,
        estimatedCostCny: record.estimatedCostCny,
        startedAt: record.startedAt,
        monthlyCapCny: null,
      });
      settleRun(ctx.db, actualCostCny === undefined ? record : { ...record, actualCostCny });
    };
    const sprite = (runId: string, sourceRunId: string, startedAt: string, overrides: Partial<OotdSpriteRunRecord> = {}) =>
      ({
        kind: 'sprite',
        runId,
        sourceRunId,
        slot: 'shot-1',
        label: '街拍',
        provider: 'relay',
        startedAt,
        finishedAt: startedAt,
        durationMs: 100,
        status: 'succeeded',
        estimatedCostCny: 0.3,
        estimatedSummary: 'spirit',
        cols: 3,
        rows: 2,
        ...overrides,
      }) satisfies OotdSpriteRunRecord;

    settle(ctx.alice, sprite('p1', 'run-a', '2026-12-02T00:00:02.000Z', { width: 2048, height: 2048 }), 0.28);
    settle(ctx.alice, sprite('p2', 'run-a', '2026-12-02T00:00:01.000Z', { status: 'failed', slot: 'shot-2' }), 0);
    settle(ctx.alice, sprite('p3', 'run-b', '2026-12-02T00:00:03.000Z'));
    // 同源 run 的 shot 记录不混入 sprite 查询。
    settleRun(ctx.db, {
      kind: 'shot',
      runId: 's-same-source',
      sourceRunId: 'run-a',
      sceneId: 'plan-1',
      label: '街拍',
      provider: 'relay',
      startedAt: '2026-12-02T00:00:04.000Z',
      finishedAt: '2026-12-02T00:00:04.000Z',
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.2,
      estimatedSummary: 'shot',
    } satisfies ShotRunRecord);
    // bob 的同源 sprite 对 alice 不可见。
    settle(ctx.bob, sprite('b1', 'run-a', '2026-12-02T00:00:00.000Z'));

    const rows = listSpriteRunsBySourceRunIds(ctx.db, ctx.alice, ['run-a']);
    assert.deepEqual(rows.map((row) => row.runId), ['p2', 'p1']);
    assert.equal(rows[0]!.status, 'failed');
    assert.equal(rows[0]!.slot, 'shot-2');
    assert.equal(rows[1]!.actualCostCny, 0.28);
    assert.equal(rows[1]!.cols, 3);
    assert.equal(rows[1]!.rows, 2);
    assert.equal(rows[1]!.width, 2048);
    assert.deepEqual(listRuns(ctx.db, ctx.alice, { kind: 'sprite' }).map((row) => row.runId).sort(), ['p1', 'p2', 'p3']);
    assert.deepEqual(listAdminRuns(ctx.db, { kind: 'sprite' }).rows.map((row) => row.runId).sort(), ['b1', 'p1', 'p2', 'p3']);

    assert.deepEqual(listSpriteRunsBySourceRunIds(ctx.db, ctx.alice, []), []);
    assert.deepEqual(listSpriteRunsBySourceRunIds(ctx.db, ctx.alice, ['run-missing']), []);
  } finally {
    ctx.cleanup();
  }
});
