import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveAssetSource } from '../src/assets.ts';
import { redactUrlsDeep, redactUrlsInText } from '../src/http.ts';
import { planAidge } from '../src/providers/aidge.ts';
import { planBailian } from '../src/providers/bailian.ts';
import type { Category, TestCase } from '../src/types.ts';

function makeCase(overrides: Partial<TestCase>): TestCase {
  return {
    id: 'test-case',
    provider: 'bailian',
    mode: 'single',
    person: { url: 'https://example.com/person.jpg' },
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
    ],
    ...overrides,
  };
}

test('bailian maps a single top to top_garment_url', () => {
  const plan = planBailian(makeCase({}));
  assert.equal(plan.topImageIndex, 0);
  assert.equal(plan.bottomImageIndex, undefined);
});

test('bailian treats a dress as the top garment only', () => {
  const plan = planBailian(makeCase({
    garmentImages: [{ asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'] }],
  }));
  assert.equal(plan.topImageIndex, 0);
  assert.equal(plan.bottomImageIndex, undefined);
});

test('bailian maps top and bottom in outfit mode', () => {
  const plan = planBailian(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
      { asset: { url: 'https://example.com/bottom.jpg' }, categories: ['bottoms'] },
    ],
  }));
  assert.equal(plan.topImageIndex, 0);
  assert.equal(plan.bottomImageIndex, 1);
});

test('bailian rejects one image containing multiple items', () => {
  assert.throws(() => planBailian(makeCase({
    garmentImages: [{ asset: { url: 'https://example.com/combo.jpg' }, categories: ['tops', 'bottoms'] }],
  })), /只能指定 1 个类别/);
});

test('bailian rejects more than two garment images', () => {
  assert.throws(() => planBailian(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
      { asset: { url: 'https://example.com/bottom.jpg' }, categories: ['bottoms'] },
      { asset: { url: 'https://example.com/shoes.jpg' }, categories: ['shoes'] },
    ],
  })), /最多 2 张衣服图/);
});

test('bailian rejects dress combined with separates', () => {
  assert.throws(() => planBailian(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'] },
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
    ],
  })), /不能与上装或下装同时提交/);
});

test('aidge accepts one image with three items', () => {
  const plan = planAidge(makeCase({
    provider: 'aidge',
    mode: 'outfit',
    garmentImages: [{
      asset: { url: 'https://example.com/combo.jpg' },
      categories: ['tops', 'bottoms', 'shoes'],
    }],
  }));
  assert.deepEqual(plan.categories, ['tops', 'bottoms', 'shoes']);
  assert.equal(plan.itemCount, 3);
  assert.equal(plan.tryonType, 'multitryon');
});

test('aidge accepts two images with distinct categories', () => {
  const plan = planAidge(makeCase({
    provider: 'aidge',
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
      { asset: { url: 'https://example.com/bottom.jpg' }, categories: ['bottoms'] },
    ],
  }));
  assert.deepEqual(plan.categories, ['tops', 'bottoms']);
  assert.equal(plan.itemCount, 2);
});

test('aidge rejects more than two garment images', () => {
  const images = Array.from({ length: 3 }, (_, index) => ({
    asset: { url: `https://example.com/${index}.jpg` },
    categories: ['tops'] as Category[],
  }));
  assert.throws(() => planAidge(makeCase({ provider: 'aidge', mode: 'outfit', garmentImages: images })), /最多 2 张图片/);
});

test('aidge rejects more than six items', () => {
  assert.throws(() => planAidge(makeCase({
    provider: 'aidge',
    mode: 'outfit',
    garmentImages: [{
      asset: { url: 'https://example.com/combo.jpg' },
      categories: ['tops', 'bottoms', 'shoes', 'bags', 'hats', 'glasses', 'scarves'],
    }],
  })), /最多 6 件/);
});

test('aidge rejects 2K in the synchronous harness', () => {
  assert.throws(() => planAidge(makeCase({
    provider: 'aidge',
    options: { aidgeResolution: '2K' },
  })), /同步接口只支持 1K/);
});

test('redaction strips signed queries and authorization', () => {
  const input = {
    Authorization: 'Bearer secret',
    url: 'https://bucket.oss-cn-beijing.aliyuncs.com/a.jpg?Signature=abc&Expires=1',
  };
  const output = redactUrlsDeep(input) as Record<string, unknown>;
  assert.equal(output.Authorization, '[redacted]');
  assert.equal(output.url, 'https://bucket.oss-cn-beijing.aliyuncs.com/a.jpg');

  const message = 'failed https://bucket.oss-cn-beijing.aliyuncs.com/a.jpg?Signature=abc token';
  assert.equal(redactUrlsInText(message), 'failed https://bucket.oss-cn-beijing.aliyuncs.com/a.jpg token');
});

test('asset resolution rejects paths outside the m0 directory', () => {
  assert.throws(
    () => resolveAssetSource('outside', { outside: { file: '../outside.jpg' } }),
    /不能指向 m0 目录之外/,
  );
});
