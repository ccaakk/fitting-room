import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';

function loadRunner() {
  const code = readFileSync(join(ROOT, 'web', 'pet', 'pet-draft-runner.js'), 'utf8');
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(code, sandbox, { filename: 'web/pet/pet-draft-runner.js' });
  return sandbox.FittingRoomPetDraftRunner as {
    create: (options: Record<string, unknown>) => {
      start: () => unknown;
      stop: () => unknown;
      retry: (key: string) => unknown;
      isIdle: () => boolean;
      allReady: () => boolean;
      readyCount: () => number;
      failedKeys: () => string[];
      getItemStatus: (key: string) => string;
    };
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function ticks(count = 12): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

function allItems(status = 'pending') {
  return [{ key: 'base', status }, ...ATLAS_GENERATED_ACTIONS.map((key) => ({ key, status }))];
}

test('draft runner：底图完成后动作行并发恰为 3，成功后 allReady 且 idle', async () => {
  const api = loadRunner();
  const started: string[] = [];
  const active = new Map<string, ReturnType<typeof deferred<{ ok: boolean }>>>();
  let activeCount = 0;
  let maxActive = 0;
  const snapshots: Array<Record<string, unknown>> = [];
  const runner = api.create({
    items: allItems(),
    concurrency: 3,
    request: (key: string) => {
      started.push(key);
      activeCount += 1;
      maxActive = Math.max(maxActive, activeCount);
      const gate = deferred<{ ok: boolean }>();
      active.set(key, gate);
      return gate.promise.then((value) => {
        activeCount -= 1;
        active.delete(key);
        return value;
      });
    },
    onChange: (snapshot: Record<string, unknown>) => snapshots.push(snapshot),
  });
  runner.start();
  assert.deepEqual(started, ['base'], '底图未完成时不能启动动作行');
  assert.equal(runner.isIdle(), false);
  active.get('base')!.resolve({ ok: true });
  await ticks();
  assert.deepEqual(started.slice(1), ATLAS_GENERATED_ACTIONS.slice(0, 3));
  assert.equal(activeCount, 3);
  assert.equal(maxActive, 3);

  let guard = 0;
  while (started.length < 9 && guard < 20) {
    guard += 1;
    const next = [...active.entries()].find(([key]) => key !== 'base');
    assert.ok(next, '应有在途动作行可完成');
    next[1].resolve({ ok: true });
    await ticks();
  }
  assert.equal(started.length, 9);
  assert.equal(maxActive, 3, '任何时刻动作行并发都不超过 3');
  for (const [, gate] of [...active]) gate.resolve({ ok: true });
  await ticks();
  assert.equal(runner.allReady(), true);
  assert.equal(runner.isIdle(), true);
  assert.equal(runner.readyCount(), 9);
  assert.deepEqual([...runner.failedKeys()], []);
  assert.ok(snapshots.length > 0);
  assert.equal('allReady' in snapshots[snapshots.length - 1]!, true);
});

test('draft runner：失败行不阻塞其他行、不自动重入队，手动 retry 只跑该行', async () => {
  const api = loadRunner();
  const counts = new Map<string, number>();
  let failWaving = true;
  const runner = api.create({
    items: [{ key: 'base', status: 'ready' }, ...ATLAS_GENERATED_ACTIONS.map((key) => ({ key, status: 'pending' }))],
    concurrency: 3,
    request: async (key: string) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (key === 'waving' && failWaving) return { ok: false };
      return { ok: true };
    },
  });
  runner.start();
  await ticks(40);
  assert.equal(runner.getItemStatus('waving'), 'failed');
  assert.deepEqual([...runner.failedKeys()], ['waving']);
  assert.equal(runner.isIdle(), true);
  assert.equal(runner.allReady(), false);
  assert.equal(runner.readyCount(), 8);
  for (const action of ATLAS_GENERATED_ACTIONS) {
    if (action === 'waving') continue;
    assert.equal(runner.getItemStatus(action), 'ready', `${action} 不应被失败行阻塞`);
    assert.equal(counts.get(action), 1);
  }
  await ticks(10);
  assert.equal(counts.get('waving'), 1, '失败行不应自动重入队');

  failWaving = false;
  runner.retry('waving');
  await ticks(12);
  assert.equal(counts.get('waving'), 2);
  assert.equal(runner.getItemStatus('waving'), 'ready');
  assert.equal(runner.allReady(), true);
  assert.equal(runner.isIdle(), true);
});

test('draft runner：底图失败时动作行继续等待，重试底图成功后才自动开跑', async () => {
  const api = loadRunner();
  const started: string[] = [];
  let baseOk = false;
  const runner = api.create({
    items: allItems(),
    concurrency: 3,
    request: async (key: string) => {
      started.push(key);
      if (key === 'base') return { ok: baseOk };
      return { ok: true };
    },
  });
  runner.start();
  await ticks(20);
  assert.deepEqual(started, ['base']);
  assert.equal(runner.getItemStatus('base'), 'failed');
  for (const action of ATLAS_GENERATED_ACTIONS) {
    assert.equal(runner.getItemStatus(action), 'pending');
  }
  assert.equal(runner.isIdle(), true);
  assert.equal(runner.allReady(), false);

  baseOk = true;
  runner.retry('base');
  await ticks(60);
  assert.equal(runner.allReady(), true);
  assert.equal(runner.isIdle(), true);
  assert.equal(started.filter((key) => key === 'base').length, 2);
  assert.equal(started.length, 10);
});

test('draft runner：跳过 ready 项，stop 后不再取新任务，在途完成后保持静止', async () => {
  const api = loadRunner();
  const started: string[] = [];
  const pending: Array<{ key: string; gate: ReturnType<typeof deferred<{ ok: boolean }>> }> = [];
  const items = [{ key: 'base', status: 'ready' }, ...ATLAS_GENERATED_ACTIONS.map((key) => ({
    key,
    status: key === 'idle' ? 'ready' : 'pending',
  }))];
  const runner = api.create({
    items,
    concurrency: 3,
    request: (key: string) => {
      started.push(key);
      const gate = deferred<{ ok: boolean }>();
      pending.push({ key, gate });
      return gate.promise;
    },
  });
  runner.start();
  assert.equal(started.length, 3);
  assert.equal(started.includes('idle'), false, 'ready 项应跳过');
  runner.stop();
  for (const entry of pending) entry.gate.resolve({ ok: true });
  await ticks(20);
  assert.deepEqual(started, ATLAS_GENERATED_ACTIONS.filter((key) => key !== 'idle').slice(0, 3));
  assert.equal(runner.isIdle(), true);
  assert.equal(runner.readyCount(), 5, '底图 + idle + 三个已完成行');
  assert.equal(runner.allReady(), false);
  runner.retry('waving');
  await ticks(10);
  assert.equal(started.length, 3, 'stop 后手动 retry 也不应再取新任务');
});
