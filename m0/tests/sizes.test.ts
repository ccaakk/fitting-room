import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_IMAGE_SIZE,
  DEFAULT_IMAGE_SIZE_CATALOG,
  IMAGE_ASPECT_RATIOS,
  IMAGE_RESOLUTIONS,
  ImageSizeError,
  imageSizeCatalogFromEnv,
  imageSizeCatalogOf,
  imageSizeFromCaseOptions,
  isImageSizeInCatalog,
  normalizeImageSizeCatalog,
  parseImageSize,
  resolveImageSize,
  type ImageSizeCatalog,
} from '../src/sizes.ts';

test('default image size and catalog keep the previous hardcoded 2K + 2:3', () => {
  assert.deepEqual(DEFAULT_IMAGE_SIZE, { resolution: '2K', aspectRatio: '2:3' });
  assert.deepEqual(DEFAULT_IMAGE_SIZE_CATALOG.resolutions, ['1K', '2K', '4K']);
  assert.deepEqual(DEFAULT_IMAGE_SIZE_CATALOG.aspectRatios, [
    '9:16',
    '2:3',
    '3:4',
    '4:5',
    '1:1',
    '5:4',
    '4:3',
    '3:2',
    '16:9',
    '21:9',
  ]);
  assert.deepEqual(IMAGE_RESOLUTIONS, ['1K', '2K', '4K']);
  assert.ok(IMAGE_ASPECT_RATIOS.includes('9:16'));
});

test('parseImageSize accepts whitelisted values and rejects bad shapes', () => {
  assert.deepEqual(parseImageSize({ resolution: '4K', aspectRatio: '9:16' }), {
    resolution: '4K',
    aspectRatio: '9:16',
  });
  assert.deepEqual(parseImageSize({ resolution: ' 1K ', aspectRatio: ' 16:9 ' }), {
    resolution: '1K',
    aspectRatio: '16:9',
  });
  assert.throws(() => parseImageSize(null), ImageSizeError);
  assert.throws(() => parseImageSize([]), ImageSizeError);
  assert.throws(() => parseImageSize({ resolution: '8K', aspectRatio: '2:3' }), /分辨率只允许/);
  assert.throws(() => parseImageSize({ resolution: '2K', aspectRatio: '7:5' }), /不支持的画幅/);
  assert.throws(() => parseImageSize({ resolution: '2K' }), /不支持的画幅/);
});

test('imageSizeFromCaseOptions only returns fully valid sizes', () => {
  assert.deepEqual(imageSizeFromCaseOptions('4K', '16:9'), { resolution: '4K', aspectRatio: '16:9' });
  assert.equal(imageSizeFromCaseOptions('2K', undefined), undefined);
  assert.equal(imageSizeFromCaseOptions('8K', '2:3'), undefined);
  assert.equal(imageSizeFromCaseOptions('2K', '7:5'), undefined);
});

test('normalizeImageSizeCatalog canonicalizes order and validates membership', () => {
  const normalized = normalizeImageSizeCatalog({
    default: { resolution: '2K', aspectRatio: '2:3' },
    resolutions: ['4K', '1K', '4K', '2K'],
    aspectRatios: ['16:9', '2:3', '9:16', '2:3'],
  });
  assert.deepEqual(normalized, {
    default: { resolution: '2K', aspectRatio: '2:3' },
    resolutions: ['1K', '2K', '4K'],
    aspectRatios: ['9:16', '2:3', '16:9'],
  });

  assert.throws(() => normalizeImageSizeCatalog('nope'), ImageSizeError);
  assert.throws(
    () => normalizeImageSizeCatalog({ default: { resolution: '2K', aspectRatio: '2:3' }, resolutions: [], aspectRatios: ['2:3'] }),
    /至少需要启用一个分辨率/,
  );
  assert.throws(
    () => normalizeImageSizeCatalog({ default: { resolution: '2K', aspectRatio: '2:3' }, resolutions: ['2K'], aspectRatios: [] }),
    /至少需要启用一个画幅/,
  );
  assert.throws(
    () => normalizeImageSizeCatalog({ default: { resolution: '2K', aspectRatio: '2:3' }, resolutions: ['2K'], aspectRatios: ['7:5'] }),
    /不支持的画幅/,
  );
  assert.throws(
    () => normalizeImageSizeCatalog({ default: { resolution: '4K', aspectRatio: '2:3' }, resolutions: ['2K'], aspectRatios: ['2:3'] }),
    /默认分辨率必须在启用的分辨率列表里/,
  );
  assert.throws(
    () => normalizeImageSizeCatalog({ default: { resolution: '2K', aspectRatio: '16:9' }, resolutions: ['2K'], aspectRatios: ['2:3'] }),
    /默认画幅必须在启用的画幅列表里/,
  );
});

test('imageSizeCatalogFromEnv defaults and overrides', () => {
  const defaults = imageSizeCatalogFromEnv(() => undefined);
  assert.deepEqual(defaults, DEFAULT_IMAGE_SIZE_CATALOG);

  const env: Record<string, string> = {
    RELAY_IMAGE_RESOLUTIONS: '4K, 1K',
    RELAY_IMAGE_ASPECT_RATIOS: '16:9,9:16,1:1',
    RELAY_IMAGE_DEFAULT_RESOLUTION: '4K',
    RELAY_IMAGE_DEFAULT_ASPECT_RATIO: '9:16',
  };
  assert.deepEqual(imageSizeCatalogFromEnv((name) => env[name]), {
    default: { resolution: '4K', aspectRatio: '9:16' },
    resolutions: ['1K', '4K'],
    aspectRatios: ['9:16', '1:1', '16:9'],
  });

  assert.throws(
    () => imageSizeCatalogFromEnv((name) => (name === 'RELAY_IMAGE_RESOLUTIONS' ? '8K' : undefined)),
    /RELAY_IMAGE_RESOLUTIONS/,
  );
  assert.throws(
    () => imageSizeCatalogFromEnv((name) => (name === 'RELAY_IMAGE_ASPECT_RATIOS' ? '2:3,7:5' : undefined)),
    /RELAY_IMAGE_ASPECT_RATIOS/,
  );
  assert.throws(
    () => imageSizeCatalogFromEnv((name) => (name === 'RELAY_IMAGE_DEFAULT_RESOLUTION' ? '4K' : name === 'RELAY_IMAGE_RESOLUTIONS' ? '1K' : undefined)),
    /RELAY_IMAGE_DEFAULT_RESOLUTION/,
  );
  assert.throws(
    () => imageSizeCatalogFromEnv((name) => (name === 'RELAY_IMAGE_DEFAULT_ASPECT_RATIO' ? '16:9' : name === 'RELAY_IMAGE_ASPECT_RATIOS' ? '2:3' : undefined)),
    /RELAY_IMAGE_DEFAULT_ASPECT_RATIO/,
  );
});

test('imageSizeCatalogOf and resolveImageSize fall back when missing or stale', () => {
  assert.equal(imageSizeCatalogOf({}), DEFAULT_IMAGE_SIZE_CATALOG);
  const custom: ImageSizeCatalog = {
    default: { resolution: '1K', aspectRatio: '1:1' },
    resolutions: ['1K', '2K'],
    aspectRatios: ['1:1', '16:9'],
  };
  assert.equal(imageSizeCatalogOf({ imageSize: custom }), custom);
  assert.equal(resolveImageSize(undefined, custom).resolution, '1K');
  assert.deepEqual(resolveImageSize({ resolution: '2K', aspectRatio: '16:9' }, custom), {
    resolution: '2K',
    aspectRatio: '16:9',
  });
  assert.deepEqual(resolveImageSize({ resolution: '4K', aspectRatio: '9:16' }, custom), custom.default);
  assert.equal(isImageSizeInCatalog({ resolution: '1K', aspectRatio: '1:1' }, custom), true);
  assert.equal(isImageSizeInCatalog({ resolution: '4K', aspectRatio: '1:1' }, custom), false);
});