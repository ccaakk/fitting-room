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
  buildPosePrompt,
  buildPoseRequest,
  runPoseGeneration,
} from '../src/pose-gen.ts';
import { FACE_IDENTITY_SUFFIX, faceIdentitySuffixForExpression } from '../src/providers/relay-media.ts';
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
  assert.match(prompt, /Keep the person's face/i);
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
  assert.match(prompt, /Keep the person's face/i);
  assert.match(prompt, /plain white crew-neck T-shirt/i);
  assert.match(prompt, /plain dark straight-leg trousers/i);
  assert.match(prompt, /plain white low-top sneakers/i);
  assert.match(prompt, /bright white studio backdrop/i);
  assert.match(prompt, /Remove the original background/i);
  assert.match(prompt, /Remove the original clothing/i);
  assert.match(prompt, /whole body from the top of the head to the feet/i);
  assert.match(prompt, /symmetrical catalog pose/i);
  assert.match(prompt, /Do not beautify, smooth, slim, or restyle/i);
  assert.match(prompt, /same real body/i);
  assert.match(prompt, /unedited real photo/i);
  assert.doesNotMatch(prompt, /Keep the same outfit/i);
  assert.doesNotMatch(prompt, /Keep the same background/i);

  // 原图模式仍保留服装和背景；studio 预设只在 studio 模式可用。
  const originalPrompt = buildPosePrompt(preset, 'original');
  assert.match(originalPrompt, /Keep the same outfit/i);
  assert.match(originalPrompt, /Keep the same background/i);
  assert.doesNotMatch(originalPrompt, /studio backdrop/i);
});

test('both pose prompts end with the shared face identity suffix as the very last line', () => {
  for (const mode of ['original', 'studio'] as const) {
    const prompt = buildPosePrompt(findPosePreset('walking')!, mode);
    assert.match(prompt, /Image 1 is the source photo/i);
    assert.ok(prompt.endsWith(FACE_IDENTITY_SUFFIX), '锁脸后缀应压在最后一行');
    assert.match(prompt, /facial structure/i);
    assert.match(prompt, /Do not beautify, smooth, slim, or restyle them/i);
    assert.match(prompt, /unambiguously the same person/i);
    // 只保留一处身份约束，避免多处重复稀释重点。
    assert.equal(prompt.split("Keep the person's face").length - 1, 1);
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

test('pose readiness check requires both a relay key and a configured base URL', () => {
  assert.doesNotThrow(() => assertPoseReady(makeConfig()));
  assert.throws(
    () => assertPoseReady(makeConfig({ relay: { ...makeConfig().relay, baseUrl: '' } })),
    (error: unknown) => error instanceof RunBlockedError && error.status === 400 && /未配置中转地址/.test(error.message),
  );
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
  assert.throws(() => makeCustomPosePreset('姿'.repeat(501)), /500/);
  assert.equal(makeCustomPosePreset('姿'.repeat(500)).prompt.length, 500);
});

test('makeCustomPosePreset accepts an optional Chinese label for photo-recognized actions', () => {
  const preset = makeCustomPosePreset('standing with right hand on hip, looking toward the camera', '  侧身   叉腰 ');
  assert.equal(preset.name, '自定义：侧身 叉腰');
  assert.equal(preset.note, 'standing with right hand on hip, looking toward the camera');
  assert.equal(preset.prompt, 'standing with right hand on hip, looking toward the camera');
  assert.equal(preset.customLabel, '侧身 叉腰');

  // 没有标签时沿用原文截断；空白标签等同没传。
  const fallback = makeCustomPosePreset('坐在高脚凳上翘二郎腿');
  assert.equal(fallback.name, '自定义：坐在高脚凳上翘二郎腿');
  assert.equal(fallback.customLabel, undefined);
  assert.equal(makeCustomPosePreset('坐在高脚凳上翘二郎腿', '   ').name, '自定义：坐在高脚凳上翘二郎腿');
  const truncated = makeCustomPosePreset('侧身倚靠，一手撩头发，回头看镜头');
  assert.equal(truncated.name, '自定义：侧身倚靠，一手撩头发，回…');

  // 超长标签截断到 20 字，不报错。
  const long = makeCustomPosePreset('hand on hip', '姿'.repeat(30));
  assert.equal(long.name, `自定义：${'姿'.repeat(20)}`);
  assert.equal(long.customLabel, '姿'.repeat(20));
});

test('custom pose prompt keeps identity lock and adds a Chinese-instruction hint in both modes', () => {
  const preset = makeCustomPosePreset('侧身倚靠，一手撩头发');
  const expressionSuffix = faceIdentitySuffixForExpression();
  for (const mode of ['original', 'studio'] as const) {
    const prompt = buildPosePrompt(preset, mode);
    assert.ok(prompt.includes('侧身倚靠，一手撩头发'));
    assert.match(prompt, /Keep the person's face/i);
    assert.match(prompt, /whole body from the top of the head to the feet/i);
    assert.match(prompt, /may be written in Chinese/i);
    // 自定义动作允许按描述调整表情：用带表情例外的锁脸后缀收尾，且身份约束只出现一次。
    assert.ok(prompt.endsWith(expressionSuffix));
    assert.ok(!prompt.endsWith(FACE_IDENTITY_SUFFIX));
    assert.equal(prompt.split("Keep the person's face").length - 1, 1);
    assert.match(prompt, /pose, any facial expression, and any prop interaction described here/i);
    assert.match(prompt, /If it describes a facial expression, that expression replaces the reference expression/);
    assert.match(prompt, /if it describes none, keep the reference expression from Image 1/);
    assert.doesNotMatch(prompt, /Change only the pose:/);
    // 自定义动作只允许指令点名的道具，没有参考图时不能提到 Image 2。
    assert.match(prompt, /A prop may appear only if the pose instruction explicitly names it/);
    assert.match(prompt, /Only props explicitly named in the pose instruction may appear/);
    assert.doesNotMatch(prompt, /no props, no extra people/);
    assert.doesNotMatch(prompt, /Image 2/);
    // 道具放置位置随风格不同。
    if (mode === 'studio') {
      assert.match(prompt, /under the person or on the white studio floor/);
    } else {
      assert.match(prompt, /Place any named prop naturally in the scene from Image 1/);
    }
  }
  // 内置预设不应带自定义提示行，仍锁定原图表情、仍然禁止任何道具。
  const builtin = buildPosePrompt(findPosePreset('walking')!, 'original');
  assert.doesNotMatch(builtin, /may be written in Chinese/i);
  assert.ok(builtin.endsWith(FACE_IDENTITY_SUFFIX));
  assert.match(builtin, /Change only the pose:/);
  assert.match(builtin, /no props, no extra people/);
  assert.doesNotMatch(builtin, /named prop/i);
});

test('custom pose with a photo reference sends Image 2 pose guidance without copying its identity or outfit', () => {
  const preset = makeCustomPosePreset('Angle the body 45 degrees, right hand on hip, soft closed-mouth smile.');
  for (const mode of ['original', 'studio'] as const) {
    const withRef = buildPosePrompt(preset, mode, '', true);
    assert.match(withRef, /Image 2 is the pose reference photo/i);
    assert.match(withRef, /copy ONLY the person's body pose and facial expression from Image 2/i);
    assert.match(withRef, /plus any prop explicitly named in the pose instruction/i);
    assert.match(withRef, /Do not copy the face, identity, hair, clothes, accessories, background, lighting, or any prop or object from Image 2 that the pose instruction does not name/i);
    assert.match(withRef, /Image 2 wins for the pose, expression, and the appearance and placement of named props/i);
    assert.match(withRef, /When Image 2 shows a named prop, reproduce that prop from Image 2/i);
    assert.ok(withRef.endsWith(faceIdentitySuffixForExpression()));
    // 没有参考图时完全不带 Image 2。
    assert.doesNotMatch(buildPosePrompt(preset, mode), /Image 2/);
  }
  const builtin = buildPosePrompt(findPosePreset('walking')!, 'original', '', true);
  assert.match(builtin, /Image 2 is the pose reference photo/i);
  assert.ok(builtin.endsWith(FACE_IDENTITY_SUFFIX));
});

test('pose request attaches the photo reference as a second image for both protocols', async () => {
  const preset = makeCustomPosePreset('Angle the body 45 degrees, right hand on hip, soft closed-mouth smile.');
  const source = { bytes: await tinyJpeg(), mime: 'image/jpeg' };
  const reference = { bytes: await tinyJpeg(), mime: 'image/jpeg' };
  const body = buildPoseRequest(preset, source, makeConfig().relay, 'original', '', reference) as any;
  assert.equal(body.params.images.length, 2);
  assert.match(body.prompt, /Image 2 is the pose reference photo/i);

  const geminiConfig = makeConfig({ relay: { ...makeConfig().relay, protocol: 'gemini' } });
  const gemini = buildPoseRequest(preset, source, geminiConfig.relay, 'original', '', reference) as any;
  const parts = gemini.contents[0].parts as Array<Record<string, unknown>>;
  assert.equal(parts.filter((part) => part.inlineData).length, 2);
  assert.match(String(parts[parts.length - 1]!.text), /Image 2 is the pose reference photo/i);

  const plain = buildPoseRequest(preset, source, makeConfig().relay) as any;
  assert.equal(plain.params.images.length, 1);
  assert.doesNotMatch(plain.prompt, /Image 2/);
});

test('pose generation with a photo reference sends two images and redacts both in request.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-ref-'));
  try {
    const bodies: Record<string, unknown>[] = [];
    const outcome = await runPoseGeneration({
      modelId: 'md-ref',
      preset: makeCustomPosePreset('Angle the body 45 degrees, right hand on hip, soft closed-mouth smile.'),
      source: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      poseReference: { bytes: await tinyJpeg(), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: dir,
      recordLedger: () => {},
      execute: async (_config, body): Promise<ProviderRunResult> => {
        bodies.push(body);
        return {
          status: 'succeeded',
          providerTaskId: 'task-ref',
          resultUrl: `data:image/jpeg;base64,${(await tinyJpeg()).toString('base64')}`,
          totalLatencyMs: 10,
        };
      },
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal((bodies[0]!.params as { images: string[] }).images.length, 2);
    assert.match(String(bodies[0]!.prompt), /Image 2 is the pose reference photo/i);
    const request = JSON.parse(readFileSync(join(dir, outcome.record.runId, 'request.json'), 'utf8'));
    assert.equal((request.params.images as string[]).length, 2);
    assert.ok((request.params.images as string[]).every((item) => /<.* bytes>/.test(item)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
