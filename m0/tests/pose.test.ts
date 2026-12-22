import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { findPosePreset } from '../src/model-presets.ts';
import {
  assertPoseReady,
  buildPosePrompt,
  buildPoseRequest,
  runPoseGeneration,
} from '../src/pose-gen.ts';
import { RunBlockedError } from '../src/run-service.ts';
import type { PoseRunRecord, ProviderRunResult } from '../src/types.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    ...overrides,
  };
}

async function tinyJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: '#445566' } }).jpeg().toBuffer();
}

test('pose prompt locks identity, outfit and background but does not force front view', () => {
  const preset = findPosePreset('side-45')!;
  const prompt = buildPosePrompt(preset);
  assert.match(prompt, /same face/i);
  assert.match(prompt, /same outfit/i);
  assert.match(prompt, /same background/i);
  assert.match(prompt, /45 degrees/i);
  assert.match(prompt, /whole body from the top of the head to the feet/i);
  assert.doesNotMatch(prompt, /front view/i);
});

test('studio pose prompt keeps identity but replaces outfit and background', () => {
  const preset = findPosePreset('studio-front')!;
  assert.equal(preset.studioOnly, true);
  const prompt = buildPosePrompt(preset, 'studio');
  assert.match(prompt, /same face/i);
  assert.match(prompt, /plain white crew-neck T-shirt/i);
  assert.match(prompt, /plain dark straight-leg trousers/i);
  assert.match(prompt, /plain white low-top sneakers/i);
  assert.match(prompt, /bright white studio backdrop/i);
  assert.match(prompt, /Remove the original background/i);
  assert.match(prompt, /Remove the original clothing/i);
  assert.match(prompt, /whole body from the top of the head to the feet/i);
  assert.match(prompt, /symmetrical catalog pose/i);
  assert.match(prompt, /Do not beautify or retouch/i);
  assert.match(prompt, /real body shape/i);
  assert.match(prompt, /unretouched/i);
  assert.doesNotMatch(prompt, /Keep the same outfit/i);
  assert.doesNotMatch(prompt, /Keep the same background/i);

  // 原图模式仍保留服装和背景；studio 预设只在 studio 模式可用。
  const originalPrompt = buildPosePrompt(preset, 'original');
  assert.match(originalPrompt, /Keep the same outfit/i);
  assert.match(originalPrompt, /Keep the same background/i);
  assert.doesNotMatch(originalPrompt, /studio backdrop/i);
});

test('pose request carries one source image and tt-image parameters', async () => {
  const preset = findPosePreset('walking')!;
  const source = { bytes: await tinyJpeg(), mime: 'image/jpeg' };
  const body = buildPoseRequest(preset, source, makeConfig().relay) as any;
  assert.equal(body.model, 'tt-image-2.5');
  assert.equal(body.params.images.length, 1);
  assert.match(body.params.images[0], /^data:image\/jpeg;base64,/);
  assert.equal(body.params.aspect_ratio, '2:3');
  assert.equal(body.params.resolution, '1K');
  assert.equal(body.params.version, 'flare');
  assert.match(body.prompt, /natural step forward/i);

  const banana = buildPoseRequest(preset, source, { ...makeConfig().relay, model: 'nano-banana-pro' }) as any;
  assert.equal(banana.params.aspectRatio, '2:3');
  assert.equal(banana.params.imageSize, '1K');
  assert.equal(banana.params.version, undefined);

  const studio = buildPoseRequest(findPosePreset('studio-front')!, source, makeConfig().relay, 'studio') as any;
  assert.match(studio.prompt, /bright white studio backdrop/i);
  assert.equal(studio.params.images.length, 1);
  assert.equal(studio.params.aspect_ratio, '2:3');
  assert.equal(studio.params.resolution, '1K');

  const studioWithPreserve = buildPoseRequest(
    findPosePreset('studio-front')!,
    source,
    makeConfig().relay,
    'studio',
    '不要瘦脸',
  ) as any;
  assert.match(studioWithPreserve.prompt, /Additional requirements from the user/);
  assert.ok(studioWithPreserve.prompt.includes('不要瘦脸'));
});

test('preserve keywords are appended to both pose modes and omitted when empty', () => {
  const keep = '不要改动脸型和五官、不要美颜';
  const studio = buildPosePrompt(findPosePreset('studio-front')!, 'studio', `  ${keep}  `);
  assert.match(studio, /Additional requirements from the user/);
  assert.ok(studio.includes(keep));
  const original = buildPosePrompt(findPosePreset('walking')!, 'original', keep);
  assert.ok(original.includes(keep));
  assert.match(original, /Change only the pose/i);

  for (const mode of ['original', 'studio'] as const) {
    const plain = buildPosePrompt(findPosePreset('walking')!, mode);
    assert.doesNotMatch(plain, /Additional requirements from the user/);
  }
});

test('pose readiness check only requires a relay key', () => {
  assert.doesNotThrow(() => assertPoseReady(makeConfig()));
  assert.throws(
    () => assertPoseReady(makeConfig({ relay: { ...makeConfig().relay, apiKey: undefined } })),
    (error: unknown) => error instanceof RunBlockedError && error.status === 400 && /RELAY_API_KEY/.test(error.message),
  );
});

test('pose generation writes sanitized artifacts, returns JPEG, and records ledger on success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-runs-'));
  try {
    const ledger: PoseRunRecord[] = [];
    const source = await tinyJpeg();
    const resultUrl = `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`;
    const outcome = await runPoseGeneration({
      modelId: 'md-test',
      preset: findPosePreset('side-45')!,
      source: { bytes: source, mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-1',
        resultUrl,
        totalLatencyMs: 10,
      }),
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.kind, 'pose');
    assert.equal(outcome.record.presetId, 'side-45');
    assert.equal(outcome.record.style, 'original');
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.estimatedCostCny, 0.05);

    const runDir = join(dir, outcome.record.runId);
    assert.ok(existsSync(join(runDir, 'request.json')));
    assert.ok(existsSync(join(runDir, 'response.json')));
    assert.ok(existsSync(join(runDir, 'summary.json')));
    assert.ok(existsSync(join(runDir, 'result.jpg')));
    const request = readFileSync(join(runDir, 'request.json'), 'utf8');
    assert.doesNotMatch(request, /base64,[A-Za-z0-9+/]{40}/);
    assert.match(request, /<.* bytes>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('studio pose generation sends the studio prompt and records the style', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-studio-'));
  try {
    const ledger: PoseRunRecord[] = [];
    let submittedPrompt = '';
    const outcome = await runPoseGeneration({
      modelId: 'md-studio',
      preset: findPosePreset('studio-front')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      style: 'studio',
      preservePrompt: '不要改动脸型和五官；保持真实身材比例',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body): Promise<ProviderRunResult> => {
        submittedPrompt = String(body.prompt ?? '');
        return {
          status: 'succeeded',
          providerTaskId: 'task-studio',
          resultUrl: `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });

    assert.match(submittedPrompt, /bright white studio backdrop/i);
    assert.match(submittedPrompt, /plain white crew-neck T-shirt/i);
    assert.ok(submittedPrompt.includes('不要改动脸型和五官；保持真实身材比例'));
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.style, 'studio');
    assert.match(outcome.record.estimatedSummary, /^棚拍姿势生成/);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.style, 'studio');
    const saved = JSON.parse(readFileSync(join(dir, outcome.record.runId, 'request.json'), 'utf8'));
    assert.match(saved.prompt, /plain dark straight-leg trousers/i);
    assert.ok(saved.prompt.includes('保持真实身材比例'));
    assert.doesNotMatch(JSON.stringify(saved), /base64,[A-Za-z0-9+/]{40}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed pose generation still records the attempt and charges no image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-fail-'));
  try {
    const ledger: PoseRunRecord[] = [];
    const outcome = await runPoseGeneration({
      modelId: 'md-test',
      preset: findPosePreset('walking')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'failed',
        totalLatencyMs: 5,
        error: '云端失败 https://signed.example/result?sign=secret',
      }),
    });

    assert.equal(outcome.record.status, 'failed');
    assert.equal(outcome.image, undefined);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.estimatedCostCny, 0.05);
    assert.doesNotMatch(outcome.record.error ?? '', /sign=secret/);
    const runDir = join(dir, outcome.record.runId);
    assert.deepEqual(readdirSync(runDir).sort(), ['request.json', 'response.json', 'summary.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

