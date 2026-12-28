import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { strFromU8, unzipSync } from 'fflate';
import { LoginLimiter } from '../src/auth.ts';
import type { AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { reserveRun, settleRun } from '../src/run-store.ts';
import { createUserWithPassword } from '../src/users.ts';
import { createPreviewServer, WEB_HOST } from '../src/web.ts';
import { runPetRig, type PetRigRunInput } from '../src/pet/rig/run.ts';
import type { RigImageExecutor, RigPngNormalizer, RigVisionExecutor } from '../src/pet/rig/ai.ts';
import type { PetRigWorkerResponse } from '../src/pet/rig/types.ts';
import type { AssetMap } from '../src/types.ts';

const M0 = join(import.meta.dirname, '..');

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
      visionModel: 'vision-model',
      visionUnitCostCny: 0.01,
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
  aliceId: number;
  bobId: number;
  close: () => Promise<void>;
}

async function startHosted(extraDeps: Record<string, unknown> = {}): Promise<HostedCtx> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-pet-rig-hosted-'));
  const db = openDb(join(dir, 'hosted.sqlite'));
  const admin = await createUserWithPassword(db, { username: 'admin', password: 'admin-password-1', isAdmin: true });
  const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
  const bob = await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
  const server: Server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    ...extraDeps,
    hosted: { db, dataDir: dir, cookieSecure: false, limiter: new LoginLimiter() },
  } as Parameters<typeof createPreviewServer>[0]);
  await new Promise<void>((res) => server.listen(0, WEB_HOST, res));
  const port = (server.address() as AddressInfo).port;
  return {
    dir,
    db,
    port,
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

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 20000): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error('等待任务结束超时');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function seedHostedTryonResult(ctx: HostedCtx, userId: number, runId: string): Promise<void> {
  const resultDir = join(ctx.dir, 'users', String(userId), 'runs', runId);
  mkdirSync(resultDir, { recursive: true });
  const resultPath = join(resultDir, 'result.jpg');
  writeFileSync(resultPath, await sharp({ create: { width: 60, height: 90, channels: 3, background: '#336699' } }).jpeg().toBuffer());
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
    caseId: 'hosted-rig-source',
    provider: 'relay',
    mode: 'single',
    startedAt,
    finishedAt: startedAt,
    durationMs: 10,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: 'hosted rig source',
    resultFile: resultPath,
  });
}

const GEOMETRY_OK = {
  garmentType: 'dress',
  bodyBox: { left: 0.22, top: 0.04, right: 0.78, bottom: 0.96 },
  headBox: { left: 0.36, top: 0.04, right: 0.64, bottom: 0.24 },
  faceBox: { left: 0.41, top: 0.09, right: 0.59, bottom: 0.21 },
  legsBox: { left: 0.38, top: 0.74, right: 0.62, bottom: 0.96 },
};

async function colorPng(color: string): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 12, channels: 3, background: color } }).png().toBuffer();
}

function fixtureWorkerResponse(): PetRigWorkerResponse {
  const fixture = JSON.parse(
    readFileSync(join(M0, 'tests/fixtures/pet-rig-worker-contract.json'), 'utf8'),
  ) as { response: Omit<PetRigWorkerResponse, 'template'> };
  const template = JSON.parse(readFileSync(join(M0, 'deploy/rigfit/rigfit/template.json'), 'utf8')) as Record<string, unknown>;
  return { ...fixture.response, template };
}

function rigGenerator() {
  const calls: PetRigRunInput[] = [];
  let failNext = false;
  const normalizeStub: RigPngNormalizer = async (input) => ({ png: input, width: 8, height: 12 });
  const generate = async (input: PetRigRunInput) => {
    calls.push(input);
    const png = await colorPng('#cc5577');
    const execute: RigImageExecutor = async () => ({
      status: 'succeeded',
      totalLatencyMs: 5,
      resultUrl: 'https://cdn.invalid/1.png',
      usage: { cost: 0.01 },
    });
    const vision: RigVisionExecutor = async (_config, body) => {
      const text = JSON.stringify(body);
      if (text.includes('selecting the best rig reference plate')) {
        return {
          status: 'succeeded',
          totalLatencyMs: 5,
          content: JSON.stringify({ identityOutfit: 8, fullBody: 8, rigPose: 8, cleanBackground: 8, anatomy: 8, problems: [] }),
        };
      }
      if (text.includes('automatic 2D rig layer extraction')) {
        return { status: 'succeeded', totalLatencyMs: 5, content: JSON.stringify(GEOMETRY_OK) };
      }
      return { status: 'failed', totalLatencyMs: 5, error: '未知提示词' };
    };
    const shouldFail = failNext;
    failNext = false;
    return runPetRig({
      ...input,
      ai: { execute, vision, download: async () => png, normalize: normalizeStub },
      autoFit: async () => {
        if (shouldFail) throw new Error('拆层服务返回 500：auto-fit failed');
        return fixtureWorkerResponse();
      },
    });
  };
  return {
    calls,
    generate,
    failNext: () => { failNext = true; },
  };
}

test('hosted 2.5D rig skin: generate, media, flat bundle, Bearer read-only and failure persistence', async () => {
  const savedRigfit = process.env.RIGFIT_URL;
  delete process.env.RIGFIT_URL;
  const gen = rigGenerator();
  const ctx = await startHosted({ generatePetRig: gen.generate });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-rig');

    // RIGFIT_URL 未配置时列表接口给出不可用原因；旧动作表链路不受影响。
    const listBefore = await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie });
    assert.equal(listBefore.status, 200);
    assert.equal(listBefore.json.rigPlan.available, false);
    assert.match(listBefore.json.rigPlan.reason, /RIGFIT_URL/);
    assert.equal(listBefore.json.rigPlan.candidates, 3);

    // 参数校验。
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body: { runId: 'run-alice-rig', render: 'weird' } })).status,
      400,
    );
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', {
        cookie: aliceCookie,
        body: { runId: 'run-alice-rig', render: 'rig', candidates: 99 },
      })).status,
      400,
    );

    const started = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: aliceCookie,
      body: { runId: 'run-alice-rig', render: 'rig', displayName: '骨骼桌宠', candidates: 1, expressions: ['smile'] },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const skinId: string = started.json.skin.id;
    assert.match(skinId, /^pet-[a-z0-9]+-[a-z0-9]+$/);
    assert.equal(started.json.skin.renderKind, 'rig');
    assert.equal(started.json.rigPlan.available, false);
    assert.equal(gen.calls.length, 1);
    assert.equal(gen.calls[0]!.plan?.candidates, 1);
    assert.deepEqual(gen.calls[0]!.plan?.expressions, ['smile']);

    const done = await waitFor(async () => {
      const res = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { cookie: aliceCookie });
      assert.equal(res.status, 200);
      return res.json.skin.status === 'running' ? undefined : res.json.skin;
    });
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(done.renderKind, 'rig');
    assert.equal(done.render.kind, 'rig');
    assert.equal(done.render.version, 1);
    assert.deepEqual(done.render.files, [
      'rig.json',
      'template.json',
      'body.png',
      'expr_smile_eye_l.png',
      'expr_smile_eye_r.png',
      'expr_smile_head.png',
      'eye_l.png',
      'eye_r.png',
      'head.png',
    ]);
    assert.deepEqual(done.frameKeys, ['idle_0']);
    assert.equal(done.sourceUrl, undefined);
    assert.equal(done.rigUrls.rig, `/media/pet/${skinId}/rig`);
    assert.equal(done.rigUrls.template, `/media/pet/${skinId}/template`);
    assert.equal(done.rigUrls.files['body.png'], `/media/pet/${skinId}/body.png`);
    assert.equal(done.frameUrls.idle_0, `/media/pet/${skinId}/idle_0`);
    assert.equal(done.bundleUrl, `/api/pet/skins/${skinId}/bundle`);
    assert.ok(done.estimatedCostCny > 0);
    assert.ok(done.bundleBytes > 0);

    // 媒体：rig.json / template.json 走 JSON，部件 PNG 可直接取；未声明文件与穿越路径 404，跨用户不可见。
    const rigRes = await call(ctx.port, 'GET', done.rigUrls.rig, { cookie: aliceCookie });
    assert.equal(rigRes.status, 200);
    assert.match(String(rigRes.headers['content-type']), /application\/json/);
    assert.equal(rigRes.json.id, skinId);
    assert.equal(rigRes.json.template, 'template.json');
    const templateRes = await call(ctx.port, 'GET', done.rigUrls.template, { cookie: aliceCookie });
    assert.equal(templateRes.status, 200);
    assert.equal(templateRes.json.name, 'front-fullbody-v1');
    const bodyPng = await call(ctx.port, 'GET', done.rigUrls.files['body.png'], { cookie: aliceCookie });
    assert.equal(bodyPng.status, 200);
    assert.equal(bodyPng.headers['content-type'], 'image/png');
    assert.equal((await call(ctx.port, 'GET', `/media/pet/${skinId}/secret.png`, { cookie: aliceCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/pet/${skinId}/rig`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/pet/${skinId}/rig`)).status, 401);

    // 扁平 bundle：只含 pet.json + 声明文件，无子目录。
    const bundle = await call(ctx.port, 'GET', done.bundleUrl, { cookie: aliceCookie });
    assert.equal(bundle.status, 200);
    const entries = unzipSync(new Uint8Array(bundle.buffer));
    assert.deepEqual(Object.keys(entries).sort(), [
      'body.png',
      'expr_smile_eye_l.png',
      'expr_smile_eye_r.png',
      'expr_smile_head.png',
      'eye_l.png',
      'eye_r.png',
      'head.png',
      'idle_0.png',
      'mini.png',
      'pet.json',
      'rig.json',
      'template.json',
    ]);
    const manifest = JSON.parse(strFromU8(entries['pet.json']!));
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.source.kind, 'pet-rig');
    assert.equal(manifest.render.kind, 'rig');
    assert.equal(JSON.parse(strFromU8(entries['rig.json']!)).id, skinId);

    // Bearer 只读：可列、可下载 bundle，不能创建或删除。
    const tokenRes = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: '桌宠' } });
    const bearer = { Authorization: `Bearer ${tokenRes.json.token}` };
    const petList = await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer });
    assert.equal(petList.status, 200);
    assert.equal(petList.json.skins[0].renderKind, 'rig');
    assert.equal(petList.json.rigPlan.available, false);
    const bearerBundle = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { headers: bearer });
    assert.equal(bearerBundle.status, 200);
    assert.equal(bearerBundle.buffer.length, bundle.buffer.length);
    assert.equal((await call(ctx.port, 'POST', '/api/pet/skins', { headers: bearer, body: { runId: 'run-alice-rig', render: 'rig' } })).status, 403);
    assert.equal((await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { headers: bearer })).status, 403);

    // 失败也会落成 failed 皮肤并保留错误。
    gen.failNext();
    const failing = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: aliceCookie,
      body: { runId: 'run-alice-rig', render: 'rig', candidates: 1, expressions: ['smile'] },
    });
    assert.equal(failing.status, 200, JSON.stringify(failing.json));
    const failedSkin = await waitFor(async () => {
      const res = await call(ctx.port, 'GET', `/api/pet/skins/${failing.json.skin.id}`, { cookie: aliceCookie });
      return res.json.skin.status === 'running' ? undefined : res.json.skin;
    });
    assert.equal(failedSkin.status, 'failed');
    assert.match(failedSkin.error, /拆层服务返回 500/);
    assert.equal(failedSkin.render, undefined);
  } finally {
    await ctx.close();
    if (savedRigfit === undefined) delete process.env.RIGFIT_URL;
    else process.env.RIGFIT_URL = savedRigfit;
  }
});
