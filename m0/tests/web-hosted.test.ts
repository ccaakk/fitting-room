import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { LoginLimiter } from '../src/auth.ts';
import type { AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { reserveRun, settleRun } from '../src/run-store.ts';
import type { AssetMap, RunRecord } from '../src/types.ts';
import { createUserWithPassword } from '../src/users.ts';
import { createPreviewServer, WEB_HOST } from '../src/web.ts';

const ASSETS: AssetMap = {
  modelFemale: { file: 'fixtures/models/female-front.jpg' },
  modelMale: { file: 'fixtures/models/male-front.jpg' },
  topTee: { file: 'fixtures/garments/top-tee.jpg' },
  bottomJeans: { file: 'fixtures/garments/bottom-jeans.jpg' },
  dress: { file: 'fixtures/garments/dress.jpg' },
  outfitTopBottomShoes: { file: 'fixtures/garments/outfit-top-bottom-shoes.jpg' },
};

function makeConfig(): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      unitCostCny: 0.05,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

async function jpegDataUrl(color = '#ff0000'): Promise<string> {
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).jpeg().toBuffer();
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

interface HostedCtx {
  dir: string;
  db: ReturnType<typeof openDb>;
  port: number;
  adminId: number;
  aliceId: number;
  bobId: number;
  close: () => Promise<void>;
}

async function startHosted(): Promise<HostedCtx> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-hosted-'));
  const db = openDb(join(dir, 'hosted.sqlite'));
  const admin = await createUserWithPassword(db, { username: 'admin', password: 'admin-password-1', isAdmin: true });
  const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
  const bob = await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
  const server: Server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    hosted: {
      db,
      dataDir: dir,
      cookieSecure: false,
      limiter: new LoginLimiter(),
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    dir,
    db,
    port,
    adminId: admin.id,
    aliceId: alice.id,
    bobId: bob.id,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface CallOptions {
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

function call(
  port: number,
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<{ status: number; json: any; setCookie: string | undefined }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
    if (method !== 'GET' && !('X-FR-Client' in headers)) headers['X-FR-Client'] = 'web';
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (options.cookie) headers.Cookie = options.cookie;
    const req = request({ host: WEB_HOST, port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk as Buffer));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = text;
        }
        const rawCookie = res.headers['set-cookie'];
        resolve({
          status: res.statusCode ?? 0,
          json,
          setCookie: Array.isArray(rawCookie) ? rawCookie[0] : rawCookie,
        });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function login(port: number, username: string, password: string): Promise<string> {
  const res = await call(port, 'POST', '/api/auth/login', { body: { username, password } });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.json)}`);
  const cookie = (res.setCookie ?? '').split(';')[0]!;
  assert.match(cookie, /^fr_session=/);
  return cookie;
}

test('hosted server requires login for API and media but serves the page and healthz', async () => {
  const ctx = await startHosted();
  try {
    assert.equal((await call(ctx.port, 'GET', '/api/bootstrap')).status, 401);
    assert.equal((await call(ctx.port, 'GET', '/media/fixture/topTee')).status, 401);
    const page = await call(ctx.port, 'GET', '/');
    assert.equal(page.status, 200);
    const health = await call(ctx.port, 'GET', '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  } finally {
    await ctx.close();
  }
});

test('login validates passwords, rate limits failures and sets a session cookie', async () => {
  const ctx = await startHosted();
  try {
    const wrong = await call(ctx.port, 'POST', '/api/auth/login', {
      body: { username: 'alice', password: 'nope-nope-nope' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.error, '用户名或密码错误');

    for (let i = 0; i < 4; i += 1) {
      await call(ctx.port, 'POST', '/api/auth/login', { body: { username: 'alice', password: 'nope-nope-nope' } });
    }
    // 第 5 次失败后，即使密码正确也被限速。
    const blocked = await call(ctx.port, 'POST', '/api/auth/login', {
      body: { username: 'alice', password: 'alice-password-1' },
    });
    assert.equal(blocked.status, 429);

    const cookie = await login(ctx.port, 'bob', 'bob-password-1');
    const me = await call(ctx.port, 'GET', '/api/me', { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.username, 'bob');
    assert.equal(me.json.user.isAdmin, false);
  } finally {
    await ctx.close();
  }
});

test('mutations without the X-FR-Client header are rejected', async () => {
  const ctx = await startHosted();
  try {
    const res = await call(ctx.port, 'POST', '/api/auth/login', {
      body: { username: 'alice', password: 'alice-password-1' },
      headers: { 'X-FR-Client': '' },
    });
    assert.equal(res.status, 403);
  } finally {
    await ctx.close();
  }
});

test('hosted bootstrap hides key details and relay settings are unavailable', async () => {
  const ctx = await startHosted();
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.me.username, 'alice');
    assert.equal(boot.json.me.isAdmin, false);
    assert.equal(boot.json.me.monthlySpendCny, 0);
    assert.equal(boot.json.relay.model, 'tt-image-2.5');
    assert.equal(boot.json.relay.unitCostCny, 0.05);
    assert.equal('keyHint' in boot.json.relay, false);
    assert.equal('baseUrl' in boot.json.relay, false);
    assert.equal('keyConfigured' in boot.json.relay, false);
    assert.equal(JSON.stringify(boot.json).includes('fake-key'), false);

    const put = await call(ctx.port, 'PUT', '/api/settings/relay', { cookie, body: { model: 'x' } });
    assert.equal(put.status, 403);
  } finally {
    await ctx.close();
  }
});

test('wardrobe and media are isolated between users', async () => {
  const ctx = await startHosted();
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const created = await call(ctx.port, 'POST', '/api/wardrobe', {
      cookie: aliceCookie,
      body: { subcategory: 'tshirt', brand: 'Uniqlo', images: { front: await jpegDataUrl() } },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const itemId = created.json.item.id as string;

    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe', { cookie: bobCookie })).json.items.length, 0);
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe', { cookie: aliceCookie })).json.items.length, 1);

    assert.equal((await call(ctx.port, 'GET', `/media/wardrobe/${itemId}/front`, { cookie: aliceCookie })).status, 200);
    assert.equal((await call(ctx.port, 'GET', `/media/wardrobe/${itemId}/front`, { cookie: bobCookie })).status, 404);

    assert.equal((await call(ctx.port, 'DELETE', `/api/wardrobe/${itemId}`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe', { cookie: aliceCookie })).json.items.length, 1);

    const tryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: bobCookie,
      body: { personId: 'modelFemale', garmentIds: [], wardrobeIds: [itemId] },
    });
    assert.equal(tryon.status, 400);
    assert.match(tryon.json.error, /衣柜里没有/);
  } finally {
    await ctx.close();
  }
});

test('model library and model media are isolated between users', async () => {
  const ctx = await startHosted();
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const created = await call(ctx.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: '我的模特', dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const modelId = created.json.model.id as string;

    assert.equal((await call(ctx.port, 'GET', `/media/model/${modelId}/source`, { cookie: aliceCookie })).status, 200);
    assert.equal((await call(ctx.port, 'GET', `/media/model/${modelId}/source`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'DELETE', `/api/models/${modelId}`, { cookie: bobCookie })).status, 404);

    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(bobBoot.json.catalog.models.hasOwnProperty(modelId), false);
    assert.ok(aliceBoot.json.catalog.models.some((model: any) => model.id === modelId));
  } finally {
    await ctx.close();
  }
});

test('admin manages users; non-admins are denied; first login forces a password change', async () => {
  const ctx = await startHosted();
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');

    assert.equal((await call(ctx.port, 'GET', '/api/admin/users', { cookie: aliceCookie })).status, 403);

    const created = await call(ctx.port, 'POST', '/api/admin/users', {
      cookie: adminCookie,
      body: { username: 'carol' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const tempPassword = created.json.tempPassword as string;
    const carolId = created.json.user.id as number;
    assert.ok(tempPassword.length >= 12);

    const carolCookie = await login(ctx.port, 'carol', tempPassword);
    const blocked = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: carolCookie });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, 'password_change_required');

    const changed = await call(ctx.port, 'PATCH', '/api/me/password', {
      cookie: carolCookie,
      body: { currentPassword: tempPassword, newPassword: 'carol-new-pass-1' },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    // 旧会话被注销，改密响应里发了一个新会话。
    assert.equal((await call(ctx.port, 'GET', '/api/me', { cookie: carolCookie })).status, 401);
    const freshCookie = (changed.setCookie ?? '').split(';')[0]!;
    assert.equal((await call(ctx.port, 'GET', '/api/bootstrap', { cookie: freshCookie })).status, 200);

    const users = await call(ctx.port, 'GET', '/api/admin/users', { cookie: adminCookie });
    const carol = users.json.users.find((user: any) => user.id === carolId);
    assert.equal(carol.username, 'carol');
    assert.equal(carol.mustChangePassword, false);
    assert.equal(carol.monthlySpendCny, 0);

    const reset = await call(ctx.port, 'POST', `/api/admin/users/${ctx.bobId}/reset-password`, { cookie: adminCookie });
    assert.equal(reset.status, 200);
    assert.ok(reset.json.tempPassword.length >= 12);
    assert.equal((await call(ctx.port, 'POST', '/api/auth/login', { body: { username: 'bob', password: 'bob-password-1' } })).status, 401);

    const disabled = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.bobId}`, {
      cookie: adminCookie,
      body: { disabled: true, monthlyCapCny: 1.5 },
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.json.user.disabled, true);
    assert.equal(disabled.json.user.monthlyCapCny, 1.5);
    assert.equal(
      (await call(ctx.port, 'POST', '/api/auth/login', { body: { username: 'bob', password: reset.json.tempPassword } })).status,
      401,
    );

    const selfDisable = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.adminId}`, {
      cookie: adminCookie,
      body: { disabled: true },
    });
    assert.equal(selfDisable.status, 400);
  } finally {
    await ctx.close();
  }
});

test('logout invalidates the session', async () => {
  const ctx = await startHosted();
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    assert.equal((await call(ctx.port, 'POST', '/api/auth/logout', { cookie })).status, 200);
    assert.equal((await call(ctx.port, 'GET', '/api/me', { cookie })).status, 401);
  } finally {
    await ctx.close();
  }
});

test('history comes from the runs table scoped to the logged-in user', async () => {
  const ctx = await startHosted();
  try {
    const record: RunRecord = {
      kind: 'tryon',
      runId: 'run-history-1',
      caseId: 'case-1',
      provider: 'relay',
      mode: 'single',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 50,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: 'history test',
    };
    reserveRun(ctx.db, {
      runId: record.runId,
      userId: ctx.aliceId,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: record.startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, record);

    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    assert.equal(aliceBoot.json.history.length, 1);
    assert.equal(aliceBoot.json.history[0].runId, 'run-history-1');
    assert.equal(aliceBoot.json.me.monthlySpendCny, 0.05);
    assert.equal(bobBoot.json.history.length, 0);
  } finally {
    await ctx.close();
  }
});
