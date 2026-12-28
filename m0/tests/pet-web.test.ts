import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { unzipSync } from 'fflate';
import { LoginLimiter } from '../src/auth.ts';
import type { AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { reserveRun, settleRun } from '../src/run-store.ts';
import { createUserWithPassword } from '../src/users.ts';
import { createPreviewServer, WEB_HOST, type HostedConfig } from '../src/web.ts';
import type { OotdPlanShot } from '../src/looksets.ts';
import type { OotdShotInput } from '../src/ootd.ts';
import type { PetActionSheetInput } from '../src/pet-action-sheet.ts';
import {
  PET_ACTION_SHEET_H,
  PET_ACTION_SHEET_W,
  runPetActionSheet,
} from '../src/pet-action-sheet.ts';
import type { OotdSpriteRunRecord, ShotRunRecord } from '../src/types.ts';
import type { AssetMap } from '../src/types.ts';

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

interface HostedCtx {
  dir: string;
  db: ReturnType<typeof openDb>;
  port: number;
  adminId: number;
  aliceId: number;
  bobId: number;
  close: () => Promise<void>;
}

async function startHosted(
  extraDeps: Record<string, unknown> = {},
  hosted: Partial<HostedConfig> = {},
): Promise<HostedCtx> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-pet-hosted-'));
  const db = openDb(join(dir, 'hosted.sqlite'));
  const admin = await createUserWithPassword(db, { username: 'admin', password: 'admin-password-1', isAdmin: true });
  const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
  const bob = await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
  const deps = {
    checkModelPhoto: async () => ({ status: 'passed', imageSize: { width: 8, height: 8 } }),
    ...extraDeps,
  };
  const server: Server = createPreviewServer({
    config: {
      ...makeConfig(),
      relay: {
        ...makeConfig().relay,
        visionModel: 'vision-model',
        visionUnitCostCny: 0.01,
      },
    },
    assets: ASSETS,
    ...deps,
    hosted: {
      db,
      dataDir: dir,
      cookieSecure: false,
      limiter: new LoginLimiter(),
      ...hosted,
    },
  } as Parameters<typeof createPreviewServer>[0]);
  await new Promise<void>((res) => server.listen(0, WEB_HOST, res));
  const port = (server.address() as AddressInfo).port;
  return {
    dir,
    db,
    port,
    adminId: admin.id,
    aliceId: alice.id,
    bobId: bob.id,
    close: async () => {
      await new Promise<void>((res) => server.close(() => res()));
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
): Promise<{ status: number; json: any; buffer: Buffer; setCookie: string | undefined; headers: Record<string, string | string[] | undefined> }> {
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
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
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
          buffer,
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
  return (res.setCookie ?? '').split(';')[0]!;
}

async function jpegBytes(color = '#336699'): Promise<Buffer> {
  return sharp({ create: { width: 60, height: 90, channels: 3, background: color } }).jpeg().toBuffer();
}

async function seedHostedTryonResult(ctx: HostedCtx, userId: number, runId: string): Promise<void> {
  const resultDir = join(ctx.dir, 'users', String(userId), 'runs', runId);
  mkdirSync(resultDir, { recursive: true });
  const resultPath = join(resultDir, 'result.jpg');
  writeFileSync(resultPath, await jpegBytes());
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
    caseId: 'hosted-pet-source',
    provider: 'relay',
    mode: 'single',
    startedAt,
    finishedAt: startedAt,
    durationMs: 10,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: 'hosted pet source',
    resultFile: resultPath,
  });
}

const PLAN_LIST: OotdPlanShot[] = [1, 2, 3, 4].map((index) => ({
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
  prompt: `A natural photograph for look ${index}.`,
}));

function ootdDeps(): Record<string, unknown> {
  return {
    generateOotdPlan: async () => ({ proposals: PLAN_LIST }),
    generateOotdShot: async (input: OotdShotInput) => {
      const id = input.plan?.id ?? 'unknown';
      const now = '2026-12-26T02:00:00.000Z';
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
      return { record, image: await jpegBytes() };
    },
  };
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs = 5000,
): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error('等待任务结束超时');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function createCompletedOotdSet(ctx: HostedCtx, cookie: string, sourceRunId: string): Promise<string> {
  const created = await call(ctx.port, 'POST', '/api/looksets/ootd', {
    cookie,
    body: { sourceRunId },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const setId: string = created.json.set.id;
  await call(ctx.port, 'POST', `/api/looksets/${setId}/plan`, { cookie });
  await waitFor(async () => {
    const set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie })).json.set;
    return set?.job && set.job.status !== 'running' ? set : undefined;
  });
  const render = await call(ctx.port, 'POST', `/api/looksets/${setId}/render`, {
    cookie,
    body: { planIds: ['plan-1', 'plan-2'] },
  });
  assert.equal(render.status, 200, JSON.stringify(render.json));
  await waitFor(async () => {
    const set = (await call(ctx.port, 'GET', `/api/looksets/${setId}`, { cookie })).json.set;
    return set?.job && set.job.status !== 'running' ? set : undefined;
  });
  return setId;
}

async function sheetPng(): Promise<Buffer> {
  const colors = ['#f8f8f8', '#eeeeee', '#e4e4e4', '#dadada', '#d0d0d0', '#c6c6c6', '#bcbcbc', '#b2b2b2'];
  const rects = Array.from({ length: 16 }, (_, index) => {
    const col = index % 4;
    const row = Math.floor(index / 4);
    return `<rect x="${col * 340}" y="${row * 510}" width="340" height="510" fill="${colors[(row + col) % colors.length]}"/>`;
  }).join('');
  return sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${PET_ACTION_SHEET_W}" height="${PET_ACTION_SHEET_H}">${rects}</svg>`),
  )
    .png()
    .toBuffer();
}

async function mattedCell(): Promise<Buffer> {
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="510"><rect x="140" y="70" width="70" height="390" rx="10" fill="#c0504d"/></svg>`,
    ),
  )
    .png()
    .toBuffer();
}

function petSheetGenerator(mode: 'ok' | 'fail' = 'ok') {
  const calls: PetActionSheetInput[] = [];
  return {
    calls,
    generate: async (input: PetActionSheetInput) => {
      calls.push(input);
      const sheet = mode === 'ok' ? await sheetPng() : await sharp({ create: { width: 1200, height: 1200, channels: 3, background: '#ccc' } }).png().toBuffer();
      return runPetActionSheet({
        ...input,
        execute: async () => ({
          status: 'succeeded',
          resultUrl: `data:image/png;base64,${sheet.toString('base64')}`,
          totalLatencyMs: 5,
          usage: { cost: 0.03 },
        }),
        matte: async () => mattedCell(),
      });
    },
  };
}

test('pet tokens and Bearer auth: token only reaches /api/pet/* and is isolated per user', async () => {
  const ctx = await startHosted();
  const mutating = (path: string, cookie: string, body?: unknown) =>
    call(ctx.port, 'POST', path, { cookie, body });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    assert.equal((await call(ctx.port, 'GET', '/api/pet-tokens')).status, 401);
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet-tokens', {
        cookie: aliceCookie,
        body: { name: 'x' },
        headers: { 'X-FR-Client': '' },
      })).status,
      403,
      '没有 X-FR-Client 的非 GET 仍要过跨站校验',
    );

    const created = await mutating('/api/pet-tokens', aliceCookie, { name: '我的桌宠' });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.match(created.json.token, /^frp_/);
    assert.equal(created.json.summary.name, '我的桌宠');
    assert.equal(created.json.serverUrl, '');
    const token: string = created.json.token;
    const tokenId: string = created.json.summary.id;

    const listed = await call(ctx.port, 'GET', '/api/pet-tokens', { cookie: aliceCookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.tokens.length, 1);
    assert.equal(JSON.stringify(listed.json).includes(token), false);

    const bearer = { Authorization: `Bearer ${token}` };
    const petList = await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer });
    assert.equal(petList.status, 200);
    assert.deepEqual(petList.json.skins, []);
    // 带外站 Origin 的 Bearer GET 不受浏览器跨站校验影响。
    const withEvilOrigin = await call(ctx.port, 'GET', '/api/pet/skins', {
      headers: { ...bearer, Origin: 'https://evil.example' },
    });
    assert.equal(withEvilOrigin.status, 200);

    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: { Authorization: 'Bearer nope' } })).status, 401);
    const noPetMutation = await call(ctx.port, 'POST', '/api/pet/skins', {
      headers: { ...bearer, 'X-FR-Client': 'web' },
      body: {},
    });
    assert.equal(noPetMutation.status, 403, '令牌不能创建任务');
    const otherApi = await call(ctx.port, 'GET', '/api/looksets', { headers: bearer });
    assert.equal(otherApi.status, 401, 'Bearer 不能访问非桌宠接口');

    // 用过之后 lastUsedAt 更新。
    const afterUse = await call(ctx.port, 'GET', '/api/pet-tokens', { cookie: aliceCookie });
    assert.ok(afterUse.json.tokens[0].lastUsedAt);

    // bob 的令牌看不到 alice 的皮肤目录，也不能撤销 alice 的令牌。
    const bobTokenRes = await mutating('/api/pet-tokens', bobCookie, { name: 'bob 桌宠' });
    assert.equal(bobTokenRes.status, 200);
    const bobBearer = { Authorization: `Bearer ${bobTokenRes.json.token}` };
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bobBearer })).status, 200);
    assert.equal(
      (await call(ctx.port, 'DELETE', `/api/pet-tokens/${tokenId}`, { cookie: bobCookie })).status,
      404,
    );
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer })).status, 200);
    // 不支持的令牌接口方法。
    assert.equal(
      (await call(ctx.port, 'DELETE', '/api/pet-tokens', { cookie: aliceCookie })).status,
      405,
    );

    const revoked = await call(ctx.port, 'DELETE', `/api/pet-tokens/${tokenId}`, {
      cookie: aliceCookie,
    });
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.json.tokens, []);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer })).status, 401);
  } finally {
    await ctx.close();
  }
});

test('hosted pet skins: generate from a completed shot, preview, bundle with cookie and Bearer, isolate and delete', async () => {
  const gen = petSheetGenerator('ok');
  const ctx = await startHosted({ ...ootdDeps(), generatePetActionSheet: gen.generate });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-pet');
    const setId = await createCompletedOotdSet(ctx, aliceCookie, 'run-alice-pet');

    // 还没完成的槽位 / 不存在的槽位。
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body: { setId, slot: 'shot-3' } })).status,
      404,
    );
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body: { setId, slot: 'nope' } })).status,
      404,
    );
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: bobCookie, body: { setId, slot: 'shot-1' } })).status,
      404,
      '别人的搭配集不可用',
    );

    const started = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: aliceCookie,
      body: { setId, slot: 'shot-1', displayName: '街拍桌宠' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const skinId: string = started.json.skin.id;
    assert.match(skinId, /^pet-[a-z0-9]+-[a-z0-9]+$/);
    assert.equal(started.json.skin.displayName, '街拍桌宠');
    assert.equal(gen.calls.length, 1);
    assert.equal(gen.calls[0]!.slot, 'shot-1');

    const done = await waitFor(async () => {
      const res = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { cookie: aliceCookie });
      assert.equal(res.status, 200);
      return res.json.skin.status === 'running' ? undefined : res.json.skin;
    });
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(done.error, undefined);
    assert.deepEqual(done.idleCycle, ['idle_0', 'idle_1', 'idle_2', 'idle_3']);
    assert.deepEqual(Object.keys(done.actions).sort(), ['jumping', 'waiting', 'waving']);
    assert.equal(done.actionStepsMs.jumping, 110);
    assert.equal(done.frameKeys.length, 16);
    assert.equal(Object.keys(done.frameUrls).length, 16);
    assert.equal(done.frameUrls.idle_0, `/media/pet/${skinId}/idle_0`);
    assert.equal(done.sourceUrl, `/media/pet/${skinId}/source`);
    assert.equal(done.bundleUrl, `/api/pet/skins/${skinId}/bundle`);
    assert.ok(done.estimatedCostCny > 0);
    assert.ok(done.bundleBytes > 0);

    // 帧预览：alice 可看，bob 和未登录不可看。
    const frame = await call(ctx.port, 'GET', done.frameUrls.idle_0, { cookie: aliceCookie });
    assert.equal(frame.status, 200);
    assert.equal(frame.headers['content-type'], 'image/png');
    const frameMeta = await sharp(frame.buffer).metadata();
    assert.deepEqual([frameMeta.width, frameMeta.height], [480, 640]);
    assert.equal((await call(ctx.port, 'GET', done.frameUrls.idle_0)).status, 401);
    assert.equal((await call(ctx.port, 'GET', done.frameUrls.idle_0, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/pet/${skinId}/../pet` , { cookie: aliceCookie })).status, 404);

    // 列表：alice 一条；bob 空。
    const aliceList = await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie });
    assert.equal(aliceList.json.skins.length, 1);
    assert.equal(aliceList.json.skins[0].id, skinId);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/pet/skins', { cookie: bobCookie })).json.skins, []);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { cookie: bobCookie })).status, 404);

    // bundle：网页 Cookie 下载与桌宠 Bearer 下载都可用，zip 只含预期文件。
    const cookieBundle = await call(ctx.port, 'GET', done.bundleUrl, { cookie: aliceCookie });
    assert.equal(cookieBundle.status, 200);
    assert.equal(cookieBundle.headers['content-type'], 'application/zip');
    assert.match(String(cookieBundle.headers['content-disposition'] ?? ''), new RegExp(`fitting-${skinId}\\.zip`));
    const entries = unzipSync(new Uint8Array(cookieBundle.buffer));
    const names = Object.keys(entries).sort();
    assert.equal(names.length, 18, '16 帧 + mini + pet.json');
    assert.ok(names.includes('pet.json'));
    assert.ok(names.includes('mini.png'));
    assert.ok(names.includes('idle_0.png'));
    assert.ok(names.includes('waiting_3.png'));
    assert.equal(names.some((name) => name.includes('source') || name.includes('skin.json')), false);
    const manifest = JSON.parse(Buffer.from(entries['pet.json']!).toString('utf8'));
    assert.equal(manifest.id, skinId);
    assert.equal(manifest.display_name, '街拍桌宠');
    assert.equal(manifest.source.provider, 'fitting-room');
    assert.equal(manifest.actions.waving.length, 4);
    assert.equal(manifest.action_steps_ms.waiting, 180);

    const tokenRes = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: '桌宠' } });
    assert.equal(tokenRes.status, 200);
    const aliceBearer = { Authorization: `Bearer ${tokenRes.json.token}` };
    const petList = await call(ctx.port, 'GET', '/api/pet/skins', { headers: aliceBearer });
    assert.equal(petList.status, 200);
    assert.equal(petList.json.skins.length, 1);
    assert.equal(petList.json.skins[0].status, 'succeeded');
    const petOne = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { headers: aliceBearer });
    assert.equal(petOne.status, 200);
    assert.equal(petOne.json.skin.frameKeys.length, 16);
    const bearerBundle = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { headers: aliceBearer });
    assert.equal(bearerBundle.status, 200);
    assert.equal(bearerBundle.buffer.length, cookieBundle.buffer.length);
    assert.equal(bearerBundle.headers['content-type'], 'application/zip');

    // bob 的令牌拿不到 alice 的皮肤 / bundle。
    const bobToken = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: bobCookie, body: { name: 'bob' } });
    const bobBearer = { Authorization: `Bearer ${bobToken.json.token}` };
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { headers: bobBearer })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { headers: bobBearer })).status, 404);

    // 删除：网页端可删；删后列表、bundle、帧都 404。
    const deleted = await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie: aliceCookie });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json.skins, []);
    assert.equal((await call(ctx.port, 'GET', done.bundleUrl, { cookie: aliceCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', done.frameUrls.idle_0, { cookie: aliceCookie })).status, 404);
    assert.equal((await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie: aliceCookie })).status, 404);
    // 桌宠令牌不能删除皮肤。
    assert.equal(
      (await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { headers: aliceBearer })).status,
      403,
    );
  } finally {
    await ctx.close();
  }
});

test('hosted pet skins: missing matte config is rejected before creating a skin; generation failures persist as failed', async () => {
  const savedMatte = process.env.MATTE_URL;
  delete process.env.MATTE_URL;
  // 1) 没有注入生成器且未配置 MATTE_URL：应直接被挡下。
  const ctx1 = await startHosted(ootdDeps());
  try {
    const cookie = await login(ctx1.port, 'alice', 'alice-password-1');
    await seedHostedTryonResult(ctx1, ctx1.aliceId, 'run-alice-pet');
    const setId = await createCompletedOotdSet(ctx1, cookie, 'run-alice-pet');
    const blocked = await call(ctx1.port, 'POST', '/api/pet/skins', {
      cookie,
      body: { setId, slot: 'shot-1' },
    });
    assert.equal(blocked.status, 400, JSON.stringify(blocked.json));
    assert.match(blocked.json.error, /抠图服务/);
    assert.deepEqual((await call(ctx1.port, 'GET', '/api/pet/skins', { cookie })).json.skins, []);
  } finally {
    await ctx1.close();
    if (savedMatte !== undefined) process.env.MATTE_URL = savedMatte;
  }

  // 2) 生成器返回失败：skin 状态落成 failed，错误信息可读，不产生 bundle。
  const gen = petSheetGenerator('fail');
  const ctx2 = await startHosted({ ...ootdDeps(), generatePetActionSheet: gen.generate });
  try {
    const cookie = await login(ctx2.port, 'alice', 'alice-password-1');
    await seedHostedTryonResult(ctx2, ctx2.aliceId, 'run-alice-pet-fail');
    const setId = await createCompletedOotdSet(ctx2, cookie, 'run-alice-pet-fail');
    const started = await call(ctx2.port, 'POST', '/api/pet/skins', {
      cookie,
      body: { setId, slot: 'shot-1' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const skinId: string = started.json.skin.id;
    const failed = await waitFor(async () => {
      const res = await call(ctx2.port, 'GET', `/api/pet/skins/${skinId}`, { cookie });
      return res.json.skin.status === 'running' ? undefined : res.json.skin;
    });
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /处理失败|2:3/);
    assert.equal('bundleUrl' in failed, false);
    assert.equal((await call(ctx2.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { cookie })).status, 404);
    const list = (await call(ctx2.port, 'GET', '/api/pet/skins', { cookie })).json.skins;
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'failed');
  } finally {
    await ctx2.close();
  }
});