import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ROOT, type AppConfig } from '../src/config.ts';
import { cropIdentityHeadshot, normalizeResultImage, normalizeUploadImage } from '../src/image-prep.ts';
import { RUNS_DIR } from '../src/ledger.ts';
import { POSE_PRESETS } from '../src/model-presets.ts';
import { ModelStore } from '../src/models.ts';
import type { CasePlan, TryonChainPlan } from '../src/plan.ts';
import { RunBlockedError } from '../src/run-service.ts';
import { RelaySettingsStore } from '../src/settings.ts';
import { FileRelayProfileStore } from '../src/relay-profiles.ts';
import type { AssetMap, OotdSpriteRunRecord, PoseRunRecord, RunRecord, ShapeRunRecord, ShotRunRecord, StoredRunRecord, WardrobeRunRecord } from '../src/types.ts';
import { LookSetStore, type OotdPlanShot } from '../src/looksets.ts';
import { PrebuyFeasibilityError, type ProposalGenerationInput } from '../src/prebuy.ts';
import type { VisionStreamEvent } from '../src/wardrobe-vision-stream.ts';
import { WardrobeStore, type WardrobeItem } from '../src/wardrobe.ts';
import {
  buildTryonCase,
  createPreviewServer as createRawPreviewServer,
  decodeUploadDataUrl,
  parseTryonSelection,
  resultDownloadFilename,
  WEB_HOST,
  WebError,
} from '../src/web.ts';
import type { ModelPhotoCheckFn, ModelPhotoCheckInput } from '../src/model-photo-check.ts';

const passPhotoCheck: ModelPhotoCheckFn = async () => ({
  status: 'passed',
  imageSize: { width: 8, height: 8 },
});

function rejectedPhotoCheck(message = '照片未导入：主体人物的双脚（含鞋底）没有完整入镜。'): ModelPhotoCheckFn {
  return async () => ({ status: 'rejected', issues: ['feet-incomplete'], message });
}

function failedPhotoCheck(): ModelPhotoCheckFn {
  return async () => ({
    status: 'failed',
    reason: 'invalid-response',
    message: '照片校验失败：无法确认照片中的主体人物是否从头到脚完整入镜，本次没有导入。',
  });
}

/** 预览服务默认注入“全身校验通过”stub；测试显式传 checkModelPhoto 可覆盖（传 undefined 走真实模块）。 */
function createPreviewServer(deps: Parameters<typeof createRawPreviewServer>[0]): ReturnType<typeof createRawPreviewServer> {
  return createRawPreviewServer({ checkModelPhoto: passPhotoCheck, ...deps });
}

const ASSETS: AssetMap = {
  modelFemale: { file: 'fixtures/models/female-front.jpg' },
  modelMale: { file: 'fixtures/models/male-front.jpg' },
  topTee: { file: 'fixtures/garments/top-tee.jpg' },
  bottomJeans: { file: 'fixtures/garments/bottom-jeans.jpg' },
  dress: { file: 'fixtures/garments/dress.jpg' },
  outfitTopBottomShoes: { file: 'fixtures/garments/outfit-top-bottom-shoes.jpg' },
};

function ootdConfig(): AppConfig {
  const config = makeConfig();
  return {
    ...config,
    relay: { ...config.relay, visionModel: 'vision-model', visionUnitCostCny: 0.01 },
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    ...overrides,
  };
}

async function tinyJpeg(color = '#ff0000'): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).jpeg().toBuffer();
}

async function jpegDataUrl(color = '#ff0000'): Promise<string> {
  return `data:image/jpeg;base64,${(await tinyJpeg(color)).toString('base64')}`;
}

function jsonRequest(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: WEB_HOST,
        port,
        method,
        path,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try {
            json = JSON.parse(text);
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function textRequest(
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: WEB_HOST,
        port,
        method,
        path,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('tryon selection requires a person and 1-3 garments', () => {
  assert.throws(() => parseTryonSelection({ garmentIds: ['topTee'] }), /模特/);
  assert.throws(() => parseTryonSelection({ personId: 'modelFemale', garmentIds: [] }), /至少/);
  assert.throws(
    () => parseTryonSelection({ personId: 'modelFemale', garmentIds: ['topTee', 'bottomJeans', 'dress'] }),
    /连衣裙/,
  );
  assert.throws(
    () => parseTryonSelection({ personId: 'modelFemale', garmentIds: ['topTee', 'dress'] }),
    /连衣裙/,
  );
  assert.throws(
    () => parseTryonSelection({ personId: 'modelFemale', garmentIds: ['unknown'] }),
    /未知/,
  );

  const ok = parseTryonSelection({ personId: 'modelMale', garmentIds: ['topTee', 'bottomJeans'] });
  assert.deepEqual(ok.garmentIds, ['topTee', 'bottomJeans']);
  assert.deepEqual(ok.wardrobeIds, []);
});

test('tryon selection allows accessories, socks and shoes with a dress but not other clothing', () => {
  const upload = (subcategory: string) => ({ dataUrl: 'data:image/jpeg;base64,AAAA', subcategory });

  // 连衣裙 + 配饰/袜子/鞋允许（配饰、袜子和鞋走上传位或衣柜位都按细分反推 category）。
  const dressWithHat = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['dress'],
    upload: upload('cap'),
  });
  assert.equal(dressWithHat.upload?.subcategory, 'cap');
  for (const subcategory of ['socks', 'shoes']) {
    const dressWith = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['dress'],
      upload: upload(subcategory),
    });
    assert.equal(dressWith.upload?.subcategory, subcategory);
  }

  // 连衣裙 + 上装/下装仍拒绝。
  for (const subcategory of ['tshirt', 'jeans']) {
    assert.throws(
      () => parseTryonSelection({ personId: 'modelFemale', garmentIds: ['dress'], upload: upload(subcategory) }),
      /连衣裙/,
      subcategory,
    );
  }
  // 连衣裙 + 鞋 + 上装仍拒绝。
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['dress', 'topTee'],
      upload: upload('shoes'),
    }),
    /连衣裙/,
  );
  // 两条连衣裙（内置 + 上传）仍拒绝。
  assert.throws(
    () => parseTryonSelection({ personId: 'modelFemale', garmentIds: ['dress'], upload: upload('dress') }),
    /连衣裙/,
  );
});

test('tryon selection lets a costume pair only with bags, glasses and wigs', async () => {
  const upload = (subcategory: string) => ({ dataUrl: 'data:image/jpeg;base64,AAAA', subcategory });

  // 整套造型单独选可以；不能和上装、下装、连衣裙一起选。
  const alone = parseTryonSelection({ personId: 'modelFemale', upload: upload('costume') });
  assert.equal(alone.upload?.subcategory, 'costume');

  // 假发可搭配普通穿搭、连衣裙和整套造型。
  const wigWithTop = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['topTee', 'bottomJeans'],
    upload: upload('wig'),
  });
  assert.equal(wigWithTop.upload?.subcategory, 'wig');
  const wigWithDress = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['dress'],
    upload: upload('wig'),
  });
  assert.equal(wigWithDress.upload?.subcategory, 'wig');
  for (const garmentIds of [['topTee'], ['bottomJeans'], ['dress']]) {
    assert.throws(
      () => parseTryonSelection({ personId: 'modelFemale', garmentIds, upload: upload('costume') }),
      /整套造型/,
      garmentIds.join(','),
    );
  }

  // 按品类逐个验证：套装已含衣服、鞋袜、帽子、首饰、围巾、领带和假发，包、眼镜和假发能另搭。
  const dir = mkdtempSync(join(ROOT, '.tmp-costume-selection-'));
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    const items = [
      { id: 'wd-costume', category: 'costume', subcategory: 'costume' },
      { id: 'wd-costume-2', category: 'costume', subcategory: 'costume' },
      { id: 'wd-bag', category: 'bags', subcategory: 'handbag' },
      { id: 'wd-glasses', category: 'glasses', subcategory: 'sunglasses' },
      { id: 'wd-wig', category: 'wigs', subcategory: 'wig' },
      { id: 'wd-wig-2', category: 'wigs', subcategory: 'wig' },
      ...[
        ['tshirt', 'tops'],
        ['outerwear', 'outwear'],
        ['jeans', 'bottoms'],
        ['dress', 'dresses'],
        ['socks', 'socks'],
        ['shoes', 'shoes'],
        ['cap', 'hats'],
        ['earrings', 'earrings'],
        ['necklace', 'necklaces'],
        ['scarf', 'scarves'],
        ['tie', 'ties'],
      ].map(([subcategory, category]) => ({ id: `wd-${subcategory}`, category, subcategory })),
    ];
    writeFileSync(join(dir, 'items.json'), JSON.stringify(items.map((item) => ({
      ...item,
      images: { front: `${basename(dir)}/front.jpg` },
      createdAt: '2026-01-01T00:00:00.000Z',
    }))), 'utf8');
    const store = new WardrobeStore(dir);

    // 包、眼镜和假发可以各自和整套造型一起选。
    for (const companion of ['wd-bag', 'wd-glasses', 'wd-wig']) {
      const selection = parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: ['wd-costume', companion],
      }, store);
      assert.deepEqual(selection.wardrobeIds, ['wd-costume', companion]);
    }
    // 上传的假发也可以和衣柜里的整套造型同选。
    const wigUploadWithCostume = parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-costume'],
      upload: upload('wig'),
    }, store);
    assert.equal(wigUploadWithCostume.upload?.subcategory, 'wig');
    // 同时只能选一顶假发（即使配整套造型）。
    assert.throws(
      () => parseTryonSelection({ personId: 'modelFemale', wardrobeIds: ['wd-costume', 'wd-wig', 'wd-wig-2'] }, store),
      /假发同时只能选 1 件/,
    );
    assert.throws(
      () => parseTryonSelection({ personId: 'modelFemale', wardrobeIds: ['wd-wig', 'wd-wig-2'] }, store),
      /假发同时只能选 1 件/,
    );

    // 另一套整套造型、其他衣服和配饰都拒绝。
    for (const other of ['wd-costume-2', 'wd-tshirt', 'wd-outerwear', 'wd-jeans', 'wd-dress', 'wd-socks', 'wd-shoes', 'wd-cap', 'wd-earrings', 'wd-necklace', 'wd-scarf', 'wd-tie']) {
      assert.throws(
        () => parseTryonSelection({ personId: 'modelFemale', wardrobeIds: ['wd-costume', other] }, store),
        /整套造型/,
        other,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tryon selection validates per-tryon outerwear wear styles', async () => {
  const upload = (subcategory: string) => ({ dataUrl: 'data:image/jpeg;base64,AAAA', subcategory });

  // 上传的外套：合法方式；非外套、未知方式、未选中的上传位都拒绝。
  const parsedUpload = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['topTee'],
    upload: upload('outerwear'),
    outerwearWear: [{ source: 'upload', style: 'closed' }],
  });
  assert.deepEqual(parsedUpload.outerwearWear, [{ source: 'upload', style: 'closed' }]);
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: upload('tshirt'),
      outerwearWear: [{ source: 'upload', style: 'closed' }],
    }),
    /只有外套/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: upload('outerwear'),
      outerwearWear: [{ source: 'upload', style: 'draped' }],
    }),
    /穿着方式不合法/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      outerwearWear: [{ source: 'upload', style: 'closed' }],
    }),
    /不在本次选择中/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: upload('outerwear'),
      outerwearWear: [
        { source: 'upload', style: 'closed' },
        { source: 'upload', style: 'open' },
      ],
    }),
    /只能设置一种/,
  );

  // 衣柜里的外套：按衣柜条目的 category 校验，并把方式带进用例而不改 garmentAttributes。
  const dir = mkdtempSync(join(ROOT, '.tmp-outerwear-wear-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-outerwear-wear-uploads-'));
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    writeFileSync(join(dir, 'items.json'), JSON.stringify([{
      id: 'wd-coat',
      category: 'outwear',
      subcategory: 'outerwear',
      garmentAttributes: { layer: 2, fit: 'loose' },
      images: { front: `${basename(dir)}/front.jpg` },
      createdAt: '2026-01-01T00:00:00.000Z',
    }]), 'utf8');
    const store = new WardrobeStore(dir);
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      wardrobeIds: ['wd-coat'],
      outerwearWear: [{ source: 'wardrobe', id: 'wd-coat', style: 'closed' }],
    }, store);
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    const coat = built.testCase.garmentImages.find((garment) => garment.categories.includes('outwear'));
    assert.equal(coat?.wearStyle, 'closed');
    assert.deepEqual(coat?.garmentAttributes, { layer: 2, fit: 'loose' });
    assert.match(coat?.label ?? '', /扣上\/拉上/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }

  // 上传外套的用例也挂上方式，并保留原用例标签。
  let uploadFile: string | undefined;
  try {
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { dataUrl: await jpegDataUrl(), filename: 'coat.png', subcategory: 'outerwear' },
      outerwearWear: [{ source: 'upload', style: 'half-open' }],
    });
    const built = await buildTryonCase(selection, ASSETS);
    uploadFile = built.uploadFile;
    const coat = built.testCase.garmentImages.find((garment) => garment.categories.includes('outwear'));
    assert.equal(coat?.wearStyle, 'half-open');
    assert.match(coat?.label ?? '', /半开/);
  } finally {
    if (uploadFile) rmSync(uploadFile, { force: true });
  }
});

test('tryon selection validates per-tryon fit adjustments and applies them to a copy', async () => {
  const upload = (subcategory: string) => ({ dataUrl: 'data:image/jpeg;base64,AAAA', subcategory });
  const parsed = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['topTee'],
    fitAdjustments: [{ source: 'builtin', id: 'topTee', fit: 2, length: -1, sleeve: 1 }],
  });
  assert.deepEqual(parsed.fitAdjustments, [{ source: 'builtin', id: 'topTee', fit: 2, length: -1, sleeve: 1 }]);

  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('sneakers'),
      fitAdjustments: [{ source: 'upload', fit: 1 }],
    }),
    /只有上装/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['bottomJeans'],
      fitAdjustments: [{ source: 'builtin', id: 'bottomJeans', sleeve: 1 }],
    }),
    /不支持/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      fitAdjustments: [{ source: 'builtin', id: 'topTee', fit: 3 }],
    }),
    /范围内/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      fitAdjustments: [{ source: 'builtin', id: 'topTee', fit: 0 }],
    }),
    /至少一项非零/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      fitAdjustments: [
        { source: 'builtin', id: 'topTee', fit: 1 },
        { source: 'builtin', id: 'topTee', length: 1 },
      ],
    }),
    /只能设置一组/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      fitAdjustments: [{ source: 'builtin', id: 'dress', fit: 1 }],
    }),
    /不在本次选择中/,
  );

  // 内置样图没有版型属性锚点：调整以相对指令透传，不改属性。
  const builtin = await buildTryonCase(parsed, ASSETS);
  const builtinTop = builtin.testCase.garmentImages[0]!;
  assert.equal(builtinTop.garmentAttributes, undefined);
  assert.deepEqual(builtinTop.fitAdjustmentOverrides, { fit: 2, length: -1, sleeve: 1 });
  assert.match(builtinTop.label ?? '', /更宽松（两档）/);

  // 衣柜条目有锚点：只改本次用例副本，蓝图/提示词读到的属性同步变化，衣柜原数据不动。
  const dir = mkdtempSync(join(ROOT, '.tmp-fit-adjust-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-fit-adjust-uploads-'));
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    const storedAttributes = {
      fit: 'regular',
      silhouette: 'fitted',
      hemLandmark: 'hip',
      hemShape: 'high-low',
      backHemLandmark: 'upper-thigh',
      sleeveLength: 'long',
      cuffLandmark: 'wrist',
    };
    writeFileSync(join(dir, 'items.json'), JSON.stringify([{
      id: 'wd-dress',
      category: 'dresses',
      subcategory: 'dress',
      garmentAttributes: storedAttributes,
      images: { front: `${basename(dir)}/front.jpg` },
      createdAt: '2026-01-01T00:00:00.000Z',
    }]), 'utf8');
    const store = new WardrobeStore(dir);
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-dress'],
      fitAdjustments: [{ source: 'wardrobe', id: 'wd-dress', fit: 1, length: 1, sleeve: -1 }],
    }, store);
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    const top = built.testCase.garmentImages[0]!;
    assert.deepEqual(top.garmentAttributes, {
      fit: 'loose',
      hemLandmark: 'upper-thigh',
      hemShape: 'high-low',
      backHemLandmark: 'knee',
      sleeveLength: 'three-quarter',
    });
    assert.equal(top.fitAdjustmentOverrides, undefined);
    assert.match(top.label ?? '', /更宽松.*下摆加长.*袖长缩短/);
    assert.deepEqual(store.get('wd-dress')?.garmentAttributes, storedAttributes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('tryon selection validates per-tryon bag carry styles', async () => {
  const upload = (subcategory: string) => ({ dataUrl: 'data:image/jpeg;base64,AAAA', subcategory });
  const styles = ['shoulder', 'crossbody', 'handheld', 'backpack', 'forearm', 'clutch', 'wrist', 'front'];
  for (const style of styles) {
    const parsed = parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('handbag'),
      bagCarry: [{ source: 'upload', style }],
    });
    assert.deepEqual(parsed.bagCarry, [{ source: 'upload', style }]);
  }
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('tshirt'),
      bagCarry: [{ source: 'upload', style: 'crossbody' }],
    }),
    /只有包包/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('handbag'),
      bagCarry: [{ source: 'upload', style: 'unknown' }],
    }),
    /携带方式不合法/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      bagCarry: [{ source: 'upload', style: 'crossbody' }],
    }),
    /不在本次选择中/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('handbag'),
      bagCarry: [
        { source: 'upload', style: 'crossbody' },
        { source: 'upload', style: 'handheld' },
      ],
    }),
    /只能设置一种/,
  );

  let uploadFile: string | undefined;
  try {
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { dataUrl: await jpegDataUrl(), filename: 'bag.png', subcategory: 'handbag' },
      bagCarry: [{ source: 'upload', style: 'crossbody' }],
    });
    const built = await buildTryonCase(selection, ASSETS);
    uploadFile = built.uploadFile;
    const bag = built.testCase.garmentImages.find((garment) => garment.categories.includes('bags'));
    assert.equal(bag?.carryStyle, 'crossbody');
    assert.match(bag?.label ?? '', /斜挎/);
  } finally {
    if (uploadFile) rmSync(uploadFile, { force: true });
  }
});

test('tryon selection validates per-tryon scarf and tie wear styles', async () => {
  const upload = (subcategory: string) => ({ dataUrl: 'data:image/jpeg;base64,AAAA', subcategory });

  // 上传的围巾 / 披肩：四种穿法都通过，shawl 细分不做限制。
  for (const style of ['draped', 'looped', 'knotted', 'shawl']) {
    for (const subcategory of ['scarf', 'shawl']) {
      const parsed = parseTryonSelection({
        personId: 'modelFemale',
        upload: upload(subcategory),
        scarfWear: [{ source: 'upload', style }],
      });
      assert.deepEqual(parsed.scarfWear, [{ source: 'upload', style }]);
    }
  }
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('tshirt'),
      scarfWear: [{ source: 'upload', style: 'looped' }],
    }),
    /只有围巾/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('scarf'),
      scarfWear: [{ source: 'upload', style: 'unknown' }],
    }),
    /围巾穿着方式不合法/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      scarfWear: [{ source: 'upload', style: 'looped' }],
    }),
    /不在本次选择中/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('scarf'),
      scarfWear: [
        { source: 'upload', style: 'looped' },
        { source: 'upload', style: 'knotted' },
      ],
    }),
    /只能设置一种/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('scarf'),
      scarfWear: [{ source: 'nope', style: 'looped' }],
    }),
    /来源不合法/,
  );

  // 领带：标准 / 松垮两种系法。
  for (const style of ['classic', 'loose']) {
    const parsed = parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('tie'),
      tieWear: [{ source: 'upload', style }],
    });
    assert.deepEqual(parsed.tieWear, [{ source: 'upload', style }]);
  }
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('tshirt'),
      tieWear: [{ source: 'upload', style: 'loose' }],
    }),
    /只有领带/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('tie'),
      tieWear: [{ source: 'upload', style: 'unknown' }],
    }),
    /领带穿着方式不合法/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      tieWear: [{ source: 'upload', style: 'loose' }],
    }),
    /不在本次选择中/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      upload: upload('tie'),
      tieWear: [
        { source: 'upload', style: 'loose' },
        { source: 'upload', style: 'classic' },
      ],
    }),
    /只能设置一种/,
  );

  // 衣柜围巾 + 领带：穿法挂到用例上，不改 garmentAttributes，detail 带尺寸短语。
  const dir = mkdtempSync(join(ROOT, '.tmp-scarf-wear-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-scarf-wear-uploads-'));
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    writeFileSync(join(dir, 'items.json'), JSON.stringify([
      {
        id: 'wd-scarf',
        category: 'scarves',
        subcategory: 'scarf',
        garmentAttributes: { scarfLength: 'knee', scarfWidth: 'wide' },
        images: { front: `${basename(dir)}/front.jpg` },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'wd-tie',
        category: 'ties',
        subcategory: 'tie',
        garmentAttributes: { tieWidth: 'skinny', tieLength: 'long' },
        images: { front: `${basename(dir)}/front.jpg` },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]), 'utf8');
    const store = new WardrobeStore(dir);
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      wardrobeIds: ['wd-scarf', 'wd-tie'],
      scarfWear: [{ source: 'wardrobe', id: 'wd-scarf', style: 'looped' }],
      tieWear: [{ source: 'wardrobe', id: 'wd-tie', style: 'loose' }],
    }, store);
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    const scarf = built.testCase.garmentImages.find((garment) => garment.categories.includes('scarves'));
    assert.equal(scarf?.scarfWear, 'looped');
    assert.deepEqual(scarf?.garmentAttributes, { scarfLength: 'knee', scarfWidth: 'wide' });
    assert.match(scarf?.label ?? '', /绕颈一圈/);
    assert.match(scarf?.detail ?? '', /ends reach the knee, wide width/);
    const tie = built.testCase.garmentImages.find((garment) => garment.categories.includes('ties'));
    assert.equal(tie?.tieWear, 'loose');
    assert.deepEqual(tie?.garmentAttributes, { tieWidth: 'skinny', tieLength: 'long' });
    assert.match(tie?.label ?? '', /松开领口/);
    assert.match(tie?.detail ?? '', /skinny width, tip ends below the waistband/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }

  // 上传围巾的用例也挂上穿法。
  let uploadFile: string | undefined;
  try {
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { dataUrl: await jpegDataUrl(), filename: 'scarf.png', subcategory: 'scarf' },
      scarfWear: [{ source: 'upload', style: 'knotted' }],
    });
    const built = await buildTryonCase(selection, ASSETS);
    uploadFile = built.uploadFile;
    const scarf = built.testCase.garmentImages.find((garment) => garment.categories.includes('scarves'));
    assert.equal(scarf?.scarfWear, 'knotted');
    assert.match(scarf?.label ?? '', /颈前打结/);
  } finally {
    if (uploadFile) rmSync(uploadFile, { force: true });
  }
});

test('tryon selection validates and applies per-tryon upper layer assignments', async () => {
  const dir = mkdtempSync(join(ROOT, '.tmp-tryon-layers-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-tryon-layers-uploads-'));
  let uploadFile: string | undefined;
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    writeFileSync(join(dir, 'items.json'), JSON.stringify([
      {
        id: 'wd-cardigan',
        name: '米色开衫',
        category: 'tops',
        subcategory: 'knit',
        color: '米色',
        garmentAttributes: { layer: 0, layers: [1, 2], fit: 'loose' },
        images: { front: `${basename(dir)}/front.jpg` },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'wd-fixed-top',
        name: '白色衬衫',
        category: 'tops',
        subcategory: 'shirt',
        color: '白色',
        garmentAttributes: { layer: 0 },
        images: { front: `${basename(dir)}/front.jpg` },
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    ]), 'utf8');
    const store = new WardrobeStore(dir);

    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      wardrobeIds: ['wd-cardigan'],
      upload: { dataUrl: await jpegDataUrl(), filename: 'coat.png', subcategory: 'outerwear' },
      layerAssignments: [
        { source: 'builtin', id: 'topTee', layer: 0 },
        { source: 'wardrobe', id: 'wd-cardigan', layer: 1 },
        { source: 'upload', layer: 2 },
      ],
    }, store);
    assert.deepEqual(selection.layerAssignments, [
      { source: 'builtin', id: 'topTee', layer: 0 },
      { source: 'wardrobe', id: 'wd-cardigan', layer: 1 },
      { source: 'upload', layer: 2 },
    ]);
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    uploadFile = built.uploadFile;
    assert.equal(built.testCase.garmentImages.length, 3);
    assert.equal(built.testCase.garmentImages[0]!.asset, 'topTee');
    assert.match(String(built.testCase.garmentImages[1]!.asset), /-wd-wd-cardigan$/);
    assert.match(String(built.testCase.garmentImages[2]!.asset), /-upload$/);
    // 本次层次不写回衣柜属性。
    assert.deepEqual(store.get('wd-cardigan')!.garmentAttributes, {
      layer: 0,
      layers: [1, 2],
      fit: 'loose',
    });

    // 明确层次会重排上装输入顺序（只重排上装原位置）。
    const reordered = parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-cardigan', 'wd-fixed-top'],
      layerAssignments: [
        { source: 'wardrobe', id: 'wd-fixed-top', layer: 0 },
        { source: 'wardrobe', id: 'wd-cardigan', layer: 2 },
      ],
    }, store);
    const reorderedBuilt = await buildTryonCase(reordered, ASSETS, store, undefined, uploadsDir);
    assert.match(String(reorderedBuilt.testCase.garmentImages[0]!.asset), /-wd-wd-fixed-top$/);
    assert.match(String(reorderedBuilt.testCase.garmentImages[1]!.asset), /-wd-wd-cardigan$/);

    // 旧客户端不传时按可穿层次自动求解。
    const fallback = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      wardrobeIds: ['wd-cardigan'],
      upload: { dataUrl: await jpegDataUrl(), subcategory: 'outerwear' },
    }, store);
    assert.deepEqual(fallback.layerAssignments, [
      { source: 'builtin', id: 'topTee', layer: 0 },
      { source: 'wardrobe', id: 'wd-cardigan', layer: 1 },
      { source: 'upload', layer: 2 },
    ]);

    // 越界层次、漏项、重复层、重复单品、非上装、未选中、非法值都拒绝。
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        wardrobeIds: ['wd-cardigan'],
        layerAssignments: [
          { source: 'builtin', id: 'topTee', layer: 1 },
          { source: 'wardrobe', id: 'wd-cardigan', layer: 2 },
        ],
      }, store),
      /不能穿在所选层次/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        wardrobeIds: ['wd-cardigan'],
        layerAssignments: [{ source: 'builtin', id: 'topTee', layer: 0 }],
      }, store),
      /都需要指定/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        wardrobeIds: ['wd-fixed-top'],
        layerAssignments: [
          { source: 'builtin', id: 'topTee', layer: 0 },
          { source: 'wardrobe', id: 'wd-fixed-top', layer: 0 },
        ],
      }, store),
      /同一穿着层次/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: ['wd-cardigan'],
        layerAssignments: [
          { source: 'wardrobe', id: 'wd-cardigan', layer: 1 },
          { source: 'wardrobe', id: 'wd-cardigan', layer: 2 },
        ],
      }, store),
      /同一件上装/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['bottomJeans'],
        layerAssignments: [{ source: 'builtin', id: 'bottomJeans', layer: 0 }],
      }, store),
      /只有上装或外套/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        layerAssignments: [
          { source: 'builtin', id: 'topTee', layer: 0 },
          { source: 'wardrobe', id: 'wd-cardigan', layer: 1 },
        ],
      }, store),
      /不在本次选择中/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: ['topTee'],
        layerAssignments: [{ source: 'builtin', id: 'topTee', layer: 3 }],
      }, store),
      /层次不合法/,
    );
  } finally {
    if (uploadFile) rmSync(uploadFile, { force: true });
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('tryon selection caps at nine garments including uploads', () => {
  const upload = { dataUrl: 'data:image/jpeg;base64,AAAA', subcategory: 'tshirt' };
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-cap-'));
  try {
    const wardrobeItems = Array.from({ length: 7 }, (_, index) => ({
      id: `wd-cap-${index + 1}`,
      category: 'tops',
      subcategory: 'tshirt',
      images: { front: 'wardrobe/images/cap/front.jpg' },
      createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
    }));
    writeFileSync(join(dir, 'items.json'), JSON.stringify(wardrobeItems), 'utf8');
    const store = new WardrobeStore(dir);
    const base = ['topTee', 'bottomJeans', 'outfitTopBottomShoes'];
    // 3 内置 + 5 衣柜 + 1 上传 = 9 件：允许。
    const ok = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: base,
      wardrobeIds: wardrobeItems.slice(0, 5).map((item) => item.id),
      upload,
    }, store);
    assert.equal(ok.wardrobeIds.length, 5);
    // 再多选超过 9 件：拒绝。
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        garmentIds: base,
        wardrobeIds: wardrobeItems.map((item) => item.id),
        upload,
      }, store),
      /最多/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { dataUrl: 'data:image/jpeg;base64,AAAA', subcategory: 'dress' },
    }),
    /连衣裙/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: [],
      upload: { dataUrl: 'data:image/jpeg;base64,AAAA', subcategory: 'unknown' },
    }),
    /品类/,
  );
  const ok = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['topTee', 'bottomJeans'],
    upload,
  });
  assert.ok(ok.upload);
  assert.equal(ok.upload?.subcategory, 'tshirt');
});

test('nine garments still include the identity reference for a generated pose', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-nine-identity-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-nine-identity-uploads-'));
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    const wardrobeItems = Array.from({ length: 6 }, (_, index) => ({
      id: `wd-nine-${index + 1}`,
      category: 'tops',
      subcategory: 'tshirt',
      images: { front: join(dir, 'front.jpg') },
      createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
    }));
    writeFileSync(join(dir, 'items.json'), JSON.stringify(wardrobeItems), 'utf8');
    const store = new WardrobeStore(dir);
    const models = new ModelStore();
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      poseId: 'side-45',
      garmentIds: ['topTee', 'bottomJeans', 'outfitTopBottomShoes'],
      wardrobeIds: wardrobeItems.map((item) => item.id),
    }, store, models);
    const built = await buildTryonCase(selection, ASSETS, store, models, uploadsDir);
    assert.equal(built.testCase.garmentImages.length, 9);
    // 身份原图不占 9 件单品名额：选满 9 件仍附上原始全身照。
    assert.ok(built.testCase.identityReference);
    const identity = built.assets[String(built.testCase.identityReference)];
    assert.match(identity?.note ?? '', /原始全身照/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('upload data URLs accept images and reject anything else', () => {
  const good = decodeUploadDataUrl('data:image/png;base64,iVBORw0KGgo=');
  assert.ok(good.length > 0);
  assert.throws(() => decodeUploadDataUrl('data:text/plain;base64,AAAA'), /JPEG/);
  assert.throws(() => decodeUploadDataUrl('data:image/jpeg;base64,%%%%'), /JPEG/);
  assert.throws(() => decodeUploadDataUrl('not-a-data-url'), /JPEG/);

  const huge = `data:image/jpeg;base64,${Buffer.alloc(10 * 1024 * 1024 + 8).toString('base64')}`;
  assert.throws(() => decodeUploadDataUrl(huge), /10MB/);
});

test('uploaded images are normalized to JPEG', async () => {
  const png = await sharp({ create: { width: 3000, height: 1000, channels: 4, background: '#00ff00' } }).png().toBuffer();
  const jpeg = await normalizeUploadImage(png);
  const meta = await sharp(jpeg).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 2048);
  assert.equal(meta.height, 683);
  await assert.rejects(normalizeUploadImage(Buffer.from('not an image')), /不是可识别的图片/);
});

test('generated result images keep up to 4096 edge instead of being shrunk to 2048', async () => {
  const tall = await sharp({ create: { width: 1200, height: 3000, channels: 3, background: '#445566' } })
    .jpeg()
    .toBuffer();
  const kept = await normalizeResultImage(tall);
  const keptMeta = await sharp(kept).metadata();
  assert.equal(keptMeta.format, 'jpeg');
  assert.equal(keptMeta.width, 1200);
  assert.equal(keptMeta.height, 3000);

  const upload = await normalizeUploadImage(tall);
  const uploadMeta = await sharp(upload).metadata();
  assert.equal(uploadMeta.width, 819);
  assert.equal(uploadMeta.height, 2048);

  const huge = await sharp({ create: { width: 3000, height: 6000, channels: 4, background: '#00ff00' } })
    .png()
    .toBuffer();
  const clampedMeta = await sharp(await normalizeResultImage(huge)).metadata();
  assert.equal(clampedMeta.format, 'jpeg');
  assert.equal(clampedMeta.width, 2048);
  assert.equal(clampedMeta.height, 4096);
});

test('tryon selection accepts an explicit image size and buildTryonCase writes it into case options', async () => {
  const parsed = parseTryonSelection({
    personId: 'modelFemale',
    garmentIds: ['topTee'],
    imageSize: { resolution: '4K', aspectRatio: '9:16' },
  });
  assert.deepEqual(parsed.imageSize, { resolution: '4K', aspectRatio: '9:16' });
  const built = await buildTryonCase(parsed, ASSETS);
  assert.equal(built.testCase.options?.relayResolution, '4K');
  assert.equal(built.testCase.options?.relayAspectRatio, '9:16');

  const defaultBuilt = await buildTryonCase(
    parseTryonSelection({ personId: 'modelFemale', garmentIds: ['topTee'] }),
    ASSETS,
  );
  assert.equal(defaultBuilt.testCase.options?.relayResolution, '2K');
  assert.equal(defaultBuilt.testCase.options?.relayAspectRatio, '2:3');

  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      imageSize: { resolution: '8K', aspectRatio: '2:3' },
    }),
    /分辨率只允许/,
  );
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      imageSize: { resolution: '2K', aspectRatio: '7:5' },
    }),
    /不支持的画幅/,
  );
});

test('tryon case is built as a relay case with the right categories', async () => {
  let uploadFile: string | undefined;
  try {
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { dataUrl: await jpegDataUrl(), filename: 'coat.png', subcategory: 'jeans' },
    });
    const built = await buildTryonCase(selection, ASSETS);
    uploadFile = built.uploadFile;
    assert.equal(built.testCase.provider, 'relay');
    assert.equal(built.testCase.mode, 'outfit');
    assert.equal(built.testCase.person, 'modelFemale');
    assert.equal(built.testCase.options?.relayAspectRatio, '2:3');
    assert.equal(built.testCase.options?.relayResolution, '2K');
    assert.deepEqual(built.testCase.garmentImages.map((garment) => garment.categories), [['tops'], ['bottoms']]);
    assert.ok(built.uploadFile);
    assert.match(built.assets[built.testCase.garmentImages[1]!.asset as string]?.file ?? '', /^runs\/uploads\/.+\.jpg$/);
    // 内置 T 恤和上传的牛仔裤都应带英文描述，供提示词使用。
    assert.match(built.testCase.garmentImages[0]!.detail ?? '', /T-shirt/);
    assert.match(built.testCase.garmentImages[1]!.detail ?? '', /jeans/);
  } finally {
    if (uploadFile) rmSync(uploadFile, { force: true });
  }
});

test('preview server edits wardrobe items with cache-busted images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-edit-'));
  const store = new WardrobeStore(dir);
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const front = await jpegDataUrl('#ff0000');
    const back = await jpegDataUrl('#00ff00');
    const created = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      brand: 'UNIQLO',
      model: '455359',
      color: '黑色',
      notes: '纯棉',
      images: { front, back, details: [front, back] },
    });
    assert.equal(created.status, 200);
    const id = created.json.item.id;
    assert.equal(created.json.item.updatedAt, undefined);
    assert.ok(!created.json.item.images.front.includes('?v='));
    const oldFrontRes = await jsonRequest(port, 'GET', created.json.item.images.front);
    assert.equal(oldFrontRes.status, 200);
    assert.equal(typeof oldFrontRes.json, 'string');

    const missing = await jsonRequest(port, 'PUT', '/api/wardrobe/wd-missing', { subcategory: 'tshirt' });
    assert.equal(missing.status, 404);
    const traversal = await jsonRequest(port, 'PUT', '/api/wardrobe/..%2Fitems.json', { subcategory: 'tshirt' });
    assert.equal(traversal.status, 404);
    const extraPath = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}/extra`, { subcategory: 'tshirt' });
    assert.equal(extraPath.status, 404);
    // 刷新恢复选择时按 id 补拉第一页之外的衣柜条目。
    const fetched = await jsonRequest(port, 'GET', `/api/wardrobe/${id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.item.id, id);
    assert.equal(fetched.json.item.subcategory, 'tshirt');
    assert.equal((await jsonRequest(port, 'GET', '/api/wardrobe/wd-missing')).status, 404);
    assert.equal((await jsonRequest(port, 'GET', '/api/wardrobe/..%2Fitems.json')).status, 404);

    const badBody = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'tshirt',
      images: null,
    });
    assert.equal(badBody.status, 400);
    assert.match(badBody.json.error, /images 必须是对象/);
    const badSlot = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'tshirt',
      images: { 'detail-5': front },
    });
    assert.equal(badSlot.status, 400);
    assert.match(badSlot.json.error, /未知的图片槽位/);
    const removeFront = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'tshirt',
      images: { front: null },
    });
    assert.equal(removeFront.status, 400);
    assert.match(removeFront.json.error, /正面图不能删除/);
    const badImage = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'tshirt',
      images: { back: 'not-a-data-url' },
    });
    assert.equal(badImage.status, 400);
    assert.match(badImage.json.error, /背面图/);
    const badLink = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'tshirt',
      link: 'javascript:alert(1)',
    });
    assert.equal(badLink.status, 400);
    // 以上失败请求都不应改变条目。
    assert.equal(store.get(id)?.subcategory, 'tshirt');
    assert.equal(store.get(id)?.updatedAt, undefined);
    assert.ok(store.get(id)?.images.back);

    const newFront = await jpegDataUrl('#0000ff');
    const newDetail2 = await jpegDataUrl('#ffff00');
    const newDetail4 = await jpegDataUrl('#00ffff');
    const updated = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'dress',
      brand: 'ZARA',
      model: '',
      color: '藏青',
      link: 'https://example.com/item',
      notes: '',
      images: { front: newFront, back: null, 'detail-2': newDetail2, 'detail-4': newDetail4 },
    });
    assert.equal(updated.status, 200);
    const item = updated.json.item;
    assert.equal(item.id, id);
    assert.equal(item.category, 'dresses');
    assert.equal(item.subcategory, 'dress');
    assert.equal(item.subcategoryName, '连衣裙');
    assert.equal(item.brand, 'ZARA');
    assert.equal(item.model, undefined);
    assert.equal(item.color, '藏青');
    assert.equal(item.link, 'https://example.com/item');
    assert.equal(item.notes, undefined);
    assert.equal(item.name, 'ZARA');
    assert.equal(typeof item.updatedAt, 'string');
    const version = `?v=${encodeURIComponent(item.updatedAt)}`;
    assert.equal(item.images.front, `/media/wardrobe/${id}/front${version}`);
    assert.equal(item.images.back, undefined);
    assert.equal(item.images['detail-1'], `/media/wardrobe/${id}/detail-1${version}`);
    assert.equal(item.images['detail-2'], `/media/wardrobe/${id}/detail-2${version}`);
    assert.equal(item.images['detail-4'], `/media/wardrobe/${id}/detail-4${version}`);

    // 新 URL 能拿到替换后的图片；被移除的背面 404；新细节 4 存在。
    const newFrontRes = await jsonRequest(port, 'GET', item.images.front);
    assert.equal(newFrontRes.status, 200);
    assert.notDeepEqual(newFrontRes.json, oldFrontRes.json);
    assert.equal((await jsonRequest(port, 'GET', `/media/wardrobe/${id}/back`)).status, 404);
    assert.equal((await jsonRequest(port, 'GET', item.images['detail-4'])).status, 200);
    assert.equal((await jsonRequest(port, 'GET', item.images['detail-3'] ?? `/media/wardrobe/${id}/detail-3`)).status, 404);
    // 静态服务忽略查询参数，旧地址仍返回最新文件而不是旧字节。
    assert.notDeepEqual((await jsonRequest(port, 'GET', `/media/wardrobe/${id}/front`)).json, oldFrontRes.json);

    const persisted = new WardrobeStore(dir).get(id);
    assert.equal(persisted?.category, 'dresses');
    assert.equal(persisted?.brand, 'ZARA');
    assert.equal(persisted?.updatedAt, item.updatedAt);
    assert.equal(persisted?.images.back, undefined);

    // 只改文字不传 images：图片槽位保持不变，updatedAt 继续递增。
    const renamed = await jsonRequest(port, 'PUT', `/api/wardrobe/${id}`, {
      subcategory: 'dress',
      brand: 'H&M',
      color: '藏青',
      link: 'https://example.com/item',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.item.brand, 'H&M');
    assert.equal(renamed.json.item.name, 'H&M');
    assert.ok(Date.parse(renamed.json.item.updatedAt) > Date.parse(item.updatedAt));
    const renamedVersion = `?v=${encodeURIComponent(renamed.json.item.updatedAt)}`;
    assert.equal(renamed.json.item.images.front, `/media/wardrobe/${id}/front${renamedVersion}`);
    assert.equal(renamed.json.item.images['detail-4'], `/media/wardrobe/${id}/detail-4${renamedVersion}`);
    assert.equal(renamed.json.item.images.back, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server batch-deletes wardrobe items idempotently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-batch-'));
  const store = new WardrobeStore(dir);
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const front = await jpegDataUrl('#112233');
    const a = (await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      brand: 'A',
      images: { front },
    })).json.item;
    const b = (await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'jeans',
      brand: 'B',
      images: { front },
    })).json.item;
    const c = (await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'shoes',
      brand: 'C',
      images: { front },
    })).json.item;

    const notArray = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', { ids: 'x' });
    assert.equal(notArray.status, 400);
    const empty = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', { ids: [] });
    assert.equal(empty.status, 400);
    assert.match(empty.json.error, /请选择/);
    const blank = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', { ids: ['  '] });
    assert.equal(blank.status, 400);
    const nonString = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', { ids: [1] });
    assert.equal(nonString.status, 400);
    const tooMany = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', {
      ids: Array.from({ length: 501 }, (_, index) => `wd-${index}`),
    });
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.json.error, /500/);
    assert.equal(store.list().length, 3);

    const first = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', {
      ids: [b.id, 'wd-missing', b.id, a.id],
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, {
      deleted: [b.id, a.id],
      missing: ['wd-missing'],
      counts: { permanent: 1, temporary: 0 },
    });
    assert.deepEqual(store.list().map((item) => item.id), [c.id]);
    assert.equal((await jsonRequest(port, 'GET', a.images.front)).status, 404);
    assert.equal((await jsonRequest(port, 'GET', b.images.front)).status, 404);
    assert.equal((await jsonRequest(port, 'GET', c.images.front)).status, 200);
    assert.equal(existsSync(join(dir, 'images', a.id)), false);
    assert.equal(existsSync(join(dir, 'images', b.id)), false);
    assert.equal(existsSync(join(dir, 'images', c.id)), true);
    assert.equal(new WardrobeStore(dir).list().length, 1);

    // 重试同一批 id 幂等。
    const retry = await jsonRequest(port, 'POST', '/api/wardrobe/batch-delete', { ids: [a.id, b.id] });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.json, {
      deleted: [],
      missing: [a.id, b.id],
      counts: { permanent: 1, temporary: 0 },
    });
    assert.deepEqual(new WardrobeStore(dir).list().map((item) => item.id), [c.id]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server imports, lists and deletes wardrobe items', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-'));
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: new WardrobeStore(dir),
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const front = await jpegDataUrl();
    const back = await jpegDataUrl();
    const missingFront = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      images: { back },
    });
    assert.equal(missingFront.status, 400);
    assert.match(missingFront.json.error, /正面/);

    const tooManyDetails = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      images: { front, back, details: [front, front, front, front, front] },
    });
    assert.equal(tooManyDetails.status, 400);
    assert.match(tooManyDetails.json.error, /细节图最多/);

    const badLink = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      link: 'javascript:alert(1)',
      images: { front, back },
    });
    assert.equal(badLink.status, 400);
    assert.match(badLink.json.error, /http/);

    const created = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      brand: 'UNIQLO',
      model: '455359',
      color: 'black',
      notes: '纯棉',
      images: { front, back, details: [front] },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.item.brand, 'UNIQLO');
    assert.equal(created.json.item.name, 'UNIQLO 455359');
    assert.equal(created.json.item.category, 'tops');
    assert.ok(created.json.item.images.front);

    const list = await jsonRequest(port, 'GET', '/api/wardrobe');
    assert.equal(list.status, 200);
    assert.equal(list.json.items.length, 1);
    assert.equal(list.json.matched, 1);
    assert.equal(list.json.hasMore, false);
    assert.deepEqual(list.json.colors, ['black']);

    const image = await jsonRequest(port, 'GET', created.json.item.images.front);
    assert.equal(image.status, 200);
    const frontUrl = created.json.item.images.front;
    const wardrobeThumb = await fetch(
      `http://${WEB_HOST}:${port}${frontUrl}${frontUrl.includes('?') ? '&' : '?'}w=320`,
    );
    assert.equal(wardrobeThumb.status, 200);
    assert.equal(wardrobeThumb.headers.get('content-type'), 'image/jpeg');
    assert.equal(wardrobeThumb.headers.get('cache-control'), 'private, max-age=2592000, immutable');
    const badSlot = await jsonRequest(port, 'GET', `/media/wardrobe/${created.json.item.id}/..%2Fitems.json`);
    assert.equal(badSlot.status, 404);

    // 只传正面图也能导入，条目不登记背面图、背面媒体路由 404。
    const frontOnly = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'shoes',
      images: { front },
    });
    assert.equal(frontOnly.status, 200);
    assert.equal(frontOnly.json.item.images.front !== undefined, true);
    assert.equal(frontOnly.json.item.images.back, undefined);
    assert.equal((await jsonRequest(port, 'GET', frontOnly.json.item.images.front)).status, 200);
    assert.equal((await jsonRequest(port, 'GET', `/media/wardrobe/${frontOnly.json.item.id}/back`)).status, 404);
    assert.equal((await jsonRequest(port, 'DELETE', `/api/wardrobe/${frontOnly.json.item.id}`)).status, 200);

    const id = created.json.item.id;
    const removed = await jsonRequest(port, 'DELETE', `/api/wardrobe/${id}`);
    assert.equal(removed.status, 200);
    assert.equal((await jsonRequest(port, 'GET', '/api/wardrobe')).json.items.length, 0);
    assert.equal((await jsonRequest(port, 'GET', created.json.item.images.front)).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server filters and paginates wardrobe on the server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-page-'));
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: new WardrobeStore(dir),
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const front = await jpegDataUrl();
    const add = (subcategory: string, brand: string, color: string) =>
      jsonRequest(port, 'POST', '/api/wardrobe', { subcategory, brand, color, images: { front } });
    assert.equal((await add('tshirt', 'UNIQLO', '黑色')).status, 200);
    assert.equal((await add('jeans', 'Levi', '蓝色')).status, 200);
    assert.equal((await add('tshirt', 'Nike', '白色')).status, 200);

    const all = await jsonRequest(port, 'GET', '/api/wardrobe?limit=2');
    assert.equal(all.json.items.length, 2);
    assert.equal(all.json.matched, 3);
    assert.equal(all.json.hasMore, true);

    const bottoms = await jsonRequest(port, 'GET', '/api/wardrobe?category=bottoms');
    assert.equal(bottoms.json.items.length, 1);
    assert.equal(bottoms.json.items[0].brand, 'Levi');
    assert.equal(bottoms.json.matched, 1);

    const nike = await jsonRequest(port, 'GET', '/api/wardrobe?q=nike');
    assert.equal(nike.json.items.length, 1);
    assert.equal(nike.json.items[0].brand, 'Nike');

    const last = all.json.items[all.json.items.length - 1];
    const page2 = await jsonRequest(
      port,
      'GET',
      `/api/wardrobe?limit=2&beforeCreatedAt=${encodeURIComponent(last.createdAt)}&beforeId=${encodeURIComponent(last.id)}`,
    );
    assert.equal(page2.json.items.length, 1);
    assert.equal(page2.json.hasMore, false);
    assert.equal(new Set([...all.json.items, ...page2.json.items].map((item: { id: string }) => item.id)).size, 3);
    assert.equal((await add('cap', 'NewEra', '黑色')).status, 200);
    assert.equal((await add('necklace', 'APM', '银色')).status, 200);

    // 配饰按大类筛选：帽子单组、首饰组含项链（category=necklaces）。
    const hats = await jsonRequest(port, 'GET', '/api/wardrobe?category=hats');
    assert.equal(hats.json.matched, 1);
    assert.equal(hats.json.items[0].brand, 'NewEra');
    const jewelry = await jsonRequest(port, 'GET', '/api/wardrobe?category=jewelry');
    assert.equal(jewelry.json.matched, 1);
    assert.equal(jewelry.json.items[0].brand, 'APM');

    // 细分品类筛选：单独用、与大类和关键词组合、按细分翻页。
    assert.equal((await add('shirt', 'Zara', '白色')).status, 200);
    assert.equal((await add('sneakers', 'Adidas', '白色')).status, 200);
    assert.equal((await add('shoes', 'Clarks', '棕色')).status, 200);
    const teesOnly = await jsonRequest(port, 'GET', '/api/wardrobe?subcategory=tshirt');
    assert.equal(teesOnly.json.matched, 2);
    assert.ok(teesOnly.json.items.every((item: { subcategory: string }) => item.subcategory === 'tshirt'));
    const topsTees = await jsonRequest(port, 'GET', '/api/wardrobe?category=tops&subcategory=tshirt');
    assert.equal(topsTees.json.matched, 2);
    assert.deepEqual(topsTees.json.items.map((item: { brand: string }) => item.brand), ['Nike', 'UNIQLO']);
    const nikeTee = await jsonRequest(port, 'GET', '/api/wardrobe?subcategory=tshirt&q=nike');
    assert.equal(nikeTee.json.matched, 1);
    assert.equal(nikeTee.json.items[0].brand, 'Nike');
    // shoes 既是鞋大类也是「其他鞋」细分：按大类命中整组，按细分只命中其他鞋。
    const allShoes = await jsonRequest(port, 'GET', '/api/wardrobe?category=shoes');
    assert.equal(allShoes.json.matched, 2);
    const otherShoes = await jsonRequest(port, 'GET', '/api/wardrobe?subcategory=shoes');
    assert.equal(otherShoes.json.matched, 1);
    assert.equal(otherShoes.json.items[0].brand, 'Clarks');
    const shoesOtherShoes = await jsonRequest(port, 'GET', '/api/wardrobe?category=shoes&subcategory=shoes');
    assert.equal(shoesOtherShoes.json.matched, 1);
    assert.equal(shoesOtherShoes.json.items[0].brand, 'Clarks');
    // 合法但不配套的组合返回 200 空结果。
    const mismatch = await jsonRequest(port, 'GET', '/api/wardrobe?category=tops&subcategory=jeans');
    assert.equal(mismatch.status, 200);
    assert.equal(mismatch.json.matched, 0);
    assert.deepEqual(mismatch.json.items, []);
    const teePage1 = await jsonRequest(port, 'GET', '/api/wardrobe?subcategory=tshirt&limit=1');
    assert.equal(teePage1.json.matched, 2);
    assert.equal(teePage1.json.hasMore, true);
    const teeLast = teePage1.json.items[0];
    const teePage2 = await jsonRequest(
      port,
      'GET',
      `/api/wardrobe?subcategory=tshirt&limit=1&beforeCreatedAt=${encodeURIComponent(teeLast.createdAt)}&beforeId=${encodeURIComponent(teeLast.id)}`,
    );
    assert.equal(teePage2.json.matched, 2);
    assert.equal(teePage2.json.hasMore, false);
    assert.notEqual(teePage2.json.items[0].id, teeLast.id);

    for (const query of [
      'limit=0',
      'limit=101',
      'limit=abc',
      'category=nope',
      'beforeCreatedAt=x',
      'subcategory=nope',
      'subcategory=hats',
      'subcategory=all',
    ]) {
      const bad = await jsonRequest(port, 'GET', `/api/wardrobe?${query}`);
      assert.equal(bad.status, 400, query);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tryon selection reports every missing or expired wardrobe id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-missing-'));
  try {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = new WardrobeStore(dir, undefined, () => new Date(nowMs));
    const temporary = await store.add({ subcategory: 'tshirt' }, { front: await tinyJpeg() }, 'temporary');
    nowMs = Date.parse('2026-01-08T00:00:00.000Z');
    assert.throws(
      () =>
        parseTryonSelection(
          { personId: 'modelFemale', wardrobeIds: [temporary.id, 'wd-missing'] },
          store,
        ),
      (error: unknown) => {
        assert.ok(error instanceof WebError);
        assert.equal(error.status, 400);
        assert.equal(error.details?.code, 'WARDROBE_ITEMS_MISSING');
        assert.deepEqual(error.details?.missingWardrobeIds, [temporary.id, 'wd-missing']);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTryonCase snapshots wardrobe images for accepted jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-snapshot-store-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-tryon-snapshot-uploads-'));
  try {
    const store = new WardrobeStore(dir);
    const item = await store.add({ subcategory: 'tshirt' }, { front: await tinyJpeg() });
    const selection = parseTryonSelection(
      { personId: 'modelFemale', wardrobeIds: [item.id] },
      store,
    );
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    const garment = built.testCase.garmentImages[0]!;
    assert.equal(typeof garment.asset, 'string');
    const asset = built.assets[garment.asset as string]!;
    assert.ok(asset.file);
    const snapshot = resolve(ROOT, asset.file);
    assert.notEqual(snapshot, store.resolveImage(item.id, 'front'));
    assert.ok(snapshot.startsWith(resolve(uploadsDir)));
    const snapshotBytes = readFileSync(snapshot);

    store.remove(item.id);
    assert.equal(existsSync(snapshot), true);
    assert.deepEqual(readFileSync(snapshot), snapshotBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('buildTryonCase snapshots model pose and identity reference for accepted jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-model-snapshot-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-tryon-model-snapshot-uploads-'));
  try {
    const models = new ModelStore(dir, ASSETS, null);
    const model = await models.add({ name: '快照模特' }, await tinyJpeg());
    const pose = models.addGeneratedPose(model.id, 'side-45', await tinyJpeg('#00ff00'));
    const selection = parseTryonSelection(
      { personId: model.id, poseId: pose.id, garmentIds: ['topTee'] },
      undefined,
      models,
    );
    const built = await buildTryonCase(selection, ASSETS, undefined, models, uploadsDir);
    const personAsset = built.assets[String(built.testCase.person)]!;
    const identityAsset = built.assets[String(built.testCase.identityReference)]!;
    assert.ok(personAsset.file);
    assert.ok(identityAsset.file);
    const personSnapshot = resolve(ROOT, personAsset.file);
    const identitySnapshot = resolve(ROOT, identityAsset.file);
    assert.notEqual(personSnapshot, models.resolveImage(model.id, pose.id));
    assert.notEqual(identitySnapshot, models.resolveReference(model.id));
    assert.ok(personSnapshot.startsWith(resolve(uploadsDir)));
    assert.ok(identitySnapshot.startsWith(resolve(uploadsDir)));
    const personBytes = readFileSync(personSnapshot);
    const identityBytes = readFileSync(identitySnapshot);

    models.remove(model.id);
    assert.equal(existsSync(personSnapshot), true);
    assert.deepEqual(readFileSync(personSnapshot), personBytes);
    assert.equal(existsSync(identitySnapshot), true);
    assert.deepEqual(readFileSync(identitySnapshot), identityBytes);
    // 8x8 方图无法安全裁头，原样保留为完整身份参考图。
    assert.equal(built.testCase.options?.identityHeadshot, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('buildTryonCase crops a portrait model photo to a headshot identity reference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-headshot-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-tryon-headshot-uploads-'));
  try {
    const models = new ModelStore(dir, ASSETS, null);
    const portrait = await sharp({
      create: { width: 120, height: 240, channels: 3, background: '#ff0000' },
    }).jpeg().toBuffer();
    const model = await models.add({ name: '竖图模特' }, portrait);
    const pose = models.addGeneratedPose(model.id, 'side-45', await tinyJpeg('#00ff00'));
    const selection = parseTryonSelection(
      { personId: model.id, poseId: pose.id, garmentIds: ['topTee'] },
      undefined,
      models,
    );
    const built = await buildTryonCase(selection, ASSETS, undefined, models, uploadsDir);
    const identityAsset = built.assets[String(built.testCase.identityReference)]!;
    assert.ok(identityAsset.file);
    const identitySnapshot = resolve(ROOT, identityAsset.file);
    const meta = await sharp(readFileSync(identitySnapshot)).metadata();

    assert.equal(built.testCase.options?.identityHeadshot, true);
    // 顶部 32% 高度、水平居中 70% 宽度：240 * 0.32 = 76.8 -> 77；120 * 0.7 = 84。
    assert.equal(meta.width, 84);
    assert.equal(meta.height, 77);
    assert.doesNotMatch(identityAsset.note ?? '', /原始全身照（身份参考）/);
    assert.match(identityAsset.note ?? '', /头部裁切/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('buildTryonCase accepts permanent and temporary wardrobe items together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-mixed-store-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-tryon-mixed-uploads-'));
  try {
    const store = new WardrobeStore(dir);
    const permanent = await store.add({ subcategory: 'tshirt' }, { front: await tinyJpeg() });
    const temporary = await store.add({ subcategory: 'jeans' }, { front: await tinyJpeg() }, 'temporary');
    const selection = parseTryonSelection(
      { personId: 'modelFemale', wardrobeIds: [permanent.id, temporary.id] },
      store,
    );
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);

    assert.deepEqual(
      built.testCase.garmentImages.map((garment) => garment.categories),
      [['tops'], ['bottoms']],
    );
    for (const garment of built.testCase.garmentImages) {
      assert.equal(typeof garment.asset, 'string');
      const asset = built.assets[garment.asset as string]!;
      assert.ok(asset.file && existsSync(resolve(ROOT, asset.file)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('preview server separates temporary wardrobe scope, counts and promotion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-wardrobe-temporary-'));
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const store = new WardrobeStore(dir, undefined, () => new Date(nowMs));
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const front = await jpegDataUrl();
    const add = (brand: string, scope?: string) =>
      jsonRequest(port, 'POST', '/api/wardrobe', {
        subcategory: 'tshirt',
        brand,
        ...(scope ? { scope } : {}),
        images: { front },
      });

    const permanent = await add('Permanent');
    const temporary = await add('Temporary', 'temporary');
    assert.equal(permanent.json.item.scope, 'permanent');
    assert.equal(permanent.json.item.expiresAt, undefined);
    assert.equal(temporary.json.item.scope, 'temporary');
    assert.equal(temporary.json.item.expiresAt, '2026-01-08T00:00:00.000Z');
    assert.deepEqual(temporary.json.counts, { permanent: 1, temporary: 1 });

    const permanentList = await jsonRequest(port, 'GET', '/api/wardrobe');
    assert.deepEqual(permanentList.json.items.map((item: { id: string }) => item.id), [permanent.json.item.id]);
    assert.deepEqual(permanentList.json.counts, { permanent: 1, temporary: 1 });
    const temporaryList = await jsonRequest(port, 'GET', '/api/wardrobe?scope=temporary&q=Temp');
    assert.deepEqual(temporaryList.json.items.map((item: { id: string }) => item.id), [temporary.json.item.id]);
    assert.deepEqual(temporaryList.json.counts, { permanent: 1, temporary: 1 });
    const bootstrap = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.deepEqual(bootstrap.json.wardrobe.counts, { permanent: 1, temporary: 1 });
    assert.deepEqual(bootstrap.json.wardrobe.items.map((item: { id: string }) => item.id), [permanent.json.item.id]);

    assert.equal((await jsonRequest(port, 'GET', '/api/wardrobe?scope=other')).status, 400);
    assert.equal((await add('Bad', 'other')).status, 400);

    // 编辑临时单品不延长期限，转长期后保留同一个 id 和图片并把计数迁到长期。
    const edited = await jsonRequest(port, 'PUT', `/api/wardrobe/${temporary.json.item.id}`, {
      subcategory: 'tshirt',
      brand: 'Edited',
    });
    assert.equal(edited.json.item.expiresAt, temporary.json.item.expiresAt);
    const promoted = await jsonRequest(port, 'POST', `/api/wardrobe/${temporary.json.item.id}/promote`);
    assert.equal(promoted.status, 200);
    assert.equal(promoted.json.item.id, temporary.json.item.id);
    assert.equal(promoted.json.item.scope, 'permanent');
    assert.equal(promoted.json.item.expiresAt, undefined);
    assert.deepEqual(promoted.json.counts, { permanent: 2, temporary: 0 });
    assert.equal((await jsonRequest(port, 'GET', temporary.json.item.images.front)).status, 200);

    const expiring = await add('Expiring', 'temporary');
    const temporaryJeans = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'jeans',
      brand: 'TempJeans',
      scope: 'temporary',
      images: { front },
    });
    assert.equal(temporaryJeans.status, 200);
    const tempJeans = await jsonRequest(port, 'GET', '/api/wardrobe?scope=temporary&subcategory=jeans');
    assert.equal(tempJeans.json.matched, 1);
    assert.deepEqual(tempJeans.json.items.map((item: { id: string }) => item.id), [temporaryJeans.json.item.id]);
    const permJeans = await jsonRequest(port, 'GET', '/api/wardrobe?scope=permanent&subcategory=jeans');
    assert.equal(permJeans.json.matched, 0);
    nowMs = Date.parse('2026-01-08T00:00:00.000Z');
    const expiredList = await jsonRequest(port, 'GET', '/api/wardrobe?scope=temporary');
    assert.deepEqual(expiredList.json.items, []);
    assert.deepEqual(expiredList.json.counts, { permanent: 2, temporary: 0 });
    assert.equal((await jsonRequest(port, 'GET', expiring.json.item.images.front)).status, 404);
    assert.equal(
      (await jsonRequest(port, 'PUT', `/api/wardrobe/${expiring.json.item.id}`, { subcategory: 'tshirt' })).status,
      404,
    );
    assert.equal((await jsonRequest(port, 'POST', `/api/wardrobe/${expiring.json.item.id}/promote`)).status, 404);
    assert.equal((await jsonRequest(port, 'DELETE', `/api/wardrobe/${expiring.json.item.id}`)).status, 404);
    const afterExpiry = await jsonRequest(port, 'GET', '/api/wardrobe');
    assert.deepEqual(afterExpiry.json.counts, { permanent: 2, temporary: 0 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server serves bootstrap, media whitelist and tryon', async () => {
  const fakeRecord: RunRecord = {
    kind: 'tryon',
    runId: 'web-test-run',
    caseId: 'web-test',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:30.000Z',
    durationMs: 30_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    resultFile: 'runs/web-test-run/result.png',
    estimatedSummary: '中转 single · 测试用例',
  };
  let executed = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => [fakeRecord],
    refreshReport: () => undefined,
    execute: async (plan: CasePlan) => {
      executed += 1;
      return { ...fakeRecord, caseId: plan.testCase.id, notes: plan.testCase.notes };
    },
  });

  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const bootstrap = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.json.catalog.persons.length, 2);
    assert.equal(bootstrap.json.catalog.garments.length, 4);
    // 前端按品类收起版型字段：袜类有自己的三项，围巾 / 领带只有尺寸，帽 / 包 / 眼镜 / 首饰没有。
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.socks, [
      'sockLength',
      'sockSheerness',
      'sockStyle',
    ]);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.hats, []);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.scarves, ['scarfLength', 'scarfWidth']);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.ties, ['tieWidth', 'tieLength']);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.shoes, ['heelHeight', 'bootShaftHeight']);
    assert.ok(bootstrap.json.catalog.attributeFieldsByCategory.tops.includes('sleeveLength'));
    // 整套造型是一整身 look，没有单件版型属性。
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.costume, []);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.bracelets, []);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.rings, []);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.brooches, []);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory['hair-accessories'], []);
    assert.deepEqual(bootstrap.json.catalog.attributeFieldsByCategory.wigs, []);
    // 前端用同一份筒长配置推断袜子叠穿顺序。
    assert.deepEqual(bootstrap.json.catalog.sockLayering, {
      lengths: ['no-show', 'ankle', 'mid-calf', 'knee', 'over-knee', 'waist'],
      defaultLengths: {
        tights: 'waist',
        stockings: 'over-knee',
        'knee-high-socks': 'knee',
        'crew-socks': 'mid-calf',
        socks: 'ankle',
        'no-show-socks': 'no-show',
        'over-knee-socks': 'over-knee',
        'slouch-socks': 'mid-calf',
        'fishnet-stockings': 'over-knee',
      },
    });
    const hairGroup = bootstrap.json.catalog.taxonomy.find(
      (group: { id: string }) => group.id === 'hair-accessories',
    );
    assert.ok(hairGroup);
    assert.equal(hairGroup.accessory, true);
    assert.deepEqual(
      hairGroup.subcategories.map((sub: { id: string }) => sub.id),
      ['hairband', 'hair-clip', 'hair-tie'],
    );
    const wigGroup = bootstrap.json.catalog.taxonomy.find(
      (group: { id: string }) => group.id === 'wigs',
    );
    assert.ok(wigGroup);
    assert.equal(wigGroup.accessory, true);
    assert.equal(wigGroup.name, '假发');
    assert.deepEqual(
      wigGroup.subcategories.map((sub: { id: string }) => sub.id),
      ['wig'],
    );
    const taxonomyCategories: string[] = bootstrap.json.catalog.taxonomy.flatMap(
      (group: { subcategories: Array<{ category: string }> }) =>
        group.subcategories.map((sub: { category: string }) => sub.category),
    );
    assert.ok(
      taxonomyCategories.every((category: string) => category in bootstrap.json.catalog.attributeFieldsByCategory),
      '品类表里每个大类都要有 attributeFieldsByCategory 条目',
    );
    assert.equal(bootstrap.json.relay.keyConfigured, true);
    assert.equal(typeof bootstrap.json.budget.reservedCny, 'number');
    assert.equal(bootstrap.json.history.length, 1);
    assert.equal(bootstrap.json.history[0].downloadUrl, '/media/run/web-test-run/result?download=1');
    assert.equal(JSON.stringify(bootstrap.json).includes('fake-key'), false);

    const layerPlan = await fetch(`http://${WEB_HOST}:${port}/layer-plan.js`);
    assert.equal(layerPlan.status, 200);
    assert.match(await layerPlan.text(), /FittingRoomLayerPlan/);

    const person = await jsonRequest(port, 'GET', '/media/fixture/modelFemale');
    assert.equal(person.status, 200);
    const denied = await jsonRequest(port, 'GET', '/media/fixture/..%2F..%2F.env');
    assert.equal(denied.status, 404);
    const traversal = await jsonRequest(port, 'GET', '/media/run/..%2F..%2F.env/result');
    assert.equal(traversal.status, 404);

    const bad = await jsonRequest(port, 'POST', '/api/tryon', { personId: 'modelFemale', garmentIds: [] });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /至少/);
    assert.equal(executed, 0);

    const ok = await jsonRequest(port, 'POST', '/api/tryon', { personId: 'modelFemale', garmentIds: ['dress'] });
    assert.equal(ok.status, 200);
    assert.equal(executed, 1);
    assert.equal(ok.json.record.provider, 'relay');
    assert.equal(ok.json.resultUrl, '/media/run/web-test-run/result');
    assert.equal(ok.json.downloadUrl, '/media/run/web-test-run/result?download=1');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('preview server serves pet static assets from the exact allowlist', async () => {
  const server = createPreviewServer({ config: makeConfig(), assets: ASSETS });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const assets: Array<[string, string, RegExp]> = [
      ['/pet/pet.js', 'text/javascript; charset=utf-8', /FittingRoomPet/],
      ['/pet/pet.css', 'text/css; charset=utf-8', /\.pet-view/],
    ];
    for (const [path, contentType, needle] of assets) {
      const res = await fetch(`http://${WEB_HOST}:${port}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('content-type'), contentType, path);
      assert.equal(res.headers.get('cache-control'), 'private, no-store', path);
      assert.match(await res.text(), needle, path);
    }
    // 只按精确白名单命中，编码后的穿越形态路径不能被当成静态资源服务。
    for (const path of ['/pet/..%2fpet.js', '/pet/%2e%2e%2fstyle.css']) {
      const res = await fetch(`http://${WEB_HOST}:${port}${path}`);
      assert.equal(res.status, 404, path);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('preview server paginates history with keyset cursor and validates params', async () => {
  const record = (
    runId: string,
    startedAt: string,
    personName?: string,
    status: 'succeeded' | 'failed' = 'succeeded',
  ): RunRecord => ({
    kind: 'tryon',
    runId,
    caseId: 'web-test',
    personId: personName ? `person-${personName}` : undefined,
    personName,
    provider: 'relay',
    mode: 'single',
    startedAt,
    finishedAt: startedAt,
    durationMs: 30_000,
    status,
    estimatedCostCny: 0.05,
    resultFile: `runs/${runId}/result.png`,
    estimatedSummary: '中转 single · 测试用例',
  });
  const records = [
    record('hist-a', '2026-12-21T00:00:00.000Z', '林一'),
    record('hist-b', '2026-12-22T00:00:00.000Z', '林一'),
    record('hist-c', '2026-12-23T00:00:00.000Z', '苏禾', 'failed'),
  ];
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: (query) => {
      // 模拟列表查询：按 startedAt desc 排序并应用模特/时间/状态/游标，验证页函数与查询器配合。
      let rows = [...records].sort(
        (a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId),
      );
      if (query?.person) {
        rows = rows.filter((item) =>
          `${item.personName ?? ''} ${item.personId ?? ''}`.includes(query.person ?? ''),
        );
      }
      if (query?.from) rows = rows.filter((item) => item.startedAt >= query.from!);
      if (query?.to) rows = rows.filter((item) => item.startedAt <= query.to!);
      if (query?.status) rows = rows.filter((item) => item.status === query.status);
      if (query?.before) {
        rows = rows.filter(
          (item) =>
            item.startedAt < query.before!.startedAt ||
            (item.startedAt === query.before!.startedAt && item.runId < query.before!.runId),
        );
      }
      return query?.limit ? rows.slice(0, query.limit) : rows;
    },
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const page1 = await jsonRequest(port, 'GET', '/api/history?limit=2');
    assert.equal(page1.status, 200);
    assert.deepEqual(page1.json.items.map((item: { runId: string }) => item.runId), ['hist-c', 'hist-b']);
    assert.equal(page1.json.hasMore, true);
    // 总数是全量统计，不受分页 limit 影响。
    assert.deepEqual(page1.json.counts, { all: 3, ok: 2, fail: 1 });

    const last = page1.json.items[1];
    const page2 = await jsonRequest(
      port,
      'GET',
      `/api/history?limit=2&beforeStartedAt=${encodeURIComponent(last.startedAt)}&beforeRunId=${encodeURIComponent(last.runId)}`,
    );
    assert.deepEqual(page2.json.items.map((item: { runId: string }) => item.runId), ['hist-a']);
    assert.equal(page2.json.hasMore, false);
    assert.deepEqual(page2.json.counts, { all: 3, ok: 2, fail: 1 });

    // 按模特模糊搜索：只命中该模特的记录，计数随之变化。
    const byPerson = await jsonRequest(port, 'GET', `/api/history?person=${encodeURIComponent('林一')}`);
    assert.deepEqual(byPerson.json.items.map((item: { runId: string }) => item.runId), ['hist-b', 'hist-a']);
    assert.deepEqual(byPerson.json.counts, { all: 2, ok: 2, fail: 0 });
    // 按模特 id 也能匹配到（模特被删掉后历史仍可查）。
    const byPersonId = await jsonRequest(port, 'GET', '/api/history?person=person-%E8%8B%8F%E7%A6%BE');
    assert.deepEqual(byPersonId.json.items.map((item: { runId: string }) => item.runId), ['hist-c']);

    // 按时间范围过滤（含边界）。
    const ranged = await jsonRequest(
      port,
      'GET',
      `/api/history?from=${encodeURIComponent('2026-12-22T00:00:00.000Z')}&to=${encodeURIComponent('2026-12-22T00:00:00.000Z')}`,
    );
    assert.deepEqual(ranged.json.items.map((item: { runId: string }) => item.runId), ['hist-b']);
    assert.deepEqual(ranged.json.counts, { all: 1, ok: 1, fail: 0 });

    // 状态筛选只影响列表，不影响总数。
    const failed = await jsonRequest(port, 'GET', '/api/history?status=failed');
    assert.deepEqual(failed.json.items.map((item: { runId: string }) => item.runId), ['hist-c']);
    assert.deepEqual(failed.json.counts, { all: 3, ok: 2, fail: 1 });

    for (const query of [
      'limit=0',
      'limit=101',
      'limit=abc',
      'beforeStartedAt=x',
      'beforeRunId=y',
      'from=not-a-date',
      `from=${encodeURIComponent('2026-12-23T00:00:00.000Z')}&to=${encodeURIComponent('2026-12-22T00:00:00.000Z')}`,
      'status=unknown',
      `person=${'x'.repeat(101)}`,
    ]) {
      const bad = await jsonRequest(port, 'GET', `/api/history?${query}`);
      assert.equal(bad.status, 400, query);
    }

    const bootstrap = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(bootstrap.json.history.length, 3);
    assert.equal(bootstrap.json.historyHasMore, false);
    assert.deepEqual(bootstrap.json.historyCounts, { all: 3, ok: 2, fail: 1 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('preview server deletes history single and selected batch by ids with OOTD cascade (local mode)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-history-delete-'));
  const runsDir = join(dir, 'runs');
  const setsDir = join(dir, 'sets');
  mkdirSync(runsDir, { recursive: true });
  const lookSets = new LookSetStore(setsDir);
  let refreshCount = 0;

  const makeRecord = (
    runId: string,
    startedAt: string,
    extra: {
      personName?: string;
      status?: 'succeeded' | 'failed' | 'reserved';
      kind?: 'tryon' | 'shot';
      resultFile?: string;
    } = {},
  ) =>
    ({
      kind: extra.kind ?? 'tryon',
      runId,
      caseId: runId,
      personId: extra.personName ? `person-${extra.personName}` : undefined,
      personName: extra.personName,
      provider: 'relay',
      mode: 'single',
      startedAt,
      finishedAt: startedAt,
      durationMs: 1000,
      status: extra.status ?? 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: '测试',
      ...(extra.resultFile ? { resultFile: extra.resultFile } : {}),
    }) as unknown as StoredRunRecord;
  const runDir = (runId: string) => join(runsDir, runId);
  const seedRun = (record: StoredRunRecord, extraFile?: string) => {
    mkdirSync(runDir(record.runId), { recursive: true });
    const file = extraFile ?? 'marker.txt';
    writeFileSync(join(runDir(record.runId), file), 'x');
    records.push(record);
  };
  const records: StoredRunRecord[] = [];
  seedRun(
    makeRecord('hist-a', '2026-12-21T00:00:00.000Z', {
      personName: '林一',
      resultFile: join(runDir('hist-a'), 'result.png'),
    }),
    'result.png',
  );
  seedRun(
    makeRecord('hist-b', '2026-12-22T00:00:00.000Z', {
      personName: '林一',
      resultFile: join(runDir('hist-b'), 'result.png'),
    }),
    'result.png',
  );
  seedRun(makeRecord('hist-c', '2026-12-23T00:00:00.000Z', { personName: '苏禾', status: 'failed' }));
  seedRun(makeRecord('hist-res', '2026-12-22T00:00:00.000Z', { personName: '林一', status: 'reserved' }));
  seedRun(makeRecord('hist-shot', '2026-12-22T00:00:00.000Z', { personName: '林一', kind: 'shot' }));

  // 两个 OOTD 画册：分别挂在 hist-b 和 hist-c 上。
  const ootdB = lookSets.createOotd({ sourceRunId: 'hist-b', sourceImage: Buffer.from([1, 2, 3]) });
  const ootdC = lookSets.createOotd({ sourceRunId: 'hist-c', sourceImage: Buffer.from([1, 2, 3]) });

  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    runsDir,
    lookSets,
    refreshReport: () => {
      refreshCount += 1;
    },
    listRuns: (query = {}) => {
      // 模拟本地 runs/ 目录是唯一数据源：目录被删后记录就不再出现。
      let rows = records.filter((item) => existsSync(runDir(item.runId)));
      if (query.kind) rows = rows.filter((item) => (item.kind ?? 'tryon') === query.kind);
      if (query.excludeReserved) rows = rows.filter((item) => item.status !== 'reserved');
      if (query.status === 'succeeded') rows = rows.filter((item) => item.status === 'succeeded');
      else if (query.status === 'failed') rows = rows.filter((item) => item.status !== 'succeeded');
      if (query.person) {
        const needle = query.person.toLowerCase();
        rows = rows.filter((item) =>
          `${item.personName ?? ''} ${item.personId ?? ''}`.toLowerCase().includes(needle),
        );
      }
      if (query.from) rows = rows.filter((item) => item.startedAt >= query.from!);
      if (query.to) rows = rows.filter((item) => item.startedAt <= query.to!);
      rows = [...rows].sort(
        (a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId),
      );
      if (query.before) {
        rows = rows.filter(
          (item) =>
            item.startedAt < query.before!.startedAt ||
            (item.startedAt === query.before!.startedAt && item.runId < query.before!.runId),
        );
      }
      return query.limit !== undefined ? rows.slice(0, query.limit) : rows;
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const initial = await jsonRequest(port, 'GET', '/api/history');
    assert.deepEqual(initial.json.counts, { all: 3, ok: 2, fail: 1 });

    // 未知 runId、进行中的 reserved、非 tryon 的 shot 记录都不能删，目录也还在。
    for (const runId of ['nope', 'hist-res', 'hist-shot']) {
      const denied = await jsonRequest(port, 'DELETE', `/api/history/${runId}`);
      assert.equal(denied.status, 404, runId);
      if (runId !== 'nope') assert.equal(existsSync(runDir(runId)), true);
    }
    assert.equal(refreshCount, 0);

    // 单删 hist-b：返回当前筛选（person=林一）下的计数；目录、OOTD 画册一起删掉。
    const single = await jsonRequest(
      port,
      'DELETE',
      `/api/history/hist-b?person=${encodeURIComponent('林一')}`,
    );
    assert.equal(single.status, 200);
    assert.deepEqual(single.json, { ok: true, counts: { all: 1, ok: 1, fail: 0 } });
    assert.equal(existsSync(runDir('hist-b')), false);
    assert.equal(existsSync(runDir('hist-a')), true);
    assert.equal(refreshCount, 1);
    assert.equal(lookSets.get(ootdB.id), undefined);
    assert.equal(existsSync(join(setsDir, ootdB.id)), false);
    assert.equal(lookSets.get(ootdC.id)?.id, ootdC.id);
    assert.equal((await jsonRequest(port, 'GET', '/media/run/hist-b/result')).status, 404);
    const afterSingle = await jsonRequest(port, 'GET', '/api/history');
    assert.deepEqual(afterSingle.json.items.map((item: { runId: string }) => item.runId), ['hist-c', 'hist-a']);
    assert.deepEqual(afterSingle.json.counts, { all: 2, ok: 1, fail: 1 });

    // 批量删除请求体校验：空 body、非数组、空数组、非字符串、空白 id、超过上限都 400，且不删任何东西。
    const badBatch = await jsonRequest(port, 'POST', '/api/history/batch-delete');
    assert.equal(badBatch.status, 400);
    for (const body of [
      { ids: 'x' },
      { ids: [] },
      { ids: ['  '] },
      { ids: [1] },
      { ids: Array.from({ length: 501 }, (_, i) => `id-${i}`) },
    ]) {
      const bad = await jsonRequest(port, 'POST', '/api/history/batch-delete', body);
      assert.equal(bad.status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal(existsSync(runDir('hist-a')), true);
    assert.equal(existsSync(runDir('hist-c')), true);
    assert.equal(refreshCount, 1);

    // 旧的「按筛选直接删」接口已移除：DELETE /api/history 不再存在，什么也不删。
    const oldFilterDelete = await jsonRequest(
      port,
      'DELETE',
      `/api/history?person=${encodeURIComponent('林一')}`,
    );
    assert.equal(oldFilterDelete.status, 404);
    assert.equal(existsSync(runDir('hist-a')), true);
    assert.equal(existsSync(runDir('hist-c')), true);
    assert.equal(refreshCount, 1);

    // 按 id 批量删：只删选中的合法 id；未知、reserved、shot 的 id 被忽略，重复 id 去重。
    // URL 上的 person 只决定返回的计数（林一名下只剩 0 条）。
    const batch = await jsonRequest(
      port,
      'POST',
      `/api/history/batch-delete?person=${encodeURIComponent('林一')}`,
      { ids: ['hist-a', 'nope', 'hist-res', 'hist-shot', 'hist-a'] },
    );
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json, {
      deleted: 1,
      deletedRunIds: ['hist-a'],
      counts: { all: 0, ok: 0, fail: 0 },
    });
    assert.equal(existsSync(runDir('hist-a')), false);
    assert.equal(existsSync(runDir('hist-res')), true);
    assert.equal(existsSync(runDir('hist-shot')), true);
    assert.equal(refreshCount, 2);
    assert.equal(lookSets.get(ootdC.id)?.id, ootdC.id);

    // 重复删除同一个 id 是幂等的：删不到东西，也不刷新报告。
    const retry = await jsonRequest(
      port,
      'POST',
      `/api/history/batch-delete?person=${encodeURIComponent('林一')}`,
      { ids: ['hist-a'] },
    );
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.json, {
      deleted: 0,
      deletedRunIds: [],
      counts: { all: 0, ok: 0, fail: 0 },
    });
    assert.equal(refreshCount, 2);

    // 删除集合只来自 ids：URL 上的筛选（person=林一）和不匹配筛选的选中记录（hist-d，苏禾）不一致时，仍按 ids 删。
    seedRun(makeRecord('hist-d', '2026-10-05T00:00:00.000Z', { personName: '苏禾' }));
    const mismatched = await jsonRequest(
      port,
      'POST',
      `/api/history/batch-delete?person=${encodeURIComponent('林一')}`,
      { ids: ['hist-d'] },
    );
    assert.equal(mismatched.status, 200);
    assert.deepEqual(mismatched.json.deletedRunIds, ['hist-d']);
    assert.equal(existsSync(runDir('hist-d')), false);
    assert.equal(refreshCount, 3);

    // 选中 hist-c（唯一失败记录）：目录和它的 OOTD 画册一并删除。
    const cascade = await jsonRequest(port, 'POST', '/api/history/batch-delete', { ids: ['hist-c'] });
    assert.equal(cascade.status, 200);
    assert.deepEqual(cascade.json, {
      deleted: 1,
      deletedRunIds: ['hist-c'],
      counts: { all: 0, ok: 0, fail: 0 },
    });
    assert.equal(existsSync(runDir('hist-c')), false);
    assert.equal(lookSets.get(ootdC.id), undefined);
    assert.equal(existsSync(join(setsDir, ootdC.id)), false);
    assert.equal(refreshCount, 4);

    // 删除后 bootstrap / 历史列表看不到任何已删记录；reserved 与 shot 记录仍未受影响。
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.deepEqual(boot.json.historyCounts, { all: 0, ok: 0, fail: 0 });
    assert.equal(existsSync(runDir('hist-res')), true);
    assert.equal(existsSync(runDir('hist-shot')), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('result download filename sanitizes run id and extension', () => {
  assert.equal(
    resultDownloadFilename({ runId: 'relay-top-1', resultFile: 'runs/relay-top-1/result.png' }),
    'tryon-relay-top-1.png',
  );
  assert.equal(
    resultDownloadFilename({ runId: 'a b"c', resultFile: 'runs/x/result.jpg' }),
    'tryon-a_b_c.jpg',
  );
  assert.equal(resultDownloadFilename({ runId: 'x', resultFile: 'runs/x/result.webp' }), 'tryon-x.webp');
  assert.equal(resultDownloadFilename({ runId: 'x', resultFile: 'runs/x/result.txt' }), 'tryon-x.jpg');
  assert.equal(resultDownloadFilename({ runId: 'x', resultFile: undefined }), 'tryon-x.jpg');
});

test('preview server serves result originals with download disposition', async () => {
  const prefix = `web-test-download-${process.pid}`;
  const pngRunId = `${prefix}-png`;
  const jpgRunId = `${prefix}-jpg`;
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
  const makeRecord = (id: string, resultFile: string): RunRecord => ({
    kind: 'tryon',
    runId: id,
    caseId: 'web-test',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:30.000Z',
    durationMs: 30_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    resultFile,
    estimatedSummary: '中转 single · 测试用例',
  });
  mkdirSync(join(RUNS_DIR, pngRunId), { recursive: true });
  mkdirSync(join(RUNS_DIR, jpgRunId), { recursive: true });
  writeFileSync(join(RUNS_DIR, pngRunId, 'result.png'), pngBytes);
  writeFileSync(join(RUNS_DIR, jpgRunId, 'result.jpg'), jpgBytes);
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => [
      makeRecord(pngRunId, `runs/${pngRunId}/result.png`),
      makeRecord(jpgRunId, `runs/${jpgRunId}/result.jpg`),
    ],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    const inline = await fetch(`${base}/media/run/${pngRunId}/result`);
    assert.equal(inline.status, 200);
    assert.equal(inline.headers.get('content-type'), 'image/png');
    assert.equal(inline.headers.get('content-disposition'), null);
    assert.deepEqual(Buffer.from(await inline.arrayBuffer()), pngBytes);

    const download = await fetch(`${base}/media/run/${pngRunId}/result?download=1`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.equal(download.headers.get('content-disposition'), `attachment; filename="tryon-${pngRunId}.png"`);
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), pngBytes);

    const jpgDownload = await fetch(`${base}/media/run/${jpgRunId}/result?download=1`);
    assert.equal(jpgDownload.status, 200);
    assert.equal(jpgDownload.headers.get('content-type'), 'image/jpeg');
    assert.equal(jpgDownload.headers.get('content-disposition'), `attachment; filename="tryon-${jpgRunId}.jpg"`);
    assert.deepEqual(Buffer.from(await jpgDownload.arrayBuffer()), jpgBytes);

    const off = await fetch(`${base}/media/run/${pngRunId}/result?download=0`);
    assert.equal(off.status, 200);
    assert.equal(off.headers.get('content-disposition'), null);

    const missing = await fetch(`${base}/media/run/web-test-missing/result?download=1`);
    assert.equal(missing.status, 404);

    const bootstrap = await jsonRequest(port, 'GET', '/api/bootstrap');
    const pngItem = bootstrap.json.history.find((item: any) => item.runId === pngRunId);
    assert.equal(pngItem.downloadUrl, `/media/run/${pngRunId}/result?download=1`);
    assert.equal(pngItem.resultUrl, `/media/run/${pngRunId}/result`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(join(RUNS_DIR, pngRunId), { recursive: true, force: true });
    rmSync(join(RUNS_DIR, jpgRunId), { recursive: true, force: true });
  }
});

test('preview server serves cached thumbnails for list images with ?w=', async () => {
  const runId = `web-test-thumb-${process.pid}`;
  const dir = join(RUNS_DIR, runId);
  mkdirSync(dir, { recursive: true });
  const originalBytes = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#336699' } })
    .jpeg({ quality: 95 })
    .toBuffer();
  writeFileSync(join(dir, 'result.jpg'), originalBytes);
  const record: RunRecord = {
    kind: 'tryon',
    runId,
    caseId: 'web-test',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:30.000Z',
    durationMs: 30_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    resultFile: `runs/${runId}/result.jpg`,
    estimatedSummary: '中转 single · 测试用例',
  };
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => [record],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    const thumb = await fetch(`${base}/media/run/${runId}/result?w=320`);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
    assert.equal(thumb.headers.get('cache-control'), 'private, max-age=2592000, immutable');
    const thumbBytes = Buffer.from(await thumb.arrayBuffer());
    assert.ok(thumbBytes.length < originalBytes.length);
    const meta = await sharp(thumbBytes).metadata();
    assert.equal(meta.width, 320);
    assert.equal(existsSync(join(dir, 'result.jpg.thumb-320.jpg')), true);

    // 重复请求复用磁盘缓存，内容一致。
    const again = await fetch(`${base}/media/run/${runId}/result?w=320`);
    assert.deepEqual(Buffer.from(await again.arrayBuffer()), thumbBytes);

    // 灯箱用的 1024 档同样按需生成并缓存。
    const lightboxThumb = await fetch(`${base}/media/run/${runId}/result?w=1024`);
    assert.equal(lightboxThumb.status, 200);
    assert.equal(lightboxThumb.headers.get('content-type'), 'image/jpeg');
    assert.equal(lightboxThumb.headers.get('cache-control'), 'private, max-age=2592000, immutable');
    const lightboxBytes = Buffer.from(await lightboxThumb.arrayBuffer());
    assert.ok(lightboxBytes.length < originalBytes.length);
    assert.equal((await sharp(lightboxBytes).metadata()).width, 1024);
    assert.equal(existsSync(join(dir, 'result.jpg.thumb-1024.jpg')), true);

    // 下载带 w=1024 时也必须给原图。
    const download1024 = await fetch(`${base}/media/run/${runId}/result?download=1&w=1024`);
    assert.equal(download1024.status, 200);
    assert.match(String(download1024.headers.get('content-disposition')), /attachment/);
    assert.deepEqual(Buffer.from(await download1024.arrayBuffer()), originalBytes);

    // 原图仍然 no-store，下载带 w 时也必须给原图。
    const original = await fetch(`${base}/media/run/${runId}/result`);
    assert.equal(original.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), originalBytes);
    const download = await fetch(`${base}/media/run/${runId}/result?download=1&w=320`);
    assert.equal(download.status, 200);
    assert.match(String(download.headers.get('content-disposition')), /attachment/);
    assert.equal(download.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), originalBytes);

    for (const bad of ['w=123', 'w=abc', 'w=-1']) {
      const res = await fetch(`${base}/media/run/${runId}/result?${bad}`);
      assert.equal(res.status, 400, bad);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WebError and RunBlockedError expose status codes', () => {
  assert.equal(new WebError('x').status, 400);
  assert.equal(new WebError('x', 413).status, 413);
  assert.equal(new RunBlockedError('x', 402).status, 402);
});

test('preview server imports models, generates poses and uses the selected pose for tryon', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  // 模特目录放在 m0 内，试衣用例才会登记成相对路径。
  const dir = mkdtempSync(join(RUNS_DIR, 'test-models-'));
  const models = new ModelStore(dir, ASSETS, null);
  const generateCalls: Array<{ modelId: string; presetId: string; sourceBytes: number }> = [];
  const tryonCalls: Array<{ personFile?: string; identityFile?: string; notes?: string }> = [];
  const fakeRecord: RunRecord = {
    kind: 'tryon',
    runId: 'web-pose-run',
    caseId: 'web-pose',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:30.000Z',
    durationMs: 30_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: '中转 single · 测试用例',
  };
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    execute: async (plan, _config, assets) => {
      const ref = plan.testCase.person;
      const file = typeof ref === 'string' ? assets[ref]?.file : undefined;
      const idRef = plan.testCase.identityReference;
      const identityFile = typeof idRef === 'string' ? assets[idRef]?.file : undefined;
      tryonCalls.push({ personFile: file, identityFile, notes: plan.testCase.notes });
      return { ...fakeRecord, caseId: plan.testCase.id, notes: plan.testCase.notes };
    },
    generatePose: async ({ modelId, preset, source }) => {
      generateCalls.push({ modelId, presetId: preset.id, sourceBytes: source.length });
      const record: PoseRunRecord = {
        kind: 'pose',
        runId: `pose-test-${preset.id}`,
        modelId,
        presetId: preset.id,
        provider: 'relay',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '测试姿势',
      };
      return { record, image: await tinyJpeg() };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.catalog.models.length, 2);
    assert.equal(boot.json.catalog.presets.length, 6);
    assert.equal(boot.json.catalog.presets.find((preset: any) => preset.id === 'studio-front')?.studioOnly, true);
    assert.equal(boot.json.catalog.models[0].style, 'studio');
    assert.equal(boot.json.catalog.models[0].poses.length, 1);

    const noName = await jsonRequest(port, 'POST', '/api/models', { name: ' ', dataUrl: await jpegDataUrl() });
    assert.equal(noName.status, 400);
    assert.match(noName.json.error, /名字/);

    const created = await jsonRequest(port, 'POST', '/api/models', { name: '我自己', dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200);
    const model = created.json.model;
    assert.equal(model.builtin, false);
    assert.equal(model.style, 'original');
    assert.equal(model.preservePrompt, '');
    assert.equal(model.poses.length, 1);
    assert.equal(model.poses[0].label, '原图');
    assert.equal((await jsonRequest(port, 'GET', model.poses[0].mediaUrl)).status, 200);
    assert.equal((await jsonRequest(port, 'GET', `/media/model/${model.id}/..%2Flibrary.json`)).status, 404);

    const builtinPose = await jsonRequest(port, 'POST', '/api/models/modelFemale/poses', { presetId: 'side-45' });
    assert.equal(builtinPose.status, 409);
    const badPreset = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { presetId: 'nope' });
    assert.equal(badPreset.status, 400);
    assert.equal(generateCalls.length, 0);

    const generated = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { presetId: 'side-45' });
    assert.equal(generated.status, 200);
    assert.equal(generated.json.pose.presetId, 'side-45');
    assert.equal(generated.json.pose.label, '侧身 45°');
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0]!.modelId, model.id);
    assert.ok(generateCalls[0]!.sourceBytes > 0);
    assert.equal((await jsonRequest(port, 'GET', generated.json.pose.mediaUrl)).status, 200);
    assert.equal(models.get(model.id)?.poses.length, 2);

    const duplicate = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { presetId: 'side-45' });
    assert.equal(duplicate.status, 409);
    assert.equal(generateCalls.length, 1);

    // 自定义动作：成功、presetId=custom、回显完整描述、可重复生成。
    const custom = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { customPrompt: '坐在高脚凳上翘二郎腿' });
    assert.equal(custom.status, 200);
    assert.equal(custom.json.pose.presetId, 'custom');
    assert.equal(custom.json.pose.customPrompt, '坐在高脚凳上翘二郎腿');
    assert.ok(String(custom.json.pose.label).startsWith('自定义：'));
    assert.equal((await jsonRequest(port, 'GET', custom.json.pose.mediaUrl)).status, 200);
    const customAgain = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { customPrompt: '坐在高脚凳上翘二郎腿' });
    assert.equal(customAgain.status, 200);
    assert.notEqual(customAgain.json.pose.id, custom.json.pose.id);

    // 校验：空描述、超长、预设与自定义同时给都报 400。
    const emptyCustom = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { customPrompt: '   ' });
    assert.equal(emptyCustom.status, 400);
    const detailedPrompt = 'Angle the body 45 degrees, right hand on hip, left knee bent, soft closed-mouth smile.'.repeat(4).slice(0, 380);
    const detailed = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { customPrompt: detailedPrompt });
    assert.equal(detailed.status, 200);
    assert.equal(detailed.json.pose.customPrompt, detailedPrompt);
    const tooLong = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { customPrompt: '姿'.repeat(501) });
    assert.equal(tooLong.status, 400);
    const both = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { presetId: 'walking', customPrompt: '随便站' });
    assert.equal(both.status, 400);
    // 内置模特仍然禁止生成自定义动作。
    const builtinCustom = await jsonRequest(port, 'POST', '/api/models/modelFemale/poses', { customPrompt: '任意姿势' });
    assert.equal(builtinCustom.status, 409);

    const poseTryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: model.id,
      poseId: generated.json.pose.id,
      garmentIds: ['topTee'],
    });
    assert.equal(poseTryon.status, 200);
    assert.equal(tryonCalls.length, 1);
    assert.match(tryonCalls[0]!.personFile ?? '', /-person\.jpg$/);
    assert.match(tryonCalls[0]!.notes ?? '', /我自己（侧身 45°）/);
    // 选中的是生成过的姿势：附上模特原始全身照作身份参考，避免在已经漂移过的脸上继续漂。
    assert.match(tryonCalls[0]!.identityFile ?? '', /-identity\.jpg$/);

    // 不传 poseId 的旧请求回退到原图。
    const legacyTryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: model.id,
      garmentIds: ['topTee'],
    });
    assert.equal(legacyTryon.status, 200);
    assert.equal(tryonCalls.length, 2);
    assert.match(tryonCalls[1]!.personFile ?? '', /-person\.jpg$/);
    // 选中的就是原图本身时不需要身份参考图。
    assert.equal(tryonCalls[1]!.identityFile, undefined);

    const wrongPose = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: model.id,
      poseId: 'front',
      garmentIds: ['topTee'],
    });
    assert.equal(wrongPose.status, 400);
    assert.match(wrongPose.json.error, /姿势/);
    assert.equal(tryonCalls.length, 2);

    const sourceDelete = await jsonRequest(port, 'DELETE', `/api/models/${model.id}/poses/source`);
    assert.equal(sourceDelete.status, 409);
    const poseDelete = await jsonRequest(port, 'DELETE', `/api/models/${model.id}/poses/${generated.json.pose.id}`);
    assert.equal(poseDelete.status, 200);
    assert.equal((await jsonRequest(port, 'GET', generated.json.pose.mediaUrl)).status, 404);

    assert.equal((await jsonRequest(port, 'DELETE', '/api/models/modelFemale')).status, 409);
    assert.equal((await jsonRequest(port, 'DELETE', `/api/models/${model.id}`)).status, 200);
    assert.equal((await jsonRequest(port, 'GET', model.poses[0].mediaUrl)).status, 404);
    assert.equal(models.get(model.id), undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server imports studio models and generates six white-background poses', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-studio-'));
  const models = new ModelStore(dir, ASSETS, null);
  const generateCalls: Array<{ modelId: string; presetId: string; style: string; sourceBytes: number; preservePrompt: string }> = [];
  const tryonCalls: Array<{ personFile?: string }> = [];
  const fakeRecord: RunRecord = {
    kind: 'tryon',
    runId: 'web-studio-run',
    caseId: 'web-studio',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:30.000Z',
    durationMs: 30_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: '中转 single · 棚拍测试',
  };
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    execute: async (plan, _config, assets) => {
      const ref = plan.testCase.person;
      const file = typeof ref === 'string' ? assets[ref]?.file : undefined;
      tryonCalls.push({ personFile: file });
      return { ...fakeRecord, caseId: plan.testCase.id };
    },
    generatePose: async ({ modelId, preset, source, style, preservePrompt }) => {
      generateCalls.push({ modelId, presetId: preset.id, style, sourceBytes: source.length, preservePrompt });
      const record: PoseRunRecord = {
        kind: 'pose',
        runId: `pose-studio-${preset.id}`,
        modelId,
        presetId: preset.id,
        style,
        provider: 'relay',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '棚拍测试姿势',
      };
      return { record, image: await tinyJpeg() };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const invalidStudio = await jsonRequest(port, 'POST', '/api/models', {
      name: '坏参数',
      dataUrl: await jpegDataUrl(),
      studio: 'yes',
    });
    assert.equal(invalidStudio.status, 400);
    assert.match(invalidStudio.json.error, /布尔/);

    const badPreserveType = await jsonRequest(port, 'POST', '/api/models', {
      name: '坏保真类型',
      dataUrl: await jpegDataUrl(),
      preservePrompt: 123,
    });
    assert.equal(badPreserveType.status, 400);
    assert.match(badPreserveType.json.error, /文本/);
    const longPreserve = await jsonRequest(port, 'POST', '/api/models', {
      name: '保真太长',
      dataUrl: await jpegDataUrl(),
      preservePrompt: '要'.repeat(201),
    });
    assert.equal(longPreserve.status, 400);
    assert.match(longPreserve.json.error, /200/);
    assert.ok(!models.list().some((item) => item.name === '坏保真类型' || item.name === '保真太长'));

    const original = (await jsonRequest(port, 'POST', '/api/models', {
      name: '原图模式',
      dataUrl: await jpegDataUrl(),
    })).json.model;
    const studioFrontOnOriginal = await jsonRequest(port, 'POST', `/api/models/${original.id}/poses`, {
      presetId: 'studio-front',
    });
    assert.equal(studioFrontOnOriginal.status, 400);
    assert.match(studioFrontOnOriginal.json.error, /棚拍/);
    assert.equal(generateCalls.length, 0);

    const created = await jsonRequest(port, 'POST', '/api/models', {
      name: '棚拍的我',
      dataUrl: await jpegDataUrl(),
      studio: true,
      preservePrompt: ' 不要改动脸型和五官；保持真实身材比例 ',
    });
    assert.equal(created.status, 200);
    const studioModel = created.json.model;
    assert.equal(studioModel.style, 'studio');
    assert.equal(studioModel.preservePrompt, '不要改动脸型和五官；保持真实身材比例');
    assert.equal(studioModel.poses.length, 0);
    assert.equal(studioModel.sourcePoseId, '');
    const sourceRef = models.resolveReference(studioModel.id);
    assert.ok(sourceRef && existsSync(sourceRef));
    assert.equal((await jsonRequest(port, 'GET', `/media/model/${studioModel.id}/source`)).status, 404);
    assert.equal((await jsonRequest(port, 'GET', `/media/model/${studioModel.id}/source.jpg`)).status, 404);

    const noPoseTryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: studioModel.id,
      garmentIds: ['topTee'],
    });
    assert.equal(noPoseTryon.status, 400);
    assert.match(noPoseTryon.json.error, /姿势/);
    const explicitSourceTryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: studioModel.id,
      poseId: 'source',
      garmentIds: ['topTee'],
    });
    assert.equal(explicitSourceTryon.status, 400);
    assert.equal(tryonCalls.length, 0);

    for (const preset of POSE_PRESETS) {
      const generated = await jsonRequest(port, 'POST', `/api/models/${studioModel.id}/poses`, {
        presetId: preset.id,
      });
      assert.equal(generated.status, 200, `generate ${preset.id}`);
      assert.equal(generated.json.pose.presetId, preset.id);
      assert.equal((await jsonRequest(port, 'GET', generated.json.pose.mediaUrl)).status, 200);
      assert.equal(typeof generated.json.sourcePoseId, 'string');
    }
    assert.equal(generateCalls.length, 6);
    assert.ok(generateCalls.every((call) => call.modelId === studioModel.id && call.style === 'studio' && call.sourceBytes > 0));
    assert.ok(generateCalls.every((call) => call.preservePrompt === '不要改动脸型和五官；保持真实身材比例'));

    const updated = models.get(studioModel.id)!;
    assert.equal(updated.poses.length, 6);
    assert.ok(updated.poses.every((pose) => !pose.source && pose.generated));
    const frontPose = updated.poses.find((pose) => pose.presetId === 'studio-front')!;
    assert.equal(updated.sourcePoseId, frontPose.id);

    const sidePose = updated.poses.find((pose) => pose.presetId === 'side-45')!;
    const tryonSide = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: studioModel.id,
      poseId: sidePose.id,
      garmentIds: ['topTee'],
    });
    assert.equal(tryonSide.status, 200);
    assert.match(tryonCalls[0]!.personFile ?? '', /-person\.jpg$/);
    const tryonDefault = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: studioModel.id,
      garmentIds: ['topTee'],
    });
    assert.equal(tryonDefault.status, 200);
    assert.match(tryonCalls[1]!.personFile ?? '', /-person\.jpg$/);

    const deletedFront = await jsonRequest(port, 'DELETE', `/api/models/${studioModel.id}/poses/${frontPose.id}`);
    assert.equal(deletedFront.status, 200);
    assert.equal(typeof deletedFront.json.sourcePoseId, 'string');
    assert.ok(deletedFront.json.sourcePoseId.length > 0);
    assert.notEqual(deletedFront.json.sourcePoseId, frontPose.id);
    assert.equal(deletedFront.json.sourcePoseId, models.get(studioModel.id)?.sourcePoseId);

    const remaining = [...models.get(studioModel.id)!.poses];
    for (let index = 0; index < remaining.length; index += 1) {
      const deleted = await jsonRequest(port, 'DELETE', `/api/models/${studioModel.id}/poses/${remaining[index]!.id}`);
      assert.equal(deleted.status, 200);
      assert.equal(deleted.json.sourcePoseId, models.get(studioModel.id)?.sourcePoseId);
      if (index === remaining.length - 1) assert.equal(deleted.json.sourcePoseId, '');
    }
    assert.equal(models.get(studioModel.id)?.poses.length, 0);
    assert.equal(models.get(studioModel.id)?.sourcePoseId, '');
    assert.ok(existsSync(models.resolveReference(studioModel.id)!));

    const tryonEmpty = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: studioModel.id,
      garmentIds: ['topTee'],
    });
    assert.equal(tryonEmpty.status, 400);
    assert.match(tryonEmpty.json.error, /姿势/);

    const regenerated = await jsonRequest(port, 'POST', `/api/models/${studioModel.id}/poses`, {
      presetId: 'side-45',
    });
    assert.equal(regenerated.status, 200);
    assert.equal(regenerated.json.sourcePoseId, regenerated.json.pose.id);
    assert.equal(generateCalls.length, 7);
    assert.equal(generateCalls[6]!.style, 'studio');

    const sourceBeforeDelete = models.resolveReference(studioModel.id)!;
    assert.equal((await jsonRequest(port, 'DELETE', `/api/models/${studioModel.id}`)).status, 200);
    assert.equal(models.get(studioModel.id), undefined);
    assert.equal(existsSync(sourceBeforeDelete), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server persists relay settings and applies them to later tryons without restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-settings-'));
  const file = join(dir, 'settings.local.json');
  const config = makeConfig();
  const settings = new RelaySettingsStore(file, { ...config.relay });
  const seen: { apiKey?: string; baseUrl: string; model: string; version: string }[] = [];
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    settings,
    listRuns: () => [],
    refreshReport: () => undefined,
    execute: async (_plan, liveConfig) => {
      seen.push({ ...liveConfig.relay });
      return {
        kind: 'tryon',
        runId: 'web-settings-run',
        caseId: 'web-settings',
        provider: 'relay',
        mode: 'single',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:30.000Z',
        durationMs: 30_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '中转 single · 设置测试',
      } satisfies RunRecord;
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const initial = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.relay.model, 'tt-image-2.5');
    assert.equal(initial.json.relay.baseUrl, 'https://relay.invalid');
    // 未保存视觉地址时返回空串，不把图像中转地址写进来。
    assert.equal(initial.json.relay.visionBaseUrl, '');
    assert.equal(initial.json.relay.overrideActive, false);
    assert.equal(initial.json.relay.versionOverride, false);
    assert.equal(initial.json.relay.protocol, 'media');
    assert.deepEqual(initial.json.relay.models, [
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(initial.json.relay.modelsOverride, false);
    assert.equal(JSON.stringify(initial.json).includes('fake-key'), false);

    const saved = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      apiKey: 'key-from-settings-abcdef',
      baseUrl: 'https://relay2.example/v1/',
      model: 'nano-banana-pro',
      version: 'auto',
      visionModel: 'vision-a',
      visionBaseUrl: 'https://vision-relay.example/v1beta/',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.relay.model, 'nano-banana-pro');
    assert.equal(saved.json.relay.baseUrl, 'https://relay2.example');
    assert.equal(saved.json.relay.visionModel, 'vision-a');
    assert.equal(saved.json.relay.visionBaseUrl, 'https://vision-relay.example');
    assert.equal(saved.json.relay.version, 'sunburst');
    assert.equal(saved.json.relay.keyConfigured, true);
    assert.equal(saved.json.relay.keyHint, '尾号 cdef');
    assert.equal(saved.json.relay.overrideActive, true);
    assert.equal(saved.json.relay.versionOverride, false);
    assert.equal(JSON.stringify(saved.json).includes('key-from-settings-abcdef'), false);

    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      relay: {
        apiKey: 'key-from-settings-abcdef',
        baseUrl: 'https://relay2.example',
        model: 'nano-banana-pro',
        visionModel: 'vision-a',
        visionBaseUrl: 'https://vision-relay.example',
      },
    });

    const tryon = await jsonRequest(port, 'POST', '/api/tryon', { personId: 'modelFemale', garmentIds: ['dress'] });
    assert.equal(tryon.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.apiKey, 'key-from-settings-abcdef');
    assert.equal(seen[0]!.baseUrl, 'https://relay2.example');
    assert.equal(seen[0]!.model, 'nano-banana-pro');
    assert.equal(seen[0]!.version, 'sunburst');

    // 留空 Key 保持原值；显式版本与接口协议写入覆盖；AI 模型列表支持字符串/对象并去重、trim。
    const second = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      apiKey: '',
      model: 'tt-image-3',
      version: 'flare',
      protocol: 'gemini',
      models: ['tt-image-3', { model: ' custom-model ', protocol: 'gemini' }, 'banana-3', 'tt-image-3'],
    });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.relay.version, 'flare');
    assert.equal(second.json.relay.versionOverride, true);
    assert.equal(second.json.relay.protocol, 'gemini');
    assert.equal(second.json.relay.keyConfigured, true);
    assert.deepEqual(second.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'custom-model', protocol: 'gemini' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(second.json.relay.modelsOverride, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).relay.apiKey, 'key-from-settings-abcdef');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'custom-model', protocol: 'gemini' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).relay.protocol, 'gemini');
    assert.equal(config.relay.protocol, 'gemini');

    // 旧格式字符串数组仍可提交，协议按模型名推断。
    const legacyModels = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      models: ['tt-image-3', 'nano-banana-pro'],
    });
    assert.equal(legacyModels.status, 200, JSON.stringify(legacyModels.json));
    assert.deepEqual(legacyModels.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'nano-banana-pro', protocol: 'gemini' },
    ]);

    // 非法输入返回 400 且不落盘。
    const beforeInvalid = readFileSync(file, 'utf8');
    for (const body of [
      { baseUrl: 'ftp://relay.example' },
      { baseUrl: 'https://relay.example/?x=1' },
      { visionBaseUrl: 'ftp://vision.example' },
      { visionBaseUrl: 'https://vision.example/?x=1' },
      { visionBaseUrl: 42 },
      { visionModel: 42 },
      { model: 'tt image' },
      { version: 'turbo' },
      { protocol: 'turbo' },
      { protocol: 42 },
      { model: 42 },
      { models: 'tt-image-3' },
      { models: [42] },
      { models: [null] },
      { models: [{ model: 42 }] },
      { models: [{ model: 'tt-image-3', protocol: 'turbo' }] },
      { models: [{ model: 'tt-image-3', protocol: 42 }] },
      { models: ['bad model'] },
      { models: [''] },
      { models: Array.from({ length: 21 }, (_, index) => `model-${index + 1}`) },
    ]) {
      const bad = await jsonRequest(port, 'PUT', '/api/settings/relay', body);
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    assert.equal(readFileSync(file, 'utf8'), beforeInvalid);
    assert.equal(config.relay.model, 'tt-image-3');
    assert.equal(config.relay.protocol, 'gemini');

    // 空数组只移除模型列表覆盖，回退默认列表，其他字段保留。
    const clearedModels = await jsonRequest(port, 'PUT', '/api/settings/relay', { models: [] });
    assert.equal(clearedModels.status, 200);
    assert.deepEqual(clearedModels.json.relay.models, [
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(clearedModels.json.relay.modelsOverride, false);
    assert.equal(clearedModels.json.relay.model, 'tt-image-3');
    assert.equal(clearedModels.json.relay.overrideActive, true);
    assert.equal('models' in JSON.parse(readFileSync(file, 'utf8')).relay, false);

    // 空字符串只移除协议覆盖，回退 .env 默认 media，其他字段保留。
    const clearedProtocol = await jsonRequest(port, 'PUT', '/api/settings/relay', { protocol: '' });
    assert.equal(clearedProtocol.status, 200);
    assert.equal(clearedProtocol.json.relay.protocol, 'media');
    assert.equal(config.relay.protocol, 'media');
    assert.equal('protocol' in JSON.parse(readFileSync(file, 'utf8')).relay, false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).relay.model, 'tt-image-3');

    // 空字符串移除视觉模型与视觉地址覆盖：接口返回空串，运行中的旧值被删除，视觉请求回退中转地址。
    assert.equal(config.relay.visionModel, 'vision-a');
    assert.equal(config.relay.visionBaseUrl, 'https://vision-relay.example');
    const clearedVision = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      visionModel: '',
      visionBaseUrl: '',
    });
    assert.equal(clearedVision.status, 200, JSON.stringify(clearedVision.json));
    assert.equal(clearedVision.json.relay.visionModel, '');
    assert.equal(clearedVision.json.relay.visionBaseUrl, '');
    assert.equal('visionModel' in config.relay, false);
    assert.equal('visionBaseUrl' in config.relay, false);
    assert.equal('visionModel' in JSON.parse(readFileSync(file, 'utf8')).relay, false);
    assert.equal('visionBaseUrl' in JSON.parse(readFileSync(file, 'utf8')).relay, false);

    // 新协议 openai-images 可保存为当前协议与模型条目协议。
    const openAiImages = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      protocol: 'openai-images',
      models: [
        { model: 'tt-image-3', protocol: 'media' },
        { model: 'gpt-image-2.6-flare', protocol: 'openai-images' },
      ],
    });
    assert.equal(openAiImages.status, 200, JSON.stringify(openAiImages.json));
    assert.equal(openAiImages.json.relay.protocol, 'openai-images');
    assert.equal(openAiImages.json.relay.model, 'tt-image-3');
    assert.deepEqual(openAiImages.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-2.6-flare', protocol: 'openai-images' },
    ]);
    assert.equal(config.relay.protocol, 'openai-images');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).relay.protocol, 'openai-images');

    // 同步协议 openai-images-sync 也能保存为当前协议与模型条目协议。
    const openAiImagesSync = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      protocol: 'openai-images-sync',
      models: [
        { model: 'tt-image-3', protocol: 'media' },
        { model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' },
      ],
    });
    assert.equal(openAiImagesSync.status, 200, JSON.stringify(openAiImagesSync.json));
    assert.equal(openAiImagesSync.json.relay.protocol, 'openai-images-sync');
    assert.deepEqual(openAiImagesSync.json.relay.models, [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' },
    ]);
    assert.equal(config.relay.protocol, 'openai-images-sync');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).relay.protocol, 'openai-images-sync');
    // 还原协议与模型列表覆盖，后续用例沿用原状态。
    const restoredProtocol = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      protocol: 'gemini',
      models: [],
    });
    assert.equal(restoredProtocol.status, 200, JSON.stringify(restoredProtocol.json));
    assert.equal(restoredProtocol.json.relay.protocol, 'gemini');

    // 清空 Key 后不回退 .env，试衣被拒绝。
    const clearedKey = await jsonRequest(port, 'PUT', '/api/settings/relay', { clearApiKey: true });
    assert.equal(clearedKey.status, 200);
    assert.equal(clearedKey.json.relay.keyConfigured, false);
    assert.equal(clearedKey.json.relay.keyHint, undefined);
    const blocked = await jsonRequest(port, 'POST', '/api/tryon', { personId: 'modelFemale', garmentIds: ['dress'] });
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.error, /RELAY_API_KEY/);
    assert.equal(seen.length, 1);

    // 恢复 .env 配置。
    const reset = await jsonRequest(port, 'DELETE', '/api/settings/relay');
    assert.equal(reset.status, 200);
    assert.equal(reset.json.relay.model, 'tt-image-2.5');
    assert.equal(reset.json.relay.baseUrl, 'https://relay.invalid');
    assert.equal(reset.json.relay.visionBaseUrl, '');
    assert.equal(reset.json.relay.version, 'flare');
    assert.equal(reset.json.relay.protocol, 'media');
    assert.equal(reset.json.relay.keyConfigured, true);
    assert.equal(reset.json.relay.overrideActive, false);
    assert.deepEqual(reset.json.relay.models, [
      { model: 'tt-image-2.5', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ]);
    assert.equal(reset.json.relay.modelsOverride, false);
    assert.equal(existsSync(file), false);

    const afterReset = await jsonRequest(port, 'POST', '/api/tryon', { personId: 'modelFemale', garmentIds: ['dress'] });
    assert.equal(afterReset.status, 200);
    assert.equal(seen[1]!.apiKey, 'fake-key');
    assert.equal(seen[1]!.baseUrl, 'https://relay.invalid');

    // minimax 系列：自动版本落到 standard，显式 highspeed 生效并传给试衣。
    const minimaxAuto = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      model: 'minimax-h3-image',
      version: 'auto',
    });
    assert.equal(minimaxAuto.status, 200, JSON.stringify(minimaxAuto.json));
    assert.equal(minimaxAuto.json.relay.version, 'standard');
    assert.equal(minimaxAuto.json.relay.versionOverride, false);
    const minimaxFast = await jsonRequest(port, 'PUT', '/api/settings/relay', { version: 'highspeed' });
    assert.equal(minimaxFast.status, 200, JSON.stringify(minimaxFast.json));
    assert.equal(minimaxFast.json.relay.version, 'highspeed');
    const minimaxTryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      garmentIds: ['dress'],
    });
    assert.equal(minimaxTryon.status, 200, JSON.stringify(minimaxTryon.json));
    assert.equal(seen.at(-1)!.model, 'minimax-h3-image');
    assert.equal(seen.at(-1)!.version, 'highspeed');

    // banana 系列预估固定 0.20，切回 tt-image 后恢复配置单价。
    const banana = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      model: 'banana-3',
      protocol: 'gemini',
      version: 'auto',
    });
    assert.equal(banana.status, 200, JSON.stringify(banana.json));
    assert.equal(banana.json.relay.version, 'sunburst');
    assert.equal(banana.json.relay.unitCostCny, 0.2);
    const backToTt = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      model: 'tt-image-3',
      protocol: 'media',
    });
    assert.equal(backToTt.status, 200, JSON.stringify(backToTt.json));
    assert.equal(backToTt.json.relay.unitCostCny, 0.05);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server supports vision protocol, model list, explicit off and env fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-vision-list-'));
  const file = join(dir, 'settings.local.json');
  const base = makeConfig();
  const config = {
    ...base,
    relay: { ...base.relay, visionModel: 'env-vision', visionProtocol: 'gemini' as const },
  };
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    settings: new RelaySettingsStore(file, { ...config.relay }),
    listRuns: () => [],
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    // 未覆盖时由纯 .env defaults 推导单条候选，带 env 协议。
    const initial = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(initial.json.relay.visionModel, 'env-vision');
    assert.equal(initial.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(initial.json.relay.visionModels, [{ model: 'env-vision', protocol: 'gemini' }]);
    assert.equal(initial.json.relay.visionModelsOverride, false);

    // 关闭视觉提交 null：显式关闭压过 .env，候选列表与协议保留。
    const off = await jsonRequest(port, 'PUT', '/api/settings/relay', { visionModel: null });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.relay.visionModel, '');
    assert.equal(off.json.relay.visionConfigured, false);
    assert.equal(off.json.relay.visionModelsOverride, false);
    assert.deepEqual(off.json.relay.visionModels, [{ model: 'env-vision', protocol: 'gemini' }]);
    assert.equal('visionModel' in config.relay, false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).relay.visionModel, null);

    // 空串移除关闭覆盖，回到 .env。
    const fallback = await jsonRequest(port, 'PUT', '/api/settings/relay', { visionModel: '' });
    assert.equal(fallback.status, 200, JSON.stringify(fallback.json));
    assert.equal(fallback.json.relay.visionModel, 'env-vision');
    assert.equal(existsSync(file), false);

    // 新模型不在候选里时补到最前，协议不按模型名推断。
    const custom = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      visionModel: 'custom-vision',
      visionProtocol: 'openai-chat',
    });
    assert.equal(custom.status, 200, JSON.stringify(custom.json));
    assert.equal(custom.json.relay.visionProtocol, 'openai-chat');
    assert.deepEqual(custom.json.relay.visionModels, [
      { model: 'custom-vision', protocol: 'openai-chat' },
      { model: 'env-vision', protocol: 'gemini' },
    ]);
    assert.equal(custom.json.relay.visionModelsOverride, false);

    // [] 是显式空列表覆盖；展示时仍补入当前模型。
    const emptyList = await jsonRequest(port, 'PUT', '/api/settings/relay', { visionModels: [] });
    assert.equal(emptyList.status, 200, JSON.stringify(emptyList.json));
    assert.equal(emptyList.json.relay.visionModelsOverride, true);
    assert.deepEqual(emptyList.json.relay.visionModels, [{ model: 'custom-vision', protocol: 'openai-chat' }]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).relay.visionModels, []);

    // 非法视觉协议/列表与补入当前模型后超 20 条均 400 且不落盘。
    const beforeInvalid = readFileSync(file, 'utf8');
    for (const body of [
      { visionProtocol: 'media' },
      { visionProtocol: 42 },
      { visionModels: 'custom-vision' },
      { visionModels: [1] },
      { visionModels: [{ model: 'custom-vision', protocol: 'media' }] },
      { visionModels: Array.from({ length: 21 }, (_, index) => `v-${index + 1}`) },
      {
        visionModels: Array.from({ length: 20 }, (_, index) => `v-${index + 1}`),
      },
    ]) {
      const bad = await jsonRequest(port, 'PUT', '/api/settings/relay', body);
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    assert.equal(readFileSync(file, 'utf8'), beforeInvalid);

    // null 移除列表覆盖，回到 .env 推导；当前模型仍保留在展示候选里。
    const restored = await jsonRequest(port, 'PUT', '/api/settings/relay', { visionModels: null });
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal(restored.json.relay.visionModelsOverride, false);
    assert.deepEqual(restored.json.relay.visionModels, [
      { model: 'custom-vision', protocol: 'openai-chat' },
      { model: 'env-vision', protocol: 'gemini' },
    ]);

    // 恢复 .env 后回到初始状态。
    const reset = await jsonRequest(port, 'DELETE', '/api/settings/relay');
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    assert.equal(reset.json.relay.visionModel, 'env-vision');
    assert.equal(reset.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(reset.json.relay.visionModels, [{ model: 'env-vision', protocol: 'gemini' }]);
    assert.equal(reset.json.relay.visionModelsOverride, false);
    assert.equal(existsSync(file), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server saves redacted relay profiles and applies them with their own key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-profiles-'));
  const settingsFile = join(dir, 'settings.local.json');
  const profilesFile = join(dir, 'relay-profiles.local.json');
  const config = makeConfig();
  const profileAKey = 'profile-a-key-123456';
  let server = createPreviewServer({
    config,
    assets: ASSETS,
    settings: new RelaySettingsStore(settingsFile, { ...config.relay }),
    relayProfiles: new FileRelayProfileStore(profilesFile),
    listRuns: () => [],
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
    let port = (server.address() as { port: number }).port;

    const empty = await jsonRequest(port, 'GET', '/api/settings/relay/profiles');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.profiles, []);

    const createdA = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '主配置',
      baseUrl: 'https://profile-a.example/v1/',
      model: 'tt-image-3',
      protocol: 'gemini',
      version: 'flare',
      models: [
        { model: 'tt-image-3', protocol: 'gemini' },
        { model: 'custom-a', protocol: 'openai-images' },
      ],
      visionModel: 'vision-a',
      visionProtocol: 'gemini',
      visionModels: ['vision-b', 'vision-a'],
      visionBaseUrl: 'https://vision-a.example/v1beta/',
      apiKey: profileAKey,
    });
    assert.equal(createdA.status, 201, JSON.stringify(createdA.json));
    const profileA = createdA.json.profile;
    assert.match(profileA.id, /^rp_/);
    assert.equal(profileA.name, '主配置');
    assert.equal(profileA.baseUrl, 'https://profile-a.example');
    assert.equal(profileA.visionBaseUrl, 'https://vision-a.example');
    assert.equal(profileA.visionProtocol, 'gemini');
    assert.deepEqual(profileA.visionModels, [
      { model: 'vision-b', protocol: 'openai-chat' },
      { model: 'vision-a', protocol: 'gemini' },
    ]);
    assert.equal('apiKey' in profileA, false);
    assert.equal(profileA.keyConfigured, true);
    assert.equal(profileA.keyHint, '尾号 3456');
    assert.equal(JSON.stringify(createdA.json).includes(profileAKey), false);

    // 不填 Key 保存配置时复制当前生效 Key（这里来自 .env / config 默认值）。
    const createdB = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '备用配置',
      baseUrl: '',
      model: 'banana-3',
      protocol: 'gemini',
      version: 'auto',
      models: [{ model: 'banana-3', protocol: 'gemini' }],
      visionModel: '',
      visionBaseUrl: '',
    });
    assert.equal(createdB.status, 201, JSON.stringify(createdB.json));
    const profileB = createdB.json.profile;
    assert.equal(profileB.visionBaseUrl, '');
    assert.equal(profileB.visionProtocol, 'openai-chat');
    assert.deepEqual(profileB.visionModels, []);
    assert.equal(profileB.keyConfigured, true);
    assert.equal(profileB.keyHint, undefined);
    const storedProfiles = JSON.parse(readFileSync(profilesFile, 'utf8')) as {
      profiles: { id: string; apiKey?: string }[];
    };
    assert.equal(storedProfiles.profiles.find((item) => item.id === profileA.id)!.apiKey, profileAKey);
    assert.equal(storedProfiles.profiles.find((item) => item.id === profileB.id)!.apiKey, 'fake-key');

    const duplicate = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '主配置',
      model: 'tt-image-2.5',
      protocol: 'media',
    });
    assert.equal(duplicate.status, 400);
    assert.match(duplicate.json.error, /同名/);
    const invalid = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '坏配置',
      model: 'tt image',
      protocol: 'media',
    });
    assert.equal(invalid.status, 400);

    const list = await jsonRequest(port, 'GET', '/api/settings/relay/profiles');
    assert.equal(list.status, 200);
    assert.equal(list.json.profiles.length, 2);
    assert.equal(JSON.stringify(list.json).includes(profileAKey), false);
    assert.equal(JSON.stringify(list.json).includes('fake-key'), false);

    // 读取只返回脱敏配置，不改变当前生效设置。
    const activeBeforeRead = { ...config.relay };
    const fetched = await jsonRequest(port, 'GET', `/api/settings/relay/profiles/${profileA.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.profile.name, '主配置');
    assert.equal(fetched.json.profile.visionBaseUrl, 'https://vision-a.example');
    assert.equal(fetched.json.profile.visionProtocol, 'gemini');
    assert.deepEqual(fetched.json.profile.visionModels, [
      { model: 'vision-b', protocol: 'openai-chat' },
      { model: 'vision-a', protocol: 'gemini' },
    ]);
    assert.equal(JSON.stringify(fetched.json).includes(profileAKey), false);
    assert.deepEqual(config.relay, activeBeforeRead);
    assert.equal(existsSync(settingsFile), false);

    // 提交回填后的表单并引用配置 Key：完整切换地址、模型、协议、版本、列表、视觉模型/协议/列表/地址和 Key。
    const applied = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      baseUrl: fetched.json.profile.baseUrl,
      model: fetched.json.profile.model,
      protocol: fetched.json.profile.protocol,
      version: fetched.json.profile.version,
      models: fetched.json.profile.models,
      visionModel: fetched.json.profile.visionModel,
      visionProtocol: fetched.json.profile.visionProtocol,
      visionModels: fetched.json.profile.visionModels,
      visionBaseUrl: fetched.json.profile.visionBaseUrl,
      apiKeyFromProfileId: profileA.id,
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.equal(applied.json.relay.model, 'tt-image-3');
    assert.equal(applied.json.relay.baseUrl, 'https://profile-a.example');
    assert.equal(applied.json.relay.visionBaseUrl, 'https://vision-a.example');
    assert.equal(applied.json.relay.protocol, 'gemini');
    assert.equal(applied.json.relay.version, 'flare');
    assert.equal(applied.json.relay.visionProtocol, 'gemini');
    assert.deepEqual(applied.json.relay.visionModels, [
      { model: 'vision-b', protocol: 'openai-chat' },
      { model: 'vision-a', protocol: 'gemini' },
    ]);
    assert.equal(applied.json.relay.visionModelsOverride, true);
    assert.equal(applied.json.relay.keyConfigured, true);
    assert.equal(applied.json.relay.keyHint, '尾号 3456');
    assert.equal(JSON.stringify(applied.json).includes(profileAKey), false);
    const activeAfterApply = JSON.parse(readFileSync(settingsFile, 'utf8')) as {
      relay: {
        apiKey?: string;
        baseUrl?: string;
        models?: unknown[];
        visionModel?: string;
        visionProtocol?: string;
        visionModels?: unknown[];
        visionBaseUrl?: string;
      };
    };
    assert.equal(activeAfterApply.relay.apiKey, profileAKey);
    assert.equal(activeAfterApply.relay.baseUrl, 'https://profile-a.example');
    assert.equal(activeAfterApply.relay.visionModel, 'vision-a');
    assert.equal(activeAfterApply.relay.visionProtocol, 'gemini');
    assert.deepEqual(activeAfterApply.relay.visionModels, [
      { model: 'vision-b', protocol: 'openai-chat' },
      { model: 'vision-a', protocol: 'gemini' },
    ]);
    assert.equal(activeAfterApply.relay.visionBaseUrl, 'https://vision-a.example');
    assert.deepEqual(activeAfterApply.relay.models, [
      { model: 'tt-image-3', protocol: 'gemini' },
      { model: 'custom-a', protocol: 'openai-images' },
    ]);
    assert.equal(config.relay.apiKey, profileAKey);
    assert.equal(config.relay.visionBaseUrl, 'https://vision-a.example');

    // 显式输入 Key 优先于配置里的 Key。
    const explicitKey = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      model: 'tt-image-3',
      apiKey: 'override-key-999999',
      apiKeyFromProfileId: profileA.id,
    });
    assert.equal(explicitKey.status, 200);
    assert.equal(explicitKey.json.relay.keyHint, '尾号 9999');
    assert.equal(config.relay.apiKey, 'override-key-999999');

    // 引用的配置已被删除：报错且不修改当前生效设置。
    const activeBeforeMissing = readFileSync(settingsFile, 'utf8');
    const missingRef = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      model: 'banana-3',
      apiKeyFromProfileId: 'rp_missing',
    });
    assert.equal(missingRef.status, 400);
    assert.match(missingRef.json.error, /已不存在/);
    assert.equal(readFileSync(settingsFile, 'utf8'), activeBeforeMissing);

    // 覆盖保存：沿用该配置自己的 Key；新模型列表落地为完整快照。
    const updated = await jsonRequest(port, 'PUT', `/api/settings/relay/profiles/${profileA.id}`, {
      name: '主配置-更新',
      baseUrl: 'https://profile-a.example',
      model: 'tt-image-2.5',
      protocol: 'media',
      version: 'auto',
      models: [{ model: 'tt-image-2.5', protocol: 'media' }],
      visionModel: 'vision-b',
      visionBaseUrl: 'https://vision-b.example/v1/',
      apiKeyFromProfileId: profileA.id,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.profile.id, profileA.id);
    assert.equal(updated.json.profile.name, '主配置-更新');
    assert.equal(updated.json.profile.version, 'auto');
    assert.equal(updated.json.profile.visionBaseUrl, 'https://vision-b.example');
    // 更新请求未带视觉协议/列表：回退 openai-chat，列表由 visionModel 推导完整快照。
    assert.equal(updated.json.profile.visionProtocol, 'openai-chat');
    assert.deepEqual(updated.json.profile.visionModels, [{ model: 'vision-b', protocol: 'openai-chat' }]);
    assert.equal(updated.json.profile.keyConfigured, true);
    assert.equal(updated.json.profile.keyHint, '尾号 3456');
    assert.equal(JSON.stringify(updated.json).includes(profileAKey), false);
    const storedAfterUpdate = JSON.parse(readFileSync(profilesFile, 'utf8')) as {
      profiles: { id: string; apiKey?: string }[];
    };
    assert.equal(
      storedAfterUpdate.profiles.find((item) => item.id === profileA.id)!.apiKey,
      profileAKey,
    );

    const deleted = await jsonRequest(port, 'DELETE', `/api/settings/relay/profiles/${profileB.id}`);
    assert.equal(deleted.status, 200);
    assert.equal((await jsonRequest(port, 'GET', `/api/settings/relay/profiles/${profileB.id}`)).status, 404);

    // 恢复 .env 不清配置；之后仍可读取配置并应用其 Key。
    const profilesBeforeReset = readFileSync(profilesFile, 'utf8');
    const reset = await jsonRequest(port, 'DELETE', '/api/settings/relay');
    assert.equal(reset.status, 200);
    assert.equal(reset.json.relay.visionBaseUrl, '');
    assert.equal('visionBaseUrl' in config.relay, false);
    assert.equal(existsSync(settingsFile), false);
    assert.equal(readFileSync(profilesFile, 'utf8'), profilesBeforeReset);
    const afterReset = await jsonRequest(port, 'GET', '/api/settings/relay/profiles');
    assert.deepEqual(afterReset.json.profiles.map((item: { name: string }) => item.name), ['主配置-更新']);

    const reapplied = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      baseUrl: updated.json.profile.baseUrl,
      model: updated.json.profile.model,
      protocol: updated.json.profile.protocol,
      version: updated.json.profile.version,
      models: updated.json.profile.models,
      visionModel: updated.json.profile.visionModel,
      visionProtocol: updated.json.profile.visionProtocol,
      visionModels: updated.json.profile.visionModels,
      visionBaseUrl: updated.json.profile.visionBaseUrl,
      apiKeyFromProfileId: profileA.id,
    });
    assert.equal(reapplied.status, 200, JSON.stringify(reapplied.json));
    assert.equal(config.relay.apiKey, profileAKey);
    assert.equal(config.relay.model, 'tt-image-2.5');
    assert.equal(config.relay.protocol, 'media');
    assert.equal(config.relay.visionBaseUrl, 'https://vision-b.example');
    assert.equal(config.relay.visionProtocol, 'openai-chat');
    assert.deepEqual(reapplied.json.relay.visionModels, [{ model: 'vision-b', protocol: 'openai-chat' }]);

    await new Promise<void>((resolve) => server.close(() => resolve()));

    // 重启服务后仍从同一文件读到已保存配置。
    server = createPreviewServer({
      config: makeConfig(),
      assets: ASSETS,
      settings: new RelaySettingsStore(settingsFile, { ...config.relay }),
      relayProfiles: new FileRelayProfileStore(profilesFile),
      listRuns: () => [],
    });
    await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
    port = (server.address() as { port: number }).port;
    const restarted = await jsonRequest(port, 'GET', '/api/settings/relay/profiles');
    assert.equal(restarted.status, 200);
    assert.deepEqual(restarted.json.profiles.map((item: { name: string }) => item.name), ['主配置-更新']);
    assert.equal(restarted.json.profiles[0].keyConfigured, true);
    assert.equal(restarted.json.profiles[0].visionBaseUrl, 'https://vision-b.example');
    assert.equal(JSON.stringify(restarted.json).includes(profileAKey), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server saves, clears and mirrors a dedicated vision API key with profiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-vision-key-'));
  const settingsFile = join(dir, 'settings.local.json');
  const profilesFile = join(dir, 'relay-profiles.local.json');
  const config = makeConfig();
  const visionKey = 'vision-only-key-123456';
  const profileVisionKey = 'profile-vision-key-abcdef';
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    settings: new RelaySettingsStore(settingsFile, { ...config.relay }),
    relayProfiles: new FileRelayProfileStore(profilesFile),
    listRuns: () => [],
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const saved = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      visionModel: 'vision-a',
      visionApiKey: ` ${visionKey} `,
      clearApiKey: true,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.relay.visionConfigured, true);
    assert.equal(saved.json.relay.visionKeyConfigured, true);
    assert.equal(saved.json.relay.visionKeyHint, '尾号 3456');
    assert.equal(saved.json.relay.keyConfigured, false);
    assert.equal(JSON.stringify(saved.json).includes(visionKey), false);
    assert.equal(config.relay.visionApiKey, visionKey);
    assert.equal(config.relay.apiKey, undefined);
    assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).relay.visionApiKey, visionKey);

    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.relay.visionConfigured, true);
    assert.equal(boot.json.vision.available, true);
    assert.equal(JSON.stringify(boot.json).includes(visionKey), false);

    // 只改其他字段且未给视觉 Key 指令时保持现有独立 Key。
    const untouched = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      baseUrl: 'https://relay2.example',
    });
    assert.equal(untouched.status, 200, JSON.stringify(untouched.json));
    assert.equal(untouched.json.relay.visionKeyConfigured, true);
    assert.equal(config.relay.visionApiKey, visionKey);

    // 明确改用生图 Key 会删除独立 Key；生图中转 Key 仍为空，所以视觉也不可用。
    const cleared = await jsonRequest(port, 'PUT', '/api/settings/relay', { clearVisionApiKey: true });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal(cleared.json.relay.visionKeyConfigured, false);
    assert.equal(cleared.json.relay.visionConfigured, false);
    assert.equal('visionApiKey' in config.relay, false);
    assert.equal('visionApiKey' in JSON.parse(readFileSync(settingsFile, 'utf8')).relay, false);

    // 独立视觉 Key 可单独工作：清空生图 Key 后试衣仍被拒绝，但视觉可用。
    const visionOnly = await jsonRequest(port, 'PUT', '/api/settings/relay', { visionApiKey: visionKey });
    assert.equal(visionOnly.status, 200, JSON.stringify(visionOnly.json));
    assert.equal(visionOnly.json.relay.visionConfigured, true);
    const blocked = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      garmentIds: ['dress'],
    });
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.error, /RELAY_API_KEY/);

    const createdWithVision = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '视觉独立 Key',
      model: 'tt-image-2.5',
      protocol: 'media',
      visionModel: 'vision-a',
      visionBaseUrl: '',
      apiKey: 'relay-key-123456',
      visionApiKey: profileVisionKey,
    });
    assert.equal(createdWithVision.status, 201, JSON.stringify(createdWithVision.json));
    const profileWithVision = createdWithVision.json.profile;
    assert.equal(profileWithVision.visionKeyConfigured, true);
    assert.equal(profileWithVision.visionKeyHint, '尾号 cdef');
    assert.equal(JSON.stringify(createdWithVision.json).includes(profileVisionKey), false);

    const createdFallback = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '视觉沿用生图 Key',
      model: 'tt-image-2.5',
      protocol: 'media',
      clearVisionApiKey: true,
    });
    assert.equal(createdFallback.status, 201, JSON.stringify(createdFallback.json));
    const profileFallback = createdFallback.json.profile;
    assert.equal(profileFallback.visionKeyConfigured, false);
    const storedProfiles = JSON.parse(readFileSync(profilesFile, 'utf8')) as {
      profiles: Array<{ id: string; apiKey?: string; visionApiKey?: string }>;
    };
    assert.equal(
      storedProfiles.profiles.find((item) => item.id === profileWithVision.id)!.visionApiKey,
      profileVisionKey,
    );
    assert.equal(
      'visionApiKey' in storedProfiles.profiles.find((item) => item.id === profileFallback.id)!, false,
    );

    // 应用配置时精确复制该配置的独立视觉 Key。
    const appliedWithVision = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      visionApiKeyFromProfileId: profileWithVision.id,
    });
    assert.equal(appliedWithVision.status, 200, JSON.stringify(appliedWithVision.json));
    assert.equal(appliedWithVision.json.relay.visionKeyConfigured, true);
    assert.equal(config.relay.visionApiKey, profileVisionKey);

    // 应用不带独立视觉 Key 的配置会清除当前独立 Key，而不是继续沿用当前值。
    const appliedFallback = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      apiKey: 'relay-fallback-key-xyz',
      visionApiKeyFromProfileId: profileFallback.id,
    });
    assert.equal(appliedFallback.status, 200, JSON.stringify(appliedFallback.json));
    assert.equal(appliedFallback.json.relay.visionKeyConfigured, false);
    assert.equal(appliedFallback.json.relay.visionConfigured, true);
    assert.equal(appliedFallback.json.relay.keyConfigured, true);
    assert.equal('visionApiKey' in config.relay, false);

    // 覆盖配置时不传指令则复制当前生效的专用 Key；显式清除则不再保留。
    const copiedActive = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      visionApiKey: profileVisionKey,
    });
    assert.equal(copiedActive.status, 200, JSON.stringify(copiedActive.json));
    const copiedProfile = await jsonRequest(port, 'PUT', `/api/settings/relay/profiles/${profileFallback.id}`, {
      name: '视觉沿用生图 Key',
      model: 'tt-image-2.5',
      protocol: 'media',
      visionModel: 'vision-a',
      visionBaseUrl: '',
      apiKeyFromProfileId: profileFallback.id,
    });
    assert.equal(copiedProfile.status, 200, JSON.stringify(copiedProfile.json));
    assert.equal(copiedProfile.json.profile.visionKeyConfigured, true);
    assert.equal(copiedProfile.json.profile.visionKeyHint, '尾号 cdef');

    const clearedProfile = await jsonRequest(port, 'PUT', `/api/settings/relay/profiles/${profileFallback.id}`, {
      name: '视觉沿用生图 Key',
      model: 'tt-image-2.5',
      protocol: 'media',
      clearVisionApiKey: true,
      apiKeyFromProfileId: profileFallback.id,
    });
    assert.equal(clearedProfile.status, 200, JSON.stringify(clearedProfile.json));
    assert.equal(clearedProfile.json.profile.visionKeyConfigured, false);

    // 互斥指令、非法类型和失效来源都返回 400 且不改动当前配置。
    const beforeInvalid = readFileSync(settingsFile, 'utf8');
    for (const body of [
      { visionApiKey: 42 },
      { clearVisionApiKey: 'yes' },
      { visionApiKeyFromProfileId: 42 },
      { visionApiKey: 'new-key-123456', clearVisionApiKey: true },
      { visionApiKey: 'new-key-123456', visionApiKeyFromProfileId: profileWithVision.id },
      { clearVisionApiKey: true, visionApiKeyFromProfileId: profileWithVision.id },
      { visionApiKeyFromProfileId: 'rp_missing' },
    ]) {
      const bad = await jsonRequest(port, 'PUT', '/api/settings/relay', body);
      assert.equal(bad.status, 400, JSON.stringify(body));
    }
    assert.equal(readFileSync(settingsFile, 'utf8'), beforeInvalid);

    const badProfile = await jsonRequest(port, 'POST', '/api/settings/relay/profiles', {
      name: '冲突配置',
      model: 'tt-image-2.5',
      protocol: 'media',
      visionApiKey: 'new-key-123456',
      clearVisionApiKey: true,
    });
    assert.equal(badProfile.status, 400);
    assert.equal(JSON.stringify((await jsonRequest(port, 'GET', '/api/settings/relay/profiles')).json).includes(profileVisionKey), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server rejects relay settings changes when no settings store is wired', async () => {
  const server = createPreviewServer({ config: makeConfig(), assets: ASSETS, listRuns: () => [] });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const response = await jsonRequest(port, 'PUT', '/api/settings/relay', { model: 'tt-image-3' });
    assert.equal(response.status, 500);
    assert.match(response.json.error, /设置未初始化/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('pose jobs run in the background, are visible after refresh and can be cancelled by deleting the model', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-pose-jobs-'));
  const models = new ModelStore(dir, ASSETS, null);
  const calls: string[] = [];
  let firstGate: { resolve: () => void } | undefined;
  let gateBlocked = true;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    generatePose: async ({ modelId, preset }) => {
      calls.push(preset.id);
      if (gateBlocked) {
        gateBlocked = false;
        await new Promise<void>((resolve) => {
          firstGate = { resolve };
        });
      }
      const record: PoseRunRecord = {
        kind: 'pose',
        runId: `pose-job-${preset.id}`,
        modelId,
        presetId: preset.id,
        provider: 'relay',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '后台测试姿势',
      };
      return { record, image: await tinyJpeg() };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const waitJob = async (): Promise<any> => {
    const startedAt = Date.now();
    for (;;) {
      const response = await jsonRequest(port, 'GET', '/api/pose-jobs');
      const job = response.json.jobs?.[0];
      if (job && job.active === false) return job;
      if (Date.now() - startedAt > 3000) throw new Error('等待后台任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const created = await jsonRequest(port, 'POST', '/api/models', { name: '后台模特', dataUrl: await jpegDataUrl() });
    const model = created.json.model;

    const badBoth = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      presetIds: ['side-45'],
      customPrompt: '叉腰',
    });
    assert.equal(badBoth.status, 400);
    const badPreset = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, { presetIds: ['nope'] });
    assert.equal(badPreset.status, 400);
    const builtin = await jsonRequest(port, 'POST', '/api/models/modelFemale/pose-jobs', { presetIds: ['side-45'] });
    assert.equal(builtin.status, 409);
    const empty = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {});
    assert.equal(empty.status, 400);
    assert.equal(calls.length, 0);

    const started = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      presetIds: ['side-45', 'walking'],
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(started.json.job.active, true);
    assert.deepEqual(started.json.job.items.map((item: any) => item.status), ['running', 'waiting']);
    assert.ok(started.json.budget);
    assert.equal(calls.length, 1);
    assert.equal(models.get(model.id)?.poses.length, 1, '任务返回时姿势还没写进模特库');

    // 生成还在进行时再次启动同一模特会被拒绝。
    const conflict = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, { presetIds: ['hand-hip'] });
    assert.equal(conflict.status, 409);

    // 刷新页面时的 bootstrap 和轮询接口都能看到进行中的任务。
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.poseJobs[0].modelId, model.id);
    assert.equal(boot.json.poseJobs[0].active, true);
    const polling = await jsonRequest(port, 'GET', '/api/pose-jobs');
    assert.equal(polling.json.jobs.length, 1);
    assert.deepEqual(polling.json.jobs[0].items.map((item: any) => item.status), ['running', 'waiting']);

    firstGate!.resolve();
    const done = await waitJob();
    assert.deepEqual(done.items.map((item: any) => item.status), ['succeeded', 'succeeded']);
    assert.ok(done.items.every((item: any) => item.pose && item.sourcePoseId === 'source'));
    assert.equal(models.get(model.id)?.poses.length, 3);

    const bootAfter = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(bootAfter.json.poseJobs[0].active, false);
    assert.equal(bootAfter.json.catalog.models.find((item: any) => item.id === model.id).poses.length, 3);

    // 已生成过的预设不能再放进新任务。
    const regenerate = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, { presetIds: ['side-45'] });
    assert.equal(regenerate.status, 409);

    // 删除模特会取消正在跑的任务：正在跑的这张失败，排队中的直接取消。
    gateBlocked = true;
    const running = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      presetIds: ['hand-hip', 'weight-shift'],
    });
    assert.equal(running.status, 200, JSON.stringify(running.json));
    assert.equal(running.json.job.active, true);
    const removed = await jsonRequest(port, 'DELETE', `/api/models/${model.id}`);
    assert.equal(removed.status, 200);
    firstGate!.resolve();
    const finalJob = await waitJob();
    assert.deepEqual(finalJob.items.map((item: any) => item.status), ['failed', 'cancelled']);
    assert.equal(finalJob.items[0].error && /模特|找不到/.test(finalJob.items[0].error), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custom pose jobs keep the Chinese label for photo-recognized actions', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-pose-custom-label-'));
  const models = new ModelStore(dir, ASSETS, null);
  const presets: Array<{ name: string; prompt: string }> = [];
  const poseReferences: Array<Buffer | undefined> = [];
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    generatePose: async ({ modelId, preset, poseReference }) => {
      presets.push({ name: preset.name, prompt: preset.prompt });
      poseReferences.push(poseReference);
      const record: PoseRunRecord = {
        kind: 'pose',
        runId: `pose-label-${presets.length}`,
        modelId,
        presetId: preset.id,
        provider: 'relay',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '自定义动作',
      };
      return { record, image: await tinyJpeg() };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const waitLastJob = async (): Promise<any> => {
    const startedAt = Date.now();
    for (;;) {
      const response = await jsonRequest(port, 'GET', '/api/pose-jobs');
      const jobs = response.json.jobs ?? [];
      const job = jobs[jobs.length - 1];
      if (job && job.active === false) return job;
      if (Date.now() - startedAt > 3000) throw new Error('等待后台任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const created = await jsonRequest(port, 'POST', '/api/models', { name: '动作模特', dataUrl: await jpegDataUrl() });
    const model = created.json.model;
    const referenceDataUrl = await jpegDataUrl();

    const started = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      customPrompt: 'standing with right hand on hip, looking toward the camera',
      customLabel: '侧身叉腰',
      poseReference: referenceDataUrl,
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal('poseReference' in started.json.job.items[0], false);
    const job = await waitLastJob();
    assert.equal(job.items[0].status, 'succeeded');
    assert.equal(job.items[0].pose.label, '自定义：侧身叉腰');
    assert.equal(job.items[0].pose.customPrompt, 'standing with right hand on hip, looking toward the camera');
    assert.equal('poseReference' in job.items[0], false);
    assert.doesNotMatch(JSON.stringify(job), /poseReference/);
    assert.ok(Buffer.isBuffer(poseReferences[0]) && poseReferences[0]!.length > 0);
    // 任务执行时重建的预设也保留了中文标签。
    assert.deepEqual(presets[0], {
      name: '自定义：侧身叉腰',
      prompt: 'standing with right hand on hip, looking toward the camera',
    });

    // 同步接口同样支持 customLabel 和照片参考图。
    const sync = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, {
      customPrompt: 'hand on hip',
      customLabel: '  叉腰  ',
      poseReference: referenceDataUrl,
    });
    assert.equal(sync.status, 200, JSON.stringify(sync.json));
    assert.equal(sync.json.pose.label, '自定义：叉腰');
    assert.equal(sync.json.pose.customPrompt, 'hand on hip');
    assert.ok(Buffer.isBuffer(poseReferences[1]) && poseReferences[1]!.length > 0);

    // 参考图只能配自定义动作，且必须是合法图片。
    const presetWithReference = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      presetIds: ['weight-shift'],
      poseReference: referenceDataUrl,
    });
    assert.equal(presetWithReference.status, 400);
    const syncPresetWithReference = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, {
      presetId: 'relaxed-front',
      poseReference: referenceDataUrl,
    });
    assert.equal(syncPresetWithReference.status, 400);
    const badReference = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      customPrompt: 'hand on hip',
      poseReference: 'data:text/plain;base64,AAAA',
    });
    assert.equal(badReference.status, 400);

    // 预设任务带 customLabel 时忽略，不影响标签。
    const presetJob = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, {
      presetIds: ['walking'],
      customLabel: '不该生效',
    });
    assert.equal(presetJob.status, 200, JSON.stringify(presetJob.json));
    assert.equal(presetJob.json.job.items[0].label, '自然行走');
    const presetDone = await waitLastJob();
    assert.equal(presetDone.items[0].status, 'succeeded');
    assert.equal(presetDone.items[0].label, '自然行走');
    assert.equal(presetDone.items[0].pose.label, '自然行走');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tryon selection still caps garments at 9 and splits only the 16-image overflow into a chain', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-chain-web-'));
  const uploadsDir = join(dir, 'uploads');
  const store = new WardrobeStore(join(dir, 'wardrobe'));
  const items: WardrobeItem[] = [];
  for (let index = 0; index < 9; index += 1) {
    items.push(await store.add(
      { subcategory: 'tshirt', color: `颜色${index}`, garmentAttributes: { fit: 'regular' } },
      { front: await tinyJpeg('#336699') },
    ));
  }
  assert.throws(
    () => parseTryonSelection({
      personId: 'modelFemale',
      wardrobeSelections: items.map((item) => ({ itemId: item.id, variantId: item.variants[0]!.id })),
      upload: { dataUrl: 'data:image/jpeg;base64,AAAA', subcategory: 'jeans' },
    }, store),
    /最多同时选择 9 件衣服/,
  );

  let releaseGate: (() => void) | undefined;
  let seenChain: TryonChainPlan | undefined;
  const progress: Array<[number, number]> = [];
  const record: RunRecord = {
    kind: 'tryon',
    runId: 'chain-web-1',
    caseId: 'web-tryon-chain',
    provider: 'relay',
    mode: 'outfit',
    startedAt: '2026-12-25T04:00:00.000Z',
    finishedAt: '2026-12-25T04:00:20.000Z',
    durationMs: 20_000,
    status: 'succeeded',
    estimatedCostCny: 0.1,
    actualCostCny: 0.08,
    resultFile: 'runs/chain-web-1/result.jpg',
    estimatedSummary: '链式试衣',
    stageCount: 2,
  };
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [record],
    refreshReport: () => undefined,
    uploadsDir,
    allowedRoots: [dir],
    execute: async () => {
      throw new Error('单步执行不应被调用');
    },
    executeTryonChain: async (chain, _config, options) => {
      seenChain = chain;
      options?.onProgress?.(1, 2);
      progress.push([1, 2]);
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      options?.onProgress?.(2, 2);
      progress.push([2, 2]);
      return record;
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const waitJob = async (): Promise<any> => {
    const startedAt = Date.now();
    for (;;) {
      const response = await jsonRequest(port, 'GET', '/api/tryon-jobs');
      const job = response.json.jobs?.[0];
      if (job && job.status !== 'running') return job;
      if (Date.now() - startedAt > 3000) throw new Error('等待后台试衣任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const started = await jsonRequest(port, 'POST', '/api/tryon-jobs', {
      personId: 'modelFemale',
      wardrobeSelections: items.map((item) => ({ itemId: item.id, variantId: item.variants[0]!.id })),
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(seenChain?.split, true);
    assert.equal(seenChain?.stages.length, 2);
    assert.equal(seenChain?.totalEstimatedCostCny, 0.1);
    assert.deepEqual(started.json.job.progress, { current: 1, total: 2 });

    const polling = await jsonRequest(port, 'GET', '/api/tryon-jobs');
    assert.deepEqual(polling.json.jobs[0].progress, { current: 1, total: 2 });

    releaseGate!();
    const done = await waitJob();
    assert.equal(done.status, 'succeeded');
    assert.equal(done.result.record.stageCount, 2);
    assert.deepEqual(progress, [[1, 2], [2, 2]]);

    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.history.length, 1);
    assert.equal(boot.json.history[0].stageCount, 2);
    assert.equal(boot.json.history[0].estimatedCostCny, 0.1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tryon jobs run in the background, survive refresh and hide reserved history rows', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-tryon-jobs-'));
  const uploadsDir = join(dir, 'uploads');
  let gateResolve: (() => void) | undefined;
  let gateBlocked = true;
  let calls = 0;
  const records: StoredRunRecord[] = [];
  const base = (runId: string) => ({
    kind: 'tryon' as const,
    runId,
    caseId: 'web-tryon-job',
    provider: 'relay' as const,
    mode: 'single' as const,
    startedAt: '2026-12-23T04:00:00.000Z',
    finishedAt: '2026-12-23T04:00:10.000Z',
    durationMs: 10_000,
    estimatedCostCny: 0.05,
    resultFile: `runs/${runId}/result.jpg`,
    estimatedSummary: '后台试衣',
  });
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    listRuns: () => records,
    refreshReport: () => undefined,
    uploadsDir,
    execute: async () => {
      calls += 1;
      const runId = `web-job-${calls}`;
      records.push({ ...base(runId), status: 'reserved' });
      if (gateBlocked) {
        gateBlocked = false;
        await new Promise<void>((resolve) => {
          gateResolve = resolve;
        });
      }
      const record: RunRecord = { ...base(runId), status: 'succeeded' };
      records.push(record);
      return record;
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const waitJob = async (): Promise<any> => {
    const startedAt = Date.now();
    for (;;) {
      const response = await jsonRequest(port, 'GET', '/api/tryon-jobs');
      const job = response.json.jobs?.[0];
      if (job && job.status !== 'running') return job;
      if (Date.now() - startedAt > 3000) throw new Error('等待后台试衣任务结束超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    const bad = await jsonRequest(port, 'POST', '/api/tryon-jobs', { personId: 'modelFemale', garmentIds: [] });
    assert.equal(bad.status, 400);
    assert.equal(calls, 0);

    const started = await jsonRequest(port, 'POST', '/api/tryon-jobs', {
      personId: 'modelFemale',
      garmentIds: ['topTee'],
      upload: { dataUrl: await jpegDataUrl(), filename: 'coat.png', subcategory: 'jeans' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(started.json.job.status, 'running');
    assert.ok(started.json.budget);
    assert.equal(calls, 1);
    // 上传图在入队时就已落盘，后台执行不依赖请求连接。
    assert.equal(readdirSync(uploadsDir).length, 1);

    const conflict = await jsonRequest(port, 'POST', '/api/tryon-jobs', {
      personId: 'modelFemale',
      garmentIds: ['topTee'],
    });
    assert.equal(conflict.status, 409);
    assert.equal(calls, 1);

    // 刷新页面：bootstrap 和轮询都能看到进行中的任务；历史里不出现预留中的行。
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.tryonJobs.length, 1);
    assert.equal(boot.json.tryonJobs[0].status, 'running');
    assert.equal(boot.json.history.length, 0);
    const polling = await jsonRequest(port, 'GET', '/api/tryon-jobs');
    assert.equal(polling.json.jobs[0].id, started.json.job.id);

    gateResolve!();
    const done = await waitJob();
    assert.equal(done.status, 'succeeded');
    assert.ok(done.finishedAt);
    assert.equal(done.result.record.runId, 'web-job-1');
    assert.equal(done.result.resultUrl, '/media/run/web-job-1/result');
    assert.equal(done.result.downloadUrl, '/media/run/web-job-1/result?download=1');

    const bootAfter = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(bootAfter.json.tryonJobs[0].status, 'succeeded');
    assert.equal(bootAfter.json.history.length, 1);
    assert.equal(bootAfter.json.history[0].runId, 'web-job-1');

    // 完成后可以再提交；旧的同步接口仍按原结构返回。
    const legacy = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: 'modelFemale',
      garmentIds: ['dress'],
    });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
    assert.equal(legacy.json.record.runId, 'web-job-2');
    assert.equal(legacy.json.resultUrl, '/media/run/web-job-2/result');
    assert.ok(legacy.json.budget);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server parses a photo into wardrobe candidates and regenerates a garment image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-photo-parse-'));
  const store = new WardrobeStore(dir);
  const base = makeConfig();
  const config = { ...base, relay: { ...base.relay, visionModel: 'gemini-2.5-flash' } };
  const seenVisionModels: Array<string | undefined> = [];
  const seenRegenerate: Array<{ subcategory: string; color?: string; pattern?: string; detailCount: number }> = [];
  let includeReference = true;
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
    parseWardrobePhoto: async (input) => {
      seenVisionModels.push(input.config.relay.visionModel);
      return {
        record: {
          kind: 'vision',
          runId: 'vision-1',
          provider: 'relay',
          model: 'gemini-2.5-flash',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: '视觉识别 1 件 · gemini-2.5-flash',
          itemCount: 1,
        },
        candidates: [
          {
            subcategory: 'tshirt',
            category: 'tops',
            color: '白色',
            cropped: false,
            image: await tinyJpeg('#ffffff'),
          },
        ],
        warnings: ['提示'],
        action: {
          label: '坐椅叉腰',
          prompt: 'sitting on a wooden chair with right hand on hip',
          props: [{ label: '木椅', description: 'a wooden chair', bbox: [200, 500, 800, 950] }],
        },
        ...(includeReference ? { poseReference: await tinyJpeg('#ff0000') } : {}),
      };
    },
    generateGarmentImage: async (input) => {
      seenRegenerate.push({
        subcategory: input.subcategory,
        color: input.color,
        pattern: input.pattern,
        detailCount: input.detailImages?.length ?? 0,
      });
      return {
        record: {
          kind: 'garment',
          runId: 'garment-1',
          provider: 'relay',
          model: 'tt-image-2.5',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: '单品图 T恤 白色 · tt-image-2.5',
          subcategory: input.subcategory,
          color: input.color,
        },
        image: await tinyJpeg('#00ff00'),
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const parsed = await jsonRequest(port, 'POST', '/api/wardrobe/parse-photo', { image: await jpegDataUrl() });
    assert.equal(parsed.status, 200);
    assert.deepEqual(parsed.json.warnings, ['提示']);
    assert.equal(parsed.json.candidates.length, 1);
    assert.equal(parsed.json.candidates[0].index, 0);
    assert.equal(parsed.json.candidates[0].subcategory, 'tshirt');
    assert.equal(parsed.json.candidates[0].category, 'tops');
    assert.equal(parsed.json.candidates[0].color, '白色');
    assert.equal(parsed.json.candidates[0].cropped, false);
    assert.match(parsed.json.candidates[0].image, /^data:image\/jpeg;base64,/);
    assert.equal(parsed.json.action.label, '坐椅叉腰');
    assert.equal(parsed.json.action.prompt, 'sitting on a wooden chair with right hand on hip');
    assert.deepEqual(parsed.json.action.props, [{ label: '木椅', description: 'a wooden chair', bbox: [200, 500, 800, 950] }]);
    assert.match(parsed.json.action.referenceImage, /^data:image\/jpeg;base64,/);

    // 没有参考图时 action 保持 { label, prompt, props } 原样。
    includeReference = false;
    const parsedWithout = await jsonRequest(port, 'POST', '/api/wardrobe/parse-photo', { image: await jpegDataUrl() });
    assert.equal(parsedWithout.status, 200);
    assert.deepEqual(parsedWithout.json.action, {
      label: '坐椅叉腰',
      prompt: 'sitting on a wooden chair with right hand on hip',
      props: [{ label: '木椅', description: 'a wooden chair', bbox: [200, 500, 800, 950] }],
    });
    assert.deepEqual(seenVisionModels, ['gemini-2.5-flash', 'gemini-2.5-flash']);

    assert.equal((await jsonRequest(port, 'POST', '/api/wardrobe/parse-photo', {})).status, 400);
    assert.equal(
      (await jsonRequest(port, 'POST', '/api/wardrobe/parse-photo', { image: 'data:text/plain;base64,AAAA' })).status,
      400,
    );

    const regenerated = await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', {
      image: await jpegDataUrl(),
      subcategory: 'tshirt',
      color: ' 白色 ',
    });
    assert.equal(regenerated.status, 200);
    assert.match(regenerated.json.image, /^data:image\/jpeg;base64,/);
    assert.deepEqual(seenRegenerate, [{ subcategory: 'tshirt', color: '白色', pattern: undefined, detailCount: 0 }]);

    const withDetails = await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', {
      image: await jpegDataUrl(),
      subcategory: 'tshirt',
      details: [await jpegDataUrl(), await jpegDataUrl()],
    });
    assert.equal(withDetails.status, 200);
    assert.deepEqual(seenRegenerate[1], { subcategory: 'tshirt', color: undefined, pattern: undefined, detailCount: 2 });

    // pattern 去掉首尾空格后下发；新的具体鞋型细分也通过校验。
    const withPattern = await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', {
      image: await jpegDataUrl(),
      subcategory: 'sneakers',
      color: '白色',
      pattern: ' 条纹 ',
    });
    assert.equal(withPattern.status, 200);
    assert.deepEqual(seenRegenerate[2], { subcategory: 'sneakers', color: '白色', pattern: '条纹', detailCount: 0 });

    const tooManyDetails = await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', {
      image: await jpegDataUrl(),
      subcategory: 'tshirt',
      details: Array.from({ length: 5 }, () => 'data:image/jpeg;base64,AAAA'),
    });
    assert.equal(tooManyDetails.status, 400);
    assert.match(tooManyDetails.json.error, /细节图最多/);
    assert.equal(
      (await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', {
        image: await jpegDataUrl(),
        subcategory: 'tshirt',
        details: 'not-an-array',
      })).status,
      400,
    );
    assert.equal(seenRegenerate.length, 3);

    assert.equal(
      (await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', { image: await jpegDataUrl(), subcategory: 'nope' })).status,
      400,
    );
    assert.equal(
      (await jsonRequest(port, 'POST', '/api/wardrobe/regenerate-garment', { subcategory: 'tshirt' })).status,
      400,
    );

    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.deepEqual(boot.json.vision, { available: true, model: 'gemini-2.5-flash' });
    assert.equal(boot.json.relay.visionModel, 'gemini-2.5-flash');
    assert.equal(boot.json.relay.visionConfigured, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server reports photo parse errors: unconfigured vision model is 409, failed parse is 502', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-photo-parse-fail-'));
  const store = new WardrobeStore(dir);
  const plain = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => plain.listen(0, WEB_HOST, resolve));
  const plainPort = (plain.address() as { port: number }).port;
  const failing = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
    parseWardrobePhoto: async () => ({
      record: {
        kind: 'vision',
        runId: 'vision-fail',
        provider: 'relay',
        model: 'gemini-2.5-flash',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        status: 'failed',
        estimatedCostCny: 0.05,
        estimatedSummary: '视觉识别 0 件 · gemini-2.5-flash',
        error: '视觉模型返回的 JSON 无法解析',
        itemCount: 0,
      },
      candidates: [],
      warnings: [],
      action: null,
    }),
  });
  await new Promise<void>((resolve) => failing.listen(0, WEB_HOST, resolve));
  const failingPort = (failing.address() as { port: number }).port;
  try {
    const unconfigured = await jsonRequest(plainPort, 'POST', '/api/wardrobe/parse-photo', { image: await jpegDataUrl() });
    assert.equal(unconfigured.status, 409);
    assert.match(unconfigured.json.error, /视觉模型未配置/);
    const boot = await jsonRequest(plainPort, 'GET', '/api/bootstrap');
    assert.deepEqual(boot.json.vision, { available: false });

    const failed = await jsonRequest(failingPort, 'POST', '/api/wardrobe/parse-photo', { image: await jpegDataUrl() });
    assert.equal(failed.status, 502);
    assert.match(failed.json.error, /JSON/);
  } finally {
    await new Promise<void>((resolve) => plain.close(() => resolve()));
    await new Promise<void>((resolve) => failing.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('photo parse stream serves NDJSON only when stream is requested and keeps early errors as JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-stream-'));
  const store = new WardrobeStore(dir);
  const baseConfig = makeConfig();
  const config = { ...baseConfig, relay: { ...baseConfig.relay, visionModel: 'gemini-2.5-flash' } };
  let mode: 'ok' | 'unsupported' = 'ok';
  const record: WardrobeRunRecord = {
    kind: 'vision',
    runId: 'vision-stream-1',
    provider: 'relay',
    model: 'gemini-2.5-flash',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 5,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: '视觉识别 1 件 · gemini-2.5-flash',
    itemCount: 1,
  };
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
    streamWardrobePhoto: async function* (): AsyncGenerator<VisionStreamEvent, void, void> {
      if (mode === 'unsupported') throw new RunBlockedError('视觉模型未配置，请联系管理员', 409);
      yield { type: 'start', runId: record.runId, model: record.model };
      yield {
        type: 'candidate',
        index: 0,
        candidate: {
          subcategory: 'tshirt',
          category: 'tops',
          color: '白色',
          cropped: false,
          image: await tinyJpeg('#ffffff'),
        },
      };
      yield {
        type: 'done',
        warnings: ['提示'],
        action: { label: '侧身叉腰', prompt: 'standing with right hand on hip', props: [] },
        poseReference: await tinyJpeg('#ff0000'),
        record,
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const streamed = await textRequest(port, 'POST', '/api/wardrobe/parse-photo', {
      image: await jpegDataUrl(),
      stream: true,
    });
    assert.equal(streamed.status, 200);
    assert.match(String(streamed.headers['content-type']), /application\/x-ndjson/);
    assert.match(String(streamed.headers['cache-control']), /no-transform/);
    assert.equal(streamed.headers['x-accel-buffering'], 'no');
    const events = streamed.text.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.type), ['start', 'candidate', 'done']);
    assert.match(events[1].candidate.image, /^data:image\/jpeg;base64,/);
    assert.deepEqual(events[2].warnings, ['提示']);
    assert.equal(events[2].action.label, '侧身叉腰');
    assert.deepEqual(events[2].action.props, []);
    assert.match(events[2].action.referenceImage, /^data:image\/jpeg;base64,/);

    // 流式模式下的预处理错误在写响应头之前抛出，仍按普通 JSON 错误返回。
    mode = 'unsupported';
    const failed = await jsonRequest(port, 'POST', '/api/wardrobe/parse-photo', {
      image: await jpegDataUrl(),
      stream: true,
    });
    assert.equal(failed.status, 409);
    assert.match(failed.json.error, /视觉模型未配置/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTryonCase carries the model preserve prompt into tryon options', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-preserve-prompt-'));
  try {
    const models = new ModelStore(dir, ASSETS, null);
    const model = await models.add(
      { name: '带关键词' },
      decodeUploadDataUrl(await jpegDataUrl()),
      { preservePrompt: '右眼角有痣，脸型偏圆' },
    );
    const built = await buildTryonCase(
      { personId: model.id, poseId: 'source', garmentIds: ['topTee'], wardrobeIds: [] },
      ASSETS,
      undefined,
      models,
    );
    assert.equal(built.testCase.options?.preservePrompt, '右眼角有痣，脸型偏圆');

    const plain = await buildTryonCase({ personId: 'modelFemale', garmentIds: ['topTee'], wardrobeIds: [], poseId: 'front' }, ASSETS, undefined, models);
    assert.equal(plain.testCase.options?.preservePrompt, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tryon selection uses the requested wardrobe variant image and label', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-tryon-variants-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-tryon-variants-uploads-'));
  try {
    const store = new WardrobeStore(dir);
    const item = await store.add(
      { subcategory: 'tshirt', brand: 'UNIQLO', color: '黑色', garmentAttributes: { fit: 'loose' } },
      { front: await tinyJpeg('#111111') },
    );
    const withVariant = await store.addVariant(
      item.id,
      { color: '白色', pattern: '碎花' },
      { front: await tinyJpeg('#ffffff') },
    );
    const variantId = withVariant!.variants[1]!.id;
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      wardrobeSelections: [{ itemId: item.id, variantId }],
    }, store);
    assert.deepEqual(selection.wardrobeVariants, { [item.id]: variantId });

    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    const garment = built.testCase.garmentImages[0]!;
    assert.match(String(garment.asset), new RegExp(`-wd-${item.id}-${variantId}$`));
    assert.match(garment.label!, /白色 · 碎花/);
    assert.match(garment.detail!, /"白色".*"碎花"/);

    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeSelections: [{ itemId: item.id, variantId: 'wv-missing' }],
      }, store),
      (error: unknown) => (error as WebError).details?.code === 'WARDROBE_VARIANTS_MISSING',
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: [item.id],
        wardrobeSelections: [{ itemId: item.id, variantId }],
      }, store),
      /只能提供一种/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('preview server manages wardrobe variants through item-scoped routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-variants-'));
  const store = new WardrobeStore(dir);
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/wardrobe', {
      subcategory: 'tshirt',
      color: '黑色',
      pattern: '纯色',
      images: { front: await jpegDataUrl('#111111') },
    });
    const item = created.json.item;
    assert.equal(item.variants.length, 1);
    assert.equal(item.variants[0].id, 'main');

    const added = await jsonRequest(port, 'POST', `/api/wardrobe/${item.id}/variants`, {
      color: '白色',
      pattern: '条纹',
      images: { front: await jpegDataUrl('#ffffff'), details: [await jpegDataUrl('#0000ff')] },
    });
    assert.equal(added.status, 200);
    const variant = added.json.item.variants[1];
    assert.equal(variant.label, '白色 · 条纹');
    assert.match(variant.images.front, /variant=wv-/);
    const imageRes = await jsonRequest(port, 'GET', variant.images.front);
    assert.equal(imageRes.status, 200);
    assert.equal(added.json.item.color, '黑色');

    const updated = await jsonRequest(port, 'PUT', `/api/wardrobe/${item.id}/variants/${variant.id}`, {
      color: '米白',
      pattern: '小碎花',
      images: { front: await jpegDataUrl('#eeeeee') },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.item.variants[1].label, '米白 · 小碎花');
    assert.equal(updated.json.item.variants[1].color, '米白');

    const removed = await jsonRequest(port, 'DELETE', `/api/wardrobe/${item.id}/variants/main`);
    assert.equal(removed.status, 200);
    assert.equal(removed.json.item.variants.length, 1);
    assert.equal(removed.json.item.color, '米白');
    const last = await jsonRequest(port, 'DELETE', `/api/wardrobe/${item.id}/variants/${variant.id}`);
    assert.equal(last.status, 400);
    assert.match(last.json.error, /至少保留一个配色/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server imports a photo as a pose after the full-body check', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-pose-import-'));
  const models = new ModelStore(dir, ASSETS, null);
  const generateCalls: string[] = [];
  const tryonCalls: Array<{ personFile?: string }> = [];
  const fakeRecord: RunRecord = {
    kind: 'tryon',
    runId: 'web-import-run',
    caseId: 'web-import',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:30.000Z',
    durationMs: 30_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    estimatedSummary: '中转 single · 导入姿势测试',
  };
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    execute: async (plan, _config, assets) => {
      const ref = plan.testCase.person;
      const file = typeof ref === 'string' ? assets[ref]?.file : undefined;
      tryonCalls.push({ personFile: file });
      return { ...fakeRecord, caseId: plan.testCase.id };
    },
    generatePose: async ({ modelId, preset, style }) => {
      generateCalls.push(preset.id);
      const record: PoseRunRecord = {
        kind: 'pose',
        runId: `pose-test-${preset.id}`,
        modelId,
        presetId: preset.id,
        style,
        provider: 'relay',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '导入测试姿势',
      };
      return { record, image: await tinyJpeg('#00ff00') };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/models', {
      name: '导入姿势的我',
      dataUrl: await jpegDataUrl('#336699'),
    });
    assert.equal(created.status, 200);
    const model = created.json.model;
    const jobsBefore = await jsonRequest(port, 'GET', '/api/pose-jobs');

    const imported = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {
      dataUrl: await jpegDataUrl('#00ff00'),
    });
    assert.equal(imported.status, 200);
    const pose = imported.json.pose;
    assert.equal(pose.presetId, 'imported');
    assert.equal(pose.generated, false);
    assert.equal(pose.source, false);
    assert.equal(pose.label, '导入照片 1');
    assert.equal(imported.json.sourcePoseId, 'source');
    assert.equal(generateCalls.length, 0);
    assert.equal((await jsonRequest(port, 'GET', pose.mediaUrl)).status, 200);

    const jobsAfter = await jsonRequest(port, 'GET', '/api/pose-jobs');
    assert.deepEqual(jobsAfter.json.jobs, jobsBefore.json.jobs);
    assert.deepEqual(jobsAfter.json.budget, jobsBefore.json.budget);

    const again = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {
      dataUrl: await jpegDataUrl('#0000ff'),
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.pose.label, '导入照片 2');
    assert.notEqual(again.json.pose.id, pose.id);

    // 导入的 presetId 不是 AI 预设，生成接口不接受；正常预设照常生成。
    const importedAsAi = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { presetId: 'imported' });
    assert.equal(importedAsAi.status, 400);
    const generated = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses`, { presetId: 'side-45' });
    assert.equal(generated.status, 200);
    assert.deepEqual(generateCalls, ['side-45']);

    const tryon = await jsonRequest(port, 'POST', '/api/tryon', {
      personId: model.id,
      poseId: pose.id,
      garmentIds: ['topTee'],
    });
    assert.equal(tryon.status, 200);
    assert.match(tryonCalls[0]!.personFile ?? '', /-person\.jpg$/);

    const deleted = await jsonRequest(port, 'DELETE', `/api/models/${model.id}/poses/${pose.id}`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.sourcePoseId, 'source');
    assert.equal((await jsonRequest(port, 'GET', pose.mediaUrl)).status, 404);

    assert.equal((await jsonRequest(port, 'POST', '/api/models/modelFemale/poses/import', {
      dataUrl: await jpegDataUrl('#00ff00'),
    })).status, 409);
    assert.equal((await jsonRequest(port, 'POST', '/api/models/md-missing/poses/import', {
      dataUrl: await jpegDataUrl('#00ff00'),
    })).status, 404);
    assert.equal((await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {})).status, 400);
    assert.equal((await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {
      dataUrl: 'data:text/plain;base64,aGVsbG8=',
    })).status, 400);
    const badBytes = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {
      dataUrl: `data:image/jpeg;base64,${Buffer.from('not an image').toString('base64')}`,
    });
    assert.equal(badBytes.status, 400);
    assert.equal(models.get(model.id)?.poses.filter((item) => item.presetId === 'imported').length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pose import still works while an AI pose job is running for the same model', async () => {
  mkdirSync(RUNS_DIR, { recursive: true });
  const dir = mkdtempSync(join(RUNS_DIR, 'test-pose-import-job-'));
  const models = new ModelStore(dir, ASSETS, null);
  let release: (() => void) | undefined;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    execute: async () => {
      throw new Error('不应该调用试衣');
    },
    generatePose: async ({ modelId, preset, style }) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      const record: PoseRunRecord = {
        kind: 'pose',
        runId: `pose-job-${preset.id}`,
        modelId,
        presetId: preset.id,
        style,
        provider: 'relay',
        startedAt: '2026-12-21T00:00:00.000Z',
        finishedAt: '2026-12-21T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        estimatedSummary: '后台任务姿势',
      };
      return { record, image: await tinyJpeg('#ff00ff') };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/models', {
      name: '并行导入的我',
      dataUrl: await jpegDataUrl('#336699'),
    });
    const model = created.json.model;

    const started = await jsonRequest(port, 'POST', `/api/models/${model.id}/pose-jobs`, { presetIds: ['walking'] });
    assert.equal(started.status, 200);
    assert.equal(started.json.job.active, true);

    const imported = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {
      dataUrl: await jpegDataUrl('#00ff00'),
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.json.pose.presetId, 'imported');

    release?.();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const presetIds = models.get(model.id)?.poses.map((pose) => pose.presetId) ?? [];
      if (presetIds.includes('walking')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const poses = models.get(model.id)?.poses.map((pose) => pose.presetId) ?? [];
    assert.ok(poses.includes('imported'));
    assert.ok(poses.includes('walking'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('layered socks: allows two, rejects a third, orders inner (longer) first, and keeps layerAssignments upper-only', async () => {
  const dir = mkdtempSync(join(ROOT, '.tmp-sock-layers-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-sock-layers-uploads-'));
  try {
    writeFileSync(join(dir, 'front.jpg'), await tinyJpeg());
    const sock = (
      id: string,
      name: string,
      subcategory: string,
      color: string,
      garmentAttributes: Record<string, unknown>,
    ) => ({
      id,
      name,
      category: 'socks',
      subcategory,
      color,
      garmentAttributes,
      images: { front: `${basename(dir)}/front.jpg` },
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    writeFileSync(join(dir, 'items.json'), JSON.stringify([
      sock('wd-socks', '白色短袜', 'socks', '白色', { sockLength: 'ankle' }),
      sock('wd-tights', '肉色连裤袜', 'tights', '肉色', { sockLength: 'waist', sockSheerness: 'sheer' }),
      sock('wd-crew', '黑色中筒袜', 'crew-socks', '黑色', {}),
    ]), 'utf8');
    const store = new WardrobeStore(dir);

    // 先选短袜、再选连裤袜：允许两件，且服务端按筒长把连裤袜排到内层（前面）。
    const selection = parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-socks', 'wd-tights'],
    }, store);
    const built = await buildTryonCase(selection, ASSETS, store, undefined, uploadsDir);
    assert.equal(built.testCase.garmentImages.length, 2);
    assert.equal(built.testCase.garmentImages[0]!.subcategory, 'tights');
    assert.equal(built.testCase.garmentImages[1]!.subcategory, 'socks');

    // 未显式写筒长的中筒袜按细分缺省排在短袜之前（内层）。
    const crewSelection = parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-socks', 'wd-crew'],
    }, store);
    const builtCrew = await buildTryonCase(crewSelection, ASSETS, store, undefined, uploadsDir);
    assert.equal(builtCrew.testCase.garmentImages[0]!.subcategory, 'crew-socks');
    assert.equal(builtCrew.testCase.garmentImages[1]!.subcategory, 'socks');

    // 第三件袜子被拒。
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: ['wd-socks', 'wd-tights', 'wd-crew'],
      }, store),
      /袜子最多叠穿 2 件/,
    );
    // 袜子仍不参与上装层次分配。
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: ['wd-socks', 'wd-tights'],
        layerAssignments: [{ source: 'wardrobe', id: 'wd-tights', layer: 0 }],
      }, store),
      /只有上装或外套/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('model import auto-saves face detail from the single full-body check result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-face-import-'));
  const models = new ModelStore(dir, ASSETS, null);
  let checkCalls = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: async () => {
      checkCalls++;
      return { status: 'passed', imageSize: { width: 120, height: 240 }, headBox: [600, 250, 700, 350] };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const photo = await sharp({ create: { width: 120, height: 240, channels: 3, background: '#ffffff' } })
      .jpeg()
      .toBuffer();
    const created = await jsonRequest(port, 'POST', '/api/models', {
      name: '自动面部',
      dataUrl: `data:image/jpeg;base64,${photo.toString('base64')}`,
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.model.faceDetailReady, true);
    assert.ok(Array.isArray(created.json.model.faceDetailBox));
    assert.equal(created.json.model.faceDetailBox.length, 4);
    assert.equal(checkCalls, 1);
    assert.equal(models.hasSourceFaceDetail(created.json.model.id), true);
    assert.deepEqual(models.getSourceFaceDetail(created.json.model.id)?.box, created.json.model.faceDetailBox);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }

  const failingDir = mkdtempSync(join(tmpdir(), 'm0-face-import-fail-'));
  const failingModels = new ModelStore(failingDir, ASSETS, null);
  const failingServer = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models: failingModels,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: failedPhotoCheck(),
  });
  await new Promise<void>((resolve) => failingServer.listen(0, WEB_HOST, resolve));
  const failingPort = (failingServer.address() as { port: number }).port;
  try {
    const created = await jsonRequest(failingPort, 'POST', '/api/models', {
      name: '校验无法确认',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(created.status, 502);
    assert.equal(failingModels.list().filter((model) => !model.builtin).length, 0);
  } finally {
    await new Promise<void>((resolve) => failingServer.close(() => resolve()));
    rmSync(failingDir, { recursive: true, force: true });
  }
});

test('model import is rejected with the body-part reason and never saves or generates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-model-reject-'));
  const models = new ModelStore(dir, ASSETS, null);
  let generateCalls = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: rejectedPhotoCheck('照片未导入：主体人物的头部没有完整入镜。请上传主体人物从头部到脚部能完整辨认的全身照，不要裁掉头部或脚部后重试。'),
    generatePose: async () => {
      generateCalls++;
      throw new Error('校验失败不应触发生成');
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    for (const studio of [false, true]) {
      const rejected = await jsonRequest(port, 'POST', '/api/models', {
        name: '半身照',
        dataUrl: await jpegDataUrl(),
        studio,
      });
      assert.equal(rejected.status, 400);
      assert.match(rejected.json.error, /头部没有完整入镜/);
    }
    assert.equal(models.list().filter((model) => !model.builtin).length, 0);
    assert.equal(generateCalls, 0);

    // 字段校验发生在付费视觉调用之前。
    let checkCalls = 0;
    const counting = createPreviewServer({
      config: makeConfig(),
      assets: ASSETS,
      models,
      listRuns: () => [],
      refreshReport: () => undefined,
      checkModelPhoto: async () => {
        checkCalls++;
        return { status: 'passed', imageSize: { width: 8, height: 8 } };
      },
    });
    await new Promise<void>((resolve) => counting.listen(0, WEB_HOST, resolve));
    const countingPort = (counting.address() as { port: number }).port;
    try {
      const noName = await jsonRequest(countingPort, 'POST', '/api/models', {
        name: ' ',
        dataUrl: await jpegDataUrl(),
      });
      assert.equal(noName.status, 400);
      assert.equal(checkCalls, 0);
    } finally {
      await new Promise<void>((resolve) => counting.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model import reports check failures and missing vision configuration without saving', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-model-check-fail-'));
  const models = new ModelStore(dir, ASSETS, null);
  const failing = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: failedPhotoCheck(),
  });
  await new Promise<void>((resolve) => failing.listen(0, WEB_HOST, resolve));
  const failingPort = (failing.address() as { port: number }).port;
  try {
    const response = await jsonRequest(failingPort, 'POST', '/api/models', {
      name: '无法确认',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(response.status, 502);
    assert.match(response.json.error, /无法确认/);
  } finally {
    await new Promise<void>((resolve) => failing.close(() => resolve()));
  }

  const unconfigured = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: undefined,
  });
  await new Promise<void>((resolve) => unconfigured.listen(0, WEB_HOST, resolve));
  const unconfiguredPort = (unconfigured.address() as { port: number }).port;
  try {
    const response = await jsonRequest(unconfiguredPort, 'POST', '/api/models', {
      name: '未配视觉',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(response.status, 409);
    assert.match(response.json.error, /视觉模型未配置/);
  } finally {
    await new Promise<void>((resolve) => unconfigured.close(() => resolve()));
  }
  assert.equal(models.list().filter((model) => !model.builtin).length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('model import enables modeled-figure checks while pose import stays strict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-model-modeled-flag-'));
  const models = new ModelStore(dir, ASSETS, null);
  const inputs: ModelPhotoCheckInput[] = [];
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: async (input) => {
      inputs.push(input);
      return { status: 'passed', imageSize: { width: 8, height: 8 } };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/models', {
      name: '建模图放行',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(created.status, 200);
    const modelId = created.json.model.id as string;

    const imported = await jsonRequest(port, 'POST', `/api/models/${modelId}/poses/import`, {
      dataUrl: await jpegDataUrl('#00ff00'),
    });
    assert.equal(imported.status, 200);
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0]!.allowModeledFigure, true);
    assert.equal(inputs[1]!.allowModeledFigure, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pose import runs the full-body check before saving and keeps quota on rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-check-'));
  const models = new ModelStore(dir, ASSETS, null);
  let mode: 'pass' | 'reject' | 'fail' = 'pass';
  let checkCalls = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: async () => {
      checkCalls++;
      if (mode === 'reject') return { status: 'rejected', issues: ['feet-incomplete'], message: '照片未导入：主体人物的双脚（含鞋底）没有完整入镜。' };
      if (mode === 'fail') return { status: 'failed', reason: 'invalid-response', message: '照片校验失败：无法确认照片中的主体人物是否从头到脚完整入镜。' };
      return { status: 'passed', imageSize: { width: 8, height: 8 } };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/models', {
      name: '姿势校验',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(created.status, 200);
    const modelId = created.json.model.id as string;
    assert.equal(checkCalls, 1);

    mode = 'reject';
    const rejected = await jsonRequest(port, 'POST', `/api/models/${modelId}/poses/import`, {
      dataUrl: await jpegDataUrl('#00ff00'),
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.json.error, /双脚/);
    assert.equal(models.get(modelId)?.poses.filter((pose) => pose.presetId === 'imported').length, 0);
    assert.equal(models.get(modelId)?.sourcePoseId, 'source');

    mode = 'fail';
    const failed = await jsonRequest(port, 'POST', `/api/models/${modelId}/poses/import`, {
      dataUrl: await jpegDataUrl('#00ff00'),
    });
    assert.equal(failed.status, 502);
    assert.equal(models.get(modelId)?.poses.filter((pose) => pose.presetId === 'imported').length, 0);

    mode = 'pass';
    const imported = await jsonRequest(port, 'POST', `/api/models/${modelId}/poses/import`, {
      dataUrl: await jpegDataUrl('#00ff00'),
    });
    assert.equal(imported.status, 200);
    assert.equal(checkCalls, 4);
    assert.equal(models.get(modelId)?.poses.filter((pose) => pose.presetId === 'imported').length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pose import checks quota and preconditions before paying for the vision check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-pose-quota-'));
  const models = new ModelStore(dir, ASSETS, null);
  const model = await models.add({ name: '满额姿势' }, await tinyJpeg());
  for (let index = 0; index < 20; index += 1) {
    await models.addImportedPose(model.id, await tinyJpeg());
  }
  let checkCalls = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: async () => {
      checkCalls++;
      return { status: 'passed', imageSize: { width: 8, height: 8 } };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const full = await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(full.status, 409);
    assert.match(full.json.error, /最多导入 20 张照片/);
    assert.equal(checkCalls, 0);

    assert.equal((await jsonRequest(port, 'POST', '/api/models/modelFemale/poses/import', {
      dataUrl: await jpegDataUrl(),
    })).status, 409);
    assert.equal((await jsonRequest(port, 'POST', '/api/models/md-missing/poses/import', {
      dataUrl: await jpegDataUrl(),
    })).status, 404);
    assert.equal((await jsonRequest(port, 'POST', `/api/models/${model.id}/poses/import`, {})).status, 400);
    assert.equal(checkCalls, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('face detail can be saved manually and source media is limited to custom models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-face-manual-'));
  const models = new ModelStore(dir, ASSETS, null);
  const portrait = await sharp({ create: { width: 120, height: 240, channels: 3, background: '#336699' } })
    .jpeg()
    .toBuffer();
  const model = await models.add({ name: '手动裁剪' }, portrait);
  const sourcePath = models.resolveReference(model.id)!;
  const sourceBytes = readFileSync(sourcePath);
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const sourceRes = await fetch(`http://${WEB_HOST}:${port}/media/model/${encodeURIComponent(model.id)}/source`);
    assert.equal(sourceRes.status, 200);
    assert.deepEqual(Buffer.from(await sourceRes.arrayBuffer()), sourceBytes);

    const builtinSource = await fetch(`http://${WEB_HOST}:${port}/media/model/modelFemale/source`);
    assert.equal(builtinSource.status, 404);

    const saved = await jsonRequest(port, 'POST', `/api/models/${encodeURIComponent(model.id)}/face-detail`, {
      box: [250, 100, 750, 600],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.faceDetailReady, true);
    assert.deepEqual(saved.json.faceDetailBox, [250, 100, 750, 600]);
    assert.equal(models.hasSourceFaceDetail(model.id), true);
    assert.deepEqual(models.getSourceFaceDetail(model.id)?.box, [250, 100, 750, 600]);

    const invalid = await jsonRequest(port, 'POST', `/api/models/${encodeURIComponent(model.id)}/face-detail`, {
      box: [100, 100, 100, 500],
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.error, /框选面部/);

    const builtin = await jsonRequest(port, 'POST', '/api/models/modelFemale/face-detail', {
      box: [100, 100, 500, 500],
    });
    assert.equal(builtin.status, 409);

    const missing = await jsonRequest(port, 'POST', '/api/models/missing/face-detail', {
      box: [100, 100, 500, 500],
    });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTryonCase reuses a saved face detail image instead of cropping the source each time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-face-reuse-'));
  const uploadsDir = mkdtempSync(join(tmpdir(), 'm0-face-reuse-uploads-'));
  try {
    const models = new ModelStore(dir, ASSETS, null);
    const portrait = await sharp({ create: { width: 120, height: 240, channels: 3, background: '#ff0000' } })
      .jpeg()
      .toBuffer();
    const model = await models.add({ name: '已优化面部' }, portrait);
    await models.saveSourceFaceDetail(model.id, [250, 100, 750, 600]);
    const facePath = models.resolveSourceFaceDetail(model.id)!;
    const faceBytes = readFileSync(facePath);
    const pose = models.addGeneratedPose(model.id, 'side-45', await tinyJpeg('#00ff00'));
    const selection = parseTryonSelection(
      { personId: model.id, poseId: pose.id, garmentIds: ['topTee'] },
      undefined,
      models,
    );
    const built = await buildTryonCase(selection, ASSETS, undefined, models, uploadsDir);
    const identityAsset = built.assets[String(built.testCase.identityReference)]!;
    assert.ok(identityAsset.file);
    const identitySnapshot = resolve(ROOT, identityAsset.file);
    assert.equal(built.testCase.options?.identityHeadshot, true);
    assert.deepEqual(readFileSync(identitySnapshot), faceBytes);
    assert.match(identityAsset.note ?? '', /面部细节/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(uploadsDir, { recursive: true, force: true });
  }
});

test('studio models expose their original photo only for face-detail cropping', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-face-studio-source-'));
  const models = new ModelStore(dir, ASSETS, null);
  const portrait = await sharp({ create: { width: 120, height: 240, channels: 3, background: '#336699' } })
    .jpeg()
    .toBuffer();
  const studio = await models.add({ name: '棚拍裁剪' }, portrait, { style: 'studio' });
  const sourceBytes = readFileSync(models.resolveReference(studio.id)!);
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const faceSource = await fetch(`http://${WEB_HOST}:${port}/media/model/${encodeURIComponent(studio.id)}/face-source`);
    assert.equal(faceSource.status, 200);
    assert.deepEqual(Buffer.from(await faceSource.arrayBuffer()), sourceBytes);
    // 普通 source 路由保持原有的棚拍原图不公开行为。
    assert.equal((await fetch(`http://${WEB_HOST}:${port}/media/model/${encodeURIComponent(studio.id)}/source`)).status, 404);
    // 内置模特没有可裁剪的原图入口。
    assert.equal((await fetch(`http://${WEB_HOST}:${port}/media/model/modelFemale/face-source`)).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

async function ootdTestJpeg(width: number, height: number, color: string): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

function ootdShotOutcome(
  targetId: string,
  sourceRunId: string,
  image: Buffer,
  label = targetId,
): {
  record: ShotRunRecord;
  image: Buffer;
} {
  const now = new Date().toISOString();
  return {
    record: {
      kind: 'shot',
      runId: `shot-${targetId}-${Math.random().toString(36).slice(2, 6)}`,
      sourceRunId,
      sceneId: targetId,
      label,
      provider: 'relay',
      startedAt: now,
      finishedAt: now,
      durationMs: 1,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: `OOTD 多拍 ${label}`,
    },
    image,
  };
}

function ootdPlanList(): OotdPlanShot[] {
  return [1, 2, 3, 4].map((index) => ({
    id: `plan-${index}`,
    slot: `shot-${index}` as OotdPlanShot['slot'],
    title: `拍摄方案 ${index}`,
    labelEn: `LOOK ${index}`,
    scene: `场景 ${index}`,
    pose: `姿势 ${index}`,
    composition: {
      framing: `景别 ${index}`,
      subjectScale: `人物占比 ${index}`,
      cameraAngle: `机位 ${index}`,
      lensLook: `构图 ${index}`,
    },
    lighting: `光线 ${index}`,
    prompt: `A natural photograph for look ${index} with a clear composition, soft daylight, and an eighty-five millimeter lens look.`,
  }));
}

function ootdSourceRecord(runId: string, resultFile: string): RunRecord {
  return {
    kind: 'tryon',
    runId,
    caseId: 'ootd-web-source',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-25T00:00:00.000Z',
    finishedAt: '2026-12-25T00:00:10.000Z',
    durationMs: 10_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    resultFile,
    estimatedSummary: '源试衣结果',
  };
}

async function waitLookSet(
  port: number,
  id: string,
  done: (set: any) => boolean = (set) => set.job && set.job.status !== 'running',
): Promise<any> {
  const startedAt = Date.now();
  for (;;) {
    const response = await jsonRequest(port, 'GET', `/api/looksets/${id}`);
    if (response.status === 200 && done(response.json.set)) return response.json.set;
    if (Date.now() - startedAt > 3000) throw new Error('等待搭配集任务结束超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('OOTD creates a draft, plans four shots, renders the selected subset and serves a dynamic card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-web-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'ootd-source-1';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourceBytes = await ootdTestJpeg(60, 90, '#cc0000');
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, sourceBytes);
  const sets = new LookSetStore(join(dir, 'sets'));
  const planCalls: string[] = [];
  const calls: string[] = [];
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [ootdSourceRecord(sourceRunId, sourcePath)],
    refreshReport: () => undefined,
    generateOotdPlan: async (input) => {
      planCalls.push(input.config.relay.visionModel ?? '');
      return { proposals: ootdPlanList(), analysis: '利落的成套穿搭' };
    },
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? input.scene?.id ?? 'unknown';
      calls.push(id);
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/ootd', {})).status, 400);
    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId: 'missing' })).status, 404);

    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    assert.match(setId, /^lookset-[a-z0-9]+$/);
    assert.equal(created.json.set.kind, 'ootd');
    assert.equal(created.json.set.mode, 'plan');
    assert.equal(created.json.set.shots.length, 0);
    assert.equal(created.json.set.proposals.length, 0);
    assert.equal(planCalls.length, 0, '只建草稿不调用视觉模型');
    assert.equal(calls.length, 0, '只建草稿不生成图片');

    const beforePlan = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2'],
    });
    assert.equal(beforePlan.status, 400);
    assert.match(beforePlan.json.error, /方案/);

    const planned = await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    assert.equal(planned.status, 200, JSON.stringify(planned.json));
    const planDone = await waitLookSet(port, setId);
    assert.equal(planDone.job.status, 'succeeded');
    assert.equal(planDone.proposals.length, 4);
    assert.deepEqual(planDone.proposals.map((plan: any) => plan.id), ['plan-1', 'plan-2', 'plan-3', 'plan-4']);
    assert.equal(planDone.analysis, '利落的成套穿搭');
    assert.ok(planDone.planBatchId);
    assert.equal(planCalls.length, 1);
    assert.equal(calls.length, 0);

    const badSelection = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1'],
    });
    assert.equal(badSelection.status, 400);
    const unknownSelection = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-9'],
    });
    assert.equal(unknownSelection.status, 400);

    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-4', 'plan-1', 'plan-3'],
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    assert.equal(rendered.json.set.shots.length, 3);
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual(calls, ['plan-1', 'plan-3', 'plan-4'], '按方案原顺序生成');
    assert.deepEqual(done.shots.map((shot: any) => shot.planId), ['plan-1', 'plan-3', 'plan-4']);
    assert.deepEqual(done.shots.map((shot: any) => shot.slot), ['shot-1', 'shot-3', 'shot-4']);
    assert.deepEqual(done.shots.map((shot: any) => shot.title), ['拍摄方案 1', '拍摄方案 3', '拍摄方案 4']);
    assert.deepEqual(done.shots.map((shot: any) => shot.status), ['succeeded', 'succeeded', 'succeeded']);
    assert.equal(done.cardUrl, `/media/lookset/${setId}/card`);
    assert.equal(done.cardDownloadUrl, `/media/lookset/${setId}/card?download=1`);
    assert.equal(done.cardAnimUrl, `/media/lookset/${setId}/card-anim`);
    assert.equal(done.cardAnimDownloadUrl, `/media/lookset/${setId}/card-anim?download=1`);
    assert.equal(done.costs.shotCny, 0.05);

    const lockedPlan = await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    assert.equal(lockedPlan.status, 409);
    const lockedRender = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2'],
    });
    assert.equal(lockedRender.status, 409);

    // 同一源 run 再次创建直接返回已有搭配集，不重复调用模型或生图。
    const again = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(again.status, 200);
    assert.equal(again.json.set.id, setId);
    assert.equal(again.json.set.shots.length, 3);
    assert.equal(planCalls.length, 1);
    assert.deepEqual(calls, ['plan-1', 'plan-3', 'plan-4']);

    const listed = await jsonRequest(port, 'GET', '/api/looksets?kind=ootd');
    assert.equal(listed.status, 200);
    assert.equal(listed.json.sets.length, 1);
    assert.equal(listed.json.sets[0].id, setId);
    assert.equal((await jsonRequest(port, 'GET', '/api/looksets?kind=prebuy')).json.sets.length, 0);
    assert.equal((await jsonRequest(port, 'GET', '/api/looksets?kind=bogus')).status, 400);
    assert.equal((await jsonRequest(port, 'GET', '/api/looksets/lookset-missing')).status, 404);

    const source = await fetch(`${base}/media/lookset/${setId}/source`);
    assert.equal(source.status, 200);
    assert.equal(source.headers.get('content-type'), 'image/jpeg');
    assert.match(String(source.headers.get('cache-control')), /no-store/);
    assert.deepEqual(Buffer.from(await source.arrayBuffer()), sourceBytes);

    const shot = await fetch(`${base}/media/lookset/${setId}/shot-1`);
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get('content-type'), 'image/jpeg');

    const cardPreview = await fetch(`${base}/media/lookset/${setId}/card`);
    assert.equal(cardPreview.status, 200);
    assert.equal(cardPreview.headers.get('content-type'), 'image/jpeg');
    assert.equal(cardPreview.headers.get('cache-control'), 'private, no-store');
    assert.equal(cardPreview.headers.get('content-disposition'), null);
    const cardPreviewBytes = Buffer.from(await cardPreview.arrayBuffer());
    assert.equal((await sharp(cardPreviewBytes).metadata()).width, 640);
    const cardPath = join(dir, 'sets', setId, 'card-v3.png');
    assert.ok(existsSync(cardPath));
    assert.ok(existsSync(join(dir, 'sets', setId, 'card-v3.png.thumb-640.jpg')));
    const cardOriginalBytes = readFileSync(cardPath);
    assert.ok(!cardPreviewBytes.equals(cardOriginalBytes));

    const download = await fetch(`${base}/media/lookset/${setId}/card?download=1`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.equal(download.headers.get('content-disposition'), `attachment; filename="ootd-${setId}.png"`);
    assert.match(String(download.headers.get('cache-control')), /no-store/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), cardOriginalBytes);

    const anim = await fetch(`${base}/media/lookset/${setId}/card-anim`);
    assert.equal(anim.status, 200);
    assert.equal(anim.headers.get('content-type'), 'image/webp');
    assert.match(String(anim.headers.get('cache-control')), /no-store/);
    assert.equal(anim.headers.get('content-disposition'), null);
    const animBytes = Buffer.from(await anim.arrayBuffer());
    const animMeta = await sharp(animBytes, { animated: true }).metadata();
    assert.equal(animMeta.format, 'webp');
    assert.equal(animMeta.pageHeight, 810);
    assert.equal(animMeta.pages, 16, '原图 + 3 张多拍，每张停顿帧 + 3 个过渡帧');
    assert.ok(existsSync(join(dir, 'sets', setId, 'card-anim.webp')));
    assert.deepEqual(readFileSync(join(dir, 'sets', setId, 'card-anim.webp')), animBytes);
    const animDownload = await fetch(`${base}/media/lookset/${setId}/card-anim?download=1`);
    assert.equal(animDownload.status, 200);
    assert.equal(animDownload.headers.get('content-type'), 'image/webp');
    assert.equal(animDownload.headers.get('content-disposition'), `attachment; filename="ootd-${setId}.webp"`);
    assert.match(String(animDownload.headers.get('cache-control')), /no-store/);
    assert.deepEqual(Buffer.from(await animDownload.arrayBuffer()), animBytes);

    const cardThumb = await fetch(`${base}/media/lookset/${setId}/card?w=640`);
    assert.equal(cardThumb.status, 200);
    assert.equal(cardThumb.headers.get('content-type'), 'image/jpeg');
    assert.equal(cardThumb.headers.get('cache-control'), 'private, max-age=2592000, immutable');
    const cardThumbBytes = Buffer.from(await cardThumb.arrayBuffer());
    assert.equal((await sharp(cardThumbBytes).metadata()).width, 640);
    assert.deepEqual(cardThumbBytes, cardPreviewBytes);
    assert.ok(!cardThumbBytes.equals(cardOriginalBytes));
    const cardThumbAgain = await fetch(`${base}/media/lookset/${setId}/card?w=640`);
    assert.deepEqual(Buffer.from(await cardThumbAgain.arrayBuffer()), cardThumbBytes);

    const cardLightbox = await fetch(`${base}/media/lookset/${setId}/card?w=1024`);
    assert.equal(cardLightbox.status, 200);
    assert.equal(cardLightbox.headers.get('content-type'), 'image/jpeg');
    assert.equal((await sharp(Buffer.from(await cardLightbox.arrayBuffer())).metadata()).width, 1024);

    const cardPlan = await fetch(`${base}/media/lookset/${setId}/card-plan`);
    assert.equal(cardPlan.status, 200);
    assert.equal(cardPlan.headers.get('content-type'), 'image/jpeg');
    assert.equal(cardPlan.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await cardPlan.arrayBuffer()), cardPreviewBytes);

    const downloadWithWidth = await fetch(`${base}/media/lookset/${setId}/card?download=1&w=640`);
    assert.equal(downloadWithWidth.status, 200);
    assert.equal(downloadWithWidth.headers.get('content-disposition'), `attachment; filename="ootd-${setId}.png"`);
    assert.match(String(downloadWithWidth.headers.get('cache-control')), /no-store/);
    assert.deepEqual(Buffer.from(await downloadWithWidth.arrayBuffer()), cardOriginalBytes);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/card?w=123`)).status, 400);
    const downloadBadWidth = await fetch(`${base}/media/lookset/${setId}/card?download=1&w=123`);
    assert.equal(downloadBadWidth.status, 200);
    assert.deepEqual(Buffer.from(await downloadBadWidth.arrayBuffer()), cardOriginalBytes);

    assert.equal((await fetch(`${base}/media/lookset/${setId}/..%2Fmanifest`)).status, 404);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/candidate`)).status, 404);
    assert.equal((await fetch(`${base}/media/lookset/lookset-missing/source`)).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD retry only regenerates failed selected shots and refuses a partial card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-retry-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'ootd-source-retry';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#0000cc'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const calls: string[] = [];
  let failSecond = true;
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [ootdSourceRecord(sourceRunId, sourcePath)],
    refreshReport: () => undefined,
    generateOotdPlan: async () => ({ proposals: ootdPlanList() }),
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? 'unknown';
      calls.push(id);
      if (id === 'plan-2' && failSecond) throw new Error('第二张生成失败');
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    await waitLookSet(port, setId);
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2', 'plan-3'],
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    const failed = await waitLookSet(port, setId);
    assert.equal(failed.job.status, 'failed');
    assert.deepEqual(calls, ['plan-1', 'plan-2', 'plan-3']);
    assert.deepEqual(failed.shots.map((shot: any) => shot.status), ['succeeded', 'failed', 'succeeded']);
    assert.match(failed.shots[1].error, /第二张生成失败/);
    assert.equal(failed.cardUrl, undefined);
    assert.equal(failed.cardAnimUrl, undefined);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/card`)).status, 409);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/card-anim`)).status, 409);

    failSecond = false;
    const retried = await jsonRequest(port, 'POST', `/api/looksets/${setId}/retry`);
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual(calls, ['plan-1', 'plan-2', 'plan-3', 'plan-2']);
    assert.deepEqual(done.shots.map((shot: any) => shot.status), ['succeeded', 'succeeded', 'succeeded']);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/card`)).status, 200);
    assert.ok(existsSync(join(dir, 'sets', setId, 'card-v3.png')));
    assert.equal((await fetch(`${base}/media/lookset/${setId}/card-anim`)).status, 200);
    assert.ok(existsSync(join(dir, 'sets', setId, 'card-anim.webp')));

    // 全部成功后再重试是空操作，不再调用厂商。
    const noop = await jsonRequest(port, 'POST', `/api/looksets/${setId}/retry`);
    assert.equal(noop.status, 200);
    assert.equal(noop.json.set.id, setId);
    assert.deepEqual(calls, ['plan-1', 'plan-2', 'plan-3', 'plan-2']);
    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/lookset-missing/retry')).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD rejects a retry while the same set job is still running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-conflict-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'ootd-source-conflict';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#333333'));
  const sets = new LookSetStore(join(dir, 'sets'));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let blocked = false;
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [ootdSourceRecord(sourceRunId, sourcePath)],
    refreshReport: () => undefined,
    generateOotdPlan: async () => ({ proposals: ootdPlanList() }),
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? 'unknown';
      if (!blocked) {
        blocked = true;
        await gate;
      }
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    await waitLookSet(port, setId);
    const render = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2'],
    });
    assert.equal(render.status, 200, JSON.stringify(render.json));
    const conflict = await jsonRequest(port, 'POST', `/api/looksets/${setId}/retry`);
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.match(conflict.json.error, /正在生成/);
    release();
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
  } finally {
    release();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD replan keeps the previous proposals when the new batch fails and changes batch on success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-replan-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'ootd-source-replan';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#884422'));
  const sets = new LookSetStore(join(dir, 'sets'));
  let planAttempt = 0;
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [ootdSourceRecord(sourceRunId, sourcePath)],
    refreshReport: () => undefined,
    generateOotdPlan: async () => {
      planAttempt += 1;
      if (planAttempt === 2) throw new Error('视觉模型暂时不可用');
      const list = ootdPlanList().map((plan) => ({ ...plan, title: `第${planAttempt}批 ${plan.title}` }));
      return { proposals: list };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    const setId: string = created.json.set.id;
    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    const first = await waitLookSet(port, setId);
    assert.equal(first.job.status, 'succeeded');
    assert.match(first.proposals[0].title, /第1批/);
    const firstBatch = first.planBatchId;

    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    const failed = await waitLookSet(port, setId);
    assert.equal(failed.job.status, 'failed');
    assert.match(failed.job.error, /视觉模型暂时不可用/);
    assert.equal(failed.proposals[0].title, first.proposals[0].title);
    assert.equal(failed.planBatchId, firstBatch);

    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    const second = await waitLookSet(port, setId);
    assert.equal(second.job.status, 'succeeded');
    assert.match(second.proposals[0].title, /第3批/);
    assert.notEqual(second.planBatchId, firstBatch);
    assert.equal(second.shots.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy OOTD sets keep the old fixed-scene flow, card cache and retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-legacy-'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const created = sets.createOotd({ sourceRunId: 'legacy-source', sourceImage: await ootdTestJpeg(60, 90, '#0000cc') });
  sets.writeSlot(created.id, 'shot-street', await ootdTestJpeg(60, 90, '#00aa00'));
  sets.writeSlot(created.id, 'shot-studio', await ootdTestJpeg(60, 90, '#cccc00'));
  const { mode: _mode, ...legacyBase } = created;
  sets.save({
    ...legacyBase,
    shots: [
      { sceneId: 'street', slot: 'shot-street', status: 'succeeded', runId: 'old-street' },
      { sceneId: 'cafe', slot: 'shot-cafe', status: 'failed', error: '旧版失败' },
      { sceneId: 'studio', slot: 'shot-studio', status: 'succeeded', runId: 'old-studio' },
    ],
  } as never);
  const calls: string[] = [];
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir: join(dir, 'runs'),
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    generateOotdShot: async (input) => {
      const id = input.scene?.id ?? 'unknown';
      calls.push(id);
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.scene?.label);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    const got = await jsonRequest(port, 'GET', `/api/looksets/${created.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.set.mode, 'legacy');
    assert.deepEqual(got.json.set.shots.map((shot: any) => shot.title), ['街头漫步', '咖啡馆', '棚拍']);
    assert.equal(got.json.set.cardUrl, undefined);
    assert.equal(got.json.set.cardAnimUrl, undefined);
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${created.id}/plan`)).status, 400);
    assert.equal(
      (await jsonRequest(port, 'POST', `/api/looksets/${created.id}/render`, { planIds: ['plan-1', 'plan-2'] })).status,
      400,
    );

    const retried = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/retry`);
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitLookSet(port, created.id);
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual(calls, ['cafe']);
    assert.deepEqual(done.shots.map((shot: any) => shot.status), ['succeeded', 'succeeded', 'succeeded']);
    const cardPreview = await fetch(`${base}/media/lookset/${created.id}/card`);
    assert.equal(cardPreview.status, 200);
    assert.equal(cardPreview.headers.get('content-type'), 'image/jpeg');
    assert.equal(cardPreview.headers.get('cache-control'), 'private, no-store');
    assert.equal(cardPreview.headers.get('content-disposition'), null);
    const cardPreviewBytes = Buffer.from(await cardPreview.arrayBuffer());
    assert.equal((await sharp(cardPreviewBytes).metadata()).width, 640);
    const cardPath = join(dir, 'sets', created.id, 'card-v2.png');
    assert.ok(existsSync(cardPath));
    assert.ok(existsSync(join(dir, 'sets', created.id, 'card-v2.png.thumb-640.jpg')));
    const cardOriginalBytes = readFileSync(cardPath);
    assert.ok(!cardPreviewBytes.equals(cardOriginalBytes));
    assert.equal(existsSync(join(dir, 'sets', created.id, 'card-v3.png')), false);
    const legacyThumb = await fetch(`${base}/media/lookset/${created.id}/card?w=320`);
    assert.equal(legacyThumb.status, 200);
    assert.equal(legacyThumb.headers.get('content-type'), 'image/jpeg');
    assert.equal((await sharp(Buffer.from(await legacyThumb.arrayBuffer())).metadata()).width, 320);
    assert.ok(existsSync(join(dir, 'sets', created.id, 'card-v2.png.thumb-320.jpg')));
    const legacyDownload = await fetch(`${base}/media/lookset/${created.id}/card?download=1&w=320`);
    assert.equal(legacyDownload.status, 200);
    assert.match(String(legacyDownload.headers.get('content-disposition')), /^attachment/);
    assert.deepEqual(Buffer.from(await legacyDownload.arrayBuffer()), cardOriginalBytes);
    assert.equal(done.cardAnimUrl, `/media/lookset/${created.id}/card-anim`);
    const legacyAnim = await fetch(`${base}/media/lookset/${created.id}/card-anim`);
    assert.equal(legacyAnim.status, 200);
    assert.equal(legacyAnim.headers.get('content-type'), 'image/webp');
    const legacyAnimMeta = await sharp(Buffer.from(await legacyAnim.arrayBuffer()), { animated: true }).metadata();
    assert.equal(legacyAnimMeta.format, 'webp');
    assert.equal(legacyAnimMeta.pages, 16);
    assert.ok(existsSync(join(dir, 'sets', created.id, 'card-anim.webp')));
    const legacyAnimDownload = await fetch(`${base}/media/lookset/${created.id}/card-anim?download=1`);
    assert.equal(legacyAnimDownload.status, 200);
    assert.equal(legacyAnimDownload.headers.get('content-disposition'), `attachment; filename="ootd-${created.id}.webp"`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD render and retry attach the saved face detail as the Image 2 identity reference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-face-'));
  const runsDir = join(dir, 'runs');
  const models = new ModelStore(dir, ASSETS, null);
  const portrait = await ootdTestJpeg(120, 240, '#884466');
  const model = await models.add({ name: '面部细节模特' }, portrait);
  await models.saveSourceFaceDetail(model.id, [250, 100, 750, 600]);
  const faceBytes = readFileSync(models.resolveSourceFaceDetail(model.id)!);
  const sourceRunId = 'ootd-face-source';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#0000cc'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const seen: Array<{ id: string; source?: string; bytes?: Buffer }> = [];
  let failSecond = true;
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    models,
    runsDir,
    lookSets: sets,
    listRuns: () => [{ ...ootdSourceRecord(sourceRunId, sourcePath), personId: model.id, personName: '面部细节模特' }],
    refreshReport: () => undefined,
    generateOotdPlan: async () => ({ proposals: ootdPlanList() }),
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? 'unknown';
      seen.push({ id, source: input.identity?.source, bytes: input.identity?.bytes });
      if (id === 'plan-2' && failSecond) throw new Error('第二张第一次失败');
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    assert.equal(created.json.set.personName, '面部细节模特');
    assert.equal(Object.hasOwn(created.json.set, 'personId'), false, 'personId 不对前端暴露');
    const manifest = JSON.parse(readFileSync(join(dir, 'sets', setId, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(manifest.personId, model.id);

    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    await waitLookSet(port, setId);
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2'],
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    const failed = await waitLookSet(port, setId);
    assert.equal(failed.job.status, 'failed');
    assert.deepEqual(seen.map((entry) => entry.id).sort(), ['plan-1', 'plan-2']);
    for (const entry of seen) {
      assert.equal(entry.source, 'face-detail');
      assert.deepEqual(entry.bytes, faceBytes);
    }
    assert.equal(Object.hasOwn(failed, 'personId'), false);

    failSecond = false;
    const retried = await jsonRequest(port, 'POST', `/api/looksets/${setId}/retry`);
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    const retriedEntries = seen.slice(2);
    assert.equal(retriedEntries.length, 1);
    assert.equal(retriedEntries[0]!.id, 'plan-2');
    assert.equal(retriedEntries[0]!.source, 'face-detail');
    assert.deepEqual(retriedEntries[0]!.bytes, faceBytes);

    // 面部细节只作为请求参考图，不写进搭配集目录。
    const setDir = join(dir, 'sets', setId);
    const files = readdirSync(setDir).sort();
    assert.deepEqual(files, ['manifest.json', 'shot-1.jpg', 'shot-2.jpg', 'source.jpg']);
    for (const file of files) {
      assert.equal(readFileSync(join(setDir, file)).equals(faceBytes), false, `${file} 不应保存面部细节图`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history items fold OOTD plan and shot costs into derivedCost without touching the source record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-derived-cost-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'derived-source';
  const otherRunId = 'derived-other';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#cc0000'));
  const otherPath = join(runsDir, otherRunId, 'result.jpg');
  mkdirSync(join(runsDir, otherRunId), { recursive: true });
  writeFileSync(otherPath, await ootdTestJpeg(60, 90, '#0000cc'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const writeSummary = (record: { runId: string }): void => {
    const runDir = join(runsDir, record.runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'summary.json'), JSON.stringify(record), 'utf8');
  };
  const sourceRecord: RunRecord = {
    ...ootdSourceRecord(sourceRunId, sourcePath),
    estimatedCostCny: 0.05,
    actualCostCny: 0.04,
  };
  const otherRecord = ootdSourceRecord(otherRunId, otherPath);
  let planAttempts = 0;
  let plan2Attempts = 0;
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [sourceRecord, otherRecord],
    refreshReport: () => undefined,
    generateOotdPlan: async () => {
      planAttempts += 1;
      const failed = planAttempts === 1;
      const runId = failed ? 'vision-plan-fail' : 'vision-plan-ok';
      const record: WardrobeRunRecord = {
        kind: 'vision',
        runId,
        provider: 'relay',
        model: 'vision-model',
        startedAt: `2026-12-25T00:00:0${planAttempts}.000Z`,
        finishedAt: `2026-12-25T00:00:0${planAttempts}.000Z`,
        durationMs: 1,
        status: failed ? 'failed' : 'succeeded',
        estimatedCostCny: 0.01,
        ...(failed ? {} : { actualCostCny: 0.008 }),
        estimatedSummary: 'OOTD 拍摄方案 4 个 · vision-model',
        itemCount: 4,
      };
      writeSummary(record);
      if (failed) return { proposals: [], record, error: '视觉模型暂时失败' };
      return { proposals: ootdPlanList(), analysis: '利落的成套穿搭', record };
    },
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? 'unknown';
      const failed = id === 'plan-2' && plan2Attempts === 0;
      if (id === 'plan-2') plan2Attempts += 1;
      const stamp = id === 'plan-1' ? '01' : failed ? '02' : '03';
      const record: ShotRunRecord = {
        kind: 'shot',
        runId: `shot-${id}-${stamp}`,
        sourceRunId: input.sourceRunId,
        sceneId: id,
        label: input.plan?.title ?? id,
        provider: 'relay',
        startedAt: `2026-12-25T00:01:${stamp}.000Z`,
        finishedAt: `2026-12-25T00:01:${stamp}.000Z`,
        durationMs: 1,
        status: failed ? 'failed' : 'succeeded',
        estimatedCostCny: 0.2,
        actualCostCny: failed ? 0 : 0.18,
        estimatedSummary: `OOTD 多拍 ${input.plan?.title ?? id} · tt-image-2.5`,
        ...(failed ? { error: '这张暂时失败' } : {}),
      };
      writeSummary(record);
      return {
        record,
        image: failed ? undefined : await ootdTestJpeg(60, 90, '#00aa00'),
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;

    // 只建了草稿、还没有任何派生付费调用：不出现 derivedCost。
    const beforeRuns = await jsonRequest(port, 'GET', '/api/history');
    const beforeSource = beforeRuns.json.items.find((item: any) => item.runId === sourceRunId);
    assert.equal(Object.hasOwn(beforeSource, 'derivedCost'), false);

    // 第一次方案分析失败、第二次成功：两次都记进 manifest 的 planRunIds，且不对外暴露。
    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    const planFailed = await waitLookSet(port, setId);
    assert.equal(planFailed.job.status, 'failed');
    assert.equal(Object.hasOwn(planFailed, 'planRunIds'), false);
    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    const planDone = await waitLookSet(port, setId);
    assert.equal(planDone.job.status, 'succeeded');
    assert.equal(Object.hasOwn(planDone, 'planRunIds'), false);
    const manifest = JSON.parse(readFileSync(join(dir, 'sets', setId, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(manifest.planRunIds, ['vision-plan-fail', 'vision-plan-ok']);

    // 选两张：plan-1 成功，plan-2 首次失败后重试成功；三次尝试都计入。
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2'],
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    const shotFailed = await waitLookSet(port, setId);
    assert.equal(shotFailed.job.status, 'failed');
    const retried = await jsonRequest(port, 'POST', `/api/looksets/${setId}/retry`);
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');

    const history = await jsonRequest(port, 'GET', '/api/history');
    assert.equal(history.status, 200);
    const sourceItem = history.json.items.find((item: any) => item.runId === sourceRunId);
    assert.equal(sourceItem.estimatedCostCny, 0.05, '源记录预估金额保持原值');
    assert.equal(sourceItem.actualCostCny, 0.04, '源记录实际金额保持原值');
    const derived = sourceItem.derivedCost;
    assert.ok(derived, '源结果应带派生费用');
    assert.equal(derived.planAttempts, 2);
    assert.equal(derived.planCny, 0.018);
    assert.equal(derived.shotAttempts, 3);
    assert.equal(derived.shotCount, 2);
    assert.equal(derived.shotCny, 0.36);
    assert.equal(derived.totalCny, 0.378);
    assert.deepEqual(
      derived.items.map((item: any) => [item.kind, item.runId, item.label, item.status, item.costCny]),
      [
        ['plan', 'vision-plan-fail', '方案分析', 'failed', 0.01],
        ['plan', 'vision-plan-ok', '方案分析', 'succeeded', 0.008],
        ['shot', 'shot-plan-1-01', '拍摄方案 1', 'succeeded', 0.18],
        ['shot', 'shot-plan-2-02', '拍摄方案 2', 'failed', 0],
        ['shot', 'shot-plan-2-03', '拍摄方案 2', 'succeeded', 0.18],
      ],
    );
    // 没有做多拍的源结果不带 derivedCost。
    const otherItem = history.json.items.find((item: any) => item.runId === otherRunId);
    assert.equal(Object.hasOwn(otherItem, 'derivedCost'), false);

    // 单条接口返回同一条带派生费用的 item；不可见/不存在/非历史 kind 的 runId 返回 404。
    const single = await jsonRequest(port, 'GET', `/api/history/${sourceRunId}`);
    assert.equal(single.status, 200);
    assert.deepEqual(single.json.item, sourceItem);
    assert.equal((await jsonRequest(port, 'GET', '/api/history/run-missing')).status, 404);
    assert.equal((await jsonRequest(port, 'GET', '/api/history/shot-plan-1-01')).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy OOTD sets fold only their shot costs into derivedCost', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-legacy-cost-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'legacy-source';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#cc0000'));
  const setsDir = join(dir, 'sets');
  mkdirSync(join(setsDir, 'lookset-legacy01'), { recursive: true });
  writeFileSync(
    join(setsDir, 'lookset-legacy01', 'manifest.json'),
    JSON.stringify({
      version: 1,
      id: 'lookset-legacy01',
      kind: 'ootd',
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      sourceRunId,
      shots: [{ sceneId: 'street', slot: 'shot-street', status: 'succeeded', runId: 'shot-street-1' }],
    }),
    'utf8',
  );
  const shotRunDir = join(runsDir, 'shot-street-1');
  mkdirSync(shotRunDir, { recursive: true });
  writeFileSync(
    join(shotRunDir, 'summary.json'),
    JSON.stringify({
      kind: 'shot',
      runId: 'shot-street-1',
      sourceRunId,
      sceneId: 'street',
      label: '街头漫步',
      provider: 'relay',
      startedAt: '2026-12-25T00:00:01.000Z',
      finishedAt: '2026-12-25T00:00:02.000Z',
      durationMs: 1,
      status: 'succeeded',
      estimatedCostCny: 0.2,
      actualCostCny: 0.19,
      estimatedSummary: 'OOTD 多拍 街头漫步',
    }),
    'utf8',
  );
  const sourceRecord = ootdSourceRecord(sourceRunId, sourcePath);
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: new LookSetStore(setsDir),
    listRuns: () => [sourceRecord],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const history = await jsonRequest(port, 'GET', '/api/history');
    const item = history.json.items.find((entry: any) => entry.runId === sourceRunId);
    assert.equal(item.derivedCost.planAttempts, 0);
    assert.equal(item.derivedCost.planCny, 0);
    assert.equal(item.derivedCost.shotAttempts, 1);
    assert.equal(item.derivedCost.shotCount, 1);
    assert.equal(item.derivedCost.shotCny, 0.19);
    assert.equal(item.derivedCost.totalCny, 0.19);
    assert.deepEqual(item.derivedCost.items.map((entry: any) => [entry.kind, entry.label, entry.costCny]), [
      ['shot', '街头漫步', 0.19],
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD falls back to a portrait headshot crop for identity and omits identity when no headshot can be made', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-face-fallback-'));
  const runsDir = join(dir, 'runs');
  const models = new ModelStore(dir, ASSETS, null);
  const portraitModel = await models.add(
    { name: '竖图无面部细节' },
    await ootdTestJpeg(120, 240, '#336699'),
  );
  const expectedCrop = await cropIdentityHeadshot(readFileSync(models.resolveReference(portraitModel.id)!));
  assert.equal(expectedCrop.cropped, true);
  const landscapeModel = await models.add(
    { name: '横图无面部细节' },
    await ootdTestJpeg(240, 120, '#663399'),
  );
  assert.equal((await cropIdentityHeadshot(readFileSync(models.resolveReference(landscapeModel.id)!))).cropped, false);

  const sourceRunPortrait = 'ootd-fallback-portrait';
  const sourceRunLandscape = 'ootd-fallback-landscape';
  const records: RunRecord[] = [];
  for (const [runId, color, personId] of [
    [sourceRunPortrait, '#cc0000', portraitModel.id],
    [sourceRunLandscape, '#00cc00', landscapeModel.id],
  ] as const) {
    mkdirSync(join(runsDir, runId), { recursive: true });
    const path = join(runsDir, runId, 'result.jpg');
    writeFileSync(path, await ootdTestJpeg(60, 90, color));
    records.push({ ...ootdSourceRecord(runId, path), personId });
  }
  const sets = new LookSetStore(join(dir, 'sets'));
  const seen: Array<{ runId: string; source?: string; bytes?: Buffer }> = [];
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    models,
    runsDir,
    lookSets: sets,
    listRuns: () => records,
    refreshReport: () => undefined,
    generateOotdPlan: async () => ({ proposals: ootdPlanList() }),
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? 'unknown';
      seen.push({ runId: input.sourceRunId, source: input.identity?.source, bytes: input.identity?.bytes });
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    for (const sourceRunId of [sourceRunPortrait, sourceRunLandscape]) {
      const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const setId: string = created.json.set.id;
      await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
      await waitLookSet(port, setId);
      const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
        planIds: ['plan-1', 'plan-2'],
      });
      assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
      const done = await waitLookSet(port, setId);
      assert.equal(done.job.status, 'succeeded');
    }

    const portraitSeen = seen.filter((entry) => entry.runId === sourceRunPortrait);
    assert.equal(portraitSeen.length, 2);
    for (const entry of portraitSeen) {
      assert.equal(entry.source, 'headshot-crop');
      assert.deepEqual(entry.bytes, expectedCrop.bytes);
    }
    const landscapeSeen = seen.filter((entry) => entry.runId === sourceRunLandscape);
    assert.equal(landscapeSeen.length, 2);
    for (const entry of landscapeSeen) {
      assert.equal(entry.source, undefined);
      assert.equal(entry.bytes, undefined);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy OOTD retry resolves the model from the source run record when the set has no personId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-legacy-face-'));
  const models = new ModelStore(dir, ASSETS, null);
  const model = await models.add({ name: '旧集合找回模特' }, await ootdTestJpeg(120, 240, '#224488'));
  await models.saveSourceFaceDetail(model.id, [250, 100, 750, 600]);
  const faceBytes = readFileSync(models.resolveSourceFaceDetail(model.id)!);
  const sets = new LookSetStore(join(dir, 'sets'));
  const created = sets.createOotd({
    sourceRunId: 'legacy-face-source',
    sourceImage: await ootdTestJpeg(60, 90, '#0000cc'),
  });
  assert.equal(Object.hasOwn(created, 'personId'), false);
  sets.writeSlot(created.id, 'shot-street', await ootdTestJpeg(60, 90, '#00aa00'));
  sets.writeSlot(created.id, 'shot-studio', await ootdTestJpeg(60, 90, '#cccc00'));
  const { mode: _mode, ...legacyBase } = created;
  sets.save({
    ...legacyBase,
    shots: [
      { sceneId: 'street', slot: 'shot-street', status: 'succeeded', runId: 'old-street' },
      { sceneId: 'cafe', slot: 'shot-cafe', status: 'failed', error: '旧版失败' },
      { sceneId: 'studio', slot: 'shot-studio', status: 'succeeded', runId: 'old-studio' },
    ],
  } as never);
  const seen: Array<{ source?: string; bytes?: Buffer }> = [];
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    models,
    runsDir: join(dir, 'runs'),
    lookSets: sets,
    listRuns: () => [
      { ...ootdSourceRecord('legacy-face-source', join(dir, 'runs', 'legacy-face-source', 'result.jpg')), personId: model.id },
    ],
    refreshReport: () => undefined,
    generateOotdShot: async (input) => {
      const id = input.scene?.id ?? 'unknown';
      seen.push({ source: input.identity?.source, bytes: input.identity?.bytes });
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.scene?.label);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const retried = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/retry`);
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitLookSet(port, created.id);
    assert.equal(done.job.status, 'succeeded');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.source, 'face-detail');
    assert.deepEqual(seen[0]!.bytes, faceBytes);
    assert.equal(Object.hasOwn(done, 'personId'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy creates a recognized candidate without touching the wardrobe and allows manual edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-web-'));
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  let recognizeCalls = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => {
      recognizeCalls += 1;
      return {
        candidates: [
          {
            candidate: {
              subcategory: 'tshirt',
              category: 'tops',
              color: '白色',
              pattern: '纯色',
              source: 'vision',
              confidence: 0.9,
            },
            image: await tinyJpeg(),
            cropped: true,
          },
        ],
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const before = wardrobe.list('permanent').length;
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(recognizeCalls, 1);
    const set = created.json.set;
    assert.equal(set.kind, 'prebuy');
    assert.equal(set.candidate.subcategory, 'tshirt');
    assert.equal(set.candidate.category, 'tops');
    assert.equal(set.recognition.status, 'succeeded');
    assert.equal(set.candidateUrl, `/media/lookset/${set.id}/candidate`);
    assert.equal(wardrobe.list('permanent').length, before);
    assert.ok(existsSync(join(dir, 'sets', set.id, 'candidate.jpg')));

    const media = await fetch(`http://${WEB_HOST}:${port}${set.candidateUrl}`);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'image/jpeg');
    assert.match(String(media.headers.get('cache-control')), /no-store/);

    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/prebuy', {})).status, 400);
    assert.equal(
      (await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: 'not-a-data-url' })).status,
      400,
    );

    const patched = await jsonRequest(port, 'PATCH', `/api/looksets/${set.id}`, { color: '黑色', pattern: '' });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal(patched.json.set.candidate.color, '黑色');
    assert.equal(patched.json.set.candidate.pattern, undefined);
    assert.equal(patched.json.set.candidate.subcategory, 'tshirt');
    assert.equal(patched.json.set.candidate.source, 'manual');

    const invalid = await jsonRequest(port, 'PATCH', `/api/looksets/${set.id}`, { subcategory: 'spacesuit' });
    assert.equal(invalid.status, 400);
    assert.equal((await jsonRequest(port, 'PATCH', '/api/looksets/lookset-missing', { color: 'x' })).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy keeps multiple recognized candidates, selects the first valid one and serves each image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-multi-'));
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const unknownImage = await tinyJpeg('#777777');
  const jeansImage = await tinyJpeg('#3355aa');
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: '', category: '', color: '灰色', source: 'manual' },
          image: unknownImage,
          cropped: false,
        },
        {
          candidate: { subcategory: 'jeans', category: 'bottoms', color: '蓝色', pattern: '纯色', source: 'vision' },
          image: jeansImage,
          cropped: true,
        },
      ],
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const before = wardrobe.list('permanent').length;
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const set = created.json.set;
    assert.equal(set.candidates.length, 2);
    assert.equal(set.selectedCandidateId, 'candidate-2');
    assert.equal(set.candidate.subcategory, 'jeans');
    assert.equal(set.candidate.color, '蓝色');
    assert.equal(set.candidates[0].id, 'candidate-1');
    assert.equal(set.candidates[0].selected, false);
    assert.equal(set.candidates[0].subcategory, '');
    assert.equal(set.candidates[0].imageUrl, `/media/lookset/${set.id}/candidate-1`);
    assert.equal(set.candidates[1].id, 'candidate-2');
    assert.equal(set.candidates[1].selected, true);
    assert.equal(set.candidates[1].imageUrl, `/media/lookset/${set.id}/candidate-2`);
    assert.equal(set.candidateUrl, `/media/lookset/${set.id}/candidate`);
    assert.equal(wardrobe.list('permanent').length, before);

    for (const candidate of set.candidates) {
      const media = await fetch(`http://${WEB_HOST}:${port}${candidate.imageUrl}`);
      assert.equal(media.status, 200);
      assert.equal(media.headers.get('content-type'), 'image/jpeg');
    }
    assert.deepEqual(
      readFileSync(join(dir, 'sets', set.id, 'candidate.jpg')),
      jeansImage,
    );
    assert.deepEqual(
      readFileSync(join(dir, 'sets', set.id, 'candidate-1.jpg')),
      unknownImage,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy switches candidates, clears derived results and keeps each candidate edit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-switch-'));
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const shirtImage = await tinyJpeg('#222222');
  const jeansImage = await tinyJpeg('#2244aa');
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: shirtImage,
          cropped: true,
        },
        {
          candidate: { subcategory: 'jeans', category: 'bottoms', color: '蓝色', source: 'vision' },
          image: jeansImage,
          cropped: true,
        },
      ],
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;

    const edited = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { color: '黑色' });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    assert.equal(edited.json.set.candidate.color, '黑色');
    assert.equal(edited.json.set.candidates[0].color, '黑色');

    const saved = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.created, true);
    const oldTempId: string = saved.json.item.id;

    sets.update(setId, (current) =>
      current.kind === 'prebuy'
        ? {
            ...current,
            proposals: [
              {
                id: 'proposal-1',
                title: '旧搭配',
                reason: '属于第一件候选',
                source: 'rules',
                items: [],
              },
            ],
            looks: [
              {
                proposalId: 'candidate-only',
                slot: 'look-candidate',
                status: 'succeeded',
              },
            ],
          }
        : current,
    );

    const switched = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, {
      selectedCandidateId: 'candidate-2',
    });
    assert.equal(switched.status, 200, JSON.stringify(switched.json));
    const switchedSet = switched.json.set;
    assert.equal(switchedSet.selectedCandidateId, 'candidate-2');
    assert.equal(switchedSet.candidate.subcategory, 'jeans');
    assert.equal(switchedSet.candidate.color, '蓝色');
    assert.equal(switchedSet.candidates[0].selected, false);
    assert.equal(switchedSet.candidates[0].color, '黑色');
    assert.equal(switchedSet.candidates[1].selected, true);
    assert.deepEqual(switchedSet.proposals, []);
    assert.deepEqual(switchedSet.looks, []);
    assert.equal(switchedSet.savedWardrobe, undefined);
    assert.equal(wardrobe.list('temporary').length, 1);
    assert.ok(wardrobe.list('temporary').some((item) => item.id === oldTempId));
    assert.deepEqual(readFileSync(join(dir, 'sets', setId, 'candidate.jpg')), jeansImage);

    const savedAgain = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(savedAgain.status, 200, JSON.stringify(savedAgain.json));
    assert.equal(savedAgain.json.created, true);
    assert.notEqual(savedAgain.json.item.id, oldTempId);
    assert.equal(savedAgain.json.item.subcategory, 'jeans');

    const switchedBack = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, {
      selectedCandidateId: 'candidate-1',
    });
    assert.equal(switchedBack.status, 200, JSON.stringify(switchedBack.json));
    assert.equal(switchedBack.json.set.selectedCandidateId, 'candidate-1');
    assert.equal(switchedBack.json.set.candidate.subcategory, 'tshirt');
    assert.equal(switchedBack.json.set.candidate.color, '黑色');
    assert.deepEqual(readFileSync(join(dir, 'sets', setId, 'candidate.jpg')), shirtImage);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy candidate switching validates the target, missing files and the prebuy lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-switch-guards-'));
  const sets = new LookSetStore(join(dir, 'sets'));
  let createdSetId = '';
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: await tinyJpeg('#111111'),
          cropped: true,
        },
        {
          candidate: { subcategory: 'jeans', category: 'bottoms', color: '蓝色', source: 'vision' },
          image: await tinyJpeg('#222222'),
          cropped: true,
        },
      ],
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    createdSetId = created.json.set.id;

    const invalid = await jsonRequest(port, 'PATCH', `/api/looksets/${createdSetId}`, {
      selectedCandidateId: 'candidate-99',
    });
    assert.equal(invalid.status, 400);
    const mixed = await jsonRequest(port, 'PATCH', `/api/looksets/${createdSetId}`, {
      selectedCandidateId: 'candidate-2',
      color: '黑色',
    });
    assert.equal(mixed.status, 400);

    const missingFile = await jsonRequest(port, 'PATCH', `/api/looksets/${createdSetId}`, {
      selectedCandidateId: 'candidate-2',
    });
    assert.equal(missingFile.status, 200, JSON.stringify(missingFile.json));

    rmSync(join(dir, 'sets', createdSetId, 'candidate-1.jpg'));
    const gone = await jsonRequest(port, 'PATCH', `/api/looksets/${createdSetId}`, {
      selectedCandidateId: 'candidate-1',
    });
    assert.equal(gone.status, 410);
    const stillThere = await jsonRequest(port, 'GET', `/api/looksets/${createdSetId}`);
    assert.equal(stillThere.json.set.selectedCandidateId, 'candidate-2');

    sets.update(createdSetId, (current) =>
      current.kind === 'prebuy'
        ? { ...current, looks: [{ proposalId: 'proposal-1', slot: 'look-1', status: 'running' }] }
        : current,
    );
    const locked = await jsonRequest(port, 'PATCH', `/api/looksets/${createdSetId}`, {
      selectedCandidateId: 'candidate-2',
    });
    assert.equal(locked.status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy payload keeps legacy sets as one synthetic candidate and rejects virtual switching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-legacy-'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const legacy = sets.createPrebuy({
    candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
    candidateImage: await tinyJpeg(),
  });
  sets.update(legacy.id, (current) => {
    const { candidates: _candidates, selectedCandidateId: _selected, ...rest } = current as typeof legacy;
    return rest;
  });
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const loaded = await jsonRequest(port, 'GET', `/api/looksets/${legacy.id}`);
    assert.equal(loaded.status, 200, JSON.stringify(loaded.json));
    assert.equal(loaded.json.set.selectedCandidateId, 'candidate');
    assert.equal(loaded.json.set.candidates.length, 1);
    assert.equal(loaded.json.set.candidates[0].id, 'candidate');
    assert.equal(loaded.json.set.candidates[0].selected, true);
    assert.equal(loaded.json.set.candidates[0].imageUrl, `/media/lookset/${legacy.id}/candidate`);

    const noop = await jsonRequest(port, 'PATCH', `/api/looksets/${legacy.id}`, {
      selectedCandidateId: 'candidate',
    });
    assert.equal(noop.status, 200, JSON.stringify(noop.json));
    const invalid = await jsonRequest(port, 'PATCH', `/api/looksets/${legacy.id}`, {
      selectedCandidateId: 'candidate-1',
    });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy recognition failure still creates a set that can be filled manually', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-manual-'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({ candidates: [], skipped: true, error: '视觉模型未配置，请手动填写品类和颜色' }),
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const set = created.json.set;
    assert.equal(set.candidate.subcategory, '');
    assert.equal(set.candidate.category, '');
    assert.equal(set.candidate.source, 'manual');
    assert.equal(set.recognition.status, 'skipped');
    assert.match(set.recognition.error, /视觉模型未配置/);

    const blocked = await jsonRequest(port, 'POST', `/api/looksets/${set.id}/proposals`);
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.error, /请先选择/);

    const patched = await jsonRequest(port, 'PATCH', `/api/looksets/${set.id}`, {
      subcategory: 'dress',
      color: '藏青',
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal(patched.json.set.candidate.subcategory, 'dress');
    assert.equal(patched.json.set.candidate.category, 'dresses');
    assert.equal(patched.json.set.candidate.color, '藏青');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy recognition exceptions still create a manually editable set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-throw-'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => {
      throw new Error('识别服务异常');
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const set = created.json.set;
    assert.equal(set.candidates.length, 1);
    assert.equal(set.candidates[0].id, 'candidate-1');
    assert.equal(set.candidates[0].selected, true);
    assert.equal(set.candidate.subcategory, '');
    assert.equal(set.recognition.status, 'failed');
    assert.match(set.recognition.error, /识别服务异常/);
    assert.ok(existsSync(join(dir, 'sets', set.id, 'candidate.jpg')));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy candidate can be saved to the temporary wardrobe, updated in place and recreated after expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-save-wardrobe-'));
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'), undefined, () => new Date(nowMs));
  const permanent = await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const catalogs: ProposalGenerationInput['catalog'][] = [];
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: {
            subcategory: 'tshirt',
            category: 'tops',
            color: '白色',
            pattern: '纯色',
            source: 'vision',
            confidence: 0.9,
          },
          image: await tinyJpeg(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async (input) => {
      catalogs.push(input.catalog);
      return { proposals: [] };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;

    const saved = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.created, true);
    const tempId: string = saved.json.item.id;
    assert.equal(saved.json.item.scope, 'temporary');
    assert.match(String(saved.json.item.expiresAt), /^2026-01-08T/);
    assert.equal(saved.json.item.subcategory, 'tshirt');
    assert.equal(saved.json.item.color, '白色');
    assert.equal(saved.json.item.pattern, '纯色');
    assert.deepEqual(saved.json.counts, { permanent: 1, temporary: 1 });
    assert.equal(saved.json.set.savedWardrobe.itemId, tempId);
    assert.equal(saved.json.set.savedWardrobe.status, 'temporary');
    assert.equal(saved.json.set.savedWardrobe.expiresAt, saved.json.item.expiresAt);
    assert.equal(wardrobe.list('temporary').length, 1);
    assert.ok(existsSync(join(dir, 'wardrobe', 'images', tempId, 'front.jpg')));
    const front = await fetch(`${base}${saved.json.item.images.front}`);
    assert.equal(front.status, 200);
    assert.equal(front.headers.get('content-type'), 'image/jpeg');

    // 先给临时单品补上额外信息，再改候选并再次保存：同一件更新，不清空额外信息。
    const edited = await jsonRequest(port, 'PUT', `/api/wardrobe/${tempId}`, {
      subcategory: 'tshirt',
      brand: 'Uniqlo',
      link: 'https://example.com/item',
      notes: '想买',
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    const patched = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { color: '黑色', pattern: '条纹' });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    const savedAgain = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(savedAgain.status, 200, JSON.stringify(savedAgain.json));
    assert.equal(savedAgain.json.created, false);
    assert.equal(savedAgain.json.item.id, tempId);
    assert.equal(savedAgain.json.item.color, '黑色');
    assert.equal(savedAgain.json.item.pattern, '条纹');
    assert.equal(savedAgain.json.item.brand, 'Uniqlo');
    assert.equal(savedAgain.json.item.link, 'https://example.com/item');
    assert.equal(savedAgain.json.item.notes, '想买');
    assert.deepEqual(savedAgain.json.counts, { permanent: 1, temporary: 1 });
    assert.equal(wardrobe.list('temporary').length, 1);

    const proposed = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(proposed.status, 200, JSON.stringify(proposed.json));
    assert.equal(catalogs.length, 1);
    assert.equal(catalogs[0]!.some((entry) => entry.itemId === tempId), false);

    // 开始试衣锁定后仍可保存/更新。
    sets.update(setId, (current) =>
      current.kind === 'prebuy'
        ? { ...current, looks: [{ proposalId: 'proposal-1', slot: 'look-1', status: 'running' }] }
        : current,
    );
    const savedLocked = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(savedLocked.status, 200, JSON.stringify(savedLocked.json));
    assert.equal(savedLocked.json.created, false);
    assert.equal(savedLocked.json.item.id, tempId);

    // 临时单品被删后重新点会新建并替换关联。
    assert.equal((await jsonRequest(port, 'DELETE', `/api/wardrobe/${tempId}`)).status, 200);
    const afterDelete = await jsonRequest(port, 'GET', `/api/looksets/${setId}`);
    assert.equal(afterDelete.json.set.savedWardrobe.status, 'missing');
    const recreated = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(recreated.status, 200, JSON.stringify(recreated.json));
    assert.equal(recreated.json.created, true);
    assert.notEqual(recreated.json.item.id, tempId);
    assert.deepEqual(recreated.json.counts, { permanent: 1, temporary: 1 });

    // 到期后同样按失效处理，重新加入得到新的 7 天。
    const recreatedId: string = recreated.json.item.id;
    nowMs = Date.parse('2026-01-09T00:00:00.000Z');
    const expired = await jsonRequest(port, 'GET', `/api/looksets/${setId}`);
    assert.equal(expired.json.set.savedWardrobe.status, 'missing');
    const renewed = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
    assert.equal(renewed.json.created, true);
    assert.notEqual(renewed.json.item.id, recreatedId);
    assert.match(String(renewed.json.item.expiresAt), /^2026-01-16T/);

    // 升为永久后不再新建或改动永久单品。
    const renewedId: string = renewed.json.item.id;
    const promoted = await jsonRequest(port, 'POST', `/api/wardrobe/${renewedId}/promote`);
    assert.equal(promoted.status, 200, JSON.stringify(promoted.json));
    const afterPromote = await jsonRequest(port, 'GET', `/api/looksets/${setId}`);
    assert.equal(afterPromote.json.set.savedWardrobe.status, 'permanent');
    assert.equal(afterPromote.json.set.savedWardrobe.expiresAt, undefined);
    const savedAfterPromote = await jsonRequest(port, 'POST', `/api/looksets/${setId}/wardrobe`);
    assert.equal(savedAfterPromote.status, 200, JSON.stringify(savedAfterPromote.json));
    assert.equal(savedAfterPromote.json.created, false);
    assert.equal(savedAfterPromote.json.item.id, renewedId);
    assert.equal(savedAfterPromote.json.item.scope, 'permanent');
    assert.deepEqual(savedAfterPromote.json.counts, { permanent: 2, temporary: 0 });
    assert.equal(wardrobe.list('permanent').length, 2);
    assert.ok(wardrobe.get(permanent.id));

    // 错误：未选品类、候选图缺失、非 prebuy、不存在的 set 都不应改变衣柜。
    const beforeBad = wardrobe.counts();
    const noCategory = sets.createPrebuy({
      candidate: { subcategory: '', category: '', source: 'manual' },
      candidateImage: await tinyJpeg(),
    });
    const blocked = await jsonRequest(port, 'POST', `/api/looksets/${noCategory.id}/wardrobe`);
    assert.equal(blocked.status, 400);
    assert.match(blocked.json.error, /请先选择/);
    const noImage = sets.createPrebuy({
      candidate: { subcategory: 'tshirt', category: 'tops', source: 'manual' },
      candidateImage: await tinyJpeg(),
    });
    rmSync(join(dir, 'sets', noImage.id, 'candidate.jpg'));
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${noImage.id}/wardrobe`)).status, 410);
    const ootd = sets.createOotd({ sourceRunId: 'save-ootd', sourceImage: await tinyJpeg() });
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${ootd.id}/wardrobe`)).status, 400);
    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/lookset-missing/wardrobe')).status, 404);
    assert.deepEqual(wardrobe.counts(), beforeBad);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy proposals pass the permanent catalog, surface 422 and lock once rendering starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-proposals-web-'));
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  const jeans = await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sneakers = await wardrobe.add({ subcategory: 'sneakers', brand: 'Nike' }, { front: await tinyJpeg() });
  const coat = await wardrobe.add({ subcategory: 'coat', brand: 'MaxMara' }, { front: await tinyJpeg() });
  const cap = await wardrobe.add({ subcategory: 'cap', brand: 'NewEra' }, { front: await tinyJpeg() });
  await wardrobe.add({ subcategory: 'tshirt', brand: 'Temp' }, { front: await tinyJpeg() }, 'temporary');
  const sets = new LookSetStore(join(dir, 'sets'));
  const proposeInputs: ProposalGenerationInput[] = [];
  let proposeError: Error | undefined;
  const proposals = [
    {
      id: 'proposal-1',
      title: 'AI 通勤',
      reason: '干净利落',
      source: 'model' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-2',
      title: '叠穿层次',
      reason: '加一件外套',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
        { itemId: coat.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-3',
      title: '配饰点睛',
      reason: '加一顶帽子',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
        { itemId: cap.id, variantId: 'main' },
      ],
    },
  ];
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    wardrobe,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: await tinyJpeg(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async (input) => {
      proposeInputs.push(input);
      if (proposeError) throw proposeError;
      return { proposals, warning: 'AI 搭配生成失败，已使用基础搭配建议' };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;

    const generated = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(generated.status, 200, JSON.stringify(generated.json));
    assert.equal(generated.json.set.proposals.length, 3);
    assert.equal(generated.json.warning, 'AI 搭配生成失败，已使用基础搭配建议');
    assert.equal(proposeInputs.length, 1);
    assert.equal(proposeInputs[0]!.candidate.subcategory, 'tshirt');
    assert.equal(proposeInputs[0]!.catalog.length, 4);
    assert.equal(
      proposeInputs[0]!.catalog.some((entry) => entry.name === 'Temp'),
      false,
      '临时衣柜单品不应进入搭配目录',
    );

    proposeError = new PrebuyFeasibilityError('衣柜里还缺少鞋，无法配出一套完整搭配', ['鞋']);
    const blocked = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
    assert.match(blocked.json.error, /缺少鞋/);
    assert.deepEqual(blocked.json.missing, ['鞋']);
    proposeError = undefined;

    // 开始试衣后候选信息和搭配建议都锁定。
    sets.update(setId, (current) =>
      current.kind === 'prebuy'
        ? {
            ...current,
            looks: [{ proposalId: 'proposal-1', slot: 'look-1', status: 'running' }],
          }
        : current,
    );
    const lockedPatch = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { color: '红色' });
    assert.equal(lockedPatch.status, 409);
    const lockedProposals = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(lockedProposals.status, 409);
    assert.equal(proposeInputs.length, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy render reuses the candidate image, retries only failed looks and blocks stale wardrobes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-render-'));
  const runsDir = join(dir, 'runs');
  const models = new ModelStore(join(dir, 'models'), ASSETS, null);
  const model = models.get('modelFemale')!;
  const pose = model.poses[0]!;
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  const jeans = await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sneakers = await wardrobe.add({ subcategory: 'sneakers', brand: 'Nike' }, { front: await tinyJpeg() });
  const coat = await wardrobe.add({ subcategory: 'coat', brand: 'MaxMara' }, { front: await tinyJpeg() });
  const cap = await wardrobe.add({ subcategory: 'cap', brand: 'NewEra' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const proposals = [
    {
      id: 'proposal-1',
      title: '基础',
      reason: '日常',
      source: 'model' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-2',
      title: '叠穿',
      reason: '层次',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
        { itemId: coat.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-3',
      title: '配饰',
      reason: '点睛',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
        { itemId: cap.id, variantId: 'main' },
      ],
    },
  ];
  const executed: Array<{ plan: CasePlan; assets: AssetMap }> = [];
  let failSecond = true;
  let runCounter = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    wardrobe,
    lookSets: sets,
    runsDir,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', pattern: '纯色', source: 'vision' },
          image: await tinyJpeg(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async () => ({ proposals }),
    execute: async (plan, _config, assets) => {
      executed.push({ plan, assets });
      runCounter += 1;
      if (runCounter === 2 && failSecond) throw new Error('第二套试衣失败');
      const runId = `prebuy-render-run-${runCounter}`;
      const runDir = join(runsDir, runId);
      mkdirSync(runDir, { recursive: true });
      const resultFile = join(runDir, 'result.png');
      writeFileSync(resultFile, await tinyJpeg('#00aa00'));
      return {
        kind: 'tryon',
        runId,
        caseId: plan.testCase.id,
        provider: 'relay',
        mode: 'single',
        startedAt: '2026-12-25T00:00:00.000Z',
        finishedAt: '2026-12-25T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        resultFile,
        estimatedSummary: '买前试搭',
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl('#ffffff') });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    const generated = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(generated.status, 200, JSON.stringify(generated.json));

    // 校验在入队前完成：无效模特、无效建议都不调用厂商。
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {})).status, 400);
    assert.equal(
      (await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, { modelId: 'nope', poseId: pose.id })).status,
      400,
    );
    assert.equal(
      (await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
        modelId: model.id,
        poseId: 'nope',
      })).status,
      400,
    );
    assert.equal(
      (await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
        modelId: model.id,
        poseId: pose.id,
        proposalIds: ['proposal-missing'],
      })).status,
      400,
    );
    assert.equal(executed.length, 0);

    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      modelId: model.id,
      poseId: pose.id,
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    assert.equal(rendered.json.set.modelId, model.id);
    assert.equal(rendered.json.set.poseId, pose.id);
    assert.equal(rendered.json.set.looks.length, 3);
    const failed = await waitLookSet(port, setId);
    assert.equal(failed.job.status, 'failed');
    assert.equal(failed.job.operation, 'render');
    assert.deepEqual(failed.looks.map((look: any) => look.status), ['succeeded', 'failed', 'succeeded']);
    assert.match(failed.looks[1].error, /第二套试衣失败/);
    assert.equal(failed.looks[0].url, `/media/lookset/${setId}/look-1`);
    assert.equal(failed.looks[2].url, `/media/lookset/${setId}/look-3`);
    assert.equal(failed.looks[1].url, undefined);
    assert.equal(executed.length, 3);

    // 三套都把候选图作为上传图复用：不再重新归一化，快照内容与 candidate.jpg 一致。
    const candidateBytes = readFileSync(join(dir, 'sets', setId, 'candidate.jpg'));
    for (const call of executed) {
      const garments = call.plan.testCase.garmentImages;
      const upload = garments.find((garment) => (garment.label ?? '').includes('候选衣服'));
      assert.ok(upload, '试衣用例应包含候选衣服');
      assert.match(upload.label ?? '', /T恤/);
      assert.match(upload.label ?? '', /白色/);
      assert.equal(upload.categories[0], 'tops');
      const uploadAsset = typeof upload.asset === 'string' ? call.assets[upload.asset] : undefined;
      assert.ok(uploadAsset?.file);
      assert.match(uploadAsset.file, /uploads[\\/]/);
      assert.deepEqual(readFileSync(uploadAsset.file), candidateBytes);
    }
    assert.equal(executed[0]!.plan.testCase.personId, model.id);
    assert.equal(executed[0]!.plan.testCase.garmentImages.length, 3);
    assert.equal(executed[1]!.plan.testCase.garmentImages.length, 4);
    assert.equal(executed[2]!.plan.testCase.garmentImages.length, 4);

    const media = await fetch(`${base}/media/lookset/${setId}/look-1`);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'image/jpeg');
    assert.match(String(media.headers.get('cache-control')), /no-store/);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/look-2`)).status, 404);
    assert.equal((await fetch(`${base}/media/lookset/${setId}/source`)).status, 404);

    // 重试只补失败的一套；不传 modelId/poseId 时沿用上次保存的模特和姿势。
    failSecond = false;
    const retried = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {});
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual(done.looks.map((look: any) => look.status), ['succeeded', 'succeeded', 'succeeded']);
    assert.equal(executed.length, 4);
    assert.equal(executed[3]!.plan.testCase.garmentImages.length, 4);
    assert.equal(
      executed[3]!.plan.testCase.garmentImages.some((garment) => (garment.label ?? '').includes('MaxMara')),
      true,
    );
    assert.equal((await fetch(`${base}/media/lookset/${setId}/look-2`)).status, 200);

    // 全部成功后再调用是空操作，不再调用厂商。
    const noop = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {});
    assert.equal(noop.status, 200);
    assert.equal(executed.length, 4);
    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/lookset-missing/render', {})).status, 404);

    // 搭配引用的单品被删除后整批阻断，不预留、不调用。
    const second = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl('#eeeeee') });
    const secondId: string = second.json.set.id;
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${secondId}/proposals`)).status, 200);
    assert.equal(wardrobe.remove(sneakers.id), true);
    const stale = await jsonRequest(port, 'POST', `/api/looksets/${secondId}/render`, {
      modelId: model.id,
      poseId: pose.id,
    });
    assert.equal(stale.status, 400, JSON.stringify(stale.json));
    assert.match(stale.json.error, /衣柜/);
    assert.equal(executed.length, 4);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy candidate-only try-on works after proposals fail and does not lock the set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-candidate-only-'));
  const runsDir = join(dir, 'runs');
  const models = new ModelStore(join(dir, 'models'), ASSETS, join(ROOT, 'fixtures', 'models', 'poses.json'));
  const model = models.get('modelFemale')!;
  // 选生成过的姿势：试衣时会把模特面部细节作为身份参考一起传入。
  const pose = model.poses[1]!;
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  const jeans = await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sneakers = await wardrobe.add({ subcategory: 'sneakers', brand: 'Nike' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const proposals = [
    {
      id: 'proposal-1',
      title: '基础',
      reason: '日常',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-2',
      title: '叠穿',
      reason: '层次',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-3',
      title: '配饰',
      reason: '点睛',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
  ];
  let proposeError: Error | undefined;
  const executed: Array<{ plan: CasePlan; assets: AssetMap }> = [];
  let runCounter = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    wardrobe,
    lookSets: sets,
    runsDir,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: await tinyJpeg(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async () => {
      if (proposeError) throw proposeError;
      return { proposals };
    },
    execute: async (plan, _config, assets) => {
      executed.push({ plan, assets });
      runCounter += 1;
      const runId = `prebuy-candidate-only-run-${runCounter}`;
      const runDir = join(runsDir, runId);
      mkdirSync(runDir, { recursive: true });
      const resultFile = join(runDir, 'result.png');
      writeFileSync(resultFile, await tinyJpeg('#00aa00'));
      return {
        kind: 'tryon',
        runId,
        caseId: plan.testCase.id,
        provider: 'relay',
        mode: 'single',
        startedAt: '2026-12-25T00:00:00.000Z',
        finishedAt: '2026-12-25T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        resultFile,
        estimatedSummary: '买前试搭',
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl('#ffffff') });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;

    // 衣柜不足：422 同时把带 proposalsError 的最新 set 带回；「仅试穿候选」不依赖这次失败。
    proposeError = new PrebuyFeasibilityError('衣柜里还缺少鞋，无法配出一套完整搭配', ['鞋']);
    const failed = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(failed.status, 422, JSON.stringify(failed.json));
    assert.deepEqual(failed.json.missing, ['鞋']);
    assert.match(failed.json.set.proposalsError.message, /缺少鞋/);
    assert.equal(failed.json.set.proposals.length, 0);
    assert.equal(executed.length, 0);

    // 仅试穿候选：只传姿势、面部细节和候选衣服；不需要搭配建议，也不再占用 look-1。
    assert.equal(
      (await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, { candidateOnly: 'yes' })).status,
      400,
    );
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      candidateOnly: true,
      modelId: model.id,
      poseId: pose.id,
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    assert.deepEqual(rendered.json.set.looks.map((look: any) => look.proposalId), ['candidate-only']);
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    assert.equal(done.looks.length, 1);
    assert.equal(done.looks[0].status, 'succeeded');
    assert.equal(done.looks[0].url, `/media/lookset/${setId}/look-candidate`);
    assert.equal(done.proposalsError.message, '衣柜里还缺少鞋，无法配出一套完整搭配');
    assert.equal(executed.length, 1);
    const call = executed[0]!;
    assert.equal(call.plan.testCase.mode, 'single');
    assert.equal(call.plan.testCase.personId, model.id);
    assert.equal(call.plan.testCase.garmentImages.length, 1);
    const garment = call.plan.testCase.garmentImages[0]!;
    assert.match(garment.label ?? '', /候选衣服/);
    assert.match(garment.label ?? '', /T恤/);
    assert.deepEqual(garment.categories, ['tops']);
    const identity = call.plan.testCase.identityReference;
    assert.ok(identity, '生成过的姿势应附带面部细节作为身份参考');
    assert.equal(typeof identity, 'string');
    assert.match(call.assets[identity as string]?.note ?? '', /身份参考/);
    assert.equal(
      Object.values(call.assets).some((asset) => /衣柜正面图快照/.test(asset.note ?? '')),
      false,
      '仅试穿候选不应传入任何衣柜单品',
    );

    // 已成功不重跑。
    const again = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, { candidateOnly: true });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(executed.length, 1);

    // 不锁定：仍可改候选信息、重新生成搭配建议（会替换单件结果）。
    const patched = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { color: '红色' });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.deepEqual(patched.json.set.looks, [], '候选改了，旧的单件试穿结果作废');
    proposeError = undefined;
    const regenerated = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(regenerated.status, 200, JSON.stringify(regenerated.json));
    assert.equal(regenerated.json.set.proposals.length, 3);
    assert.deepEqual(regenerated.json.set.looks, []);
    assert.equal(regenerated.json.set.proposalsError, undefined);

    // 已有搭配建议后也能仅试穿候选，结果与三套建议共存，不互相覆盖。
    const proposed = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {});
    assert.equal(proposed.status, 200, JSON.stringify(proposed.json));
    const proposedDone = await waitLookSet(port, setId);
    assert.deepEqual(proposedDone.looks.map((look: any) => look.status), ['succeeded', 'succeeded', 'succeeded']);

    // 锁定后单试候选必须沿用已锁定的姿势，不能借这次试衣改条件。
    const changedPose = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      candidateOnly: true,
      poseId: model.poses[0]!.id,
    });
    assert.equal(changedPose.status, 409, JSON.stringify(changedPose.json));
    assert.equal(executed.length, 4);

    const candidateAgain = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      candidateOnly: true,
    });
    assert.equal(candidateAgain.status, 200, JSON.stringify(candidateAgain.json));
    const bothDone = await waitLookSet(port, setId);
    assert.equal(bothDone.job.status, 'succeeded');
    assert.deepEqual(
      bothDone.looks.map((look: any) => look.proposalId),
      ['proposal-1', 'proposal-2', 'proposal-3', 'candidate-only'],
    );
    assert.deepEqual(bothDone.looks.map((look: any) => look.status), [
      'succeeded',
      'succeeded',
      'succeeded',
      'succeeded',
    ]);
    assert.equal(bothDone.looks[3]!.url, `/media/lookset/${setId}/look-candidate`);
    assert.equal((await fetch(`http://${WEB_HOST}:${port}/media/lookset/${setId}/look-1`)).status, 200);
    assert.equal((await fetch(`http://${WEB_HOST}:${port}/media/lookset/${setId}/look-candidate`)).status, 200);
    assert.equal(executed.length, 5);

    // 先单试候选，再生成并试穿三套建议：候选结果不能被生成建议或试穿建议清掉。
    const second = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl('#dddddd') });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    const secondId: string = second.json.set.id;
    const candidateFirst = await jsonRequest(port, 'POST', `/api/looksets/${secondId}/render`, {
      candidateOnly: true,
      modelId: model.id,
      poseId: pose.id,
    });
    assert.equal(candidateFirst.status, 200, JSON.stringify(candidateFirst.json));
    const candidateFirstDone = await waitLookSet(port, secondId);
    assert.deepEqual(candidateFirstDone.looks.map((look: any) => look.proposalId), ['candidate-only']);
    assert.equal(candidateFirstDone.looks[0]!.url, `/media/lookset/${secondId}/look-candidate`);

    const afterCandidate = await jsonRequest(port, 'POST', `/api/looksets/${secondId}/proposals`);
    assert.equal(afterCandidate.status, 200, JSON.stringify(afterCandidate.json));
    assert.deepEqual(afterCandidate.json.set.looks.map((look: any) => look.proposalId), ['candidate-only']);
    assert.equal(afterCandidate.json.set.looks[0]!.url, `/media/lookset/${secondId}/look-candidate`);

    const secondProposed = await jsonRequest(port, 'POST', `/api/looksets/${secondId}/render`, {});
    assert.equal(secondProposed.status, 200, JSON.stringify(secondProposed.json));
    const secondDone = await waitLookSet(port, secondId);
    assert.deepEqual(
      secondDone.looks.map((look: any) => look.proposalId),
      ['proposal-1', 'proposal-2', 'proposal-3', 'candidate-only'],
    );
    assert.deepEqual(secondDone.looks.map((look: any) => look.status), [
      'succeeded',
      'succeeded',
      'succeeded',
      'succeeded',
    ]);

    // 未锁定时：改模特/姿势只作废候选结果，保留搭配建议；改候选则让旧建议一起失效。
    const third = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl('#cccccc') });
    assert.equal(third.status, 200, JSON.stringify(third.json));
    const thirdId: string = third.json.set.id;
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${thirdId}/proposals`)).status, 200);
    const thirdRendered = await jsonRequest(port, 'POST', `/api/looksets/${thirdId}/render`, {
      candidateOnly: true,
      modelId: model.id,
      poseId: pose.id,
    });
    assert.equal(thirdRendered.status, 200, JSON.stringify(thirdRendered.json));
    await waitLookSet(port, thirdId);

    const seventhPose = await jsonRequest(port, 'PATCH', `/api/looksets/${thirdId}`, {
      poseId: model.poses[0]!.id,
    });
    assert.equal(seventhPose.status, 200, JSON.stringify(seventhPose.json));
    assert.deepEqual(seventhPose.json.set.looks, []);
    assert.equal(seventhPose.json.set.proposals.length, 3);

    const thirdAgain = await jsonRequest(port, 'POST', `/api/looksets/${thirdId}/render`, {
      candidateOnly: true,
      modelId: model.id,
      poseId: model.poses[0]!.id,
    });
    assert.equal(thirdAgain.status, 200, JSON.stringify(thirdAgain.json));
    await waitLookSet(port, thirdId);
    const candidateChanged = await jsonRequest(port, 'PATCH', `/api/looksets/${thirdId}`, { color: '红色' });
    assert.equal(candidateChanged.status, 200, JSON.stringify(candidateChanged.json));
    assert.equal(candidateChanged.json.set.proposals.length, 0);
    assert.deepEqual(candidateChanged.json.set.looks, []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD requests all selected shots concurrently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-concurrent-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'ootd-source-concurrent';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#222222'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const started: string[] = [];
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [ootdSourceRecord(sourceRunId, sourcePath)],
    refreshReport: () => undefined,
    generateOotdPlan: async () => ({ proposals: ootdPlanList() }),
    generateOotdShot: async (input) => {
      const id = input.plan?.id ?? 'unknown';
      started.push(id);
      await gate;
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    await waitLookSet(port, setId);
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2', 'plan-3'],
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    // 第一张还没返回时，三张都必须已经发起请求（并发而不是串行）。
    const deadline = Date.now() + 1000;
    while (started.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(started, ['plan-1', 'plan-2', 'plan-3']);
    releaseAll();
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual(done.shots.map((shot: any) => shot.status), ['succeeded', 'succeeded', 'succeeded']);
  } finally {
    releaseAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy render requests all pending looks concurrently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-concurrent-'));
  const runsDir = join(dir, 'runs');
  const models = new ModelStore(join(dir, 'models'), ASSETS, null);
  const model = models.get('modelFemale')!;
  const pose = model.poses[0]!;
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  const jeans = await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sneakers = await wardrobe.add({ subcategory: 'sneakers', brand: 'Nike' }, { front: await tinyJpeg() });
  const cap = await wardrobe.add({ subcategory: 'cap', brand: 'NewEra' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const proposals = [
    {
      id: 'proposal-1',
      title: '基础',
      reason: '日常',
      source: 'model' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-2',
      title: '配饰',
      reason: '点睛',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
        { itemId: cap.id, variantId: 'main' },
      ],
    },
    {
      id: 'proposal-3',
      title: '帽衫',
      reason: '休闲',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: cap.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
      ],
    },
  ];
  const started: string[] = [];
  let releaseAll!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAll = resolve;
  });
  let runCounter = 0;
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    wardrobe,
    lookSets: sets,
    runsDir,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', pattern: '纯色', source: 'vision' },
          image: await tinyJpeg(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async () => ({ proposals }),
    execute: async (plan) => {
      runCounter += 1;
      const runId = `prebuy-concurrent-run-${runCounter}`;
      started.push(plan.testCase.id);
      await gate;
      const runDir = join(runsDir, runId);
      mkdirSync(runDir, { recursive: true });
      const resultFile = join(runDir, 'result.png');
      writeFileSync(resultFile, await tinyJpeg('#00aa00'));
      return {
        kind: 'tryon',
        runId,
        caseId: plan.testCase.id,
        provider: 'relay',
        mode: 'single',
        startedAt: '2026-12-25T00:00:00.000Z',
        finishedAt: '2026-12-25T00:00:10.000Z',
        durationMs: 10_000,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        resultFile,
        estimatedSummary: '买前试搭',
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl('#ffffff') });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`)).status, 200);
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      modelId: model.id,
      poseId: pose.id,
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    // 第一套还没返回时，三套都必须已经发起请求（并发而不是串行）。
    const deadline = Date.now() + 1000;
    while (started.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(started.length, 3);
    releaseAll();
    const done = await waitLookSet(port, setId);
    assert.equal(done.job.status, 'succeeded');
    assert.deepEqual(done.looks.map((look: any) => look.status), ['succeeded', 'succeeded', 'succeeded']);
  } finally {
    releaseAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('photo import jobs run in background and keep action available while garment generation is pending', async () => {
  function deferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
  } {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const dir = mkdtempSync(join(tmpdir(), 'm0-photo-import-web-'));
  const store = new WardrobeStore(dir);
  const base = makeConfig();
  const config = { ...base, relay: { ...base.relay, visionModel: 'vision-model' } };
  const sourceDataUrl = await jpegDataUrl('#101010');
  const sourceBytes = Buffer.from(sourceDataUrl.split(',')[1]!, 'base64');
  const cropBytes = await tinyJpeg('#ffffff');
  const generatedBytes = await tinyJpeg('#00ff00');
  const referenceBytes = await tinyJpeg('#ff0000');
  const candidateGate = deferred();
  const doneGate = deferred();
  const garmentGate = deferred<Buffer>();
  const garmentInputs: Array<{ subcategory: string; color?: string; legsBare?: boolean }> = [];
  let parseSignal: AbortSignal | undefined;
  let generateCalls = 0;
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    wardrobe: store,
    listRuns: () => [],
    refreshReport: () => undefined,
    streamWardrobePhoto: async function* ({ signal }): AsyncGenerator<VisionStreamEvent, void, void> {
      parseSignal = signal;
      yield { type: 'start', runId: 'vision-1', model: 'vision-model' };
      await candidateGate.promise;
      yield {
        type: 'candidate',
        index: 0,
        candidate: {
          subcategory: 'tshirt',
          category: 'tops',
          color: '白色',
          legsBare: true,
          cropped: true,
          image: cropBytes,
        },
      };
      await doneGate.promise;
      const record: WardrobeRunRecord = {
        kind: 'vision',
        runId: 'vision-1',
        provider: 'relay',
        model: 'vision-model',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.01,
        estimatedSummary: '视觉识别 1 件 · vision-model',
        itemCount: 1,
      };
      yield {
        type: 'done',
        warnings: ['提示'],
        action: {
          label: '坐椅叉腰',
          prompt: 'sitting on a wooden chair with right hand on hip',
          props: [{ label: '木椅', description: 'a wooden chair', bbox: [200, 500, 800, 950] }],
        },
        poseReference: referenceBytes,
        record,
      };
    },
    generateGarmentImage: async (input) => {
      generateCalls += 1;
      garmentInputs.push({
        subcategory: input.subcategory,
        ...(input.color ? { color: input.color } : {}),
        ...(input.legsBare !== undefined ? { legsBare: input.legsBare } : {}),
      });
      const image = await garmentGate.promise;
      return {
        record: {
          kind: 'garment',
          runId: 'garment-1',
          provider: 'relay',
          model: 'tt-image-2.5',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          durationMs: 1,
          status: 'succeeded',
          estimatedCostCny: 0.05,
          estimatedSummary: '单品图 T恤 白色 · tt-image-2.5',
          subcategory: input.subcategory,
          color: input.color,
        },
        image,
      };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const currentJob = async (): Promise<any> => {
    const res = await jsonRequest(port, 'GET', '/api/photo-import');
    assert.equal(res.status, 200);
    return res.json.job;
  };
  const waitForJob = async (predicate: (job: any) => boolean, label: string): Promise<any> => {
    const deadline = Date.now() + 3000;
    for (;;) {
      const job = await currentJob();
      if (job && predicate(job)) return job;
      if (Date.now() > deadline) assert.fail(`等待超时：${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    // 创建任务立即返回；识别流在响应结束后仍由服务端后台消费，且不自动触发生成。
    const started = await jsonRequest(port, 'POST', '/api/photo-import/tasks', {
      image: sourceDataUrl,
      fileName: 'outfit.jpg',
      scope: 'permanent',
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const jobId: string = started.json.job.id;
    assert.equal(started.json.job.parse.status, 'running');
    assert.equal(started.json.job.active, true);
    assert.equal(started.json.job.candidates.length, 0);
    assert.equal(JSON.stringify(started.json).includes('base64'), false);
    assert.equal(parseSignal?.aborted, false);
    assert.equal(generateCalls, 0);

    // 每个 owner 同时只有一份当前任务。
    const duplicate = await jsonRequest(port, 'POST', '/api/photo-import/tasks', {
      image: sourceDataUrl,
      scope: 'permanent',
    });
    assert.equal(duplicate.status, 409);

    const sourceRes = await fetch(`http://${WEB_HOST}:${port}${started.json.job.sourceUrl}`);
    assert.equal(sourceRes.status, 200);
    assert.match(String(sourceRes.headers.get('cache-control')), /private.*no-store/);
    assert.deepEqual(Buffer.from(await sourceRes.arrayBuffer()), sourceBytes);

    candidateGate.resolve();
    const recognized = await waitForJob((job) => job.candidates.length === 1, '识别候选出现');
    const candidateId: string = recognized.candidates[0].id;
    assert.equal(recognized.parse.status, 'running');
    assert.equal(recognized.parse.action, null);
    assert.equal(recognized.candidates[0].legsBare, true);
    const cropRes = await fetch(`http://${WEB_HOST}:${port}${recognized.candidates[0].imageUrl}`);
    assert.deepEqual(Buffer.from(await cropRes.arrayBuffer()), cropBytes);

    doneGate.resolve();
    const parsed = await waitForJob((job) => job.parse.status === 'succeeded', '识别完成');
    assert.equal(parsed.active, false);
    assert.equal(parsed.parse.action.label, '坐椅叉腰');
    assert.equal(parsed.parse.action.prompt, 'sitting on a wooden chair with right hand on hip');
    assert.deepEqual(parsed.parse.action.props, ['木椅']);
    assert.ok(parsed.parse.action.referenceUrl);
    const referenceRes = await fetch(`http://${WEB_HOST}:${port}${parsed.parse.action.referenceUrl}`);
    assert.deepEqual(Buffer.from(await referenceRes.arrayBuffer()), referenceBytes);

    // 手动触发生成立即返回；生成等待期间仍可读取动作，刷新 bootstrap 也能恢复同一份任务。
    const generating = await jsonRequest(
      port,
      'POST',
      `/api/photo-import/tasks/${jobId}/candidates/${candidateId}/garment-image`,
    );
    assert.equal(generating.status, 202, JSON.stringify(generating.json));
    assert.equal(generating.json.job.candidates[0].generation.status, 'running');
    assert.equal(generating.json.job.active, true);
    assert.equal(generating.json.job.parse.action.label, '坐椅叉腰');
    assert.equal(
      (await jsonRequest(port, 'POST', `/api/photo-import/tasks/${jobId}/candidates/${candidateId}/garment-image`)).status,
      409,
    );
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.photoImport.id, jobId);
    assert.equal(boot.json.photoImport.parse.action.label, '坐椅叉腰');
    assert.equal(boot.json.photoImport.candidates[0].generation.status, 'running');
    assert.equal(boot.json.photoImport.candidates[0].legsBare, true);
    assert.equal(generateCalls, 1);
    assert.deepEqual(garmentInputs[0], { subcategory: 'tshirt', color: '白色', legsBare: true });

    garmentGate.resolve(generatedBytes);
    const generated = await waitForJob(
      (job) => job.candidates[0].generation.status === 'succeeded',
      '单品图生成完成',
    );
    assert.notEqual(generated.candidates[0].imageUrl, recognized.candidates[0].imageUrl);
    const generatedRes = await fetch(`http://${WEB_HOST}:${port}${generated.candidates[0].imageUrl}`);
    assert.deepEqual(Buffer.from(await generatedRes.arrayBuffer()), generatedBytes);

    // 编辑带修订号；旧修订号冲突返回 409。
    const patched = await jsonRequest(
      port,
      'PATCH',
      `/api/photo-import/tasks/${jobId}/candidates/${candidateId}`,
      { color: ' 蓝色 ', expectedRevision: 0 },
    );
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal(patched.json.job.candidates[0].color, '蓝色');
    assert.equal(patched.json.job.candidates[0].revision, 1);
    const stale = await jsonRequest(
      port,
      'PATCH',
      `/api/photo-import/tasks/${jobId}/candidates/${candidateId}`,
      { color: '黑色', expectedRevision: 0 },
    );
    assert.equal(stale.status, 409);

    // 加入衣柜立即排队，后台写入完成后快照和衣柜里都有新单品。
    const saving = await jsonRequest(
      port,
      'POST',
      `/api/photo-import/tasks/${jobId}/candidates/${candidateId}/save`,
    );
    assert.equal(saving.status, 202, JSON.stringify(saving.json));
    const saved = await waitForJob(
      (job) => job.candidates[0].save.status === 'saved',
      '单品加入衣柜',
    );
    assert.ok(saved.candidates[0].save.wardrobeId);
    const items = store.list('permanent');
    assert.equal(items.length, 1);
    assert.equal(items[0]!.subcategory, 'tshirt');
    assert.equal(items[0]!.color, '蓝色');
    const bootSaved = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(bootSaved.json.photoImport.candidates[0].save.status, 'saved');

    // 清除后任务和资产都不可用，并中止识别 controller。
    const dismissed = await jsonRequest(port, 'DELETE', `/api/photo-import/tasks/${jobId}`);
    assert.equal(dismissed.status, 200);
    assert.equal(await currentJob(), null);
    assert.equal(parseSignal?.aborted, true);
    const goneSource = await fetch(`http://${WEB_HOST}:${port}${recognized.sourceUrl}`);
    assert.equal(goneSource.status, 404);
    const goneGenerated = await fetch(`http://${WEB_HOST}:${port}${generated.candidates[0].imageUrl}`);
    assert.equal(goneGenerated.status, 404);
  } finally {
    candidateGate.resolve();
    doneGate.resolve();
    garmentGate.resolve(generatedBytes);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy proposals follow the selected model gender and invalidate stale suggestions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-prebuy-gender-web-'));
  const models = new ModelStore(join(dir, 'models'), ASSETS, null);
  const wardrobe = new WardrobeStore(join(dir, 'wardrobe'));
  const jeans = await wardrobe.add({ subcategory: 'jeans', brand: 'Levi' }, { front: await tinyJpeg() });
  const sneakers = await wardrobe.add({ subcategory: 'sneakers', brand: 'Nike' }, { front: await tinyJpeg() });
  const hairTie = await wardrobe.add({ subcategory: 'hair-tie', brand: 'Scrunchie' }, { front: await tinyJpeg() });
  const sets = new LookSetStore(join(dir, 'sets'));
  const proposeInputs: ProposalGenerationInput[] = [];
  const proposals = [
    {
      id: 'proposal-1',
      title: '配饰点睛',
      reason: '加一个发圈',
      source: 'rules' as const,
      items: [
        { itemId: jeans.id, variantId: 'main' },
        { itemId: sneakers.id, variantId: 'main' },
        { itemId: hairTie.id, variantId: 'main' },
      ],
    },
  ];
  const server = createPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    wardrobe,
    lookSets: sets,
    listRuns: () => [],
    refreshReport: () => undefined,
    recognizeCandidate: async () => ({
      candidates: [
        {
          candidate: { subcategory: 'tshirt', category: 'tops', color: '白色', source: 'vision' },
          image: await tinyJpeg(),
          cropped: true,
        },
      ],
    }),
    proposePrebuy: async (input) => {
      proposeInputs.push(input);
      return { proposals };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const created = await jsonRequest(port, 'POST', '/api/looksets/prebuy', { dataUrl: await jpegDataUrl() });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const setId: string = created.json.set.id;

    // 选男模特后生成：传给生成器的输入带男模特性别。
    const patchedMale = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { modelId: 'modelMale' });
    assert.equal(patchedMale.status, 200, JSON.stringify(patchedMale.json));
    const maleProposals = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(maleProposals.status, 200, JSON.stringify(maleProposals.json));
    assert.equal(proposeInputs[0]!.modelGender, 'male');

    // 男→女：旧建议里的单品对女模特都适用，保留建议。
    const patchedFemale = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { modelId: 'modelFemale' });
    assert.equal(patchedFemale.status, 200, JSON.stringify(patchedFemale.json));
    assert.equal(patchedFemale.json.set.proposals.length, 1);

    const femaleProposals = await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`);
    assert.equal(femaleProposals.status, 200, JSON.stringify(femaleProposals.json));
    assert.equal(proposeInputs[1]!.modelGender, 'female');

    // 女→男：旧建议可能含发圈，切到男模特时清空，需要重新生成。
    const toMale = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { modelId: 'modelMale' });
    assert.equal(toMale.status, 200, JSON.stringify(toMale.json));
    assert.equal(toMale.json.set.proposals.length, 0);
    assert.deepEqual(toMale.json.set.looks, []);

    // 未重新生成就直接试衣：女模特生成、含发圈的建议不能直接用于男模特。
    const backToFemale = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { modelId: 'modelFemale' });
    assert.equal(backToFemale.status, 200);
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`)).status, 200);
    assert.equal(proposeInputs[2]!.modelGender, 'female');
    const staleRender = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      modelId: 'modelMale',
      poseId: models.get('modelMale')!.poses[0]!.id,
    });
    assert.equal(staleRender.status, 400, JSON.stringify(staleRender.json));
    assert.match(staleRender.json.error, /不适合/);

    // 男模特下重新生成：再次清空并以男模特性别生成。
    const maleAgain = await jsonRequest(port, 'PATCH', `/api/looksets/${setId}`, { modelId: 'modelMale' });
    assert.equal(maleAgain.status, 200, JSON.stringify(maleAgain.json));
    assert.equal(maleAgain.json.set.proposals.length, 0);
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${setId}/proposals`)).status, 200);
    assert.equal(proposeInputs[3]!.modelGender, 'male');
    assert.equal(proposeInputs.length, 4);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model import uses explicit gender first and photo-check subjectGender otherwise', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-model-gender-web-'));
  const models = new ModelStore(join(dir, 'models'), ASSETS, null);
  let detectedGender: 'female' | 'male' | undefined = 'male';
  const detectedCheck: ModelPhotoCheckFn = async () => ({
    status: 'passed',
    imageSize: { width: 8, height: 8 },
    ...(detectedGender ? { subjectGender: detectedGender } : {}),
  });
  const server = createRawPreviewServer({
    config: makeConfig(),
    assets: ASSETS,
    models,
    listRuns: () => [],
    refreshReport: () => undefined,
    checkModelPhoto: detectedCheck,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    // 非法性别在视觉校验前就被拒绝。
    const invalid = await jsonRequest(port, 'POST', '/api/models', {
      name: '非法',
      dataUrl: await jpegDataUrl(),
      gender: 'robot',
    });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.json));
    assert.match(invalid.json.error, /性别/);

    // 显式选择覆盖识别结果。
    const explicit = await jsonRequest(port, 'POST', '/api/models', {
      name: '显式女',
      dataUrl: await jpegDataUrl(),
      gender: 'female',
    });
    assert.equal(explicit.status, 200, JSON.stringify(explicit.json));
    assert.equal(explicit.json.model.gender, 'female');

    // 未填 gender 时用照片校验的识别结果。
    const detected = await jsonRequest(port, 'POST', '/api/models', {
      name: '自动男',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(detected.status, 200, JSON.stringify(detected.json));
    assert.equal(detected.json.model.gender, 'male');
    const detectedId = detected.json.model.id as string;

    // 识别不出性别时保持未设置。
    detectedGender = undefined;
    const unknown = await jsonRequest(port, 'POST', '/api/models', {
      name: '看不出',
      dataUrl: await jpegDataUrl(),
    });
    assert.equal(unknown.status, 200, JSON.stringify(unknown.json));
    assert.equal(Object.hasOwn(unknown.json.model, 'gender'), false);

    // PATCH 修改/清除性别，内置模特不可改。
    const cleared = await jsonRequest(port, 'PATCH', `/api/models/${detectedId}`, { gender: '' });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal(cleared.json.model.gender, undefined);
    const setFemale = await jsonRequest(port, 'PATCH', `/api/models/${detectedId}`, { gender: 'female' });
    assert.equal(setFemale.status, 200, JSON.stringify(setFemale.json));
    assert.equal(setFemale.json.model.gender, 'female');
    assert.equal((await jsonRequest(port, 'PATCH', `/api/models/${detectedId}`, { gender: 'unknown' })).json.model.gender, undefined);
    assert.equal((await jsonRequest(port, 'PATCH', `/api/models/${detectedId}`, { gender: 'robot' })).status, 400);
    assert.equal((await jsonRequest(port, 'PATCH', `/api/models/${detectedId}`, {})).status, 400);
    assert.equal((await jsonRequest(port, 'PATCH', '/api/models/modelMale', { gender: 'female' })).status, 409);
    assert.equal((await jsonRequest(port, 'PATCH', '/api/models/missing', { gender: 'male' })).status, 404);
    assert.equal((await jsonRequest(port, 'PATCH', `/api/models/${detectedId}/poses`, { gender: 'male' })).status, 404);

    // 重新加载模特库后性别仍在，bootstrap 同时输出内置与自定义模特的性别。
    const reloaded = new ModelStore(join(dir, 'models'), ASSETS, null);
    assert.equal(reloaded.get(detectedId)!.gender, undefined);
    assert.equal(reloaded.get(explicit.json.model.id)!.gender, 'female');
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.catalog.models.find((model: any) => model.id === 'modelMale')?.gender, 'male');
    assert.equal(boot.json.catalog.models.find((model: any) => model.id === 'modelFemale')?.gender, 'female');
    assert.equal(boot.json.catalog.models.find((model: any) => model.id === explicit.json.model.id)?.gender, 'female');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preview server exposes, saves and resets the image size catalog through relay settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-web-size-settings-'));
  const file = join(dir, 'settings.local.json');
  const config = makeConfig();
  const settings = new RelaySettingsStore(file, { ...config.relay });
  const server = createPreviewServer({
    config,
    assets: ASSETS,
    settings,
    listRuns: () => [],
    refreshReport: () => undefined,
    execute: async () => ({
      kind: 'tryon',
      runId: 'web-size-run',
      caseId: 'web-size',
      provider: 'relay',
      mode: 'single',
      startedAt: '2026-12-21T00:00:00.000Z',
      finishedAt: '2026-12-21T00:00:30.000Z',
      durationMs: 30_000,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      estimatedSummary: '中转 single · 尺寸测试',
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const initial = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json.relay.imageSize.default, { resolution: '2K', aspectRatio: '2:3' });
    assert.deepEqual(initial.json.relay.imageSize.resolutions, ['1K', '2K', '4K']);
    assert.deepEqual(initial.json.relay.imageSize.supportedResolutions, ['1K', '2K', '4K']);
    assert.ok(initial.json.relay.imageSize.supportedAspectRatios.includes('9:16'));
    assert.equal(initial.json.relay.imageSizeOverride, false);

    const custom = {
      default: { resolution: '1K', aspectRatio: '1:1' },
      resolutions: ['1K', '2K'],
      aspectRatios: ['1:1', '16:9'],
    };
    const saved = await jsonRequest(port, 'PUT', '/api/settings/relay', { imageSize: custom });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.relay.imageSize.default, custom.default);
    assert.deepEqual(saved.json.relay.imageSize.resolutions, custom.resolutions);
    assert.deepEqual(saved.json.relay.imageSize.aspectRatios, custom.aspectRatios);
    assert.equal(saved.json.relay.imageSizeOverride, true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).relay.imageSize, custom);

    const invalid = await jsonRequest(port, 'PUT', '/api/settings/relay', {
      imageSize: { default: { resolution: '4K', aspectRatio: '9:16' }, resolutions: ['1K'], aspectRatios: ['1:1'] },
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.error, /默认分辨率必须在启用的分辨率列表里/);
    assert.deepEqual(settings.effective().imageSize, custom);

    const reset = await jsonRequest(port, 'PUT', '/api/settings/relay', { imageSize: null });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.relay.imageSizeOverride, false);
    assert.deepEqual(reset.json.relay.imageSize.resolutions, ['1K', '2K', '4K']);
    assert.deepEqual(reset.json.relay.imageSize.default, { resolution: '2K', aspectRatio: '2:3' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD ignores try-on size and the size catalog: new sets fixed at 2K 2:3, old sets keep locked sizes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-size-'));
  const runsDir = join(dir, 'runs');
  const sourcePath = join(runsDir, 'result.jpg');
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#cc0000'));
  const withSizeRunId = 'ootd-size-with-size';
  const bodyRunId = 'ootd-size-body';
  const oldLockedRunId = 'ootd-size-old-locked';
  const oldMissingRunId = 'ootd-size-old-missing';
  const sets = new LookSetStore(join(dir, 'sets'));
  const shotSizes: Array<{ resolution: string; aspectRatio: string } | undefined> = [];
  // 尺寸目录被改成 1K · 16:9 且停用 2K/2:3：新一套多拍仍应固定 2K · 2:3。
  const baseConfig = ootdConfig();
  const server = createPreviewServer({
    config: {
      ...baseConfig,
      relay: {
        ...baseConfig.relay,
        imageSize: {
          default: { resolution: '1K', aspectRatio: '16:9' },
          resolutions: ['1K', '4K'],
          aspectRatios: ['16:9', '1:1'],
        },
      },
    },
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [
      { ...ootdSourceRecord(withSizeRunId, sourcePath), imageSize: { resolution: '4K', aspectRatio: '9:16' } },
      ootdSourceRecord(bodyRunId, sourcePath),
      ootdSourceRecord(oldLockedRunId, sourcePath),
      ootdSourceRecord(oldMissingRunId, sourcePath),
    ],
    refreshReport: () => undefined,
    generateOotdPlan: async () => ({ proposals: ootdPlanList() }),
    generateOotdShot: async (input) => {
      shotSizes.push(input.imageSize);
      const id = input.plan?.id ?? 'unknown';
      return ootdShotOutcome(id, input.sourceRunId, await ootdTestJpeg(60, 90, '#00aa00'), input.plan?.title);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const planAndRender = async (setId: string): Promise<void> => {
    const planned = await jsonRequest(port, 'POST', `/api/looksets/${setId}/plan`);
    assert.equal(planned.status, 200, JSON.stringify(planned.json));
    assert.equal((await waitLookSet(port, setId)).job.status, 'succeeded');
    const rendered = await jsonRequest(port, 'POST', `/api/looksets/${setId}/render`, {
      planIds: ['plan-1', 'plan-2'],
    });
    assert.equal(rendered.status, 200, JSON.stringify(rendered.json));
    await waitLookSet(
      port,
      setId,
      (set) => set.shots.length === 2 && set.shots.every((shot: any) => shot.status === 'succeeded'),
    );
  };
  try {
    // 请求体带合法 imageSize：忽略；源试衣记录带 4K · 9:16：不继承；新集固定 2K · 2:3。
    const withSize = await jsonRequest(port, 'POST', '/api/looksets/ootd', {
      sourceRunId: withSizeRunId,
      imageSize: { resolution: '1K', aspectRatio: '1:1' },
    });
    assert.equal(withSize.status, 200, JSON.stringify(withSize.json));
    assert.deepEqual(withSize.json.set.imageSize, { resolution: '2K', aspectRatio: '2:3' });
    const withSizeSetId: string = withSize.json.set.id;
    await planAndRender(withSizeSetId);
    assert.deepEqual(shotSizes, [
      { resolution: '2K', aspectRatio: '2:3' },
      { resolution: '2K', aspectRatio: '2:3' },
    ]);

    // 同一源 run 再次创建直接返回已有 set，请求体里的非法/不同尺寸都被忽略。
    shotSizes.length = 0;
    const again = await jsonRequest(port, 'POST', '/api/looksets/ootd', {
      sourceRunId: withSizeRunId,
      imageSize: { resolution: '8K', aspectRatio: '2:3' },
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.set.id, withSizeSetId);
    assert.deepEqual(again.json.set.imageSize, { resolution: '2K', aspectRatio: '2:3' });

    // 请求体带非法 imageSize 也不报错：新集仍然固定 2K · 2:3。
    const ignored = await jsonRequest(port, 'POST', '/api/looksets/ootd', {
      sourceRunId: bodyRunId,
      imageSize: { resolution: '8K', aspectRatio: '2:3' },
    });
    assert.equal(ignored.status, 200, JSON.stringify(ignored.json));
    assert.deepEqual(ignored.json.set.imageSize, { resolution: '2K', aspectRatio: '2:3' });
    await planAndRender(ignored.json.set.id);
    assert.deepEqual(shotSizes, [
      { resolution: '2K', aspectRatio: '2:3' },
      { resolution: '2K', aspectRatio: '2:3' },
    ]);

    // 旧搭配集保留创建时锁定的尺寸（即使当前目录里没有 9:16）；缺尺寸的旧集回退 2K · 2:3。
    const oldLocked = sets.createOotd({
      sourceRunId: oldLockedRunId,
      sourceImage: await ootdTestJpeg(60, 90, '#cc0000'),
      imageSize: { resolution: '4K', aspectRatio: '9:16' },
    });
    const oldMissing = sets.createOotd({
      sourceRunId: oldMissingRunId,
      sourceImage: await ootdTestJpeg(60, 90, '#cc0000'),
    });
    shotSizes.length = 0;
    await planAndRender(oldLocked.id);
    assert.deepEqual(shotSizes, [
      { resolution: '4K', aspectRatio: '9:16' },
      { resolution: '4K', aspectRatio: '9:16' },
    ]);

    shotSizes.length = 0;
    await planAndRender(oldMissing.id);
    assert.deepEqual(shotSizes, [
      { resolution: '2K', aspectRatio: '2:3' },
      { resolution: '2K', aspectRatio: '2:3' },
    ]);

    // 历史/结果入口再次点到旧搭配集：直接返回已有 set 及其锁定尺寸。
    const oldAgain = await jsonRequest(port, 'POST', '/api/looksets/ootd', { sourceRunId: oldLockedRunId });
    assert.equal(oldAgain.status, 200, JSON.stringify(oldAgain.json));
    assert.equal(oldAgain.json.set.id, oldLocked.id);
    assert.deepEqual(oldAgain.json.set.imageSize, { resolution: '4K', aspectRatio: '9:16' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OOTD shot sprite is opt-in per shot, validates, serves and downloads, and keeps the old sprite on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-ootd-sprite-web-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'ootd-sprite-source';
  mkdirSync(join(runsDir, sourceRunId), { recursive: true });
  const sourcePath = join(runsDir, sourceRunId, 'result.jpg');
  writeFileSync(sourcePath, await ootdTestJpeg(60, 90, '#cc0000'));
  const sets = new LookSetStore(join(dir, 'sets'));
  const created = sets.createOotd({ sourceRunId, sourceImage: await ootdTestJpeg(60, 90, '#0000cc') });
  const streetBytes = await ootdTestJpeg(60, 90, '#00aa00');
  const studioBytes = await ootdTestJpeg(60, 90, '#cccc00');
  sets.writeSlot(created.id, 'shot-street', streetBytes);
  sets.writeSlot(created.id, 'shot-studio', studioBytes);
  const { mode: _mode, ...legacyBase } = created;
  sets.save({
    ...legacyBase,
    shots: [
      { sceneId: 'street', slot: 'shot-street', status: 'succeeded', runId: 'old-street' },
      { sceneId: 'cafe', slot: 'shot-cafe', status: 'failed', error: '旧版失败' },
      { sceneId: 'studio', slot: 'shot-studio', status: 'succeeded', runId: 'old-studio' },
    ],
  } as never);
  const prebuy = sets.createPrebuy({
    candidate: { subcategory: 'tshirt', category: 'tops', color: '黑色', pattern: '纯色', source: 'vision' },
    candidateImage: await ootdTestJpeg(60, 90, '#222222'),
  });

  interface SpriteCall {
    sourceRunId: string;
    setId?: string;
    slot: string;
    slotLabel: string;
    shot: Buffer;
  }
  const calls: SpriteCall[] = [];
  let attempt = 0;
  const spriteCellColors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#00ffff', '#ff00ff'];
  const stripedSpritePng = async (size: number, shift: number): Promise<Buffer> => {
    const cellW = Math.floor(size / 3);
    const cellH = Math.floor(size / 2);
    const rects = Array.from({ length: 6 }, (_, index) => {
      const col = index % 3;
      const row = Math.floor(index / 3);
      const color = spriteCellColors[(index + shift) % 6];
      return `<rect x="${col * cellW}" y="${row * cellH}" width="${cellW}" height="${cellH}" fill="${color}"/>`;
    }).join('');
    return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${rects}</svg>`))
      .png()
      .toBuffer();
  };
  let mode: 'ok' | 'defer' | 'fail' = 'ok';
  let release: (() => void) | undefined;
  const writeSummary = (record: OotdSpriteRunRecord): void => {
    const runDir = join(runsDir, record.runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'summary.json'), JSON.stringify(record), 'utf8');
  };

  const server = createPreviewServer({
    config: ootdConfig(),
    assets: ASSETS,
    runsDir,
    lookSets: sets,
    listRuns: () => [ootdSourceRecord(sourceRunId, sourcePath)],
    refreshReport: () => undefined,
    generateOotdShotSprite: async (input) => {
      calls.push({
        sourceRunId: input.sourceRunId,
        setId: input.setId,
        slot: input.slot,
        slotLabel: input.slotLabel,
        shot: input.shot.bytes,
      });
      if (mode === 'defer') await new Promise<void>((resolve) => { release = resolve; });
      attempt += 1;
      const n = attempt;
      const stamp = `2026-12-26T00:0${n}:00.000Z`;
      const baseRecord: OotdSpriteRunRecord = {
        kind: 'sprite',
        runId: `sprite-run-${n}`,
        sourceRunId: input.sourceRunId,
        setId: input.setId,
        slot: input.slot,
        label: input.slotLabel,
        provider: 'relay',
        startedAt: stamp,
        finishedAt: stamp,
        durationMs: 1,
        status: 'succeeded',
        estimatedCostCny: 0.05,
        actualCostCny: 0.04,
        estimatedSummary: `OOTD 精灵动图 ${input.slotLabel} · tt-image-2.5`,
        cols: 3,
        rows: 2,
        width: 60 + n,
        height: 60 + n,
      };
      if (mode === 'fail') {
        const failed: OotdSpriteRunRecord = {
          ...baseRecord,
          status: 'failed',
          actualCostCny: undefined,
          width: undefined,
          height: undefined,
          error: '精灵图模型挂了',
        };
        writeSummary(failed);
        return { record: failed };
      }
      const png = await stripedSpritePng(60 + n, n);
      const record: OotdSpriteRunRecord = { ...baseRecord, width: 60 + n, height: 60 + n };
      writeSummary(record);
      return { record, png, width: 60 + n, height: 60 + n };
    },
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://${WEB_HOST}:${port}`;
  try {
    // 预检：不存在/非 ootd/未知槽位 404；未成功或未开始的多拍图 409；不调用生成器。
    assert.equal((await jsonRequest(port, 'POST', '/api/looksets/lookset-missing/shots/shot-street/sprite')).status, 404);
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${prebuy.id}/shots/shot-street/sprite`)).status, 404);
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-nope/sprite`)).status, 404);
    assert.equal((await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-1/sprite`)).status, 404);
    const unfinished = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-cafe/sprite`);
    assert.equal(unfinished.status, 409);
    assert.match(unfinished.json.error, /先完成这张多拍图/);
    assert.equal(calls.length, 0, '预检失败不调用付费生成');
    assert.equal((await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite`)).status, 404);

    // 第一次点击：任务运行中，响应带 job.operation='sprite' 与目标 slot；并发生成被 409 挡住。
    mode = 'defer';
    const started = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-street/sprite`);
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(started.json.set.job.operation, 'sprite');
    assert.equal(started.json.set.job.slot, 'shot-street');
    assert.equal(started.json.set.job.status, 'running');
    assert.equal(started.json.set.active, true);
    assert.equal(started.json.set.costs.spriteCny, 0.05);
    const streetWhileRunning = started.json.set.shots.find((shot: any) => shot.slot === 'shot-street');
    assert.equal(streetWhileRunning.status, 'succeeded', '精灵图任务不改写多拍图状态');
    assert.equal(streetWhileRunning.spriteUrl, undefined);
    assert.equal(streetWhileRunning.url, `/media/lookset/${created.id}/shot-street`);
    const concurrent = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-studio/sprite`);
    assert.equal(concurrent.status, 409);
    assert.equal(calls.length, 1);
    release?.();
    const done = await waitLookSet(port, created.id);
    assert.equal(done.job.status, 'succeeded');
    assert.equal(done.job.operation, 'sprite');
    assert.equal(done.job.slot, 'shot-street');
    assert.equal(calls[0]!.sourceRunId, sourceRunId);
    assert.equal(calls[0]!.setId, created.id);
    assert.equal(calls[0]!.slot, 'shot-street');
    assert.equal(calls[0]!.slotLabel, '街头漫步');
    assert.deepEqual(calls[0]!.shot, streetBytes, 'Image 1 是用户点的那张多拍图');
    const street = done.shots.find((shot: any) => shot.slot === 'shot-street');
    assert.equal(street.url, `/media/lookset/${created.id}/shot-street`);
    assert.equal(street.spriteUrl, `/media/lookset/${created.id}/shot-street-sprite`);
    assert.equal(street.spriteDownloadUrl, `/media/lookset/${created.id}/shot-street-sprite?download=1`);
    assert.equal(street.spriteGifUrl, `/media/lookset/${created.id}/shot-street-sprite-gif`);
    assert.equal(street.spriteGifDownloadUrl, `/media/lookset/${created.id}/shot-street-sprite-gif?download=1`);
    assert.deepEqual(street.sprite, {
      cols: 3,
      rows: 2,
      frameMs: 220,
      width: 61,
      height: 61,
      generatedAt: '2026-12-26T00:01:00.000Z',
    });
    const studio = done.shots.find((shot: any) => shot.slot === 'shot-studio');
    assert.equal(studio.spriteUrl, undefined, '只生成被点击的那一张');
    assert.equal(done.shots.find((shot: any) => shot.slot === 'shot-cafe').spriteUrl, undefined);
    const spritePath = join(dir, 'sets', created.id, 'shot-street-sprite.png');
    assert.ok(existsSync(spritePath));
    const firstPng = readFileSync(spritePath);
    const manifest = JSON.parse(readFileSync(join(dir, 'sets', created.id, 'manifest.json'), 'utf8')) as any;
    assert.equal(manifest.job.operation, 'sprite');
    assert.equal(manifest.job.slot, 'shot-street');
    assert.equal(manifest.shotSprites['shot-street'].runId, 'sprite-run-1');
    assert.equal(manifest.shotSprites['shot-studio'], undefined);

    // 精灵图媒体：原图 200、下载带文件名、no-store；未生成的槽位 404。
    const spriteRes = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite`);
    assert.equal(spriteRes.status, 200);
    assert.equal(spriteRes.headers.get('content-type'), 'image/png');
    assert.match(String(spriteRes.headers.get('cache-control')), /no-store/);
    assert.equal(spriteRes.headers.get('content-disposition'), null);
    assert.deepEqual(Buffer.from(await spriteRes.arrayBuffer()), firstPng);
    const spriteDownload = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite?download=1`);
    assert.equal(spriteDownload.status, 200);
    assert.equal(spriteDownload.headers.get('content-disposition'), `attachment; filename="ootd-${created.id}-shot-street-sprite.png"`);
    assert.deepEqual(Buffer.from(await spriteDownload.arrayBuffer()), firstPng);
    assert.equal((await fetch(`${base}/media/lookset/${created.id}/shot-studio-sprite`)).status, 404);
    assert.equal((await fetch(`${base}/media/lookset/${created.id}/shot-cafe-sprite`)).status, 404);

    // 精灵动图：按需从精灵图 PNG 合成 6 帧循环 GIF 并缓存；下载带 .gif 文件名；未生成的槽位 404。
    const gifRes = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite-gif`);
    assert.equal(gifRes.status, 200);
    assert.equal(gifRes.headers.get('content-type'), 'image/gif');
    assert.match(String(gifRes.headers.get('cache-control')), /no-store/);
    assert.equal(gifRes.headers.get('content-disposition'), null);
    const firstGif = Buffer.from(await gifRes.arrayBuffer());
    assert.equal(firstGif.subarray(0, 6).toString('latin1'), 'GIF89a');
    const firstGifMeta = await sharp(firstGif, { animated: true }).metadata();
    assert.equal(firstGifMeta.format, 'gif');
    assert.equal(firstGifMeta.pages, 6);
    assert.equal(firstGifMeta.width, 20, '61 / 3 向下取整');
    assert.equal(firstGifMeta.pageHeight, 30, '61 / 2 向下取整');
    assert.deepEqual(firstGifMeta.delay, [220, 220, 220, 220, 220, 220]);
    assert.equal(firstGifMeta.loop, 0);
    const gifPath = join(dir, 'sets', created.id, 'shot-street-sprite.gif');
    assert.ok(existsSync(gifPath));
    assert.deepEqual(readFileSync(gifPath), firstGif);
    const gifAgain = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite-gif`);
    assert.deepEqual(Buffer.from(await gifAgain.arrayBuffer()), firstGif, '第二次请求直接命中缓存');
    const gifDownload = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite-gif?download=1`);
    assert.equal(gifDownload.status, 200);
    assert.equal(gifDownload.headers.get('content-type'), 'image/gif');
    assert.equal(gifDownload.headers.get('content-disposition'), `attachment; filename="ootd-${created.id}-shot-street-sprite.gif"`);
    assert.deepEqual(Buffer.from(await gifDownload.arrayBuffer()), firstGif);
    assert.equal((await fetch(`${base}/media/lookset/${created.id}/shot-studio-sprite-gif`)).status, 404);
    assert.equal((await fetch(`${base}/media/lookset/${created.id}/shot-cafe-sprite-gif`)).status, 404);

    // 派生费用把精灵图计入源结果的 derivedCost，不改 shot 次数。
    const history = await jsonRequest(port, 'GET', '/api/history');
    assert.equal(history.status, 200);
    const sourceItem = history.json.items.find((item: any) => item.runId === sourceRunId);
    assert.ok(sourceItem.derivedCost, '精灵图费用应出现在派生费用里');
    assert.equal(sourceItem.derivedCost.spriteAttempts, 1);
    assert.equal(sourceItem.derivedCost.spriteCny, 0.04);
    assert.equal(sourceItem.derivedCost.shotAttempts, 0);
    assert.equal(sourceItem.derivedCost.totalCny, 0.04);
    assert.deepEqual(
      sourceItem.derivedCost.items.map((item: any) => [item.kind, item.label, item.status, item.costCny]),
      [['sprite', '街头漫步', 'succeeded', 0.04]],
    );

    // 重新生成：覆盖文件并更新 generatedAt，旧静图不变。
    mode = 'ok';
    const again = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-street/sprite`);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    const regenerated = await waitLookSet(port, created.id);
    assert.equal(regenerated.job.status, 'succeeded');
    const secondPng = readFileSync(spritePath);
    assert.ok(!secondPng.equals(firstPng));
    const secondPngMeta = await sharp(secondPng).metadata();
    assert.equal(secondPngMeta.format, 'png');
    assert.equal(secondPngMeta.width, 62);
    assert.equal(secondPngMeta.height, 62);
    const streetAgain = regenerated.shots.find((shot: any) => shot.slot === 'shot-street');
    assert.equal(streetAgain.spriteUrl, `/media/lookset/${created.id}/shot-street-sprite`);
    assert.equal(streetAgain.sprite.generatedAt, '2026-12-26T00:02:00.000Z');
    assert.equal(streetAgain.sprite.width, 62);
    assert.deepEqual(Buffer.from(await (await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite`)).arrayBuffer()), secondPng);
    assert.equal(existsSync(gifPath), false, '重新生成后旧 GIF 缓存被清除');
    const secondGifRes = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite-gif`);
    assert.equal(secondGifRes.status, 200);
    const secondGif = Buffer.from(await secondGifRes.arrayBuffer());
    assert.ok(!secondGif.equals(firstGif), '按新精灵图重新合成');
    const secondGifMeta = await sharp(secondGif, { animated: true }).metadata();
    assert.equal(secondGifMeta.pages, 6);
    assert.equal(secondGifMeta.width, 20);
    assert.equal(secondGifMeta.pageHeight, 31, '62 / 2 向下取整');
    assert.deepEqual(readFileSync(gifPath), secondGif);
    assert.equal(calls.length, 2);

    // 失败：任务标 failed 并带错误，旧精灵图仍保留并可访问；累计尝试计入派生费用。
    mode = 'fail';
    const failedPost = await jsonRequest(port, 'POST', `/api/looksets/${created.id}/shots/shot-street/sprite`);
    assert.equal(failedPost.status, 200, JSON.stringify(failedPost.json));
    const failedJob = await waitLookSet(port, created.id);
    assert.equal(failedJob.job.status, 'failed');
    assert.equal(failedJob.job.operation, 'sprite');
    assert.equal(failedJob.job.slot, 'shot-street');
    assert.match(failedJob.job.error, /精灵图模型挂了/);
    const streetAfterFail = failedJob.shots.find((shot: any) => shot.slot === 'shot-street');
    assert.equal(streetAfterFail.spriteUrl, `/media/lookset/${created.id}/shot-street-sprite`, '失败保留旧图');
    assert.equal(streetAfterFail.sprite.generatedAt, '2026-12-26T00:02:00.000Z');
    assert.deepEqual(readFileSync(spritePath), secondPng);
    assert.deepEqual(readFileSync(gifPath), secondGif, '失败保留旧 GIF 缓存');
    const gifAfterFail = await fetch(`${base}/media/lookset/${created.id}/shot-street-sprite-gif`);
    assert.equal(gifAfterFail.status, 200);
    assert.deepEqual(Buffer.from(await gifAfterFail.arrayBuffer()), secondGif);
    const historyAfterFail = await jsonRequest(port, 'GET', '/api/history');
    const derivedAfterFail = historyAfterFail.json.items.find((item: any) => item.runId === sourceRunId).derivedCost;
    assert.equal(derivedAfterFail.spriteAttempts, 3);
    assert.equal(derivedAfterFail.spriteCny, 0.13);
    assert.equal(derivedAfterFail.totalCny, 0.13);
    assert.deepEqual(
      derivedAfterFail.items.map((item: any) => [item.kind, item.status, item.costCny]),
      [
        ['sprite', 'succeeded', 0.04],
        ['sprite', 'succeeded', 0.04],
        ['sprite', 'failed', 0.05],
      ],
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual shape repair endpoint fixes a local result once, updates its summary, and guards concurrency', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-shape-repair-'));
  const runsDir = join(dir, 'runs');
  const sourceRunId = 'shape-source';
  const sourceDir = join(runsDir, sourceRunId);
  mkdirSync(sourceDir, { recursive: true });
  const original = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#445566' } }).jpeg().toBuffer();
  const repairedBytes = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#774444' } }).jpeg().toBuffer();
  const resultPath = join(sourceDir, 'result.jpg');
  writeFileSync(resultPath, original);
  const caseJson = {
    id: 'shape-endpoint-case',
    provider: 'relay',
    mode: 'single',
    person: { url: 'https://example.com/person.jpg' },
    garmentImages: [{
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops'],
      detail: 'beige knit top',
      garmentAttributes: { fit: 'loose', hemLandmark: 'knee', sleeveLength: 'long' },
    }],
    options: { relayAspectRatio: '2:3', relayResolution: '2K' },
  };
  writeFileSync(join(sourceDir, 'case.json'), JSON.stringify(caseJson), 'utf8');
  const sourceRecord: RunRecord = {
    kind: 'tryon',
    runId: sourceRunId,
    caseId: 'shape-endpoint-case',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: '2026-12-28T00:00:10.000Z',
    durationMs: 10_000,
    status: 'succeeded',
    estimatedCostCny: 0.1,
    actualCostCny: 0.09,
    resultFile: resultPath,
    estimatedSummary: '源试衣结果',
  };
  writeFileSync(join(sourceDir, 'summary.json'), JSON.stringify(sourceRecord), 'utf8');
  const records: StoredRunRecord[] = [sourceRecord];

  // 缺 case.json 的源记录，用于 409。
  const noCaseDir = join(runsDir, 'shape-no-case');
  mkdirSync(noCaseDir, { recursive: true });
  writeFileSync(join(noCaseDir, 'result.jpg'), original);
  records.push({ ...sourceRecord, runId: 'shape-no-case', resultFile: join(noCaseDir, 'result.jpg') });
  // 非 tryon 记录，用于 404。
  records.push({ ...sourceRecord, runId: 'shape-shot', kind: 'shot' } as unknown as StoredRunRecord);

  const reservations: unknown[] = [];
  const settled: ShapeRunRecord[] = [];
  let refreshCount = 0;
  let mode: 'mismatch' | 'pass' | 'hold' = 'mismatch';
  let releaseHold: (() => void) | undefined;
  let markHoldStarted: (() => void) | undefined;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const holdStarted = new Promise<void>((resolve) => { markHoldStarted = resolve; });
  const observation = (fit: string) => ({
    status: 'succeeded' as const,
    totalLatencyMs: 1,
    usage: { cost: 0.03 },
    content: JSON.stringify({
      fields: {
        fit: { visible: true, value: fit },
        hemLandmark: { visible: true, value: 'knee' },
        sleeveLength: { visible: true, value: 'long' },
      },
    }),
  });

  const shapeConfigBase = makeConfig();
  const server = createPreviewServer({
    config: {
      ...shapeConfigBase,
      relay: {
        ...shapeConfigBase.relay,
        visionModel: 'vision-1',
        visionUnitCostCny: 0.02,
        shapeCheck: true,
      },
    },
    assets: ASSETS,
    runsDir,
    listRuns: () => records,
    refreshReport: () => { refreshCount += 1; },
    budget: () => ({ reservedCny: 0.12 }),
    recorder: {
      reserve: (input) => { reservations.push(input); },
      settle: (record) => { settled.push(record as ShapeRunRecord); },
    },
    shapeVisionExecute: async () => {
      if (mode === 'hold') {
        markHoldStarted?.();
        await hold;
      }
      return observation(mode === 'pass' ? 'loose' : 'slim');
    },
    shapeRepairExecute: async () => ({
      status: 'succeeded',
      resultUrl: `data:image/jpeg;base64,${repairedBytes.toString('base64')}`,
      usage: { cost: 0.04 },
      totalLatencyMs: 1,
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.shapeCheck.available, true);

    // 发现差异：修补一次、备份原图、覆盖结果、回写源摘要、只记一条 shape 记录。
    const repaired = await jsonRequest(port, 'POST', `/api/history/${sourceRunId}/shape-repair`);
    assert.equal(repaired.status, 200, JSON.stringify(repaired.json));
    assert.equal(repaired.json.ok, true);
    assert.equal(repaired.json.repaired, true);
    assert.equal(repaired.json.shapeCheck.status, 'mismatch');
    assert.equal(repaired.json.shapeRepair.status, 'succeeded');
    assert.equal(repaired.json.item.shapeCheck.status, 'mismatch');
    assert.equal(repaired.json.item.shapeRepair.status, 'succeeded');
    assert.equal(repaired.json.record.kind, 'shape');
    assert.deepEqual(repaired.json.budget, { reservedCny: 0.12 });
    assert.equal(refreshCount, 1);
    assert.equal(reservations.length, 1);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.estimatedCostCny, 0.07);
    assert.equal(settled[0]!.actualCostCny, 0.07);
    assert.ok(existsSync(join(runsDir, settled[0]!.runId, 'summary.json')));

    const backupPath = join(sourceDir, 'result-before-shape-repair.jpg');
    assert.deepEqual(readFileSync(backupPath), original);
    assert.notDeepEqual(readFileSync(resultPath), original);
    const sourceSummary = JSON.parse(readFileSync(join(sourceDir, 'summary.json'), 'utf8')) as RunRecord;
    assert.equal(sourceSummary.kind, 'tryon');
    assert.equal(sourceSummary.shapeCheck?.status, 'mismatch');
    assert.equal(sourceSummary.shapeRepair?.status, 'succeeded');

    // 核对通过：不改图、不新增修补，并清掉旧的 shapeRepair。
    const repairedBytesAfterFirst = readFileSync(resultPath);
    mode = 'pass';
    const passed = await jsonRequest(port, 'POST', `/api/history/${sourceRunId}/shape-repair`);
    assert.equal(passed.status, 200, JSON.stringify(passed.json));
    assert.equal(passed.json.repaired, false);
    assert.equal(passed.json.shapeCheck.status, 'pass');
    assert.equal(passed.json.item.shapeRepair, undefined);
    assert.deepEqual(readFileSync(resultPath), repairedBytesAfterFirst);
    assert.deepEqual(readFileSync(backupPath), original);
    const summaryAfterPass = JSON.parse(readFileSync(join(sourceDir, 'summary.json'), 'utf8')) as RunRecord;
    assert.equal(summaryAfterPass.shapeCheck?.status, 'pass');
    assert.equal(Object.hasOwn(summaryAfterPass, 'shapeRepair'), false);
    assert.equal(settled.length, 2);

    // 不存在 / 非 tryon / 缺少 case.json 的边界。
    assert.equal((await jsonRequest(port, 'POST', '/api/history/shape-missing/shape-repair')).status, 404);
    assert.equal((await jsonRequest(port, 'POST', '/api/history/shape-shot/shape-repair')).status, 404);
    assert.equal((await jsonRequest(port, 'POST', '/api/history/shape-no-case/shape-repair')).status, 409);

    // 并发请求在第一次核对进行中返回 409，完成后不再锁住。
    mode = 'hold';
    const first = jsonRequest(port, 'POST', `/api/history/${sourceRunId}/shape-repair`);
    await holdStarted;
    const second = await jsonRequest(port, 'POST', `/api/history/${sourceRunId}/shape-repair`);
    assert.equal(second.status, 409);
    releaseHold?.();
    const firstResult = await first;
    assert.equal(firstResult.status, 200, JSON.stringify(firstResult.json));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual shape repair endpoint returns 503 when shape check is disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-shape-repair-off-'));
  const runsDir = join(dir, 'runs');
  const sourceDir = join(runsDir, 'shape-off');
  mkdirSync(sourceDir, { recursive: true });
  const original = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#445566' } }).jpeg().toBuffer();
  const resultPath = join(sourceDir, 'result.jpg');
  writeFileSync(resultPath, original);
  const record: RunRecord = {
    kind: 'tryon',
    runId: 'shape-off',
    caseId: 'shape-off',
    provider: 'relay',
    mode: 'single',
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: '2026-12-28T00:00:10.000Z',
    durationMs: 10_000,
    status: 'succeeded',
    estimatedCostCny: 0.05,
    resultFile: resultPath,
    estimatedSummary: '源试衣结果',
  };
  const base = makeConfig();
  const server = createPreviewServer({
    config: {
      ...base,
      relay: { ...base.relay, visionModel: 'vision-1', shapeCheck: false },
    },
    assets: ASSETS,
    runsDir,
    listRuns: () => [record],
    refreshReport: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, WEB_HOST, resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const boot = await jsonRequest(port, 'GET', '/api/bootstrap');
    assert.equal(boot.json.shapeCheck.available, false);
    const denied = await jsonRequest(port, 'POST', '/api/history/shape-off/shape-repair');
    assert.equal(denied.status, 503);
    assert.deepEqual(readFileSync(resultPath), original);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
