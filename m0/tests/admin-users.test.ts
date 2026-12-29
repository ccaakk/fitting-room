import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSession, getSessionUser } from '../src/auth.ts';
import { openDb } from '../src/db.ts';
import { createPetToken, getPetTokenUser } from '../src/pet/tokens.ts';
import { adminUserPayload, userPayload } from '../src/user-payload.ts';
import {
  createUserWithPassword,
  deleteUser,
  getUserById,
  listUsers,
  setUserPetAccess,
  UserError,
} from '../src/users.ts';

async function withDb<T>(fn: (db: ReturnType<typeof openDb>) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-admin-users-'));
  const db = openDb(join(dir, 'test.sqlite'));
  try {
    return await fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('regular users default to no pet access; sessions and pet tokens read the flag', async () => {
  await withDb(async (db) => {
    const admin = await createUserWithPassword(db, { username: 'admin', password: 'secret-password', isAdmin: true });
    const alice = await createUserWithPassword(db, { username: 'alice', password: 'secret-password' });
    assert.equal(admin.canUsePet, false);
    assert.equal(alice.canUsePet, false);
    assert.deepEqual(listUsers(db).map((user) => user.canUsePet), [false, false]);

    const session = createSession(db, alice.id);
    assert.equal(getSessionUser(db, session.token)?.canUsePet, false);
    const token = createPetToken(db, alice.id, '桌宠');
    assert.equal(getPetTokenUser(db, `Bearer ${token.token}`)?.canUsePet, false);

    setUserPetAccess(db, alice.id, true);
    assert.equal(getUserById(db, alice.id)?.canUsePet, true);
    assert.equal(getSessionUser(db, session.token)?.canUsePet, true);
    assert.equal(getPetTokenUser(db, `Bearer ${token.token}`)?.canUsePet, true);

    setUserPetAccess(db, alice.id, false);
    assert.equal(getUserById(db, alice.id)?.canUsePet, false);
  });
});

test('setUserPetAccess rejects unknown users', async () => {
  await withDb(async (db) => {
    assert.throws(() => setUserPetAccess(db, 999, true), (error: unknown) => {
      return error instanceof UserError && error.status === 404;
    });
  });
});

test('deleteUser removes the account and cascades every user-owned row', async () => {
  await withDb(async (db) => {
    const alice = await createUserWithPassword(db, { username: 'alice', password: 'secret-password' });
    const bob = await createUserWithPassword(db, { username: 'bob', password: 'secret-password' });
    createSession(db, alice.id);
    createPetToken(db, alice.id, '桌宠');
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO models (id, user_id, name, style, reference_file, source_pose_id, preserve_prompt, created_at)
       VALUES ('m-alice', ?, '模特', 'realistic', '', '', '', ?)`,
    ).run(alice.id, now);
    db.prepare(
      `INSERT INTO model_poses (model_id, id, user_id, preset_id, label, file)
       VALUES ('m-alice', 'p-alice', ?, 'preset', '标签', 'file')`,
    ).run(alice.id);
    db.prepare(
      `INSERT INTO wardrobe_items (id, user_id, category, subcategory, created_at)
       VALUES ('w-alice', ?, 'top', 't-shirt', ?)`,
    ).run(alice.id, now);
    db.prepare(
      `INSERT INTO runs (run_id, user_id, kind, status, started_at) VALUES ('r-alice', ?, 'tryon', 'succeeded', ?)`,
    ).run(alice.id, now);

    deleteUser(db, alice.id);

    assert.equal(getUserById(db, alice.id), undefined);
    for (const table of ['sessions', 'pet_tokens', 'models', 'model_poses', 'wardrobe_items', 'runs']) {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(alice.id) as { n: number };
      assert.equal(row.n, 0, `${table} rows should be cascaded`);
    }
    assert.ok(getUserById(db, bob.id), 'other users are untouched');
    assert.throws(() => deleteUser(db, alice.id), (error: unknown) => {
      return error instanceof UserError && error.status === 404;
    });
  });
});

test('userPayload reports effective pet access while adminUserPayload exposes the raw grant', async () => {
  await withDb(async (db) => {
    const admin = await createUserWithPassword(db, { username: 'admin', password: 'secret-password', isAdmin: true });
    const alice = await createUserWithPassword(db, { username: 'alice', password: 'secret-password' });

    assert.equal(userPayload(db, admin).canUsePet, true);
    assert.equal(userPayload(db, alice).canUsePet, false);
    setUserPetAccess(db, alice.id, true);
    assert.equal(userPayload(db, getUserById(db, alice.id)!).canUsePet, true);

    const adminRow = adminUserPayload(db, getUserById(db, admin.id)!);
    assert.equal(adminRow.canUsePet, true);
    assert.equal(adminRow.petAccessGranted, false);
    const aliceRow = adminUserPayload(db, getUserById(db, alice.id)!);
    assert.equal(aliceRow.canUsePet, true);
    assert.equal(aliceRow.petAccessGranted, true);
  });
});
