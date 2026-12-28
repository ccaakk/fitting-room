import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  composePetSkin,
  PET_SKIN_FRAME_SOURCES,
  pickPetSkinCells,
  slicePetSkinSheet,
  type PetSkinFrameKey,
} from '../src/pet/offline-export.ts';
import {
  PET_SKIN_CANVAS_H,
  PET_SKIN_CANVAS_W,
  PET_SKIN_IDLE_STEP_MS,
} from '../src/pet/frame.ts';
import { validatePetSkinSlug } from '../src/pet/ids.ts';

async function makePersonFrame(options: { x?: number; opaqueBackground?: boolean } = {}): Promise<Buffer> {
  const canvas = sharp({
    create: {
      width: 300,
      height: 450,
      channels: 4,
      background: options.opaqueBackground
        ? { r: 240, g: 240, b: 240, alpha: 1 }
        : { r: 0, g: 0, b: 0, alpha: 0 },
    },
  });
  return canvas
    .composite([{
      input: {
        create: { width: 120, height: 300, channels: 4, background: { r: 200, g: 80, b: 60, alpha: 1 } },
      },
      left: 90 + (options.x ?? 0),
      top: 120,
    }])
    .png()
    .toBuffer();
}

async function makeFrames(): Promise<Array<{ key: PetSkinFrameKey; png: Buffer }>> {
  const offsets: Record<PetSkinFrameKey, number> = { idle_0: 0, idle_sway_l: -8, idle_sway_r: 6 };
  return Promise.all(PET_SKIN_FRAME_SOURCES.map(async ({ key }) => ({
    key,
    png: await makePersonFrame({ x: offsets[key] }),
  })));
}

test('slicePetSkinSheet 按固定格切 3×2 并忽略零头', async () => {
  const sheet = await sharp({
    create: { width: 302, height: 223, channels: 3, background: { r: 10, g: 20, b: 30 } },
  }).png().toBuffer();
  const cells = await slicePetSkinSheet(sheet);
  assert.equal(cells.length, 6);
  const meta = await sharp(cells[0]!).metadata();
  assert.equal(meta.width, 100);
  assert.equal(meta.height, 111);
});

test('composePetSkin 生成三帧待机皮肤和 momoyu 清单', async () => {
  const skin = await composePetSkin({
    frames: await makeFrames(),
    slug: 'demo-look',
    displayName: '演示造型',
  });

  assert.deepEqual([...skin.files.keys()].sort(), [
    'idle_0.png', 'idle_sway_l.png', 'idle_sway_r.png', 'mini.png',
  ]);
  assert.equal(skin.manifest.id, 'demo-look');
  assert.equal(skin.manifest.display_name, '演示造型');
  assert.deepEqual(skin.manifest.idle_cycle, ['idle_0', 'idle_sway_l', 'idle_sway_r']);
  assert.equal(skin.manifest.motion.idle_step_ms, PET_SKIN_IDLE_STEP_MS);
  assert.equal(skin.manifest.frames.idle_sway_r, 'idle_sway_r.png');
  assert.equal(skin.manifest.source.provider, 'fitting-room');

  for (const key of ['idle_0', 'idle_sway_l', 'idle_sway_r']) {
    const meta = await sharp(skin.files.get(`${key}.png`)!).metadata();
    assert.equal(meta.width, PET_SKIN_CANVAS_W);
    assert.equal(meta.height, PET_SKIN_CANVAS_H);
    assert.equal(meta.hasAlpha, true);
  }
  const mini = await sharp(skin.files.get('mini.png')!).metadata();
  assert.equal(mini.hasAlpha, true);
});

test('composePetSkin 三帧共用脚底基线，不按各帧重新缩放', async () => {
  const skin = await composePetSkin({
    frames: await makeFrames(),
    slug: 'demo-look',
    displayName: '演示造型',
  });
  const bottoms: number[] = [];
  for (const key of ['idle_0', 'idle_sway_l', 'idle_sway_r']) {
    const { data, info } = await sharp(skin.files.get(`${key}.png`)!)
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    let bottom = 0;
    for (let y = 0; y < info.height; y += 1) {
      for (let x = 0; x < info.width; x += 1) {
        if ((data[(y * info.width + x) * 4 + 3] ?? 0) >= 24 && y + 1 > bottom) bottom = y + 1;
      }
    }
    bottoms.push(bottom);
  }
  assert.equal(new Set(bottoms).size, 1);
  assert.ok(bottoms.every((bottom) => Math.abs(bottom - 600) <= 1), `脚底位置：${bottoms.join(',')}`);
});

test('composePetSkin 拒绝未抠图的不透明帧', async () => {
  const frames = await makeFrames();
  const opaque = await makePersonFrame({ opaqueBackground: true });
  await assert.rejects(
    () => composePetSkin({
      frames: frames.map((frame) => (frame.key === 'idle_0' ? { ...frame, png: opaque } : frame)),
      slug: 'demo-look',
      displayName: '演示造型',
    }),
    /没有透明背景/,
  );
});

test('validatePetSkinSlug 只接受 momoyu 可用的目录名', () => {
  assert.equal(validatePetSkinSlug('today-look_1'), 'today-look_1');
  assert.equal(validatePetSkinSlug('中文名'), null);
  assert.equal(validatePetSkinSlug('CON'), null);
  assert.equal(validatePetSkinSlug('../escape'), null);
});

test('pickPetSkinCells 按待机顺序取第 1、2、6 格', () => {
  const cells = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map((label) => Buffer.from(label));
  const picked = pickPetSkinCells(cells);
  assert.deepEqual(picked.map((frame) => [frame.key, frame.png.toString()]), [
    ['idle_0', 'c0'],
    ['idle_sway_l', 'c1'],
    ['idle_sway_r', 'c5'],
  ]);
});
