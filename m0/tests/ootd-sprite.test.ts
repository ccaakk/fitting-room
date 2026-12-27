import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import type { OotdIdentityReference } from '../src/ootd.ts';
import {
  buildOotdSpritePrompt,
  buildOotdSpriteRequest,
  composeOotdSpriteGif,
  normalizeOotdSprite,
  OOTD_SPRITE_COLS,
  OOTD_SPRITE_FRAME_MS,
  OOTD_SPRITE_ROWS,
  ootdSpriteInputKey,
  runOotdShotSprite,
} from '../src/ootd-sprite.ts';
import type { OotdSpriteRunRecord } from '../src/types.ts';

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

async function image(width: number, height: number, format: 'jpeg' | 'png' = 'jpeg'): Promise<Buffer> {
  const pipeline = sharp({ create: { width, height, channels: 3, background: '#336699' } });
  return format === 'png' ? pipeline.png().toBuffer() : pipeline.jpeg().toBuffer();
}

const IDENTITY: OotdIdentityReference = {
  bytes: Buffer.from('face-detail-bytes'),
  mime: 'image/jpeg',
  source: 'face-detail',
};

test('buildOotdSpritePrompt asks for a 3x2 six-cell pose-loop sprite sheet without borders or text', () => {
  const prompt = buildOotdSpritePrompt();
  assert.match(prompt, /3 equal-width columns and 2 equal-height rows/);
  assert.match(prompt, /exactly six photographs/);
  assert.match(prompt, /vertical 2:3 portrait/);
  assert.match(prompt, /no borders, no grid lines, no gutters, no numbers and no text/i);
  assert.match(prompt, /six-frame loop/i);
  assert.match(prompt, /cell 1 \(top-left\) = the exact pose from Image 1/i);
  assert.match(prompt, /cell 6 \(bottom-right\)/i);
  assert.match(prompt, /KEEP THE EXACT OUTFIT/);
  assert.doesNotMatch(prompt, /Image 2/);
  assert.doesNotMatch(prompt, /The result must contain exactly one person/);
  assert.match(prompt.split('\n').at(-1)!, /3-column × 2-row grid/);
});

test('buildOotdSpritePrompt uses Image 2 only for facial features without locking head angle or expression', () => {
  const prompt = buildOotdSpritePrompt(IDENTITY);
  assert.match(prompt, /Image 2 is a close-up facial-detail reference/i);
  assert.match(prompt, /facial-features reference only/i);
  assert.match(prompt, /Use Image 2 only for the facial features/i);
  assert.match(prompt, /Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2/);
  assert.match(prompt, /head angle, gaze and expression in each cell follow that cell's action/i);
  assert.match(prompt.split('\n').at(-1)!, /must match Image 2/);
  assert.doesNotMatch(prompt, /The result must contain exactly one person/);
});

test('buildOotdSpriteRequest sends the scene as Image 1 and identity as Image 2 at fixed 2K 1:1', () => {
  const shot = { bytes: Buffer.from('scene-bytes'), mime: 'image/jpeg' };
  const media = buildOotdSpriteRequest(shot, makeConfig().relay, IDENTITY);
  const params = media.params as { images: string[]; aspect_ratio: string; resolution: string; quality: string };
  assert.equal(media.model, 'tt-image-2.5');
  assert.deepEqual(params.images, [
    `data:image/jpeg;base64,${shot.bytes.toString('base64')}`,
    `data:image/jpeg;base64,${IDENTITY.bytes.toString('base64')}`,
  ]);
  assert.equal(params.aspect_ratio, '1:1');
  assert.equal(params.resolution, '2K');
  assert.equal(params.quality, 'auto');

  const geometry = buildOotdSpriteRequest(shot, makeConfig().relay);
  assert.equal((geometry.params as { images: string[] }).images.length, 1);
  assert.doesNotMatch(String(geometry.prompt), /Image 2/);

  const banana = buildOotdSpriteRequest(shot, makeConfig({ model: 'banana-3' }).relay);
  const bananaParams = banana.params as { aspectRatio: string; imageSize: string };
  assert.equal(bananaParams.aspectRatio, '1:1');
  assert.equal(bananaParams.imageSize, '2K');

  const gemini = buildOotdSpriteRequest(
    shot,
    makeConfig({ protocol: 'gemini', model: 'banana-3' }).relay,
    IDENTITY,
  );
  const contents = gemini.contents as Array<{ parts: Array<Record<string, unknown>> }>;
  const inline = contents[0]!.parts
    .filter((part) => 'inlineData' in part)
    .map((part) => (part.inlineData as { data: string }).data);
  assert.deepEqual(inline, [shot.bytes.toString('base64'), IDENTITY.bytes.toString('base64')]);
  const config = gemini.generationConfig as { imageConfig: { aspectRatio: string; imageSize: string } };
  assert.equal(config.imageConfig.aspectRatio, '1:1');
  assert.equal(config.imageConfig.imageSize, '2K');
});

test('normalizeOotdSprite converts square images to PNG and rejects non-square or tiny results', async () => {
  const square = await normalizeOotdSprite(await image(1200, 1200));
  assert.equal(square.width, 1200);
  assert.equal(square.height, 1200);
  assert.deepEqual([...square.png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const meta = await sharp(square.png).metadata();
  assert.equal(meta.format, 'png');

  const wide = await image(1200, 800);
  await assert.rejects(() => normalizeOotdSprite(wide), /1:1/);
  const tiny = await image(512, 512);
  await assert.rejects(() => normalizeOotdSprite(tiny), /分辨率过低/);
  await assert.rejects(() => normalizeOotdSprite(Buffer.from('not-an-image')), /无法解码/);
});

test('ootdSpriteInputKey changes with the scene image and the identity reference', async () => {
  const sceneA = Buffer.from('scene-a');
  const sceneB = Buffer.from('scene-b');
  const base = ootdSpriteInputKey(sceneA);
  assert.notEqual(base, ootdSpriteInputKey(sceneB));
  assert.notEqual(base, ootdSpriteInputKey(sceneA, IDENTITY));
  assert.notEqual(
    ootdSpriteInputKey(sceneA, IDENTITY),
    ootdSpriteInputKey(sceneA, { ...IDENTITY, bytes: Buffer.from('other-face') }),
  );
});

test('runOotdShotSprite records a kind=sprite run, request and result.png on success', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-sprite-'));
  try {
    const scene = await image(300, 450);
    const result = await image(1200, 1200, 'png');
    const ledger: OotdSpriteRunRecord[] = [];
    const reserved: Array<Record<string, unknown>> = [];
    const settled: Array<Record<string, unknown>> = [];
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await runOotdShotSprite({
      sourceRunId: 'run-source',
      setId: 'lookset-abc123',
      slot: 'shot-1',
      slotLabel: '街拍',
      shot: { bytes: scene, mime: 'image/jpeg' },
      identity: IDENTITY,
      config: makeConfig(),
      runsDir: root,
      execute: async (_config, body) => {
        bodies.push(body);
        return {
          status: 'succeeded',
          resultUrl: `data:image/png;base64,${result.toString('base64')}`,
          totalLatencyMs: 12,
          usage: { cost: 0.31 },
        };
      },
      recorder: {
        reserve: (input) => reserved.push(input as unknown as Record<string, unknown>),
        settle: (record) => settled.push(record as unknown as Record<string, unknown>),
      },
      recordLedger: (record) => ledger.push(record),
    });

    assert.equal(outcome.record.kind, 'sprite');
    assert.equal(outcome.record.sourceRunId, 'run-source');
    assert.equal(outcome.record.setId, 'lookset-abc123');
    assert.equal(outcome.record.slot, 'shot-1');
    assert.equal(outcome.record.label, '街拍');
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.cols, OOTD_SPRITE_COLS);
    assert.equal(outcome.record.rows, OOTD_SPRITE_ROWS);
    assert.equal(outcome.record.width, 1200);
    assert.equal(outcome.record.height, 1200);
    assert.equal(outcome.record.actualCostCny, 0.31);
    assert.ok(outcome.png && outcome.png.length > 0);
    assert.ok(outcome.record.resultFile && existsSync(outcome.record.resultFile));
    assert.equal(readFileSync(outcome.record.resultFile)[0], 0x89, '落盘为 PNG 而不是 JPEG');
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]!.kind, 'sprite');
    assert.equal(settled.length, 1);
    assert.equal(ledger.length, 0, '有 recorder 时不再写本地账本');
    assert.equal(bodies.length, 1);
    assert.equal((bodies[0]!.params as { aspect_ratio: string }).aspect_ratio, '1:1');
    const request = JSON.parse(readFileSync(join(root, outcome.record.runId, 'request.json'), 'utf8')) as {
      params: { images: string[]; aspect_ratio: string; resolution: string };
    };
    assert.equal(request.params.images.length, 2);
    assert.equal(request.params.aspect_ratio, '1:1');
    assert.equal(request.params.resolution, '2K');
    assert.ok(existsSync(join(root, outcome.record.runId, 'summary.json')));
    assert.ok(OOTD_SPRITE_FRAME_MS > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runOotdShotSprite records a failed run when the result is not a valid square sprite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-sprite-fail-'));
  try {
    const scene = await image(300, 450);
    const badResult = await image(1200, 800);
    const ledger: OotdSpriteRunRecord[] = [];
    const outcome = await runOotdShotSprite({
      sourceRunId: 'run-source',
      slot: 'shot-2',
      slotLabel: '咖啡馆',
      shot: { bytes: scene, mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: root,
      execute: async () => ({
        status: 'succeeded',
        resultUrl: `data:image/jpeg;base64,${badResult.toString('base64')}`,
        totalLatencyMs: 12,
      }),
      recordLedger: (record) => ledger.push(record),
    });
    assert.equal(outcome.record.status, 'failed');
    assert.equal(outcome.png, undefined);
    assert.equal(outcome.record.resultFile, undefined);
    assert.match(outcome.record.error ?? '', /结果图片处理失败/);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.kind, 'sprite');
    assert.equal(ledger[0]!.status, 'failed');
    assert.equal(ledger[0]!.estimatedCostCny, 0.3, '失败尝试仍按预估记账');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('composeOotdSpriteGif slices a 3x2 sprite sheet into a looping 6-frame GIF', async () => {
  const colors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff'];
  const rects = colors
    .map((color, index) => {
      const col = index % 3;
      const row = Math.floor(index / 3);
      return `<rect x="${col * 100}" y="${row * 100}" width="100" height="100" fill="${color}"/>`;
    })
    .join('');
  const sprite = await sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200">${rects}</svg>`),
  )
    .png()
    .toBuffer();
  const gif = await composeOotdSpriteGif(sprite, { cols: 3, rows: 2, frameMs: 220 });
  assert.equal(gif.subarray(0, 6).toString('latin1'), 'GIF89a');
  const meta = await sharp(gif, { animated: true }).metadata();
  assert.equal(meta.format, 'gif');
  assert.equal(meta.pages, 6);
  assert.equal(meta.width, 100);
  assert.equal(meta.pageHeight, 100);
  assert.deepEqual(meta.delay, [220, 220, 220, 220, 220, 220]);
  assert.equal(meta.loop, 0);
  // 按行优先顺序切格：第 1 帧来自左上角红块，第 2 帧来自顶部中间绿块。
  const first = await sharp(gif, { page: 0 }).raw().toBuffer();
  assert.ok(first[0]! > 200 && first[1]! < 60 && first[2]! < 60);
  const second = await sharp(gif, { page: 1 }).raw().toBuffer();
  assert.ok(second[1]! > 200 && second[0]! < 60 && second[2]! < 60);

  await assert.rejects(() => composeOotdSpriteGif(sprite, { cols: 0, rows: 2, frameMs: 220 }), /行列数/);
  await assert.rejects(() => composeOotdSpriteGif(sprite, { cols: 1, rows: 1, frameMs: 220 }), /至少需要 2 帧/);
  await assert.rejects(() => composeOotdSpriteGif(sprite, { cols: 3, rows: 2, frameMs: 0 }), /帧时长/);
  const tiny = await image(2, 2, 'png');
  await assert.rejects(() => composeOotdSpriteGif(tiny, { cols: 3, rows: 2, frameMs: 220 }), /尺寸过小|行列数/);
});
