import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { LoginLimiter } from '../src/auth.ts';
import { ROOT, type AppConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import type { CasePlan } from '../src/plan.ts';
import { ProductImportError } from '../src/product-import/errors.ts';
import type { ProductImportServiceLike } from '../src/product-import/service.ts';
import type { AssetMap, RunRecord } from '../src/types.ts';
import { createUserWithPassword } from '../src/users.ts';
import {
  buildTryonCase,
  createPreviewServer,
  parseTryonSelection,
  WEB_HOST,
} from '../src/web.ts';

const ASSETS: AssetMap = {
  modelFemale: { file: 'fixtures/models/female-front.jpg' },
  modelMale: { file: 'fixtures/models/male-front.jpg' },
  topTee: { file: 'fixtures/garments/top-tee.jpg' },
  bottomJeans: { file: 'fixtures/garments/bottom-jeans.jpg' },
  dress: { file: 'fixtures/garments/dress.jpg' },
  outfitTopBottomShoes: { file: 'fixtures/garments/outfit-top-bottom-shoes.jpg' },
};

function makeConfig(): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

const FAKE_RECORD: RunRecord = {
  kind: 'tryon',
  runId: 'product-import-run',
  caseId: 'test',
  provider: 'relay',
  mode: 'single',
  startedAt: '2026-12-23T00:00:00.000Z',
  finishedAt: '2026-12-23T00:00:30.000Z',
  durationMs: 30_000,
  status: 'succeeded',
  estimatedCostCny: 0.05,
  estimatedSummary: '中转 single · 测试用例',
};

async function tinyJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).jpeg().toBuffer();
}

function storedPath(file: string): string {
  return isAbsolute(file) ? file : join(ROOT, file);
}

interface FakeService {
  service: ProductImportServiceLike;
  owners: Map<string, string>;
  imageCalls: string[];
}

function makeFakeService(jpeg: Buffer): FakeService {
  const owners = new Map<string, string>();
  const imageCalls: string[] = [];
  let seq = 0;
  const service: ProductImportServiceLike = {
    async importText(owner: string, text: string) {
      seq += 1;
      const id = `pi_${seq.toString(16).padStart(16, '0')}`;
      owners.set(id, owner);
      return {
        id,
        platform: 'jd' as const,
        title: `商品 ${text.slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        candidates: [
          {
            id: 'im_1',
            imageUrl: `/api/product-imports/${id}/images/im_1`,
            thumbUrl: `/api/product-imports/${id}/images/im_1?size=thumb`,
            width: 32,
            height: 32,
          },
        ],
      };
    },
    getImage(owner: string, importId: string, imageId: string, size?: string) {
      if (owners.get(importId) !== owner) {
        throw new ProductImportError('IMPORT_NOT_FOUND', 404, '解析结果不存在，请重新解析商品链接');
      }
      if (imageId === 'im_expired') {
        throw new ProductImportError('IMPORT_EXPIRED', 410, '解析结果已过期，请重新解析或手动上传图片', {
          fallback: 'manual',
        });
      }
      imageCalls.push(`${importId}:${imageId}:${size ?? 'full'}`);
      if (imageId !== 'im_1') {
        throw new ProductImportError('IMPORT_NOT_FOUND', 404, '这张主图不存在，请重新解析商品链接');
      }
      return jpeg;
    },
    resolveForTryon(owner: string, assetId: string) {
      const [importId, imageId] = assetId.split(':');
      if (owners.get(importId ?? '') !== owner) {
        throw new ProductImportError('IMPORT_NOT_FOUND', 404, '解析结果不存在，请重新解析商品链接');
      }
      if (imageId === 'im_expired') {
        throw new ProductImportError('IMPORT_EXPIRED', 410, '解析结果已过期，请重新解析或手动上传图片', {
          fallback: 'manual',
        });
      }
      if (imageId !== 'im_1') {
        throw new ProductImportError('IMPORT_NOT_FOUND', 404, '解析结果不存在，请重新解析商品链接');
      }
      return jpeg;
    },
  };
  return { service, owners, imageCalls };
}

function jsonRequest(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  options: { cookie?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; raw: Buffer; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
    if (method !== 'GET' && !('X-FR-Client' in headers)) headers['X-FR-Client'] = 'web';
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (options.cookie) headers.Cookie = options.cookie;
    const req = request({ host: WEB_HOST, port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk as Buffer));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json: unknown;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          json = raw.toString('utf8');
        }
        resolve({ status: res.statusCode ?? 0, json, raw, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function login(port: number, username: string, password: string): Promise<string> {
  const res = await jsonRequest(port, 'POST', '/api/auth/login', { username, password });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const rawCookie = res.headers['set-cookie'];
  const cookie = ((Array.isArray(rawCookie) ? rawCookie[0] : rawCookie) ?? '').split(';')[0]!;
  assert.match(cookie, /^fr_session=/);
  return cookie;
}

test('parseTryonSelection accepts exactly one upload source and enforces existing limits', () => {
  const assetUpload = { assetId: 'pi_0123456789abcdef:im_1', subcategory: 'tshirt' };
  const ok = parseTryonSelection({ personId: 'modelFemale', garmentIds: ['topTee'], upload: assetUpload });
  assert.equal(ok.upload?.assetId, assetUpload.assetId);
  assert.equal(ok.upload?.dataUrl, undefined);

  assert.throws(
    () =>
      parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        upload: { ...assetUpload, dataUrl: 'data:image/jpeg;base64,AAAA' },
      }),
    /只能|其中一种|dataUrl/,
  );
  assert.throws(
    () => parseTryonSelection({ personId: 'modelFemale', garmentIds: ['topTee'], upload: { subcategory: 'tshirt' } }),
    /dataUrl/,
  );
  // 上限是中转 10 张参考图（人物 1 + 衣服/配饰 9），3 件内置 + 1 张上传仍允许。
  const four = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['topTee', 'bottomJeans', 'outfitTopBottomShoes'],
    upload: assetUpload,
  });
  assert.equal(four.garmentIds.length, 3);
  assert.ok(four.upload);
  assert.throws(
    () =>
      parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        upload: { assetId: 'pi_0123456789abcdef:im_1', subcategory: 'dress' },
      }),
    /连衣裙/,
  );
});

test('buildTryonCase resolves asset uploads through the product import resolver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-build-'));
  const jpeg = await tinyJpeg();
  let seenOwner = '';
  let seenAsset = '';
  try {
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { assetId: 'pi_0123456789abcdef:im_1', subcategory: 'jeans' },
    });
    const built = await buildTryonCase(
      selection,
      ASSETS,
      undefined,
      undefined,
      dir,
      {
        resolveForTryon: (owner, assetId) => {
          seenOwner = owner;
          seenAsset = assetId;
          return jpeg;
        },
      },
      'user:9',
    );
    assert.equal(seenOwner, 'user:9');
    assert.equal(seenAsset, 'pi_0123456789abcdef:im_1');
    assert.ok(built.uploadFile);
    assert.equal(built.uploadFile!.startsWith(dir), true);
    const uploaded = readFileSync(built.uploadFile!);
    assert.deepEqual(await sharp(uploaded).metadata().then((meta) => meta.format), 'jpeg');
    assert.equal(built.testCase.garmentImages.length, 2);
    const uploadAsset = built.testCase.garmentImages[1]!.asset as string;
    assert.match(built.assets[uploadAsset]?.file ?? '', /\.jpg$/);

    await assert.rejects(
      () =>
        buildTryonCase(
          selection,
          ASSETS,
          undefined,
          undefined,
          dir,
          {
            resolveForTryon: () => {
              throw new ProductImportError('IMPORT_EXPIRED', 410, '解析结果已过期', { fallback: 'manual' });
            },
          },
          'user:9',
        ),
      (error: unknown) => error instanceof ProductImportError && error.code === 'IMPORT_EXPIRED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server exposes product import endpoints and uses assetId in tryon', async () => {
  const jpeg = await tinyJpeg();
  const fake = makeFakeService(jpeg);
  let executed = 0;
  let capturedAssets: AssetMap | undefined;
  let capturedPlan: CasePlan | undefined;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => [],
    refreshReport: () => undefined,
    productImports: fake.service,
    execute: async (plan, _config, assets) => {
      executed += 1;
      capturedPlan = plan;
      capturedAssets = assets;
      return { ...FAKE_RECORD, caseId: plan.testCase.id };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as AddressInfo).port;
  let uploadedFile: string | undefined;
  try {
    const fetched = await jsonRequest(port, 'POST', '/api/product-imports', { text: '看看 https://item.jd.com/123.html' });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.id, 'pi_0000000000000001');
    assert.equal(fetched.json.candidates[0].id, 'im_1');

    const image = await jsonRequest(port, 'GET', fetched.json.candidates[0].imageUrl);
    assert.equal(image.status, 200);
    assert.equal(image.headers['content-type'], 'image/jpeg');
    assert.equal(image.headers['cache-control'], 'private, max-age=1800');
    assert.equal(image.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(image.raw, jpeg);

    const thumb = await jsonRequest(port, 'GET', fetched.json.candidates[0].thumbUrl);
    assert.equal(thumb.status, 200);
    assert.deepEqual(fake.imageCalls.at(-1), `${fetched.json.id}:im_1:thumb`);

    const missing = await jsonRequest(port, 'GET', `/api/product-imports/${fetched.json.id}/images/im_2`);
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'IMPORT_NOT_FOUND');

    const expired = await jsonRequest(port, 'GET', `/api/product-imports/${fetched.json.id}/images/im_expired`);
    assert.equal(expired.status, 410);
    assert.equal(expired.json.code, 'IMPORT_EXPIRED');
    assert.equal(expired.json.fallback, 'manual');

    const both = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      upload: {
        assetId: `${fetched.json.id}:im_1`,
        dataUrl: 'data:image/jpeg;base64,AAAA',
        subcategory: 'tshirt',
      },
    });
    assert.equal(both.status, 400);

    const ok = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      upload: { assetId: `${fetched.json.id}:im_1`, subcategory: 'tshirt' },
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(executed, 1);
    const uploadAssetId = capturedPlan!.testCase.garmentImages[0]!.asset as string;
    const relativePath = capturedAssets![uploadAssetId]?.file;
    assert.ok(relativePath);
    uploadedFile = storedPath(relativePath!);
    const storedMeta = await sharp(readFileSync(uploadedFile)).metadata();
    assert.equal(storedMeta.format, 'jpeg');

    const expiredTryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      upload: { assetId: `${fetched.json.id}:im_expired`, subcategory: 'tshirt' },
    });
    assert.equal(expiredTryon.status, 410);
    assert.equal(expiredTryon.json.code, 'IMPORT_EXPIRED');
    assert.equal(executed, 1);

    const oldPath = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      upload: {
        dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
        filename: 'manual.jpg',
        subcategory: 'tshirt',
      },
    });
    assert.equal(oldPath.status, 200, JSON.stringify(oldPath.json));
    const manualAssetId = capturedPlan!.testCase.garmentImages[0]!.asset as string;
    const manualFile = storedPath(capturedAssets![manualAssetId]!.file!);
    rmSync(manualFile, { force: true });
  } finally {
    if (uploadedFile) rmSync(uploadedFile, { force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('preview server reports disabled product imports with manual fallback', async () => {
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => [],
    refreshReport: () => undefined,
    productImports: false,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await jsonRequest(port, 'POST', '/api/product-imports', { text: 'https://item.jd.com/1.html' });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'IMPORT_DISABLED');
    assert.equal(res.json.fallback, 'manual');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PRODUCT_IMPORT_ENABLED=0 disables the default product import service', async () => {
  const previous = process.env.PRODUCT_IMPORT_ENABLED;
  process.env.PRODUCT_IMPORT_ENABLED = '0';
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await jsonRequest(port, 'POST', '/api/product-imports', { text: 'https://item.jd.com/1.html' });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'IMPORT_DISABLED');
    assert.equal(res.json.fallback, 'manual');
  } finally {
    if (previous === undefined) delete process.env.PRODUCT_IMPORT_ENABLED;
    else process.env.PRODUCT_IMPORT_ENABLED = previous;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('hosted product imports require login, CSRF header and owner isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-product-hosted-'));
  const jpeg = await tinyJpeg();
  const fake = makeFakeService(jpeg);
  const db = openDb(join(dir, 'hosted.sqlite'));
  const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
  await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
  let executed = 0;
  let capturedAssets: AssetMap | undefined;
  let capturedPlan: CasePlan | undefined;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    productImports: fake.service,
    execute: async (plan, _config, assets) => {
      executed += 1;
      capturedPlan = plan;
      capturedAssets = assets;
      return { ...FAKE_RECORD, runId: `hosted-pi-run-${executed}`, caseId: plan.testCase.id };
    },
    hosted: {
      db,
      dataDir: dir,
      cookieSecure: false,
      limiter: new LoginLimiter(),
    },
  } as Parameters<typeof createPreviewServer>[0]);
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as AddressInfo).port;
  let uploadedFile: string | undefined;
  try {
    const anonymous = await jsonRequest(port, 'POST', '/api/product-imports', { text: 'https://item.jd.com/1.html' });
    assert.equal(anonymous.status, 401);
    assert.equal((await jsonRequest(port, 'GET', '/api/product-imports/pi_x/images/im_1')).status, 401);

    const noCsrf = await jsonRequest(
      port,
      'POST',
      '/api/product-imports',
      { text: 'https://item.jd.com/1.html' },
      { headers: { 'X-FR-Client': '' } },
    );
    assert.equal(noCsrf.status, 403);

    const aliceCookie = await login(port, 'alice', 'alice-password-1');
    const bobCookie = await login(port, 'bob', 'bob-password-1');
    const imported = await jsonRequest(port, 'POST', '/api/product-imports', { text: 'https://item.jd.com/1.html' }, { cookie: aliceCookie });
    assert.equal(imported.status, 200);
    assert.equal(fake.owners.get(imported.json.id), `user:${alice.id}`);

    const aliceImage = await jsonRequest(port, 'GET', imported.json.candidates[0].imageUrl, undefined, { cookie: aliceCookie });
    assert.equal(aliceImage.status, 200);
    const bobImage = await jsonRequest(port, 'GET', imported.json.candidates[0].imageUrl, undefined, { cookie: bobCookie });
    assert.equal(bobImage.status, 404);
    assert.equal(bobImage.json.code, 'IMPORT_NOT_FOUND');

    const assetId = `${imported.json.id}:im_1`;
    const bobTryon = await jsonRequest(
      port,
      'POST',
      '/api/tryon',
      { personId: 'modelFemale', upload: { assetId, subcategory: 'tshirt' } },
      { cookie: bobCookie },
    );
    assert.equal(bobTryon.status, 404);
    assert.equal(bobTryon.json.code, 'IMPORT_NOT_FOUND');
    assert.equal(executed, 0);

    const aliceTryon = await jsonRequest(
      port,
      'POST',
      '/api/tryon',
      { personId: 'modelFemale', upload: { assetId, subcategory: 'tshirt' } },
      { cookie: aliceCookie },
    );
    assert.equal(aliceTryon.status, 200, JSON.stringify(aliceTryon.json));
    assert.equal(executed, 1);
    const uploadAssetId = capturedPlan!.testCase.garmentImages[0]!.asset as string;
    uploadedFile = storedPath(capturedAssets![uploadAssetId]!.file!);
    const storedMeta = await sharp(readFileSync(uploadedFile)).metadata();
    assert.equal(storedMeta.format, 'jpeg');
  } finally {
    if (uploadedFile) rmSync(uploadedFile, { force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
