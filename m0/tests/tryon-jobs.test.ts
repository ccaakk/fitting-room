import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TRYON_JOB_RETENTION_MS,
  TryonJobConflictError,
  TryonJobNotFoundError,
  TryonJobRegistry,
} from '../src/tryon-jobs.ts';
import type { RunRecord } from '../src/types.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

function tryonRecord(runId = 'web-run-1'): RunRecord {
  const now = '2026-12-23T04:00:00.000Z';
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
    resultFile: `users/1/runs/${runId}/result.jpg`,
  };
}

test('tryon job runs in the background and resolves wait with the result', async () => {
  const registry = new TryonJobRegistry();
  const gate = deferred();
  const running = registry.start('local', async () => {
    await gate.promise;
    return { record: tryonRecord(), resultUrl: '/media/run/web-run-1/result', downloadUrl: '/media/run/web-run-1/result?download=1' };
  });

  assert.equal(running.status, 'running');
  assert.ok(running.startedAt);
  assert.deepEqual(registry.list('local').map((job) => job.id), [running.id]);

  let settled: unknown = 'not-yet';
  const waited = registry.wait('local', running.id).then((result) => {
    settled = result;
    return result;
  });
  await tick();
  assert.equal(settled, 'not-yet');

  gate.resolve();
  await tick();
  const done = await waited;
  assert.deepEqual(done, {
    record: tryonRecord(),
    resultUrl: '/media/run/web-run-1/result',
    downloadUrl: '/media/run/web-run-1/result?download=1',
  });
  const snapshot = registry.list('local')[0]!;
  assert.equal(snapshot.status, 'succeeded');
  assert.ok(snapshot.finishedAt);
  assert.equal(snapshot.result?.record.runId, 'web-run-1');
  assert.equal(running.status, 'running', 'start 返回的快照不随后续变化');
});

test('tryon job rejects a second start for the same owner but allows other owners', async () => {
  const registry = new TryonJobRegistry();
  const gate = deferred();
  const first = registry.start('user:1', async () => {
    await gate.promise;
    return { record: tryonRecord() };
  });
  assert.throws(
    () => registry.start('user:1', async () => ({ record: tryonRecord('web-run-2') })),
    (error: unknown) => error instanceof TryonJobConflictError && error.status === 409,
  );
  const other = registry.start('user:2', async () => ({ record: tryonRecord('web-run-3') }));
  assert.equal(other.status, 'running');
  gate.resolve();
  await tick();
  // 完成后可以再开新任务。
  const next = registry.start('user:1', async () => ({ record: tryonRecord('web-run-4') }));
  assert.equal(next.status, 'running');
  await tick();
  assert.equal(registry.list('user:1')[0]!.result?.record.runId, 'web-run-4');
  assert.equal(registry.list('user:2')[0]!.result?.record.runId, 'web-run-3');
  assert.equal(registry.list('user:3').length, 0);
  assert.notEqual(first.id, next.id);
});

test('tryon job records a redacted failure snapshot and rejects wait with the original error', async () => {
  const registry = new TryonJobRegistry();
  const original = new Error('本月额度不足 https://signed.example/x?sign=secret');
  const job = registry.start('local', async () => {
    throw original;
  });
  await assert.rejects(registry.wait('local', job.id), (error: unknown) => error === original);
  const snapshot = registry.list('local')[0]!;
  assert.equal(snapshot.status, 'failed');
  assert.ok(snapshot.finishedAt);
  assert.match(snapshot.error ?? '', /额度不足/);
  assert.doesNotMatch(snapshot.error ?? '', /sign=secret/);
  assert.equal(snapshot.result, undefined);
});

test('wait rejects for an unknown or mismatched job id', async () => {
  const registry = new TryonJobRegistry();
  await assert.rejects(
    registry.wait('local', 'tryonjob-missing'),
    (error: unknown) => error instanceof TryonJobNotFoundError && error.status === 404,
  );
  const job = registry.start('local', async () => ({ record: tryonRecord() }));
  await assert.rejects(
    registry.wait('user:9', job.id),
    (error: unknown) => error instanceof TryonJobNotFoundError && error.status === 404,
  );
  await tick();
});

test('finished tryon jobs are pruned after the retention window', async () => {
  let now = 1_700_000_000_000;
  const registry = new TryonJobRegistry({ now: () => now });
  registry.start('local', async () => ({ record: tryonRecord() }));
  await tick();
  assert.equal(registry.list('local').length, 1);
  now += TRYON_JOB_RETENTION_MS + 1;
  assert.equal(registry.list('local').length, 0);
});

test('an active tryon job is not pruned by the retention window', async () => {
  let now = 1_700_000_000_000;
  const registry = new TryonJobRegistry({ now: () => now });
  const gate = deferred();
  registry.start('local', async () => {
    await gate.promise;
    return { record: tryonRecord() };
  });
  now += TRYON_JOB_RETENTION_MS * 10;
  assert.equal(registry.list('local').length, 1);
  gate.resolve();
  await tick();
  assert.equal(registry.list('local').length, 1);
});
