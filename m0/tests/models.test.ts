import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ModelStore, ModelError, MAX_IMPORTED_POSES_PER_MODEL, normalizeModelGender, normalizeModelName } from '../src/models.ts';
import { findPosePreset, IMPORTED_POSE_PRESET_ID, makeCustomPosePreset, POSE_PRESETS } from '../src/model-presets.ts';
import { cropFaceDetail, faceDetailBoxFromHeadBox, normalizeFaceDetailBox } from '../src/image-prep.ts';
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

test('imported poses are stored as plain photos without touching the source', async () => {
  const { dir, store } = tempStore();
  try {
    const model = await store.add({ name: '导入测试' }, await tinyJpeg());
    const sourceBefore = readFileSync(store.resolveReference(model.id)!);

    const first = await store.addImportedPose(model.id, await tinyJpeg());
    assert.equal(first.presetId, 'imported');
    assert.equal(first.label, '导入照片 1');
    assert.equal(first.source, false);
    assert.equal(first.generated, false);
    assert.equal(first.customPrompt, undefined);
    assert.ok(store.resolveImage(model.id, first.id));
    assert.equal(store.get(model.id)?.sourcePoseId, model.sourcePoseId);
    assert.deepEqual(readFileSync(store.resolveReference(model.id)!), sourceBefore);
    assert.equal(store.hasPreset(model.id, 'side-45'), false);

    const second = await store.addImportedPose(model.id, await tinyJpeg());
    assert.notEqual(second.id, first.id);
    assert.equal(second.label, '导入照片 2');

    // 导入不占用预设：之后照常生成预设。
    const side = store.addGeneratedPose(model.id, 'side-45', await tinyJpeg());
    assert.equal(side.presetId, 'side-45');

    // 删掉中间的导入图，再导入仍是最大编号 + 1，不重名。
    assert.equal(store.removePose(model.id, first.id), true);
    assert.equal(store.resolveImage(model.id, first.id), undefined);
    assert.ok(store.resolveImage(model.id, model.sourcePoseId));
    const third = await store.addImportedPose(model.id, await tinyJpeg());
    assert.equal(third.label, '导入照片 3');

    const reloaded = new ModelStore(dir, ASSETS, null);
    const poses = reloaded.get(model.id)?.poses ?? [];
    assert.equal(poses.filter((pose) => pose.presetId === 'imported').length, 2);
    assert.ok(poses.some((pose) => pose.id === third.id && pose.generated === false && pose.source === false));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imported poses reject bad input, builtin models and enforce the quota', async () => {
  const { dir, store } = tempStore();
  try {
    const model = await store.add({ name: '配额测试' }, await tinyJpeg());
    await assert.rejects(
      () => store.addImportedPose('md-missing', Buffer.from([1])),
      (error: unknown) => error instanceof ModelError && error.status === 404,
    );
    await assert.rejects(
      () => store.addImportedPose('modelFemale', Buffer.from([1])),
      (error: unknown) => error instanceof ModelError && error.status === 409,
    );
    await assert.rejects(() => store.addImportedPose(model.id, Buffer.alloc(0)), /照片/);
    await assert.rejects(() => store.addImportedPose(model.id, Buffer.from('not an image')), /不是可识别的图片/);
    assert.equal(store.get(model.id)?.poses.length, 1);

    for (let index = 0; index < MAX_IMPORTED_POSES_PER_MODEL; index += 1) {
      await store.addImportedPose(model.id, await tinyJpeg());
    }
    const overflow = await tinyJpeg();
    await assert.rejects(
      () => store.addImportedPose(model.id, overflow),
      (error: unknown) => error instanceof ModelError && error.status === 409 && /20/.test(error.message),
    );
    const first = store.get(model.id)!.poses.find((pose) => pose.presetId === 'imported')!;
    assert.equal(store.removePose(model.id, first.id), true);
    await store.addImportedPose(model.id, await tinyJpeg());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imported poses only fill an empty default pose and never replace studio front', async () => {
  const { dir, store } = tempStore();
  try {
    const studio = await store.add({ name: '棚拍导入' }, await tinyJpeg(), { style: 'studio' });
    assert.equal(studio.sourcePoseId, '');
    const imported = await store.addImportedPose(studio.id, await tinyJpeg());
    assert.equal(store.get(studio.id)?.sourcePoseId, imported.id);
    const front = store.addGeneratedPose(studio.id, 'studio-front', await tinyJpeg());
    assert.equal(store.get(studio.id)?.sourcePoseId, front.id);
    await store.addImportedPose(studio.id, await tinyJpeg());
    assert.equal(store.get(studio.id)?.sourcePoseId, front.id);
    assert.ok(store.resolveReference(studio.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('imported pose id is reserved and not an AI-generatable preset', () => {
  assert.equal(IMPORTED_POSE_PRESET_ID, 'imported');
  assert.equal(findPosePreset(IMPORTED_POSE_PRESET_ID), undefined);
  assert.equal(POSE_PRESETS.some((preset) => preset.id === IMPORTED_POSE_PRESET_ID), false);
});

test('face detail crops follow the chosen normalized box and detect bad boxes', async () => {
  const input = await sharp({
    create: { width: 400, height: 600, channels: 3, background: '#ffffff' },
  })
    .composite([
      {
        input: { create: { width: 80, height: 100, channels: 3, background: '#ff0000' } },
        left: 250,
        top: 400,
      },
    ])
    .jpeg()
    .toBuffer();

  assert.deepEqual(normalizeFaceDetailBox([600, 650, 850, 850]), [600, 650, 850, 850]);
  assert.equal(normalizeFaceDetailBox([600, 650, 600, 850]), undefined);
  assert.equal(normalizeFaceDetailBox([-1, 0, 100, 100]), undefined);
  assert.equal(normalizeFaceDetailBox([0, 0, 1001, 100]), undefined);
  assert.equal(normalizeFaceDetailBox([0, 0, 5, 5]), undefined);

  const cropped = await cropFaceDetail(input, [600, 650, 850, 850]);
  const meta = await sharp(cropped).metadata();
  assert.equal(meta.width, 100);
  assert.equal(meta.height, 120);
  const stats = await sharp(cropped).stats();
  assert.ok(stats.channels[0]!.mean > 200, 'crop should contain the red head-area rectangle');
  assert.ok(stats.channels[1]!.mean < 120);

  const expanded = faceDetailBoxFromHeadBox([600, 250, 700, 360], 400, 600);
  assert.ok(expanded);
  assert.ok(expanded[0] < 600 && expanded[1] < 250 && expanded[2] > 700 && expanded[3] > 360);
  assert.ok(expanded[0] >= 0 && expanded[1] >= 0 && expanded[2] <= 1000 && expanded[3] <= 1000);
});

test('saved face detail survives reloads and is removed with the model', async () => {
  const { dir, store } = tempStore();
  try {
    const model = await store.add({ name: '面部细节' }, await tinyJpeg());
    assert.equal(store.hasSourceFaceDetail(model.id), false);
    assert.equal(store.resolveSourceFaceDetail(model.id), undefined);

    await store.saveSourceFaceDetail(model.id, [250, 100, 750, 600]);
    const saved = store.getSourceFaceDetail(model.id);
    assert.ok(saved);
    assert.deepEqual(saved.box, [250, 100, 750, 600]);
    assert.equal(store.hasSourceFaceDetail(model.id), true);
    assert.ok(existsSync(saved.file));
    const before = readFileSync(saved.file);

    const reloaded = new ModelStore(dir, ASSETS, null);
    assert.equal(reloaded.hasSourceFaceDetail(model.id), true);
    assert.deepEqual(reloaded.getSourceFaceDetail(model.id)?.box, [250, 100, 750, 600]);

    await assert.rejects(() => store.saveSourceFaceDetail(model.id, [100, 100, 100, 200]), /面部/);
    assert.deepEqual(readFileSync(saved.file), before);
    await assert.rejects(() => store.saveSourceFaceDetail('modelFemale', [100, 100, 500, 500]), /内置/);
    await assert.rejects(() => store.saveSourceFaceDetail('missing', [100, 100, 500, 500]), /找不到/);

    store.remove(model.id);
    assert.equal(existsSync(saved.file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('builtin models carry gender and custom models persist an editable gender', async () => {
  const { dir, store } = tempStore();
  try {
    assert.equal(store.get('modelFemale')!.gender, 'female');
    assert.equal(store.get('modelMale')!.gender, 'male');

    const detected = await store.add({ name: '自动识别' }, await tinyJpeg(), { gender: 'male' });
    assert.equal(detected.gender, 'male');
    const unset = await store.add({ name: '未设置' }, await tinyJpeg());
    assert.equal(unset.gender, undefined);
    const invalidImage = await tinyJpeg();
    await assert.rejects(
      () => store.add({ name: '非法性别' }, invalidImage, { gender: 'other' }),
      /性别/,
    );

    // 重新加载后性别仍在。
    const reloaded = new ModelStore(dir, ASSETS, null);
    assert.equal(reloaded.get(detected.id)!.gender, 'male');
    assert.equal(reloaded.get(unset.id)!.gender, undefined);

    // 后续修改：设置、修改、清除；内置与不存在的模特拒绝。
    assert.equal(store.setGender(unset.id, 'female').gender, 'female');
    assert.equal(new ModelStore(dir, ASSETS, null).get(unset.id)!.gender, 'female');
    assert.equal(store.setGender(unset.id, 'male').gender, 'male');
    assert.equal(store.setGender(unset.id, 'unknown').gender, undefined);
    assert.equal(new ModelStore(dir, ASSETS, null).get(unset.id)!.gender, undefined);
    assert.throws(() => store.setGender(unset.id, 'other'), /性别/);
    assert.throws(() => store.setGender('modelMale', 'female'), /内置/);
    assert.throws(() => store.setGender('missing', 'male'), /找不到/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy custom models drop unknown gender values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-models-gender-legacy-'));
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
        gender: 'robot',
        sourcePoseId: 'source',
        poses: [
          { id: 'source', presetId: 'source', label: '原图', file: sourceFile, source: true, generated: false },
        ],
      },
      {
        id: 'md-male',
        name: '旧男模特',
        builtin: false,
        gender: 'male',
        sourcePoseId: 'source',
        poses: [
          { id: 'source', presetId: 'source', label: '原图', file: sourceFile, source: true, generated: false },
        ],
      },
    ]));

    const store = new ModelStore(dir, ASSETS, null);
    assert.equal(store.get('md-old')!.gender, undefined);
    assert.equal(store.get('md-male')!.gender, 'male');
    assert.equal(normalizeModelGender(' Female '), 'female');
    assert.equal(normalizeModelGender(''), undefined);
    assert.equal(normalizeModelGender(null), undefined);
    assert.equal(normalizeModelGender('auto'), undefined);
    assert.throws(() => normalizeModelGender('robot'), /性别/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
