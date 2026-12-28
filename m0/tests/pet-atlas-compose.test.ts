import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  assessAtlasCell,
  composeAtlasSkin,
  cutoutAtlasCell,
  mirrorAtlasCell,
  PET_ATLAS_ROW_CELL_H,
  PET_ATLAS_ROW_CELL_W,
  PET_ATLAS_ROW_H,
  PET_ATLAS_ROW_W,
  sliceAtlasRowStrip,
} from '../src/pet/atlas/compose.ts';
import {
  ATLAS_GENERATED_ACTIONS,
  PET_ATLAS_ACTIONS,
  PET_ATLAS_CELL_H,
  PET_ATLAS_CELL_W,
  PET_ATLAS_H,
  PET_ATLAS_W,
} from '../src/pet/atlas/layout.ts';
import { sliceAtlasRunningHalf } from '../src/pet/atlas/running-split.ts';
import { analyzeAlpha } from '../src/pet/frame.ts';

const KEY = '#00B140';

interface CellOpts {
  x?: number;
  top?: number;
  bottom?: number;
  width?: number;
  bg?: string;
}

async function makeCell(opts: CellOpts = {}): Promise<Buffer> {
  const x = opts.x ?? 200;
  const top = opts.top ?? 100;
  const bottom = opts.bottom ?? 620;
  const width = opts.width ?? 100;
  const bg = opts.bg ? `<rect width="${PET_ATLAS_ROW_CELL_W}" height="${PET_ATLAS_ROW_CELL_H}" fill="${opts.bg}"/>` : '';
  const body = `<rect x="${x}" y="${top}" width="${width}" height="${bottom - top}" rx="12" fill="#c0504d"/>`;
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PET_ATLAS_ROW_CELL_W}" height="${PET_ATLAS_ROW_CELL_H}">${bg}${body}</svg>`,
  )).png().toBuffer();
}

async function makeStrip(): Promise<Buffer> {
  const cells: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const col = index % 4;
    const row = Math.floor(index / 4);
    const left = col * PET_ATLAS_ROW_CELL_W;
    const top = row * PET_ATLAS_ROW_CELL_H;
    cells.push(
      `<rect x="${left}" y="${top}" width="${PET_ATLAS_ROW_CELL_W}" height="${PET_ATLAS_ROW_CELL_H}" fill="${KEY}"/>`,
      `<rect x="${left + 200}" y="${top + 100 - index * 4}" width="100" height="520" rx="12" fill="#c0504d"/>`,
    );
  }
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PET_ATLAS_ROW_W}" height="${PET_ATLAS_ROW_H}">${cells.join('')}</svg>`,
  )).png().toBuffer();
}

async function rowCells(action: string): Promise<Buffer[]> {
  const frames: Buffer[] = [];
  for (let frame = 0; frame < 8; frame += 1) {
    if (action === 'jumping' && (frame === 3 || frame === 4)) {
      frames.push(await makeCell({ top: 20, bottom: 520 }));
    } else if (action.startsWith('running-')) {
      frames.push(await makeCell({ x: action === 'running-right' ? 250 : 162, top: 100 + (frame % 2) * 8 }));
    } else {
      frames.push(await makeCell({ top: 100 + (frame % 2) * 6 }));
    }
  }
  return frames;
}

async function goodRows(): Promise<Array<{ action: string; frames: Buffer[] }>> {
  const rows: Array<{ action: string; frames: Buffer[] }> = [];
  for (const action of ATLAS_GENERATED_ACTIONS) rows.push({ action, frames: await rowCells(action) });
  return rows;
}

test('色键抠图：去背透明、透明像素 RGB 清零、边缘去绿溢出，已有透明图不重复抠', async () => {
  const raw = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i += 1) {
    raw[i * 4] = 0;
    raw[i * 4 + 1] = 177;
    raw[i * 4 + 2] = 64;
    raw[i * 4 + 3] = 255;
  }
  for (let y = 6; y < 10; y += 1) {
    for (let x = 6; x < 10; x += 1) {
      const i = (y * 16 + x) * 4;
      raw[i] = 192;
      raw[i + 1] = 80;
      raw[i + 2] = 77;
    }
  }
  const fringe = (5 * 16 + 5) * 4;
  raw[fringe] = 60;
  raw[fringe + 1] = 177;
  raw[fringe + 2] = 80;
  const fringePx = 5 * 16 + 5;
  const cell = await sharp(raw, { raw: { width: 16, height: 16, channels: 4 } }).png().toBuffer();

  const cut = await cutoutAtlasCell(cell);
  assert.equal(cut.method, 'key');
  const { data, info } = await sharp(cut.png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 16);
  const corner = 0;
  assert.equal(data[corner * 4 + 3], 0, '角落色键应透明');
  assert.deepEqual([data[corner * 4], data[corner * 4 + 1], data[corner * 4 + 2]], [0, 0, 0], '透明像素 RGB 应清零');
  const center = 7 * 16 + 7;
  assert.equal(data[center * 4 + 3], 255);
  assert.deepEqual([data[center * 4], data[center * 4 + 1], data[center * 4 + 2]], [192, 80, 77]);
  const fringeAlpha = data[fringePx * 4 + 3]!;
  assert.ok(fringeAlpha > 0 && fringeAlpha < 255, '半透明边缘保留渐变');
  assert.ok(data[fringePx * 4 + 1]! <= Math.max(data[fringePx * 4]!, data[fringePx * 4 + 2]!) + 8, '绿色溢出被压回');
});

test('色键失败时回退 matte 服务；无 matte 时报错', async () => {
  const white = await makeCell({ bg: '#ffffff' });
  let matteCalls = 0;
  const cut = await cutoutAtlasCell(white, {
    matte: async (png) => {
      matteCalls += 1;
      assert.equal((await sharp(png).metadata()).width, PET_ATLAS_ROW_CELL_W);
      return makeCell();
    },
  });
  assert.equal(matteCalls, 1);
  assert.equal(cut.method, 'matte');
  await assert.rejects(() => cutoutAtlasCell(white), /色键/);
});

test('sliceAtlasRowStrip 把动作行图裁成 4×2 共 8 格', async () => {
  const strip = await makeStrip();
  const cells = await sliceAtlasRowStrip(strip);
  assert.equal(cells.length, 8);
  const meta = await sharp(cells[0]!).metadata();
  assert.deepEqual([meta.width, meta.height], [PET_ATLAS_ROW_CELL_W, PET_ATLAS_ROW_CELL_H]);
  const cut = await cutoutAtlasCell(cells[5]!);
  const assessment = await assessAtlasCell(cut.png);
  assert.equal(assessment.ok, true, assessment.problems.join('；'));
  // 任何 3:2 比例的横图都会被归一到固定行格尺寸。
  const small = await sharp(strip).resize(1200, 800).png().toBuffer();
  assert.equal((await sliceAtlasRowStrip(small)).length, 8);
});

test('sliceAtlasRunningHalf 把 3:4 半程图按左上、右上、左下、右下裁成 4 格', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1368">
    <rect x="0" y="0" width="512" height="684" fill="#ff0000"/>
    <rect x="512" y="0" width="512" height="684" fill="#00ff00"/>
    <rect x="0" y="684" width="512" height="684" fill="#0000ff"/>
    <rect x="512" y="684" width="512" height="684" fill="#ffffff"/>
  </svg>`;
  const half = await sharp(Buffer.from(svg)).png().toBuffer();
  const cells = await sliceAtlasRunningHalf(half);
  assert.equal(cells.length, 4);
  const colors: number[][] = [];
  for (const cell of cells) {
    const meta = await sharp(cell).metadata();
    assert.deepEqual([meta.width, meta.height], [PET_ATLAS_ROW_CELL_W, PET_ATLAS_ROW_CELL_H]);
    colors.push([...(await sharp(cell).extract({ left: 10, top: 10, width: 1, height: 1 }).removeAlpha().raw().toBuffer())]);
  }
  assert.deepEqual(colors, [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]]);
  const portrait = await sharp(half).resize(600, 800).png().toBuffer();
  assert.equal((await sliceAtlasRunningHalf(portrait)).length, 4);
});

test('mirrorAtlasCell 水平翻转', async () => {
  const cell = await makeCell({ x: 60, top: 100, bottom: 600, width: 80 });
  const flipped = await mirrorAtlasCell(cell);
  const a = await sharp(cell).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(flipped).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = a.info.width;
  const ax = 100;
  const bx = w - 1 - ax;
  const idxA = ((300 * w) + ax) * 4;
  const idxB = ((300 * w) + bx) * 4;
  assert.equal(a.data[idxA + 3], 255);
  assert.equal(b.data[idxB + 3], 255);
  assert.equal(b.data[idxB + 1], 80);
});

test('assessAtlasCell 拒绝触格、多连通域、过少/过多前景和过小人物', async () => {
  const good = await makeCell();
  const ok = await assessAtlasCell(good);
  assert.equal(ok.ok, true, ok.problems.join('；'));
  assert.equal(ok.touchesEdge, false);

  const touching = await makeCell({ top: 0, bottom: 684 });
  const badEdge = await assessAtlasCell(touching);
  assert.equal(badEdge.ok, false);
  assert.ok(badEdge.problems.some((item) => /边缘|裁切|边缘/.test(item)), badEdge.problems.join('；'));
  assert.equal(badEdge.touchesEdge, true);

  const detached = await sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PET_ATLAS_ROW_CELL_W}" height="${PET_ATLAS_ROW_CELL_H}">`
    + '<rect x="200" y="100" width="100" height="400" fill="#c0504d"/>'
    + '<rect x="360" y="120" width="80" height="160" fill="#c0504d"/>'
    + '</svg>',
  )).png().toBuffer();
  const badComponents = await assessAtlasCell(detached);
  assert.equal(badComponents.ok, false);
  assert.ok(badComponents.problems.some((item) => /连通|重影|多/.test(item)), badComponents.problems.join('；'));

  const opaque = await makeCell({ bg: '#ffffff' });
  const badBg = await assessAtlasCell(opaque);
  assert.equal(badBg.ok, false);

  const tiny = await makeCell({ top: 300, bottom: 380, width: 30 });
  const badSize = await assessAtlasCell(tiny);
  assert.equal(badSize.ok, false);
});

test('composeAtlasSkin 产出 72 帧 + 图集 + atlas.json，running-left 由 running-right 镜像', async () => {
  const result = await composeAtlasSkin({
    rows: await goodRows(),
    slug: 'pet-demo',
    displayName: '测试桌宠',
    description: 'demo',
  });
  const { manifest, atlasManifest, files } = result;
  assert.equal(Object.keys(manifest.frames).length, 72);
  assert.equal(files.size, 75, '72 帧 + mini + atlas.json + spritesheet.webp');
  assert.deepEqual(manifest.idle_cycle, ['idle_0', 'idle_1', 'idle_2', 'idle_3', 'idle_4', 'idle_5', 'idle_6', 'idle_7']);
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
  for (const keys of Object.values(manifest.actions)) assert.equal(keys.length, 8);
  assert.deepEqual(manifest.actions.run_left, ['run_left_0', 'run_left_1', 'run_left_2', 'run_left_3', 'run_left_4', 'run_left_5', 'run_left_6', 'run_left_7']);
  assert.equal(manifest.action_steps_ms.waving, 150);
  assert.equal(manifest.action_steps_ms.run_left, 90);
  assert.equal(manifest.source.kind, 'pet-atlas');
  assert.equal(manifest.render?.kind, 'atlas');
  assert.deepEqual(manifest.render?.files, ['atlas.json', 'spritesheet.webp']);
  assert.deepEqual(manifest.render?.actions, PET_ATLAS_ACTIONS.map((action) => action.name));

  assert.equal(atlasManifest.spritesheetPath, 'spritesheet.webp');
  assert.equal(atlasManifest.spriteVersionNumber, 1);
  assert.equal(Object.keys(atlasManifest.tracks).length, 9);
  assert.equal(atlasManifest.tracks['running-left']?.row, 2);
  assert.equal(JSON.parse(files.get('atlas.json')!.toString('utf8')).id, 'pet-demo');

  const webpMeta = await sharp(files.get('spritesheet.webp')!).metadata();
  assert.equal(webpMeta.format, 'webp');
  assert.equal(webpMeta.width, PET_ATLAS_W);
  assert.equal(webpMeta.height, PET_ATLAS_H);
  assert.equal(webpMeta.hasAlpha, true);

  const frameMeta = await sharp(files.get('idle_0.png')!).metadata();
  assert.deepEqual([frameMeta.width, frameMeta.height], [480, 640]);
  assert.equal(frameMeta.format, 'png');

  const idle0 = await analyzeAlpha(files.get('idle_0.png')!);
  const idle1 = await analyzeAlpha(files.get('idle_1.png')!);
  assert.ok(Math.abs(idle0.bbox.bottom - 600) <= 2, `idle_0 脚底基线应接近 600，实际 ${idle0.bbox.bottom}`);
  assert.equal(idle0.bbox.bottom, idle1.bbox.bottom);
  const jumpingTop = await analyzeAlpha(files.get('jumping_4.png')!);
  assert.ok(jumpingTop.bbox.top < idle0.bbox.top - 20, '跳跃最高点应明显高于待机头顶');

  const left = await analyzeAlpha(files.get('run_left_0.png')!);
  const right = await analyzeAlpha(files.get('run_right_0.png')!);
  assert.ok(left.bbox.left < right.bbox.left, '向左跑应在左侧，向右跑应在右侧');
  assert.ok(Math.abs((left.bbox.left + left.bbox.right) / 2 + (right.bbox.left + right.bbox.right) / 2 - 480) <= 4, '左右跑互为镜像');

  assert.ok(files.get('mini.png')!.length > 0);
});

test('composeAtlasSkin 拒绝缺行、帧数不对、格子尺寸不一致和质检不过的帧', async () => {
  const rows = await goodRows();
  await assert.rejects(
    () => composeAtlasSkin({ rows: rows.filter((row) => row.action !== 'waving'), slug: 'pet-demo', displayName: 'x' }),
    /缺少动作行.*waving/,
  );
  const wrongCount = rows.map((row) => (row.action === 'idle' ? { ...row, frames: row.frames.slice(0, 7) } : row));
  await assert.rejects(
    () => composeAtlasSkin({ rows: wrongCount, slug: 'pet-demo', displayName: 'x' }),
    /8 帧/,
  );
  const wrongSize: Array<{ action: string; frames: Buffer[] }> = [];
  for (const row of rows) {
    if (row.action !== 'idle') {
      wrongSize.push({ action: row.action, frames: [...row.frames] });
      continue;
    }
    const small = await sharp(row.frames[0]!).extract({ left: 0, top: 0, width: 300, height: 300 }).png().toBuffer();
    wrongSize.push({ action: row.action, frames: [small, ...row.frames.slice(1)] });
  }
  await assert.rejects(
    () => composeAtlasSkin({ rows: wrongSize, slug: 'pet-demo', displayName: 'x' }),
    /尺寸不一致/,
  );
  const badFrames = await rowCells('idle');
  badFrames[2] = await makeCell({ top: 0, bottom: 684 });
  const badRows = rows.map((row) => (row.action === 'idle' ? { ...row, frames: badFrames } : row));
  await assert.rejects(
    () => composeAtlasSkin({ rows: badRows, slug: 'pet-demo', displayName: 'x' }),
    /idle 第 3 帧质检不通过/,
  );
});
