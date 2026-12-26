import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LOOKSET_JOB_RETENTION_MS,
  LookSetJobConflictError,
  LookSetJobRegistry,
  markLookSetJobFatal,
} from '../src/lookset-jobs.ts';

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

test('lookset job runs items in order and reports status updates', async () => {
  const registry = new LookSetJobRegistry();
  const gates = [deferred(), deferred()];
  const seen: string[] = [];
  const updates: string[][] = [];
  const job = registry.start(
    'local',
    'lookset-1',
    'shots',
    ['street', 'cafe'],
    async (item) => {
      seen.push(item.key);
      await gates[seen.length - 1]!.promise;
      return { runId: `run-${item.key}` };
    },
    { onUpdate: (current) => updates.push(current.items.map((item) => item.status)) },
  );

  assert.equal(job.active, true);
  assert.deepEqual(job.items.map((item) => item.status), ['running', 'waiting']);
  assert.deepEqual(seen, ['street']);

  gates[0]!.resolve();
  await tick();
  const running = registry.list('local')[0]!;
  assert.deepEqual(running.items.map((item) => item.status), ['succeeded', 'running']);
  assert.equal(running.items[0]!.runId, 'run-street');
  assert.equal(running.active, true);

  gates[1]!.resolve();
  await tick();
  const done = registry.list('local')[0]!;
  assert.equal(done.active, false);
  assert.ok(done.finishedAt);
  assert.deepEqual(done.items.map((item) => item.status), ['succeeded', 'succeeded']);
  assert.equal(job.active, true, 'start 返回的快照不随后续变化');
  assert.ok(updates.length >= 4);
});

test('lookset job rejects a second start for the same set while active', async () => {
  const registry = new LookSetJobRegistry();
  const gate = deferred();
  registry.start('local', 'lookset-1', 'shots', ['street'], async () => {
    await gate.promise;
    return {};
  });
  assert.throws(
    () => registry.start('local', 'lookset-1', 'shots', ['cafe'], async () => ({})),
    (error: unknown) => error instanceof LookSetJobConflictError && error.status === 409,
  );
  const otherSet = registry.start('local', 'lookset-2', 'shots', ['cafe'], async () => ({}));
  const otherOwner = registry.start('user:2', 'lookset-1', 'shots', ['cafe'], async () => ({}));
  assert.equal(otherSet.active, true);
  assert.equal(otherOwner.active, true);
  gate.resolve();
  await tick();
});

test('lookset job continues after a normal failure and stops on a fatal failure', async () => {
  const registry = new LookSetJobRegistry();
  const seen: string[] = [];
  registry.start('local', 'lookset-1', 'render', ['one', 'two', 'three'], async (item) => {
    seen.push(item.key);
    if (item.key === 'two') throw new Error('这张失败了');
    return { runId: `run-${item.key}` };
  });
  await tick();
  let job = registry.list('local')[0]!;
  assert.deepEqual(seen, ['one', 'two', 'three']);
  assert.deepEqual(job.items.map((item) => item.status), ['succeeded', 'failed', 'succeeded']);
  assert.match(job.items[1]!.error ?? '', /这张失败了/);

  const fatalSeen: string[] = [];
  registry.start('local', 'lookset-2', 'render', ['one', 'two', 'three'], async (item) => {
    fatalSeen.push(item.key);
    throw markLookSetJobFatal(new Error('额度不足'));
  });
  await tick();
  job = registry.list('local').find((item) => item.setId === 'lookset-2')!;
  assert.deepEqual(fatalSeen, ['one']);
  assert.deepEqual(job.items.map((item) => item.status), ['failed', 'failed', 'failed']);
  assert.match(job.items[2]!.error ?? '', /额度不足/);
});

test('lookset job cancel stops waiting items after the current one finishes', async () => {
  const registry = new LookSetJobRegistry();
  const gate = deferred();
  registry.start('local', 'lookset-1', 'shots', ['one', 'two', 'three'], async () => {
    await gate.promise;
    return {};
  });
  registry.cancel('local', 'lookset-1');
  gate.resolve();
  await tick();
  const job = registry.list('local')[0]!;
  assert.deepEqual(job.items.map((item) => item.status), ['succeeded', 'cancelled', 'cancelled']);
  assert.equal(job.active, false);
});

test('lookset job prunes finished jobs after the retention window', async () => {
  let now = 1_000;
  const registry = new LookSetJobRegistry({ now: () => now });
  registry.start('local', 'lookset-1', 'shots', ['one'], async () => ({}));
  await tick();
  assert.equal(registry.list('local').length, 1);
  now += LOOKSET_JOB_RETENTION_MS + 1;
  assert.equal(registry.list('local').length, 0);
});
