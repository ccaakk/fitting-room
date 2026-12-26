import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  OOTD_CARD_PANELS,
  buildOotdPlanCardLayout,
  composeOotdCard,
  composeOotdPlanCard,
} from '../src/ootd-card.ts';

async function jpeg(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

async function pixelAt(image: Buffer, left: number, top: number): Promise<[number, number, number]> {
  const { data, info } = await sharp(image)
    .extract({ left, top, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.ok(info.channels >= 3);
  return [data[0]!, data[1]!, data[2]!];
}

test('composeOotdCard builds a 2x2 PNG with the original look and three scenes', async () => {
  const card = await composeOotdCard({
    source: await jpeg(600, 900, '#cc0000'),
    shots: {
      street: await jpeg(600, 900, '#00aa00'),
      cafe: await jpeg(600, 900, '#0000cc'),
      studio: await jpeg(600, 900, '#cccc00'),
    },
  });

  const meta = await sharp(card).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, OOTD_CARD_PANELS.width);
  assert.equal(meta.height, OOTD_CARD_PANELS.height);

  const centers = OOTD_CARD_PANELS.cells.map((cell) => ({
    left: cell.left + Math.floor(cell.width / 2),
    top: cell.top + Math.floor(cell.height / 2),
  }));
  const expected: Array<[number, number, number]> = [
    [204, 0, 0],
    [0, 170, 0],
    [0, 0, 204],
    [204, 204, 0],
  ];
  for (let index = 0; index < centers.length; index += 1) {
    const pixel = await pixelAt(card, centers[index]!.left, centers[index]!.top);
    const target = expected[index]!;
    for (let channel = 0; channel < 3; channel += 1) {
      assert.ok(
        Math.abs(pixel[channel]! - target[channel]!) < 25,
        `cell ${index} channel ${channel}: ${pixel[channel]} vs ${target[channel]}`,
      );
    }
  }
});

test('composeOotdCard refuses to build a partial card', async () => {
  const source = await jpeg(300, 450, '#ffffff');
  const shot = await jpeg(300, 450, '#000000');
  await assert.rejects(
    composeOotdCard({ source, shots: { street: shot, cafe: shot } as never }),
    /缺少/,
  );
});

test('buildOotdPlanCardLayout positions 2, 3 and 4 shots without overlap', () => {
  const cases = [
    { labels: ['A', 'B'], count: 3, text: 'ONE LOOK · TWO SHOTS' },
    { labels: ['A', 'B', 'C'], count: 4, text: 'ONE LOOK · THREE SHOTS' },
    { labels: ['A', 'B', 'C', 'D'], count: 5, text: 'ONE LOOK · FOUR SHOTS' },
  ];
  for (const item of cases) {
    const layout = buildOotdPlanCardLayout(item.labels);
    assert.equal(layout.cells.length, item.count);
    assert.equal(layout.titleRight, item.text);
    for (let i = 0; i < layout.cells.length; i += 1) {
      const a = layout.cells[i]!;
      assert.ok(a.left >= 0 && a.top >= 0 && a.left + a.width <= layout.width && a.top + a.height <= layout.height);
      for (let j = i + 1; j < layout.cells.length; j += 1) {
        const b = layout.cells[j]!;
        const overlap =
          a.left < b.left + b.width &&
          b.left < a.left + a.width &&
          a.top < b.top + b.height &&
          b.top < a.top + a.height;
        assert.equal(overlap, false, `${item.count} 格布局第 ${i} 与第 ${j} 格重叠`);
      }
    }
  }
});

test('composeOotdPlanCard builds dynamic cards for 2–4 shots with AI labels', async () => {
  for (const count of [2, 3, 4]) {
    const shots = await Promise.all(
      Array.from({ length: count }, (_, index) => jpeg(300, 450, ['#cc0000', '#00aa00', '#0000cc', '#cccc00'][index]!)),
    );
    const card = await composeOotdPlanCard({
      source: await jpeg(300, 450, '#ffffff'),
      shots: shots.map((buffer, index) => ({ buffer, label: ['ALPHA', 'BETA', 'GAMMA', 'DELTA'][index]! })),
    });
    const layout = buildOotdPlanCardLayout(shots.map((_, index) => ['ALPHA', 'BETA', 'GAMMA', 'DELTA'][index]!));
    const meta = await sharp(card).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, layout.width);
    assert.equal(meta.height, layout.height);
  }
  await assert.rejects(
    composeOotdPlanCard({ source: await jpeg(300, 450, '#fff'), shots: [] }),
    /2–4/,
  );
});
