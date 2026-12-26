import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import {
  OOTD_SCENES,
  buildOotdPrompt,
  buildOotdRequest,
  findOotdScene,
  runOotdShot,
} from '../src/ootd.ts';
import type { ShotRunRecord } from '../src/types.ts';

function makeConfig(overrides: Partial<AppConfig['relay']> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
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

async function jpeg(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

test('OOTD defines three fixed scenes with labels and distinct pose/scene prompts', () => {
  assert.deepEqual(
    OOTD_SCENES.map((scene) => scene.id),
    ['street', 'cafe', 'studio'],
  );
  assert.deepEqual(
    OOTD_SCENES.map((scene) => scene.labelEn),
    ['STREET', 'CAFE', 'STUDIO'],
  );
  assert.equal(findOotdScene('street')?.label, '街头漫步');
  assert.equal(findOotdScene('unknown'), undefined);
  const prompts = OOTD_SCENES.map((scene) => scene.prompt);
  assert.equal(new Set(prompts).size, 3);
  assert.match(prompts[0]!, /street|walk/i);
  assert.match(prompts[1]!, /cafe|coffee/i);
  assert.match(prompts[2]!, /studio/i);
});

test('buildOotdPrompt locks identity and outfit while allowing pose and scene changes', () => {
  const scene = OOTD_SCENES[0]!;
  const prompt = buildOotdPrompt(scene);
  assert.match(prompt, /Image 1/);
  assert.match(prompt, /Keep the same person/i);
  assert.match(prompt, /outfit/i);
  assert.match(prompt, /Do not add, remove, replace, recolor or restyle/i);
  assert.match(prompt, /Change only the pose, background, lighting/i);
  assert.match(prompt, /head to toe/i);
  assert.match(prompt, new RegExp(scene.prompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(prompt, /replace the entire outfit/i);
  assert.doesNotMatch(prompt, /plain white crew-neck T-shirt/i);
});

test('buildOotdRequest embeds the source image for media and gemini protocols', () => {
  const scene = OOTD_SCENES[1]!;
  const source = { bytes: Buffer.from('source'), mime: 'image/jpeg' };
  const media = buildOotdRequest(scene, source, makeConfig().relay);
  assert.equal(media.model, 'tt-image-2.5');
  assert.match(String(media.prompt), /cafe/i);
  const params = media.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.equal(params.images.length, 1);
  assert.match(params.images[0]!, /^data:image\/jpeg;base64,/);
  assert.equal(params.aspect_ratio, '2:3');
  assert.equal(params.resolution, '2K');

  const gemini = buildOotdRequest(scene, source, makeConfig({ protocol: 'gemini', model: 'banana-3' }).relay);
  const contents = gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>;
  assert.ok(contents[0]!.parts.some((part) => 'inlineData' in part));
  assert.ok(contents[0]!.parts.some((part) => typeof part.text === 'string'));
});

test('runOotdShot records a shot run and writes the normalized result without touching models', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-'));
  try {
    const source = await jpeg(300, 450, '#336699');
    const result = await jpeg(600, 900, '#993366');
    const ledger: ShotRunRecord[] = [];
    const outcome = await runOotdShot({
      sourceRunId: 'run-source',
      scene: OOTD_SCENES[2]!,
      source: { bytes: source, mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: root,
      execute: async () => ({
        status: 'succeeded',
        resultUrl: `data:image/jpeg;base64,${result.toString('base64')}`,
        totalLatencyMs: 12,
        usage: { cost: 0.05 },
      }),
      recordLedger: (record) => ledger.push(record),
    });

    assert.equal(outcome.record.kind, 'shot');
    assert.equal(outcome.record.sourceRunId, 'run-source');
    assert.equal(outcome.record.sceneId, 'studio');
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.actualCostCny, 0.05);
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.ok(outcome.record.resultFile && existsSync(outcome.record.resultFile));
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.kind, 'shot');
    assert.ok(existsSync(join(root, outcome.record.runId, 'request.json')));
    assert.ok(existsSync(join(root, outcome.record.runId, 'summary.json')));
    const summary = JSON.parse(readFileSync(join(root, outcome.record.runId, 'summary.json'), 'utf8')) as ShotRunRecord;
    assert.equal(summary.sourceRunId, 'run-source');
    assert.equal(existsSync(join(root, 'models')), false, '多拍结果不写模特姿势库');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runOotdShot refuses to call the provider without an API key', async () => {
  let called = false;
  await assert.rejects(
    runOotdShot({
      sourceRunId: 'run-source',
      scene: OOTD_SCENES[0]!,
      source: { bytes: Buffer.from('x'), mime: 'image/jpeg' },
      config: makeConfig({ apiKey: '' }),
      execute: async () => {
        called = true;
        return { status: 'succeeded', totalLatencyMs: 1 };
      },
    }),
    /RELAY_API_KEY/,
  );
  assert.equal(called, false);
});
