import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  derivedRunCostCny,
  loadLocalDerivedRuns,
  summarizeOotdDerivedCost,
} from '../src/ootd-cost.ts';
import type { OotdSpriteRunRecord, ShotRunRecord, WardrobeRunRecord } from '../src/types.ts';

function planRecord(overrides: Partial<WardrobeRunRecord> = {}): WardrobeRunRecord {
  return {
    kind: 'vision',
    runId: 'vision-plan-1',
    provider: 'relay',
    model: 'vision-model',
    startedAt: '2026-12-01T00:00:01.000Z',
    finishedAt: '2026-12-01T00:00:02.000Z',
    durationMs: 1000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: 'OOTD 拍摄方案 4 个 · vision-model',
    ...overrides,
  };
}

function shotRecord(overrides: Partial<ShotRunRecord> = {}): ShotRunRecord {
  return {
    kind: 'shot',
    runId: 'shot-plan-1-1',
    sourceRunId: 'run-source',
    sceneId: 'plan-1',
    label: '街拍',
    provider: 'relay',
    startedAt: '2026-12-01T00:00:02.000Z',
    finishedAt: '2026-12-01T00:00:03.000Z',
    durationMs: 1000,
    status: 'succeeded',
    estimatedCostCny: 0.2,
    estimatedSummary: 'OOTD 多拍 街拍 · model',
    ...overrides,
  };
}

function spriteRecord(overrides: Partial<OotdSpriteRunRecord> = {}): OotdSpriteRunRecord {
  return {
    kind: 'sprite',
    runId: 'sprite-shot-1-1',
    sourceRunId: 'run-source',
    setId: 'lookset-abc123',
    slot: 'shot-1',
    label: '街拍',
    provider: 'relay',
    startedAt: '2026-12-01T00:00:06.000Z',
    finishedAt: '2026-12-01T00:00:07.000Z',
    durationMs: 1000,
    status: 'succeeded',
    estimatedCostCny: 0.3,
    estimatedSummary: 'OOTD 精灵动图 街拍 · model',
    cols: 3,
    rows: 2,
    ...overrides,
  };
}

test('derivedRunCostCny prefers finite actual cost and falls back to estimate', () => {
  assert.equal(derivedRunCostCny({ estimatedCostCny: 0.05, actualCostCny: 0.023 }), 0.023);
  // 0 是有效实际值（如退款），不能当成没有实际值。
  assert.equal(derivedRunCostCny({ estimatedCostCny: 0.2, actualCostCny: 0 }), 0);
  assert.equal(derivedRunCostCny({ estimatedCostCny: 0.05 }), 0.05);
  assert.equal(derivedRunCostCny({ estimatedCostCny: 0.05, actualCostCny: Number.NaN }), 0.05);
  assert.equal(derivedRunCostCny({ estimatedCostCny: Number.NaN, actualCostCny: Number.NaN }), 0);
});

test('summarizeOotdDerivedCost adds plan attempts and all shot attempts with round4 totals', () => {
  const plans = [
    planRecord({ runId: 'vision-1', startedAt: '2026-12-01T00:00:01.000Z', status: 'succeeded', actualCostCny: 0.04 }),
    planRecord({ runId: 'vision-2', startedAt: '2026-12-01T00:00:04.000Z', status: 'failed', estimatedCostCny: 0.05 }),
  ];
  const shots = [
    shotRecord({ runId: 'shot-1', startedAt: '2026-12-01T00:00:03.000Z', label: '街拍', actualCostCny: 0.18 }),
    shotRecord({ runId: 'shot-2', startedAt: '2026-12-01T00:00:05.000Z', label: '咖啡馆', status: 'failed', actualCostCny: 0 }),
    shotRecord({ runId: 'shot-0', startedAt: '2026-12-01T00:00:00.500Z', sceneId: 'plan-2', label: undefined, status: 'failed' }),
  ];
  const derived = summarizeOotdDerivedCost({ plans, shots });
  assert.ok(derived);
  assert.equal(derived.planCny, 0.09);
  assert.equal(derived.shotCny, 0.38);
  assert.equal(derived.totalCny, 0.47);
  assert.equal(derived.shotCount, 1);
  assert.equal(derived.shotAttempts, 3);
  assert.equal(derived.planAttempts, 2);
  assert.deepEqual(
    derived.items.map((item) => [item.kind, item.runId, item.label, item.status, item.costCny]),
    [
      ['plan', 'vision-1', '方案分析', 'succeeded', 0.04],
      ['plan', 'vision-2', '方案分析', 'failed', 0.05],
      ['shot', 'shot-0', 'plan-2', 'failed', 0.2],
      ['shot', 'shot-1', '街拍', 'succeeded', 0.18],
      ['shot', 'shot-2', '咖啡馆', 'failed', 0],
    ],
  );
});

test('summarizeOotdDerivedCost includes sprite attempts without changing shot counts', () => {
  const derived = summarizeOotdDerivedCost({
    plans: [],
    shots: [shotRecord({ runId: 'shot-1', actualCostCny: 0.2 })],
    sprites: [
      spriteRecord({ runId: 'sprite-1', startedAt: '2026-12-01T00:00:06.000Z', actualCostCny: 0.25 }),
      spriteRecord({
        runId: 'sprite-2',
        slot: 'shot-2',
        label: '咖啡馆',
        startedAt: '2026-12-01T00:00:09.000Z',
        status: 'failed',
        estimatedCostCny: 0.3,
      }),
    ],
  });
  assert.ok(derived);
  assert.equal(derived.shotCny, 0.2);
  assert.equal(derived.spriteCny, 0.55);
  assert.equal(derived.totalCny, 0.75);
  assert.equal(derived.shotCount, 1);
  assert.equal(derived.shotAttempts, 1);
  assert.equal(derived.spriteAttempts, 2);
  assert.deepEqual(
    derived.items.filter((item) => item.kind === 'sprite').map((item) => [item.runId, item.label, item.status, item.costCny]),
    [
      ['sprite-1', '街拍', 'succeeded', 0.25],
      ['sprite-2', '咖啡馆', 'failed', 0.3],
    ],
  );

  // 只有精灵图费用时也要汇总出来，失败尝试同样计费。
  const spriteOnly = summarizeOotdDerivedCost({
    plans: [],
    shots: [],
    sprites: [spriteRecord({ status: 'failed', actualCostCny: 0.3 })],
  });
  assert.ok(spriteOnly);
  assert.equal(spriteOnly.totalCny, 0.3);
  assert.equal(spriteOnly.spriteAttempts, 1);
  assert.equal(spriteOnly.shotAttempts, 0);
});

test('summarizeOotdDerivedCost rounds floating totals and hides empty or zero cost', () => {
  const derived = summarizeOotdDerivedCost({
    plans: [],
    shots: [
      shotRecord({ runId: 'shot-a', startedAt: '2026-12-01T00:00:01.000Z', actualCostCny: 0.1 }),
      shotRecord({ runId: 'shot-b', startedAt: '2026-12-01T00:00:02.000Z', actualCostCny: 0.2 }),
    ],
  });
  assert.ok(derived);
  assert.equal(derived.shotCny, 0.3);
  assert.equal(derived.totalCny, 0.3);

  assert.equal(summarizeOotdDerivedCost({ plans: [], shots: [] }), undefined);
  assert.equal(
    summarizeOotdDerivedCost({
      plans: [],
      shots: [shotRecord({ actualCostCny: 0 })],
    }),
    undefined,
  );
});

test('loadLocalDerivedRuns selects shots by sourceRunId and plans by explicit run ids', () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-cost-'));
  try {
    const write = (runId: string, value: unknown): void => {
      const dir = join(root, runId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'summary.json'), JSON.stringify(value), 'utf8');
    };
    write('shot-a', shotRecord({ runId: 'shot-a', sourceRunId: 'run-s1', startedAt: '2026-12-01T00:00:02.000Z' }));
    write('shot-b', shotRecord({ runId: 'shot-b', sourceRunId: 'run-s1', startedAt: '2026-12-01T00:00:01.000Z' }));
    write('shot-c', shotRecord({ runId: 'shot-c', sourceRunId: 'run-s2' }));
    write('sprite-a', spriteRecord({ runId: 'sprite-a', sourceRunId: 'run-s1', startedAt: '2026-12-01T00:00:05.000Z' }));
    write('sprite-b', spriteRecord({ runId: 'sprite-b', sourceRunId: 'run-s2' }));
    write('vision-ok', planRecord({ runId: 'vision-ok', startedAt: '2026-12-01T00:00:03.000Z' }));
    write('vision-other', planRecord({ runId: 'vision-other' }));
    mkdirSync(join(root, 'bad-json'), { recursive: true });
    writeFileSync(join(root, 'bad-json', 'summary.json'), '{not json', 'utf8');
    mkdirSync(join(root, 'no-summary'), { recursive: true });

    const result = loadLocalDerivedRuns(root, {
      sourceRunIds: ['run-s1'],
      planRunIds: ['vision-ok', 'vision-other-missing', '../evil', 'shot-a'],
    });
    assert.deepEqual(result.shots.map((record) => record.runId), ['shot-b', 'shot-a']);
    assert.deepEqual(result.plans.map((record) => record.runId), ['vision-ok']);
    assert.deepEqual(result.sprites.map((record) => record.runId), ['sprite-a']);

    assert.deepEqual(loadLocalDerivedRuns(join(root, 'missing-root'), { sourceRunIds: ['run-s1'], planRunIds: [] }), {
      shots: [],
      plans: [],
      sprites: [],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});