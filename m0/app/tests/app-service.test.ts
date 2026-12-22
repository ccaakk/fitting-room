import test from 'node:test';
import assert from 'node:assert/strict';
import { FittingRoomService } from '../src/services/app-service.ts';
import type { FileStore } from '../src/ports/files.ts';
import type { ImageProcessor, NormalizedImage } from '../src/ports/images.ts';
import type { KeyStatus, RelayDownloadResult, RelayHttpResult, RelayTransport } from '../src/ports/relay.ts';
import type { AttemptRecord } from '../src/types.ts';
import { bytesToBase64 } from '../src/util.ts';

class MapFiles implements FileStore {
  texts = new Map<string, string>();
  blobs = new Map<string, Uint8Array>();

  async readText(path: string) { return this.texts.get(path) ?? null; }
  async writeText(path: string, text: string) { this.texts.set(path, text); }
  async writeBytes(path: string, bytes: Uint8Array) { this.blobs.set(path, bytes); }
  async readBase64(path: string) { const b = this.blobs.get(path); return b ? bytesToBase64(b) : null; }
  async deleteFile(path: string) { this.texts.delete(path); this.blobs.delete(path); }
  async deleteDirectory(prefix: string) {
    for (const key of [...this.texts.keys()]) if (key.startsWith(`${prefix}/`)) this.texts.delete(key);
    for (const key of [...this.blobs.keys()]) if (key.startsWith(`${prefix}/`)) this.blobs.delete(key);
  }
  async exists(path: string) { return this.texts.has(path) || this.blobs.has(path); }
  async list(prefix: string) {
    return [...this.texts.keys(), ...this.blobs.keys()].filter((key) => key.startsWith(`${prefix}/`));
  }
  displayUrl(path: string) { return `mem://${path}`; }
  async fileUri(path: string) { return `file:///data/${path}`; }
}

class FakeImages implements ImageProcessor {
  async normalizeDataUrl(dataUrl: string): Promise<NormalizedImage> {
    return { bytes: new Uint8Array([1, 2, 3]), dataUrl, width: 10, height: 10, mime: 'image/jpeg' };
  }
}

class ScriptedRelay implements RelayTransport {
  key = '';
  submitCalls = 0;
  statusCalls = 0;
  downloads = 0;
  submitError: Error | undefined;
  submitStatus = 200;
  finalBody = JSON.stringify({
    code: 200,
    data: { state: 'success', is_final: true, result_url: 'https://cdn.example.com/result.jpg', cost: 0.05 },
  });
  pendingPolls = 0;

  constructor(private readonly files: MapFiles) {}

  async keyStatus(): Promise<KeyStatus> {
    return { keyConfigured: Boolean(this.key), keyHint: this.key ? `尾号 ${this.key.slice(-4)}` : undefined };
  }
  async setKey(key: string): Promise<KeyStatus> {
    this.key = key;
    return this.keyStatus();
  }
  async clearKey(): Promise<void> { this.key = ''; }

  async submit(): Promise<RelayHttpResult> {
    this.submitCalls += 1;
    if (this.submitError) throw this.submitError;
    if (this.submitStatus !== 200) return { ok: false, status: this.submitStatus, bodyText: '{"error":"bad"}' };
    return { ok: true, status: 200, bodyText: JSON.stringify({ code: 200, data: { task_id: `task-${this.submitCalls}` } }) };
  }

  async status(): Promise<RelayHttpResult> {
    this.statusCalls += 1;
    if (this.pendingPolls > 0) {
      this.pendingPolls -= 1;
      return { ok: true, status: 200, bodyText: JSON.stringify({ data: { state: 'running', is_final: false } }) };
    }
    return { ok: true, status: 200, bodyText: this.finalBody };
  }

  async download(input: { dest: string }): Promise<RelayDownloadResult> {
    this.downloads += 1;
    await this.files.writeBytes(input.dest, new Uint8Array([9, 8, 7]));
    return { ok: true, status: 200, path: input.dest, contentType: 'image/jpeg', bytes: 3 };
  }
}

function setup(options: { pollTimeoutMs?: number; pendingPolls?: number } = {}) {
  const files = new MapFiles();
  const relay = new ScriptedRelay(files);
  relay.pendingPolls = options.pendingPolls ?? 0;
  const service = new FittingRoomService(files, relay, new FakeImages(), {
    pollIntervalMs: 5,
    pollTimeoutMs: options.pollTimeoutMs ?? 500,
  });
  return { files, relay, service };
}

const baseTryon = {
  personId: 'modelFemale',
  poseId: 'front',
  garmentIds: ['topTee'],
  wardrobeIds: [],
};

test('bootstrap lists built-in models, garments and starts with zero spend', async () => {
  const { service } = setup();
  const data = await service.bootstrap();
  assert.equal(data.catalog.models.length, 2);
  assert.equal(data.catalog.garments.length, 4);
  assert.equal(data.catalog.models[0]!.poses[0]!.mediaUrl, './fixtures/models/female-front.jpg');
  assert.equal(data.budget.reservedCny, 0);
  assert.equal(data.relay.keyConfigured, false);
  assert.equal(data.relay.baseUrl, 'https://api.lk888.ai');
});

test('API key is kept out of storage and settings reject plain HTTP', async () => {
  const { files, service } = setup();
  await service.saveRelaySettings({ apiKey: 'sk-super-secret-9876', baseUrl: 'https://relay.example.com/v1/media/generate' });
  for (const text of files.texts.values()) assert.ok(!text.includes('sk-super-secret-9876'));
  const relay = await service.relayView();
  assert.equal(relay.keyHint, '尾号 9876');
  assert.equal(relay.baseUrl, 'https://relay.example.com');

  await assert.rejects(() => service.saveRelaySettings({ baseUrl: 'http://relay.example.com' }), /https/);
  await service.resetRelaySettings();
  const after = await service.relayView();
  assert.equal(after.keyConfigured, true);
  assert.equal(after.baseUrl, 'https://api.lk888.ai');
});

test('try-on succeeds, records history once and counts the estimate once', async () => {
  const { files, relay, service } = setup();
  await relay.setKey('sk-test-1234');
  const data = await service.tryon(baseTryon);
  assert.equal(data.record.status, 'succeeded');
  assert.equal(data.budget.reservedCny, 0.05);
  assert.ok(data.resultUrl?.startsWith('mem://media/results/'));
  assert.equal(relay.submitCalls, 1);
  assert.equal(relay.statusCalls, 1);
  assert.equal(relay.downloads, 1);
  const attempts = await files.list('attempts');
  assert.equal(attempts.length, 1);
  const history = await service.historyAndBudget();
  assert.equal(history.history.length, 1);
  assert.equal(history.history[0]!.status, 'succeeded');
});

test('lost submit response is unknown and never auto-retried', async () => {
  const { service, relay } = setup();
  await relay.setKey('sk-test-1234');
  relay.submitError = new Error('socket closed');
  const data = await service.tryon(baseTryon);
  assert.equal(data.record.status, 'unknown');
  assert.equal(data.budget.reservedCny, 0.05);
  assert.equal(relay.submitCalls, 1);
  assert.match(data.record.error ?? '', /可能已计费/);
});

test('resume polls a persisted task and finalizes a single result', async () => {
  const { files, relay, service } = setup();
  await relay.setKey('sk-test-1234');
  const attempt: AttemptRecord = {
    id: 'run-seeded',
    kind: 'tryon',
    title: '试衣 · 白色 T 恤',
    mode: 'single',
    status: 'polling',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    durationMs: 0,
    estimateCny: 0.05,
    costRecorded: true,
    providerTaskId: 'task-seeded',
    baseUrl: 'https://api.lk888.ai',
    model: 'tt-image-2.5',
  };
  await files.writeText('attempts/run-seeded.json', JSON.stringify(attempt));
  const count = await service.resumePending();
  assert.equal(count, 1);
  await waitFor(async () => {
    const text = await files.readText('attempts/run-seeded.json');
    return Boolean(text && (JSON.parse(text) as AttemptRecord).status === 'succeeded');
  });
  const saved = JSON.parse((await files.readText('attempts/run-seeded.json'))!) as AttemptRecord;
  assert.equal(saved.resultFile, 'media/results/run-seeded.jpg');
  assert.equal(relay.submitCalls, 0, 'resume must not resubmit paid work');
  assert.equal(relay.downloads, 1);
});

test('timeout becomes unknown, not a retryable failure', async () => {
  const { service, relay } = setup({ pollTimeoutMs: 20, pendingPolls: 1000 });
  await relay.setKey('sk-test-1234');
  const data = await service.tryon(baseTryon);
  assert.equal(data.record.status, 'unknown');
  assert.equal(relay.submitCalls, 1);
  assert.equal(relay.downloads, 0);
});

test('pose generation attaches one pose and never duplicates it', async () => {
  const { files, relay, service } = setup();
  await relay.setKey('sk-test-1234');
  const imported = await service.importModel({
    name: '我的模特',
    dataUrl: 'data:image/jpeg;base64,AA==',
    studio: true,
  });
  assert.equal(imported.model.poses.length, 0);
  const generated = await service.generatePose(imported.model.id, 'studio-front');
  assert.equal(generated.pose.presetId, 'studio-front');
  assert.equal(generated.sourcePoseId, generated.pose.id);
  assert.equal(generated.budget.reservedCny, 0.05);
  const saved = JSON.parse((await files.readText('models.json'))!) as Array<{ poses: unknown[] }>;
  assert.equal(saved[0]!.poses.length, 1);
  await service.resumePending();
  const again = JSON.parse((await files.readText('models.json'))!) as Array<{ poses: unknown[] }>;
  assert.equal(again[0]!.poses.length, 1);
});

test('wardrobe add, update and batch delete keep files and metadata together', async () => {
  const { files, service } = setup();
  const added = await service.addWardrobe({
    subcategory: 'tshirt',
    brand: 'UNIQLO',
    color: '黑色',
    images: { front: 'data:image/jpeg;base64,AA==', details: ['data:image/jpeg;base64,AA=='] },
  });
  const id = added.item.id;
  assert.equal(added.item.category, 'tops');
  assert.equal(added.item.name, 'UNIQLO');
  assert.ok(added.item.images.front?.startsWith('mem://'));
  const updated = await service.updateWardrobe(id, { subcategory: 'dress', color: '藏青' });
  assert.equal(updated.item.category, 'dresses');
  assert.equal(updated.item.color, '藏青');
  const deleted = await service.batchDeleteWardrobe([id, 'wd-missing']);
  assert.deepEqual(deleted.deleted, [id]);
  assert.deepEqual(deleted.missing, ['wd-missing']);
  assert.equal((await files.list('media/wardrobe')).length, 0);
});

test('bootstrap clears unreferenced media and stale uploads but keeps active and referenced files', async () => {
  const { files, service } = setup();
  const keptWardrobe = await service.addWardrobe({
    subcategory: 'tshirt',
    brand: 'KEEP',
    images: { front: 'data:image/jpeg;base64,AA==' },
  });
  const keptPath = (await files.list('media/wardrobe'))[0]!;
  const imported = await service.importModel({ name: '保留', dataUrl: 'data:image/jpeg;base64,AA==' });
  const keptModel = `media/models/${imported.model.id}/source.jpg`;
  await files.writeBytes(keptModel, new Uint8Array([1]));
  await files.writeBytes('media/uploads/stale.jpg', new Uint8Array([1]));
  await files.writeBytes('media/results/orphan.jpg', new Uint8Array([1]));
  await files.writeBytes('media/results/run-active.img.part-1', new Uint8Array([1]));
  await files.writeBytes('media/models/md-deleted/source.jpg', new Uint8Array([1]));
  await files.writeBytes('media/wardrobe/wd-deleted/front.jpg', new Uint8Array([1]));
  await files.writeText('attempts/run-active.json', JSON.stringify({
    id: 'run-active', kind: 'tryon', title: '进行中', mode: 'single', status: 'polling',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), startedAtMs: Date.now(),
    durationMs: 0, estimateCny: 0.05, costRecorded: true, providerTaskId: 'task-active',
    baseUrl: 'https://api.lk888.ai', model: 'tt-image-2.5',
  }));
  await files.writeText('attempts/run-done.json', JSON.stringify({
    id: 'run-done', kind: 'tryon', title: '完成', mode: 'single', status: 'succeeded',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), startedAtMs: Date.now(),
    durationMs: 10, estimateCny: 0.05, costRecorded: true, providerTaskId: 'task-done',
    baseUrl: 'https://api.lk888.ai', model: 'tt-image-2.5', resultFile: 'media/results/run-done.jpg',
  }));
  await files.writeBytes('media/results/run-done.jpg', new Uint8Array([1]));
  await service.bootstrap();
  assert.equal(await files.exists('media/uploads/stale.jpg'), false);
  assert.equal(await files.exists('media/results/orphan.jpg'), false);
  assert.equal(await files.exists('media/models/md-deleted/source.jpg'), false);
  assert.equal(await files.exists('media/wardrobe/wd-deleted/front.jpg'), false);
  assert.equal(await files.exists('media/results/run-active.img.part-1'), true);
  assert.equal(await files.exists('media/results/run-done.jpg'), true);
  assert.equal(await files.exists(keptModel), true);
  assert.equal(await files.exists(keptPath), true);
  assert.ok(keptWardrobe.item.name.includes('KEEP'));
});

async function waitFor(check: () => Promise<boolean>, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('waitFor timeout');
}
