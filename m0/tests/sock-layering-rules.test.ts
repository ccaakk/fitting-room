import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { CandidateGarment } from '../src/looksets.ts';
import { buildProposalPrompt, validateProposalText, type PrebuyCatalogEntry } from '../src/prebuy.ts';
import { parseTryonSelection } from '../src/web.ts';
import { WardrobeStore } from '../src/wardrobe.ts';

function makeSockStore() {
  const dir = mkdtempSync(join(tmpdir(), 'm0-sock-tights-rules-'));
  writeFileSync(join(dir, 'front.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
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
    images: { front: 'front.jpg' },
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  writeFileSync(join(dir, 'items.json'), JSON.stringify([
    sock('wd-tights', '肉色连裤袜', 'tights', '肉色', { sockLength: 'waist' }),
    sock('wd-waist', '黑色连裤丝袜', 'stockings', '黑色', { sockLength: 'waist' }),
    sock('wd-socks', '白色短袜', 'socks', '白色', { sockLength: 'ankle' }),
  ]), 'utf8');
  return { store: new WardrobeStore(dir), dir };
}

test('parseTryonSelection rejects a second tights/waist-length sock but allows tights with ankle socks', () => {
  const { store, dir } = makeSockStore();
  try {
    assert.doesNotThrow(() => parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-tights', 'wd-socks'],
    }, store));
    assert.doesNotThrow(() => parseTryonSelection({
      personId: 'modelFemale',
      wardrobeIds: ['wd-waist', 'wd-socks'],
    }, store));
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: ['wd-tights', 'wd-waist'],
      }, store),
      /连裤袜（连体袜）最多穿 1 件/,
    );
    assert.throws(
      () => parseTryonSelection({
        personId: 'modelFemale',
        wardrobeIds: ['wd-tights'],
        upload: { subcategory: 'tights', dataUrl: 'data:image/jpeg;base64,AA==' },
      }, store),
      /连裤袜（连体袜）最多穿 1 件/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prebuy proposal validation rejects two tights while allowing tights with another sock', () => {
  const catalog: PrebuyCatalogEntry[] = [
    { itemId: 'wd-top', variantId: 'main', subcategory: 'tshirt', category: 'tops', name: '白 T' },
    { itemId: 'wd-jeans', variantId: 'main', subcategory: 'jeans', category: 'bottoms', name: '牛仔裤' },
    { itemId: 'wd-shoes', variantId: 'main', subcategory: 'sneakers', category: 'shoes', name: '运动鞋' },
    { itemId: 'wd-tights', variantId: 'main', subcategory: 'tights', category: 'socks', name: '连裤袜' },
    { itemId: 'wd-socks', variantId: 'main', subcategory: 'socks', category: 'socks', name: '短袜' },
  ];
  const candidate: CandidateGarment = { subcategory: 'tights', category: 'socks', source: 'vision' };
  const proposal = (sockId: string) => JSON.stringify({
    proposals: [{
      title: '通勤',
      reason: '完整搭配',
      items: ['wd-top', 'wd-jeans', 'wd-shoes', sockId].map((itemId) => ({ itemId, variantId: 'main' })),
    }],
  });

  const allowed = validateProposalText(proposal('wd-socks'), candidate, catalog);
  assert.equal(allowed.proposals.length, 1);

  const rejected = validateProposalText(proposal('wd-tights'), candidate, catalog);
  assert.equal(rejected.proposals.length, 0);
  assert.match(rejected.error ?? '', /模型没有返回可用的搭配建议/);
  assert.match(buildProposalPrompt(candidate, catalog), /at most 1 of them may be tights or waist-length socks/);
});
