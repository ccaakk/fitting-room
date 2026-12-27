import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import {
  OOTD_SCENES,
  buildOotdPlanPrompt,
  buildOotdPlanRequest,
  buildOotdPrompt,
  buildOotdRequest,
  findOotdScene,
  runOotdShot,
  type OotdIdentityReference,
} from '../src/ootd.ts';
import type { OotdPlanShot } from '../src/looksets.ts';
import { faceIdentitySuffixForReference } from '../src/providers/relay-media.ts';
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

test('buildOotdRequest honors an explicit image size and keeps the old default when omitted', () => {
  const scene = OOTD_SCENES[1]!;
  const source = { bytes: Buffer.from('source'), mime: 'image/jpeg' };
  const size = { resolution: '4K' as const, aspectRatio: '9:16' };

  const media = buildOotdRequest(scene, source, makeConfig().relay, undefined, size);
  const params = media.params as { aspect_ratio: string; resolution: string; quality: string };
  assert.equal(params.aspect_ratio, '9:16');
  assert.equal(params.resolution, '4K');
  assert.equal(params.quality, 'auto');

  const banana = buildOotdRequest(
    scene,
    source,
    makeConfig({ model: 'banana-3' }).relay,
    undefined,
    size,
  );
  const bananaParams = banana.params as { aspectRatio: string; imageSize: string };
  assert.equal(bananaParams.aspectRatio, '9:16');
  assert.equal(bananaParams.imageSize, '4K');

  const gemini = buildOotdRequest(
    scene,
    source,
    makeConfig({ protocol: 'gemini', model: 'banana-3' }).relay,
    undefined,
    size,
  );
  const generationConfig = gemini.generationConfig as { imageConfig: { aspectRatio: string; imageSize: string } };
  assert.deepEqual(generationConfig.imageConfig, { aspectRatio: '9:16', imageSize: '4K' });

  const plan = { prompt: 'A studio portrait.' };
  const planned = buildOotdPlanRequest(plan, source, makeConfig().relay, undefined, { resolution: '1K', aspectRatio: '1:1' });
  const planParams = planned.params as { aspect_ratio: string; resolution: string };
  assert.equal(planParams.aspect_ratio, '1:1');
  assert.equal(planParams.resolution, '1K');

  const fallback = buildOotdRequest(scene, source, makeConfig().relay);
  const fallbackParams = fallback.params as { aspect_ratio: string; resolution: string };
  assert.equal(fallbackParams.aspect_ratio, '2:3');
  assert.equal(fallbackParams.resolution, '2K');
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
      imageSize: { resolution: '4K', aspectRatio: '16:9' },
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
    const request = JSON.parse(readFileSync(join(root, outcome.record.runId, 'request.json'), 'utf8')) as {
      params: { aspect_ratio: string; resolution: string };
    };
    assert.equal(request.params.aspect_ratio, '16:9');
    assert.equal(request.params.resolution, '4K');
    assert.ok(existsSync(join(root, outcome.record.runId, 'summary.json')));
    const summary = JSON.parse(readFileSync(join(root, outcome.record.runId, 'summary.json'), 'utf8')) as ShotRunRecord;
    assert.equal(summary.sourceRunId, 'run-source');
    assert.equal(existsSync(join(root, 'models')), false, '多拍结果不写模特姿势库');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildOotdPlanPrompt keeps identity/outfit locks and lets the plan decide framing', () => {
  const plan: OotdPlanShot = {
    id: 'plan-2',
    slot: 'shot-2',
    title: '街角半身',
    labelEn: 'CORNER',
    scene: '街角',
    pose: '侧身回头',
    composition: { framing: '七分身', subjectScale: '占画面六成', cameraAngle: '低机位', lensLook: '35mm' },
    lighting: '傍晚侧光',
    prompt: 'A three-quarter street portrait at a corner, the person filling sixty percent of the frame from a low camera angle with 35mm lens look and warm evening side light.',
  };
  const prompt = buildOotdPlanPrompt(plan);
  assert.match(prompt, /Image 1/);
  assert.match(prompt, /Keep the same person/i);
  assert.match(prompt, /Do not add, remove, replace, recolor or restyle/i);
  assert.match(prompt, new RegExp(plan.prompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(prompt, /head to toe/i);
  assert.match(prompt, /Framing or cropping is allowed/i);
  assert.match(prompt, /identity and outfit lock always wins/i);
  assert.doesNotMatch(prompt, /plain white crew-neck T-shirt/i);
});

test('buildOotdPlanRequest embeds the source image and plan photography instructions', () => {
  const plan: OotdPlanShot = {
    id: 'plan-1',
    slot: 'shot-1',
    title: '街头',
    labelEn: 'STREET',
    scene: '街道',
    pose: '走路',
    composition: { framing: '全身', subjectScale: '占画面一半', cameraAngle: '平视', lensLook: '50mm' },
    lighting: '日光',
    prompt: 'A candid full-body street photograph of the person walking toward the camera in soft daylight with a fifty millimeter lens look.',
  };
  const source = { bytes: Buffer.from('source'), mime: 'image/jpeg' };
  const media = buildOotdPlanRequest(plan, source, makeConfig().relay);
  assert.match(String(media.prompt), /candid full-body street photograph/i);
  const params = media.params as { images: string[] };
  assert.equal(params.images.length, 1);
  assert.match(params.images[0]!, /^data:image\/jpeg;base64,/);
});

test('runOotdShot records the plan identity and label without touching models', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-plan-'));
  try {
    const source = await jpeg(300, 450, '#336699');
    const result = await jpeg(600, 900, '#993366');
    const plan: OotdPlanShot = {
      id: 'plan-3',
      slot: 'shot-3',
      title: '咖啡馆侧光',
      labelEn: 'CAFE LIGHT',
      scene: '咖啡馆',
      pose: '坐着',
      composition: { framing: '中景', subjectScale: '占画面七成', cameraAngle: '平视', lensLook: '85mm' },
      lighting: '窗边侧光',
      prompt: 'A relaxed medium cafe portrait by the window with warm side light, the person filling seventy percent of the frame and an eighty-five millimeter lens look.',
    };
    const ledger: ShotRunRecord[] = [];
    const outcome = await runOotdShot({
      sourceRunId: 'run-source',
      plan,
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
    assert.equal(outcome.record.sceneId, 'plan-3');
    assert.equal(outcome.record.label, '咖啡馆侧光');
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const IDENTITY: OotdIdentityReference = {
  bytes: Buffer.from('face-detail-bytes'),
  mime: 'image/jpeg',
  source: 'face-detail',
};

const PLAN_FOR_IDENTITY: OotdPlanShot = {
  id: 'plan-2',
  slot: 'shot-2',
  title: '街角半身',
  labelEn: 'CORNER',
  scene: '街角',
  pose: '侧身回头',
  composition: { framing: '七分身', subjectScale: '占画面六成', cameraAngle: '低机位', lensLook: '35mm' },
  lighting: '傍晚侧光',
  prompt: 'A three-quarter street portrait at a corner, the person filling sixty percent of the frame from a low camera angle with 35mm lens look and warm evening side light.',
};

test('buildOotdPrompt with a face-detail reference locks facial features to Image 2 and everything else to Image 1', () => {
  const scene = OOTD_SCENES[0]!;
  const prompt = buildOotdPrompt(scene, IDENTITY);
  assert.match(prompt, /Image 2 is a close-up facial-detail reference/i);
  assert.match(prompt, /facial-features reference only/i);
  assert.match(prompt, /Copy only the facial features/i);
  assert.match(
    prompt,
    /Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2/,
  );
  assert.match(prompt, /Image 1 is the only source for the outfit, shoes, accessories, pose, body and scene/);
  assert.match(prompt, /Image 2 is not a body reference/);
  assert.match(prompt, /copy every facial feature faithfully from Image 2/i);
  assert.match(prompt, /Do not add, remove, replace, recolor or restyle/i);
  assert.match(prompt, new RegExp(scene.prompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(prompt, /only source for who the person is/i);
  assert.doesNotMatch(prompt, /same person, face, facial features/i);
  assert.doesNotMatch(prompt, /replace the entire outfit/i);
  assert.equal(prompt.split('\n').at(-1), faceIdentitySuffixForReference(2, { headshot: true }));
});

test('buildOotdPlanPrompt with a face-detail reference works for close-up plans without forcing a full-body shot', () => {
  const prompt = buildOotdPlanPrompt(PLAN_FOR_IDENTITY, IDENTITY);
  assert.match(prompt, /Image 2 is a close-up facial-detail reference/i);
  assert.match(prompt, /Copy only the facial features/i);
  assert.match(prompt, /Image 1 is the only source for the outfit, shoes, accessories, pose, body and scene/);
  assert.match(prompt, /Image 2 is not a body reference/);
  assert.match(prompt, /Copy every facial feature faithfully from Image 2/i);
  assert.match(prompt, /whether the face is small in the frame or shown close-up/i);
  assert.match(prompt, /identity, pose and outfit lock always wins/i);
  assert.match(prompt, new RegExp(PLAN_FOR_IDENTITY.prompt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(prompt, /in a full-body shot/i);
  assert.doesNotMatch(prompt, /only source for who the person is/i);
  assert.doesNotMatch(prompt, /same person, face, facial features/i);
  assert.equal(prompt.split('\n').at(-1), faceIdentitySuffixForReference(2, { headshot: true }));
});

test('OOTD requests send the face-detail reference as Image 2 after the source image', () => {
  const scene = OOTD_SCENES[1]!;
  const source = { bytes: Buffer.from('source-bytes'), mime: 'image/jpeg' };
  const media = buildOotdRequest(scene, source, makeConfig().relay, IDENTITY);
  const params = media.params as { images: string[] };
  assert.equal(params.images.length, 2);
  assert.equal(params.images[0], `data:image/jpeg;base64,${source.bytes.toString('base64')}`);
  assert.equal(params.images[1], `data:image/jpeg;base64,${IDENTITY.bytes.toString('base64')}`);

  const gemini = buildOotdPlanRequest(
    PLAN_FOR_IDENTITY,
    source,
    makeConfig({ protocol: 'gemini', model: 'banana-3' }).relay,
    IDENTITY,
  );
  const contents = gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>;
  const inline = contents[0]!.parts
    .filter((part) => 'inlineData' in part)
    .map((part) => (part.inlineData as { data: string }).data);
  assert.deepEqual(inline, [source.bytes.toString('base64'), IDENTITY.bytes.toString('base64')]);

  const single = buildOotdPlanRequest(PLAN_FOR_IDENTITY, source, makeConfig().relay);
  assert.equal((single.params as { images: string[] }).images.length, 1);
});

test('runOotdShot forwards the face-detail reference to the provider request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-identity-'));
  try {
    const source = await jpeg(300, 450, '#336699');
    const result = await jpeg(600, 900, '#993366');
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runOotdShot({
      sourceRunId: 'run-source',
      plan: PLAN_FOR_IDENTITY,
      source: { bytes: source, mime: 'image/jpeg' },
      identity: IDENTITY,
      config: makeConfig(),
      runsDir: root,
      execute: async (_config, body) => {
        bodies.push(body);
        return {
          status: 'succeeded',
          resultUrl: `data:image/jpeg;base64,${result.toString('base64')}`,
          totalLatencyMs: 12,
          usage: { cost: 0.05 },
        };
      },
      recordLedger: () => undefined,
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(bodies.length, 1);
    const body = bodies[0]!;
    assert.match(String(body.prompt), /Image 2 is a close-up facial-detail reference/i);
    const params = body.params as { images: string[] };
    assert.equal(params.images.length, 2);
    assert.equal(params.images[0], `data:image/jpeg;base64,${source.toString('base64')}`);
    assert.equal(params.images[1], `data:image/jpeg;base64,${IDENTITY.bytes.toString('base64')}`);

    const singleBodies: Array<Record<string, unknown>> = [];
    await runOotdShot({
      sourceRunId: 'run-source',
      plan: PLAN_FOR_IDENTITY,
      source: { bytes: source, mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: root,
      execute: async (_config, body) => {
        singleBodies.push(body);
        return {
          status: 'succeeded',
          resultUrl: `data:image/jpeg;base64,${result.toString('base64')}`,
          totalLatencyMs: 12,
          usage: { cost: 0.05 },
        };
      },
      recordLedger: () => undefined,
    });
    assert.equal((singleBodies[0]!.params as { images: string[] }).images.length, 1);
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
