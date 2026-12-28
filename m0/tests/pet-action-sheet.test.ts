import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import {
  buildPetActionSheetPrompt,
  buildPetActionSheetRequest,
  composePetActionSkin,
  normalizePetActionSheet,
  PET_ACTION_COLS,
  PET_ACTION_ROWS,
  PET_ACTION_SHEET_H,
  PET_ACTION_SHEET_W,
  runPetActionSheet,
  slicePetActionSheet,
} from '../src/pet-action-sheet.ts';
import { analyzeAlpha } from '../src/pet-skin-export.ts';
import type { OotdIdentityReference } from '../src/ootd.ts';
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

const IDENTITY: OotdIdentityReference = {
  bytes: Buffer.from('face-detail-bytes'),
  mime: 'image/jpeg',
  source: 'face-detail',
};

function bodyFor(lift = 0, arm = 0): string {
  const color = '#c0504d';
  const armRect =
    arm > 0
      ? `<rect x="210" y="${130 - lift}" width="${arm}" height="26" fill="${color}"/>`
      : '';
  return `<rect x="140" y="${70 - lift}" width="70" height="390" rx="10" fill="${color}"/>${armRect}`;
}

async function svgPng(width: number, height: number, body: string, background?: string): Promise<Buffer> {
  const bg = background ? `<rect width="${width}" height="${height}" fill="${background}"/>` : '';
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${bg}${body}</svg>`))
    .png()
    .toBuffer();
}

async function cell(index: number): Promise<Buffer> {
  const row = Math.floor(index / PET_ACTION_COLS);
  const col = index % PET_ACTION_COLS;
  let lift = 0;
  let arm = 0;
  if (row === 1 && (col === 1 || col === 2)) arm = 60;
  if (row === 2) lift = [0, 40, 120, 40][col]!;
  return svgPng(340, 510, bodyFor(lift, arm));
}

async function cells(): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for (let i = 0; i < PET_ACTION_COLS * PET_ACTION_ROWS; i += 1) out.push(await cell(i));
  return out;
}

async function sheetPng(): Promise<Buffer> {
  const colors = [
    '#f8f8f8',
    '#eeeeee',
    '#e4e4e4',
    '#dadada',
    '#d0d0d0',
    '#c6c6c6',
    '#bcbcbc',
    '#b2b2b2',
  ];
  const rects = Array.from({ length: PET_ACTION_COLS * PET_ACTION_ROWS }, (_, index) => {
    const col = index % PET_ACTION_COLS;
    const row = Math.floor(index / PET_ACTION_COLS);
    return `<rect x="${col * 340}" y="${row * 510}" width="340" height="510" fill="${colors[(row + col) % colors.length]}"/>`;
  }).join('');
  return sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${PET_ACTION_SHEET_W}" height="${PET_ACTION_SHEET_H}">${rects}</svg>`),
  )
    .png()
    .toBuffer();
}

test('buildPetActionSheetPrompt asks for a 4x4 sixteen-cell sheet with four actions', () => {
  const prompt = buildPetActionSheetPrompt();
  assert.match(prompt, /4 equal-width columns and 4 equal-height rows/);
  assert.match(prompt, /exactly sixteen photographs/);
  assert.match(prompt, /vertical 2:3/);
  assert.match(prompt, /Row 1 \(cells 1-4\) = IDLE/);
  assert.match(prompt, /Row 2 \(cells 5-8\) = WAVING/);
  assert.match(prompt, /Row 3 \(cells 9-12\) = JUMPING/);
  assert.match(prompt, /Row 4 \(cells 13-16\) = WAITING/);
  assert.match(prompt, /cell 16:/);
  assert.match(prompt, /no borders, no grid lines, no gutters, no numbers and no text/i);
  assert.match(prompt, /exact same outfit: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories/i);
  assert.match(prompt, /seamless studio backdrop/);
  assert.doesNotMatch(prompt, /Image 2/);
  assert.match(prompt.split('\n').at(-1)!, /4-column × 4-row grid/);
});

test('buildPetActionSheetPrompt uses Image 2 only for facial features', () => {
  const prompt = buildPetActionSheetPrompt(IDENTITY);
  assert.match(prompt, /Image 2 is a close-up facial-detail reference/i);
  assert.match(prompt, /facial-features reference only/i);
  assert.match(prompt, /Use Image 2 only for the facial features/i);
  assert.match(prompt, /Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2/);
  assert.match(prompt.split('\n').at(-1)!, /must match Image 2/);
});

test('buildPetActionSheetRequest sends scene as Image 1, optional identity as Image 2, at 2K 2:3', () => {
  const shot = { bytes: Buffer.from('scene-bytes'), mime: 'image/jpeg' };
  const media = buildPetActionSheetRequest(shot, makeConfig().relay, IDENTITY);
  const params = media.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.deepEqual(params.images, [
    `data:image/jpeg;base64,${shot.bytes.toString('base64')}`,
    `data:image/jpeg;base64,${IDENTITY.bytes.toString('base64')}`,
  ]);
  assert.equal(params.aspect_ratio, '2:3');
  assert.equal(params.resolution, '2K');

  const plain = buildPetActionSheetRequest(shot, makeConfig().relay);
  assert.equal((plain.params as { images: string[] }).images.length, 1);
  assert.doesNotMatch(String(plain.prompt), /Image 2/);

  const gemini = buildPetActionSheetRequest(shot, makeConfig({ protocol: 'gemini', model: 'banana-3' }).relay);
  const config = gemini.generationConfig as { imageConfig: { aspectRatio: string; imageSize: string } };
  assert.equal(config.imageConfig.aspectRatio, '2:3');
  assert.equal(config.imageConfig.imageSize, '2K');
});

test('normalizePetActionSheet requires 2:3 and resizes to 1360x2040; slicing yields 16 cells', async () => {
  const input = await svgPng(1024, 1536, '', '#cccccc');
  const normalized = await normalizePetActionSheet(input);
  assert.equal(normalized.width, PET_ACTION_SHEET_W);
  assert.equal(normalized.height, PET_ACTION_SHEET_H);
  const meta = await sharp(normalized.png).metadata();
  assert.equal(meta.width, PET_ACTION_SHEET_W);
  assert.equal(meta.height, PET_ACTION_SHEET_H);
  assert.equal(meta.format, 'png');

  const cellsOut = await slicePetActionSheet(normalized.png);
  assert.equal(cellsOut.length, 16);
  const cellMeta = await sharp(cellsOut[0]!).metadata();
  assert.deepEqual([cellMeta.width, cellMeta.height], [340, 510]);

  const square = await svgPng(1200, 1200, '', '#cccccc');
  await assert.rejects(() => normalizePetActionSheet(square), /2:3/);
  const tiny = await svgPng(512, 768, '', '#cccccc');
  await assert.rejects(() => normalizePetActionSheet(tiny), /分辨率过低/);
  await assert.rejects(() => normalizePetActionSheet(Buffer.from('not-an-image')), /无法解码/);
});

test('composePetActionSkin builds 16 frames + mini, idle_cycle and actions, with shared baseline', async () => {
  const result = await composePetActionSkin({
    cells: await cells(),
    slug: 'pet-demo',
    displayName: '测试桌宠',
  });
  const { manifest, files } = result;
  assert.equal(Object.keys(manifest.frames).length, 16);
  assert.equal(files.size, 17, '16 帧 + mini');
  assert.deepEqual(manifest.idle_cycle, ['idle_0', 'idle_1', 'idle_2', 'idle_3']);
  assert.deepEqual(Object.keys(manifest.actions).sort(), ['jumping', 'waiting', 'waving']);
  assert.deepEqual(manifest.actions.waving, ['waving_0', 'waving_1', 'waving_2', 'waving_3']);
  assert.deepEqual(manifest.actions.jumping, ['jumping_0', 'jumping_1', 'jumping_2', 'jumping_3']);
  assert.deepEqual(manifest.actions.waiting, ['waiting_0', 'waiting_1', 'waiting_2', 'waiting_3']);
  assert.equal(manifest.action_steps_ms.waving, 150);
  assert.equal(manifest.action_steps_ms.jumping, 110);
  assert.equal(manifest.action_steps_ms.waiting, 180);
  assert.equal(manifest.source.provider, 'fitting-room');
  assert.equal(manifest.source.slug, 'pet-demo');
  assert.equal(manifest.outline.grow, 0);

  const frameMeta = await sharp(files.get('idle_0.png')!).metadata();
  assert.equal(frameMeta.width, 480);
  assert.equal(frameMeta.height, 640);
  assert.equal(frameMeta.format, 'png');
  assert.equal(frameMeta.hasAlpha, true);

  const idle0 = await analyzeAlpha(files.get('idle_0.png')!);
  const idle1 = await analyzeAlpha(files.get('idle_1.png')!);
  assert.ok(Math.abs(idle0.bbox.bottom - 600) <= 2, `idle_0 脚底基线应接近 600，实际 ${idle0.bbox.bottom}`);
  assert.equal(idle0.bbox.bottom, idle1.bbox.bottom, '同一动作行共用基线');
  assert.equal(idle0.bbox.left, idle1.bbox.left, '同一裁剪框，不左右漂移');

  const jumpingTop = await analyzeAlpha(files.get('jumping_2.png')!);
  assert.ok(jumpingTop.bbox.top < idle0.bbox.top - 20, '跳跃最高点应明显高于待机头顶');

  assert.ok(files.get('mini.png')!.length > 0);
});

test('composePetActionSkin rejects wrong cell count, opaque cells and size mismatch', async () => {
  const good = await cells();
  await assert.rejects(
    () => composePetActionSkin({ cells: good.slice(0, 15), slug: 'pet-demo', displayName: 'x' }),
    /16 格/,
  );
  const opaque = await svgPng(340, 510, bodyFor(), '#ffffff');
  const opaqueCells = [...good];
  opaqueCells[3] = opaque;
  await assert.rejects(
    () => composePetActionSkin({ cells: opaqueCells, slug: 'pet-demo', displayName: 'x' }),
    /透明背景/,
  );
  const wrongSize = await svgPng(300, 450, bodyFor());
  const mixed = [...good];
  mixed[5] = wrongSize;
  await assert.rejects(
    () => composePetActionSkin({ cells: mixed, slug: 'pet-demo', displayName: 'x' }),
    /尺寸不一致/,
  );
});

test('runPetActionSheet succeeds with mocked relay and matte, records sprite run and request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-sheet-'));
  try {
    const sheet = await sheetPng();
    const reserved: Array<Record<string, unknown>> = [];
    const settled: OotdSpriteRunRecord[] = [];
    const bodies: Array<Record<string, unknown>> = [];
    let matteCalls = 0;
    const outcome = await runPetActionSheet({
      sourceRunId: 'run-source',
      setId: 'lookset-abc123',
      slot: 'shot-1',
      slotLabel: '街拍造型',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      identity: IDENTITY,
      config: makeConfig(),
      skinId: 'pet-demo',
      displayName: '测试桌宠',
      runsDir: root,
      execute: async (_config, body) => {
        bodies.push(body);
        return {
          status: 'succeeded',
          resultUrl: `data:image/png;base64,${sheet.toString('base64')}`,
          totalLatencyMs: 12,
          usage: { cost: 0.31 },
        };
      },
      matte: async (input) => {
        assert.equal((await sharp(input).metadata()).width, 340);
        matteCalls += 1;
        return cell(matteCalls - 1);
      },
      recorder: {
        reserve: (input) => reserved.push(input as unknown as Record<string, unknown>),
        settle: (record) => settled.push(record as unknown as OotdSpriteRunRecord),
      },
      recordLedger: () => {
        throw new Error('有 recorder 时不应写本地账本');
      },
    });
    assert.equal(outcome.record.kind, 'sprite');
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.cols, PET_ACTION_COLS);
    assert.equal(outcome.record.rows, PET_ACTION_ROWS);
    assert.equal(outcome.record.width, PET_ACTION_SHEET_W);
    assert.equal(outcome.record.height, PET_ACTION_SHEET_H);
    assert.equal(outcome.record.actualCostCny, 0.31);
    assert.match(outcome.record.estimatedSummary ?? '', /桌宠动作表/);
    assert.equal(matteCalls, 16);
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]!.kind, 'sprite');
    assert.equal(settled.length, 1);
    assert.equal(outcome.skin?.manifest.actions.jumping?.length, 4);
    assert.equal(outcome.skin?.files.size, 17);
    assert.ok(outcome.sheetPng && outcome.sheetPng.length > 0);
    assert.ok(outcome.record.resultFile && existsSync(outcome.record.resultFile));
    assert.equal(bodies.length, 1);
    assert.equal((bodies[0]!.params as { aspect_ratio: string }).aspect_ratio, '2:3');
    const request = JSON.parse(readFileSync(join(root, outcome.record.runId, 'request.json'), 'utf8')) as {
      params: { aspect_ratio: string; resolution: string; images: string[] };
    };
    assert.equal(request.params.aspect_ratio, '2:3');
    assert.equal(request.params.resolution, '2K');
    assert.equal(request.params.images.length, 2);
    assert.ok(existsSync(join(root, outcome.record.runId, 'summary.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runPetActionSheet fails (and still settles) on bad aspect ratio or matte error', async () => {
  const root1 = mkdtempSync(join(tmpdir(), 'fitting-pet-sheet-bad-'));
  const root2 = mkdtempSync(join(tmpdir(), 'fitting-pet-sheet-matte-'));
  try {
    const square = await svgPng(1200, 1200, '', '#cccccc');
    const ledger1: OotdSpriteRunRecord[] = [];
    const bad = await runPetActionSheet({
      sourceRunId: 'run-source',
      setId: 'lookset-abc123',
      slot: 'shot-2',
      slotLabel: '咖啡馆',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-bad',
      displayName: '测试',
      runsDir: root1,
      execute: async () => ({
        status: 'succeeded',
        resultUrl: `data:image/png;base64,${square.toString('base64')}`,
        totalLatencyMs: 5,
      }),
      matte: async () => cell(0),
      recordLedger: (record) => ledger1.push(record),
    });
    assert.equal(bad.record.status, 'failed');
    assert.equal(bad.skin, undefined);
    assert.match(bad.record.error ?? '', /处理失败/);
    assert.equal(ledger1.length, 1);
    assert.equal(ledger1[0]!.estimatedCostCny, 0.3, '失败尝试仍按预估记账');

    const sheet = await sheetPng();
    const ledger2: OotdSpriteRunRecord[] = [];
    const matteFail = await runPetActionSheet({
      sourceRunId: 'run-source',
      setId: 'lookset-abc123',
      slot: 'shot-3',
      slotLabel: '夜景',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-matte-fail',
      displayName: '测试',
      runsDir: root2,
      execute: async () => ({
        status: 'succeeded',
        resultUrl: `data:image/png;base64,${sheet.toString('base64')}`,
        totalLatencyMs: 5,
      }),
      matte: async () => {
        throw new Error('抠图服务返回 500');
      },
      recordLedger: (record) => ledger2.push(record),
    });
    assert.equal(matteFail.record.status, 'failed');
    assert.match(matteFail.record.error ?? '', /抠图服务返回 500/);
    assert.equal(ledger2.length, 1);
    assert.equal(ledger2[0]!.status, 'failed');
  } finally {
    rmSync(root1, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
});