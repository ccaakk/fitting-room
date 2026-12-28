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
} from '../src/pet/action-sheet/prompt.ts';
import {
  composePetActionSkin,
  normalizePetActionSheet,
  slicePetActionSheet,
} from '../src/pet/action-sheet/compose.ts';
import {
  PET_ACTION_CELL_H,
  PET_ACTION_CELL_PLAN,
  PET_ACTION_CELL_W,
  PET_ACTION_COLS,
  PET_ACTION_ROWS,
  PET_ACTION_SHEET_H,
  PET_ACTION_SHEET_W,
} from '../src/pet/action-sheet/layout.ts';
import { runPetActionSheet } from '../src/pet/action-sheet/run.ts';
import { analyzeAlpha } from '../src/pet/frame.ts';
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
      ? `<rect x="150" y="${105 - lift}" width="${arm}" height="20" fill="${color}"/>`
      : '';
  return `<rect x="95" y="${45 - lift}" width="60" height="320" rx="10" fill="${color}"/>${armRect}`;
}

async function svgPng(width: number, height: number, body: string, background?: string): Promise<Buffer> {
  const bg = background ? `<rect width="${width}" height="${height}" fill="${background}"/>` : '';
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${bg}${body}</svg>`))
    .png()
    .toBuffer();
}

async function cell(index: number): Promise<Buffer> {
  const plan = PET_ACTION_CELL_PLAN[index]!;
  let lift = 0;
  let arm = 0;
  if (plan.name === 'waving' && (plan.frame === 1 || plan.frame === 2)) arm = 60;
  if (plan.name === 'jumping') lift = [0, 40, 120, 40][plan.frame]!;
  return svgPng(PET_ACTION_CELL_W, PET_ACTION_CELL_H, bodyFor(lift, arm));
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
    return `<rect x="${col * PET_ACTION_CELL_W}" y="${row * PET_ACTION_CELL_H}" width="${PET_ACTION_CELL_W}" height="${PET_ACTION_CELL_H}" fill="${colors[(row + col) % colors.length]}"/>`;
  }).join('');
  return sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${PET_ACTION_SHEET_W}" height="${PET_ACTION_SHEET_H}">${rects}</svg>`),
  )
    .png()
    .toBuffer();
}

test('buildPetActionSheetPrompt asks for an 8x5 forty-cell sheet with nine momoyu actions', () => {
  const prompt = buildPetActionSheetPrompt();
  assert.match(prompt, /8 equal-width columns and 5 equal-height rows/);
  assert.match(prompt, /exactly forty photographs/);
  assert.match(prompt, /square 1:1 image/);
  assert.match(prompt, /Row 1 \(cells 1-8\): left half \(cells 1-4\) = IDLE/);
  assert.match(prompt, /right half \(cells 5-8\) = WAVING/);
  assert.match(prompt, /Row 2 \(cells 9-16\): left half \(cells 9-12\) = JUMPING/);
  assert.match(prompt, /right half \(cells 13-16\) = RUN_LEFT/);
  assert.match(prompt, /Row 3 \(cells 17-24\): left half \(cells 17-20\) = RUN_RIGHT/);
  assert.match(prompt, /right half \(cells 21-24\) = RUNNING/);
  assert.match(prompt, /Row 4 \(cells 25-32\): left half \(cells 25-28\) = WAITING/);
  assert.match(prompt, /right half \(cells 29-32\) = REVIEW/);
  assert.match(prompt, /Row 5 \(cells 33-40\) = FAILED/);
  assert.match(prompt, /cell 40:/);
  assert.match(prompt, /stays in place and centred in its own cell/);
  assert.match(prompt, /no borders, no grid lines, no gutters, no numbers and no text/i);
  assert.match(prompt, /exact same outfit: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories/i);
  assert.match(prompt, /seamless studio backdrop/);
  assert.doesNotMatch(prompt, /Image 2/);
  assert.match(prompt.split('\n').at(-1)!, /8-column × 5-row grid/);
});

test('buildPetActionSheetPrompt uses Image 2 only for facial features', () => {
  const prompt = buildPetActionSheetPrompt(IDENTITY);
  assert.match(prompt, /Image 2 is a close-up facial-detail reference/i);
  assert.match(prompt, /facial-features reference only/i);
  assert.match(prompt, /Use Image 2 only for the facial features/i);
  assert.match(prompt, /Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2/);
  assert.match(prompt.split('\n').at(-1)!, /must match Image 2/);
});

test('buildPetActionSheetRequest sends scene as Image 1, optional identity as Image 2, at 2K 1:1', () => {
  const shot = { bytes: Buffer.from('scene-bytes'), mime: 'image/jpeg' };
  const media = buildPetActionSheetRequest(shot, makeConfig().relay, IDENTITY);
  const params = media.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.deepEqual(params.images, [
    `data:image/jpeg;base64,${shot.bytes.toString('base64')}`,
    `data:image/jpeg;base64,${IDENTITY.bytes.toString('base64')}`,
  ]);
  assert.equal(params.aspect_ratio, '1:1');
  assert.equal(params.resolution, '2K');

  const plain = buildPetActionSheetRequest(shot, makeConfig().relay);
  assert.equal((plain.params as { images: string[] }).images.length, 1);
  assert.doesNotMatch(String(plain.prompt), /Image 2/);

  const gemini = buildPetActionSheetRequest(shot, makeConfig({ protocol: 'gemini', model: 'banana-3' }).relay);
  const config = gemini.generationConfig as { imageConfig: { aspectRatio: string; imageSize: string } };
  assert.equal(config.imageConfig.aspectRatio, '1:1');
  assert.equal(config.imageConfig.imageSize, '2K');
});

test('normalizePetActionSheet requires 1:1 and resizes to 2000x2000; slicing yields 40 cells', async () => {
  const input = await svgPng(1024, 1024, '', '#cccccc');
  const normalized = await normalizePetActionSheet(input);
  assert.equal(normalized.width, PET_ACTION_SHEET_W);
  assert.equal(normalized.height, PET_ACTION_SHEET_H);
  const meta = await sharp(normalized.png).metadata();
  assert.equal(meta.width, PET_ACTION_SHEET_W);
  assert.equal(meta.height, PET_ACTION_SHEET_H);
  assert.equal(meta.format, 'png');

  const cellsOut = await slicePetActionSheet(normalized.png);
  assert.equal(cellsOut.length, 40);
  const cellMeta = await sharp(cellsOut[0]!).metadata();
  assert.deepEqual([cellMeta.width, cellMeta.height], [PET_ACTION_CELL_W, PET_ACTION_CELL_H]);
  assert.deepEqual([PET_ACTION_CELL_W, PET_ACTION_CELL_H], [250, 400]);

  const portrait = await svgPng(1024, 1536, '', '#cccccc');
  await assert.rejects(() => normalizePetActionSheet(portrait), /1:1/);
  const tiny = await svgPng(512, 512, '', '#cccccc');
  await assert.rejects(() => normalizePetActionSheet(tiny), /分辨率过低/);
  await assert.rejects(() => normalizePetActionSheet(Buffer.from('not-an-image')), /无法解码/);
});

test('composePetActionSkin builds 40 frames + mini for idle and all momoyu actions, with shared baseline', async () => {
  const result = await composePetActionSkin({
    cells: await cells(),
    slug: 'pet-demo',
    displayName: '测试桌宠',
  });
  const { manifest, files } = result;
  assert.equal(Object.keys(manifest.frames).length, 40);
  assert.equal(files.size, 41, '40 帧 + mini');
  assert.deepEqual(manifest.idle_cycle, ['idle_0', 'idle_1', 'idle_2', 'idle_3']);
  assert.deepEqual(Object.keys(manifest.actions).sort(), [
    'failed',
    'jumping',
    'review',
    'run_left',
    'run_right',
    'running',
    'waiting',
    'waving',
  ]);
  assert.deepEqual(manifest.actions.waving, ['waving_0', 'waving_1', 'waving_2', 'waving_3']);
  assert.deepEqual(manifest.actions.jumping, ['jumping_0', 'jumping_1', 'jumping_2', 'jumping_3']);
  assert.deepEqual(manifest.actions.run_left, ['run_left_0', 'run_left_1', 'run_left_2', 'run_left_3']);
  assert.deepEqual(manifest.actions.run_right, ['run_right_0', 'run_right_1', 'run_right_2', 'run_right_3']);
  assert.deepEqual(manifest.actions.running, ['running_0', 'running_1', 'running_2', 'running_3']);
  assert.deepEqual(manifest.actions.waiting, ['waiting_0', 'waiting_1', 'waiting_2', 'waiting_3']);
  assert.deepEqual(manifest.actions.review, ['review_0', 'review_1', 'review_2', 'review_3']);
  assert.deepEqual(manifest.actions.failed, [
    'failed_0',
    'failed_1',
    'failed_2',
    'failed_3',
    'failed_4',
    'failed_5',
    'failed_6',
    'failed_7',
  ]);
  assert.equal(manifest.action_steps_ms.waving, 150);
  assert.equal(manifest.action_steps_ms.jumping, 110);
  assert.equal(manifest.action_steps_ms.run_left, 90);
  assert.equal(manifest.action_steps_ms.run_right, 90);
  assert.equal(manifest.action_steps_ms.running, 90);
  assert.equal(manifest.action_steps_ms.waiting, 180);
  assert.equal(manifest.action_steps_ms.review, 180);
  assert.equal(manifest.action_steps_ms.failed, 160);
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
    () => composePetActionSkin({ cells: good.slice(0, 39), slug: 'pet-demo', displayName: 'x' }),
    /40 格/,
  );
  const opaque = await svgPng(PET_ACTION_CELL_W, PET_ACTION_CELL_H, bodyFor(), '#ffffff');
  const opaqueCells = [...good];
  opaqueCells[3] = opaque;
  await assert.rejects(
    () => composePetActionSkin({ cells: opaqueCells, slug: 'pet-demo', displayName: 'x' }),
    /透明背景/,
  );
  const wrongSize = await svgPng(200, 320, bodyFor());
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
        assert.equal((await sharp(input).metadata()).width, PET_ACTION_CELL_W);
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
    assert.equal(matteCalls, 40);
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]!.kind, 'sprite');
    assert.equal(settled.length, 1);
    assert.equal(outcome.skin?.manifest.actions.jumping?.length, 4);
    assert.equal(outcome.skin?.manifest.actions.failed?.length, 8);
    assert.equal(outcome.skin?.files.size, 41);
    assert.ok(outcome.sheetPng && outcome.sheetPng.length > 0);
    assert.ok(outcome.record.resultFile && existsSync(outcome.record.resultFile));
    assert.equal(bodies.length, 1);
    assert.equal((bodies[0]!.params as { aspect_ratio: string }).aspect_ratio, '1:1');
    const request = JSON.parse(readFileSync(join(root, outcome.record.runId, 'request.json'), 'utf8')) as {
      params: { aspect_ratio: string; resolution: string; images: string[] };
    };
    assert.equal(request.params.aspect_ratio, '1:1');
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
    const portrait = await svgPng(1024, 1536, '', '#cccccc');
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
        resultUrl: `data:image/png;base64,${portrait.toString('base64')}`,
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

test('runPetActionSheet accepts history source without a lookset set id', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-sheet-'));
  try {
    const sheet = await sheetPng();
    let matteCalls = 0;
    const outcome = await runPetActionSheet({
      sourceRunId: 'run-history',
      slot: 'history',
      slotLabel: '试衣结果',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-history',
      displayName: '历史桌宠',
      runsDir: root,
      execute: async () => ({
        status: 'succeeded',
        resultUrl: `data:image/png;base64,${sheet.toString('base64')}`,
        totalLatencyMs: 5,
      }),
      matte: async () => {
        matteCalls += 1;
        return cell(matteCalls - 1);
      },
      recordLedger: () => {},
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.sourceRunId, 'run-history');
    assert.equal(outcome.record.slot, 'history');
    assert.equal(outcome.record.setId, undefined);
    assert.equal('setId' in outcome.record, false);
    assert.match(outcome.record.runId, /^petsheet-history-/);
    assert.equal(matteCalls, 40);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});