import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSession, getSessionUser } from '../src/auth.ts';
import { openDb } from '../src/db.ts';
import {
  authenticate,
  changePassword,
  createUserWithPassword,
  createUserWithTempPassword,
  getUserById,
  listUsers,
  normalizeUsername,
  resetUserPassword,
  setUserDisabled,
  setUserMonthlyCap,
  setUserPreferredModel,
  UserError,
} from '../src/users.ts';

async function withDb<T>(fn: (db: ReturnType<typeof openDb>) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-users-'));
  const db = openDb(join(dir, 'test.sqlite'));
  try {
    return await fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('normalizeUsername trims and validates', () => {
  assert.equal(normalizeUsername('  alice_1 '), 'alice_1');
  assert.throws(() => normalizeUsername(''), UserError);
  assert.throws(() => normalizeUsername('a'), UserError);
  assert.throws(() => normalizeUsername('has space'), UserError);
  assert.throws(() => normalizeUsername('中文名'), UserError);
});

test('createUserWithPassword stores a hash and authenticates', async () => {
  await withDb(async (db) => {
    const user = await createUserWithPassword(db, { username: 'Alice', password: 'secret-password' });
    assert.equal(user.username, 'Alice');
    assert.equal(user.isAdmin, false);
    assert.equal(user.mustChangePassword, false);

    const stored = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as { password_hash: string };
    assert.notEqual(stored.password_hash, 'secret-password');
    assert.match(stored.password_hash, /^scrypt\$/);

    assert.equal((await authenticate(db, 'alice', 'secret-password'))?.id, user.id);
    assert.equal(await authenticate(db, 'Alice', 'wrong-password'), undefined);
    assert.equal(await authenticate(db, 'nobody', 'secret-password'), undefined);
  });
});

test('duplicate usernames are rejected case-insensitively with 409', async () => {
  await withDb(async (db) => {
    await createUserWithPassword(db, { username: 'alice', password: 'secret-password' });
    await assert.rejects(
      () => createUserWithPassword(db, { username: 'ALICE', password: 'secret-password' }),
      (error: unknown) => error instanceof UserError && error.status === 409,
    );
  });
});

test('short passwords are rejected', async () => {
  await withDb(async (db) => {
    await assert.rejects(() => createUserWithPassword(db, { username: 'alice', password: 'short' }), UserError);
  });
});

test('createUserWithTempPassword forces a password change on first login', async () => {
  await withDb(async (db) => {
    const { user, tempPassword } = await createUserWithTempPassword(db, { username: 'bob' });
    assert.equal(user.mustChangePassword, true);
    assert.ok(tempPassword.length >= 12);
    assert.equal((await authenticate(db, 'bob', tempPassword))?.id, user.id);

    const settled = await authenticate(db, 'bob', tempPassword);
    assert.equal(settled?.mustChangePassword, true);
  });
});

test('changePassword updates the hash and revokes sessions', async () => {
  await withDb(async (db) => {
    const user = await createUserWithPassword(db, { username: 'carol', password: 'old-password-1' });
    const { token } = createSession(db, user.id);
    await assert.rejects(() => changePassword(db, user.id, 'short'), UserError);

    await changePassword(db, user.id, 'new-password-2');
    assert.equal(await authenticate(db, 'carol', 'old-password-1'), undefined);
    const updated = await authenticate(db, 'carol', 'new-password-2');
    assert.equal(updated?.id, user.id);
    assert.equal(updated?.mustChangePassword, false);
    assert.equal(getSessionUser(db, token), undefined);
  });
});

test('resetUserPassword issues a new temp password and revokes sessions', async () => {
  await withDb(async (db) => {
    const user = await createUserWithPassword(db, { username: 'dave', password: 'old-password-1' });
    const { token } = createSession(db, user.id);
    const { tempPassword } = await resetUserPassword(db, user.id);
    assert.equal(getSessionUser(db, token), undefined);
    assert.equal(await authenticate(db, 'dave', 'old-password-1'), undefined);
    const again = await authenticate(db, 'dave', tempPassword);
    assert.equal(again?.id, user.id);
    assert.equal(again?.mustChangePassword, true);
  });
});

test('disabling a user blocks login and revokes sessions', async () => {
  await withDb(async (db) => {
    const user = await createUserWithPassword(db, { username: 'erin', password: 'secret-password' });
    const { token } = createSession(db, user.id);
    setUserDisabled(db, user.id, true);
    assert.equal(getSessionUser(db, token), undefined);
    assert.equal(await authenticate(db, 'erin', 'secret-password'), undefined);
    assert.equal(getUserById(db, user.id)?.disabledAt !== null, true);

    setUserDisabled(db, user.id, false);
    assert.equal((await authenticate(db, 'erin', 'secret-password'))?.id, user.id);
  });
});

test('monthly cap accepts null or non-negative numbers only', async () => {
  await withDb(async (db) => {
    const user = await createUserWithPassword(db, { username: 'frank', password: 'secret-password' });
    assert.equal(getUserById(db, user.id)?.monthlyCapCny, null);
    setUserMonthlyCap(db, user.id, 12.5);
    assert.equal(getUserById(db, user.id)?.monthlyCapCny, 12.5);
    assert.throws(() => setUserMonthlyCap(db, user.id, -1), UserError);
    assert.throws(() => setUserMonthlyCap(db, user.id, Number.NaN), UserError);
    setUserMonthlyCap(db, user.id, null);
    assert.equal(getUserById(db, user.id)?.monthlyCapCny, null);
  });
});

test('preferred model is stored per user, visible in session and can be cleared', async () => {
  await withDb(async (db) => {
    const alice = await createUserWithPassword(db, { username: 'alice', password: 'secret-password' });
    const bob = await createUserWithPassword(db, { username: 'bob', password: 'secret-password' });
    const aliceSession = createSession(db, alice.id);
    const bobSession = createSession(db, bob.id);

    assert.equal(getUserById(db, alice.id)?.preferredModel, null);
    assert.equal(getSessionUser(db, aliceSession.token)?.preferredModel, null);

    setUserPreferredModel(db, alice.id, 'banana-3');
    assert.equal(getUserById(db, alice.id)?.preferredModel, 'banana-3');
    assert.equal(getSessionUser(db, aliceSession.token)?.preferredModel, 'banana-3');
    assert.equal(getUserById(db, bob.id)?.preferredModel, null);
    assert.equal(getSessionUser(db, bobSession.token)?.preferredModel, null);
    assert.equal(listUsers(db).find((user) => user.id === alice.id)?.preferredModel, 'banana-3');

    setUserPreferredModel(db, alice.id, null);
    assert.equal(getUserById(db, alice.id)?.preferredModel, null);
    assert.equal(getSessionUser(db, aliceSession.token)?.preferredModel, null);

    assert.throws(() => setUserPreferredModel(db, 9999, 'banana-3'), (error: unknown) =>
      error instanceof UserError && error.status === 404);
  });
});

test('listUsers returns users ordered by creation with flags', async () => {
  await withDb(async (db) => {
    await createUserWithPassword(db, { username: 'admin', password: 'secret-password', isAdmin: true });
    await createUserWithTempPassword(db, { username: 'guest' });
    const users = listUsers(db);
    assert.deepEqual(users.map((u) => u.username), ['admin', 'guest']);
    assert.equal(users[0]!.isAdmin, true);
    assert.equal(users[1]!.mustChangePassword, true);
  });
});
