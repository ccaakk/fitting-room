import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { unzipSync } from 'fflate';
import { LoginLimiter } from '../src/auth.ts';
import type { AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { reserveRun, settleRun } from '../src/run-store.ts';
import { createUserWithPassword, setUserPetAccess } from '../src/users.ts';
import { createPreviewServer, WEB_HOST, type HostedConfig } from '../src/web.ts';
import type { OotdPlanShot } from '../src/looksets.ts';
import type { OotdShotInput } from '../src/ootd.ts';
import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_ALL_ACTIONS } from '../src/pet/atlas/layout.ts';
import { PET_ATLAS_KEY_COLOR } from '../src/pet/atlas/prompt.ts';
import type { PetAtlasRuntime } from '../src/pet/atlas/runtime.ts';
import type { OotdSpriteRunRecord, ShotRunRecord } from '../src/types.ts';
import type { AssetMap } from '../src/types.ts';

export const ASSETS: AssetMap = {
  modelFemale: { file: 'fixtures/models/female-front.jpg' },
  modelMale: { file: 'fixtures/models/male-front.jpg' },
  topTee: { file: 'fixtures/garments/top-tee.jpg' },
  bottomJeans: { file: 'fixtures/garments/bottom-jeans.jpg' },
  dress: { file: 'fixtures/garments/dress.jpg' },
  outfitTopBottomShoes: { file: 'fixtures/garments/outfit-top-bottom-shoes.jpg' },
};

export function makeConfig(): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      // 既有测试保持 480 母版快跑；hires 用例显式打开 petHires。
      petHires: false,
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

export interface HostedCtx {
  dir: string;
  db: ReturnType<typeof openDb>;
  port: number;
  adminId: number;
  aliceId: number;
  bobId: number;
  close: () => Promise<void>;
}

export async function startHosted(
  extraDeps: Record<string, unknown> = {},
  hosted: Partial<HostedConfig> = {},
  options: { petAccess?: boolean } = {},
): Promise<HostedCtx> {
  const dir = mkdtempSync(join(tmpdir(), 'fr-pet-hosted-'));
  const db = openDb(join(dir, 'hosted.sqlite'));
  const admin = await createUserWithPassword(db, { username: 'admin', password: 'admin-password-1', isAdmin: true });
  const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
  const bob = await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
  // 普通用户默认没有桌宠权限；现有桌宠测试默认给 alice/bob 开通，权限测试传 { petAccess: false }。
  if (options.petAccess !== false) {
    setUserPetAccess(db, alice.id, true);
    setUserPetAccess(db, bob.id, true);
  }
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

export interface CallOptions {
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

export function call(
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

export async function login(port: number, username: string, password: string): Promise<string> {
  const res = await call(port, 'POST', '/api/auth/login', { body: { username, password } });
  assert.equal(res.status, 200, `login failed: ${JSON.stringify(res.json)}`);
  return (res.setCookie ?? '').split(';')[0]!;
}

export async function jpegBytes(color = '#336699'): Promise<Buffer> {
  return sharp({ create: { width: 60, height: 90, channels: 3, background: color } }).jpeg().toBuffer();
}

export async function seedHostedTryonResult(ctx: HostedCtx, userId: number, runId: string): Promise<void> {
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

export function seedHostedTryonState(
  ctx: HostedCtx,
  userId: number,
  runId: string,
  options: {
    status?: 'succeeded' | 'failed';
    resultFile?: string;
    startedAt?: string;
    reserveOnly?: boolean;
    personName?: string;
    personId?: string;
  } = {},
): void {
  const startedAt = options.startedAt ?? new Date().toISOString();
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
  if (options.reserveOnly) return;
  settleRun(ctx.db, {
    kind: 'tryon',
    runId,
    caseId: 'hosted-pet-source',
    provider: 'relay',
    mode: 'single',
    startedAt,
    finishedAt: startedAt,
    durationMs: 10,
    status: options.status ?? 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: 'hosted pet source',
    ...(options.personName ? { personName: options.personName } : {}),
    ...(options.personId ? { personId: options.personId } : {}),
    ...(options.resultFile ? { resultFile: options.resultFile } : {}),
  });
}

export const PLAN_LIST: OotdPlanShot[] = [1, 2, 3, 4].map((index) => ({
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

export function ootdDeps(): Record<string, unknown> {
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

export async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs = 20000,
): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() - startedAt > timeoutMs) throw new Error('等待任务结束超时');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export async function createCompletedOotdSet(ctx: HostedCtx, cookie: string, sourceRunId: string): Promise<string> {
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

export const ATLAS_STRIP_CELL_W = 512;
export const ATLAS_STRIP_CELL_H = 684;

export async function atlasBasePng(): Promise<Buffer> {
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536"><rect width="1024" height="1536" fill="${PET_ATLAS_KEY_COLOR}"/><rect x="400" y="200" width="220" height="1100" fill="#c0504d"/></svg>`,
  )).png().toBuffer();
}

export async function atlasStripPng(action: string, bad = false): Promise<Buffer> {
  const parts: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const left = (index % 4) * ATLAS_STRIP_CELL_W;
    const top = Math.floor(index / 4) * ATLAS_STRIP_CELL_H;
    parts.push(`<rect x="${left}" y="${top}" width="${ATLAS_STRIP_CELL_W}" height="${ATLAS_STRIP_CELL_H}" fill="${PET_ATLAS_KEY_COLOR}"/>`);
    const lift = action === 'jumping' && (index === 3 || index === 4) ? 80 : 0;
    if (bad && index === 0) {
      parts.push(`<rect x="${left + 200}" y="${top}" width="100" height="620" fill="#c0504d"/>`);
    } else {
      parts.push(`<rect x="${left + 200}" y="${top + 100 - lift}" width="100" height="${520 - lift}" rx="12" fill="#c0504d"/>`);
    }
  }
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1368">${parts.join('')}</svg>`,
  )).png().toBuffer();
}

export function atlasRunningFramePng(kind: 'A' | 'B'): Promise<Buffer> {
  const height = kind === 'A' ? 1000 : 900;
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536"><rect width="1024" height="1536" fill="${PET_ATLAS_KEY_COLOR}"/><rect x="${kind === 'A' ? 360 : 420}" y="260" width="240" height="${height}" rx="20" fill="#c0504d"/></svg>`,
  )).png().toBuffer();
}

export function atlasRunningSlotFromPrompt(prompt: string): 'A1' | 'B1' | 'A2' | 'B2' | undefined {
  if (!/\nPose [AB]:/.test(prompt)) return undefined;
  const kind = /Pose A:/.test(prompt) ? 'A' : 'B';
  const variant = /slightly different phase/.test(prompt) ? '2' : '1';
  return `${kind}${variant}` as 'A1' | 'B1' | 'A2' | 'B2';
}

export function atlasActionFromPrompt(prompt: string): string {
  if (/canonical full-body reference/.test(prompt)) return 'base';
  if (/\nPose [AB]:/.test(prompt)) return 'running-right';
  for (const action of PET_ATLAS_ALL_ACTIONS) {
    if (prompt.includes(`\n${action.name.toUpperCase()}:`)) return action.name;
  }
  throw new Error(`无法识别动作行：${prompt.slice(0, 80)}`);
}

export interface PetAtlasRuntimeOptions {
  mode?: 'ok' | 'fail';
  failActions?: string[];
  delayMs?: number;
  vision?: 'ok' | 'fail-rows' | 'error';
}

/** 测试注入的新流程运行时：只替换生图 execute、matte 与视觉 model，单项/合成/落盘全走生产代码。 */
export function petAtlasRuntime(options: 'ok' | 'fail' | PetAtlasRuntimeOptions = 'ok') {
  const initial: PetAtlasRuntimeOptions = typeof options === 'string' ? { mode: options } : options;
  const state = {
    mode: initial.mode ?? 'ok',
    failActions: new Set(initial.failActions ?? []),
    delayMs: initial.delayMs ?? 0,
    vision: initial.vision ?? 'ok',
  };
  const executeActions: string[] = [];
  const prompts: string[] = [];
  let visionCalls = 0;
  const runtime: PetAtlasRuntime = {
    execute: async (_config, body) => {
      const prompt = String(body.prompt);
      prompts.push(prompt);
      const runningSlot = atlasRunningSlotFromPrompt(prompt);
      const action = runningSlot ? `running-right:${runningSlot}` : atlasActionFromPrompt(prompt);
      executeActions.push(action);
      if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      if (state.mode === 'fail') {
        return { status: 'failed', totalLatencyMs: 5, error: '模拟图集失败' };
      }
      if (runningSlot && (state.failActions.has('running-right') || state.failActions.has(action))) {
        return { status: 'failed', totalLatencyMs: 5, error: `模拟跑步单帧失败 ${runningSlot}` };
      }
      const png = action === 'base'
        ? await atlasBasePng()
        : runningSlot
          ? await atlasRunningFramePng(/Pose A:/.test(prompt) ? 'A' : 'B')
          : await atlasStripPng(action, state.failActions.has(action));
      return {
        status: 'succeeded',
        resultUrl: `data:image/png;base64,${png.toString('base64')}`,
        totalLatencyMs: 5,
        usage: { cost: 0.03 },
      };
    },
    matte: async () => atlasStripPng('idle'),
    vision: async () => {
      visionCalls += 1;
      if (state.vision === 'error') throw new Error('视觉服务不可用');
      const verdict = state.vision === 'fail-rows'
        ? {
            ok: false,
            problems: ['waving arm torn', 'running-left faces wrong way'],
            repairRows: ['waving', 'running-left'],
          }
        : { ok: true, problems: [], repairRows: [] };
      return { skipped: false, verdict, costCny: 0.01 };
    },
  };
  return {
    runtime,
    executeActions,
    prompts,
    get visionCalls() {
      return visionCalls;
    },
    setFailActions(actions: string[]) {
      state.failActions = new Set(actions);
    },
    setMode(mode: 'ok' | 'fail') {
      state.mode = mode;
    },
    setVision(vision: 'ok' | 'fail-rows' | 'error') {
      state.vision = vision;
    },
    setDelayMs(delayMs: number) {
      state.delayMs = delayMs;
    },
  };
}
