import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { findPosePreset, makeCustomPosePreset } from '../src/model-presets.ts';
import {
  assertPoseReady,
  buildFaceFixPrompt,
  buildFaceFixRequest,
  buildPosePrompt,
  buildPoseRequest,
  runPoseGeneration,
  runPoseWithFaceFix,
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

test('pose prompts make identity preservation the top priority with concrete facial features', () => {
  for (const mode of ['original', 'studio'] as const) {
    const prompt = buildPosePrompt(findPosePreset('walking')!, mode);
    assert.match(prompt, /top priority/i);
    assert.match(prompt, /not generating a new person/i);
    assert.match(prompt, /face shape/i);
    assert.match(prompt, /eye shape/i);
    assert.match(prompt, /nose shape/i);
    assert.match(prompt, /lip shape/i);
    assert.match(prompt, /generic or idealized face/i);
    assert.match(prompt, /facial proportions/i);
  }
});

test('both pose prompts name Image 1 as the reference, treat the face as locked and end with a face check', () => {
  for (const mode of ['original', 'studio'] as const) {
    const prompt = buildPosePrompt(findPosePreset('walking')!, mode);
    assert.match(prompt, /Image 1 is the source photo/i);
    assert.match(prompt, /locked, read-only region/i);
    assert.match(prompt, /copied from Image 1, not regenerated/i);
    assert.match(prompt, /Final check: compare the face with Image 1/i);
    // 去 AI 味：真实照片质感 + 拒绝塑料皮肤/磨皮。
    assert.match(prompt, /not AI-generated/i);
    assert.match(prompt, /visible pores/i);
    assert.match(prompt, /plastic or waxy skin/i);
    assert.match(prompt, /no HDR/i);
  }
  const studio = buildPosePrompt(findPosePreset('studio-front')!, 'studio');
  assert.match(studio, /Edit Image 1/i);
  assert.match(studio, /Change ONLY these three things/i);
});

test('pose request carries one source image and tt-image parameters', async () => {
  const preset = findPosePreset('walking')!;
  const source = { bytes: await tinyJpeg(), mime: 'image/jpeg' };
  const body = buildPoseRequest(preset, source, makeConfig().relay) as any;
  assert.equal(body.model, 'tt-image-2.5');
  assert.equal(body.params.images.length, 1);
  assert.match(body.params.images[0], /^data:image\/jpeg;base64,/);
  assert.equal(body.params.aspect_ratio, '2:3');
  assert.equal(body.params.resolution, '2K');
  assert.equal(body.params.version, 'flare');
  assert.match(body.prompt, /natural step forward/i);

  const banana = buildPoseRequest(preset, source, { ...makeConfig().relay, model: 'nano-banana-pro' }) as any;
  assert.equal(banana.params.aspectRatio, '2:3');
  assert.equal(banana.params.imageSize, '2K');
  assert.equal(banana.params.version, undefined);

  const studio = buildPoseRequest(findPosePreset('studio-front')!, source, makeConfig().relay, 'studio') as any;
  assert.match(studio.prompt, /bright white studio backdrop/i);
  assert.equal(studio.params.images.length, 1);
  assert.equal(studio.params.aspect_ratio, '2:3');
  assert.equal(studio.params.resolution, '2K');

  const minimax = buildPoseRequest(preset, source, { ...makeConfig().relay, model: 'minimax-h3-image' }) as any;
  assert.equal(minimax.params.version, 'standard');
  const minimaxFast = buildPoseRequest(
    preset,
    source,
    { ...makeConfig().relay, model: 'minimax-h3-image', version: 'highspeed' },
  ) as any;
  assert.equal(minimaxFast.params.version, 'highspeed');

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

test('makeCustomPosePreset normalizes text, truncates the label and rejects empty/overlong', () => {
  const preset = makeCustomPosePreset('  坐在高脚凳上   翘二郎腿，回头看镜头  ');
  assert.equal(preset.id, 'custom');
  assert.equal(preset.custom, true);
  assert.equal(preset.prompt, '坐在高脚凳上 翘二郎腿，回头看镜头');
  assert.ok(preset.name.startsWith('自定义：'));
  assert.ok(preset.name.length <= '自定义：'.length + 13);
  assert.throws(() => makeCustomPosePreset('   '), /请填写/);
  assert.throws(() => makeCustomPosePreset('姿'.repeat(201)), /200/);
});

test('custom pose prompt keeps identity lock and adds a Chinese-instruction hint in both modes', () => {
  const preset = makeCustomPosePreset('侧身倚靠，一手撩头发');
  for (const mode of ['original', 'studio'] as const) {
    const prompt = buildPosePrompt(preset, mode);
    assert.ok(prompt.includes('侧身倚靠，一手撩头发'));
    assert.match(prompt, /top priority/i);
    assert.match(prompt, /same face/i);
    assert.match(prompt, /whole body from the top of the head to the feet/i);
    assert.match(prompt, /may be written in Chinese/i);
  }
  // 内置预设不应带自定义提示行。
  const builtin = buildPosePrompt(findPosePreset('walking')!, 'original');
  assert.doesNotMatch(builtin, /may be written in Chinese/i);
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

test('pose generation keeps a 2K result image instead of resizing it to 2048', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-2k-'));
  try {
    const generated = await sharp({ create: { width: 1600, height: 2400, channels: 3, background: '#8899aa' } })
      .jpeg()
      .toBuffer();
    const outcome = await runPoseGeneration({
      modelId: 'md-2k',
      preset: findPosePreset('side-45')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-2k',
        resultUrl: `data:image/jpeg;base64,${generated.toString('base64')}`,
        totalLatencyMs: 10,
      }),
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.ok(outcome.image);
    const meta = await sharp(outcome.image).metadata();
    assert.equal(meta.width, 1600);
    assert.equal(meta.height, 2400);
    const saved = await sharp(readFileSync(join(dir, outcome.record.runId, 'result.jpg'))).metadata();
    assert.equal(saved.width, 1600);
    assert.equal(saved.height, 2400);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pose generation records the relay usage cost when the relay returns one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-cost-'));
  try {
    const outcome = await runPoseGeneration({
      modelId: 'md-cost',
      preset: findPosePreset('side-45')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-cost',
        resultUrl: `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`,
        totalLatencyMs: 10,
        usage: { cost: 0.0228, refunded: false },
      }),
    });
    assert.equal(outcome.record.actualCostCny, 0.0228);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('banana pose generation estimates 0.2 CNY when no actual cost is returned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-banana-'));
  try {
    const base = makeConfig();
    const outcome = await runPoseGeneration({
      modelId: 'md-banana',
      preset: findPosePreset('side-45')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: {
        ...base,
        relay: { ...base.relay, model: 'banana-3', protocol: 'gemini', version: 'sunburst' },
      },
      runsDir: dir,
      recordLedger: () => {},
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-banana',
        resultUrl: `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`,
        totalLatencyMs: 10,
        usage: { promptTokenCount: 120, candidatesTokenCount: 30 },
      }),
    });
    assert.equal(outcome.record.estimatedCostCny, 0.2);
    assert.equal(outcome.record.actualCostCny, undefined);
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

test('gemini protocol builds a pose request with one inline source image', async () => {
  const preset = findPosePreset('walking')!;
  const source = { bytes: await tinyJpeg(), mime: 'image/jpeg' };
  const body = buildPoseRequest(
    preset,
    source,
    { ...makeConfig().relay, model: 'banana-3', protocol: 'gemini' },
  ) as any;
  assert.equal(Array.isArray(body.contents), true);
  const parts = body.contents[0].parts as any[];
  assert.equal(parts.length, 2);
  assert.equal(parts[0].inlineData.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(parts[0].inlineData.data, 'base64').equals(source.bytes), true);
  assert.match(parts[1].text, /natural step forward/i);
  assert.deepEqual(body.generationConfig, {
    responseModalities: ['TEXT', 'IMAGE'],
    imageConfig: { aspectRatio: '2:3', imageSize: '2K' },
  });
  assert.equal('model' in body, false);
  assert.equal('params' in body, false);
});

test('pose generation uses the gemini generateContent endpoint end to end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-gemini-'));
  const resultBytes = await tinyJpeg();
  let seenUrl = '';
  let seenKey = '';
  let seenAuthorization: string | undefined;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      seenUrl = req.url ?? '';
      seenKey = String(req.headers['x-goog-api-key'] ?? '');
      seenAuthorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{
          content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/jpeg', data: resultBytes.toString('base64') } }] },
          finishReason: 'STOP',
        }],
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const ledger: PoseRunRecord[] = [];
    const sourceBytes = await tinyJpeg();
    const config = makeConfig({
      relay: {
        ...makeConfig().relay,
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'banana-3',
        protocol: 'gemini',
      },
    });
    const outcome = await runPoseGeneration({
      modelId: 'md-gemini',
      preset: findPosePreset('side-45')!,
      source: { bytes: sourceBytes, mime: 'image/jpeg' },
      config,
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
    });

    assert.equal(outcome.record.status, 'succeeded');
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.equal(ledger.length, 1);
    assert.equal(seenUrl, '/v1beta/models/banana-3:generateContent');
    assert.equal(seenKey, 'fake-key');
    assert.equal(seenAuthorization, undefined);

    const runDir = join(dir, outcome.record.runId);
    assert.ok(existsSync(join(runDir, 'result.jpg')));
    const request = readFileSync(join(runDir, 'request.json'), 'utf8');
    const response = readFileSync(join(runDir, 'response.json'), 'utf8');
    assert.equal(request.includes(sourceBytes.toString('base64')), false);
    assert.match(request, /inlineData/);
    assert.match(request, /<.* bytes>/);
    assert.equal(response.includes(resultBytes.toString('base64')), false);
    assert.match(response, /<.* bytes>/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});


test('face fix prompt treats Image 1 as identity and Image 2 as the pose to edit', () => {
  const prompt = buildFaceFixPrompt('不要改动脸型和五官');
  assert.match(prompt, /Image 1 is the original source photo/i);
  assert.match(prompt, /Image 2 is the target image/i);
  assert.match(prompt, /Edit Image 2 only/i);
  assert.match(prompt, /head, face and hair in Image 2 with the exact head, face and hair from Image 1/i);
  assert.match(prompt, /face shape/i);
  assert.match(prompt, /Do not beautify or retouch/i);
  assert.match(prompt, /Everything except the head, face and hair must stay exactly as in Image 2/i);
  assert.match(prompt, /Do not take the pose, body, clothing, accessories or background from Image 1/i);
  assert.match(prompt, /not AI-generated/i);
  assert.match(prompt, /Final check: compare the face with Image 1/i);
  assert.ok(prompt.includes('不要改动脸型和五官'));
  assert.doesNotMatch(buildFaceFixPrompt(), /Additional requirements from the user/);
});

test('face fix request sends the original first and the pose second in both protocols', async () => {
  const reference = { bytes: await tinyJpeg(), mime: 'image/jpeg' };
  const poseBytes = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#aa8844' } })
    .jpeg()
    .toBuffer();
  const pose = { bytes: poseBytes, mime: 'image/jpeg' };

  const media = buildFaceFixRequest(reference, pose, makeConfig().relay) as any;
  assert.equal(media.model, 'tt-image-2.5');
  assert.equal(media.params.images.length, 2);
  assert.equal(media.params.images[0], `data:image/jpeg;base64,${reference.bytes.toString('base64')}`);
  assert.equal(media.params.images[1], `data:image/jpeg;base64,${poseBytes.toString('base64')}`);
  assert.equal(media.params.aspect_ratio, '2:3');
  assert.equal(media.params.resolution, '2K');
  assert.equal(media.params.version, 'flare');
  assert.match(media.prompt, /Edit Image 2 only/i);

  const gemini = buildFaceFixRequest(
    reference,
    pose,
    { ...makeConfig().relay, model: 'banana-3', protocol: 'gemini' },
  ) as any;
  const parts = gemini.contents[0].parts as any[];
  assert.equal(parts.length, 3);
  assert.equal(Buffer.from(parts[0].inlineData.data, 'base64').equals(reference.bytes), true);
  assert.equal(Buffer.from(parts[1].inlineData.data, 'base64').equals(poseBytes), true);
  assert.match(parts[2].text, /Edit Image 2 only/i);
  assert.deepEqual(gemini.generationConfig.imageConfig, { aspectRatio: '2:3', imageSize: '2K' });
});

test('pose generation with face fix swaps in the restored image and records both calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-facefix-'));
  try {
    const ledger: PoseRunRecord[] = [];
    const prompts: string[] = [];
    const imageCounts: number[] = [];
    const colors = ['#cc2222', '#22aa44'];
    let call = 0;
    const outcome = await runPoseWithFaceFix({
      modelId: 'md-fix',
      preset: findPosePreset('side-45')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body): Promise<ProviderRunResult> => {
        prompts.push(String(body.prompt ?? ''));
        imageCounts.push((body.params as any).images.length);
        const color = colors[Math.min(call, colors.length - 1)]!;
        call += 1;
        const image = await sharp({ create: { width: 24, height: 36, channels: 3, background: color } })
          .jpeg()
          .toBuffer();
        return {
          status: 'succeeded',
          providerTaskId: `task-${call}`,
          resultUrl: `data:image/jpeg;base64,${image.toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });

    assert.equal(outcome.refined, true);
    assert.equal(outcome.record.status, 'succeeded');
    assert.match(outcome.record.estimatedSummary, /^姿势修脸 /);
    assert.ok(outcome.image);
    const fixedImage = outcome.image!;
    const stats = await sharp(fixedImage).stats();
    assert.ok(stats.channels[1]!.mean > stats.channels[0]!.mean, '返回的应是二次修脸（绿色）那张');
    assert.equal(ledger.length, 2);
    assert.match(ledger[0]!.estimatedSummary, /^姿势生成 /);
    assert.match(ledger[1]!.estimatedSummary, /^姿势修脸 /);
    assert.equal(ledger[1]!.estimatedCostCny, 0.05);

    assert.equal(prompts.length, 2);
    assert.match(prompts[0]!, /Change only the pose/i);
    assert.deepEqual(imageCounts, [1, 2]);
    assert.match(prompts[1]!, /Edit Image 2 only/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('face fix failure falls back to the first pose image instead of failing the pose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-facefix-fail-'));
  try {
    const ledger: PoseRunRecord[] = [];
    let call = 0;
    const outcome = await runPoseWithFaceFix({
      modelId: 'md-fix-fail',
      preset: findPosePreset('side-45')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: (record) => ledger.push(record),
      execute: async (): Promise<ProviderRunResult> => {
        call += 1;
        if (call === 1) {
          return {
            status: 'succeeded',
            providerTaskId: 'task-ok',
            resultUrl: `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`,
            totalLatencyMs: 10,
          };
        }
        return { status: 'failed', totalLatencyMs: 5, error: '云端失败 https://signed.example/x?sign=secret' };
      },
    });

    assert.equal(outcome.refined, false);
    assert.equal(outcome.record.status, 'succeeded');
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.ok(outcome.faceFixError);
    assert.doesNotMatch(outcome.faceFixError ?? '', /sign=secret/);
    assert.equal(ledger.length, 2);
    assert.equal(ledger[1]!.status, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('face fix quota rejection still returns the first pose image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-facefix-quota-'));
  try {
    let reserves = 0;
    const settled: string[] = [];
    const outcome = await runPoseWithFaceFix({
      modelId: 'md-fix-quota',
      preset: findPosePreset('side-45')!,
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recorder: {
        reserve: (input: { runId: string }) => {
          reserves += 1;
          if (reserves > 1) throw new Error('本月额度不足');
          return { runId: input.runId, estimate: 0.05 } as any;
        },
        settle: (record: PoseRunRecord) => {
          settled.push(record.estimatedSummary);
        },
      } as any,
      execute: async (): Promise<ProviderRunResult> => ({
        status: 'succeeded',
        providerTaskId: 'task-q',
        resultUrl: `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`,
        totalLatencyMs: 10,
      }),
    });

    assert.equal(outcome.refined, false);
    assert.equal(outcome.record.status, 'succeeded');
    assert.ok(outcome.image && outcome.image.length > 0);
    assert.match(outcome.faceFixError ?? '', /额度不足/);
    assert.equal(settled.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
