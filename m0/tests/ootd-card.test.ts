import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { OOTD_CARD_PANELS, composeOotdCard } from '../src/ootd-card.ts';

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
