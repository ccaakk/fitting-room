import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkMutationGuards,
  createSession,
  getSessionUser,
  hashPassword,
  hashSessionToken,
  LoginLimiter,
  parseCookies,
  passwordPolicyError,
  revokeSession,
  revokeUserSessions,
  sessionCookie,
  clearSessionCookie,
  SESSION_COOKIE,
  verifyPassword,
} from '../src/auth.ts';
import { openDb, transaction } from '../src/db.ts';

function withTempDb<T>(fn: (db: ReturnType<typeof openDb>, dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'fr-auth-'));
  const db = openDb(join(dir, 'test.sqlite'));
  try {
    return fn(db, dir);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function insertUser(db: ReturnType<typeof openDb>, username: string, overrides: Partial<{ is_admin: number; disabled_at: string | null }> = {}): number {
  const result = db
    .prepare(
      `INSERT INTO users (username, password_hash, is_admin, must_change_password, disabled_at, created_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
    )
    .run(username, 'x', overrides.is_admin ?? 0, overrides.disabled_at ?? null, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

test('openDb creates the schema and records the migration version', () => {
  withTempDb((db, dir) => {
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(version.user_version, 13);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => (row as { name: string }).name);
    for (const name of ['users', 'sessions', 'models', 'model_poses', 'wardrobe_items', 'runs', 'app_settings', 'pet_tokens']) {
      assert.ok(tables.includes(name), `missing table ${name}`);
    }
    const userColumns = db
      .prepare('PRAGMA table_info(users)')
      .all()
      .map((row) => (row as { name: string }).name);
    assert.ok(userColumns.includes('preferred_model'), 'missing users.preferred_model');
    assert.ok(userColumns.includes('can_use_pet'), 'missing users.can_use_pet');
    const modelColumns = db
      .prepare('PRAGMA table_info(models)')
      .all()
      .map((row) => (row as { name: string }).name);
    assert.ok(modelColumns.includes('gender'), 'missing models.gender');
    // 重新打开同一个文件不会再执行迁移。
    const reopened = openDb(join(dir, 'test.sqlite'));
    try {
      assert.equal((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 13);
    } finally {
      reopened.close();
    }
  });
});

test('transaction rolls back on error', () => {
  withTempDb((db) => {
    assert.throws(() => {
      transaction(db, () => {
        insertUser(db, 'rollback-me');
        throw new Error('boom');
      });
    }, /boom/);
    const found = db.prepare('SELECT COUNT(*) AS n FROM users WHERE username = ?').get('rollback-me') as { n: number };
    assert.equal(found.n, 0);
  });
});

test('password hashing roundtrips and salts differ', async () => {
  const first = await hashPassword('correct horse battery');
  const second = await hashPassword('correct horse battery');
  assert.notEqual(first, second);
  assert.equal(await verifyPassword('correct horse battery', first), true);
  assert.equal(await verifyPassword('correct horse battery', second), true);
  assert.equal(await verifyPassword('wrong password', first), false);
  assert.equal(await verifyPassword('anything', 'not-a-valid-hash'), false);
});

test('password policy rejects short or empty passwords', () => {
  assert.ok(passwordPolicyError(''));
  assert.ok(passwordPolicyError('short'));
  assert.equal(passwordPolicyError('long-enough-1'), undefined);
});

test('sessions resolve to their user and respect expiry, disable and revoke', () => {
  withTempDb((db) => {
    const userId = insertUser(db, 'alice');
    const { token } = createSession(db, userId);
    assert.match(token, /^[A-Za-z0-9_-]{40,}$/);

    // 库里只存 token 的哈希，不存明文。
    const stored = db.prepare('SELECT token_hash FROM sessions').get() as { token_hash: string };
    assert.equal(stored.token_hash, hashSessionToken(token));
    assert.notEqual(stored.token_hash, token);

    const user = getSessionUser(db, token);
    assert.equal(user?.id, userId);
    assert.equal(user?.username, 'alice');
    assert.equal(user?.isAdmin, false);

    // 过期的会话查不到。
    const longAgo = new Date(Date.now() + 31 * 24 * 3600 * 1000);
    assert.equal(getSessionUser(db, token, longAgo), undefined);

    revokeSession(db, token);
    assert.equal(getSessionUser(db, token), undefined);

    const second = createSession(db, userId);
    revokeUserSessions(db, userId);
    assert.equal(getSessionUser(db, second.token), undefined);
  });
});

test('disabled users cannot use existing sessions', () => {
  withTempDb((db) => {
    const userId = insertUser(db, 'bob');
    const { token } = createSession(db, userId);
    db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), userId);
    assert.equal(getSessionUser(db, token), undefined);
  });
});

test('cookie helpers parse and serialize', () => {
  const parsed = parseCookies('a=1; fr_session=abc.def; empty=; flag');
  assert.deepEqual(parsed, { a: '1', fr_session: 'abc.def', empty: '' });

  const cookie = sessionCookie('tok', { secure: true });
  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=tok`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Secure/);
  assert.doesNotMatch(sessionCookie('tok', { secure: false }), /Secure/);

  assert.match(clearSessionCookie({ secure: false }), /Max-Age=0/);
});

test('login limiter blocks after repeated failures and recovers after the window', () => {
  let now = 1_000_000;
  const limiter = new LoginLimiter({ maxFailures: 3, windowMs: 1000, now: () => now });
  assert.equal(limiter.isBlocked('ip|alice'), false);
  limiter.recordFailure('ip|alice');
  limiter.recordFailure('ip|alice');
  assert.equal(limiter.isBlocked('ip|alice'), false);
  limiter.recordFailure('ip|alice');
  assert.equal(limiter.isBlocked('ip|alice'), true);
  assert.equal(limiter.isBlocked('ip|bob'), false);
  now += 1001;
  assert.equal(limiter.isBlocked('ip|alice'), false);
});

test('login limiter accepts a per-key limit and bounds the number of tracked keys', () => {
  const now = 1_000_000;
  const limiter = new LoginLimiter({ maxFailures: 5, windowMs: 1000, now: () => now, maxKeys: 3 });
  limiter.recordFailure('ip|*');
  limiter.recordFailure('ip|*');
  // 默认阈值 5 次不拦；按 IP 的较低阈值（2 次）拦住。
  assert.equal(limiter.isBlocked('ip|*'), false);
  assert.equal(limiter.isBlocked('ip|*', 2), true);

  const bounded = new LoginLimiter({ maxFailures: 1, windowMs: 1000, now: () => now, maxKeys: 3 });
  bounded.recordFailure('a');
  bounded.recordFailure('b');
  bounded.recordFailure('c');
  bounded.recordFailure('d');
  // 超过 maxKeys 时淘汰最旧的 key，map 不会无限增长。
  assert.equal(bounded.isBlocked('a'), false);
  assert.equal(bounded.isBlocked('d'), true);
});

test('mutation guards require the client header and a matching origin', () => {
  assert.equal(checkMutationGuards({ 'x-fr-client': 'web' }, undefined), true);
  assert.equal(checkMutationGuards({}, undefined), false);
  assert.equal(checkMutationGuards({ 'x-fr-client': 'web', origin: 'https://app.example' }, 'https://app.example'), true);
  assert.equal(checkMutationGuards({ 'x-fr-client': 'web', origin: 'https://evil.example' }, 'https://app.example'), false);
  assert.equal(checkMutationGuards({ 'x-fr-client': 'web' }, 'https://app.example'), false);
});
