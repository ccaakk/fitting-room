import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { openDb } from '../src/db.ts';
import { dbWardrobePersistence, userPaths } from '../src/user-data.ts';
import { createUserWithPassword } from '../src/users.ts';
import { pruneExpiredTemporaryWardrobe, WardrobeStoreRegistry } from '../src/wardrobe-registry.ts';
import { WardrobeStore } from '../src/wardrobe.ts';

async function tinyJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: '#ff0000' } }).jpeg().toBuffer();
}

function makeStore(
  db: ReturnType<typeof openDb>,
  dataDir: string,
  userId: number,
  now: () => Date,
): WardrobeStore {
  return new WardrobeStore(
    userPaths(dataDir, userId).wardrobeDir,
    dbWardrobePersistence(db, userId),
    now,
  );
}

function rowExists(db: ReturnType<typeof openDb>, id: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM wardrobe_items WHERE id = ?').get(id));
}

test('expired temporary wardrobe cleanup uses live stores and handles unloaded users', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'fr-wardrobe-retention-'));
  const db = openDb(join(dataDir, 'test.sqlite'));
  try {
    const alice = (await createUserWithPassword(db, { username: 'alice', password: 'secret-password' })).id;
    const bob = (await createUserWithPassword(db, { username: 'bob', password: 'secret-password' })).id;
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const now = () => new Date(nowMs);
    const aliceStore = makeStore(db, dataDir, alice, now);
    const registry = new WardrobeStoreRegistry((userId) =>
      userId === alice ? aliceStore : makeStore(db, dataDir, userId, now),
    );
    assert.equal(registry.get(alice), aliceStore);

    const aliceExpired = await aliceStore.add({ subcategory: 'tshirt', brand: 'Old' }, { front: await tinyJpeg() }, 'temporary');
    nowMs = Date.parse('2026-01-09T00:00:00.000Z');
    const aliceFresh = await aliceStore.add({ subcategory: 'shirt', brand: 'Fresh' }, { front: await tinyJpeg() }, 'temporary');
    const alicePermanent = await aliceStore.add({ subcategory: 'jeans', brand: 'Kept' }, { front: await tinyJpeg() });

    // bob 的单品只落库，不加载进注册表，模拟一直没访问过服务的用户。
    nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const bobStore = makeStore(db, dataDir, bob, now);
    const bobExpired = await bobStore.add({ subcategory: 'shoes', brand: 'Unloaded' }, { front: await tinyJpeg() }, 'temporary');
    assert.equal(registry.peek(bob), undefined);
    const bobFront = bobStore.resolveImage(bobExpired.id, 'front')!;

    nowMs = Date.parse('2026-01-10T00:00:00.000Z');
    const result = pruneExpiredTemporaryWardrobe(db, registry, { now: now() });
    assert.deepEqual(result, { usersChecked: 2, itemsDeleted: 2, errors: 0 });
    assert.equal(registry.peek(bob), undefined);
    assert.equal(rowExists(db, aliceExpired.id), false);
    assert.equal(rowExists(db, bobExpired.id), false);
    assert.equal(rowExists(db, aliceFresh.id), true);
    assert.equal(rowExists(db, alicePermanent.id), true);
    assert.equal(existsSync(bobFront), false);

    // 清理后的缓存 Store 继续保存，不会把旧记录写回数据库。
    assert.equal(aliceStore.get(aliceExpired.id), undefined);
    await aliceStore.add({ subcategory: 'cap', brand: 'After' }, { front: await tinyJpeg() });
    const reloaded = makeStore(db, dataDir, alice, now);
    assert.equal(rowExists(db, aliceExpired.id), false);
    assert.deepEqual(reloaded.list('temporary').map((item) => item.id), [aliceFresh.id]);

    // 幂等：再跑一次没有可删项。
    assert.deepEqual(
      pruneExpiredTemporaryWardrobe(db, registry, { now: now() }),
      { usersChecked: 0, itemsDeleted: 0, errors: 0 },
    );
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('temporary wardrobe cleanup continues after one user fails', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'fr-wardrobe-retention-fail-'));
  const db = openDb(join(dataDir, 'test.sqlite'));
  try {
    const alice = (await createUserWithPassword(db, { username: 'alice', password: 'secret-password' })).id;
    const bob = (await createUserWithPassword(db, { username: 'bob', password: 'secret-password' })).id;
    const now = new Date('2026-01-10T00:00:00.000Z');
    const create = (userId: number) =>
      makeStore(db, dataDir, userId, () => new Date('2026-01-01T00:00:00.000Z'));
    const aliceExpired = await create(alice).add(
      { subcategory: 'tshirt' },
      { front: await tinyJpeg() },
      'temporary',
    );
    const bobExpired = await create(bob).add(
      { subcategory: 'shirt' },
      { front: await tinyJpeg() },
      'temporary',
    );
    const aliceStore = makeStore(db, dataDir, alice, () => now);
    const brokenBob = {
      pruneExpired: () => {
        throw new Error('磁盘忙');
      },
    } as unknown as WardrobeStore;
    const registry = new WardrobeStoreRegistry((userId) => (userId === alice ? aliceStore : brokenBob));
    registry.get(alice);
    registry.get(bob);
    const logs: string[] = [];

    const result = pruneExpiredTemporaryWardrobe(db, registry, {
      now,
      log: (line) => logs.push(line),
    });
    assert.equal(result.usersChecked, 2);
    assert.equal(result.itemsDeleted, 1);
    assert.equal(result.errors, 1);
    assert.equal(rowExists(db, aliceExpired.id), false);
    assert.equal(rowExists(db, bobExpired.id), true);
    assert.ok(logs.some((line) => line.includes('磁盘忙')));
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
