import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { RunRecord } from '../src/types.ts';
import { getUserById } from '../src/users.ts';
import { call, login, startHosted } from './pet-web-harness.ts';

test('pet access defaults off for regular users; admins bypass it', async () => {
  const ctx = await startHosted({}, {}, { petAccess: false });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');

    const me = await call(ctx.port, 'GET', '/api/me', { cookie: aliceCookie });
    assert.equal(me.json.user.canUsePet, false);

    for (const path of ['/api/pet-tokens', '/api/pet/skins', '/api/pet/sources', '/media/pet/skin-a/frame']) {
      const res = await call(ctx.port, 'GET', path, { cookie: aliceCookie });
      assert.equal(res.status, 403, path);
      assert.equal(res.json.code, 'pet_access_required', path);
    }
    const create = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: 'x' } });
    assert.equal(create.status, 403);

    const adminMe = await call(ctx.port, 'GET', '/api/me', { cookie: adminCookie });
    assert.equal(adminMe.json.user.canUsePet, true);
    assert.equal((await call(ctx.port, 'GET', '/api/pet-tokens', { cookie: adminCookie })).status, 200);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { cookie: adminCookie })).status, 200);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/sources', { cookie: adminCookie })).status, 200);
  } finally {
    await ctx.close();
  }
});

test('admin grants and revokes pet access; existing pet tokens follow immediately', async () => {
  const ctx = await startHosted({}, {}, { petAccess: false });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');

    const badType = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { canUsePet: 'yes' },
    });
    assert.equal(badType.status, 400);
    const forbidden = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: aliceCookie,
      body: { canUsePet: true },
    });
    assert.equal(forbidden.status, 403);

    const granted = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { canUsePet: true },
    });
    assert.equal(granted.status, 200);
    assert.equal(granted.json.user.petAccessGranted, true);
    assert.equal(granted.json.user.canUsePet, true);
    assert.equal((await call(ctx.port, 'GET', '/api/me', { cookie: aliceCookie })).json.user.canUsePet, true);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie })).status, 200);

    const created = await call(ctx.port, 'POST', '/api/pet-tokens', {
      cookie: aliceCookie,
      body: { name: '我的桌宠' },
    });
    assert.equal(created.status, 200);
    const bearer = { Authorization: `Bearer ${created.json.token}` };
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer })).status, 200);

    const revoked = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { canUsePet: false },
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.user.petAccessGranted, false);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie })).status, 403);
    const bearerBlocked = await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer });
    assert.equal(bearerBlocked.status, 403);
    assert.equal(bearerBlocked.json.code, 'pet_access_required');

    await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { canUsePet: true },
    });
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer })).status, 200);
  } finally {
    await ctx.close();
  }
});

test('admin deletes users: self-delete blocked, cascade invalidates sessions/tokens, data dir removed', async () => {
  const ctx = await startHosted({}, {}, { petAccess: true });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const self = await call(ctx.port, 'DELETE', `/api/admin/users/${ctx.adminId}`, { cookie: adminCookie });
    assert.equal(self.status, 400);
    assert.match(self.json.error, /不能删除当前登录的管理员账号/);
    const missing = await call(ctx.port, 'DELETE', '/api/admin/users/99999', { cookie: adminCookie });
    assert.equal(missing.status, 404);
    const nonAdmin = await call(ctx.port, 'DELETE', `/api/admin/users/${ctx.aliceId}`, { cookie: bobCookie });
    assert.equal(nonAdmin.status, 403);

    const tokenRes = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: bobCookie, body: { name: '桌宠' } });
    assert.equal(tokenRes.status, 200);
    const bobBearer = { Authorization: `Bearer ${tokenRes.json.token}` };
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bobBearer })).status, 200);

    const bobDir = join(ctx.dir, 'users', String(ctx.bobId));
    mkdirSync(join(bobDir, 'pets'), { recursive: true });
    writeFileSync(join(bobDir, 'pets', 'note.txt'), 'x');
    ctx.db
      .prepare(`INSERT INTO runs (run_id, user_id, kind, status, started_at) VALUES ('r-bob', ?, 'tryon', 'succeeded', ?)`)
      .run(ctx.bobId, new Date().toISOString());

    const deleted = await call(ctx.port, 'DELETE', `/api/admin/users/${ctx.bobId}`, { cookie: adminCookie });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { ok: true });

    assert.equal((await call(ctx.port, 'GET', '/api/me', { cookie: bobCookie })).status, 401);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bobBearer })).status, 401);
    assert.equal(existsSync(bobDir), false);
    const users = await call(ctx.port, 'GET', '/api/admin/users', { cookie: adminCookie });
    assert.equal(users.json.users.some((user: { id: number }) => user.id === ctx.bobId), false);
    const runs = ctx.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE user_id = ?').get(ctx.bobId) as { n: number };
    assert.equal(runs.n, 0);
  } finally {
    await ctx.close();
  }
});

test('deleting a user with an active job is rejected', async () => {
  let gateResolve: (() => void) | undefined;
  const extraDeps = {
    execute: async (): Promise<RunRecord> => {
      await new Promise<void>((resolve) => {
        gateResolve = resolve;
      });
      const now = new Date().toISOString();
      return {
        kind: 'tryon',
        runId: 'active-job',
        caseId: 'active-job-case',
        provider: 'relay',
        mode: 'single',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '进行中的试衣',
        resultFile: '',
      };
    },
  };
  const ctx = await startHosted(extraDeps, {}, { petAccess: false });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    const started = await call(ctx.port, 'POST', '/api/tryon-jobs', {
      cookie: bobCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));

    const blocked = await call(ctx.port, 'DELETE', `/api/admin/users/${ctx.bobId}`, { cookie: adminCookie });
    assert.equal(blocked.status, 409);
    assert.match(blocked.json.error, /进行中的任务/);
    assert.ok(getUserById(ctx.db, ctx.bobId), 'user is kept while the job is running');

    gateResolve?.();
    const waitStart = Date.now();
    for (;;) {
      const jobs = await call(ctx.port, 'GET', '/api/tryon-jobs', { cookie: bobCookie });
      const job = jobs.json.jobs[0] as { status?: string } | undefined;
      if (!job || job.status !== 'running') break;
      if (Date.now() - waitStart > 3000) throw new Error('等待后台任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    gateResolve?.();
    await ctx.close();
  }
});
