import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDb } from '../src/db.ts';
import { createPetToken, getPetTokenUser, listPetTokens, revokePetToken } from '../src/pet/tokens.ts';
import { createUserWithPassword } from '../src/users.ts';

test('pet tokens: create, list, authenticate, revoke and isolate users', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-tokens-'));
  const db = openDb(join(dir, 'fr.sqlite'));
  try {
    const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
    const bob = await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
    assert.equal(bob.isAdmin, false);

    const created = createPetToken(db, alice.id, '  我的桌宠  ');
    assert.match(created.token, /^frp_[A-Za-z0-9_-]{40,}$/);
    assert.equal(created.summary.name, '我的桌宠');
    assert.equal(created.summary.prefix, created.token.slice(0, 12));
    assert.equal(created.summary.lastUsedAt, null);

    const listed = listPetTokens(db, alice.id);
    assert.equal(listed.length, 1);
    assert.equal(JSON.stringify(listed).includes(created.token), false, '列表不返回明文');

    const authed = getPetTokenUser(db, `Bearer ${created.token}`);
    assert.equal(authed?.id, alice.id);
    assert.equal(authed?.username, 'alice');
    assert.ok(getPetTokenUser(db, `bearer ${created.token}`)?.id === alice.id, 'Bearer 前缀大小写不敏感');
    assert.ok(listPetTokens(db, alice.id)[0]!.lastUsedAt, '使用后刷新 lastUsedAt');

    assert.equal(getPetTokenUser(db, undefined), undefined);
    assert.equal(getPetTokenUser(db, 'Bearer nope'), undefined);
    assert.equal(getPetTokenUser(db, created.token), undefined);
    assert.equal(getPetTokenUser(db, `Basic ${created.token}`), undefined);

    // 别人的令牌不能撤销；撤销后立即失效。
    assert.equal(revokePetToken(db, bob.id, created.summary.id), false);
    assert.equal(revokePetToken(db, alice.id, created.summary.id), true);
    assert.equal(revokePetToken(db, alice.id, created.summary.id), false);
    assert.equal(getPetTokenUser(db, `Bearer ${created.token}`), undefined);
    assert.deepEqual(listPetTokens(db, alice.id), []);

    // 默认名称与长度截断。
    const second = createPetToken(db, bob.id, '');
    assert.equal(second.summary.name, '桌宠');
    assert.equal(createPetToken(db, bob.id, 'x'.repeat(80)).summary.name.length, 60);

    // 禁用或强制改密账号的令牌不可用。
    const third = createPetToken(db, alice.id, '');
    db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(alice.id);
    assert.equal(getPetTokenUser(db, `Bearer ${created.token}`), undefined);
    assert.equal(getPetTokenUser(db, `Bearer ${third.token}`), undefined);
    db.prepare('UPDATE users SET must_change_password = 0, disabled_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      alice.id,
    );
    assert.equal(getPetTokenUser(db, `Bearer ${third.token}`), undefined);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
