import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { RunBlockedError } from '../src/run-service.ts';
import { runPetRig } from '../src/pet/rig/run.ts';
import type { PetRigAutoFitFn } from '../src/pet/rig/run.ts';
import type { RigImageExecutor, RigPngNormalizer, RigVisionExecutor } from '../src/pet/rig/ai.ts';
import type { PetRigWorkerRequest, PetRigWorkerResponse } from '../src/pet/rig/types.ts';
import {
  assertPetRigReady,
  callRigfitAutoFit,
  petRigPlanInfo,
  petRigfitUrl,
  rigfitHealth,
} from '../src/pet/rig/worker-client.ts';
import type { OotdSpriteRunRecord } from '../src/types.ts';

const M0 = join(import.meta.dirname, '..');

function makeConfig(overrides: Partial<AppConfig['relay']> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.3,
      visionModel: 'vision-test',
      visionUnitCostCny: 0.1,
      ...overrides,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.8 },
  };
}

const GEOMETRY_OK = {
  garmentType: 'dress',
  bodyBox: { left: 0.22, top: 0.04, right: 0.78, bottom: 0.96 },
  headBox: { left: 0.36, top: 0.04, right: 0.64, bottom: 0.24 },
  faceBox: { left: 0.41, top: 0.09, right: 0.59, bottom: 0.21 },
  legsBox: { left: 0.38, top: 0.74, right: 0.62, bottom: 0.96 },
};

const SCORE_MARK = 'selecting the best rig reference plate';
const GEOMETRY_MARK = 'automatic 2D rig layer extraction';

async function colorPng(color: string): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 12, channels: 3, background: color } }).png().toBuffer();
}

const normalizeStub: RigPngNormalizer = async (input) => ({ png: input, width: 8, height: 12 });

function fixtureWorkerResponse(): PetRigWorkerResponse {
  const fixture = JSON.parse(
    readFileSync(join(M0, 'tests/fixtures/pet-rig-worker-contract.json'), 'utf8'),
  ) as { response: Omit<PetRigWorkerResponse, 'template'> };
  const template = JSON.parse(readFileSync(join(M0, 'deploy/rigfit/rigfit/template.json'), 'utf8')) as Record<string, unknown>;
  return { ...fixture.response, template };
}

function fakePipelineAi(png: Buffer): { execute: RigImageExecutor; vision: RigVisionExecutor; download: (url: string) => Promise<Buffer>; normalize: RigPngNormalizer } {
  const execute: RigImageExecutor = async () => ({
    status: 'succeeded',
    totalLatencyMs: 5,
    resultUrl: 'https://cdn.invalid/1.png',
    usage: { cost: 0.01 },
  });
  const vision: RigVisionExecutor = async (_config, body) => {
    const text = JSON.stringify(body);
    if (text.includes(SCORE_MARK)) {
      return {
        status: 'succeeded',
        totalLatencyMs: 5,
        content: JSON.stringify({ identityOutfit: 8, fullBody: 8, rigPose: 8, cleanBackground: 8, anatomy: 8, problems: [] }),
      };
    }
    if (text.includes(GEOMETRY_MARK)) {
      return { status: 'succeeded', totalLatencyMs: 5, content: JSON.stringify(GEOMETRY_OK) };
    }
    return { status: 'failed', totalLatencyMs: 5, error: '未知提示词' };
  };
  return { execute, vision, download: async () => png, normalize: normalizeStub };
}

test('runPetRig succeeds with injected auto-fit and writes rig run artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-rig-job-'));
  const runsDir = join(dir, 'runs');
  try {
    const png = await colorPng('#cc4477');
    const ledger: OotdSpriteRunRecord[] = [];
    let request: PetRigWorkerRequest | undefined;
    const autoFit: PetRigAutoFitFn = async (req) => {
      request = req;
      return fixtureWorkerResponse();
    };
    const outcome = await runPetRig({
      sourceRunId: 'run-source',
      slot: 'history',
      slotLabel: '历史结果',
      shot: { bytes: png, mime: 'image/png' },
      config: makeConfig(),
      skinId: 'pet-rig-a1b2c3',
      displayName: '骨骼桌宠',
      candidates: 1,
      expressions: ['smile'],
      runsDir,
      recordLedger: (record) => ledger.push(record),
      ai: fakePipelineAi(png),
      autoFit,
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.kind, 'sprite');
    assert.equal(outcome.record.cols, 0);
    assert.equal(outcome.record.estimatedCostCny, 2 * 0.3 + 2 * 0.1);
    assert.equal(outcome.record.actualCostCny, 0.02);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.runId, outcome.record.runId);
    assert.match(outcome.skin?.manifest.render?.kind ?? '', /^rig$/);
    assert.equal(outcome.skin?.files.has('rig.json'), true);
    assert.equal(outcome.skin?.files.has('mini.png'), true);
    assert.equal(request?.v, 1);
    assert.equal(request?.skin.id, 'pet-rig-a1b2c3');
    assert.equal(request?.expressions.length, 1);
    assert.equal(request?.expressions[0]!.name, 'smile');
    assert.equal(request?.geometry.garmentType, 'dress');
    assert.ok(Buffer.from(request?.rigPlatePngBase64 ?? '', 'base64').length > 0);
    assert.deepEqual(request?.canvas, { w: 480, h: 640, baseline_y: 600 });

    const runDir = join(runsDir, outcome.record.runId);
    for (const file of [
      'summary.json',
      'rig-summary.json',
      'auto-fit-report.json',
      'selected/rig-plate.png',
      'candidates/candidate-1/result.png',
      'expressions/smile/result.png',
    ]) {
      assert.equal(existsSync(join(runDir, file)), true, `应写出 ${file}`);
    }
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
    assert.equal(summary.kind, 'sprite');
    assert.equal(summary.status, 'succeeded');
    assert.match(summary.estimatedSummary, /2\.5D 桌宠/);
    const report = JSON.parse(readFileSync(join(runDir, 'auto-fit-report.json'), 'utf8'));
    assert.deepEqual(report.textures, ['body', 'head', 'eye_l', 'eye_r']);
    assert.deepEqual(report.expressions, ['smile']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPetRig settles a failed record when auto-fit rejects or returns malformed output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-rig-job-'));
  try {
    const png = await colorPng('#aa8833');
    for (const autoFit of [
      async () => { throw new Error('拆层服务返回 500：auto-fit failed'); },
      async () => ({ ...fixtureWorkerResponse(), v: 2 as 1 }),
    ] as PetRigAutoFitFn[]) {
      const ledger: OotdSpriteRunRecord[] = [];
      const outcome = await runPetRig({
        sourceRunId: 'run-source',
        slot: 'history',
        slotLabel: '历史结果',
        shot: { bytes: png, mime: 'image/png' },
        config: makeConfig(),
        skinId: 'pet-rig-a1b2c3',
        displayName: '骨骼桌宠',
        candidates: 1,
        expressions: ['smile'],
        runsDir: join(dir, 'runs'),
        recordLedger: (record) => ledger.push(record),
        ai: fakePipelineAi(png),
        autoFit,
      });
      assert.equal(outcome.record.status, 'failed');
      assert.equal(outcome.skin, undefined);
      assert.match(outcome.record.error ?? '', /拆层|版本/);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0]!.status, 'failed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPetRig checks readiness and skips RIGFIT_URL when auto-fit is injected', async () => {
  const saved = process.env.RIGFIT_URL;
  delete process.env.RIGFIT_URL;
  try {
    assert.equal(petRigfitUrl(), undefined);
    assert.throws(() => assertPetRigReady(), (error: unknown) => error instanceof RunBlockedError && /RIGFIT_URL/.test(error.message));
    const dir = mkdtempSync(join(tmpdir(), 'fitting-rig-job-'));
    try {
      const png = await colorPng('#3366cc');
      await assert.rejects(
        () => runPetRig({
          sourceRunId: 'run-source',
          slot: 'history',
          slotLabel: '历史结果',
          shot: { bytes: png, mime: 'image/png' },
          config: makeConfig(),
          skinId: 'pet-rig-a1b2c3',
          displayName: '骨骼桌宠',
          runsDir: join(dir, 'runs'),
          ai: fakePipelineAi(png),
        }),
        /RIGFIT_URL/,
      );
      const outcome = await runPetRig({
        sourceRunId: 'run-source',
        slot: 'history',
        slotLabel: '历史结果',
        shot: { bytes: png, mime: 'image/png' },
        config: makeConfig(),
        skinId: 'pet-rig-a1b2c3',
        displayName: '骨骼桌宠',
        candidates: 1,
        expressions: ['smile'],
        runsDir: join(dir, 'runs'),
        ai: fakePipelineAi(png),
        autoFit: async () => fixtureWorkerResponse(),
      });
      assert.equal(outcome.record.status, 'succeeded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    if (saved === undefined) delete process.env.RIGFIT_URL;
    else process.env.RIGFIT_URL = saved;
  }
});

test('petRigPlanInfo reports availability and plan costs', () => {
  const relay = makeConfig().relay;
  const noWorker = petRigPlanInfo(relay, false);
  assert.equal(noWorker.available, false);
  assert.match(noWorker.reason ?? '', /RIGFIT_URL/);
  assert.equal(noWorker.candidates, 3);
  assert.equal(noWorker.estimatedCostCny, 5 * 0.3 + 4 * 0.1);
  const noKey = petRigPlanInfo(makeConfig({ apiKey: undefined }).relay, true);
  assert.equal(noKey.available, false);
  assert.match(noKey.reason ?? '', /Key/);
  const noVision = petRigPlanInfo(makeConfig({ visionModel: '' }).relay, true);
  assert.equal(noVision.available, false);
  assert.match(noVision.reason ?? '', /视觉模型/);
  const ready = petRigPlanInfo(relay, true);
  assert.equal(ready.available, true);
  assert.equal(ready.reason, undefined);
});

test('callRigfitAutoFit maps worker responses and errors', async () => {
  const req = {
    v: 1,
    skin: { id: 'pet-rig-a1b2c3', name: 'x' },
    canvas: { w: 480, h: 640, baseline_y: 600 },
    window: { w: 240, h: 320 },
    rigPlatePngBase64: 'AA==',
    geometry: {},
    expressions: [],
  } satisfies PetRigWorkerRequest;

  const ok = await callRigfitAutoFit(req, {
    url: 'http://rigfit.invalid',
    fetchImpl: (async () => new Response(JSON.stringify({ v: 1, files: {} }), { status: 200 })) as typeof fetch,
  });
  assert.equal(ok.v, 1);

  await assert.rejects(
    () => callRigfitAutoFit(req, {
      url: 'http://rigfit.invalid',
      fetchImpl: (async () => new Response(JSON.stringify({ error: 'bad geometry' }), { status: 422 })) as typeof fetch,
    }),
    /拆层服务返回 422：bad geometry/,
  );
  await assert.rejects(
    () => callRigfitAutoFit(req, {
      url: 'http://rigfit.invalid',
      fetchImpl: (async () => new Response('<html>nginx</html>', { status: 502 })) as typeof fetch,
    }),
    /拆层服务返回 502：<html>nginx<\/html>/,
  );
  await assert.rejects(
    () => callRigfitAutoFit(req, {
      url: 'http://rigfit.invalid',
      fetchImpl: (async () => new Response(JSON.stringify({ v: 2 }), { status: 200 })) as typeof fetch,
    }),
    /版本不支持/,
  );
  await assert.rejects(
    () => callRigfitAutoFit(req, {
      url: 'http://rigfit.invalid',
      fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch,
    }),
    /拆层服务调用失败：ECONNREFUSED/,
  );
  await assert.rejects(() => callRigfitAutoFit(req, { url: '', fetchImpl: (async () => { throw new Error('不应调用'); }) as typeof fetch }), /RIGFIT_URL/);

  assert.equal(
    await rigfitHealth({ url: 'http://rigfit.invalid', fetchImpl: (async () => new Response('{"ok":true}', { status: 200 })) as typeof fetch }),
    true,
  );
  assert.equal(
    await rigfitHealth({ url: 'http://rigfit.invalid', fetchImpl: (async () => new Response('{"ok":false}', { status: 200 })) as typeof fetch }),
    false,
  );
  assert.equal(
    await rigfitHealth({ url: 'http://rigfit.invalid', fetchImpl: (async () => new Response('nope', { status: 503 })) as typeof fetch }),
    false,
  );
});
