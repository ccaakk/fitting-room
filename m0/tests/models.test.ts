import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ModelStore, ModelError, normalizeModelName } from '../src/models.ts';
import { makeCustomPosePreset } from '../src/model-presets.ts';
import type { AssetMap } from '../src/types.ts';

const ASSETS: AssetMap = {
  modelFemale: { file: 'fixtures/models/female-front.jpg' },
  modelMale: { file: 'fixtures/models/male-front.jpg' },
};

async function tinyJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 24, channels: 3, background: '#336699' } }).jpeg().toBuffer();
}

function tempStore(): { dir: string; store: ModelStore } {
  const dir = mkdtempSync(join(tmpdir(), 'm0-models-'));
  return { dir, store: new ModelStore(dir, ASSETS, null) };
}

test('model names are required and bounded', () => {
  assert.equal(normalizeModelName({ name: '  我自己  ' }), '我自己');
  assert.throws(() => normalizeModelName({}), /名字/);
  assert.throws(() => normalizeModelName({ name: '   ' }), /名字/);
  assert.throws(() => normalizeModelName({ name: 'x'.repeat(31) }), /30/);
  assert.throws(() => normalizeModelName('bad'), /对象/);
});

test('builtin models are read-only and expose their source pose', () => {
  const { dir, store } = tempStore();
  try {
    const models = store.list();
    assert.equal(models.length, 2);
    assert.ok(models.every((model) => model.builtin));
    const female = store.get('modelFemale')!;
    assert.equal(female.sourcePoseId, 'front');
    assert.equal(female.poses.length, 1);
    assert.ok(store.resolveImage('modelFemale', 'front'));
    assert.equal(store.resolveImage('modelFemale', 'missing'), undefined);
    assert.throws(() => store.remove('modelFemale'), /内置/);
    assert.throws(() => store.removePose('modelFemale', 'front'), /内置/);
    assert.throws(
      () => store.addGeneratedPose('modelFemale', 'side-45', Buffer.from([1, 2, 3])),
      (error: unknown) => error instanceof ModelError && error.status === 409,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custom model import persists the source pose and rejects bad images', async () => {
  const { dir, store } = tempStore();
  try {
    const image = await tinyJpeg();
    await assert.rejects(() => store.add({ name: '' }, image), /名字/);
    await assert.rejects(() => store.add({ name: '我' }, Buffer.from('not an image')), /不是可识别的图片/);
    await assert.rejects(() => store.add({ name: '我' }, Buffer.alloc(0)), /全身照/);

    const model = await store.add({ name: '我自己' }, image);
    assert.equal(model.builtin, false);
    assert.equal(model.poses.length, 1);
    assert.equal(model.poses[0]!.source, true);
    assert.equal(model.poses[0]!.label, '原图');
    const resolved = store.resolveImage(model.id, model.sourcePoseId);
    assert.ok(resolved && existsSync(resolved));
    assert.equal(store.resolveImage(model.id, 'source.jpg'), undefined);
    assert.equal(store.resolveImage(model.id, '../library.json'), undefined);

    const reloaded = new ModelStore(dir, ASSETS, null);
    assert.equal(reloaded.get(model.id)?.name, '我自己');
    assert.ok(reloaded.resolveImage(model.id, 'source'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('generated poses persist, reject duplicates, and can be deleted while source stays', async () => {
  const { dir, store } = tempStore();
  try {
    const model = await store.add({ name: '我自己' }, await tinyJpeg());
    const pose = store.addGeneratedPose(model.id, 'side-45', await tinyJpeg());
    assert.equal(pose.generated, true);
    assert.equal(pose.label, '侧身 45°');
    assert.equal(store.hasPreset(model.id, 'side-45'), true);
    assert.ok(store.resolveImage(model.id, pose.id));

    assert.throws(
      () => store.addGeneratedPose(model.id, 'side-45', Buffer.from([1])),
      (error: unknown) => error instanceof ModelError && error.status === 409,
    );
    assert.throws(() => store.addGeneratedPose(model.id, 'nope', Buffer.from([1])), /预设/);

    const reloaded = new ModelStore(dir, ASSETS, null);
    assert.equal(reloaded.get(model.id)?.poses.length, 2);

    assert.throws(() => store.removePose(model.id, model.sourcePoseId), /原始照片/);
    assert.equal(store.removePose(model.id, pose.id), true);
    assert.equal(store.hasPreset(model.id, 'side-45'), false);
    assert.equal(store.resolveImage(model.id, pose.id), undefined);
    assert.ok(store.resolveImage(model.id, model.sourcePoseId));

    assert.equal(store.remove(model.id), true);
    assert.equal(store.get(model.id), undefined);
    assert.equal(store.remove(model.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custom poses persist with full prompt and allow repeating the same description', async () => {
  const { dir, store } = tempStore();
  try {
    const model = await store.add({ name: '自定义模特' }, await tinyJpeg());
    const preset = makeCustomPosePreset('坐在高脚凳上翘二郎腿');
    const first = store.addCustomPose(model.id, preset, await tinyJpeg(), preset.prompt);
    assert.equal(first.presetId, 'custom');
    assert.equal(first.customPrompt, '坐在高脚凳上翘二郎腿');
    assert.ok(first.label.startsWith('自定义：'));
    assert.ok(store.resolveImage(model.id, first.id));

    // 同一描述允许再次生成（不去重），与内置预设不同。
    const second = store.addCustomPose(model.id, preset, await tinyJpeg(), preset.prompt);
    assert.notEqual(second.id, first.id);

    const reloaded = new ModelStore(dir, ASSETS, null);
    const poses = reloaded.get(model.id)?.poses ?? [];
    assert.equal(poses.filter((pose) => pose.presetId === 'custom').length, 2);
    assert.equal(poses.find((pose) => pose.id === first.id)?.customPrompt, '坐在高脚凳上翘二郎腿');

    // 内置模特仍然禁止本机修改。
    assert.throws(
      () => store.addCustomPose('modelFemale', preset, Buffer.from([1]), preset.prompt),
      (error: unknown) => error instanceof ModelError && error.status === 409,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preserve keywords are stored per model, trimmed and bounded', async () => {
  const { dir, store } = tempStore();
  try {
    const image = await tinyJpeg();
    const model = await store.add({ name: '保真模特' }, image, {
      style: 'studio',
      preservePrompt: '  不要改动脸型和五官；不要美颜磨皮  ',
    });
    assert.equal(model.preservePrompt, '不要改动脸型和五官；不要美颜磨皮');
    const reloaded = new ModelStore(dir, ASSETS, null);
    assert.equal(reloaded.get(model.id)?.preservePrompt, '不要改动脸型和五官；不要美颜磨皮');

    const empty = await store.add({ name: '无关键词' }, image);
    assert.equal(empty.preservePrompt, '');

    await assert.rejects(
      () => store.add({ name: '坏类型' }, image, { preservePrompt: 123 }),
      (error: unknown) => error instanceof ModelError && error.status === 400 && /文本/.test(error.message),
    );
    await assert.rejects(
      () => store.add({ name: '太长' }, image, { preservePrompt: '要'.repeat(201) }),
      /200/,
    );
    assert.equal(store.list().some((item) => item.name === '坏类型' || item.name === '太长'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('studio model keeps the uploaded photo private and picks a default generated pose', async () => {
  const { dir, store } = tempStore();
  try {
    const model = await store.add({ name: '棚拍的我' }, await tinyJpeg(), { style: 'studio' });
    assert.equal(model.style, 'studio');
    assert.equal(model.poses.length, 0);
    assert.equal(model.sourcePoseId, '');
    const reference = store.resolveReference(model.id);
    assert.ok(reference && existsSync(reference));
    assert.equal(store.resolveImage(model.id, 'source'), undefined);
    assert.equal(store.resolveImage(model.id, 'source.jpg'), undefined);

    const side = store.addGeneratedPose(model.id, 'side-45', await tinyJpeg());
    assert.equal(store.get(model.id)?.sourcePoseId, side.id);
    const front = store.addGeneratedPose(model.id, 'studio-front', await tinyJpeg());
    assert.equal(store.get(model.id)?.sourcePoseId, front.id);
    const walk = store.addGeneratedPose(model.id, 'walking', await tinyJpeg());

    assert.equal(store.removePose(model.id, front.id), true);
    assert.equal(store.get(model.id)?.sourcePoseId, side.id);
    assert.equal(store.removePose(model.id, side.id), true);
    assert.equal(store.get(model.id)?.sourcePoseId, walk.id);
    assert.equal(store.removePose(model.id, walk.id), true);
    assert.equal(store.get(model.id)?.sourcePoseId, '');
    assert.equal(store.get(model.id)?.poses.length, 0);
    assert.ok(store.resolveReference(model.id));

    const original = await store.add({ name: '原图的我' }, await tinyJpeg());
    assert.throws(
      () => store.addGeneratedPose(original.id, 'studio-front', Buffer.from([1])),
      (error: unknown) => error instanceof ModelError && error.status === 400,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy custom models migrate to original style with the source pose as reference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-models-legacy-'));
  try {
    const modelDir = join(dir, 'images', 'md-old');
    mkdirSync(modelDir, { recursive: true });
    const sourceFile = join(modelDir, 'source.jpg');
    writeFileSync(sourceFile, await tinyJpeg());
    writeFileSync(join(dir, 'library.json'), JSON.stringify([
      {
        id: 'md-old',
        name: '旧模特',
        builtin: false,
        sourcePoseId: 'source',
        poses: [
          {
            id: 'source',
            presetId: 'source',
            label: '原图',
            file: sourceFile,
            source: true,
            generated: false,
          },
        ],
      },
    ]));

    const store = new ModelStore(dir, ASSETS, null);
    const model = store.get('md-old')!;
    assert.equal(model.style, 'original');
    assert.equal(model.referenceFile, sourceFile);
    assert.equal(model.preservePrompt, '');
    assert.ok(store.resolveImage('md-old', 'source'));
    assert.ok(store.resolveReference('md-old'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('builtin pose manifest only accepts existing files inside fixtures/models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-models-manifest-'));
  try {
    const manifest = join(dir, 'poses.json');
    const outside = join(dir, 'outside.jpg');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(outside, await tinyJpeg());
    writeFileSync(manifest, JSON.stringify({
      modelFemale: [
        { presetId: 'side-45', file: outside },
        { presetId: 'walking', file: 'fixtures/models/does-not-exist.jpg' },
      ],
    }));
    const store = new ModelStore(join(dir, 'models'), ASSETS, manifest);
    const female = store.get('modelFemale')!;
    assert.deepEqual(female.poses.map((pose) => pose.id), ['front']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
