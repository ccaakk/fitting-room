import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { LoginLimiter } from '../src/auth.ts';
import { ROOT, type AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { getRunById, listSpriteRunsBySourceRunIds, monthlySpendCny, reserveRun, settleRun } from '../src/run-store.ts';
import { readHostedEnv } from '../src/server.ts';
import type { AssetMap, OotdSpriteRunRecord, PoseRunRecord, RunRecord, ShotRunRecord, WardrobeRunRecord } from '../src/types.ts';
import type { VisionStreamEvent } from '../src/wardrobe-vision-stream.ts';
import type { OotdShotInput } from '../src/ootd.ts';
import type { OotdPlanInput } from '../src/ootd-plan.ts';
import type { OotdShotSpriteInput } from '../src/ootd-sprite.ts';
import type { OotdPlanShot } from '../src/looksets.ts';
import { createUserWithPassword, getUserByUsername } from '../src/users.ts';
import { createUserWardrobeStore } from '../src/user-data.ts';
import { createPreviewServer, WEB_HOST, type HostedConfig } from '../src/web.ts';
import type { ModelPhotoCheckInput } from '../src/model-photo-check.ts';
import { pruneExpiredTemporaryWardrobe, WardrobeStoreRegistry } from '../src/wardrobe-registry.ts';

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
      protocol: 'media',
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

async function jpegBytes(color = '#ff0000'): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).jpeg().toBuffer();
}

async function jpegDataUrl(color = '#ff0000'): Promise<string> {
  const bytes = await jpegBytes(color);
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
  /** 覆盖服务端基础配置（例如启用视觉模型）。 */
  config?: AppConfig;
  /** 让测试拿到服务端实际使用的衣柜注册表，验证 Web 与清理共用 Store。 */
  onWardrobeStores?: (registry: WardrobeStoreRegistry) => void;
}

function ootdConfig(): AppConfig {
  const config = makeConfig();
  return {
    ...config,
    relay: { ...config.relay, visionModel: 'vision-model', visionUnitCostCny: 0.01 },
  };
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
  const extraDeps = { ...(options.extraDeps ?? {}) };
  if (!('checkModelPhoto' in extraDeps)) {
    // 默认注入“全身校验通过” stub，避免大部分托管用例依赖真实视觉模型；显式传 undefined 可走真实模块。
    extraDeps.checkModelPhoto = async () => ({ status: 'passed', imageSize: { width: 8, height: 8 } });
  }
  if (options.onWardrobeStores) {
    const registry = new WardrobeStoreRegistry((userId) => createUserWardrobeStore(db, dir, userId));
    options.onWardrobeStores(registry);
    extraDeps.wardrobeStores = registry;
  }
  const server: Server = createPreviewServer({
    config: options.config ?? makeConfig(),
    assets: ASSETS,
    ...extraDeps,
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
    const headPage = await call(ctx.port, 'HEAD', '/');
    assert.equal(headPage.status, 200);
    assert.equal(headPage.json, '');
    assert.equal((await call(ctx.port, 'HEAD', '/healthz')).status, 200);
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

test('hosted bootstrap hides key details from regular users and relay settings are admin-only', async () => {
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
    assert.deepEqual(boot.json.relay.models, ['tt-image-2.5', 'tt-image-3', 'banana-3']);
    assert.equal(boot.json.relay.defaultModel, 'tt-image-2.5');
    assert.equal(boot.json.relay.preferredModel, null);
    assert.equal('modelsOverride' in boot.json.relay, false);
    // 普通用户也能拿到出图尺寸目录（用于渲染选择器），但不含管理员覆盖标记。
    assert.deepEqual(boot.json.relay.imageSize.default, { resolution: '2K', aspectRatio: '2:3' });
    assert.deepEqual(boot.json.relay.imageSize.resolutions, ['1K', '2K', '4K']);
    assert.ok(boot.json.relay.imageSize.aspectRatios.includes('9:16'));
    assert.equal('imageSizeOverride' in boot.json.relay, false);
    assert.equal(JSON.stringify(boot.json).includes('fake-key'), false);

    const put = await call(ctx.port, 'PUT', '/api/settings/relay', { cookie, body: { model: 'x' } });
    assert.equal(put.status, 403);
    const del = await call(ctx.port, 'DELETE', '/api/settings/relay', { cookie });
    assert.equal(del.status, 403);

    const profileBody = { name: '普通用户配置', model: 'tt-image-3', protocol: 'media' };
    assert.equal((await call(ctx.port, 'GET', '/api/settings/relay/profiles', { cookie })).status, 403);
    assert.equal(
      (await call(ctx.port, 'POST', '/api/settings/relay/profiles', { cookie, body: profileBody })).status,
      403,
    );
    assert.equal(
      (await call(ctx.port, 'GET', '/api/settings/relay/profiles/rp_x', { cookie })).status,
      403,
    );
    assert.equal(
      (await call(ctx.port, 'PUT', '/api/settings/relay/profiles/rp_x', { cookie, body: profileBody })).status,
      403,
    );
    assert.equal(
      (await call(ctx.port, 'DELETE', '/api/settings/relay/profiles/rp_x', { cookie })).status,
      403,
    );
  } finally {
    await ctx.close();
  }
});

test('admin relay settings are shared with all users, persisted across restarts and reset to .env', async () => {
  const ctx = await startHosted();
  let restarted: HostedCtx | undefined;
  let stopped = false;
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');

    // 管理员 bootstrap 拿到完整展示对象（含地址/是否已配置），但不含明文 Key。
    const adminBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: adminCookie });
    assert.equal(adminBoot.status, 200);
    assert.equal(adminBoot.json.relay.baseUrl, 'https://relay.invalid');
    assert.equal(adminBoot.json.relay.visionBaseUrl, '');
    assert.equal(adminBoot.json.relay.keyConfigured, true);
    assert.equal(adminBoot.json.relay.overrideActive, false);
    assert.equal(adminBoot.json.relay.versionOverride, false);
    assert.equal(adminBoot.json.relay.protocol, 'media');
    assert.deepEqual(adminBoot.json.relay.models, [
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(adminBoot.json.relay.modelsOverride, false);
    assert.equal(JSON.stringify(adminBoot.json).includes('fake-key'), false);

    const sharedKey = 'shared-secret-key-987654';
    const put = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        apiKey: sharedKey,
        baseUrl: 'https://shared.example/v1/',
        model: 'tt-image-3',
        visionModel: 'vision-shared',
        visionBaseUrl: 'https://vision-shared.example/v1beta/',
      },
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    assert.equal(put.json.relay.model, 'tt-image-3');
    assert.equal(put.json.relay.baseUrl, 'https://shared.example');
    assert.equal(put.json.relay.visionModel, 'vision-shared');
    assert.equal(put.json.relay.visionBaseUrl, 'https://vision-shared.example');
    assert.equal(put.json.relay.keyConfigured, true);
    assert.equal(put.json.relay.keyHint, '尾号 7654');
    assert.equal(put.json.relay.overrideActive, true);
    // 没传 models 时列表保持默认、不写入覆盖。
    assert.deepEqual(put.json.relay.models, [
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(put.json.relay.modelsOverride, false);
    assert.equal('budget' in put.json, false);
    assert.equal(JSON.stringify(put.json).includes(sharedKey), false);
    assert.equal(JSON.stringify(put.json).includes('fake-key'), false);

    // 普通用户立刻看到新模型与可选模型名列表，但拿不到地址/Key/协议/协议列表。
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot.json.relay.model, 'tt-image-3');
    assert.equal('baseUrl' in aliceBoot.json.relay, false);
    assert.equal('visionBaseUrl' in aliceBoot.json.relay, false);
    assert.equal('visionModel' in aliceBoot.json.relay, false);
    assert.equal(JSON.stringify(aliceBoot.json).includes('vision-shared.example'), false);
    assert.equal('keyConfigured' in aliceBoot.json.relay, false);
    assert.deepEqual(aliceBoot.json.relay.models, ['tt-image-2.5', 'tt-image-3', 'banana-3']);
    assert.equal(aliceBoot.json.relay.defaultModel, 'tt-image-3');
    assert.equal(aliceBoot.json.relay.preferredModel, null);
    assert.equal('modelsOverride' in aliceBoot.json.relay, false);
    assert.equal('protocol' in aliceBoot.json.relay, false);
    assert.equal(JSON.stringify(aliceBoot.json).includes(sharedKey), false);

    // 管理员维护 AI 模型列表（每模型带协议，兼容字符串条目）并切换模型。
    const customList = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        models: [
          { model: 'tt-image-3', protocol: 'media' },
          { model: ' gpt-image-1 ', protocol: 'gemini' },
          'banana-3',
          { model: 'tt-image-3', protocol: 'gemini' },
        ],
      },
    });
    assert.equal(customList.status, 200, JSON.stringify(customList.json));
    assert.deepEqual(customList.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-1', protocol: 'gemini' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(customList.json.relay.modelsOverride, true);
    assert.equal(customList.json.relay.model, 'tt-image-3');
    assert.equal(customList.json.relay.keyHint, '尾号 7654');

    const switched = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: { model: 'gpt-image-1' },
    });
    assert.equal(switched.status, 200, JSON.stringify(switched.json));
    assert.equal(switched.json.relay.model, 'gpt-image-1');
    assert.deepEqual(switched.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-1', protocol: 'gemini' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(switched.json.relay.modelsOverride, true);
    const aliceSwitched = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceSwitched.json.relay.model, 'gpt-image-1');
    assert.deepEqual(aliceSwitched.json.relay.models, ['tt-image-3', 'gpt-image-1', 'banana-3']);
    assert.equal('protocol' in aliceSwitched.json.relay, false);

    // 管理员切换接口协议，普通用户只看到模型信息、看不到协议。
    const protocolSwitched = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: { protocol: 'gemini' },
    });
    assert.equal(protocolSwitched.status, 200, JSON.stringify(protocolSwitched.json));
    assert.equal(protocolSwitched.json.relay.protocol, 'gemini');
    assert.equal(protocolSwitched.json.relay.model, 'gpt-image-1');
    assert.equal(protocolSwitched.json.relay.keyHint, '尾号 7654');
    const aliceProtocol = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceProtocol.json.relay.model, 'gpt-image-1');
    assert.equal('protocol' in aliceProtocol.json.relay, false);

    // 管理员配置视觉模型协议与候选列表（当前模型协议对齐）；普通用户仍看不到视觉协议与列表。
    assert.equal(adminBoot.json.relay.visionProtocol, 'openai-chat');
    assert.deepEqual(adminBoot.json.relay.visionModels, []);
    assert.equal(adminBoot.json.relay.visionModelsOverride, false);
    const visionSwitched = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        visionProtocol: 'gemini',
        visionModels: [{ model: 'vision-a', protocol: 'openai-chat' }, { model: 'vision-shared', protocol: 'gemini' }],
      },
    });
    assert.equal(visionSwitched.status, 200, JSON.stringify(visionSwitched.json));
    assert.equal(visionSwitched.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(visionSwitched.json.relay.visionModels, [
      { model: 'vision-a', protocol: 'openai-chat' },
      { model: 'vision-shared', protocol: 'gemini' },
    ]);
    assert.equal(visionSwitched.json.relay.visionModelsOverride, true);
    assert.equal(visionSwitched.json.relay.visionModel, 'vision-shared');
    const aliceVision = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal('visionProtocol' in aliceVision.json.relay, false);
    assert.equal('visionModels' in aliceVision.json.relay, false);
    assert.equal('visionModelsOverride' in aliceVision.json.relay, false);
    assert.equal(JSON.stringify(aliceVision.json).includes('vision-a'), false);

    // 非法模型列表/协议返回 400，且不改变已有设置。
    const beforeInvalid = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: adminCookie });
    const tooMany = Array.from({ length: 21 }, (_, index) => `model-${index + 1}`);
    for (const body of [
      { models: 'tt-image-3' },
      { models: [42] },
      { models: [null] },
      { models: [{ model: 42 }] },
      { models: [{ model: 'tt-image-3', protocol: 'turbo' }] },
      { models: [{ model: 'tt-image-3', protocol: 42 }] },
      { models: ['tt image'] },
      { models: [''] },
      { models: tooMany },
      { protocol: 'turbo' },
      { protocol: 42 },
      { visionBaseUrl: 'ftp://vision.example' },
      { visionBaseUrl: 42 },
      { visionModel: 42 },
      { visionProtocol: 'media' },
      { visionProtocol: 42 },
      { visionModels: 'vision-a' },
      { visionModels: [42] },
      { visionModels: [{ model: 'vision-a', protocol: 'turbo' }] },
      { visionModels: Array.from({ length: 21 }, (_, index) => `vision-${index + 1}`) },
      // 20 条候选 + 当前视觉模型不在列表 → 补入后 21 条，保存应 400。
      {
        visionModel: 'vision-extra',
        visionModels: Array.from({ length: 20 }, (_, index) => `vision-list-${index + 1}`),
      },
    ]) {
      const bad = await call(ctx.port, 'PUT', '/api/settings/relay', { cookie: adminCookie, body });
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    const afterInvalid = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: adminCookie });
    assert.deepEqual(afterInvalid.json.relay.models, beforeInvalid.json.relay.models);
    assert.equal(afterInvalid.json.relay.model, 'gpt-image-1');
    assert.equal(afterInvalid.json.relay.protocol, 'gemini');
    assert.equal(afterInvalid.json.relay.visionBaseUrl, 'https://vision-shared.example');
    assert.equal(afterInvalid.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(afterInvalid.json.relay.visionModels, [
      { model: 'vision-a', protocol: 'openai-chat' },
      { model: 'vision-shared', protocol: 'gemini' },
    ]);

    // 重启后设置与自定义模型列表仍在（持久化在 SQLite）。
    await ctx.stop();
    stopped = true;
    restarted = await startHosted({ dir: ctx.dir, seed: false });
    const adminCookie2 = await login(restarted.port, 'admin', 'admin-password-1');
    const aliceCookie2 = await login(restarted.port, 'alice', 'alice-password-1');
    const adminBoot2 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: adminCookie2 });
    assert.equal(adminBoot2.json.relay.model, 'gpt-image-1');
    assert.equal(adminBoot2.json.relay.baseUrl, 'https://shared.example');
    assert.equal(adminBoot2.json.relay.visionBaseUrl, 'https://vision-shared.example');
    assert.equal(adminBoot2.json.relay.visionModel, 'vision-shared');
    assert.equal(adminBoot2.json.relay.keyHint, '尾号 7654');
    assert.equal(adminBoot2.json.relay.overrideActive, true);
    assert.equal(adminBoot2.json.relay.protocol, 'gemini');
    assert.equal(adminBoot2.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(adminBoot2.json.relay.visionModels, [
      { model: 'vision-a', protocol: 'openai-chat' },
      { model: 'vision-shared', protocol: 'gemini' },
    ]);
    assert.equal(adminBoot2.json.relay.visionModelsOverride, true);
    assert.deepEqual(adminBoot2.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-1', protocol: 'gemini' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(adminBoot2.json.relay.modelsOverride, true);
    const aliceBoot2 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot2.json.relay.model, 'gpt-image-1');
    assert.deepEqual(aliceBoot2.json.relay.models, ['tt-image-3', 'gpt-image-1', 'banana-3']);

    // 只清空 AI 模型列表覆盖：回退默认列表（当前模型按当前协议自动补到最前），其他设置保持不变。
    const clearedList = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: { models: [] },
    });
    assert.equal(clearedList.status, 200, JSON.stringify(clearedList.json));
    assert.deepEqual(clearedList.json.relay.models, [
      { model: 'gpt-image-1', protocol: 'gemini' },
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(clearedList.json.relay.modelsOverride, false);
    assert.equal(clearedList.json.relay.model, 'gpt-image-1');
    assert.equal(clearedList.json.relay.protocol, 'gemini');
    assert.equal(clearedList.json.relay.baseUrl, 'https://shared.example');
    assert.equal(clearedList.json.relay.keyHint, '尾号 7654');
    assert.equal(clearedList.json.relay.overrideActive, true);
    const aliceBoot3 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot3.json.relay.model, 'gpt-image-1');
    assert.deepEqual(aliceBoot3.json.relay.models, ['gpt-image-1', 'tt-image-2.5', 'tt-image-3', 'banana-3']);

    // 清空视觉模型与视觉地址覆盖：接口返回空串，视觉请求回退图像中转地址。
    const clearedVision = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: { visionModel: '', visionBaseUrl: '' },
    });
    assert.equal(clearedVision.status, 200, JSON.stringify(clearedVision.json));
    assert.equal(clearedVision.json.relay.visionModel, '');
    assert.equal(clearedVision.json.relay.visionBaseUrl, '');
    assert.equal(clearedVision.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(clearedVision.json.relay.visionModels, [
      { model: 'vision-a', protocol: 'openai-chat' },
      { model: 'vision-shared', protocol: 'gemini' },
    ]);

    // 关闭视觉提交 null：接口返回空模型且保留候选/协议，运行配置里不再有 visionModel。
    const visionOff = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: { visionModel: null },
    });
    assert.equal(visionOff.status, 200, JSON.stringify(visionOff.json));
    assert.equal(visionOff.json.relay.visionModel, '');
    assert.equal(visionOff.json.relay.visionConfigured, false);
    assert.equal(visionOff.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(visionOff.json.relay.visionModels, [
      { model: 'vision-a', protocol: 'openai-chat' },
      { model: 'vision-shared', protocol: 'gemini' },
    ]);
    // 关闭视觉后候选列表不补当前模型，20 条以内照常保存；null 恢复默认列表。
    const visionListReset = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: { visionModels: null },
    });
    assert.equal(visionListReset.status, 200, JSON.stringify(visionListReset.json));
    assert.equal(visionListReset.json.relay.visionModelsOverride, false);
    assert.deepEqual(visionListReset.json.relay.visionModels, []);
    assert.equal(visionListReset.json.relay.visionModel, '');

    // 恢复 .env 默认值。
    const reset = await call(restarted.port, 'DELETE', '/api/settings/relay', { cookie: adminCookie2 });
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    assert.equal(reset.json.relay.model, 'tt-image-2.5');
    assert.equal(reset.json.relay.baseUrl, 'https://relay.invalid');
    assert.equal(reset.json.relay.visionBaseUrl, '');
    assert.equal(reset.json.relay.keyConfigured, true);
    assert.equal(reset.json.relay.overrideActive, false);
    assert.equal(reset.json.relay.protocol, 'media');
    assert.equal(reset.json.relay.visionProtocol, 'openai-chat');
    assert.deepEqual(reset.json.relay.visionModels, []);
    assert.equal(reset.json.relay.visionModelsOverride, false);
    assert.deepEqual(reset.json.relay.models, [
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(reset.json.relay.modelsOverride, false);
    const aliceBoot4 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot4.json.relay.model, 'tt-image-2.5');
  } finally {
    if (restarted) await restarted.close();
    else if (!stopped) await ctx.close();
    else rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a temp-password admin cannot change shared relay settings before changing password', async () => {
  const ctx = await startHosted();
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const created = await call(ctx.port, 'POST', '/api/admin/users', {
      cookie: adminCookie,
      body: { username: 'eve', isAdmin: true },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const cookie = await login(ctx.port, 'eve', created.json.tempPassword as string);
    const res = await call(ctx.port, 'PUT', '/api/settings/relay', { cookie, body: { model: 'x' } });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'password_change_required');
    const profileList = await call(ctx.port, 'GET', '/api/settings/relay/profiles', { cookie });
    assert.equal(profileList.status, 403);
    assert.equal(profileList.json.code, 'password_change_required');
    const profileCreate = await call(ctx.port, 'POST', '/api/settings/relay/profiles', {
      cookie,
      body: { name: '临时管理员配置', model: 'tt-image-3', protocol: 'media' },
    });
    assert.equal(profileCreate.status, 403);
    assert.equal(profileCreate.json.code, 'password_change_required');
  } finally {
    await ctx.close();
  }
});

test('try-on uses the shared relay settings saved by the admin', async () => {
  const seen: Array<{ apiKey?: string; baseUrl: string; model: string; version: string }> = [];
  const ctx = await startHosted({
    extraDeps: {
      execute: async (_plan: unknown, liveConfig: AppConfig): Promise<RunRecord> => {
        seen.push({ ...liveConfig.relay });
        return {
          kind: 'tryon',
          runId: 'shared-settings-run',
          caseId: 'shared-settings-case',
          provider: 'relay',
          mode: 'single',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 10,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: '中转 single · 共享设置测试',
        };
      },
    },
  });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const saved = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: { apiKey: 'shared-tryon-key-555555', baseUrl: 'https://shared.example', model: 'tt-image-3' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));

    const tryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon.status, 200, JSON.stringify(tryon.json));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.apiKey, 'shared-tryon-key-555555');
    assert.equal(seen[0]!.baseUrl, 'https://shared.example');
    assert.equal(seen[0]!.model, 'tt-image-3');
  } finally {
    await ctx.close();
  }
});

test('hosted relay profiles are admin-only, apply their own shared key and persist across restarts', async () => {
  const seen: Array<{ apiKey?: string; baseUrl: string; model: string; version: string }> = [];
  const extraDeps = {
    execute: async (_plan: unknown, liveConfig: AppConfig): Promise<RunRecord> => {
      seen.push({ ...liveConfig.relay });
      const now = new Date().toISOString();
      return {
        kind: 'tryon',
        runId: 'hosted-profile-run',
        caseId: 'hosted-profile-case',
        provider: 'relay',
        mode: 'single',
        startedAt: now,
        finishedAt: now,
        durationMs: 10,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '中转 single · 托管配置测试',
      };
    },
  };
  const ctx = await startHosted({ extraDeps });
  let restarted: HostedCtx | undefined;
  let stopped = false;
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const profileKey = 'hosted-profile-key-123456';
    const profileVisionKey = 'hosted-vision-key-abcdef';
    const profileBody = {
      name: '托管主配置',
      baseUrl: 'https://hosted-profile.example/v1/',
      model: 'tt-image-3',
      protocol: 'gemini',
      version: 'flare',
      models: [
        { model: 'tt-image-3', protocol: 'gemini' },
        { model: 'banana-3', protocol: 'gemini' },
      ],
      visionModel: 'vision-hosted',
      visionBaseUrl: 'https://vision-hosted-profile.example/v1/',
      apiKey: profileKey,
      visionApiKey: profileVisionKey,
    };

    const noClientHeader = await call(ctx.port, 'POST', '/api/settings/relay/profiles', {
      cookie: adminCookie,
      headers: { 'X-FR-Client': '' },
      body: profileBody,
    });
    assert.equal(noClientHeader.status, 403);

    const created = await call(ctx.port, 'POST', '/api/settings/relay/profiles', {
      cookie: adminCookie,
      body: profileBody,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const profile = created.json.profile;
    assert.equal(profile.name, '托管主配置');
    assert.equal(profile.baseUrl, 'https://hosted-profile.example');
    assert.equal(profile.visionBaseUrl, 'https://vision-hosted-profile.example');
    assert.equal(profile.keyConfigured, true);
    assert.equal(profile.keyHint, '尾号 3456');
    assert.equal(profile.visionKeyConfigured, true);
    assert.equal(profile.visionKeyHint, '尾号 cdef');
    assert.equal('apiKey' in profile, false);
    assert.equal('visionApiKey' in profile, false);
    assert.equal(JSON.stringify(created.json).includes(profileKey), false);
    assert.equal(JSON.stringify(created.json).includes(profileVisionKey), false);

    assert.equal(
      (await call(ctx.port, 'GET', '/api/settings/relay/profiles', { cookie: aliceCookie })).status,
      403,
    );
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot.status, 200);
    const aliceBootJson = JSON.stringify(aliceBoot.json);
    assert.equal(aliceBootJson.includes(profileKey), false);
    assert.equal(aliceBootJson.includes(profileVisionKey), false);
    assert.equal('visionKeyConfigured' in aliceBoot.json.relay, false);
    assert.equal(aliceBootJson.includes('托管主配置'), false);
    assert.equal(aliceBootJson.includes('vision-hosted-profile.example'), false);
    assert.equal('profiles' in aliceBoot.json, false);

    const applied = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        baseUrl: profile.baseUrl,
        model: profile.model,
        protocol: profile.protocol,
        version: profile.version,
        models: profile.models,
        visionModel: profile.visionModel,
        visionBaseUrl: profile.visionBaseUrl,
        apiKeyFromProfileId: profile.id,
        visionApiKeyFromProfileId: profile.id,
      },
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.equal(applied.json.relay.model, 'tt-image-3');
    assert.equal(applied.json.relay.baseUrl, 'https://hosted-profile.example');
    assert.equal(applied.json.relay.visionBaseUrl, 'https://vision-hosted-profile.example');
    assert.equal(applied.json.relay.protocol, 'gemini');
    assert.equal(applied.json.relay.version, 'flare');
    assert.equal(applied.json.relay.keyHint, '尾号 3456');
    assert.equal(applied.json.relay.visionKeyConfigured, true);
    assert.equal(applied.json.relay.visionKeyHint, '尾号 cdef');
    assert.equal(JSON.stringify(applied.json).includes(profileKey), false);
    assert.equal(JSON.stringify(applied.json).includes(profileVisionKey), false);

    // 普通用户的试衣请求立即使用这套配置里的共享 Key 与地址。
    const tryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon.status, 200, JSON.stringify(tryon.json));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.apiKey, profileKey);
    assert.equal(seen[0]!.baseUrl, 'https://hosted-profile.example');
    assert.equal(seen[0]!.model, 'tt-image-3');
    assert.equal(seen[0]!.version, 'flare');

    // 恢复 .env 只清当前生效设置，不删除已保存配置。
    const reset = await call(ctx.port, 'DELETE', '/api/settings/relay', { cookie: adminCookie });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.relay.visionBaseUrl, '');
    const afterReset = await call(ctx.port, 'GET', '/api/settings/relay/profiles', { cookie: adminCookie });
    assert.equal(afterReset.status, 200);
    assert.deepEqual(afterReset.json.profiles.map((item: { name: string }) => item.name), ['托管主配置']);

    await ctx.stop();
    stopped = true;
    restarted = await startHosted({ dir: ctx.dir, seed: false, extraDeps });
    const adminCookie2 = await login(restarted.port, 'admin', 'admin-password-1');
    const aliceCookie2 = await login(restarted.port, 'alice', 'alice-password-1');
    const persisted = await call(restarted.port, 'GET', '/api/settings/relay/profiles', { cookie: adminCookie2 });
    assert.equal(persisted.status, 200);
    assert.deepEqual(persisted.json.profiles.map((item: { name: string }) => item.name), ['托管主配置']);
    assert.equal(persisted.json.profiles[0].keyConfigured, true);
    assert.equal(persisted.json.profiles[0].visionKeyConfigured, true);
    assert.equal(persisted.json.profiles[0].visionKeyHint, '尾号 cdef');
    assert.equal(persisted.json.profiles[0].visionBaseUrl, 'https://vision-hosted-profile.example');
    assert.equal(JSON.stringify(persisted.json).includes(profileKey), false);
    assert.equal(JSON.stringify(persisted.json).includes(profileVisionKey), false);

    const reapplied = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: {
        baseUrl: persisted.json.profiles[0].baseUrl,
        model: persisted.json.profiles[0].model,
        protocol: persisted.json.profiles[0].protocol,
        version: persisted.json.profiles[0].version,
        models: persisted.json.profiles[0].models,
        visionModel: persisted.json.profiles[0].visionModel,
        visionBaseUrl: persisted.json.profiles[0].visionBaseUrl,
        apiKeyFromProfileId: persisted.json.profiles[0].id,
        visionApiKeyFromProfileId: persisted.json.profiles[0].id,
      },
    });
    assert.equal(reapplied.status, 200, JSON.stringify(reapplied.json));
    assert.equal(reapplied.json.relay.keyHint, '尾号 3456');
    assert.equal(reapplied.json.relay.visionKeyConfigured, true);
    assert.equal(reapplied.json.relay.visionKeyHint, '尾号 cdef');
    assert.equal(JSON.stringify(reapplied.json).includes(profileVisionKey), false);
    assert.equal(reapplied.json.relay.visionBaseUrl, 'https://vision-hosted-profile.example');
    const adminBoot = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: adminCookie2 });
    assert.equal(adminBoot.json.relay.keyHint, '尾号 3456');
    assert.equal(adminBoot.json.relay.visionKeyConfigured, true);
    assert.equal(adminBoot.json.relay.baseUrl, 'https://hosted-profile.example');
    assert.equal(adminBoot.json.relay.visionBaseUrl, 'https://vision-hosted-profile.example');
    const aliceBoot2 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(JSON.stringify(aliceBoot2.json).includes(profileKey), false);
    assert.equal(JSON.stringify(aliceBoot2.json).includes(profileVisionKey), false);
    assert.equal('visionKeyConfigured' in aliceBoot2.json.relay, false);
    assert.equal(JSON.stringify(aliceBoot2.json).includes('vision-hosted-profile.example'), false);
    assert.equal(JSON.stringify(aliceBoot2.json).includes('托管主配置'), false);
  } finally {
    if (restarted) await restarted.close();
    else if (!stopped) await ctx.close();
    else rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('regular users pick their own catalog model and protocol; isolation and admin default hold', async () => {
  const seenTryon: Array<{ model: string; protocol: string; version: string }> = [];
  const seenPose: Array<{ model: string; protocol: string; version: string }> = [];
  const poseImage = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#00ff00' } })
    .jpeg()
    .toBuffer();
  let tryonSeq = 0;
  let poseSeq = 0;
  const extraDeps = {
    execute: async (_plan: unknown, liveConfig: AppConfig): Promise<RunRecord> => {
      const relay = liveConfig.relay;
      seenTryon.push({ model: relay.model, protocol: relay.protocol, version: relay.version });
      const now = new Date().toISOString();
      tryonSeq += 1;
      return {
        kind: 'tryon',
        runId: `pref-tryon-${tryonSeq}`,
        caseId: `pref-case-${tryonSeq}`,
        provider: 'relay',
        mode: 'single',
        startedAt: now,
        finishedAt: now,
        durationMs: 10,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: `${relay.model} · ${relay.protocol}`,
      };
    },
    generatePose: async (input: {
      modelId: string;
      preset: { id: string };
      config: AppConfig;
    }): Promise<{ record: PoseRunRecord; image?: Buffer }> => {
      const relay = input.config.relay;
      seenPose.push({ model: relay.model, protocol: relay.protocol, version: relay.version });
      const now = new Date().toISOString();
      poseSeq += 1;
      return {
        record: {
          kind: 'pose',
          runId: `pref-pose-${poseSeq}`,
          modelId: input.modelId,
          presetId: input.preset.id,
          provider: 'relay',
          startedAt: now,
          finishedAt: now,
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: `${relay.model} · ${relay.protocol}`,
        },
        image: poseImage,
      };
    },
  };
  const ctx = await startHosted({ extraDeps });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const saved = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        model: 'tt-image-3',
        protocol: 'media',
        models: [
          { model: 'tt-image-3', protocol: 'media' },
          { model: 'banana-3', protocol: 'gemini' },
        ],
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.relay.model, 'tt-image-3');
    assert.equal(saved.json.relay.protocol, 'media');

    // 未选择时普通用户跟随管理员默认，能看到可选模型名与默认模型，但看不到协议/Key/地址。
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot.json.relay.model, 'tt-image-3');
    assert.equal(aliceBoot.json.relay.version, 'flare');
    assert.equal(aliceBoot.json.relay.defaultModel, 'tt-image-3');
    assert.equal(aliceBoot.json.relay.preferredModel, null);
    assert.deepEqual(aliceBoot.json.relay.models, ['tt-image-3', 'banana-3']);
    assert.equal('protocol' in aliceBoot.json.relay, false);
    assert.equal('modelsOverride' in aliceBoot.json.relay, false);
    assert.equal('keyHint' in aliceBoot.json.relay, false);
    assert.equal('baseUrl' in aliceBoot.json.relay, false);

    // 校验：未登录 401、管理员 403、方法不对 405、不在目录里的模型 400、非文本 400。
    assert.equal((await call(ctx.port, 'PUT', '/api/me/model', { body: { model: 'banana-3' } })).status, 401);
    const adminPick = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: adminCookie,
      body: { model: 'banana-3' },
    });
    assert.equal(adminPick.status, 403);
    assert.match(adminPick.json.error, /管理员/);
    assert.equal(
      (await call(ctx.port, 'POST', '/api/me/model', { cookie: aliceCookie, body: { model: 'banana-3' } })).status,
      405,
    );
    assert.equal(
      (await call(ctx.port, 'PUT', '/api/me/model', { cookie: aliceCookie, body: { model: 'not-in-list' } })).status,
      400,
    );
    assert.equal(
      (await call(ctx.port, 'PUT', '/api/me/model', { cookie: aliceCookie, body: { model: 42 } })).status,
      400,
    );

    // alice 选择 banana-3：使用该条目的协议 gemini（版本按模型名推断 sunburst）。
    const picked = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: aliceCookie,
      body: { model: 'banana-3' },
    });
    assert.equal(picked.status, 200, JSON.stringify(picked.json));
    assert.equal(picked.json.relay.model, 'banana-3');
    assert.equal(picked.json.relay.version, 'sunburst');
    assert.equal(picked.json.relay.defaultModel, 'tt-image-3');
    assert.equal(picked.json.relay.preferredModel, 'banana-3');
    assert.equal(picked.json.relay.unitCostCny, 0.2);
    assert.deepEqual(picked.json.relay.models, ['tt-image-3', 'banana-3']);
    assert.equal(JSON.stringify(picked.json).includes('gemini'), false);
    assert.equal(JSON.stringify(picked.json).includes('protocol'), false);

    const aliceBoot2 = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot2.json.relay.model, 'banana-3');
    assert.equal(aliceBoot2.json.relay.version, 'sunburst');
    assert.equal(aliceBoot2.json.relay.preferredModel, 'banana-3');
    assert.equal(aliceBoot2.json.relay.defaultModel, 'tt-image-3');
    assert.equal(aliceBoot2.json.relay.unitCostCny, 0.2);
    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    assert.equal(bobBoot.json.relay.model, 'tt-image-3');
    assert.equal(bobBoot.json.relay.preferredModel, null);
    assert.equal(bobBoot.json.relay.unitCostCny, 0.05);

    // alice 的试衣/姿势使用 banana-3 + gemini；bob 和管理员仍用全局默认 tt-image-3 + media。
    const aliceTryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(aliceTryon.status, 200, JSON.stringify(aliceTryon.json));
    assert.deepEqual(seenTryon.at(-1), { model: 'banana-3', protocol: 'gemini', version: 'sunburst' });

    const bobTryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: bobCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(bobTryon.status, 200, JSON.stringify(bobTryon.json));
    assert.deepEqual(seenTryon.at(-1), { model: 'tt-image-3', protocol: 'media', version: 'flare' });

    const adminTryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: adminCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(adminTryon.status, 200, JSON.stringify(adminTryon.json));
    assert.deepEqual(seenTryon.at(-1), { model: 'tt-image-3', protocol: 'media', version: 'flare' });

    const aliceModel = await call(ctx.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: 'AliceModel', dataUrl: await jpegDataUrl() },
    });
    assert.equal(aliceModel.status, 200, JSON.stringify(aliceModel.json));
    const alicePose = await call(ctx.port, 'POST', `/api/models/${aliceModel.json.model.id}/poses`, {
      cookie: aliceCookie,
      body: { presetId: 'hand-hip' },
    });
    assert.equal(alicePose.status, 200, JSON.stringify(alicePose.json));
    assert.deepEqual(seenPose.at(-1), { model: 'banana-3', protocol: 'gemini', version: 'sunburst' });

    const bobModel = await call(ctx.port, 'POST', '/api/models', {
      cookie: bobCookie,
      body: { name: 'BobModel', dataUrl: await jpegDataUrl() },
    });
    assert.equal(bobModel.status, 200, JSON.stringify(bobModel.json));
    const bobPose = await call(ctx.port, 'POST', `/api/models/${bobModel.json.model.id}/poses`, {
      cookie: bobCookie,
      body: { presetId: 'hand-hip' },
    });
    assert.equal(bobPose.status, 200, JSON.stringify(bobPose.json));
    assert.deepEqual(seenPose.at(-1), { model: 'tt-image-3', protocol: 'media', version: 'flare' });

    // minimax 系列：用户选用后版本自动落到 standard，不再把 flare 传给中转。
    const withMinimax = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        models: [
          { model: 'tt-image-3', protocol: 'media' },
          { model: 'banana-3', protocol: 'gemini' },
          { model: 'minimax-h3-image', protocol: 'media' },
        ],
      },
    });
    assert.equal(withMinimax.status, 200, JSON.stringify(withMinimax.json));
    const bobPickMinimax = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: bobCookie,
      body: { model: 'minimax-h3-image' },
    });
    assert.equal(bobPickMinimax.status, 200, JSON.stringify(bobPickMinimax.json));
    assert.equal(bobPickMinimax.json.relay.version, 'standard');
    assert.equal(bobPickMinimax.json.relay.unitCostCny, 0.05);
    const bobMinimaxTryon = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: bobCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(bobMinimaxTryon.status, 200, JSON.stringify(bobMinimaxTryon.json));
    assert.deepEqual(seenTryon.at(-1), { model: 'minimax-h3-image', protocol: 'media', version: 'standard' });
  } finally {
    await ctx.close();
  }
});

test('preferred model persists per account, falls back when removed, resurrects and clears to default', async () => {
  const seen: Array<{ model: string; protocol: string; version: string }> = [];
  let seq = 0;
  const extraDeps = {
    execute: async (_plan: unknown, liveConfig: AppConfig): Promise<RunRecord> => {
      const relay = liveConfig.relay;
      seen.push({ model: relay.model, protocol: relay.protocol, version: relay.version });
      const now = new Date().toISOString();
      seq += 1;
      return {
        kind: 'tryon',
        runId: `pref-persist-${seq}`,
        caseId: `pref-persist-case-${seq}`,
        provider: 'relay',
        mode: 'single',
        startedAt: now,
        finishedAt: now,
        durationMs: 10,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: `${relay.model} · ${relay.protocol}`,
      };
    },
  };
  const ctx = await startHosted({ extraDeps });
  let restarted: HostedCtx | undefined;
  let stopped = false;
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const saved = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: {
        model: 'tt-image-3',
        protocol: 'media',
        models: [
          { model: 'tt-image-3', protocol: 'media' },
          { model: 'banana-3', protocol: 'gemini' },
          { model: 'gpt-image-2.6-flare', protocol: 'openai-images' },
          { model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' },
        ],
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const picked = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: aliceCookie,
      body: { model: 'banana-3' },
    });
    assert.equal(picked.status, 200, JSON.stringify(picked.json));
    const tryon1 = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon1.status, 200, JSON.stringify(tryon1.json));
    assert.deepEqual(seen.at(-1), { model: 'banana-3', protocol: 'gemini', version: 'sunburst' });

    // 普通用户选择带 openai-images 协议的模型时，按条目的协议调用。
    const pickedImages = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: aliceCookie,
      body: { model: 'gpt-image-2.6-flare' },
    });
    assert.equal(pickedImages.status, 200, JSON.stringify(pickedImages.json));
    const tryonImages = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryonImages.status, 200, JSON.stringify(tryonImages.json));
    assert.deepEqual(seen.at(-1), { model: 'gpt-image-2.6-flare', protocol: 'openai-images', version: 'flare' });

    // 普通用户选择带 openai-images-sync 协议的模型时，同样按条目的协议调用。
    const pickedSync = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: aliceCookie,
      body: { model: 'gpt-image-2.6-sunburst' },
    });
    assert.equal(pickedSync.status, 200, JSON.stringify(pickedSync.json));
    const tryonSync = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryonSync.status, 200, JSON.stringify(tryonSync.json));
    assert.deepEqual(seen.at(-1), { model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync', version: 'flare' });
    // 切回 banana-3，后续偏好持久化断言沿用原流程。
    const repicked = await call(ctx.port, 'PUT', '/api/me/model', {
      cookie: aliceCookie,
      body: { model: 'banana-3' },
    });
    assert.equal(repicked.status, 200, JSON.stringify(repicked.json));

    // 重启后偏好仍在并继续生效。
    await ctx.stop();
    stopped = true;
    restarted = await startHosted({ dir: ctx.dir, seed: false, extraDeps });
    const adminCookie2 = await login(restarted.port, 'admin', 'admin-password-1');
    const aliceCookie2 = await login(restarted.port, 'alice', 'alice-password-1');
    const aliceBoot2 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot2.json.relay.model, 'banana-3');
    assert.equal(aliceBoot2.json.relay.preferredModel, 'banana-3');
    assert.equal(aliceBoot2.json.relay.defaultModel, 'tt-image-3');
    const tryon2 = await call(restarted.port, 'POST', '/api/tryon', {
      cookie: aliceCookie2,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon2.status, 200, JSON.stringify(tryon2.json));
    assert.deepEqual(seen.at(-1), { model: 'banana-3', protocol: 'gemini', version: 'sunburst' });

    // 管理员移除 banana-3：alice 回退全局默认，但数据库仍记住她的偏好（重新加回后恢复）。
    const removed = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: { models: [{ model: 'tt-image-3', protocol: 'media' }] },
    });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    const stored = restarted.db.prepare('SELECT preferred_model FROM users WHERE username = ?').get('alice') as {
      preferred_model: string | null;
    };
    assert.equal(stored.preferred_model, 'banana-3');
    const aliceBoot3 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot3.json.relay.model, 'tt-image-3');
    assert.equal(aliceBoot3.json.relay.preferredModel, null);
    assert.equal(aliceBoot3.json.relay.defaultModel, 'tt-image-3');
    assert.deepEqual(aliceBoot3.json.relay.models, ['tt-image-3']);
    const tryon3 = await call(restarted.port, 'POST', '/api/tryon', {
      cookie: aliceCookie2,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon3.status, 200, JSON.stringify(tryon3.json));
    assert.deepEqual(seen.at(-1), { model: 'tt-image-3', protocol: 'media', version: 'flare' });

    // 重新加回 banana-3：历史偏好恢复生效。
    const readded = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: {
        models: [
          { model: 'tt-image-3', protocol: 'media' },
          { model: 'banana-3', protocol: 'gemini' },
        ],
      },
    });
    assert.equal(readded.status, 200, JSON.stringify(readded.json));
    const aliceBoot4 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot4.json.relay.model, 'banana-3');
    assert.equal(aliceBoot4.json.relay.preferredModel, 'banana-3');
    const tryon4 = await call(restarted.port, 'POST', '/api/tryon', {
      cookie: aliceCookie2,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon4.status, 200, JSON.stringify(tryon4.json));
    assert.deepEqual(seen.at(-1), { model: 'banana-3', protocol: 'gemini', version: 'sunburst' });

    // 空串清除偏好：立即回到管理员默认，后续管理员改默认时继续跟随。
    const cleared = await call(restarted.port, 'PUT', '/api/me/model', {
      cookie: aliceCookie2,
      body: { model: '' },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal(cleared.json.relay.model, 'tt-image-3');
    assert.equal(cleared.json.relay.version, 'flare');
    assert.equal(cleared.json.relay.preferredModel, null);
    assert.equal(cleared.json.relay.defaultModel, 'tt-image-3');
    const aliceBoot5 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot5.json.relay.model, 'tt-image-3');
    assert.equal(aliceBoot5.json.relay.preferredModel, null);

    const changedDefault = await call(restarted.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie2,
      body: { model: 'banana-3', protocol: 'gemini' },
    });
    assert.equal(changedDefault.status, 200, JSON.stringify(changedDefault.json));
    const aliceBoot6 = await call(restarted.port, 'GET', '/api/bootstrap', { cookie: aliceCookie2 });
    assert.equal(aliceBoot6.json.relay.model, 'banana-3');
    assert.equal(aliceBoot6.json.relay.preferredModel, null);
    assert.equal(aliceBoot6.json.relay.defaultModel, 'banana-3');
    const tryon5 = await call(restarted.port, 'POST', '/api/tryon', {
      cookie: aliceCookie2,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(tryon5.status, 200, JSON.stringify(tryon5.json));
    assert.deepEqual(seen.at(-1), { model: 'banana-3', protocol: 'gemini', version: 'sunburst' });
  } finally {
    if (restarted) await restarted.close();
    else if (!stopped) await ctx.close();
    else rmSync(ctx.dir, { recursive: true, force: true });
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

    const bobList = await call(ctx.port, 'GET', '/api/wardrobe', { cookie: bobCookie });
    assert.equal(bobList.json.items.length, 0);
    assert.equal(bobList.json.matched, 0);
    assert.deepEqual(bobList.json.colors, []);
    const aliceList = await call(ctx.port, 'GET', '/api/wardrobe', { cookie: aliceCookie });
    assert.equal(aliceList.json.items.length, 1);
    assert.equal(aliceList.json.matched, 1);
    assert.equal(aliceList.json.hasMore, false);
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe?q=zzz', { cookie: aliceCookie })).json.matched, 0);
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe?category=tops', { cookie: aliceCookie })).json.matched, 1);
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe?subcategory=tshirt', { cookie: aliceCookie })).json.matched, 1);
    assert.equal(
      (await call(ctx.port, 'GET', '/api/wardrobe?category=tops&subcategory=tshirt', { cookie: aliceCookie })).json.matched,
      1,
    );
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe?subcategory=jeans', { cookie: aliceCookie })).json.matched, 0);
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe?subcategory=tshirt', { cookie: bobCookie })).json.matched, 0);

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

test('hosted wardrobe cleanup shares the server store snapshot and never resurrects expired rows', async () => {
  let registry: WardrobeStoreRegistry | undefined;
  const ctx = await startHosted({ onWardrobeStores: (value) => { registry = value; } });
  try {
    assert.ok(registry);
    // 预置一条到期的临时记录；首次列表请求会把用户衣柜加载进服务端注册表。
    ctx.db
      .prepare(
        `INSERT INTO wardrobe_items (id, user_id, category, subcategory, images_json, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('wd-expired', ctx.aliceId, 'tops', 'tshirt', '{}', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const hidden = await call(ctx.port, 'GET', '/api/wardrobe', { cookie: aliceCookie });
    assert.deepEqual(hidden.json.items, []);
    assert.deepEqual(hidden.json.counts, { permanent: 0, temporary: 0 });
    assert.ok(registry!.peek(ctx.aliceId));

    const pruned = pruneExpiredTemporaryWardrobe(ctx.db, registry!, {
      now: new Date('2026-01-03T00:00:00.000Z'),
    });
    assert.deepEqual(pruned, { usersChecked: 1, itemsDeleted: 1, errors: 0 });
    assert.equal(
      (ctx.db.prepare('SELECT COUNT(*) AS count FROM wardrobe_items').get() as { count: number }).count,
      0,
    );
    assert.equal((await call(ctx.port, 'GET', '/api/wardrobe?scope=temporary', { cookie: aliceCookie })).json.items.length, 0);

    // 清理后继续通过 Web 写入，整表保存不会把已删除的到期记录写回来。
    const added = await call(ctx.port, 'POST', '/api/wardrobe', {
      cookie: aliceCookie,
      body: { subcategory: 'tshirt', brand: 'Fresh', images: { front: await jpegDataUrl() } },
    });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    const ids = (ctx.db.prepare('SELECT id FROM wardrobe_items').all() as Array<{ id: string }>).map((row) => row.id);
    assert.deepEqual(ids, [added.json.item.id]);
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
      body: { name: '我的模特', dataUrl: await jpegDataUrl(), gender: 'female' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(created.json.model.gender, 'female');
    const modelId = created.json.model.id as string;

    assert.equal((await call(ctx.port, 'GET', `/media/model/${modelId}/source`, { cookie: aliceCookie })).status, 200);
    assert.equal((await call(ctx.port, 'GET', `/media/model/${modelId}/source`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'DELETE', `/api/models/${modelId}`, { cookie: bobCookie })).status, 404);

    // 模特性别可以修改，但只能改自己的，且改动落到数据库并对下一个会话可见。
    const bobPatch = await call(ctx.port, 'PATCH', `/api/models/${modelId}`, {
      cookie: bobCookie,
      body: { gender: 'male' },
    });
    assert.equal(bobPatch.status, 404);
    const alicePatch = await call(ctx.port, 'PATCH', `/api/models/${modelId}`, {
      cookie: aliceCookie,
      body: { gender: 'male' },
    });
    assert.equal(alicePatch.status, 200, JSON.stringify(alicePatch.json));
    assert.equal(alicePatch.json.model.gender, 'male');

    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(bobBoot.json.catalog.models.hasOwnProperty(modelId), false);
    assert.equal(
      aliceBoot.json.catalog.models.find((model: any) => model.id === modelId)?.gender,
      'male',
    );
    assert.equal(
      aliceBoot.json.catalog.models.find((model: any) => model.id === 'modelMale')?.gender,
      'male',
    );
    assert.equal(
      aliceBoot.json.catalog.models.find((model: any) => model.id === 'modelFemale')?.gender,
      'female',
    );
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

test('admin lists and searches all users generation runs with result preview', async () => {
  const ctx = await startHosted();
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');

    const aliceRunId = 'run-admin-alice-1';
    const aliceDir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', aliceRunId);
    mkdirSync(aliceDir, { recursive: true });
    const aliceFile = join(aliceDir, 'result.jpg');
    writeFileSync(
      aliceFile,
      await sharp({ create: { width: 8, height: 8, channels: 3, background: '#00ff00' } }).jpeg().toBuffer(),
    );
    const aliceAt = '2026-12-20T08:00:00.000Z';
    reserveRun(ctx.db, {
      runId: aliceRunId,
      userId: ctx.aliceId,
      kind: 'tryon',
      provider: 'relay',
      model: 'tt-image-2.5',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: aliceAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'tryon',
      runId: aliceRunId,
      caseId: 'case-alice-green',
      provider: 'relay',
      mode: 'single',
      startedAt: aliceAt,
      finishedAt: aliceAt,
      durationMs: 1200,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: '绿色背景棚拍试衣',
      // 线上 tryon 结果文件以相对 ROOT 的路径入库。
      resultFile: relative(ROOT, aliceFile).replaceAll('\\', '/'),
    });

    const bobRunId = 'run-admin-bob-2';
    const bobDir = join(ctx.dir, 'users', String(ctx.bobId), 'runs', bobRunId);
    mkdirSync(bobDir, { recursive: true });
    const bobFile = join(bobDir, 'result.jpg');
    writeFileSync(
      bobFile,
      await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0000ff' } }).jpeg().toBuffer(),
    );
    const bobAt = '2026-12-21T08:00:00.000Z';
    reserveRun(ctx.db, {
      runId: bobRunId,
      userId: ctx.bobId,
      kind: 'pose',
      provider: 'relay',
      model: 'nano-banana-pro',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: bobAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'pose',
      runId: bobRunId,
      modelId: 'md-1',
      presetId: 'hand-hip',
      provider: 'relay',
      startedAt: bobAt,
      finishedAt: bobAt,
      durationMs: 500,
      status: 'failed',
      estimatedCostCny: 0.05,
      estimatedSummary: '姿势生成 侧面',
      error: '上游超时',
      // pose 结果文件以绝对路径入库。
      resultFile: bobFile,
    } satisfies PoseRunRecord);

    // bob 的行指向 alice 的结果文件：管理员预览也必须 404。
    const stealId = 'run-admin-steal-3';
    const stealAt = '2026-12-22T08:00:00.000Z';
    reserveRun(ctx.db, {
      runId: stealId,
      userId: ctx.bobId,
      kind: 'tryon',
      provider: 'relay',
      model: 'tt-image-2.5',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: stealAt,
      monthlyCapCny: null,
    });
    settleRun(ctx.db, {
      kind: 'tryon',
      runId: stealId,
      caseId: 'case-steal',
      provider: 'relay',
      mode: 'single',
      startedAt: stealAt,
      finishedAt: stealAt,
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: '偷图占位',
      resultFile: aliceFile,
    });

    // 权限：未登录 401，普通用户 403。
    assert.equal((await call(ctx.port, 'GET', '/api/admin/runs')).status, 401);
    assert.equal((await call(ctx.port, 'GET', '/api/admin/runs', { cookie: aliceCookie })).status, 403);
    assert.equal((await call(ctx.port, 'GET', `/api/admin/runs/${aliceRunId}/result`, { cookie: aliceCookie })).status, 403);

    // 参数校验：非法值 400。
    for (const bad of [
      'kind=vendor',
      'status=ok',
      'limit=0',
      'limit=201',
      'limit=abc',
      'beforeStartedAt=2026-12-20T08:00:00.000Z',
      'beforeRunId=run-admin-alice-1',
      `q=${'x'.repeat(101)}`,
    ]) {
      const res = await call(ctx.port, 'GET', `/api/admin/runs?${bad}`, { cookie: adminCookie });
      assert.equal(res.status, 400, `${bad} → ${JSON.stringify(res.json)}`);
    }

    // 管理员看到所有用户的记录，按时间倒序，带用户名；不泄露结果路径与完整 summary_json。
    const listed = await call(ctx.port, 'GET', '/api/admin/runs', { cookie: adminCookie });
    assert.equal(listed.status, 200, JSON.stringify(listed.json));
    assert.equal(listed.json.matched, 3);
    assert.equal(listed.json.spendCny, 0.15);
    assert.deepEqual(listed.json.runs.map((run: any) => run.runId), [stealId, bobRunId, aliceRunId]);
    const aliceRow = listed.json.runs.find((run: any) => run.runId === aliceRunId);
    assert.equal(aliceRow.username, 'alice');
    assert.equal(aliceRow.kind, 'tryon');
    assert.equal(aliceRow.model, 'tt-image-2.5');
    assert.equal(aliceRow.status, 'succeeded');
    assert.equal(aliceRow.summary, '绿色背景棚拍试衣');
    assert.equal(aliceRow.caseId, 'case-alice-green');
    assert.equal(aliceRow.resultUrl, `/api/admin/runs/${aliceRunId}/result`);
    assert.equal(aliceRow.downloadUrl, `/api/admin/runs/${aliceRunId}/result?download=1`);
    assert.equal('resultFile' in aliceRow, false);
    assert.equal('summary_json' in aliceRow, false);
    const bobRow = listed.json.runs.find((run: any) => run.runId === bobRunId);
    assert.equal(bobRow.username, 'bob');
    assert.equal(bobRow.kind, 'pose');
    assert.equal(bobRow.status, 'failed');
    assert.equal(bobRow.error, '上游超时');

    // 搜索与筛选。
    const byUser = await call(ctx.port, 'GET', '/api/admin/runs?q=alice', { cookie: adminCookie });
    assert.deepEqual(byUser.json.runs.map((run: any) => run.runId), [aliceRunId]);
    const byChinese = await call(ctx.port, 'GET', `/api/admin/runs?q=${encodeURIComponent('绿色背景')}`, { cookie: adminCookie });
    assert.deepEqual(byChinese.json.runs.map((run: any) => run.runId), [aliceRunId]);
    const byError = await call(ctx.port, 'GET', `/api/admin/runs?q=${encodeURIComponent('上游超时')}`, { cookie: adminCookie });
    assert.deepEqual(byError.json.runs.map((run: any) => run.runId), [bobRunId]);
    const byRunId = await call(ctx.port, 'GET', '/api/admin/runs?q=run-admin-bob', { cookie: adminCookie });
    assert.deepEqual(byRunId.json.runs.map((run: any) => run.runId), [bobRunId]);
    const byKind = await call(ctx.port, 'GET', '/api/admin/runs?kind=pose', { cookie: adminCookie });
    assert.deepEqual(byKind.json.runs.map((run: any) => run.runId), [bobRunId]);
    const byStatus = await call(ctx.port, 'GET', '/api/admin/runs?status=failed', { cookie: adminCookie });
    assert.deepEqual(byStatus.json.runs.map((run: any) => run.runId), [bobRunId]);
    const combined = await call(ctx.port, 'GET', '/api/admin/runs?kind=tryon&status=succeeded', { cookie: adminCookie });
    assert.deepEqual(combined.json.runs.map((run: any) => run.runId), [stealId, aliceRunId]);
    const empty = await call(ctx.port, 'GET', `/api/admin/runs?q=${encodeURIComponent('查无此项')}`, { cookie: adminCookie });
    assert.equal(empty.status, 200);
    assert.equal(empty.json.runs.length, 0);
    assert.equal(empty.json.matched, 0);

    // keyset 分页：limit=1 连续翻页不重不漏。
    const page1 = await call(ctx.port, 'GET', '/api/admin/runs?limit=1', { cookie: adminCookie });
    assert.equal(page1.json.matched, 3);
    assert.deepEqual(page1.json.runs.map((run: any) => run.runId), [stealId]);
    const cursor1 = page1.json.runs[0];
    const page2 = await call(
      ctx.port,
      'GET',
      `/api/admin/runs?limit=1&beforeStartedAt=${encodeURIComponent(cursor1.startedAt)}&beforeRunId=${encodeURIComponent(cursor1.runId)}`,
      { cookie: adminCookie },
    );
    assert.deepEqual(page2.json.runs.map((run: any) => run.runId), [bobRunId]);
    const cursor2 = page2.json.runs[0];
    const page3 = await call(
      ctx.port,
      'GET',
      `/api/admin/runs?limit=1&beforeStartedAt=${encodeURIComponent(cursor2.startedAt)}&beforeRunId=${encodeURIComponent(cursor2.runId)}`,
      { cookie: adminCookie },
    );
    assert.deepEqual(page3.json.runs.map((run: any) => run.runId), [aliceRunId]);

    // 管理员预览 / 下载任意用户结果图。
    const view = await call(ctx.port, 'GET', `/api/admin/runs/${aliceRunId}/result`, { cookie: adminCookie });
    assert.equal(view.status, 200);
    assert.equal(view.headers['content-type'], 'image/jpeg');
    assert.equal(view.headers['content-disposition'], undefined);
    const download = await call(ctx.port, 'GET', `/api/admin/runs/${aliceRunId}/result?download=1`, { cookie: adminCookie });
    assert.equal(download.status, 200);
    assert.match(String(download.headers['content-disposition']), /attachment; filename="tryon-run-admin-alice-1\.jpg"/);
    const poseDownload = await call(ctx.port, 'GET', `/api/admin/runs/${bobRunId}/result?download=1`, { cookie: adminCookie });
    assert.equal(poseDownload.status, 200);
    assert.match(String(poseDownload.headers['content-disposition']), /attachment; filename="pose-run-admin-bob-2\.jpg"/);

    // 列表缩略图：?w=320 返回 jpeg + 长缓存；下载优先给原图；非法宽度 400。
    const thumb = await call(ctx.port, 'GET', `/api/admin/runs/${aliceRunId}/result?w=320`, { cookie: adminCookie });
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers['content-type'], 'image/jpeg');
    assert.equal(thumb.headers['cache-control'], 'private, max-age=2592000, immutable');
    const thumbDownload = await call(
      ctx.port,
      'GET',
      `/api/admin/runs/${aliceRunId}/result?download=1&w=320`,
      { cookie: adminCookie },
    );
    assert.equal(thumbDownload.status, 200);
    assert.equal(thumbDownload.headers['cache-control'], 'private, no-store');
    assert.match(String(thumbDownload.headers['content-disposition']), /attachment; filename="tryon-run-admin-alice-1\.jpg"/);
    assert.equal(
      (await call(ctx.port, 'GET', `/api/admin/runs/${aliceRunId}/result?w=123`, { cookie: adminCookie })).status,
      400,
    );
    // 缩略图不绕过权限。
    assert.equal(
      (await call(ctx.port, 'GET', `/api/admin/runs/${aliceRunId}/result?w=320`, { cookie: aliceCookie })).status,
      403,
    );

    // 指向其他用户目录的行与不存在的记录 → 404；非法编码 → 404（不能 500）。
    assert.equal((await call(ctx.port, 'GET', `/api/admin/runs/${stealId}/result`, { cookie: adminCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', '/api/admin/runs/no-such-run/result', { cookie: adminCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', '/api/admin/runs/%E0%A4%A/result', { cookie: adminCookie })).status, 404);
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
      actualCostCny: 0.0228,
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
    assert.equal(aliceBoot.json.history[0].actualCostCny, 0.0228);
    assert.equal(aliceBoot.json.me.monthlySpendCny, 0.0228);
    assert.equal(bobBoot.json.history.length, 0);

    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const month = record.startedAt.slice(0, 7);
    const usage = await call(ctx.port, 'GET', `/api/admin/usage?month=${month}`, { cookie: adminCookie });
    assert.equal(usage.status, 200);
    assert.equal(usage.json.users.find((user: any) => user.username === 'alice').spendCny, 0.0228);
    const listed = await call(ctx.port, 'GET', '/api/admin/runs', { cookie: adminCookie });
    assert.equal(listed.json.spendCny, 0.0228);
    assert.equal(listed.json.runs[0].actualCostCny, 0.0228);
  } finally {
    await ctx.close();
  }
});

test('history paginates per user and old result images stay reachable past the first page', async () => {
  const ctx = await startHosted();
  try {
    // 造 65 条 alice 的 tryon 记录；最旧的一条带结果文件，应能在超过首屏后仍被取到。
    const oldestRunId = 'run-old-1';
    const oldestAt = '2026-01-01T00:00:00.000Z';
    const oldestDir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', oldestRunId);
    mkdirSync(oldestDir, { recursive: true });
    const oldestFile = join(oldestDir, 'result.jpg');
    writeFileSync(
      oldestFile,
      await sharp({ create: { width: 8, height: 8, channels: 3, background: '#abcdef' } }).jpeg().toBuffer(),
    );
    const insert = (
      runId: string,
      userId: number,
      startedAt: string,
      extra: { resultFile?: string; personId?: string; personName?: string; status?: 'succeeded' | 'failed' } = {},
    ) => {
      reserveRun(ctx.db, {
        runId,
        userId,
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
        caseId: runId,
        personId: extra.personId,
        personName: extra.personName,
        provider: 'relay',
        mode: 'single',
        startedAt,
        finishedAt: startedAt,
        durationMs: 10,
        status: extra.status ?? 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: runId,
        ...(extra.resultFile ? { resultFile: extra.resultFile } : {}),
      });
    };
    insert(oldestRunId, ctx.aliceId, oldestAt, {
      resultFile: relative(ROOT, oldestFile).replaceAll('\\', '/'),
      personId: 'modelFemale',
      personName: '林一',
      status: 'failed',
    });
    for (let i = 0; i < 64; i += 1) {
      const at = new Date(Date.UTC(2026, 5, 1) + i * 60_000).toISOString();
      // 偶数条给「苏禾」，用来验证按模特模糊搜索；其余不带模特，模拟旧记录。
      insert(`run-page-${i}`, ctx.aliceId, at, i % 2 === 0 ? { personId: 'modelMale', personName: '苏禾' } : {});
    }
    // bob 的记录不应出现在 alice 的历史里。
    insert('run-bob-1', ctx.bobId, '2026-01-01T00:00:00.000Z');

    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    // bootstrap 只返回首页 20 条 + historyHasMore，总数是全量统计（含未加载的页）。
    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(boot.json.history.length, 20);
    assert.equal(boot.json.historyHasMore, true);
    assert.equal(boot.json.history.some((item: any) => item.runId === 'run-bob-1'), false);
    assert.deepEqual(boot.json.historyCounts, { all: 65, ok: 64, fail: 1 });

    // 用末条游标翻到第 3 页，拼起来 65 条不重不漏。
    const page1 = await call(ctx.port, 'GET', '/api/history?limit=30', { cookie: aliceCookie });
    assert.equal(page1.json.items.length, 30);
    assert.equal(page1.json.hasMore, true);
    assert.deepEqual(page1.json.counts, { all: 65, ok: 64, fail: 1 });
    const last1 = page1.json.items[page1.json.items.length - 1];
    const page2 = await call(
      ctx.port,
      'GET',
      `/api/history?limit=30&beforeStartedAt=${encodeURIComponent(last1.startedAt)}&beforeRunId=${encodeURIComponent(last1.runId)}`,
      { cookie: aliceCookie },
    );
    assert.equal(page2.json.items.length, 30);
    assert.equal(page2.json.hasMore, true);
    const last2 = page2.json.items[page2.json.items.length - 1];
    const page3 = await call(
      ctx.port,
      'GET',
      `/api/history?limit=30&beforeStartedAt=${encodeURIComponent(last2.startedAt)}&beforeRunId=${encodeURIComponent(last2.runId)}`,
      { cookie: aliceCookie },
    );
    assert.equal(page3.json.items.length, 5);
    assert.equal(page3.json.hasMore, false);
    const ids = [...page1.json.items, ...page2.json.items, ...page3.json.items].map((item: any) => item.runId);
    assert.equal(ids.includes(oldestRunId), true);
    assert.equal(new Set(ids).size, 65);

    // 按模特模糊搜索：只在 summary_json 的 personName/personId 上过滤，总数随之变化。
    const byPerson = await call(ctx.port, 'GET', `/api/history?person=${encodeURIComponent('苏禾')}`, { cookie: aliceCookie });
    assert.equal(byPerson.json.items.length, 20);
    assert.equal(byPerson.json.hasMore, true);
    assert.deepEqual(byPerson.json.counts, { all: 32, ok: 32, fail: 0 });
    assert.equal(byPerson.json.items.every((item: any) => item.personName === '苏禾'), true);

    // 按模特 id 也能命中（模特被删掉后历史仍可查）。
    const byPersonId = await call(ctx.port, 'GET', '/api/history?person=modelFemale', { cookie: aliceCookie });
    assert.deepEqual(byPersonId.json.items.map((item: any) => item.runId), [oldestRunId]);
    assert.deepEqual(byPersonId.json.counts, { all: 1, ok: 0, fail: 1 });

    // 时间范围（含边界）。
    const ranged = await call(
      ctx.port,
      'GET',
      `/api/history?from=${encodeURIComponent('2026-01-01T00:00:00.000Z')}&to=${encodeURIComponent(oldestAt)}`,
      { cookie: aliceCookie },
    );
    assert.deepEqual(ranged.json.items.map((item: any) => item.runId), [oldestRunId]);
    assert.deepEqual(ranged.json.counts, { all: 1, ok: 0, fail: 1 });

    // 状态筛选只影响列表，不影响总数。
    const failed = await call(ctx.port, 'GET', '/api/history?status=failed', { cookie: aliceCookie });
    assert.deepEqual(failed.json.items.map((item: any) => item.runId), [oldestRunId]);
    assert.deepEqual(failed.json.counts, { all: 65, ok: 64, fail: 1 });
    const succeeded = await call(ctx.port, 'GET', '/api/history?status=succeeded&limit=5', { cookie: aliceCookie });
    assert.equal(succeeded.json.items.every((item: any) => item.status === 'succeeded'), true);

    // 非法分页/筛选参数 400。
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=abc',
      'beforeStartedAt=x',
      'from=not-a-date',
      `from=${encodeURIComponent('2026-06-02T00:00:00.000Z')}&to=${encodeURIComponent('2026-06-01T00:00:00.000Z')}`,
      'status=unknown',
      `person=${'x'.repeat(101)}`,
    ]) {
      assert.equal((await call(ctx.port, 'GET', `/api/history?${query}`, { cookie: aliceCookie })).status, 400, query);
    }

    // 首页之外的最旧结果图仍能取到；他用户取不到。
    const view = await call(ctx.port, 'GET', `/media/run/${oldestRunId}/result`, { cookie: aliceCookie });
    assert.equal(view.status, 200);
    assert.equal(view.headers['content-type'], 'image/jpeg');
    assert.equal((await call(ctx.port, 'GET', `/media/run/${oldestRunId}/result`, { cookie: bobCookie })).status, 404);
  } finally {
    await ctx.close();
  }
});

test('hosted history delete removes only selected ids per user with OOTD cascade', async () => {
  const ctx = await startHosted();
  try {
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#abcdef' } }).jpeg().toBuffer();
    const insertRun = async (
      userId: number,
      runId: string,
      startedAt: string,
      extra: {
        personName?: string;
        status?: 'succeeded' | 'failed';
        kind?: 'tryon' | 'shot';
        withResult?: boolean;
      } = {},
    ) => {
      const dir = join(ctx.dir, 'users', String(userId), 'runs', runId);
      mkdirSync(dir, { recursive: true });
      let resultFile: string | undefined;
      if (extra.withResult) {
        const file = join(dir, 'result.jpg');
        writeFileSync(file, jpeg);
        resultFile = relative(ROOT, file).replaceAll('\\', '/');
      } else {
        writeFileSync(join(dir, 'marker.txt'), 'x');
      }
      const kind = extra.kind ?? 'tryon';
      reserveRun(ctx.db, {
        runId,
        userId,
        kind,
        provider: 'relay',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt,
        monthlyCapCny: null,
      });
      if (kind === 'shot') {
        settleRun(ctx.db, {
          kind: 'shot',
          runId,
          sourceRunId: 'source-1',
          sceneId: 'street',
          provider: 'relay',
          startedAt,
          finishedAt: startedAt,
          durationMs: 10,
          status: extra.status ?? 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: 'shot',
        } satisfies ShotRunRecord);
        return;
      }
      settleRun(ctx.db, {
        kind: 'tryon',
        runId,
        caseId: runId,
        personId: extra.personName ? `person-${extra.personName}` : undefined,
        personName: extra.personName,
        provider: 'relay',
        mode: 'single',
        startedAt,
        finishedAt: startedAt,
        durationMs: 10,
        status: extra.status ?? 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: runId,
        ...(resultFile ? { resultFile } : {}),
      });
    };
    const aliceRunDir = (runId: string) => join(ctx.dir, 'users', String(ctx.aliceId), 'runs', runId);
    const bobRunDir = (runId: string) => join(ctx.dir, 'users', String(ctx.bobId), 'runs', runId);

    await insertRun(ctx.aliceId, 'run-a1', '2026-12-21T00:00:00.000Z', { personName: '林一', withResult: true });
    await insertRun(ctx.aliceId, 'run-a2', '2026-12-22T00:00:00.000Z', { personName: '林一', withResult: true });
    await insertRun(ctx.aliceId, 'run-a3', '2026-12-23T00:00:00.000Z', { personName: '苏禾', status: 'failed' });
    await insertRun(ctx.aliceId, 'run-a4', '2026-06-01T00:00:00.000Z', { personName: '林一' });
    await insertRun(ctx.aliceId, 'run-shot', '2026-12-22T00:00:00.000Z', { personName: '林一', kind: 'shot' });
    await insertRun(ctx.bobId, 'run-b1', '2026-12-22T00:00:00.000Z', { personName: '林一', withResult: true });
    // 进行中的 reserved 行不属于历史结果。
    mkdirSync(aliceRunDir('run-res'), { recursive: true });
    writeFileSync(join(aliceRunDir('run-res'), 'marker.txt'), 'x');
    reserveRun(ctx.db, {
      runId: 'run-res',
      userId: ctx.aliceId,
      kind: 'tryon',
      provider: 'relay',
      unitCostCny: 0.05,
      estimatedCostCny: 0.05,
      startedAt: '2026-12-22T00:00:00.000Z',
      monthlyCapCny: null,
    });

    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.deepEqual(boot.json.historyCounts, { all: 4, ok: 3, fail: 1 });

    // 别人的记录删不到：单条 404；批量删选中别人的 id 返回 0 条（计数只算自己的）。
    assert.equal((await call(ctx.port, 'DELETE', '/api/history/run-a1', { cookie: bobCookie })).status, 404);
    assert.equal(existsSync(aliceRunDir('run-a1')), true);
    const bobBulk = await call(ctx.port, 'POST', '/api/history/batch-delete', {
      cookie: bobCookie,
      body: { ids: ['run-a2', 'run-a4'] },
    });
    assert.equal(bobBulk.status, 200);
    assert.deepEqual(bobBulk.json, { deleted: 0, deletedRunIds: [], counts: { all: 1, ok: 1, fail: 0 } });
    assert.equal(existsSync(aliceRunDir('run-a2')), true);
    assert.equal(existsSync(aliceRunDir('run-a4')), true);
    assert.equal(existsSync(bobRunDir('run-b1')), true);

    // 批量删除校验：未登录 401；缺 X-FR-Client 403；请求体非法 400；都不删任何东西。
    assert.equal(
      (await call(ctx.port, 'POST', '/api/history/batch-delete', { body: { ids: ['run-a2'] } })).status,
      401,
    );
    assert.equal(
      (
        await call(ctx.port, 'POST', '/api/history/batch-delete', {
          cookie: aliceCookie,
          headers: { 'X-FR-Client': '' },
          body: { ids: ['run-a2'] },
        })
      ).status,
      403,
    );
    assert.equal(
      (await call(ctx.port, 'DELETE', '/api/history/run-a1', { cookie: aliceCookie, headers: { 'X-FR-Client': '' } })).status,
      403,
    );
    for (const options of [
      { cookie: aliceCookie },
      { cookie: aliceCookie, body: { ids: [] } },
      { cookie: aliceCookie, body: { ids: ['  '] } },
      { cookie: aliceCookie, body: { ids: [1] } },
      { cookie: aliceCookie, body: { ids: 'x' } },
      { cookie: aliceCookie, body: { ids: Array.from({ length: 501 }, (_, i) => `id-${i}`) } },
    ]) {
      const res = await call(ctx.port, 'POST', '/api/history/batch-delete', options);
      assert.equal(res.status, 400, JSON.stringify(options).slice(0, 60));
    }
    const aliceAfterBad = await call(ctx.port, 'GET', '/api/history', { cookie: aliceCookie });
    assert.deepEqual(aliceAfterBad.json.counts, { all: 4, ok: 3, fail: 1 });
    assert.equal(existsSync(aliceRunDir('run-a2')), true);

    // 旧的「按筛选直接删」接口已移除：DELETE /api/history 不再存在。
    const oldFilterDelete = await call(
      ctx.port,
      'DELETE',
      `/api/history?person=${encodeURIComponent('林一')}`,
      { cookie: aliceCookie },
    );
    assert.equal(oldFilterDelete.status, 404);
    assert.equal(existsSync(aliceRunDir('run-a1')), true);
    assert.equal(existsSync(aliceRunDir('run-a4')), true);

    // reserved、shot 与不存在的 id 不能通过单删接口删掉，批量删也会被忽略。
    for (const runId of ['run-res', 'run-shot', 'nope']) {
      assert.equal((await call(ctx.port, 'DELETE', `/api/history/${runId}`, { cookie: aliceCookie })).status, 404, runId);
    }
    const ineligible = await call(ctx.port, 'POST', '/api/history/batch-delete', {
      cookie: aliceCookie,
      body: { ids: ['run-res', 'run-shot', 'nope'] },
    });
    assert.equal(ineligible.status, 200);
    assert.deepEqual(ineligible.json, { deleted: 0, deletedRunIds: [], counts: { all: 4, ok: 3, fail: 1 } });
    assert.equal(existsSync(aliceRunDir('run-res')), true);
    assert.equal(existsSync(aliceRunDir('run-shot')), true);

    // 先给 run-a2 生成 OOTD 画册，删历史时要一并清掉。
    const ootd = await call(ctx.port, 'POST', '/api/looksets/ootd', {
      cookie: aliceCookie,
      body: { sourceRunId: 'run-a2' },
    });
    assert.equal(ootd.status, 200, JSON.stringify(ootd.json));
    const ootdSetId: string = ootd.json.set.id;
    const ootdSetDir = join(ctx.dir, 'users', String(ctx.aliceId), 'sets', ootdSetId);
    assert.equal(existsSync(join(ootdSetDir, 'manifest.json')), true);

    // 单删 run-a1：返回当前筛选（person=林一）下的计数；行、目录、结果图都没了。
    const single = await call(
      ctx.port,
      'DELETE',
      `/api/history/run-a1?person=${encodeURIComponent('林一')}`,
      { cookie: aliceCookie },
    );
    assert.equal(single.status, 200);
    assert.deepEqual(single.json, { ok: true, counts: { all: 2, ok: 2, fail: 0 } });
    assert.equal(
      (ctx.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE run_id = ? AND user_id = ?').get('run-a1', ctx.aliceId) as { n: number }).n,
      0,
    );
    assert.equal(existsSync(aliceRunDir('run-a1')), false);
    assert.equal((await call(ctx.port, 'GET', '/media/run/run-a1/result', { cookie: aliceCookie })).status, 404);
    const afterSingle = await call(ctx.port, 'GET', '/api/history', { cookie: aliceCookie });
    assert.deepEqual(afterSingle.json.items.map((item: any) => item.runId), ['run-a3', 'run-a2', 'run-a4']);
    assert.deepEqual(afterSingle.json.counts, { all: 3, ok: 2, fail: 1 });
    // 别的画册仍保留（这里删的是 run-a1，不影响挂在 run-a2 上的画册）。
    assert.equal(existsSync(ootdSetDir), true);

    // 按 id 批量删：只删选中的 run-a2，无效/越权以外的 id 忽略，重复 id 去重；
    // 画册随 run-a2 一起删；person=林一 只决定返回的计数（剩下 run-a4 一条）。
    const batch = await call(
      ctx.port,
      'POST',
      '/api/history/batch-delete?person=' + encodeURIComponent('林一'),
      { cookie: aliceCookie, body: { ids: ['run-a2', 'run-res', 'run-shot', 'nope', 'run-a2'] } },
    );
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json, {
      deleted: 1,
      deletedRunIds: ['run-a2'],
      counts: { all: 1, ok: 1, fail: 0 },
    });
    assert.equal(existsSync(aliceRunDir('run-a2')), false);
    assert.equal(existsSync(aliceRunDir('run-a4')), true);
    assert.equal(existsSync(aliceRunDir('run-res')), true);
    assert.equal(existsSync(aliceRunDir('run-shot')), true);
    assert.equal(existsSync(bobRunDir('run-b1')), true);
    assert.equal(existsSync(ootdSetDir), false);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/looksets?kind=ootd', { cookie: aliceCookie })).json.sets, []);

    // 重复删除同一个 id 是幂等的。
    const retry = await call(ctx.port, 'POST', '/api/history/batch-delete', {
      cookie: aliceCookie,
      body: { ids: ['run-a2'] },
    });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.json, {
      deleted: 0,
      deletedRunIds: [],
      counts: { all: 2, ok: 1, fail: 1 },
    });

    // 删除集合只来自 ids：URL 筛选（person=林一）与选中记录（run-a3，苏禾）不一致时仍按 ids 删。
    const mismatched = await call(
      ctx.port,
      'POST',
      '/api/history/batch-delete?person=' + encodeURIComponent('林一'),
      { cookie: aliceCookie, body: { ids: ['run-a3'] } },
    );
    assert.equal(mismatched.status, 200);
    assert.deepEqual(mismatched.json, {
      deleted: 1,
      deletedRunIds: ['run-a3'],
      counts: { all: 1, ok: 1, fail: 0 },
    });
    assert.equal(existsSync(aliceRunDir('run-a3')), false);

    // 删掉最后选中的 run-a4。
    const last = await call(ctx.port, 'POST', '/api/history/batch-delete', {
      cookie: aliceCookie,
      body: { ids: ['run-a4'] },
    });
    assert.equal(last.status, 200);
    assert.deepEqual(last.json, { deleted: 1, deletedRunIds: ['run-a4'], counts: { all: 0, ok: 0, fail: 0 } });
    assert.equal(existsSync(aliceRunDir('run-a4')), false);
    const afterAll = await call(ctx.port, 'GET', '/api/history', { cookie: aliceCookie });
    assert.deepEqual(afterAll.json.items, []);
    assert.deepEqual(afterAll.json.counts, { all: 0, ok: 0, fail: 0 });
    // reserved、shot 行和 bob 的记录都还在。
    for (const [runId, userId] of [['run-res', ctx.aliceId], ['run-shot', ctx.aliceId], ['run-b1', ctx.bobId]] as const) {
      assert.equal(
        (ctx.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE run_id = ? AND user_id = ?').get(runId, userId) as { n: number }).n,
        1,
        runId,
      );
    }
    // bob 的历史不受影响。
    const bobHistory = await call(ctx.port, 'GET', '/api/history', { cookie: bobCookie });
    assert.deepEqual(bobHistory.json.items.map((item: any) => item.runId), ['run-b1']);
    assert.deepEqual(bobHistory.json.counts, { all: 1, ok: 1, fail: 0 });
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
      ['PUT', '/api/me/model', { model: 'banana-3' }],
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

test('custom pose prompt persists across restart (hosted)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-hosted-custompose-'));
  const poseImage = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#00aa55' } })
    .jpeg()
    .toBuffer();
  let seq = 0;
  const extraDeps = {
    generatePose: async (input: { modelId: string; preset: { id: string } }) => {
      seq += 1;
      const now = new Date().toISOString();
      return {
        record: {
          kind: 'pose',
          runId: `custom-pose-${seq}`,
          modelId: input.modelId,
          presetId: input.preset.id,
          provider: 'relay',
          startedAt: now,
          finishedAt: now,
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: 'custom',
        },
        image: poseImage,
      };
    },
  };
  let ctx = await startHosted({ dir, extraDeps });
  let cookie: string;
  let modelId: string;
  try {
    cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await call(ctx.port, 'POST', '/api/models', {
      cookie,
      body: { name: '自定义', dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    modelId = created.json.model.id as string;

    const res = await call(ctx.port, 'POST', `/api/models/${modelId}/poses`, {
      cookie,
      body: { customPrompt: 'standing with right hand on hip', customLabel: '侧身叉腰' },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.pose.presetId, 'custom');
    assert.equal(res.json.pose.label, '自定义：侧身叉腰');
    assert.equal(res.json.pose.customPrompt, 'standing with right hand on hip');

    await ctx.stop();
    ctx = await startHosted({ dir, seed: false, extraDeps });
    const after = await call(ctx.port, 'GET', '/api/bootstrap', { cookie });
    const model = (after.json.catalog.models as Array<{
      id: string;
      poses: Array<{ presetId: string; label: string; customPrompt?: string }>;
    }>).find((item) => item.id === modelId);
    const custom = model?.poses.find((pose) => pose.presetId === 'custom');
    assert.ok(custom, 'custom pose should survive restart');
    assert.equal(custom?.label, '自定义：侧身叉腰');
    assert.equal(custom?.customPrompt, 'standing with right hand on hip');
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
    APP_ORIGIN: 'https://fitexample.top/some/path',
    COOKIE_SECURE: '0',
    TRUST_PROXY: '1',
  });
  assert.equal(env.dataDir, resolve('./data-x'));
  assert.equal(env.port, 9000);
  assert.equal(env.host, '0.0.0.0');
  assert.equal(env.appOrigin, 'https://fitexample.top');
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

test('pose jobs are isolated per hosted user', async () => {
  let gateResolve: (() => void) | undefined;
  let blockNext = true;
  const poseImage = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#00ff00' } })
    .jpeg()
    .toBuffer();
  const extraDeps = {
    generatePose: async (input: { modelId: string; preset: { id: string } }): Promise<{ record: PoseRunRecord; image?: Buffer }> => {
      if (blockNext) {
        blockNext = false;
        await new Promise<void>((resolve) => {
          gateResolve = resolve;
        });
      }
      const now = new Date().toISOString();
      return {
        record: {
          kind: 'pose',
          runId: `hosted-job-${input.preset.id}`,
          modelId: input.modelId,
          presetId: input.preset.id,
          provider: 'relay',
          startedAt: now,
          finishedAt: now,
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: '托管后台任务',
        },
        image: poseImage,
      };
    },
  };
  const ctx = await startHosted({ extraDeps });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const created = await call(ctx.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: 'Alice 的模特', dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const modelId = created.json.model.id;

    const started = await call(ctx.port, 'POST', `/api/models/${modelId}/pose-jobs`, {
      cookie: aliceCookie,
      body: { presetIds: ['side-45'] },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(started.json.job.active, true);

    // 同一个任务表里按用户隔离：Bob 看不到 Alice 的任务，也不能动她的模特。
    assert.deepEqual((await call(ctx.port, 'GET', '/api/pose-jobs', { cookie: bobCookie })).json.jobs, []);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie })).json.poseJobs, []);
    const aliceJobs = await call(ctx.port, 'GET', '/api/pose-jobs', { cookie: aliceCookie });
    assert.equal(aliceJobs.json.jobs.length, 1);
    assert.equal(aliceJobs.json.jobs[0].modelId, modelId);
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot.json.poseJobs.length, 1);
    const bobStart = await call(ctx.port, 'POST', `/api/models/${modelId}/pose-jobs`, {
      cookie: bobCookie,
      body: { presetIds: ['walking'] },
    });
    assert.equal(bobStart.status, 404);
    const bobDelete = await call(ctx.port, 'DELETE', `/api/models/${modelId}`, { cookie: bobCookie });
    assert.equal(bobDelete.status, 404);
    assert.equal((await call(ctx.port, 'GET', '/api/pose-jobs', { cookie: aliceCookie })).json.jobs[0].active, true);

    gateResolve!();
    const startedAt = Date.now();
    let finalJob: any;
    for (;;) {
      finalJob = (await call(ctx.port, 'GET', '/api/pose-jobs', { cookie: aliceCookie })).json.jobs[0];
      if (finalJob && finalJob.active === false) break;
      if (Date.now() - startedAt > 3000) throw new Error('等待后台任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(finalJob.items[0].status, 'succeeded');
    assert.equal(finalJob.items[0].sourcePoseId, 'source');
    assert.deepEqual((await call(ctx.port, 'GET', '/api/pose-jobs', { cookie: bobCookie })).json.jobs, []);
  } finally {
    await ctx.close();
  }
});

test('tryon jobs are isolated per hosted user and reject over-cap submissions up front', async () => {
  let gateResolve: (() => void) | undefined;
  let gateBlocked = true;
  let calls = 0;
  const extraDeps = {
    execute: async (): Promise<RunRecord> => {
      calls += 1;
      if (gateBlocked) {
        gateBlocked = false;
        await new Promise<void>((resolve) => {
          gateResolve = resolve;
        });
      }
      const runId = `hosted-tryon-${calls}`;
      const now = new Date().toISOString();
      return {
        kind: 'tryon',
        runId,
        caseId: 'hosted-tryon-case',
        provider: 'relay',
        mode: 'single',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '托管后台试衣',
        resultFile: `users/1/runs/${runId}/result.jpg`,
      };
    },
  };
  const ctx = await startHosted({ extraDeps });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const started = await call(ctx.port, 'POST', '/api/tryon-jobs', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(started.json.job.status, 'running');
    assert.equal(calls, 1);

    // 同一个任务表里按用户隔离：Bob 看不到 Alice 的任务，自己可以另开一个。
    assert.deepEqual((await call(ctx.port, 'GET', '/api/tryon-jobs', { cookie: bobCookie })).json.jobs, []);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie })).json.tryonJobs, []);
    const aliceJobs = await call(ctx.port, 'GET', '/api/tryon-jobs', { cookie: aliceCookie });
    assert.equal(aliceJobs.json.jobs.length, 1);
    assert.equal(aliceJobs.json.jobs[0].id, started.json.job.id);
    const bobStarted = await call(ctx.port, 'POST', '/api/tryon-jobs', {
      cookie: bobCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(bobStarted.status, 200, JSON.stringify(bobStarted.json));
    assert.equal(bobStarted.json.job.status, 'running');
    assert.notEqual(bobStarted.json.job.id, started.json.job.id);

    // 超月额度在入队时就拒绝，不创建任务、不调用执行。
    const cap = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.bobId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.01 },
    });
    assert.equal(cap.status, 200);
    const overCap = await call(ctx.port, 'POST', '/api/tryon-jobs', {
      cookie: bobCookie,
      body: { personId: 'modelFemale', garmentIds: ['topTee'] },
    });
    assert.equal(overCap.status, 403, JSON.stringify(overCap.json));
    assert.match(overCap.json.error, /本月额度不足/);

    gateResolve!();
    const startedAt = Date.now();
    let aliceJob: any;
    for (;;) {
      aliceJob = (await call(ctx.port, 'GET', '/api/tryon-jobs', { cookie: aliceCookie })).json.jobs[0];
      if (aliceJob && aliceJob.status !== 'running') break;
      if (Date.now() - startedAt > 3000) throw new Error('等待后台试衣任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(aliceJob.status, 'succeeded');
    assert.equal(aliceJob.result.resultUrl, `/media/run/${aliceJob.result.record.runId}/result`);

    // 旧的同步接口仍返回原结构。
    const legacy = await call(ctx.port, 'POST', '/api/tryon', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', garmentIds: ['dress'] },
    });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
    assert.ok(legacy.json.record.runId);
    assert.equal(legacy.json.resultUrl, `/media/run/${legacy.json.record.runId}/result`);
    assert.ok(legacy.json.budget);
  } finally {
    await ctx.close();
  }
});

test('hosted quota preflight counts the whole multi-stage chain before the first step', async () => {
  let chainCalls = 0;
  let seenTotal = 0;
  const extraDeps = {
    executeTryonChain: async (chain: { totalEstimatedCostCny: number; stages: unknown[] }): Promise<RunRecord> => {
      chainCalls += 1;
      seenTotal = chain.totalEstimatedCostCny;
      const runId = 'hosted-chain-1';
      const now = new Date().toISOString();
      return {
        kind: 'tryon',
        runId,
        caseId: 'hosted-chain-case',
        provider: 'relay',
        mode: 'outfit',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: chain.totalEstimatedCostCny,
        estimatedSummary: '托管链式试衣',
        stageCount: chain.stages.length,
        resultFile: `runs/${runId}/result.jpg`,
      };
    },
  };
  const ctx = await startHosted({ extraDeps });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const selections = [];
    for (let index = 0; index < 9; index += 1) {
      const created = await call(ctx.port, 'POST', '/api/wardrobe', {
        cookie: aliceCookie,
        body: {
          subcategory: 'tshirt',
          color: `颜色${index}`,
          garmentAttributes: { fit: 'regular' },
          images: { front: await jpegDataUrl('#336699') },
        },
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      selections.push({ itemId: created.json.item.id, variantId: created.json.item.variants[0].id });
    }

    // 单步约 ¥0.05；两步合计 ¥0.10。额度 ¥0.07 时必须在第一步前整单拒绝。
    const cap = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.07 },
    });
    assert.equal(cap.status, 200);
    const overCap = await call(ctx.port, 'POST', '/api/tryon-jobs', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', wardrobeSelections: selections },
    });
    assert.equal(overCap.status, 403, JSON.stringify(overCap.json));
    assert.match(overCap.json.error, /本月额度不足/);
    assert.equal(chainCalls, 0);

    const raised = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 1 },
    });
    assert.equal(raised.status, 200);
    const started = await call(ctx.port, 'POST', '/api/tryon-jobs', {
      cookie: aliceCookie,
      body: { personId: 'modelFemale', wardrobeSelections: selections },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(chainCalls, 1);
    assert.equal(seenTotal, 0.1);
  } finally {
    await ctx.close();
  }
});

test('hosted server shares the admin vision model and scopes photo parsing per user', async () => {
  const seen: Array<{ visionModel?: string; runsDir?: string; hasRecorder: boolean }> = [];
  const ctx = await startHosted({
    extraDeps: {
      parseWardrobePhoto: async (input: { config: AppConfig; runsDir?: string; recorder?: unknown }) => {
        seen.push({
          visionModel: input.config.relay.visionModel,
          runsDir: input.runsDir,
          hasRecorder: Boolean(input.recorder),
        });
        return {
          record: {
            kind: 'vision',
            runId: 'vision-hosted',
            provider: 'relay',
            model: input.config.relay.visionModel ?? '',
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            durationMs: 1,
            status: 'succeeded',
            estimatedCostCny: 0.05,
            estimatedSummary: '视觉识别 0 件',
            itemCount: 0,
          },
          candidates: [],
          warnings: [],
          action: null,
        };
      },
    },
  });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');

    // 普通用户不能修改视觉模型（全局共享设置只有管理员能改）。
    const forbidden = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: aliceCookie,
      body: { visionModel: 'evil-model' },
    });
    assert.equal(forbidden.status, 403);

    // 未配置时普通用户看到功能不可用。
    const beforeBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.deepEqual(beforeBoot.json.vision, { available: false });

    const saved = await call(ctx.port, 'PUT', '/api/settings/relay', {
      cookie: adminCookie,
      body: { visionModel: ' gemini-2.5-flash ' },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.relay.visionModel, 'gemini-2.5-flash');
    assert.equal(saved.json.relay.visionConfigured, true);

    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.deepEqual(aliceBoot.json.vision, { available: true, model: 'gemini-2.5-flash' });
    assert.equal('visionModel' in aliceBoot.json.relay, false);

    // 普通用户切换自己的生图模型偏好，不影响视觉识别模型。
    const pref = await call(ctx.port, 'PUT', '/api/me/model', { cookie: aliceCookie, body: { model: 'banana-3' } });
    assert.equal(pref.status, 200, JSON.stringify(pref.json));

    const parsed = await call(ctx.port, 'POST', '/api/wardrobe/parse-photo', {
      cookie: aliceCookie,
      body: { image: await jpegDataUrl() },
    });
    assert.equal(parsed.status, 200, JSON.stringify(parsed.json));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.visionModel, 'gemini-2.5-flash');
    assert.equal(seen[0]!.hasRecorder, true);
    assert.match(seen[0]!.runsDir ?? '', /users/);

    // 管理员记录按类型筛选：视觉识别/单品图只返回对应类型。
    const insertRun = ctx.db.prepare(
      `INSERT INTO runs (run_id, user_id, kind, provider, status, estimated_cost_cny, started_at)
       VALUES (?, ?, ?, 'relay', 'succeeded', 0.05, ?)`,
    );
    const startedAt = new Date().toISOString();
    insertRun.run('run-tryon-1', ctx.aliceId, 'tryon', startedAt);
    insertRun.run('run-pose-1', ctx.aliceId, 'pose', startedAt);
    insertRun.run('run-vision-1', ctx.aliceId, 'vision', startedAt);
    insertRun.run('run-garment-1', ctx.aliceId, 'garment', startedAt);

    const adminRuns = await call(ctx.port, 'GET', '/api/admin/runs?kind=vision', { cookie: adminCookie });
    assert.equal(adminRuns.status, 200);
    assert.deepEqual(
      adminRuns.json.runs.map((run: { kind: string }) => run.kind),
      ['vision'],
    );
    const garmentRuns = await call(ctx.port, 'GET', '/api/admin/runs?kind=garment', { cookie: adminCookie });
    assert.equal(garmentRuns.status, 200);
    assert.deepEqual(
      garmentRuns.json.runs.map((run: { kind: string }) => run.kind),
      ['garment'],
    );
    assert.equal(
      (await call(ctx.port, 'GET', '/api/admin/runs?kind=nope', { cookie: adminCookie })).status,
      400,
    );
  } finally {
    await ctx.close();
  }
});

test('hosted model source media and face detail are isolated per owner', async () => {
  const ctx = await startHosted({
    extraDeps: {
      checkModelPhoto: async () => ({ status: 'passed', imageSize: { width: 120, height: 240 }, headBox: [300, 250, 500, 450] }),
    },
  });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const created = await call(ctx.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: '爱丽丝模特', dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const modelId = created.json.model.id as string;
    assert.equal(created.json.model.faceDetailReady, true);

    // 所有者可读原图和保存面部细节。
    const ownSource = await call(ctx.port, 'GET', `/media/model/${encodeURIComponent(modelId)}/source`, {
      cookie: aliceCookie,
    });
    assert.equal(ownSource.status, 200);
    assert.match(String(ownSource.headers['content-type'] ?? ''), /image\/jpeg/);
    const ownSave = await call(ctx.port, 'POST', `/api/models/${encodeURIComponent(modelId)}/face-detail`, {
      cookie: aliceCookie,
      body: { box: [250, 100, 750, 600] },
    });
    assert.equal(ownSave.status, 200, JSON.stringify(ownSave.json));
    assert.deepEqual(ownSave.json.faceDetailBox, [250, 100, 750, 600]);

    // 其他用户读不到对方的模特原图或面部细节，也看不到对方模特。
    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    assert.equal(bobBoot.status, 200);
    assert.equal(bobBoot.json.catalog.models.some((item: { id: string }) => item.id === modelId), false);
    const bobSource = await call(ctx.port, 'GET', `/media/model/${encodeURIComponent(modelId)}/source`, {
      cookie: bobCookie,
    });
    assert.equal(bobSource.status, 404);
    const bobSave = await call(ctx.port, 'POST', `/api/models/${encodeURIComponent(modelId)}/face-detail`, {
      cookie: bobCookie,
      body: { box: [250, 100, 750, 600] },
    });
    assert.equal(bobSave.status, 404);
  } finally {
    await ctx.close();
  }
});

test('hosted photo check bills only the importing user', async () => {
  let checkCalls = 0;
  let allowModeledFigure: boolean | undefined;
  const ctx = await startHosted({
    extraDeps: {
      checkModelPhoto: async (input: ModelPhotoCheckInput) => {
        checkCalls++;
        allowModeledFigure = input.allowModeledFigure;
        const startedAt = '2026-12-25T00:00:00.000Z';
        const runId = `check-hosted-${checkCalls}`;
        input.recorder?.reserve({
          runId,
          kind: 'vision',
          provider: 'relay',
          model: 'vision-model',
          unitCostCny: 0.02,
          estimatedCostCny: 0.02,
          startedAt,
        });
        input.recorder?.settle({
          kind: 'vision',
          runId,
          provider: 'relay',
          model: 'vision-model',
          startedAt,
          finishedAt: '2026-12-25T00:00:01.000Z',
          durationMs: 1000,
          status: 'succeeded',
          estimatedCostCny: 0.02,
          actualCostCny: 0.02,
          estimatedSummary: '模特照片校验：合格 · vision-model',
        });
        return { status: 'passed', imageSize: { width: 8, height: 8 } };
      },
    },
  });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    const created = await call(ctx.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: '计费模特', dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(checkCalls, 1);
    assert.equal(allowModeledFigure, true);
    assert.equal(created.json.budget.reservedCny, 0.02);

    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot.json.me.monthlySpendCny, 0.02);
    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    assert.equal(bobBoot.json.me.monthlySpendCny, 0);
  } finally {
    await ctx.close();
  }
});

test('hosted photo check respects the monthly cap and blocks when vision is unconfigured', async () => {
  const ctx = await startHosted({
    extraDeps: {
      checkModelPhoto: async (input: ModelPhotoCheckInput) => {
        input.recorder?.reserve({
          runId: 'check-cap',
          kind: 'vision',
          provider: 'relay',
          model: 'vision-model',
          unitCostCny: 0.02,
          estimatedCostCny: 0.02,
          startedAt: '2026-12-25T00:00:00.000Z',
        });
        return { status: 'passed', imageSize: { width: 8, height: 8 } };
      },
    },
  });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.01 },
    });
    const capped = await call(ctx.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: '超额模特', dataUrl: await jpegDataUrl() },
    });
    assert.equal(capped.status, 403, JSON.stringify(capped.json));
    assert.match(capped.json.error, /本月额度不足/);
    const boot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(boot.json.catalog.models.filter((item: { builtin: boolean }) => !item.builtin).length, 0);
    assert.equal(boot.json.me.monthlySpendCny, 0);
  } finally {
    await ctx.close();
  }

  const noVision = await startHosted({ extraDeps: { checkModelPhoto: undefined } });
  try {
    const aliceCookie = await login(noVision.port, 'alice', 'alice-password-1');
    const blocked = await call(noVision.port, 'POST', '/api/models', {
      cookie: aliceCookie,
      body: { name: '未配视觉', dataUrl: await jpegDataUrl() },
    });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.match(blocked.json.error, /视觉模型未配置/);
    const boot = await call(noVision.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(boot.json.me.monthlySpendCny, 0);
  } finally {
    await noVision.close();
  }
});

async function seedHostedTryonResult(
  ctx: HostedCtx,
  userId: number,
  runId: string,
  color = '#00aa00',
): Promise<string> {
  const resultDir = join(ctx.dir, 'users', String(userId), 'runs', runId);
  mkdirSync(resultDir, { recursive: true });
  const resultPath = join(resultDir, 'result.jpg');
  writeFileSync(
    resultPath,
    await sharp({ create: { width: 60, height: 90, channels: 3, background: color } }).jpeg().toBuffer(),
  );
  const startedAt = new Date().toISOString();
  reserveRun(ctx.db, {
    runId,
    userId,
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
    caseId: 'hosted-ootd-source',
    provider: 'relay',
    mode: 'single',
    startedAt,
    finishedAt: startedAt,
    durationMs: 10,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: 'hosted ootd source',
    resultFile: resultPath,
  });
  return resultPath;
}

test('hosted OOTD sets and media are isolated per user and quota is preflighted', async () => {
  const calls: string[] = [];
  let planCalls = 0;
  const planList: OotdPlanShot[] = [1, 2, 3, 4].map((index) => ({
    id: `plan-${index}`,
    slot: `shot-${index}` as OotdPlanShot['slot'],
    title: `拍摄方案 ${index}`,
    labelEn: `LOOK ${index}`,
    scene: `场景 ${index}`,
    pose: `姿势 ${index}`,
    composition: {
      framing: `景别 ${index}`,
      subjectScale: `人物占比 ${index}`,
      cameraAngle: `机位 ${index}`,
      lensLook: `构图 ${index}`,
    },
    lighting: `光线 ${index}`,
    prompt: `A natural photograph for look ${index} with a clear composition, soft daylight and an eighty-five millimeter lens look.`,
  }));
  const extraDeps = {
    generateOotdPlan: async () => {
      planCalls += 1;
      return { proposals: planList };
    },
    generateOotdShot: async (input: OotdShotInput) => {
      const id = input.plan?.id ?? 'unknown';
      calls.push(id);
      const now = new Date().toISOString();
      const record: ShotRunRecord = {
        kind: 'shot',
        runId: `hosted-shot-${id}`,
        sourceRunId: input.sourceRunId,
        sceneId: id,
        label: input.plan?.title,
        provider: 'relay',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: 'hosted ootd shot',
      };
      const image = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#336699' } })
        .jpeg()
        .toBuffer();
      return { record, image };
    },
  };
  const ctx = await startHosted({ extraDeps, config: ootdConfig() });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-ootd');
    await seedHostedTryonResult(ctx, ctx.bobId, 'run-bob-ootd');

    const created = await call(ctx.port, 'POST', '/api/looksets/ootd', {
      cookie: aliceCookie,
      body: { sourceRunId: 'run-alice-ootd' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    assert.equal(created.json.set.shots.length, 0);
    assert.equal(planCalls, 0);
    assert.ok(existsSync(join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'manifest.json')));

    const planned = await call(ctx.port, 'POST', `/api/looksets/${setId}/plan`, { cookie: aliceCookie });
    assert.equal(planned.status, 200, JSON.stringify(planned.json));
    const startedAt = Date.now();
    let set: any;
    for (;;) {
      set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie })).json.set;
      if (set?.job && set.job.status !== 'running') break;
      if (Date.now() - startedAt > 3000) throw new Error('等待托管多拍方案结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(set.job.status, 'succeeded');
    assert.equal(set.proposals.length, 4);
    assert.equal(planCalls, 1);

    const render = await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
      cookie: aliceCookie,
      body: { planIds: ['plan-1', 'plan-2', 'plan-3'] },
    });
    assert.equal(render.status, 200, JSON.stringify(render.json));
    const startedAt2 = Date.now();
    for (;;) {
      set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie })).json.set;
      if (set?.job && set.job.status !== 'running') break;
      if (Date.now() - startedAt2 > 3000) throw new Error('等待托管多拍任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(set.job.status, 'succeeded');
    assert.deepEqual(calls, ['plan-1', 'plan-2', 'plan-3']);

    // 其他用户看不到搭配集、列表和媒体。
    assert.equal((await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: bobCookie })).status, 404);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/looksets?kind=ootd', { cookie: bobCookie })).json.sets, []);
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/source`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/card`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/card-anim`, { cookie: bobCookie })).status, 404);
    const bobSteal = await call(ctx.port, 'POST', '/api/looksets/ootd', {
      cookie: bobCookie,
      body: { sourceRunId: 'run-alice-ootd' },
    });
    assert.equal(bobSteal.status, 404);
    assert.deepEqual(calls, ['plan-1', 'plan-2', 'plan-3']);

    const ownCard = await call(ctx.port, 'GET', `/media/lookset/${setId}/card?download=1`, { cookie: aliceCookie });
    assert.equal(ownCard.status, 200);
    assert.equal(ownCard.headers['content-type'], 'image/png');
    assert.equal(ownCard.headers['content-disposition'], `attachment; filename="ootd-${setId}.png"`);
    assert.match(String(ownCard.headers['cache-control']), /no-store/);
    const ownCardPreview = await call(ctx.port, 'GET', `/media/lookset/${setId}/card`, { cookie: aliceCookie });
    assert.equal(ownCardPreview.status, 200);
    assert.equal(ownCardPreview.headers['content-type'], 'image/jpeg');
    assert.equal(ownCardPreview.headers['cache-control'], 'private, no-store');
    assert.equal(ownCardPreview.headers['content-disposition'], undefined);
    const ownCardThumb = await call(ctx.port, 'GET', `/media/lookset/${setId}/card?w=640`, { cookie: aliceCookie });
    assert.equal(ownCardThumb.status, 200);
    assert.equal(ownCardThumb.headers['content-type'], 'image/jpeg');
    assert.equal(ownCardThumb.headers['cache-control'], 'private, max-age=2592000, immutable');
    const ownAnim = await call(ctx.port, 'GET', `/media/lookset/${setId}/card-anim?download=1`, { cookie: aliceCookie });
    assert.equal(ownAnim.status, 200);
    assert.equal(ownAnim.headers['content-type'], 'image/webp');
    assert.equal(ownAnim.headers['content-disposition'], `attachment; filename="ootd-${setId}.webp"`);
    assert.match(String(ownAnim.headers['cache-control']), /no-store/);

    // 超额度的用户仍可打开草稿，但方案分析按视觉费用预检后被拒绝。
    const cap = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.bobId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.001 },
    });
    assert.equal(cap.status, 200);
    const bobDraft = await call(ctx.port, 'POST', '/api/looksets/ootd', {
      cookie: bobCookie,
      body: { sourceRunId: 'run-bob-ootd' },
    });
    assert.equal(bobDraft.status, 200, JSON.stringify(bobDraft.json));
    const overCap = await call(ctx.port, 'POST', `/api/looksets/${bobDraft.json.set.id}/plan`, {
      cookie: bobCookie,
    });
    assert.equal(overCap.status, 403, JSON.stringify(overCap.json));
    assert.match(overCap.json.error, /本月额度不足/);
    assert.equal(planCalls, 1);
    assert.deepEqual(calls, ['plan-1', 'plan-2', 'plan-3']);
  } finally {
    await ctx.close();
  }
});

test('hosted history folds OOTD derived costs per user and reading it does not double count spend', async () => {
  const planList: OotdPlanShot[] = [1, 2, 3, 4].map((index) => ({
    id: `plan-${index}`,
    slot: `shot-${index}` as OotdPlanShot['slot'],
    title: `拍摄方案 ${index}`,
    labelEn: `LOOK ${index}`,
    scene: `场景 ${index}`,
    pose: `姿势 ${index}`,
    composition: {
      framing: `景别 ${index}`,
      subjectScale: `人物占比 ${index}`,
      cameraAngle: `机位 ${index}`,
      lensLook: `构图 ${index}`,
    },
    lighting: `光线 ${index}`,
    prompt: `A natural photograph for look ${index} with a clear composition, soft daylight and an eighty-five millimeter lens look.`,
  }));
  let shotCounter = 0;
  const shotRunIds: string[] = [];
  const extraDeps = {
    generateOotdPlan: async (input: OotdPlanInput) => {
      const now = new Date().toISOString();
      const record: WardrobeRunRecord = {
        kind: 'vision',
        runId: 'hosted-vision-plan-1',
        provider: 'relay',
        model: 'vision-model',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.01,
        actualCostCny: 0.008,
        estimatedSummary: 'OOTD 拍摄方案 4 个 · vision-model',
        itemCount: 4,
      };
      input.recorder?.reserve({
        runId: record.runId,
        kind: 'vision',
        provider: 'relay',
        model: 'vision-model',
        unitCostCny: 0.01,
        estimatedCostCny: 0.01,
        startedAt: now,
      });
      input.recorder?.settle(record);
      return { proposals: planList, analysis: '分析结果', record };
    },
    generateOotdShot: async (input: OotdShotInput) => {
      const id = input.plan?.id ?? 'unknown';
      shotCounter += 1;
      const now = new Date().toISOString();
      const runId = `hosted-shot-${id}-${shotCounter}`;
      shotRunIds.push(runId);
      const record: ShotRunRecord = {
        kind: 'shot',
        runId,
        sourceRunId: input.sourceRunId,
        sceneId: id,
        label: input.plan?.title,
        provider: 'relay',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        actualCostCny: 0.04,
        estimatedSummary: 'hosted ootd shot',
      };
      input.recorder?.reserve({
        runId,
        kind: 'shot',
        provider: 'relay',
        model: 'tt-image-2.5',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt: now,
      });
      input.recorder?.settle(record);
      const image = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#336699' } })
        .jpeg()
        .toBuffer();
      return { record, image };
    },
  };
  const ctx = await startHosted({ extraDeps, config: ootdConfig() });
  const waitSet = async (setId: string, cookie: string): Promise<any> => {
    const startedAt = Date.now();
    for (;;) {
      const set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie })).json.set;
      if (set?.job && set.job.status !== 'running') return set;
      if (Date.now() - startedAt > 3000) throw new Error('等待托管多拍任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-derived');
    await seedHostedTryonResult(ctx, ctx.bobId, 'run-bob-derived');

    const created = await call(ctx.port, 'POST', '/api/looksets/ootd', {
      cookie: aliceCookie,
      body: { sourceRunId: 'run-alice-derived' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    await call(ctx.port, 'POST', `/api/looksets/${setId}/plan`, { cookie: aliceCookie });
    assert.equal((await waitSet(setId, aliceCookie)).job.status, 'succeeded');
    const render = await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
      cookie: aliceCookie,
      body: { planIds: ['plan-1', 'plan-2'] },
    });
    assert.equal(render.status, 200, JSON.stringify(render.json));
    assert.equal((await waitSet(setId, aliceCookie)).job.status, 'succeeded');

    const manifest = JSON.parse(
      readFileSync(join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.deepEqual(manifest.planRunIds, ['hosted-vision-plan-1']);
    const setResponse = await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie });
    assert.equal(Object.hasOwn(setResponse.json.set, 'planRunIds'), false);

    const spendBeforeRead = monthlySpendCny(ctx.db, ctx.aliceId);
    // 0.05 源试衣 + 0.008 方案分析 + 0.04 × 2 张多拍 = 0.138。
    assert.ok(Math.abs(spendBeforeRead - 0.138) < 1e-6, String(spendBeforeRead));

    const history = await call(ctx.port, 'GET', '/api/history', { cookie: aliceCookie });
    const item = history.json.items.find((entry: any) => entry.runId === 'run-alice-derived');
    assert.equal(item.estimatedCostCny, 0.05);
    assert.equal(item.actualCostCny, undefined);
    assert.equal(item.derivedCost.planAttempts, 1);
    assert.equal(item.derivedCost.planCny, 0.008);
    assert.equal(item.derivedCost.shotAttempts, 2);
    assert.equal(item.derivedCost.shotCount, 2);
    assert.equal(item.derivedCost.shotCny, 0.08);
    assert.equal(item.derivedCost.totalCny, 0.088);
    assert.equal(monthlySpendCny(ctx.db, ctx.aliceId), spendBeforeRead, '读历史不应重复计费');

    // bob 的历史不受 alice 多拍费用影响。
    const bobHistory = await call(ctx.port, 'GET', '/api/history', { cookie: bobCookie });
    const bobItem = bobHistory.json.items.find((entry: any) => entry.runId === 'run-bob-derived');
    assert.equal(Object.hasOwn(bobItem, 'derivedCost'), false);

    // 删除源 tryon 后派生 run 行仍在、月度花费仍含它们（沿用现状）。
    const removed = await call(ctx.port, 'DELETE', '/api/history/run-alice-derived', { cookie: aliceCookie });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    for (const runId of shotRunIds) {
      assert.equal(getRunById(ctx.db, ctx.aliceId, runId)?.kind, 'shot');
    }
    assert.equal(getRunById(ctx.db, ctx.aliceId, 'hosted-vision-plan-1')?.kind, 'vision');
    assert.ok(Math.abs(monthlySpendCny(ctx.db, ctx.aliceId) - 0.088) < 1e-6);
  } finally {
    await ctx.close();
  }
});

test('hosted prebuy sets and candidate media are isolated per user', async () => {
  const extraDeps = {
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: await jpegBytes('#222222'),
          cropped: true,
        },
        {
          candidate: { subcategory: 'jeans', category: 'bottoms', color: '蓝色', source: 'vision' },
          image: await jpegBytes('#3355aa'),
          cropped: true,
        },
      ],
    }),
  };
  const ctx = await startHosted({ extraDeps });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const created = await call(ctx.port, 'POST', '/api/looksets/prebuy', {
      cookie: aliceCookie,
      body: { dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    assert.equal(created.json.set.candidates.length, 2);
    assert.ok(existsSync(join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'candidate.jpg')));
    assert.ok(existsSync(join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'candidate-2.jpg')));

    // 候选可以存进本人的临时衣柜。
    const saved = await call(ctx.port, 'POST', `/api/looksets/${setId}/wardrobe`, { cookie: aliceCookie });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const tempId: string = saved.json.item.id;
    assert.equal(saved.json.item.scope, 'temporary');
    assert.equal(saved.json.set.savedWardrobe.itemId, tempId);
    assert.ok(existsSync(join(ctx.dir, 'users', String(ctx.aliceId), 'wardrobe', 'images', tempId, 'front.jpg')));
    const aliceTemp = await call(ctx.port, 'GET', '/api/wardrobe?scope=temporary', { cookie: aliceCookie });
    assert.deepEqual(aliceTemp.json.items.map((item: { id: string }) => item.id), [tempId]);

    assert.equal((await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/candidate`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/candidate-2`, { cookie: bobCookie })).status, 404);
    assert.equal(
      (await call(ctx.port, 'PATCH', `/api/looksets/${setId}`, { cookie: bobCookie, body: { color: '黑色' } })).status,
      404,
    );
    assert.equal((await call(ctx.port, 'POST', `/api/looksets/${setId}/wardrobe`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'POST', `/api/looksets/${setId}/proposals`, { cookie: bobCookie })).status, 404);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/wardrobe?scope=temporary', { cookie: bobCookie })).json.items, []);
    assert.equal((await call(ctx.port, 'GET', `/media/wardrobe/${tempId}/front`, { cookie: bobCookie })).status, 404);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/looksets?kind=prebuy', { cookie: bobCookie })).json.sets, []);

    const own = await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie });
    assert.equal(own.status, 200);
    assert.equal(own.json.set.candidate.subcategory, 'tshirt');
    const ownMedia = await call(ctx.port, 'GET', `/media/lookset/${setId}/candidate`, { cookie: aliceCookie });
    assert.equal(ownMedia.status, 200);
    assert.match(String(ownMedia.headers['cache-control']), /no-store/);
    const ownSecond = await call(ctx.port, 'GET', `/media/lookset/${setId}/candidate-2`, { cookie: aliceCookie });
    assert.equal(ownSecond.status, 200);
  } finally {
    await ctx.close();
  }
});

test('hosted prebuy render is isolated per user and preflights the whole batch against quota', async () => {
  const executed: Array<{ caseId: string; notes?: string }> = [];
  let proposals: Array<Record<string, unknown>> = [];
  let ctx: HostedCtx;
  const extraDeps = {
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: await jpegBytes(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async () => ({ proposals }),
    execute: async (plan: { testCase: { id: string; notes?: string } }): Promise<RunRecord> => {
      executed.push({ caseId: plan.testCase.id, notes: plan.testCase.notes });
      const runId = `hosted-prebuy-run-${executed.length}`;
      const runDir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', runId);
      mkdirSync(runDir, { recursive: true });
      const resultFile = join(runDir, 'result.jpg');
      writeFileSync(
        resultFile,
        await sharp({ create: { width: 8, height: 12, channels: 3, background: '#00aa00' } }).jpeg().toBuffer(),
      );
      const now = new Date().toISOString();
      return {
        kind: 'tryon',
        runId,
        caseId: plan.testCase.id,
        provider: 'relay',
        mode: 'single',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '托管买前试搭',
        resultFile,
      };
    },
  };
  ctx = await startHosted({ extraDeps });
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const addItem = async (subcategory: string, color: string) => {
      const created = await call(ctx.port, 'POST', '/api/wardrobe', {
        cookie: aliceCookie,
        body: { subcategory, color, images: { front: await jpegDataUrl('#336699') } },
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      return {
        itemId: created.json.item.id as string,
        variantId: created.json.item.variants[0].id as string,
      };
    };
    const jeans = await addItem('jeans', '蓝色');
    const sneakers = await addItem('sneakers', '白色');
    const cap = await addItem('cap', '黑色');
    proposals = [
      {
        id: 'proposal-1',
        title: '基础',
        reason: '日常',
        source: 'rules',
        items: [jeans, sneakers],
      },
      {
        id: 'proposal-2',
        title: '配饰',
        reason: '点睛',
        source: 'rules',
        items: [jeans, sneakers, cap],
      },
      {
        id: 'proposal-3',
        title: '配饰二',
        reason: '换一顶',
        source: 'rules',
        items: [jeans, sneakers, cap],
      },
    ];

    const created = await call(ctx.port, 'POST', '/api/looksets/prebuy', {
      cookie: aliceCookie,
      body: { dataUrl: await jpegDataUrl() },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    assert.equal((await call(ctx.port, 'POST', `/api/looksets/${setId}/proposals`, { cookie: aliceCookie })).status, 200);

    // 其他用户不能读取、修改、生成建议或触发布料试衣。
    assert.equal((await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: bobCookie })).status, 404);
    assert.equal(
      (await call(ctx.port, 'POST', `/api/looksets/${setId}/proposals`, { cookie: bobCookie })).status,
      404,
    );
    assert.equal(
      (await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
        cookie: bobCookie,
        body: { modelId: 'modelFemale' },
      })).status,
      404,
    );
    assert.equal(executed.length, 0);

    // 3 套合计约 ¥0.15：上限 ¥0.10 时在入队前整批拒绝，不产生任何调用。
    const capPatch = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.1 },
    });
    assert.equal(capPatch.status, 200);
    const overCap = await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
      cookie: aliceCookie,
      body: { modelId: 'modelFemale' },
    });
    assert.equal(overCap.status, 403, JSON.stringify(overCap.json));
    assert.match(overCap.json.error, /本月额度不足/);
    assert.equal(executed.length, 0);
    assert.deepEqual(
      (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie })).json.set.looks,
      [],
    );

    const raised = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 1 },
    });
    assert.equal(raised.status, 200);
    const rendered = await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
      cookie: aliceCookie,
      body: { modelId: 'modelFemale' },
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    const startedAt = Date.now();
    let set: any;
    for (;;) {
      set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie })).json.set;
      if (set?.job && set.job.status !== 'running') break;
      if (Date.now() - startedAt > 3000) throw new Error('等待托管买前试搭任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(set.job.status, 'succeeded');
    assert.deepEqual(set.looks.map((look: any) => look.status), ['succeeded', 'succeeded', 'succeeded']);
    assert.equal(executed.length, 3);
    assert.ok(existsSync(join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'look-1.jpg')));
    assert.equal(
      (await call(ctx.port, 'GET', `/media/lookset/${setId}/look-1`, { cookie: aliceCookie })).status,
      200,
    );
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/look-1`, { cookie: bobCookie })).status, 404);
  } finally {
    await ctx.close();
  }
});

test('hosted photo import jobs and media are isolated per owner', async () => {
  const cropBytes = await jpegBytes('#ffffff');
  const ctx = await startHosted({
    config: ootdConfig(),
    extraDeps: {
      streamWardrobePhoto: async function* (): AsyncGenerator<VisionStreamEvent, void, void> {
        yield { type: 'start', runId: 'vision-hosted-1', model: 'vision-model' };
        yield {
          type: 'candidate',
          index: 0,
          candidate: {
            subcategory: 'tshirt',
            category: 'tops',
            color: '白色',
            cropped: true,
            image: cropBytes,
          },
        };
        const record: WardrobeRunRecord = {
          kind: 'vision',
          runId: 'vision-hosted-1',
          provider: 'relay',
          model: 'vision-model',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.01,
          estimatedSummary: '视觉识别 1 件 · vision-model',
          itemCount: 1,
        };
        yield { type: 'done', warnings: [], action: null, record };
      },
    },
  });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    const started = await call(ctx.port, 'POST', '/api/photo-import/tasks', {
      cookie: aliceCookie,
      body: { image: await jpegDataUrl(), fileName: 'alice.jpg', scope: 'permanent' },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const jobId = started.json.job.id as string;

    let aliceJob: any;
    const deadline = Date.now() + 3000;
    for (;;) {
      aliceJob = (await call(ctx.port, 'GET', '/api/photo-import', { cookie: aliceCookie })).json.job;
      if (aliceJob?.parse.status === 'succeeded' && aliceJob.candidates.length === 1) break;
      if (Date.now() > deadline) assert.fail('等待托管照片导入识别完成超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const candidateId = aliceJob.candidates[0].id as string;
    const assetPath = aliceJob.candidates[0].imageUrl as string;

    // 同一共享任务表按登录用户隔离：Bob 看不到 Alice 的当前任务和图片。
    assert.equal((await call(ctx.port, 'GET', '/api/photo-import', { cookie: bobCookie })).json.job, null);
    const bobBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: bobCookie });
    assert.equal(bobBoot.json.photoImport, null);
    const aliceBoot = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(aliceBoot.json.photoImport.id, jobId);
    assert.equal((await call(ctx.port, 'GET', assetPath, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', assetPath, { cookie: aliceCookie })).status, 200);
    assert.equal(
      (await call(ctx.port, 'POST', `/api/photo-import/tasks/${jobId}/candidates/${candidateId}/garment-image`, {
        cookie: bobCookie,
      })).status,
      404,
    );
    assert.equal((await call(ctx.port, 'DELETE', `/api/photo-import/tasks/${jobId}`, { cookie: bobCookie })).status, 404);
    assert.equal(
      (await call(ctx.port, 'DELETE', `/api/photo-import/tasks/${jobId}`, { cookie: aliceCookie })).status,
      200,
    );
  } finally {
    await ctx.close();
  }
});

test('admin image size settings propagate to regular users through bootstrap', async () => {
  const ctx = await startHosted();
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const custom = {
      default: { resolution: '4K', aspectRatio: '16:9' },
      resolutions: ['1K', '4K'],
      aspectRatios: ['9:16', '16:9'],
    };
    const saved = await call(ctx.port, 'PUT', '/api/settings/relay', { cookie: adminCookie, body: { imageSize: custom } });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.relay.imageSizeOverride, true);
    assert.deepEqual(saved.json.relay.imageSize.default, custom.default);

    const alice = await call(ctx.port, 'GET', '/api/bootstrap', { cookie: aliceCookie });
    assert.equal(alice.status, 200);
    assert.deepEqual(alice.json.relay.imageSize.default, custom.default);
    assert.deepEqual(alice.json.relay.imageSize.resolutions, custom.resolutions);
    assert.deepEqual(alice.json.relay.imageSize.aspectRatios, custom.aspectRatios);
    assert.equal('imageSizeOverride' in alice.json.relay, false);
    assert.equal('protocol' in alice.json.relay, false);

    // 普通用户切换模型拿到的公开载荷也带同一尺寸目录。
    const switched = await call(ctx.port, 'PUT', '/api/me/model', { cookie: aliceCookie, body: { model: 'banana-3' } });
    assert.equal(switched.status, 200, JSON.stringify(switched.json));
    assert.deepEqual(switched.json.relay.imageSize.default, custom.default);
  } finally {
    await ctx.close();
  }
});

test('hosted OOTD shot sprites are isolated per user, recorded as sprite runs and quota-preflighted', async () => {
  const planList: OotdPlanShot[] = [1, 2, 3, 4].map((index) => ({
    id: `plan-${index}`,
    slot: `shot-${index}` as OotdPlanShot['slot'],
    title: `拍摄方案 ${index}`,
    labelEn: `LOOK ${index}`,
    scene: `场景 ${index}`,
    pose: `姿势 ${index}`,
    composition: {
      framing: `景别 ${index}`,
      subjectScale: `人物占比 ${index}`,
      cameraAngle: `机位 ${index}`,
      lensLook: `构图 ${index}`,
    },
    lighting: `光线 ${index}`,
    prompt: `A natural photograph for look ${index} with a clear composition, soft daylight and an eighty-five millimeter lens look.`,
  }));
  const spriteCalls: Array<{ userId?: string; slot: string; label: string }> = [];
  let spriteCounter = 0;
  const extraDeps = {
    generateOotdPlan: async () => ({ proposals: planList }),
    generateOotdShot: async (input: OotdShotInput) => {
      const id = input.plan?.id ?? 'unknown';
      const now = new Date().toISOString();
      const record: ShotRunRecord = {
        kind: 'shot',
        runId: `hosted-shot-${id}`,
        sourceRunId: input.sourceRunId,
        sceneId: id,
        label: input.plan?.title,
        provider: 'relay',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        actualCostCny: 0.04,
        estimatedSummary: 'hosted ootd shot',
      };
      input.recorder?.reserve({
        runId: record.runId,
        kind: 'shot',
        provider: 'relay',
        model: 'tt-image-2.5',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt: now,
      });
      input.recorder?.settle(record);
      const image = await sharp({ create: { width: 60, height: 90, channels: 3, background: '#336699' } })
        .jpeg()
        .toBuffer();
      return { record, image };
    },
    generateOotdShotSprite: async (input: OotdShotSpriteInput) => {
      spriteCalls.push({ userId: undefined, slot: input.slot, label: input.slotLabel });
      spriteCounter += 1;
      const n = spriteCounter;
      const now = `2026-12-26T02:0${n}:00.000Z`;
      const runId = `hosted-sprite-${n}`;
      const cellColors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff'];
      const rects = cellColors
        .map((_, index) => {
          const color = cellColors[(index + (n === 1 ? 0 : 3)) % 6];
          return `<rect x="${(index % 3) * 40}" y="${Math.floor(index / 3) * 60}" width="40" height="60" fill="${color}"/>`;
        })
        .join('');
      const png = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120">${rects}</svg>`))
        .png()
        .toBuffer();
      const record: OotdSpriteRunRecord = {
        kind: 'sprite',
        runId,
        sourceRunId: input.sourceRunId,
        setId: input.setId,
        slot: input.slot,
        label: input.slotLabel,
        provider: 'relay',
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        actualCostCny: 0.04,
        estimatedSummary: `OOTD 精灵动图 ${input.slotLabel} · tt-image-2.5`,
        cols: 3,
        rows: 2,
        width: 120,
        height: 120,
      };
      input.recorder?.reserve({
        runId,
        kind: 'sprite',
        provider: 'relay',
        model: 'tt-image-2.5',
        unitCostCny: 0.05,
        estimatedCostCny: 0.05,
        startedAt: now,
      });
      input.recorder?.settle(record);
      return { record, png, width: 120, height: 120 };
    },
  };
  const ctx = await startHosted({ extraDeps, config: ootdConfig() });
  const waitSet = async (setId: string, cookie: string): Promise<any> => {
    const startedAt = Date.now();
    for (;;) {
      const set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie })).json.set;
      if (set?.job && set.job.status !== 'running') return set;
      if (Date.now() - startedAt > 3000) throw new Error('等待托管多拍任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-sprite');
    await seedHostedTryonResult(ctx, ctx.bobId, 'run-bob-sprite');

    const created = await call(ctx.port, 'POST', '/api/looksets/ootd', {
      cookie: aliceCookie,
      body: { sourceRunId: 'run-alice-sprite' },
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    await call(ctx.port, 'POST', `/api/looksets/${setId}/plan`, { cookie: aliceCookie });
    assert.equal((await waitSet(setId, aliceCookie)).job.status, 'succeeded');
    const render = await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
      cookie: aliceCookie,
      body: { planIds: ['plan-1', 'plan-2'] },
    });
    assert.equal(render.status, 200, JSON.stringify(render.json));
    assert.equal((await waitSet(setId, aliceCookie)).job.status, 'succeeded');

    // 只对 alice 点的那一张生成；bob 看不到也不能触发。
    assert.equal((await call(ctx.port, 'POST', `/api/looksets/${setId}/shots/shot-1/sprite`, { cookie: bobCookie })).status, 404);
    const started = await call(ctx.port, 'POST', `/api/looksets/${setId}/shots/shot-1/sprite`, { cookie: aliceCookie });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(started.json.set.job.operation, 'sprite');
    assert.equal(started.json.set.job.slot, 'shot-1');
    const spriteDone = await waitSet(setId, aliceCookie);
    assert.equal(spriteDone.job.status, 'succeeded');
    const shotOne = spriteDone.shots.find((shot: any) => shot.slot === 'shot-1');
    assert.equal(shotOne.spriteUrl, `/media/lookset/${setId}/shot-1-sprite`);
    assert.equal(shotOne.spriteGifUrl, `/media/lookset/${setId}/shot-1-sprite-gif`);
    assert.equal(shotOne.spriteGifDownloadUrl, `/media/lookset/${setId}/shot-1-sprite-gif?download=1`);
    assert.equal(shotOne.sprite.generatedAt, '2026-12-26T02:01:00.000Z');
    assert.equal(spriteDone.shots.find((shot: any) => shot.slot === 'shot-2').spriteUrl, undefined);
    assert.equal(spriteCalls.length, 1);

    const spritePath = join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'shot-1-sprite.png');
    assert.ok(existsSync(spritePath));
    const bobSetsDir = join(ctx.dir, 'users', String(ctx.bobId), 'sets', setId, 'shot-1-sprite.png');
    assert.equal(existsSync(bobSetsDir), false);

    const ownSprite = await call(ctx.port, 'GET', `/media/lookset/${setId}/shot-1-sprite?download=1`, { cookie: aliceCookie });
    assert.equal(ownSprite.status, 200);
    assert.equal(ownSprite.headers['content-type'], 'image/png');
    assert.equal(ownSprite.headers['content-disposition'], `attachment; filename="ootd-${setId}-shot-1-sprite.png"`);
    assert.match(String(ownSprite.headers['cache-control']), /no-store/);
    const spriteBytes = Buffer.from(
      await (await fetch(`http://${WEB_HOST}:${ctx.port}/media/lookset/${setId}/shot-1-sprite`, { headers: { Cookie: aliceCookie } })).arrayBuffer(),
    );
    assert.deepEqual(spriteBytes, readFileSync(spritePath));
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/shot-1-sprite`, { cookie: bobCookie })).status, 404);

    // GIF 动图：按需合成并缓存到当前用户的搭配集目录；其他用户访问 404。
    const ownGifRes = await fetch(`http://${WEB_HOST}:${ctx.port}/media/lookset/${setId}/shot-1-sprite-gif`, { headers: { Cookie: aliceCookie } });
    assert.equal(ownGifRes.status, 200);
    assert.equal(ownGifRes.headers.get('content-type'), 'image/gif');
    const gifBytes = Buffer.from(await ownGifRes.arrayBuffer());
    assert.equal(gifBytes.subarray(0, 6).toString('latin1'), 'GIF89a');
    const gifMeta = await sharp(gifBytes, { animated: true }).metadata();
    assert.equal(gifMeta.pages, 6);
    assert.equal(gifMeta.width, 40, '120 / 3');
    assert.equal(gifMeta.pageHeight, 60, '120 / 2');
    const gifPath = join(ctx.dir, 'users', String(ctx.aliceId), 'sets', setId, 'shot-1-sprite.gif');
    assert.ok(existsSync(gifPath));
    assert.deepEqual(readFileSync(gifPath), gifBytes);
    assert.equal(existsSync(join(ctx.dir, 'users', String(ctx.bobId), 'sets', setId, 'shot-1-sprite.gif')), false);
    assert.equal((await call(ctx.port, 'GET', `/media/lookset/${setId}/shot-1-sprite-gif`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: bobCookie })).status, 404);

    // 入库为 sprite 记录，按用户隔离，并计入月度花费与派生费用。
    const spriteRows = listSpriteRunsBySourceRunIds(ctx.db, ctx.aliceId, ['run-alice-sprite']);
    assert.deepEqual(spriteRows.map((row) => [row.runId, row.kind, row.slot, row.label, row.status, row.actualCostCny]), [
      ['hosted-sprite-1', 'sprite', 'shot-1', '拍摄方案 1', 'succeeded', 0.04],
    ]);
    assert.deepEqual(listSpriteRunsBySourceRunIds(ctx.db, ctx.bobId, ['run-alice-sprite']), []);
    assert.equal(getRunById(ctx.db, ctx.aliceId, 'hosted-sprite-1')?.kind, 'sprite');
    // 0.05 源 + 0.04 × 2 多拍 + 0.04 精灵图 = 0.17。
    assert.ok(Math.abs(monthlySpendCny(ctx.db, ctx.aliceId) - 0.17) < 1e-6, String(monthlySpendCny(ctx.db, ctx.aliceId)));

    const history = await call(ctx.port, 'GET', '/api/history', { cookie: aliceCookie });
    const item = history.json.items.find((entry: any) => entry.runId === 'run-alice-sprite');
    assert.equal(item.derivedCost.shotAttempts, 2);
    assert.equal(item.derivedCost.shotCny, 0.08);
    assert.equal(item.derivedCost.spriteAttempts, 1);
    assert.equal(item.derivedCost.spriteCny, 0.04);
    assert.equal(item.derivedCost.totalCny, 0.12);
    assert.deepEqual(
      item.derivedCost.items.map((entry: any) => [entry.kind, entry.label, entry.costCny]),
      [
        ['shot', '拍摄方案 1', 0.04],
        ['shot', '拍摄方案 2', 0.04],
        ['sprite', '拍摄方案 1', 0.04],
      ],
    );
    const bobHistory = await call(ctx.port, 'GET', '/api/history', { cookie: bobCookie });
    const bobItem = bobHistory.json.items.find((entry: any) => entry.runId === 'run-bob-sprite');
    assert.equal(Object.hasOwn(bobItem, 'derivedCost'), false);

    // 额度不足：403 预检拒绝，不调用生成器、不新增 run 行，旧精灵图仍可访问。
    const cap = await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.001 },
    });
    assert.equal(cap.status, 200);
    const overCap = await call(ctx.port, 'POST', `/api/looksets/${setId}/shots/shot-2/sprite`, { cookie: aliceCookie });
    assert.equal(overCap.status, 403, JSON.stringify(overCap.json));
    assert.match(overCap.json.error, /本月额度不足/);
    assert.equal(spriteCalls.length, 1);
    assert.equal(listSpriteRunsBySourceRunIds(ctx.db, ctx.aliceId, ['run-alice-sprite']).length, 1);
    assert.ok(Math.abs(monthlySpendCny(ctx.db, ctx.aliceId) - 0.17) < 1e-6);
    const stillServed = await call(ctx.port, 'GET', `/media/lookset/${setId}/shot-1-sprite`, { cookie: aliceCookie });
    assert.equal(stillServed.status, 200);
    const stillSet = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie: aliceCookie })).json.set;
    assert.equal(stillSet.shots.find((shot: any) => shot.slot === 'shot-1').spriteUrl, `/media/lookset/${setId}/shot-1-sprite`);
    assert.equal(stillSet.shots.find((shot: any) => shot.slot === 'shot-2').spriteUrl, undefined);
  } finally {
    await ctx.close();
  }
});

test('hosted manual shape repair is owner-scoped, respects the monthly cap and updates the source run row', async () => {
  const base = makeConfig();
  let visionCalls = 0;
  let repairCalls = 0;
  const repairedBytes = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#774444' } }).jpeg().toBuffer();
  const ctx = await startHosted({
    config: {
      ...base,
      relay: {
        ...base.relay,
        visionModel: 'vision-model',
        visionUnitCostCny: 0.01,
        shapeCheck: true,
      },
    },
    extraDeps: {
      shapeVisionExecute: async () => {
        visionCalls += 1;
        return {
          status: 'succeeded',
          totalLatencyMs: 1,
          usage: { cost: 0.01 },
          content: JSON.stringify({
            fields: {
              fit: { visible: true, value: 'slim' },
              hemLandmark: { visible: true, value: 'knee' },
              sleeveLength: { visible: true, value: 'long' },
            },
          }),
        };
      },
      shapeRepairExecute: async () => {
        repairCalls += 1;
        return {
          status: 'succeeded',
          resultUrl: `data:image/jpeg;base64,${repairedBytes.toString('base64')}`,
          usage: { cost: 0.03 },
          totalLatencyMs: 1,
        };
      },
    },
  });
  try {
    const sourceRunId = 'shape-hosted-src';
    const runDir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', sourceRunId);
    mkdirSync(runDir, { recursive: true });
    const original = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#445566' } }).jpeg().toBuffer();
    const resultPath = join(runDir, 'result.jpg');
    writeFileSync(resultPath, original);
    writeFileSync(join(runDir, 'case.json'), JSON.stringify({
      id: 'shape-hosted-case',
      provider: 'relay',
      mode: 'single',
      person: { url: 'https://example.com/person.jpg' },
      garmentImages: [{
        asset: { url: 'https://example.com/top.jpg' },
        categories: ['tops'],
        detail: 'beige knit top',
        garmentAttributes: { fit: 'loose', hemLandmark: 'knee', sleeveLength: 'long' },
      }],
      options: { relayAspectRatio: '2:3', relayResolution: '2K' },
    }), 'utf8');
    const startedAt = new Date().toISOString();
    const resultFile = relative(ROOT, resultPath).replaceAll('\\', '/');
    reserveRun(ctx.db, {
      runId: sourceRunId,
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
      runId: sourceRunId,
      caseId: 'shape-hosted-case',
      provider: 'relay',
      mode: 'single',
      startedAt,
      finishedAt: startedAt,
      durationMs: 10,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      actualCostCny: 0.04,
      resultFile,
      estimatedSummary: '源试衣结果',
    });

    const adminCookie = await login(ctx.port, 'admin', 'admin-password-1');
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    // 他用户看不到、也不能修正别人的结果。
    assert.equal((await call(ctx.port, 'POST', `/api/history/${sourceRunId}/shape-repair`, { cookie: bobCookie })).status, 404);

    // 月度额度不足：调用前就被拒，不产生视觉/生图调用，也不落 shape 记录。
    assert.equal((await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: 0.01 },
    })).status, 200);
    const overCap = await call(ctx.port, 'POST', `/api/history/${sourceRunId}/shape-repair`, { cookie: aliceCookie });
    assert.equal(overCap.status, 403, JSON.stringify(overCap.json));
    assert.match(overCap.json.error, /本月额度不足/);
    assert.equal(visionCalls, 0);
    assert.equal(repairCalls, 0);
    assert.equal(
      (ctx.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE user_id = ? AND kind = 'shape'").get(ctx.aliceId) as { count: number }).count,
      0,
    );

    assert.equal((await call(ctx.port, 'PATCH', `/api/admin/users/${ctx.aliceId}`, {
      cookie: adminCookie,
      body: { monthlyCapCny: null },
    })).status, 200);
    const repaired = await call(ctx.port, 'POST', `/api/history/${sourceRunId}/shape-repair`, { cookie: aliceCookie });
    assert.equal(repaired.status, 200, JSON.stringify(repaired.json));
    assert.equal(repaired.json.repaired, true);
    assert.equal(visionCalls, 1);
    assert.equal(repairCalls, 1);
    assert.equal(repaired.json.budget.reservedCny, 0.04 + 0.04);
    assert.match(repaired.json.record.runId, /^shape-/);
    assert.equal(repaired.json.record.kind, 'shape');
    assert.equal(repaired.json.record.sourceRunId, sourceRunId);

    // 源记录摘要已回写；新增一条独立的 shape 记录；历史列表仍只显示试衣结果。
    const updatedSource = getRunById(ctx.db, ctx.aliceId, sourceRunId);
    assert.equal(updatedSource?.kind, 'tryon');
    assert.equal(updatedSource?.shapeCheck?.status, 'mismatch');
    assert.equal(updatedSource?.shapeRepair?.status, 'succeeded');
    const shapeRows = ctx.db
      .prepare("SELECT run_id, status, actual_cost_cny, summary_json FROM runs WHERE user_id = ? AND kind = 'shape'")
      .all(ctx.aliceId) as Array<{ run_id: string; status: string; actual_cost_cny: number; summary_json: string }>;
    assert.equal(shapeRows.length, 1);
    assert.equal(shapeRows[0]!.status, 'succeeded');
    assert.equal(shapeRows[0]!.actual_cost_cny, 0.04);
    assert.equal((JSON.parse(shapeRows[0]!.summary_json) as { sourceRunId: string }).sourceRunId, sourceRunId);
    assert.ok(Math.abs(monthlySpendCny(ctx.db, ctx.aliceId) - 0.08) < 1e-6);
    assert.deepEqual(readFileSync(join(runDir, 'result-before-shape-repair.jpg')), original);
    assert.notDeepEqual(readFileSync(resultPath), original);

    const history = await call(ctx.port, 'GET', '/api/history', { cookie: aliceCookie });
    assert.deepEqual(history.json.items.map((item: any) => item.runId), [sourceRunId]);
    const bobHistory = await call(ctx.port, 'GET', '/api/history', { cookie: bobCookie });
    assert.deepEqual(bobHistory.json.items, []);
    assert.equal((await call(ctx.port, 'GET', `/media/run/${sourceRunId}/result`, { cookie: bobCookie })).status, 404);
  } finally {
    await ctx.close();
  }
});
