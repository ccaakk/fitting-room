import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  ANIM_FADE_MS,
  ANIM_FADE_STEPS,
  ANIM_HEIGHT,
  ANIM_HOLD_MS,
  ANIM_WIDTH,
  composeOotdAnimation,
} from '../src/ootd-anim.ts';

async function jpeg(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

function rgbAt(
  data: Buffer,
  channels: number,
  page: number,
  left: number,
  top: number,
): [number, number, number] {
  const offset = ((page * ANIM_HEIGHT + top) * ANIM_WIDTH + left) * channels;
  return [data[offset]!, data[offset + 1]!, data[offset + 2]!];
}

test('composeOotdAnimation loops every slide with a hold frame, a crossfade and a fade back to the first', async () => {
  const slides = [
    { buffer: await jpeg(600, 900, '#cc0000'), label: 'ORIGINAL' },
    { buffer: await jpeg(600, 900, '#00aa00'), label: 'STREET' },
    { buffer: await jpeg(600, 900, '#0000cc'), label: 'CAFE' },
  ];
  const anim = await composeOotdAnimation({ slides });
  const meta = await sharp(anim, { animated: true }).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, ANIM_WIDTH);
  assert.equal(meta.pageHeight, ANIM_HEIGHT);
  assert.equal(meta.pages, slides.length * (1 + ANIM_FADE_STEPS));
  assert.equal(meta.height, ANIM_HEIGHT * meta.pages!);
  assert.equal(meta.loop, 0);
  const expectedDelay: number[] = [];
  for (let index = 0; index < slides.length; index += 1) {
    expectedDelay.push(ANIM_HOLD_MS, ...Array.from({ length: ANIM_FADE_STEPS }, () => ANIM_FADE_MS / ANIM_FADE_STEPS));
  }
  assert.deepEqual(meta.delay, expectedDelay);

  const { data, info } = await sharp(anim, { animated: true }).raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  const center = [Math.floor(ANIM_WIDTH / 2), Math.floor(ANIM_HEIGHT / 2)] as const;
  const holdPages = [0, 1 + ANIM_FADE_STEPS, 2 * (1 + ANIM_FADE_STEPS)];
  const expectedHold: Array<[number, number, number]> = [
    [204, 0, 0],
    [0, 170, 0],
    [0, 0, 204],
  ];
  for (let index = 0; index < holdPages.length; index += 1) {
    const pixel = rgbAt(data, channels, holdPages[index]!, center[0], center[1]);
    const target = expectedHold[index]!;
    for (let channel = 0; channel < 3; channel += 1) {
      assert.ok(
        Math.abs(pixel[channel]! - target[channel]!) < 30,
        `hold page ${holdPages[index]} channel ${channel}: ${pixel[channel]} vs ${target[channel]}`,
      );
    }
  }
  // 第一张到第二张的第一帧过渡：75% 红 + 25% 绿。
  const fade = rgbAt(data, channels, 1, center[0], center[1]);
  assert.ok(Math.abs(fade[0]! - 153) < 30, `fade red ${fade[0]}`);
  assert.ok(Math.abs(fade[1]! - 43) < 25, `fade green ${fade[1]}`);
  // 末尾是最后一张淡回第一张，保证循环衔接。
  const wrap = rgbAt(data, channels, meta.pages! - 1, center[0], center[1]);
  assert.ok(wrap[0]! > wrap[2]!, `wrap red ${wrap[0]} should exceed blue ${wrap[2]}`);
});

test('composeOotdAnimation draws the same dark label pill as the static card', async () => {
  const anim = await composeOotdAnimation({
    slides: [
      { buffer: await jpeg(300, 450, '#ffffff'), label: 'ORIGINAL' },
      { buffer: await jpeg(300, 450, '#ffffff'), label: 'STREET' },
    ],
  });
  const { data, info } = await sharp(anim, { animated: true }).raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  const pill = rgbAt(data, channels, 0, 30, 30);
  assert.ok(pill[0]! < 110, `label pill should darken the white frame, got ${pill[0]}`);
  const center = rgbAt(data, channels, 0, Math.floor(ANIM_WIDTH / 2), Math.floor(ANIM_HEIGHT / 2));
  assert.ok(center[0]! > 200, `frame background should stay white, got ${center[0]}`);
});

test('composeOotdAnimation adds one hold and three fade frames for each additional shot', async () => {
  const slides = await Promise.all(
    ['#ffffff', '#000000', '#ff0000', '#00ff00', '#0000ff'].map(async (color, index) => ({
      buffer: await jpeg(300, 450, color),
      label: `SLIDE ${index + 1}`,
    })),
  );
  const anim = await composeOotdAnimation({ slides });
  const meta = await sharp(anim, { animated: true }).metadata();
  assert.equal(meta.pages, slides.length * (1 + ANIM_FADE_STEPS));
  assert.equal(meta.delay?.length, meta.pages);
});

test('composeOotdAnimation refuses fewer than two slides or an empty image', async () => {
  const white = await jpeg(300, 450, '#ffffff');
  await assert.rejects(composeOotdAnimation({ slides: [] }), /至少需要 2 张/);
  await assert.rejects(composeOotdAnimation({ slides: [{ buffer: white, label: 'ONLY' }] }), /至少需要 2 张/);
  await assert.rejects(
    composeOotdAnimation({
      slides: [
        { buffer: Buffer.alloc(0), label: 'EMPTY' },
        { buffer: white, label: 'WHITE' },
      ],
    }),
    /为空/,
  );
});