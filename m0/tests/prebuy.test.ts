import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import type { CandidateGarment, PrebuyProposal } from '../src/looksets.ts';
import {
  PrebuyFeasibilityError,
  buildPrebuyCatalog,
  buildProposalPrompt,
  composeFallbackProposals,
  filterCatalogForModel,
  generatePrebuyProposals,
  isCompleteOutfit,
  runCandidateRecognition,
  validateProposalText,
  type PrebuyCatalogEntry,
} from '../src/prebuy.ts';
import type { Category, WardrobeRunRecord } from '../src/types.ts';
import type { WardrobeItem } from '../src/wardrobe.ts';

function makeConfig(overrides: Partial<AppConfig['relay']> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
      visionModel: 'gemini-2.5-flash',
      ...overrides,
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

const candidate: CandidateGarment = {
  subcategory: 'tshirt',
  category: 'tops',
  color: '白色',
  pattern: '纯色',
  source: 'vision',
};

function entry(
  itemId: string,
  subcategory: string,
  category: PrebuyCatalogEntry['category'],
  color?: string,
  variantId = 'main',
): PrebuyCatalogEntry {
  return {
    itemId,
    variantId,
    subcategory,
    category,
    ...(color ? { color } : {}),
    name: itemId,
  };
}

function baseCatalog(): PrebuyCatalogEntry[] {
  return [
    entry('wd-jeans', 'jeans', 'bottoms', '蓝色'),
    entry('wd-slacks', 'slacks', 'bottoms', '黑色'),
    entry('wd-sneakers', 'sneakers', 'shoes', '白色'),
    entry('wd-boots', 'boots', 'shoes', '棕色'),
    entry('wd-coat', 'coat', 'outwear', '驼色'),
    entry('wd-cap', 'cap', 'hats', '黑色'),
  ];
}

function keyOf(proposal: PrebuyProposal): string {
  return proposal.items
    .map((item) => `${item.itemId}:${item.variantId}`)
    .sort()
    .join('|');
}

async function flatJpeg(width = 800, height = 1200): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#445566' } }).jpeg().toBuffer();
}

test('runCandidateRecognition maps all recognized items into cropped prebuy candidates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-prebuy-recognize-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const calls: Array<Record<string, unknown>> = [];
    const image = await flatJpeg();
    const outcome = await runCandidateRecognition({
      image,
      config: makeConfig(),
      runsDir: root,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body) => {
        calls.push(body);
        return {
          status: 'succeeded',
          totalLatencyMs: 12,
          usage: { cost: 0.02 },
          content: JSON.stringify({
            subject: { type: 'person', description: 'woman in a dress and a wig', bbox: [50, 50, 750, 1150] },
            action: { label: '侧身叉腰', prompt: 'standing with right hand on hip' },
            items: [
              { subcategory: 'dress', color: '藏青', pattern: '碎花', bbox: [80, 100, 720, 800] },
              { subcategory: 'wig', color: '银色', bbox: [120, 60, 680, 260] },
            ],
          }),
        };
      },
    });

    assert.equal(calls.length, 1);
    const body = calls[0]!;
    assert.equal(body.model, 'gemini-2.5-flash');
    assert.equal(body.response_format && (body.response_format as { type: string }).type, 'json_object');
    assert.equal(outcome.candidates.length, 2);
    assert.equal(outcome.candidates[0]!.candidate.subcategory, 'dress');
    assert.equal(outcome.candidates[0]!.candidate.category, 'dresses');
    assert.equal(outcome.candidates[0]!.candidate.color, '藏青');
    assert.equal(outcome.candidates[0]!.candidate.pattern, '碎花');
    assert.equal(outcome.candidates[0]!.candidate.source, 'vision');
    assert.equal(outcome.candidates[0]!.cropped, true);
    assert.equal(outcome.candidates[0]!.image.length > 0, true);
    assert.equal(outcome.candidates[1]!.candidate.subcategory, 'wig');
    assert.equal(outcome.candidates[1]!.candidate.category, 'wigs');
    assert.equal(outcome.record?.kind, 'vision');
    assert.equal(outcome.record?.status, 'succeeded');
    assert.equal(outcome.record?.itemCount, 2);
    assert.match(outcome.record?.estimatedSummary ?? '', /买前候选识别 2 件/);
    assert.equal(ledger.length, 1);
    assert.ok(existsSync(join(root, outcome.record!.runId, 'request.json')));
    const requestText = readFileSync(join(root, outcome.record!.runId, 'request.json'), 'utf8');
    assert.doesNotMatch(requestText, /base64,[A-Za-z0-9+/]{40}/);
    assert.ok(existsSync(join(root, outcome.record!.runId, 'summary.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runCandidateRecognition keeps unknown subcategories as manual candidates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-prebuy-unknown-'));
  try {
    const outcome = await runCandidateRecognition({
      image: await flatJpeg(),
      config: makeConfig(),
      runsDir: root,
      recordLedger: () => {},
      execute: async () => ({
        status: 'succeeded',
        totalLatencyMs: 4,
        content: JSON.stringify({
          items: [
            { subcategory: 'spacesuit', color: '银色', bbox: [100, 100, 700, 900] },
            { subcategory: 'tshirt', color: '白色', bbox: [100, 300, 700, 600] },
          ],
        }),
      }),
    });
    assert.equal(outcome.candidates.length, 2);
    assert.equal(outcome.candidates[0]!.candidate.subcategory, '');
    assert.equal(outcome.candidates[0]!.candidate.category, '');
    assert.equal(outcome.candidates[0]!.candidate.color, '银色');
    assert.equal(outcome.candidates[0]!.candidate.source, 'manual');
    assert.equal(outcome.candidates[1]!.candidate.subcategory, 'tshirt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runCandidateRecognition skips without a vision model and records provider failures', async () => {
  let called = false;
  const skipped = await runCandidateRecognition({
    image: Buffer.from('x'),
    config: makeConfig({ visionModel: '' }),
    execute: async () => {
      called = true;
      return { status: 'succeeded', totalLatencyMs: 1, content: '{}' };
    },
  });
  assert.equal(called, false);
  assert.equal(skipped.skipped, true);
  assert.deepEqual(skipped.candidates, []);
  assert.ok(skipped.error);

  const root = mkdtempSync(join(tmpdir(), 'fitting-prebuy-recognize-fail-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const failed = await runCandidateRecognition({
      image: await flatJpeg(),
      config: makeConfig(),
      runsDir: root,
      recordLedger: (record) => ledger.push(record),
      execute: async () => ({ status: 'failed', totalLatencyMs: 3, error: 'HTTP 500' }),
    });
    assert.deepEqual(failed.candidates, []);
    assert.match(failed.error ?? '', /HTTP 500/);
    assert.equal(failed.record?.status, 'failed');
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildPrebuyCatalog keeps only permanent items, all variants, and compact fields', () => {
  const permanent: WardrobeItem = {
    id: 'wd-top',
    category: 'tops',
    subcategory: 'tshirt',
    brand: 'UNIQLO',
    model: 'U',
    notes: '私人备注不应发给模型',
    link: 'https://example.invalid/item',
    images: { front: 'wardrobe/images/wd-top/front.jpg' },
    variants: [
      { id: 'main', color: '白色', pattern: '纯色', images: { front: 'wardrobe/images/wd-top/front.jpg' } },
      { id: 'wv-blue', color: '蓝色', images: { front: 'wardrobe/images/wd-top/wv-blue/front.jpg' } },
    ],
    createdAt: '2026-12-01T00:00:00.000Z',
  };
  const temporary: WardrobeItem = {
    ...permanent,
    id: 'wd-temp',
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  const expired: WardrobeItem = {
    ...permanent,
    id: 'wd-expired',
    expiresAt: '2000-01-01T00:00:00.000Z',
  };
  const catalog = buildPrebuyCatalog([permanent, temporary, expired]);
  assert.deepEqual(
    catalog.map((item) => `${item.itemId}:${item.variantId}`),
    ['wd-top:main', 'wd-top:wv-blue'],
  );
  assert.equal(catalog[0]!.color, '白色');
  assert.equal(catalog[0]!.name, 'UNIQLO U');
  assert.equal(catalog[1]!.color, '蓝色');
  assert.equal(catalog[0]!.category, 'tops');
  assert.equal(Object.hasOwn(catalog[0]!, 'notes'), false);
  assert.equal(Object.hasOwn(catalog[0]!, 'link'), false);
});

test('composeFallbackProposals defaults to one complete outfit including the candidate', () => {
  const result = composeFallbackProposals(candidate, baseCatalog());
  assert.deepEqual(result.missing, []);
  assert.equal(result.proposals.length, 1);
  const proposal = result.proposals[0]!;
  assert.equal(proposal.source, 'rules');
  assert.ok(proposal.title);
  assert.ok(proposal.reason.includes('T恤'));
  const categories: Category[] = [
    'tops',
    ...proposal.items.map((item) => baseCatalog().find((e) => e.itemId === item.itemId)!.category),
  ];
  assert.equal(isCompleteOutfit('tops', categories), true);
});

test('composeFallbackProposals can still build multiple distinct complete outfits when requested', () => {
  const result = composeFallbackProposals(candidate, baseCatalog(), 3);
  assert.deepEqual(result.missing, []);
  assert.equal(result.proposals.length, 3);
  assert.equal(new Set(result.proposals.map(keyOf)).size, 3);
  for (const proposal of result.proposals) {
    assert.equal(proposal.source, 'rules');
    assert.ok(proposal.title);
    assert.ok(proposal.reason.includes('T恤'));
    assert.ok(proposal.items.length >= 2);
    const ids = proposal.items.map((item) => item.itemId);
    assert.equal(new Set(ids).size, ids.length);
    const categories: Category[] = [
      'tops',
      ...proposal.items.map((item) => baseCatalog().find((e) => e.itemId === item.itemId)!.category),
    ];
    assert.equal(isCompleteOutfit('tops', categories), true);
  }
});

test('composeFallbackProposals enriches a single base with outerwear and accessories', () => {
  const catalog = [
    entry('wd-jeans', 'jeans', 'bottoms'),
    entry('wd-sneakers', 'sneakers', 'shoes'),
    entry('wd-coat', 'coat', 'outwear'),
    entry('wd-cap', 'cap', 'hats'),
  ];
  const result = composeFallbackProposals(candidate, catalog, 3);
  assert.equal(result.proposals.length, 3);
  assert.equal(new Set(result.proposals.map(keyOf)).size, 3);
  const usedItems = result.proposals.flatMap((proposal) => proposal.items.map((item) => item.itemId));
  assert.ok(usedItems.includes('wd-coat'));
  assert.ok(usedItems.includes('wd-cap'));
});

test('composeFallbackProposals reports missing categories and respects dress/costume rules', () => {
  const noShoes = composeFallbackProposals(candidate, [entry('wd-jeans', 'jeans', 'bottoms')], 3);
  assert.equal(noShoes.proposals.length, 0);
  assert.deepEqual(noShoes.missing, ['鞋']);

  const outwearCandidate: CandidateGarment = {
    subcategory: 'coat',
    category: 'outwear',
    source: 'manual',
  };
  const noTop = composeFallbackProposals(
    outwearCandidate,
    [entry('wd-jeans', 'jeans', 'bottoms'), entry('wd-sneakers', 'sneakers', 'shoes')],
    3,
  );
  assert.equal(noTop.proposals.length, 0);
  assert.deepEqual(noTop.missing, ['上装']);

  const dressCandidate: CandidateGarment = { subcategory: 'dress', category: 'dresses', source: 'manual' };
  const dressCatalog = [
    entry('wd-shoes', 'sneakers', 'shoes'),
    entry('wd-top', 'tshirt', 'tops'),
    entry('wd-jeans', 'jeans', 'bottoms'),
  ];
  const dressResult = composeFallbackProposals(dressCandidate, dressCatalog, 3);
  assert.equal(dressResult.proposals.length, 1);
  assert.deepEqual(
    dressResult.proposals[0]!.items.map((item) => item.itemId),
    ['wd-shoes'],
  );
});

test('composeFallbackProposals pairs a wig candidate with a costume or a complete outfit', () => {
  const wigCandidate: CandidateGarment = { subcategory: 'wig', category: 'wigs', color: '银色', source: 'vision' };
  // 衣柜有整套造型：假发可以和整套造型同搭（替换自带发型）。
  const withCostume = composeFallbackProposals(wigCandidate, [entry('wd-costume', 'costume', 'costume')], 3);
  assert.deepEqual(withCostume.missing, []);
  assert.ok(withCostume.proposals.length >= 1);
  assert.ok(withCostume.proposals.every((proposal) => proposal.items.some((item) => item.itemId === 'wd-costume')));
  // 没有整套造型时沿用配饰规则：需要鞋 + 连衣裙或上装/下装。
  const noCostume = composeFallbackProposals(wigCandidate, [entry('wd-jeans', 'jeans', 'bottoms')], 3);
  assert.equal(noCostume.proposals.length, 0);
  assert.deepEqual(noCostume.missing, ['鞋', '上装']);
  const ordinary = composeFallbackProposals(
    wigCandidate,
    [entry('wd-top', 'tshirt', 'tops'), entry('wd-jeans', 'jeans', 'bottoms'), entry('wd-sneakers', 'sneakers', 'shoes')],
    3,
  );
  assert.deepEqual(ordinary.missing, []);
  assert.ok(ordinary.proposals.length >= 1);
  assert.ok(ordinary.proposals.every((proposal) => proposal.items.some((item) => item.itemId === 'wd-sneakers')));
  // 搭配建议提示词说明假发可陪任意完整组合、替换发型、最多一次。
  const prompt = buildProposalPrompt(wigCandidate, baseCatalog());
  assert.match(prompt, /only bags, glasses or a wig may be added/);
  assert.match(prompt, /A wig may accompany any of these: it replaces the hairstyle and may be used at most once per outfit\./);
});

test('generatePrebuyProposals blocks infeasible wardrobes before any model call', async () => {
  let called = false;
  await assert.rejects(
    generatePrebuyProposals({
      candidate,
      catalog: [entry('wd-jeans', 'jeans', 'bottoms')],
      config: makeConfig(),
      execute: async () => {
        called = true;
        return { status: 'succeeded', totalLatencyMs: 1, content: '{}' };
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof PrebuyFeasibilityError);
      assert.equal(error.status, 422);
      assert.match(error.message, /一套/);
      return true;
    },
  );
  assert.equal(called, false);
});

test('generatePrebuyProposals uses one text-only model proposal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-prebuy-proposals-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const calls: Array<Record<string, unknown>> = [];
    const catalog = [
      entry('wd-jeans', 'jeans', 'bottoms'),
      entry('wd-sneakers', 'sneakers', 'shoes'),
      entry('wd-coat', 'coat', 'outwear'),
      entry('wd-cap', 'cap', 'hats'),
    ];
    const outcome = await generatePrebuyProposals({
      candidate,
      catalog,
      config: makeConfig(),
      runsDir: root,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body) => {
        calls.push(body);
        return {
          status: 'succeeded',
          totalLatencyMs: 9,
          usage: { cost: 0.01 },
          content: JSON.stringify({
            proposals: [
              {
                title: 'AI 通勤',
                reason: '白 T 配牛仔裤干净利落。',
                items: [
                  { itemId: 'wd-jeans', variantId: 'main' },
                  { itemId: 'wd-sneakers', variantId: 'main' },
                ],
              },
            ],
          }),
        };
      },
    });

    assert.equal(calls.length, 1);
    const body = calls[0]!;
    assert.equal(body.model, 'gemini-2.5-flash');
    assert.equal(typeof (body.messages as Array<{ content: unknown }>)[0]!.content, 'string');
    assert.equal(JSON.stringify(body).includes('image_url'), false);
    const prompt = buildProposalPrompt(candidate, catalog);
    assert.match(prompt, /itemId/);
    assert.match(prompt, /Build 1 complete outfit/);
    assert.equal(prompt.includes('3 different'), false);

    assert.equal(outcome.proposals.length, 1);
    assert.equal(outcome.proposals[0]!.source, 'model');
    assert.equal(outcome.proposals[0]!.title, 'AI 通勤');
    assert.equal(outcome.record?.kind, 'vision');
    assert.equal(outcome.record?.status, 'succeeded');
    assert.equal(outcome.record?.itemCount, 1);
    assert.equal(ledger.length, 1);
    assert.ok(existsSync(join(root, outcome.record!.runId, 'request.json')));
    assert.ok(existsSync(join(root, outcome.record!.runId, 'summary.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('generatePrebuyProposals falls back to rules when the model fails or is unconfigured', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-prebuy-fallback-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const failed = await generatePrebuyProposals({
      candidate,
      catalog: baseCatalog(),
      config: makeConfig(),
      runsDir: root,
      recordLedger: (record) => ledger.push(record),
      execute: async () => ({ status: 'failed', totalLatencyMs: 3, error: 'HTTP 502' }),
    });
    assert.equal(failed.proposals.length, 1);
    assert.ok(failed.proposals.every((proposal) => proposal.source === 'rules'));
    assert.match(failed.warning ?? '', /基础搭配建议/);
    assert.equal(failed.record?.status, 'failed');
    assert.equal(ledger.length, 1);

    let called = false;
    const unconfigured = await generatePrebuyProposals({
      candidate,
      catalog: baseCatalog(),
      config: makeConfig({ visionModel: '' }),
      execute: async () => {
        called = true;
        return { status: 'succeeded', totalLatencyMs: 1, content: '{}' };
      },
    });
    assert.equal(called, false);
    assert.equal(unconfigured.record, undefined);
    assert.equal(unconfigured.proposals.length, 1);
    assert.ok(unconfigured.proposals.every((proposal) => proposal.source === 'rules'));
    assert.match(unconfigured.warning ?? '', /视觉模型未配置/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validateProposalText drops unknown items, invalid category mixes, incomplete looks and duplicates', () => {
  const catalog = [
    entry('wd-jeans', 'jeans', 'bottoms'),
    entry('wd-sneakers', 'sneakers', 'shoes'),
    entry('wd-dress', 'dress', 'dresses'),
    entry('wd-top', 'shirt', 'tops'),
    entry('wd-coat', 'coat', 'outwear'),
  ];
  const parsed = validateProposalText(
    JSON.stringify({
      proposals: [
        { title: '未知单品', reason: 'x', items: [{ itemId: 'nope', variantId: 'main' }] },
        { title: '缺鞋', reason: 'x', items: [{ itemId: 'wd-jeans', variantId: 'main' }] },
        {
          title: '裙子加上装',
          reason: 'x',
          items: [
            { itemId: 'wd-dress', variantId: 'main' },
            { itemId: 'wd-top', variantId: 'main' },
            { itemId: 'wd-sneakers', variantId: 'main' },
          ],
        },
        {
          title: '基础',
          reason: 'x',
          items: [
            { itemId: 'wd-jeans', variantId: 'main' },
            { itemId: 'wd-sneakers', variantId: 'main' },
          ],
        },
        {
          title: '重复',
          reason: 'x',
          items: [
            { itemId: 'wd-sneakers', variantId: 'main' },
            { itemId: 'wd-jeans', variantId: 'main' },
          ],
        },
        {
          title: '完整外套',
          reason: 'x',
          items: [
            { itemId: 'wd-jeans', variantId: 'main' },
            { itemId: 'wd-sneakers', variantId: 'main' },
            { itemId: 'wd-coat', variantId: 'main' },
          ],
        },
      ],
    }),
    candidate,
    catalog,
  );
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.proposals.length, 1);
  assert.deepEqual(parsed.proposals.map((proposal) => proposal.title), ['基础']);
  assert.ok(parsed.proposals.every((proposal) => proposal.source === 'model'));
});

test('filterCatalogForModel removes female-only items for male models only', () => {
  const catalog = [
    entry('wd-hairtie', 'hair-tie', 'hair-accessories'),
    entry('wd-hairclip', 'hair-clip', 'hair-accessories'),
    entry('wd-headband', 'hairband', 'hair-accessories'),
    entry('wd-dress', 'dress', 'dresses'),
    entry('wd-skirt', 'skirt', 'bottoms'),
    entry('wd-heels', 'heels', 'shoes'),
    entry('wd-pumps', 'pumps', 'shoes'),
    entry('wd-tights', 'tights', 'socks'),
    entry('wd-jeans', 'jeans', 'bottoms'),
    entry('wd-sneakers', 'sneakers', 'shoes'),
    entry('wd-wig', 'wig', 'wigs'),
    entry('wd-ring', 'ring', 'rings'),
  ];
  assert.deepEqual(
    filterCatalogForModel(catalog, 'male').map((item) => item.itemId),
    ['wd-jeans', 'wd-sneakers', 'wd-wig', 'wd-ring'],
  );
  assert.equal(filterCatalogForModel(catalog, 'female').length, catalog.length);
  assert.equal(filterCatalogForModel(catalog).length, catalog.length);
  assert.match(buildProposalPrompt(candidate, catalog, 'male'), /selected model is male/i);
  assert.doesNotMatch(buildProposalPrompt(candidate, catalog), /selected model is male/i);
});

test('generatePrebuyProposals filters the catalog for male models and rejects their female-only picks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-prebuy-male-'));
  try {
    const ledger: WardrobeRunRecord[] = [];
    const calls: Array<Record<string, unknown>> = [];
    const catalog = [
      entry('wd-jeans', 'jeans', 'bottoms'),
      entry('wd-sneakers', 'sneakers', 'shoes'),
      entry('wd-hairtie', 'hair-tie', 'hair-accessories'),
      entry('wd-skirt', 'skirt', 'bottoms'),
      entry('wd-heels', 'heels', 'shoes'),
    ];
    const outcome = await generatePrebuyProposals({
      candidate,
      catalog,
      modelGender: 'male',
      config: makeConfig(),
      runsDir: root,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body) => {
        calls.push(body);
        return {
          status: 'succeeded',
          totalLatencyMs: 5,
          usage: { cost: 0.01 },
          // 故意让模型引用被过滤掉的发圈：整套应判无效，退回规则兜底。
          content: JSON.stringify({
            proposals: [
              {
                title: 'AI 发圈',
                reason: 'x',
                items: [
                  { itemId: 'wd-jeans', variantId: 'main' },
                  { itemId: 'wd-sneakers', variantId: 'main' },
                  { itemId: 'wd-hairtie', variantId: 'main' },
                ],
              },
            ],
          }),
        };
      },
    });

    assert.equal(calls.length, 1);
    const prompt = String((calls[0]!.messages as Array<{ content: unknown }>)[0]!.content);
    assert.equal(prompt.includes('wd-hairtie'), false);
    assert.equal(prompt.includes('wd-skirt'), false);
    assert.equal(prompt.includes('wd-heels'), false);
    assert.equal(prompt.includes('wd-jeans'), true);
    assert.match(prompt, /selected model is male/i);

    assert.equal(outcome.proposals.length, 1);
    assert.equal(outcome.proposals[0]!.source, 'rules');
    assert.deepEqual(
      outcome.proposals[0]!.items.map((item) => item.itemId).sort(),
      ['wd-jeans', 'wd-sneakers'],
    );
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('generatePrebuyProposals rejects a male model when only female-coded items complete the outfit', async () => {
  let called = false;
  await assert.rejects(
    generatePrebuyProposals({
      candidate,
      catalog: [entry('wd-skirt', 'skirt', 'bottoms'), entry('wd-heels', 'heels', 'shoes')],
      modelGender: 'male',
      config: makeConfig(),
      execute: async () => {
        called = true;
        return { status: 'succeeded', totalLatencyMs: 1, content: '{}' };
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof PrebuyFeasibilityError);
      assert.equal(error.status, 422);
      assert.match(error.message, /男模特/);
      assert.deepEqual(error.missing, ['下装', '鞋']);
      return true;
    },
  );
  assert.equal(called, false);
});
