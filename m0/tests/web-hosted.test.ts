import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { LoginLimiter } from '../src/auth.ts';
import { ROOT, type AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { reserveRun, settleRun } from '../src/run-store.ts';
import { readHostedEnv } from '../src/server.ts';
import type { AssetMap, RunRecord } from '../src/types.ts';
import { createUserWithPassword, getUserByUsername } from '../src/users.ts';
import { createPreviewServer, WEB_HOST, type HostedConfig } from '../src/web.ts';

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
  /** 关掉服务和数据库，但保留数据目录（用于重启后验证持久化）。 */
  stop: () => Promise<void>;
  close: () => Promise<void>;
}

interface StartHostedOptions {
  dir?: string;
  /** false 表示复用已有数据库，不重复建用户。 */
  seed?: boolean;
  hosted?: Partial<HostedConfig>;
  extraDeps?: Record<string, unknown>;
}

async function startHosted(options: StartHostedOptions = {}): Promise<HostedCtx> {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'fr-hosted-'));
  const db = openDb(join(dir, 'hosted.sqlite'));
  const seed = options.seed !== false;
  const admin = seed
    ? await createUserWithPassword(db, { username: 'admin', password: 'admin-password-1', isAdmin: true })
    : getUserByUsername(db, 'admin')!;
  const alice = seed
    ? await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' })
    : getUserByUsername(db, 'alice')!;
  const bob = seed
    ? await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' })
    : getUserByUsername(db, 'bob')!;
  const server: Server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    ...(options.extraDeps ?? {}),
    hosted: {
      db,
      dataDir: dir,
      cookieSecure: false,
      limiter: new LoginLimiter(),
      ...(options.hosted ?? {}),
    },
  } as Parameters<typeof createPreviewServer>[0]);
  await new Promise<void>((res) => server.listen(0, WEB_HOST, res));
  const port = (server.address() as AddressInfo).port;
  const stop = async (): Promise<void> => {
    await new Promise<void>((res) => server.close(() => res()));
    db.close();
  };
  return {
    dir,
    db,
    port,
    adminId: admin.id,
    aliceId: alice.id,
    bobId: bob.id,
    stop,
    close: async () => {
      await stop();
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
): Promise<{ status: number; json: any; setCookie: string | undefined; headers: Record<string, string | string[] | undefined> }> {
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
          headers: res.headers,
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

test('static, API and media responses carry hardening and private-cache headers', async () => {
  const ctx = await startHosted();
  try {
    const page = await call(ctx.port, 'GET', '/');
    assert.equal(page.status, 200);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);

    const health = await call(ctx.port, 'GET', '/healthz');
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.match(String(health.headers['content-security-policy']), /frame-ancestors 'none'/);

    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await call(ctx.port, 'POST', '/api/wardrobe', {
      cookie,
      body: { subcategory: 'tshirt', images: { front: await jpegDataUrl() } },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const media = await call(ctx.port, 'GET', `/media/wardrobe/${created.json.item.id}/front`, { cookie });
    assert.equal(media.status, 200);
    assert.equal(media.headers['x-content-type-options'], 'nosniff');
    assert.match(String(media.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.match(String(media.headers['cache-control']), /private/);
    assert.match(String(media.headers['cache-control']), /no-store/);
  } finally {
    await ctx.close();
  }
});

test('with trustProxy the login limiter keys on the forwarded client ip', async () => {
  const ctx = await startHosted({ hosted: { trustProxy: true } });
  try {
    for (let i = 0; i < 5; i += 1) {
      await call(ctx.port, 'POST', '/api/auth/login', {
        body: { username: 'alice', password: 'wrong-password' },
        headers: { 'X-Forwarded-For': '203.0.113.9' },
      });
    }
    const blockedSameIp = await call(ctx.port, 'POST', '/api/auth/login', {
      body: { username: 'alice', password: 'alice-password-1' },
      headers: { 'X-Forwarded-For': '203.0.113.9' },
    });
    assert.equal(blockedSameIp.status, 429);
    const otherIp = await call(ctx.port, 'POST', '/api/auth/login', {
      body: { username: 'alice', password: 'alice-password-1' },
      headers: { 'X-Forwarded-For': '198.51.100.7' },
    });
    assert.equal(otherIp.status, 200, JSON.stringify(otherIp.json));
  } finally {
    await ctx.close();
  }
});

test('without trustProxy a spoofed forwarded header cannot dodge the limiter', async () => {
  const ctx = await startHosted();
  try {
    for (let i = 0; i < 5; i += 1) {
      await call(ctx.port, 'POST', '/api/auth/login', {
        body: { username: 'alice', password: 'wrong-password' },
        headers: { 'X-Forwarded-For': `203.0.113.${i + 1}` },
      });
    }
    const blocked = await call(ctx.port, 'POST', '/api/auth/login', {
      body: { username: 'alice', password: 'alice-password-1' },
      headers: { 'X-Forwarded-For': '198.51.100.99' },
    });
    assert.equal(blocked.status, 429);
  } finally {
    await ctx.close();
  }
});

test('a user who must change their password can only reach me, password and logout', async () => {
  const ctx = await startHosted();
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const created = await call(ctx.port, 'POST', '/api/admin/users', {
      cookie: adminCookie,
      body: { username: 'dave' },
    });
    const cookie = await login(ctx.port, 'dave', created.json.tempPassword as string);
    const image = await jpegDataUrl();
    const blocked: Array<[string, string, unknown]> = [
      ['POST', '/api/tryon', { personId: 'modelFemale', garmentIds: ['topTee'] }],
      ['POST', '/api/models', { name: 'x', dataUrl: image }],
      ['POST', '/api/models/modelFemale/poses', { presetId: 'hand-hip' }],
      ['POST', '/api/wardrobe', { subcategory: 'tshirt', images: { front: image } }],
      ['POST', '/api/wardrobe/batch-delete', { ids: ['nope'] }],
      ['GET', '/api/bootstrap', undefined],
      ['PUT', '/api/settings/relay', { model: 'x' }],
      ['DELETE', '/api/wardrobe/nope', undefined],
    ];
    for (const [method, path, body] of blocked) {
      const res = await call(ctx.port, method, path, { cookie, body });
      assert.equal(res.status, 403, `${method} ${path} → ${JSON.stringify(res.json)}`);
      assert.equal(res.json.code, 'password_change_required', `${method} ${path}`);
    }
    const me = await call(ctx.port, 'GET', '/api/me', { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.mustChangePassword, true);
  } finally {
    await ctx.close();
  }
});

test('hosted try-on is rejected before any provider call when the monthly cap is exceeded', async () => {
  const ctx = await startHosted();
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const cap = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.01 },
    });
    assert.equal(cap.status, 200);

    const tryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon.status, 403, JSON.stringify(tryon.json));
    assert.match(tryon.json.error, /本月额度不足/);

    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(boot.json.me.monthlySpendCny, 0);
    assert.equal(boot.json.history.length, 0);
  } finally {
    await ctx.close();
  }
});

test('hosted run results are served only to their owner from the owner directory', async () => {
  const ctx = await startHosted();
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const runId = 'run-owned-1';
    const resultDir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', runId);
    mkdirSync(resultDir, { recursive: true });
    const resultPath = join(resultDir, 'result.jpg');
    writeFileSync(
      resultPath,
      await sharp({ create: { width: 8, height: 8, channels: 3, background: '#00ff00' } }).jpeg().toBuffer(),
    );
    const startedAt = new Date().toISOString();
    reserveRun(ctx.db, {
      runId,
      userId: ctx.aliceId,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'tryon',
      runId,
      caseId: 'case-owned',
      provider: 'relay',
      mode: 'single',
      startedAt,
      finishedAt: startedAt,
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: 'owned',
      resultFile: resultPath,
    });

    const own = await call(ctx.port, 'GET', `/media/run/${runId}/result`, { cookie: aliceCookie });
    assert.equal(own.status, 200);
    assert.equal(own.headers['content-type'], 'image/jpeg');
    assert.equal(own.headers['x-content-type-options'], 'nosniff');
    assert.match(String(own.headers['cache-control']), /private/);
    assert.match(String(own.headers['cache-control']), /no-store/);
    assert.equal((await call(ctx.port, 'GET', `/media/run/${runId}/result`, { cookie: bobCookie })).status, 404);

    // 即使数据库里被写进了别人的结果路径，也只会 404（第二道目录校验）。
    const stealId = 'run-steal-1';
    reserveRun(ctx.db, {
      runId: stealId,
      userId: ctx.bobId,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'tryon',
      runId: stealId,
      caseId: 'case-steal',
      provider: 'relay',
      mode: 'single',
      startedAt,
      finishedAt: startedAt,
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: 'steal',
      resultFile: resultPath,
    });
    assert.equal((await call(ctx.port, 'GET', `/media/run/${stealId}/result`, { cookie: bobCookie })).status, 404);

    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    assert.equal(bobBoot.json.history.some((item: any) => item.runId === runId), false);
  } finally {
    await ctx.close();
  }
});

test('concurrent same-user writes do not drop each other', async () => {
  let started!: () => void;
  const poseStarted = new Promise<void>((res) => {
    started = res;
  });
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const poseImage = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0000ff' } })
    .jpeg()
    .toBuffer();
  const ctx = await startHosted({
    extraDeps: {
      generatePose: async (input: { modelId: string; preset: { id: string } }) => {
        started();
        await gate;
        const now = new Date().toISOString();
        return {
          record: {
            kind: 'pose',
            runId: 'pose-fake-1',
            modelId: input.modelId,
            presetId: input.preset.id,
            provider: 'relay',
            startedAt: now,
            finishedAt: now,
            durationMs: 1,
            status: 'succeeded',
            estimatedCostCny: 0.05,
            estimatedSummary: 'fake',
          },
          image: poseImage,
        };
      },
    },
  });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const first = await call(ctx.port, 'POST', '/api/models', {
      cookie,
      body: { name: 'A', dataUrl: await jpegDataUrl() },
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const modelA = first.json.model.id as string;

    const pending = call(ctx.port, 'POST', `/api/models/${modelA}/poses`, {
      cookie,
      body: { presetId: 'hand-hip' },
    });
    await poseStarted;
    // 姿势生成还在等上游时，另一个请求导入了模特 B。
    const second = await call(ctx.port, 'POST', '/api/models', {
      cookie,
      body: { name: 'B', dataUrl: await jpegDataUrl() },
    });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    const modelB = second.json.model.id as string;
    release();
    const poseRes = await pending;
    assert.equal(poseRes.status, 200, JSON.stringify(poseRes.json));

    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie });
    const models = boot.json.catalog.models as Array<{ id: string; poses: Array<{ presetId: string }> }>;
    const foundA = models.find((model) => model.id === modelA);
    assert.ok(foundA, 'model A must exist');
    assert.ok(models.some((model) => model.id === modelB), 'model B must survive the concurrent pose save');
    assert.ok(foundA.poses.some((pose) => pose.presetId === 'hand-hip'));
  } finally {
    await ctx.close();
  }
});

test('sessions, spend and run history survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-hosted-restart-'));
  let ctx = await startHosted({ dir });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const runId = 'run-restart-1';
    const startedAt = new Date().toISOString();
    reserveRun(ctx.db, {
      runId,
      userId: ctx.aliceId,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'tryon',
      runId,
      caseId: 'case-restart',
      provider: 'relay',
      mode: 'single',
      startedAt,
      finishedAt: startedAt,
      durationMs: 5,
      status: 'failed',
      estimatedCostCny: 0.05,
      estimatedSummary: 'restart',
      error: 'boom',
    });
    await ctx.stop();

    ctx = await startHosted({ dir, seed: false });
    const me = await call(ctx.port, 'GET', '/api/me', { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.username, 'alice');
    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie });
    assert.equal(boot.json.me.monthlySpendCny, 0.05);
    assert.equal(boot.json.history.length, 1);
    assert.equal(boot.json.history[0].runId, runId);
  } finally {
    await ctx.close();
  }
});

test('readHostedEnv parses and validates hosted environment', () => {
  const defaults = readHostedEnv({});
  assert.equal(defaults.port, 8787);
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.cookieSecure, true);
  assert.equal(defaults.trustProxy, false);
  assert.equal(defaults.appOrigin, undefined);
  assert.equal(defaults.dataDir, resolve(ROOT, 'data'));

  const env = readHostedEnv({
    DATA_DIR: './data-x',
    PORT: '9000',
    HOST: '0.0.0.0',
    APP_ORIGIN: 'https://fit.example.com/some/path',
    COOKIE_SECURE: '0',
    TRUST_PROXY: '1',
  });
  assert.equal(env.dataDir, resolve('./data-x'));
  assert.equal(env.port, 9000);
  assert.equal(env.host, '0.0.0.0');
  assert.equal(env.appOrigin, 'https://fit.example.com');
  assert.equal(env.cookieSecure, false);
  assert.equal(env.trustProxy, true);

  assert.equal(readHostedEnv({ HOST: '   ' }).host, '127.0.0.1');
  assert.equal(readHostedEnv({ HOST: '::' }).host, '::');

  assert.throws(() => readHostedEnv({ PORT: '0' }), /PORT/);
  assert.throws(() => readHostedEnv({ PORT: 'abc' }), /PORT/);
  assert.throws(() => readHostedEnv({ HOST: 'http://0.0.0.0' }), /HOST/);
  assert.throws(() => readHostedEnv({ HOST: '0.0.0.0/1' }), /HOST/);
  assert.throws(() => readHostedEnv({ HOST: 'a b' }), /HOST/);
  assert.throws(() => readHostedEnv({ APP_ORIGIN: 'ftp://x' }), /APP_ORIGIN/);
  assert.throws(() => readHostedEnv({ APP_ORIGIN: 'not a url' }), /APP_ORIGIN/);
  assert.throws(() => readHostedEnv({ COOKIE_SECURE: 'maybe' }), /COOKIE_SECURE/);
  assert.throws(() => readHostedEnv({ TRUST_PROXY: 'maybe' }), /TRUST_PROXY/);
});
