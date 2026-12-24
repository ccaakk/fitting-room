import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import {
  buildGarmentPrompt,
  buildGarmentRequest,
  GARMENT_ASPECT_RATIO,
  runGarmentImageGeneration,
} from '../src/garment-gen.ts';
import { RunBlockedError } from '../src/run-service.ts';
import type { ProviderRunResult, WardrobeRunRecord } from '../src/types.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    ...overrides,
  };
}

async function tinyJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 24, height: 36, channels: 3, background: '#445566' } }).jpeg().toBuffer();
}

test('garment prompt asks for a clean white-background product photo of the garment only', () => {
  const prompt = buildGarmentPrompt('tshirt', '白色');
  assert.match(prompt, /a T-shirt in "白色"/);
  assert.match(buildGarmentPrompt('tshirt', 'white'), /a white T-shirt/);
  assert.match(prompt, /remove the person/i);
  assert.match(prompt, /white background/i);
  assert.match(prompt, /Keep the exact same color, pattern/i);
  assert.match(prompt, /No text, no logo, no watermark/i);

  // 没填颜色时退化为品类本身。
  assert.match(buildGarmentPrompt('jeans'), /a jeans/);
});

test('garment prompt preserves real proportions and reconstructs occluded inner garments', () => {
  const plain = buildGarmentPrompt('shirt', '白色');
  assert.match(plain, /Preserve the real cut and proportions/);
  assert.match(plain, /Do not slim, taper, lengthen, shorten/);
  assert.doesNotMatch(plain, /Reconstruct a complete/);
  assert.doesNotMatch(plain, /covering garment is NOT part/);

  const occluded = buildGarmentPrompt('shirt', '白色', {
    occluded: true,
    visibleParts: ['collar', 'cuff'],
    layer: 0,
  });
  assert.match(occluded, /shows only the visible parts of this garment \(collar, cuff\)/);
  assert.match(occluded, /Reconstruct a complete/);
  assert.match(occluded, /Never copy the covering garment/);
  assert.doesNotMatch(occluded, /USER NOTES FOR THE HIDDEN PARTS/);

  const hinted = buildGarmentPrompt('shirt', '白色', {
    occluded: true,
    visibleParts: ['collar', 'cuff'],
    reconstructionHint: '纯白衬衫，不要羊毛内衬',
  });
  assert.match(hinted, /USER NOTES FOR THE HIDDEN PARTS/);
  assert.match(hinted, /纯白衬衫，不要羊毛内衬/);
  assert.match(hinted, /authoritative over guesses from the visible parts/);
  assert.match(hinted, /or invent hidden details the notes rule out/);

  // 非遮挡单品即使带了说明，也不能进入提示词。
  const notOccluded = buildGarmentPrompt('shirt', '白色', { reconstructionHint: '不要羊毛内衬' });
  assert.doesNotMatch(notOccluded, /USER NOTES FOR THE HIDDEN PARTS/);
  assert.doesNotMatch(notOccluded, /不要羊毛内衬/);

  const shaped = buildGarmentPrompt('knit', 'beige', { fit: 'loose', hemLandmark: 'hip' });
  assert.match(shaped, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.match(shaped, /hangs loosely away from the body/);
  assert.match(shaped, /The hem must end exactly at the hip bone/);
  assert.match(shaped, /authoritative and overrides the cut visible in Image 1/);
  assert.doesNotMatch(shaped, /Preserve the real cut and proportions/);
});

test('garment prompt references detail photos as Images 2..N only when present', () => {
  const plain = buildGarmentPrompt('shirt', '白色');
  assert.doesNotMatch(plain, /close-up detail photo/i);

  const one = buildGarmentPrompt('shirt', '白色', undefined, 1);
  assert.match(one, /Image 2 is a close-up detail photo of the same garment/);
  assert.match(one, /follow the detail photo/);
  assert.match(one, /fabric texture, weave or knit, pattern, print, buttons/);
  assert.match(one, /it only describes details/i);
  assert.doesNotMatch(one, /Images 2-/);

  const three = buildGarmentPrompt('shirt', '白色', undefined, 3);
  assert.match(three, /Images 2-4 are close-up detail photos of the same garment/);
  assert.match(three, /follow the detail photo/);
  assert.match(three, /they show/);
  assert.match(three, /do not copy the background, hands, hangers or props from the detail photos/i);
  assert.match(three, /still come from Image 1/);
});

test('buildGarmentRequest builds gemini inlineData bodies and media protocol params', () => {
  const source = { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' };
  const gemini = buildGarmentRequest('prompt text', source, {
    ...makeConfig().relay,
    model: 'banana-3',
    protocol: 'gemini',
  });
  const contents = gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>;
  assert.deepEqual(contents[0]!.parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
  assert.deepEqual(contents[0]!.parts[1], { text: 'prompt text' });
  const config = gemini.generationConfig as { imageConfig: { aspectRatio: string } };
  assert.equal(config.imageConfig.aspectRatio, GARMENT_ASPECT_RATIO);

  const media = buildGarmentRequest('prompt text', source, makeConfig().relay);
  assert.equal(media.model, 'tt-image-2.5');
  assert.equal(media.prompt, 'prompt text');
  const params = media.params as Record<string, unknown>;
  assert.deepEqual(params.images, ['data:image/jpeg;base64,AQID']);
  assert.equal(params.aspect_ratio, '1:1');
  assert.equal(params.resolution, '1K');
  assert.equal(params.version, 'flare');

  const bananaMedia = buildGarmentRequest('p', source, {
    ...makeConfig().relay,
    model: 'banana-3',
    protocol: 'media',
  });
  assert.equal((bananaMedia.params as Record<string, unknown>).aspectRatio, '1:1');
});

test('buildGarmentRequest appends detail images after the source image in both protocols', () => {
  const source = { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' };
  const details = [
    { bytes: Buffer.from([4, 5]), mime: 'image/jpeg' },
    { bytes: Buffer.from([6, 7]), mime: 'image/jpeg' },
  ];

  const gemini = buildGarmentRequest(
    'prompt text',
    source,
    { ...makeConfig().relay, model: 'banana-3', protocol: 'gemini' },
    details,
  );
  const parts = (gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.equal(parts.length, 4);
  assert.deepEqual(parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/jpeg', data: 'BAU=' } });
  assert.deepEqual(parts[2], { inlineData: { mimeType: 'image/jpeg', data: 'Bgc=' } });
  assert.deepEqual(parts[3], { text: 'prompt text' });

  const media = buildGarmentRequest('prompt text', source, makeConfig().relay, details);
  assert.deepEqual((media.params as Record<string, unknown>).images, [
    'data:image/jpeg;base64,AQID',
    'data:image/jpeg;base64,BAU=',
    'data:image/jpeg;base64,Bgc=',
  ]);

  assert.throws(
    () => buildGarmentRequest('prompt text', source, makeConfig().relay, Array.from({ length: 5 }, () => details[0]!)),
    /细节图最多 4 张/,
  );
});

test('garment generation succeeds, normalizes the image, records the run and never writes a result file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const generated = await tinyJpeg();
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'tshirt',
      color: '白色',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-g1',
        resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
        totalLatencyMs: 10,
        usage: { cost: 0.03 },
      }),
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.kind, 'garment');
    assert.equal(outcome.record.model, 'tt-image-2.5');
    assert.equal(outcome.record.subcategory, 'tshirt');
    assert.equal(outcome.record.color, '白色');
    assert.equal(outcome.record.estimatedSummary, '单品图 T恤 白色 · tt-image-2.5');
    assert.equal(outcome.record.actualCostCny, 0.03);
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.equal(ledger.length, 1);

    const runDir = join(dir, outcome.record.runId);
    assert.ok(existsSync(join(runDir, 'request.json')));
    assert.ok(existsSync(join(runDir, 'response.json')));
    assert.ok(existsSync(join(runDir, 'summary.json')));
    assert.equal(existsSync(join(runDir, 'result.jpg')), false);
    const request = readFileSync(join(runDir, 'request.json'), 'utf8');
    assert.doesNotMatch(request, /base64,[A-Za-z0-9+/]{40}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment generation sends detail images as extra references and mentions them in the prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-details-'));
  try {
    const generated = await tinyJpeg();
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      detailImages: [await tinyJpeg(), await tinyJpeg()],
      subcategory: 'tshirt',
      color: '白色',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ProviderRunResult> => {
        bodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-g2',
          resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(bodies.length, 1);
    const prompt = bodies[0]!.prompt as string;
    assert.match(prompt, /Images 2-3 are close-up detail photos/);
    const params = bodies[0]!.params as { images: string[] };
    assert.equal(params.images.length, 3);
    assert.equal(params.images.every((image) => image.startsWith('data:image/jpeg;base64,')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('garment generation refuses without a relay key and settles failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-garment-fail-'));
  try {
    const noKey = makeConfig();
    noKey.relay.apiKey = undefined;
    await assert.rejects(
      () =>
        runGarmentImageGeneration({
          image: Buffer.from('x'),
          subcategory: 'tshirt',
          config: noKey,
          runsDir: dir,
          recordLedger: () => {},
        }),
      (error: unknown) => error instanceof RunBlockedError,
    );

    const ledger: WardrobeRunRecord[] = [];
    const failed = await runGarmentImageGeneration({
      image: await tinyJpeg(),
      subcategory: 'jeans',
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'failed',
        totalLatencyMs: 3,
        error: 'upstream failed',
      }),
    });
    assert.equal(failed.record.status, 'failed');
    assert.equal(failed.image, undefined);
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
