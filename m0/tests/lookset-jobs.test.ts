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

test('lookset job runs items concurrently up to the configured concurrency', async () => {
  const registry = new LookSetJobRegistry();
  const gates = [deferred(), deferred(), deferred(), deferred()];
  const seen: string[] = [];
  const job = registry.start(
    'local',
    'lookset-1',
    'render',
    ['one', 'two', 'three', 'four'],
    async (item) => {
      seen.push(item.key);
      await gates[seen.length - 1]!.promise;
      return { runId: `run-${item.key}` };
    },
    { concurrency: 2 },
  );

  assert.deepEqual(job.items.map((item) => item.status), ['running', 'running', 'waiting', 'waiting']);
  assert.deepEqual(seen, ['one', 'two']);

  gates[0]!.resolve();
  await tick();
  assert.deepEqual(seen, ['one', 'two', 'three']);
  const running = registry.list('local')[0]!;
  assert.deepEqual(running.items.map((item) => item.status), ['succeeded', 'running', 'running', 'waiting']);
  assert.equal(running.items[0]!.runId, 'run-one');

  gates[1]!.resolve();
  gates[2]!.resolve();
  gates[3]!.resolve();
  await tick();
  const done = registry.list('local')[0]!;
  assert.equal(done.active, false);
  assert.ok(done.finishedAt);
  assert.deepEqual(seen, ['one', 'two', 'three', 'four']);
  assert.deepEqual(done.items.map((item) => item.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  assert.deepEqual(done.items.map((item) => item.runId), ['run-one', 'run-two', 'run-three', 'run-four']);
});

test('lookset job stops starting new items after a fatal failure while running items finish', async () => {
  const registry = new LookSetJobRegistry();
  const gate = deferred();
  const seen: string[] = [];
  registry.start(
    'local',
    'lookset-1',
    'render',
    ['one', 'two', 'three', 'four'],
    async (item) => {
      seen.push(item.key);
      if (item.key === 'two') throw markLookSetJobFatal(new Error('额度不足'));
      await gate.promise;
      return { runId: `run-${item.key}` };
    },
    { concurrency: 2 },
  );
  await tick();
  let job = registry.list('local')[0]!;
  assert.deepEqual(seen, ['one', 'two']);
  assert.deepEqual(job.items.map((item) => item.status), ['running', 'failed', 'failed', 'failed']);
  assert.match(job.items[1]!.error ?? '', /额度不足/);
  assert.match(job.items[2]!.error ?? '', /额度不足/);
  assert.match(job.items[3]!.error ?? '', /额度不足/);

  gate.resolve();
  await tick();
  job = registry.list('local')[0]!;
  assert.equal(job.active, false);
  assert.ok(job.finishedAt);
  assert.deepEqual(job.items.map((item) => item.status), ['succeeded', 'failed', 'failed', 'failed']);
  assert.equal(job.items[0]!.runId, 'run-one');
  assert.equal(seen.length, 2);
});

test('lookset job keeps other items running when one fails concurrently', async () => {
  const registry = new LookSetJobRegistry();
  const seen: string[] = [];
  registry.start(
    'local',
    'lookset-1',
    'render',
    ['one', 'two', 'three'],
    async (item) => {
      seen.push(item.key);
      if (item.key === 'two') throw new Error('这张失败了');
      return { runId: `run-${item.key}` };
    },
    { concurrency: 3 },
  );
  await tick();
  const job = registry.list('local')[0]!;
  assert.deepEqual(seen, ['one', 'two', 'three']);
  assert.equal(job.active, false);
  assert.deepEqual(job.items.map((item) => item.status), ['succeeded', 'failed', 'succeeded']);
  assert.match(job.items[1]!.error ?? '', /这张失败了/);
});

test('lookset job cancel lets running items finish and cancels waiting items', async () => {
  const registry = new LookSetJobRegistry();
  const gates = [deferred(), deferred()];
  const seen: string[] = [];
  registry.start(
    'local',
    'lookset-1',
    'shots',
    ['one', 'two', 'three', 'four'],
    async (item) => {
      seen.push(item.key);
      await gates[seen.length - 1]!.promise;
      return {};
    },
    { concurrency: 2 },
  );
  registry.cancel('local', 'lookset-1');
  gates[0]!.resolve();
  gates[1]!.resolve();
  await tick();
  const job = registry.list('local')[0]!;
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(job.active, false);
  assert.ok(job.finishedAt);
  assert.deepEqual(job.items.map((item) => item.status), ['succeeded', 'succeeded', 'cancelled', 'cancelled']);
});

test('lookset job with no items finalizes immediately', async () => {
  const registry = new LookSetJobRegistry();
  const job = registry.start('local', 'lookset-1', 'render', [], async () => ({}), { concurrency: 3 });
  assert.equal(job.active, true);
  await tick();
  const done = registry.list('local')[0]!;
  assert.equal(done.active, false);
  assert.ok(done.finishedAt);
  assert.deepEqual(done.items, []);
});

test('lookset job treats non-positive concurrency as serial', async () => {
  const registry = new LookSetJobRegistry();
  const seen: string[] = [];
  const job = registry.start(
    'local',
    'lookset-1',
    'shots',
    ['one', 'two'],
    async (item) => {
      seen.push(item.key);
      return {};
    },
    { concurrency: 0 },
  );
  assert.deepEqual(job.items.map((item) => item.status), ['running', 'waiting']);
  assert.deepEqual(seen, ['one']);
  await tick();
  const done = registry.list('local')[0]!;
  assert.equal(done.active, false);
  assert.deepEqual(done.items.map((item) => item.status), ['succeeded', 'succeeded']);
  assert.deepEqual(seen, ['one', 'two']);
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
