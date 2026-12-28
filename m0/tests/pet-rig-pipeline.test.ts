import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { buildPetRigPlan, normalizeRigExpressionNames } from '../src/pet/rig/plan.ts';
import { runPetRigPipeline } from '../src/pet/rig/pipeline.ts';
import type { RigImageExecutor, RigPngNormalizer, RigVisionExecutor } from '../src/pet/rig/ai.ts';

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
  eyeLeft: { x: 0.46, y: 0.14, r: 0.02 },
  eyeRight: { x: 0.54, y: 0.14, r: 0.02 },
  neck: [0.5, 0.25],
  shoulderL: [0.36, 0.29],
  shoulderR: [0.64, 0.29],
  elbowL: [0.3, 0.42],
  elbowR: [0.7, 0.42],
  wristL: [0.27, 0.55],
  wristR: [0.73, 0.55],
  hipL: [0.34, 0.56],
  hipR: [0.66, 0.56],
  waist: [0.5, 0.4],
  hemL: [0.3, 0.72],
  hemR: [0.7, 0.72],
};

async function colorPng(color: string): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 12, channels: 3, background: color } }).png().toBuffer();
}

const SCORE_MARK = 'selecting the best rig reference plate';
const GEOMETRY_MARK = 'automatic 2D rig layer extraction';
const EXPRESSION_MARK = 'Change ONLY the facial expression';

function scoreJson(value: number, problems: string[] = []): string {
  return JSON.stringify({
    identityOutfit: value,
    fullBody: value,
    rigPose: value,
    cleanBackground: value,
    anatomy: value,
    problems,
  });
}

const normalizeStub: RigPngNormalizer = async (input) => ({ png: input, width: 8, height: 12 });

function withTempDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fitting-rig-pipeline-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('pipeline generates candidates, picks the best score, writes geometry and tolerates failed expressions', withTempDir(async (dir) => {
  const runDir = join(dir, 'run');
  const [pngA, pngB, pngC, pngD] = await Promise.all([
    colorPng('#aa2222'),
    colorPng('#22aa22'),
    colorPng('#2222aa'),
    colorPng('#aaaa22'),
  ]);
  const downloads: Buffer[] = [pngA!, pngB!, pngC!, pngD!];
  let imageCount = 0;
  let scoreCount = 0;
  let visionCount = 0;
  const execute: RigImageExecutor = async (_config, body) => {
    const text = JSON.stringify(body);
    imageCount += 1;
    if (text.includes(EXPRESSION_MARK) && text.includes('clearly surprised')) {
      return { status: 'failed', totalLatencyMs: 7, error: '中转失败' };
    }
    return { status: 'succeeded', totalLatencyMs: 5, resultUrl: `https://cdn.invalid/${imageCount}.png` };
  };
  const vision: RigVisionExecutor = async (_config, body) => {
    visionCount += 1;
    const text = JSON.stringify(body);
    if (text.includes(SCORE_MARK)) {
      scoreCount += 1;
      const content = scoreCount === 1 ? scoreJson(6, ['arms close to body']) : scoreJson(9);
      return { status: 'succeeded', totalLatencyMs: 5, content };
    }
    if (text.includes(GEOMETRY_MARK)) {
      return { status: 'succeeded', totalLatencyMs: 5, content: JSON.stringify(GEOMETRY_OK) };
    }
    return { status: 'failed', totalLatencyMs: 5, error: '未知提示词' };
  };
  const download = async (url: string) => downloads[Number(url.match(/(\d+)\.png$/)?.[1] ?? '1') - 1]!;

  const result = await runPetRigPipeline({
    source: { bytes: pngA!, mime: 'image/png' },
    config: makeConfig(),
    runDir,
    skinId: 'pet-rig-a1b2c3',
    skinName: '测试 2.5D',
    candidates: 2,
    expressions: ['smile', 'surprised'],
    ai: { execute, vision, download, normalize: normalizeStub },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.selectedPng, pngB);
  assert.equal(result.geometry?.garmentType, 'dress');
  assert.deepEqual(result.expressionPngs.map((item) => item.name), ['smile']);
  assert.deepEqual(result.expressionPngs[0]!.png, pngC);
  assert.equal(imageCount, 4);
  assert.equal(visionCount, 3);
  assert.equal(result.estimatedCostCny, 1.5);
  assert.equal(result.stats.imageCalls, 4);
  assert.equal(result.stats.visionCalls, 3);

  for (const file of [
    'summary.json',
    'candidates/candidate-1/request.json',
    'candidates/candidate-1/result.png',
    'candidates/candidate-2/score.json',
    'vision/scores.json',
    'selected/rig-plate.png',
    'selected/geometry.json',
    'expressions/smile/result.png',
    'expressions/surprised/response.json',
  ]) {
    assert.equal(existsSync(join(runDir, file)), true, `应写出 ${file}`);
  }
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.equal(summary.selected.candidate, 2);
  assert.equal(summary.selected.total, 45);
  assert.deepEqual(summary.candidates.map((c: { total: number }) => c.total), [30, 45]);
  assert.equal(summary.candidates[0].scoresFile, 'candidates/candidate-1/score.json');
  assert.equal(summary.candidates[0].file, 'candidates/candidate-1/result.png');
  assert.equal(summary.geometry.garmentType, 'dress');
  assert.equal(summary.geometry.file, 'selected/geometry.json');
  assert.equal(summary.expressions[0].status, 'succeeded');
  assert.equal(summary.expressions[1].status, 'failed');
  assert.equal(summary.source.sha256.length, 64);
  assert.equal(summary.plan.candidates, 2);
  assert.equal(summary.aborted, null);
}));

test('pipeline fails cleanly when geometry vision fails and skips expressions', withTempDir(async (dir) => {
  const runDir = join(dir, 'run');
  const png = await colorPng('#3355aa');
  let imageCount = 0;
  const execute: RigImageExecutor = async () => {
    imageCount += 1;
    return { status: 'succeeded', totalLatencyMs: 5, resultUrl: `https://cdn.invalid/${imageCount}.png` };
  };
  const vision: RigVisionExecutor = async (_config, body) => {
    const text = JSON.stringify(body);
    if (text.includes(SCORE_MARK)) return { status: 'succeeded', totalLatencyMs: 5, content: scoreJson(8) };
    return { status: 'failed', totalLatencyMs: 5, error: '几何模型挂了' };
  };
  const result = await runPetRigPipeline({
    source: { bytes: png, mime: 'image/png' },
    config: makeConfig(),
    runDir,
    skinId: 'pet-rig-a1b2c3',
    candidates: 1,
    expressions: ['smile'],
    ai: { execute, vision, download: async () => png, normalize: normalizeStub },
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /几何/);
  assert.equal(result.geometry, undefined);
  assert.equal(result.expressionPngs.length, 0);
  assert.equal(imageCount, 1);
  assert.equal(existsSync(join(runDir, 'selected', 'geometry.json')), false);
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.match(String(summary.geometry.error), /几何/);
}));

test('pipeline stops when the estimated budget would be exceeded', withTempDir(async (dir) => {
  const runDir = join(dir, 'run');
  const png = await colorPng('#33aa55');
  let imageCount = 0;
  const execute: RigImageExecutor = async () => {
    imageCount += 1;
    return { status: 'succeeded', totalLatencyMs: 5, resultUrl: `https://cdn.invalid/${imageCount}.png` };
  };
  const vision: RigVisionExecutor = async () => ({ status: 'succeeded', totalLatencyMs: 5, content: scoreJson(8) });
  const result = await runPetRigPipeline({
    source: { bytes: png, mime: 'image/png' },
    config: makeConfig(),
    runDir,
    skinId: 'pet-rig-a1b2c3',
    candidates: 3,
    expressions: ['smile'],
    budgetCny: 0.35,
    ai: { execute, vision, download: async () => png, normalize: normalizeStub },
  });
  assert.equal(result.ok, false);
  assert.equal(imageCount, 1);
  assert.match(result.aborted ?? '', /超过预算/);
  assert.equal(result.error, result.aborted);
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.match(String(summary.aborted), /超过预算/);
}));

test('pipeline falls back from openai-images to media protocol and records the fallback', withTempDir(async (dir) => {
  const runDir = join(dir, 'run');
  const png = await colorPng('#aa2288');
  const protocols: string[] = [];
  const execute: RigImageExecutor = async (config) => {
    protocols.push(config.relay.protocol);
    if (config.relay.protocol === 'openai-images') {
      return { status: 'failed', totalLatencyMs: 5, error: 'Invalid URL (POST /v1/images/edits/async)' };
    }
    return { status: 'succeeded', totalLatencyMs: 5, resultUrl: 'https://cdn.invalid/1.png' };
  };
  const vision: RigVisionExecutor = async (_config, body) => {
    const text = JSON.stringify(body);
    if (text.includes(SCORE_MARK)) return { status: 'succeeded', totalLatencyMs: 5, content: scoreJson(8) };
    return { status: 'succeeded', totalLatencyMs: 5, content: JSON.stringify(GEOMETRY_OK) };
  };
  const result = await runPetRigPipeline({
    source: { bytes: png, mime: 'image/png' },
    config: makeConfig({ protocol: 'openai-images' }),
    runDir,
    skinId: 'pet-rig-a1b2c3',
    candidates: 1,
    expressions: ['smile'],
    ai: { execute, vision, download: async () => png, normalize: normalizeStub },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(protocols.slice(0, 2), ['openai-images', 'media']);
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.equal(summary.protocolFallbacks.length, 1);
  assert.equal(summary.protocolFallbacks[0].from, 'openai-images');
  assert.equal(summary.protocolFallbacks[0].to, 'media');
}));

test('plan defaults, cost estimate and expression name normalization', () => {
  const relay = makeConfig().relay;
  const plan = buildPetRigPlan(relay);
  assert.equal(plan.candidates, 3);
  assert.deepEqual(plan.expressions, ['smile', 'surprised']);
  assert.equal(plan.imageCalls, 5);
  assert.equal(plan.visionCalls, 4);
  assert.equal(plan.estimatedCostCny, 5 * 0.3 + 4 * 0.1);
  assert.equal(plan.budgetCny, 5);
  assert.deepEqual(normalizeRigExpressionNames(['Smile', 'smile', 'bad name!', 'wink', 'happy', 'wink']), ['smile', 'wink', 'happy']);
  assert.deepEqual(normalizeRigExpressionNames([]), ['smile', 'surprised']);
  assert.deepEqual(normalizeRigExpressionNames('WINK, happy'), ['wink', 'happy']);
  assert.throws(() => buildPetRigPlan(relay, { candidates: 9 }), /候选数量/);
  assert.throws(() => buildPetRigPlan(relay, { budgetCny: 0 }), /预算/);
  const custom = buildPetRigPlan(relay, { candidates: 1, expressions: ['wink'], budgetCny: 2 });
  assert.equal(custom.candidates, 1);
  assert.deepEqual(custom.expressions, ['wink']);
  assert.equal(custom.imageCalls, 2);
  assert.equal(custom.visionCalls, 2);
  assert.equal(custom.estimatedCostCny, 0.8);
});

test('pipeline runs candidates, scoring and expressions concurrently while preserving order', withTempDir(async (dir) => {
  const runDir = join(dir, 'run');
  const png = await colorPng('#4466aa');
  let activeImages = 0;
  let maxImages = 0;
  let activeExpressions = 0;
  let maxExpressions = 0;
  let activeScores = 0;
  let maxScores = 0;
  const execute: RigImageExecutor = async (_config, body) => {
    const text = JSON.stringify(body);
    const isExpression = text.includes(EXPRESSION_MARK);
    activeImages += 1;
    maxImages = Math.max(maxImages, activeImages);
    if (isExpression) {
      activeExpressions += 1;
      maxExpressions = Math.max(maxExpressions, activeExpressions);
    }
    await new Promise((resolve) => setTimeout(resolve, isExpression && text.includes('clearly surprised') ? 30 : 12));
    activeImages -= 1;
    if (isExpression) activeExpressions -= 1;
    return { status: 'succeeded', totalLatencyMs: 5, resultUrl: 'https://cdn.invalid/result.png' };
  };
  const vision: RigVisionExecutor = async (_config, body) => {
    const text = JSON.stringify(body);
    if (text.includes(SCORE_MARK)) {
      activeScores += 1;
      maxScores = Math.max(maxScores, activeScores);
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeScores -= 1;
      return { status: 'succeeded', totalLatencyMs: 5, content: scoreJson(8) };
    }
    if (text.includes(GEOMETRY_MARK)) {
      return { status: 'succeeded', totalLatencyMs: 5, content: JSON.stringify(GEOMETRY_OK) };
    }
    return { status: 'failed', totalLatencyMs: 5, error: '未知提示词' };
  };
  const result = await runPetRigPipeline({
    source: { bytes: png, mime: 'image/png' },
    config: makeConfig(),
    runDir,
    skinId: 'pet-rig-concurrent',
    candidates: 3,
    expressions: ['smile', 'surprised'],
    ai: { execute, vision, download: async () => png, normalize: normalizeStub },
  });
  assert.equal(result.ok, true);
  assert.ok(maxImages >= 3, `候选生图应并发（实际最大 ${maxImages}）`);
  assert.ok(maxExpressions >= 2, `表情生图应并发（实际最大 ${maxExpressions}）`);
  assert.ok(maxScores >= 3, `候选打分应并发（实际最大 ${maxScores}）`);
  assert.deepEqual(result.expressionPngs.map((item) => item.name), ['smile', 'surprised']);
  const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
  assert.deepEqual(summary.candidates.map((item: { index: number }) => item.index), [1, 2, 3]);
  assert.deepEqual(summary.expressions.map((item: { name: string }) => item.name), ['smile', 'surprised']);
}));

test('pipeline refuses to run without relay key or vision model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-rig-pipeline-'));
  mkdirSync(join(dir, 'run'), { recursive: true });
  try {
    const source = { bytes: Buffer.from('x'), mime: 'image/png' };
    await assert.rejects(
      () => runPetRigPipeline({ source, config: makeConfig({ apiKey: undefined }), runDir: join(dir, 'run'), skinId: 'pet-rig-a1b2c3' }),
      /RELAY_API_KEY/,
    );
    await assert.rejects(
      () => runPetRigPipeline({ source, config: makeConfig({ visionModel: '' }), runDir: join(dir, 'run'), skinId: 'pet-rig-a1b2c3' }),
      /视觉模型/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
