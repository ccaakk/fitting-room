import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { openDb } from '../src/db.ts';
import { ModelStore } from '../src/models.ts';
import { createUserModelStore, createUserWardrobeStore, userPaths } from '../src/user-data.ts';
import { createUserWithPassword } from '../src/users.ts';
import { WardrobeStore } from '../src/wardrobe.ts';

async function tinyJpeg(color = '#ff0000'): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).jpeg().toBuffer();
}

async function setup(): Promise<{
  dir: string;
  db: ReturnType<typeof openDb>;
  alice: number;
  bob: number;
  cleanup: () => void;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-store-db-'));
  const db = openDb(join(dir, 'test.sqlite'));
  const alice = (await createUserWithPassword(db, { username: 'alice', password: 'secret-password' })).id;
  const bob = (await createUserWithPassword(db, { username: 'bob', password: 'secret-password' })).id;
  return {
    dir,
    db,
    alice,
    bob,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('userPaths lays out per-user directories under DATA_DIR/users/<id>', () => {
  const paths = userPaths('/data', 7);
  assert.equal(paths.modelsDir, join('/data', 'users', '7', 'models'));
  assert.equal(paths.wardrobeDir, join('/data', 'users', '7', 'wardrobe'));
  assert.equal(paths.runsDir, join('/data', 'users', '7', 'runs'));
  assert.equal(paths.uploadsDir, join('/data', 'users', '7', 'runs', 'uploads'));
});

test('models persist to the database per user and isolate users', async () => {
  const ctx = await setup();
  try {
    const aliceModels = createUserModelStore(ctx.db, ctx.dir, ctx.alice, {});
    const model = await aliceModels.add({ name: '模特A' }, await tinyJpeg(), { style: 'original', gender: 'male' });
    assert.ok(model.poses[0]?.file.startsWith(userPaths(ctx.dir, ctx.alice).modelsDir));

    // 新实例从数据库读回同一份数据（含性别）。
    const reloaded = createUserModelStore(ctx.db, ctx.dir, ctx.alice, {});
    assert.equal(reloaded.get(model.id)?.name, '模特A');
    assert.equal(reloaded.get(model.id)?.gender, 'male');
    reloaded.setGender(model.id, 'female');
    assert.equal(createUserModelStore(ctx.db, ctx.dir, ctx.alice, {}).get(model.id)?.gender, 'female');
    reloaded.setGender(model.id, '');
    assert.equal(createUserModelStore(ctx.db, ctx.dir, ctx.alice, {}).get(model.id)?.gender, undefined);
    const pose = reloaded.addGeneratedPose(model.id, 'hand-hip', await tinyJpeg('#00ff00'));
    assert.ok(reloaded.get(model.id)?.poses.some((item) => item.id === pose.id));

    // 另一个用户看不到、也读不到图片。
    const bobModels = createUserModelStore(ctx.db, ctx.dir, ctx.bob, {});
    assert.equal(bobModels.list().length, 0);
    assert.equal(bobModels.get(model.id), undefined);
    assert.equal(bobModels.resolveImage(model.id, 'source'), undefined);

    // 删姿势、删模特都落到数据库。
    assert.equal(reloaded.removePose(model.id, pose.id), true);
    assert.equal(createUserModelStore(ctx.db, ctx.dir, ctx.alice, {}).get(model.id)?.poses.length, 1);

    assert.equal(reloaded.remove(model.id), true);
    assert.equal(createUserModelStore(ctx.db, ctx.dir, ctx.alice, {}).get(model.id), undefined);
    const rows = ctx.db.prepare('SELECT COUNT(*) AS n FROM model_poses WHERE model_id = ?').get(model.id) as { n: number };
    assert.equal(rows.n, 0);
  } finally {
    ctx.cleanup();
  }
});

test('imported poses round-trip through the database per user', async () => {
  const ctx = await setup();
  try {
    const aliceModels = createUserModelStore(ctx.db, ctx.dir, ctx.alice, {});
    const model = await aliceModels.add({ name: '导入模特' }, await tinyJpeg(), { style: 'original' });
    const imported = await aliceModels.addImportedPose(model.id, await tinyJpeg('#00ff00'));

    const reloaded = createUserModelStore(ctx.db, ctx.dir, ctx.alice, {});
    const stored = reloaded.get(model.id)?.poses.find((pose) => pose.id === imported.id);
    assert.ok(stored);
    assert.equal(stored.presetId, 'imported');
    assert.equal(stored.label, '导入照片 1');
    assert.equal(stored.generated, false);
    assert.equal(stored.source, false);
    assert.ok(reloaded.resolveImage(model.id, imported.id));

    const bobModels = createUserModelStore(ctx.db, ctx.dir, ctx.bob, {});
    assert.equal(bobModels.get(model.id), undefined);

    assert.equal(reloaded.removePose(model.id, imported.id), true);
    const afterDelete = createUserModelStore(ctx.db, ctx.dir, ctx.alice, {});
    assert.equal(afterDelete.get(model.id)?.poses.some((pose) => pose.id === imported.id), false);
  } finally {
    ctx.cleanup();
  }
});

test('wardrobe persists to the database per user and isolates users', async () => {
  const ctx = await setup();
  try {
    const aliceWardrobe = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice);
    const item = await aliceWardrobe.add(
      { subcategory: 'tshirt', brand: 'Uniqlo', color: 'black' },
      { front: await tinyJpeg(), details: [await tinyJpeg('#0000ff')] },
    );
    assert.ok(item.images.front?.startsWith(userPaths(ctx.dir, ctx.alice).wardrobeDir));

    const reloaded = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice);
    const found = reloaded.get(item.id);
    assert.equal(found?.brand, 'Uniqlo');
    assert.equal(found?.category, 'tops');
    assert.deepEqual(Object.keys(found?.images ?? {}).sort(), ['detail-1', 'front']);
    assert.ok(reloaded.resolveImage(item.id, 'front'));

    const bobWardrobe = createUserWardrobeStore(ctx.db, ctx.dir, ctx.bob);
    assert.equal(bobWardrobe.list().length, 0);
    assert.equal(bobWardrobe.get(item.id), undefined);
    assert.equal(bobWardrobe.resolveImage(item.id, 'front'), undefined);

    const updated = await reloaded.update(item.id, { subcategory: 'shirt', brand: 'Muji' }, { 'detail-1': null });
    assert.equal(updated?.brand, 'Muji');
    const afterUpdate = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice).get(item.id);
    assert.equal(afterUpdate?.subcategory, 'shirt');
    assert.equal(afterUpdate?.images['detail-1'], undefined);

    assert.equal(reloaded.remove(item.id), true);
    assert.equal(createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice).get(item.id), undefined);
  } finally {
    ctx.cleanup();
  }
});

test('temporary wardrobe expiry persists to the database', async () => {
  const ctx = await setup();
  try {
    const wardrobe = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice);
    const item = await wardrobe.add({ subcategory: 'tshirt', brand: 'Temporary' }, { front: await tinyJpeg() }, 'temporary');
    assert.ok(item.expiresAt);
    assert.equal(Date.parse(item.expiresAt!) - Date.parse(item.createdAt), 7 * 24 * 60 * 60 * 1000);

    const reloaded = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice);
    assert.equal(reloaded.get(item.id)?.expiresAt, item.expiresAt);
    assert.deepEqual(reloaded.counts(), { permanent: 0, temporary: 1 });

    const promoted = reloaded.promote(item.id);
    assert.equal(promoted?.expiresAt, undefined);
    assert.equal(createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice).get(item.id)?.expiresAt, undefined);
  } finally {
    ctx.cleanup();
  }
});

test('ModelStore and WardrobeStore without persistence keep the JSON files (local mode)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-store-json-'));
  try {
    const models = new ModelStore(join(dir, 'models'), {}, null);
    const model = await models.add({ name: '本地模特' }, await tinyJpeg(), { style: 'original' });
    assert.equal(new ModelStore(join(dir, 'models'), {}, null).get(model.id)?.name, '本地模特');

    const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
    const item = await wardrobe.add({ subcategory: 'tshirt' }, { front: await tinyJpeg() });
    assert.equal(new WardrobeStore(join(dir, 'wardrobe')).get(item.id)?.id, item.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wardrobe variants persist round-trip through the database', async () => {
  const ctx = await setup();
  try {
    const wardrobe = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice);
    const created = await wardrobe.add(
      { subcategory: 'tshirt', brand: 'Uniqlo', color: 'black' },
      { front: await tinyJpeg() },
    );
    const added = await wardrobe.addVariant(
      created.id,
      { color: 'white', pattern: 'striped' },
      { front: await tinyJpeg('#ffffff'), details: [await tinyJpeg('#0000ff')] },
    );
    assert.equal(added?.variants.length, 2);

    const reloaded = createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice).get(created.id);
    assert.deepEqual(reloaded?.variants.map((variant) => variant.color), ['black', 'white']);
    assert.equal(reloaded?.variants[1]?.pattern, 'striped');
    const variantId = reloaded!.variants[1]!.id;
    assert.ok(createUserWardrobeStore(ctx.db, ctx.dir, ctx.alice).resolveImage(created.id, 'front', variantId));
  } finally {
    ctx.cleanup();
  }
});
