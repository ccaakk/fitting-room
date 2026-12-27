import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PhotoImportJobError,
  PhotoImportRegistry,
  PHOTO_IMPORT_JOB_RETENTION_MS,
  type PhotoImportGarmentInput,
  type PhotoImportRunners,
  type PhotoImportWardrobeInput,
} from '../src/photo-import-jobs.ts';
import type { VisionCandidate } from '../src/wardrobe-vision.ts';
import type { VisionStreamEvent as StreamEvent } from '../src/wardrobe-vision-stream.ts';
import type { WardrobeRunRecord } from '../src/types.ts';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function candidate(overrides: Partial<VisionCandidate> = {}): VisionCandidate {
  return {
    subcategory: 'tshirt',
    category: 'tops',
    color: '白色',
    cropped: true,
    image: Buffer.from('crop-a'),
    ...overrides,
  };
}

function startEvent(): StreamEvent {
  return { type: 'start', runId: 'vision-1', model: 'vision-model' };
}

function candidateEvent(index: number, item: VisionCandidate): StreamEvent {
  return { type: 'candidate', index, candidate: item };
}

function doneEvent(overrides: Partial<Extract<StreamEvent, { type: 'done' }>> = {}): StreamEvent {
  const record = { kind: 'vision', runId: 'vision-1', status: 'succeeded' } as unknown as WardrobeRunRecord;
  return {
    type: 'done',
    warnings: [],
    action: null,
    record,
    ...overrides,
  };
}

function immediateParse(candidates: VisionCandidate[], options: {
  action?: Extract<StreamEvent, { type: 'done' }>['action'];
  poseReference?: Buffer;
  warnings?: string[];
} = {}): PhotoImportRunners['parse'] {
  return async function* () {
    yield startEvent();
    for (const [index, item] of candidates.entries()) yield candidateEvent(index, item);
    yield doneEvent({
      warnings: options.warnings ?? [],
      action: options.action ?? null,
      ...(options.poseReference ? { poseReference: options.poseReference } : {}),
    });
  };
}

function baseRunners(overrides: Partial<PhotoImportRunners> = {}): PhotoImportRunners {
  return {
    parse: immediateParse([candidate()]),
    generateGarment: async () => Buffer.from('generated'),
    saveWardrobe: async () => ({ id: 'wd-1' }),
    ...overrides,
  };
}

test('photo import job consumes recognition in background and exposes assets as URLs, not base64', async () => {
  const registry = new PhotoImportRegistry();
  const gate = deferred();
  const source = Buffer.from('source-image');
  let generateCalled = 0;
  let parseSignal: AbortSignal | undefined;
  const runners: PhotoImportRunners = {
    parse: async function* ({ signal }) {
      parseSignal = signal;
      yield startEvent();
      yield candidateEvent(0, candidate());
      await gate.promise;
      yield doneEvent({
        warnings: ['被遮挡的外套已跳过'],
        action: {
          label: '坐椅叉腰',
          prompt: 'sitting on a wooden chair with right hand on hip',
          props: [{ label: '木椅', description: 'a wooden chair', bbox: [200, 500, 800, 950] }],
        },
        poseReference: Buffer.from('action-reference'),
      });
    },
    generateGarment: async () => {
      generateCalled += 1;
      return Buffer.from('generated');
    },
    saveWardrobe: async () => ({ id: 'wd-1' }),
  };

  const started = registry.start('local', { image: source, fileName: 'outfit.jpg', scope: 'permanent' }, runners);
  assert.equal(started.parse.status, 'running');
  assert.equal(started.active, true);
  assert.equal(started.candidates.length, 0);
  assert.equal(JSON.stringify(started).includes('base64'), false);
  assert.equal(parseSignal?.aborted, false);

  await flush();
  const partial = registry.current('local');
  assert.equal(partial?.candidates.length, 1);
  const imagePath = partial!.candidates[0]!.imageUrl;
  const imageMatch = /^\/media\/photo-import\/([^/]+)\/([^/]+)$/.exec(imagePath);
  assert.ok(imageMatch);
  assert.deepEqual(registry.getAsset('local', imageMatch[1]!, imageMatch[2]!)?.bytes, Buffer.from('crop-a'));
  assert.equal(generateCalled, 0);

  gate.resolve();
  await flush();
  const done = registry.current('local');
  assert.equal(done?.parse.status, 'succeeded');
  assert.equal(done?.parse.warnings[0], '被遮挡的外套已跳过');
  assert.equal(done?.parse.action?.label, '坐椅叉腰');
  assert.deepEqual(done?.parse.action?.props, ['木椅']);
  assert.ok(done?.parse.action?.referenceUrl);
  const referenceMatch = /^\/media\/photo-import\/([^/]+)\/([^/]+)$/.exec(done!.parse.action!.referenceUrl);
  assert.ok(referenceMatch);
  assert.deepEqual(registry.getAsset('local', referenceMatch[1]!, referenceMatch[2]!)?.bytes, Buffer.from('action-reference'));
  assert.equal(generateCalled, 0, '识别不会自动触发生成');
  assert.equal(done?.active, false);
  assert.equal(parseSignal?.aborted, false);
  // 读取当前快照只续期，不增加版本号，避免前端每次轮询都重画界面。
  const again = registry.current('local');
  assert.equal(again?.version, done?.version);
});

test('dismiss aborts recognition and drops late parse and generation results', async () => {
  const registry = new PhotoImportRegistry();
  const parseGate = deferred();
  const generationGate = deferred<Buffer>();
  const source = Buffer.from('source-image');
  const runners: PhotoImportRunners = {
    parse: async function* ({ signal }) {
      yield startEvent();
      yield candidateEvent(0, candidate());
      await parseGate.promise;
      if (signal.aborted) return;
      yield doneEvent();
    },
    generateGarment: async () => generationGate.promise,
    saveWardrobe: async () => ({ id: 'wd-1' }),
  };
  registry.start('local', { image: source, fileName: 'outfit.jpg', scope: 'permanent' }, runners);
  await flush();
  const started = registry.current('local')!;
  registry.startGarment('local', started.id, started.candidates[0]!.id);
  assert.equal(registry.current('local')?.candidates[0]!.generation.status, 'running');

  registry.dismiss('local', started.id);
  assert.equal(registry.current('local'), null);
  parseGate.resolve();
  generationGate.resolve(Buffer.from('late-result'));
  await flush();
  assert.equal(registry.current('local'), null);
  assert.equal(registry.getAsset('local', started.id, 'a2'), undefined);

  // 清除后可以开始一份新任务，迟到回调不会写进新任务。
  const next = registry.start(
    'local',
    { image: source, fileName: 'next.jpg', scope: 'permanent' },
    { ...runners, parse: immediateParse([candidate({ color: '黑色' })]) },
  );
  await flush();
  assert.equal(next.candidates.length, 0);
  assert.equal(registry.current('local')?.candidates[0]?.color, '黑色');
});

test('manual garment generation can run in parallel and stale attempts are ignored after edits', async () => {
  const registry = new PhotoImportRegistry();
  const gates = new Map<string, ReturnType<typeof deferred<Buffer>>>();
  const calls: PhotoImportGarmentInput[] = [];
  const runners = baseRunners({
    parse: immediateParse([
      candidate({ image: Buffer.from('crop-a') }),
      candidate({ subcategory: 'dress', category: 'dresses', color: '红色', image: Buffer.from('crop-b') }),
    ]),
    generateGarment: async (input) => {
      calls.push(input);
      const gate = deferred<Buffer>();
      gates.set(`${input.color}:${input.subcategory}`, gate);
      return gate.promise;
    },
  });
  registry.start('local', { image: Buffer.from('source'), fileName: 'outfit.jpg', scope: 'permanent' }, runners);
  await flush();
  const job = registry.current('local')!;
  const [first, second] = job.candidates;
  assert.ok(first && second);

  // 两件都手动触发后同时处于 running；未触发的不会被自动生成。
  registry.startGarment('local', job.id, first.id);
  registry.startGarment('local', job.id, second.id);
  await flush();
  assert.equal(gates.size, 2);
  assert.equal(registry.current('local')?.candidates.filter((item) => item.generation.status === 'running').length, 2);
  assert.throws(
    () => registry.startGarment('local', job.id, first.id),
    (error: unknown) => error instanceof PhotoImportJobError && error.status === 409,
  );

  gates.get('白色:tshirt')!.resolve(Buffer.from('generated-a'));
  await flush();
  const afterFirst = registry.current('local')!;
  assert.equal(afterFirst.candidates[0]!.generation.status, 'succeeded');
  const generatedUrl = afterFirst.candidates[0]!.imageUrl;
  assert.notEqual(generatedUrl, first.imageUrl);
  assert.equal(afterFirst.candidates[1]!.generation.status, 'running');

  // 生成中改品类会作废旧尝试，并切回原始裁剪图；迟到结果不覆盖。
  const oldFirst = afterFirst.candidates[0]!;
  registry.startGarment('local', job.id, oldFirst.id);
  await flush();
  const stale = gates.get('白色:tshirt')!;
  const edited = registry.updateCandidate('local', job.id, oldFirst.id, { subcategory: 'shirt', expectedRevision: oldFirst.revision });
  const editedCandidate = edited.candidates.find((item) => item.id === oldFirst.id)!;
  assert.equal(editedCandidate.subcategory, 'shirt');
  assert.equal(editedCandidate.generation.status, 'idle');
  assert.equal(editedCandidate.imageUrl, first.imageUrl);
  stale.resolve(Buffer.from('late-generated-a'));
  await flush();
  const afterStale = registry.current('local')!;
  assert.equal(afterStale.candidates[0]!.generation.status, 'idle');
  assert.equal(afterStale.candidates[0]!.imageUrl, first.imageUrl);
  assert.equal(afterStale.candidates[1]!.generation.status, 'running');

  gates.get('红色:dress')!.resolve(Buffer.from('generated-b'));
  await flush();
  assert.equal(registry.current('local')!.candidates[1]!.generation.status, 'succeeded');

  // 失败或输入修改会丢弃旧结果，但失败只记在当前候选。
  registry.startGarment('local', job.id, afterStale.candidates[0]!.id);
  await flush();
  gates.get('白色:shirt')!.reject(new Error('relay boom'));
  await flush();
  const failed = registry.current('local')!.candidates[0]!;
  assert.equal(failed.generation.status, 'failed');
  assert.match(failed.generation.error ?? '', /relay boom/);
  assert.equal(registry.current('local')!.candidates[1]!.generation.status, 'succeeded');

  // 修订号不一致的修改被拒绝。
  assert.throws(
    () => registry.updateCandidate('local', job.id, first.id, { color: '蓝色', expectedRevision: 0 }),
    (error: unknown) => error instanceof PhotoImportJobError && error.status === 409,
  );
  assert.equal(calls.length, 4);
});

test('save queue serializes wardrobe writes, deduplicates, and allows retry after failure', async () => {
  const registry = new PhotoImportRegistry();
  const saveGates: Array<ReturnType<typeof deferred<{ id: string }>>> = [];
  const savedInputs: PhotoImportWardrobeInput[] = [];
  const runners = baseRunners({
    parse: immediateParse([
      candidate({ image: Buffer.from('crop-a') }),
      candidate({ subcategory: 'dress', category: 'dresses', color: '红色', image: Buffer.from('crop-b') }),
    ]),
    saveWardrobe: async (input) => {
      savedInputs.push(input);
      const gate = deferred<{ id: string }>();
      saveGates.push(gate);
      return gate.promise;
    },
  });
  registry.start('local', { image: Buffer.from('source'), fileName: 'outfit.jpg', scope: 'temporary' }, runners);
  await flush();
  const job = registry.current('local')!;
  const [first, second] = job.candidates;
  assert.ok(first && second);

  registry.saveCandidate('local', job.id, first.id);
  registry.saveCandidate('local', job.id, second.id);
  assert.equal(registry.current('local')?.candidates.every((item) => item.save.status === 'queued'), true);
  await flush();
  assert.equal(savedInputs.length, 1);
  assert.equal(savedInputs[0]!.scope, 'temporary');
  assert.deepEqual(savedInputs[0]!.image, Buffer.from('crop-a'));
  assert.equal(registry.current('local')?.candidates[0]!.save.status, 'saving');
  assert.equal(registry.current('local')?.candidates[1]!.save.status, 'queued');
  assert.throws(
    () => registry.dismiss('local', job.id),
    (error: unknown) => error instanceof PhotoImportJobError && error.status === 409,
  );

  // 保存中的候选冻结编辑与再次生成。
  assert.throws(
    () => registry.updateCandidate('local', job.id, first.id, { color: '蓝色' }),
    (error: unknown) => error instanceof PhotoImportJobError && error.status === 409,
  );
  assert.throws(
    () => registry.startGarment('local', job.id, first.id),
    (error: unknown) => error instanceof PhotoImportJobError && error.status === 409,
  );

  saveGates[0]!.resolve({ id: 'wd-a' });
  await flush();
  assert.equal(savedInputs.length, 2);
  assert.equal(registry.current('local')?.candidates[0]!.save.status, 'saved');
  assert.equal(registry.current('local')?.candidates[0]!.save.wardrobeId, 'wd-a');
  assert.equal(registry.current('local')?.candidates[1]!.save.status, 'saving');

  // 重复请求已加入的候选不会重复写衣柜。
  registry.saveCandidate('local', job.id, first.id);
  saveGates[1]!.reject(new Error('衣柜写入失败'));
  await flush();
  assert.equal(savedInputs.length, 2);
  assert.equal(registry.current('local')?.candidates[1]!.save.status, 'failed');
  assert.match(registry.current('local')?.candidates[1]!.save.error ?? '', /衣柜写入失败/);

  // 失败后可重试；完成后才允许清空任务。
  registry.saveCandidate('local', job.id, second.id);
  await flush();
  assert.equal(savedInputs.length, 3);
  saveGates[2]!.resolve({ id: 'wd-b' });
  await flush();
  assert.equal(registry.current('local')?.candidates[1]!.save.status, 'saved');
  registry.dismiss('local', job.id);
  assert.equal(registry.current('local'), null);
});

test('active jobs never expire; idle jobs expire after retention and assets become unavailable', async () => {
  let now = 1_000_000;
  const registry = new PhotoImportRegistry({ now: () => now });
  const gate = deferred();
  const runners = baseRunners({
    parse: async function* () {
      yield startEvent();
      yield candidateEvent(0, candidate());
      await gate.promise;
      yield doneEvent();
    },
  });
  const started = registry.start('local', { image: Buffer.from('source'), fileName: 'outfit.jpg', scope: 'permanent' }, runners);
  await flush();
  now += PHOTO_IMPORT_JOB_RETENTION_MS + 1;
  assert.ok(registry.current('local'), '进行中的任务不会过期');
  gate.resolve();
  await flush();
  now += PHOTO_IMPORT_JOB_RETENTION_MS - 1;
  assert.ok(registry.current('local'), '完成后未到保留期仍可查看');
  now += PHOTO_IMPORT_JOB_RETENTION_MS + 1;
  assert.equal(registry.current('local'), null);
  assert.equal(registry.getAsset('local', started.id, started.sourceUrl.split('/').pop()!), undefined);
});

test('jobs and assets are isolated per owner', async () => {
  const registry = new PhotoImportRegistry();
  const a = registry.start(
    'user:1',
    { image: Buffer.from('source-a'), fileName: 'a.jpg', scope: 'permanent' },
    baseRunners({ parse: immediateParse([candidate({ image: Buffer.from('crop-a') })]) }),
  );
  const b = registry.start(
    'user:2',
    { image: Buffer.from('source-b'), fileName: 'b.jpg', scope: 'permanent' },
    baseRunners({ parse: immediateParse([candidate({ image: Buffer.from('crop-b') })]) }),
  );
  await flush();
  const assetId = a.sourceUrl.split('/').pop()!;
  assert.equal(registry.getAsset('user:2', a.id, assetId), undefined);
  assert.deepEqual(registry.getAsset('user:1', a.id, assetId)?.bytes, Buffer.from('source-a'));
  assert.notEqual(a.id, b.id);
  registry.dismiss('user:1', a.id);
  assert.ok(registry.current('user:2'));
});
test('costume candidates keep legsBare in snapshots and pass it to garment generation', async () => {
  const registry = new PhotoImportRegistry();
  const inputs: PhotoImportGarmentInput[] = [];
  const job = registry.start(
    'local',
    { image: Buffer.from('source'), fileName: 'cosplay.jpg', scope: 'permanent' },
    baseRunners({
      parse: immediateParse([
        candidate({ subcategory: 'costume', category: 'costume', color: '白色', legsBare: true }),
        candidate({ subcategory: 'tshirt', category: 'tops', color: '黑色', image: Buffer.from('crop-b') }),
      ]),
      generateGarment: async (input) => {
        inputs.push(input);
        return Buffer.from('generated');
      },
    }),
  );
  await flush();
  const current = registry.current('local')!;
  assert.equal(current.candidates[0]!.legsBare, true);
  assert.equal(current.candidates[1]!.legsBare, undefined);

  registry.startGarment('local', job.id, current.candidates[0]!.id);
  await flush();
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]!.subcategory, 'costume');
  assert.equal(inputs[0]!.legsBare, true);

  registry.startGarment('local', job.id, current.candidates[1]!.id);
  await flush();
  assert.equal(inputs.length, 2);
  assert.equal('legsBare' in inputs[1]!, false);
});
