import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ProductImportError } from '../src/product-import/errors.ts';
import { ProductImportService } from '../src/product-import/service.ts';
import { ProductImportStore } from '../src/product-import/store.ts';

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/product-import/${name}`, import.meta.url), 'utf8');

const JD_PAGE = new URL('https://item.m.jd.com/product/100012043978.html');

function pageResponse(html: string, finalUrl: URL = JD_PAGE, status = 200) {
  return {
    finalUrl,
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: Buffer.from(html),
  };
}

async function png(color: string): Promise<Buffer> {
  return sharp({ create: { width: 20, height: 30, channels: 3, background: color } }).png().toBuffer();
}

function makeService(overrides: ConstructorParameters<typeof ProductImportService>[0] | Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-service-'));
  const store = new ProductImportStore(dir);
  return { dir, store, service: new ProductImportService({ store, ...(overrides as object) } as never) };
}

async function expectError(fn: () => Promise<unknown>, code: string, status: number): Promise<ProductImportError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof ProductImportError);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected ${code}`);
}

test('importText fetches JD page, dedupes images and returns site-local candidates', async () => {
  const red = await png('#ff0000');
  const blue = await png('#0000ff');
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-service-ok-'));
  try {
    const store = new ProductImportStore(dir);
    const imageCalls: string[] = [];
    let referer = '';
    const service = new ProductImportService({
      store,
      pageFetcher: async () => pageResponse(fixture('jd-mobile.html')),
      imageFetcher: async (url, pageUrl) => {
        imageCalls.push(url.toString());
        referer = pageUrl.toString();
        if (url.href.includes('aaaa.jpg')) return { contentType: 'image/png', body: red };
        if (url.href.includes('bbbb.jpg')) return { contentType: 'image/png', body: blue };
        return { contentType: 'image/png', body: red };
      },
    });

    const result = await service.importText('user:1', '看看这个 https://item.jd.com/100012043978.html 不错');
    assert.equal(result.platform, 'jd');
    assert.equal(result.title, '纯棉白色 T 恤 男');
    assert.match(result.id, /^pi_[0-9a-f]{16}$/);
    assert.equal(result.candidates.length, 2);
    assert.equal(result.candidates[0]?.id, 'im_1');
    assert.equal(result.candidates[1]?.id, 'im_2');
    assert.equal(
      result.candidates[0]?.imageUrl,
      `/api/product-imports/${result.id}/images/im_1`,
    );
    assert.equal(
      result.candidates[0]?.thumbUrl,
      `/api/product-imports/${result.id}/images/im_1?size=thumb`,
    );
    assert.equal(result.candidates[0]?.width, 20);
    assert.equal(result.candidates[0]?.height, 30);
    assert.equal(imageCalls.length, 3);
    assert.equal(referer, JD_PAGE.toString());

    const stored = store.readImage('user:1', result.id, 'im_1', 'full');
    const meta = await sharp(stored).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(store.resolveForTryon('user:1', `${result.id}:im_1`).length, stored.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importText maps blocked, missing, empty and unusable images to actionable errors', async () => {
  const cases: Array<{
    name: string;
    html: string;
    status?: number;
    imageBytes?: Buffer;
    code: string;
    httpStatus: number;
    fallback?: boolean;
  }> = [
    { name: 'blocked', html: fixture('taobao-login.html'), code: 'UPSTREAM_BLOCKED', httpStatus: 502, fallback: true },
    { name: 'missing', html: '<html><title>商品已下架</title></html>', code: 'PRODUCT_NOT_FOUND', httpStatus: 404 },
    { name: 'empty', html: fixture('jd-empty.html'), code: 'PARSE_FAILED', httpStatus: 422, fallback: true },
    {
      name: 'unusable',
      html: fixture('jd-mobile.html'),
      imageBytes: Buffer.from('not an image'),
      code: 'IMAGE_UNUSABLE',
      httpStatus: 422,
      fallback: true,
    },
  ];

  for (const item of cases) {
    const { dir, service } = makeService({
      pageFetcher: async () => pageResponse(item.html, item.html.includes('淘宝') ? new URL('https://item.taobao.com/item.htm?id=1') : JD_PAGE, item.status ?? 200),
      imageFetcher: async () => ({ contentType: 'image/jpeg', body: item.imageBytes ?? Buffer.from('x') }),
    });
    try {
      const error = await expectError(
        () => service.importText('user:1', item.html.includes('淘宝') ? 'https://item.taobao.com/item.htm?id=1' : 'https://item.jd.com/100012043978.html'),
        item.code,
        item.httpStatus,
      );
      if (item.fallback) {
        assert.equal(error.fallback, 'manual', item.name);
        assert.match(error.message, /手动上传/, item.name);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('importText rejects invalid links without fetching and maps timeouts', async () => {
  let fetches = 0;
  const { dir, service } = makeService({
    pageFetcher: async () => {
      fetches += 1;
      return pageResponse(fixture('jd-mobile.html'));
    },
    imageFetcher: async () => ({ contentType: 'image/jpeg', body: await png('#fff') }),
  });
  try {
    await expectError(() => service.importText('user:1', '没有链接'), 'INVALID_LINK', 400);
    assert.equal(fetches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const slow = makeService({
    pageFetcher: async () => {
      throw new Error('request timeout');
    },
    imageFetcher: async () => ({ contentType: 'image/jpeg', body: await png('#fff') }),
  });
  try {
    await expectError(
      () => slow.service.importText('user:1', 'https://item.jd.com/100012043978.html'),
      'FETCH_TIMEOUT',
      504,
    );
  } finally {
    rmSync(slow.dir, { recursive: true, force: true });
  }
});

test('importText applies per-owner rate limiting', async () => {
  const { dir, service } = makeService({
    pageFetcher: async () => pageResponse(fixture('jd-mobile.html')),
    imageFetcher: async () => ({ contentType: 'image/png', body: await png('#ff0000') }),
    maxPerWindow: 2,
    windowMs: 60_000,
  });
  try {
    await service.importText('user:1', 'https://item.jd.com/100012043978.html');
    await service.importText('user:1', 'https://item.jd.com/100012043978.html');
    const error = await expectError(
      () => service.importText('user:1', 'https://item.jd.com/100012043978.html'),
      'RATE_LIMITED',
      429,
    );
    assert.ok((error.retryAfter ?? 0) > 0);
    // 其他用户不受影响。
    await service.importText('user:2', 'https://item.jd.com/100012043978.html');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importText unwraps Taobao tbshare links before parsing the product page', async () => {
  const red = await png('#ff0000');
  const blue = await png('#0000ff');
  const calls: string[] = [];
  const { dir, service } = makeService({
    pageFetcher: async (url: URL) => {
      calls.push(url.toString());
      if (url.hostname === 'e.tb.cn') {
        return pageResponse(fixture('taobao-share.html'), url);
      }
      return pageResponse(fixture('taobao-jsonld.html'), url);
    },
    imageFetcher: async (url: URL) => ({
      contentType: 'image/png',
      body: url.href.includes('abc') ? red : blue,
    }),
  });
  try {
    const result = await service.importText('user:1', '【淘宝】https://e.tb.cn/h.test?tk=abc HU108 卫裤');
    assert.equal(result.platform, 'taobao');
    assert.equal(result.title, '春季针织开衫 女');
    assert.equal(result.candidates.length, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0], 'https://e.tb.cn/h.test?tk=abc');
    assert.equal(calls[1], 'https://item.taobao.com/item.htm?id=123456&spm=a.b&tk=abc');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importText maps Taobao tbshare landing targets that require verification to manual fallback', async () => {
  const calls: string[] = [];
  const { dir, service } = makeService({
    pageFetcher: async (url: URL) => {
      calls.push(url.toString());
      if (url.hostname === 'e.tb.cn') return pageResponse(fixture('taobao-share.html'), url);
      return pageResponse(fixture('taobao-login.html'), url);
    },
    imageFetcher: async () => ({ contentType: 'image/png', body: await png('#fff') }),
  });
  try {
    const error = await expectError(
      () => service.importText('user:1', '【淘宝】https://e.tb.cn/h.test?tk=abc HU108 卫裤'),
      'UPSTREAM_BLOCKED',
      502,
    );
    assert.equal(error.fallback, 'manual');
    assert.match(error.message, /手动上传/);
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importText reports expired Taobao tbshare links as not found without fetching twice', async () => {
  let fetches = 0;
  const { dir, service } = makeService({
    pageFetcher: async (url: URL) => {
      fetches += 1;
      return pageResponse(
        fixture('taobao-share.html').replace('var status = "true"', 'var status = "false"'),
        url,
      );
    },
    imageFetcher: async () => ({ contentType: 'image/png', body: await png('#fff') }),
  });
  try {
    await expectError(
      () => service.importText('user:1', 'https://e.tb.cn/h.test?tk=abc'),
      'PRODUCT_NOT_FOUND',
      404,
    );
    assert.equal(fetches, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getImage returns the requested variant and respects ownership', async () => {
  const large = await sharp({ create: { width: 600, height: 800, channels: 3, background: '#00ff00' } })
    .png()
    .toBuffer();
  const { dir, store, service } = makeService({
    pageFetcher: async () => pageResponse(fixture('jd-mobile.html')),
    imageFetcher: async () => ({ contentType: 'image/png', body: large }),
  });
  try {
    const result = await service.importText('user:1', 'https://item.jd.com/100012043978.html');
    const full = service.getImage('user:1', result.id, 'im_1');
    const thumb = service.getImage('user:1', result.id, 'im_1', 'thumb');
    assert.ok(full.length > thumb.length);
    assert.throws(
      () => service.getImage('user:2', result.id, 'im_1'),
      (error: unknown) => error instanceof ProductImportError && error.code === 'IMPORT_NOT_FOUND',
    );
    assert.ok(store.lookup('user:1', result.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
