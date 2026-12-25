import assert from 'node:assert/strict';
import test from 'node:test';
import {
  markPoseJobFatal,
  POSE_JOB_RETENTION_MS,
  PoseJobConflictError,
  PoseJobRegistry,
} from '../src/pose-jobs.ts';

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

test('pose job runs items in order and keeps snapshots separate', async () => {
  const registry = new PoseJobRegistry();
  const gates = [deferred(), deferred()];
  const seen: string[] = [];
  const job = registry.start(
    'local',
    'md-1',
    [
      { presetId: 'walking', label: '自然行走' },
      { presetId: 'side-45', label: '侧身 45°' },
    ],
    async (item) => {
      seen.push(item.presetId);
      await gates[seen.length - 1]!.promise;
      return { pose: { id: `pose-${item.presetId}` }, sourcePoseId: 'src' };
    },
  );

  assert.equal(job.active, true);
  assert.deepEqual(job.items.map((item) => item.status), ['running', 'waiting']);
  assert.deepEqual(seen, ['walking']);

  gates[0]!.resolve();
  await tick();
  const running = registry.list('local')[0]!;
  assert.deepEqual(running.items.map((item) => item.status), ['succeeded', 'running']);
  assert.deepEqual(running.items[0]!.pose, { id: 'pose-walking' });
  assert.equal(running.active, true);

  gates[1]!.resolve();
  await tick();
  const done = registry.list('local')[0]!;
  assert.equal(done.active, false);
  assert.ok(done.finishedAt);
  assert.deepEqual(done.items.map((item) => item.status), ['succeeded', 'succeeded']);
  assert.equal(job.active, true, 'start 返回的快照不随后续变化');
});

test('pose job rejects a second start while one is active', async () => {
  const registry = new PoseJobRegistry();
  const gate = deferred();
  registry.start('local', 'md-1', [{ presetId: 'walking', label: '行走' }], async () => {
    await gate.promise;
    return { pose: { id: 'pose-1' } };
  });
  assert.throws(
    () => registry.start('local', 'md-1', [{ presetId: 'side-45', label: '侧身' }], async () => ({ pose: { id: 'x' } })),
    (error: unknown) => error instanceof PoseJobConflictError && error.status === 409,
  );
  // 不同 owner / 不同模特互不影响。
  const other = registry.start('user:2', 'md-1', [{ presetId: 'side-45', label: '侧身' }], async () => ({ pose: { id: 'y' } }));
  assert.equal(other.active, true);
  gate.resolve();
  await tick();
});

test('pose job records item failures and stops remaining items on fatal errors', async () => {
  const registry = new PoseJobRegistry();
  let calls = 0;
  registry.start(
    'local',
    'md-1',
    [
      { presetId: 'walking', label: '行走' },
      { presetId: 'side-45', label: '侧身' },
      { presetId: 'hand-hip', label: '叉腰' },
    ],
    async () => {
      calls += 1;
      if (calls === 1) return { pose: { id: 'ok-1' } };
      throw markPoseJobFatal(new Error('本月额度不足'));
    },
  );
  await tick();
  const job = registry.list('local')[0]!;
  assert.equal(calls, 2, '致命错误后不再调用后续条目');
  assert.equal(job.active, false);
  assert.deepEqual(job.items.map((item) => item.status), ['succeeded', 'failed', 'failed']);
  assert.match(job.items[1]!.error ?? '', /额度不足/);
  assert.match(job.items[2]!.error ?? '', /额度不足/);
});

test('pose job keeps going after a normal item failure and records warnings', async () => {
  const registry = new PoseJobRegistry();
  registry.start(
    'local',
    'md-1',
    [
      { presetId: 'walking', label: '行走' },
      { presetId: 'side-45', label: '侧身' },
    ],
    async (item) => {
      if (item.presetId === 'walking') throw new Error('云端失败 https://signed.example/x?sign=secret');
      return { pose: { id: 'ok-2' } };
    },
  );
  await tick();
  const job = registry.list('local')[0]!;
  assert.deepEqual(job.items.map((item) => item.status), ['failed', 'succeeded']);
  assert.doesNotMatch(job.items[0]!.error ?? '', /sign=secret/);
});

test('cancel marks waiting items cancelled and stops the queue after the running one', async () => {
  const registry = new PoseJobRegistry();
  const gate = deferred();
  registry.start(
    'local',
    'md-1',
    [
      { presetId: 'walking', label: '行走' },
      { presetId: 'side-45', label: '侧身' },
      { presetId: 'hand-hip', label: '叉腰' },
    ],
    async () => {
      await gate.promise;
      return { pose: { id: 'ok-1' } };
    },
  );
  registry.cancel('local', 'md-1');
  const afterCancel = registry.list('local')[0]!;
  assert.deepEqual(afterCancel.items.map((item) => item.status), ['running', 'cancelled', 'cancelled']);
  gate.resolve();
  await tick();
  const done = registry.list('local')[0]!;
  assert.equal(done.active, false);
  assert.equal(done.items[0]!.status, 'succeeded');
  assert.deepEqual(done.items.slice(1).map((item) => item.status), ['cancelled', 'cancelled']);
});

test('finished jobs are pruned after the retention window', async () => {
  let now = 1_700_000_000_000;
  const registry = new PoseJobRegistry({ now: () => now });
  registry.start('local', 'md-1', [{ presetId: 'walking', label: '行走' }], async () => ({ pose: { id: 'p' } }));
  await tick();
  assert.equal(registry.list('local').length, 1);
  now += POSE_JOB_RETENTION_MS + 1;
  assert.equal(registry.list('local').length, 0);
});

test('custom prompt items keep their prompt and label on the item', async () => {
  const registry = new PoseJobRegistry();
  const reference = Buffer.from([1, 2, 3]);
  let seenReference: Buffer | undefined;
  const started = registry.start(
    'local',
    'md-1',
    [{
      presetId: 'custom',
      label: '自定义：侧身叉腰',
      customPrompt: 'hand on hip',
      customLabel: '侧身叉腰',
      poseReference: reference,
    }],
    async (item) => {
      seenReference = item.poseReference;
      return { pose: { id: 'p-custom' } };
    },
  );
  // 参考图只在内存任务里传给生成器，启动响应和轮询快照都不回传。
  assert.equal('poseReference' in started.items[0]!, false);
  await tick();
  assert.deepEqual(seenReference, reference);
  const job = registry.list('local')[0]!;
  assert.equal(job.items[0]!.customPrompt, 'hand on hip');
  assert.equal(job.items[0]!.customLabel, '侧身叉腰');
  assert.equal(job.items[0]!.status, 'succeeded');
  assert.equal('poseReference' in job.items[0]!, false);
  assert.doesNotMatch(JSON.stringify(job), /poseReference/);
});
