import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ProductImportError } from '../src/product-import/errors.ts';
import { processProductImage } from '../src/product-import/images.ts';
import { ProductImportStore, type StoredImport } from '../src/product-import/store.ts';

function expectImportError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ProductImportError);
    assert.equal(error.code, code);
    return true;
  });
}

function fakeImage(tag: string) {
  return {
    full: Buffer.from(`full-${tag}`),
    thumb: Buffer.from(`thumb-${tag}`),
    width: 10,
    height: 20,
    hash: tag,
  };
}

test('processProductImage normalizes to JPEG, creates a thumbnail and hashes', async () => {
  const source = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#336699' } })
    .png()
    .toBuffer();
  const processed = await processProductImage(source);
  const fullMeta = await sharp(processed.full).metadata();
  const thumbMeta = await sharp(processed.thumb).metadata();
  assert.equal(fullMeta.format, 'jpeg');
  assert.equal(fullMeta.width, 800);
  assert.equal(fullMeta.height, 600);
  assert.equal(processed.width, 800);
  assert.equal(processed.height, 600);
  assert.equal(thumbMeta.format, 'jpeg');
  assert.equal(thumbMeta.width, 480);
  assert.equal(thumbMeta.height, 360);
  assert.match(processed.hash, /^[0-9a-f]{64}$/);

  const tall = await sharp({ create: { width: 1000, height: 3000, channels: 3, background: '#123456' } })
    .png()
    .toBuffer();
  const resized = await processProductImage(tall);
  assert.equal(resized.width, 683);
  assert.equal(resized.height, 2048);
});

test('processProductImage flattens transparency onto white and applies EXIF rotation', async () => {
  const transparent = await sharp({
    create: { width: 40, height: 20, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  const flattened = await processProductImage(transparent);
  const pixel = await sharp(flattened.full).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
  assert.deepEqual([...pixel.subarray(0, 3)], [255, 255, 255]);

  const rotatedSource = await sharp({ create: { width: 100, height: 200, channels: 3, background: '#ff0000' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const rotated = await processProductImage(rotatedSource);
  assert.equal(rotated.width, 200);
  assert.equal(rotated.height, 100);
});

test('processProductImage rejects corrupt data, non-images and GIFs', async () => {
  await assert.rejects(() => processProductImage(Buffer.from('not an image')), /不是可识别的图片|格式/);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  await assert.rejects(() => processProductImage(gif));
});

test('ProductImportStore enforces ownership, reads variants and resolves tryon assets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-import-store-'));
  try {
    let clock = 1_000_000;
    const store = new ProductImportStore(dir, { ttlMs: 30 * 60_000, now: () => clock });
    const created = store.create('user:1', 'jd', '纯棉 T 恤', [fakeImage('a'), fakeImage('b')]);
    assert.match(created.id, /^pi_[0-9a-f]{16}$/);
    assert.deepEqual(created.images.map((image) => image.id), ['im_1', 'im_2']);
    assert.equal(created.expiresAt, clock + 30 * 60_000);

    const looked = store.lookup('user:1', created.id);
    assert.equal(looked?.expired, false);
    assert.equal(looked?.meta.title, '纯棉 T 恤');
    assert.equal(store.lookup('user:2', created.id), undefined);

    assert.deepEqual(store.readImage('user:1', created.id, 'im_1', 'full'), Buffer.from('full-a'));
    assert.deepEqual(store.readImage('user:1', created.id, 'im_2', 'thumb'), Buffer.from('thumb-b'));
    assert.deepEqual(store.resolveForTryon('user:1', `${created.id}:im_2`), Buffer.from('full-b'));

    expectImportError(() => store.readImage('user:2', created.id, 'im_1', 'full'), 'IMPORT_NOT_FOUND');
    expectImportError(() => store.resolveForTryon('user:1', `${created.id}:../x`), 'IMPORT_NOT_FOUND');
    expectImportError(() => store.readImage('user:1', '../escape', 'im_1', 'full'), 'IMPORT_NOT_FOUND');
    assert.equal(store.lookup('user:1', '../escape'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProductImportStore expires imports, rejects reads and cleans only expired directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-import-expire-'));
  try {
    let clock = 2_000_000;
    const store = new ProductImportStore(dir, { ttlMs: 30 * 60_000, now: () => clock });
    const oldImport = store.create('user:1', 'taobao', '旧商品', [fakeImage('old')]);
    clock += 31 * 60_000;
    const fresh = store.create('user:1', 'jd', '新商品', [fakeImage('new')]);

    assert.equal(store.lookup('user:1', oldImport.id)?.expired, true);
    expectImportError(() => store.readImage('user:1', oldImport.id, 'im_1', 'full'), 'IMPORT_EXPIRED');
    expectImportError(() => store.resolveForTryon('user:1', `${oldImport.id}:im_1`), 'IMPORT_EXPIRED');

    const removed = store.cleanup();
    assert.equal(removed, 1);
    assert.equal(existsSync(join(dir, oldImport.id)), false);
    assert.equal(existsSync(join(dir, fresh.id)), true);

    const restarted = new ProductImportStore(dir, { ttlMs: 30 * 60_000, now: () => clock });
    const restored = restarted.lookup('user:1', fresh.id);
    assert.equal(restored?.expired, false);
    assert.deepEqual(restarted.readImage('user:1', fresh.id, 'im_1', 'full'), Buffer.from('full-new'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProductImportStore returns metadata shape usable by callers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-import-meta-'));
  try {
    const store = new ProductImportStore(dir);
    const created: StoredImport = store.create('local', 'jd', '商品', [fakeImage('x')]);
    assert.equal(created.owner, 'local');
    assert.equal(created.platform, 'jd');
    assert.equal(created.images[0]?.width, 10);
    assert.equal(created.images[0]?.height, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
