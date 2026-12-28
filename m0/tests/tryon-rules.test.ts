import assert from 'node:assert/strict';
import test from 'node:test';
import { TryonRuleError, validateTryonCategories } from '../src/tryon-rules.ts';

function assertRuleError(
  categories: Parameters<typeof validateTryonCategories>[0],
  code: string,
  message: RegExp,
  socks: Parameters<typeof validateTryonCategories>[1] = [],
) {
  assert.throws(
    () => validateTryonCategories(categories, socks),
    (error: unknown) => error instanceof TryonRuleError && error.code === code && message.test(error.message),
  );
}

test('validateTryonCategories accepts complete outfits and allowed companions', () => {
  assert.doesNotThrow(() => validateTryonCategories(['tops', 'bottoms', 'shoes']));
  assert.doesNotThrow(() => validateTryonCategories(['dresses', 'shoes', 'bags']));
  assert.doesNotThrow(() => validateTryonCategories(['costume', 'bags', 'glasses']));
  assert.doesNotThrow(() => validateTryonCategories(['tops', 'socks', 'socks']));
  // 假发是配饰：可配普通穿搭、连衣裙，也可和整套造型同选（替换整套自带的发型）。
  assert.doesNotThrow(() => validateTryonCategories(['tops', 'bottoms', 'shoes', 'wigs']));
  assert.doesNotThrow(() => validateTryonCategories(['dresses', 'shoes', 'wigs']));
  assert.doesNotThrow(() => validateTryonCategories(['costume', 'wigs']));
  assert.doesNotThrow(() => validateTryonCategories(['costume', 'bags', 'glasses', 'wigs']));
});

test('validateTryonCategories rejects empty and oversized selections', () => {
  assertRuleError([], 'EMPTY', /至少选择或上传 1 件/);
  assertRuleError(
    ['tops', 'bottoms', 'shoes', 'bags', 'glasses', 'hats', 'scarves', 'ties', 'socks', 'socks'],
    'TOO_MANY',
    /最多同时选择 9 件/,
  );
});

test('validateTryonCategories enforces dress and costume exclusivity', () => {
  assertRuleError(['dresses', 'tops'], 'DRESS', /连衣裙只能搭配配饰、袜子和鞋/);
  assertRuleError(['dresses', 'dresses'], 'DRESS', /连衣裙只能搭配配饰、袜子和鞋/);
  assertRuleError(['costume', 'tops'], 'COSTUME', /整套造型只能另外搭配包、眼镜和假发/);
  assertRuleError(['costume', 'costume'], 'COSTUME', /整套造型只能另外搭配包、眼镜和假发/);
});

test('validateTryonCategories limits layered socks', () => {
  assertRuleError(['tops', 'bottoms', 'shoes', 'socks', 'socks', 'socks'], 'SOCKS', /袜子最多叠穿 2 件/);
});

test('validateTryonCategories allows one tights with another sock but rejects two tights', () => {
  assert.doesNotThrow(() => validateTryonCategories(['dresses', 'socks', 'socks'], [
    { subcategory: 'tights', attributes: { sockLength: 'waist' } },
    { subcategory: 'socks', attributes: { sockLength: 'ankle' } },
  ]));
  assert.doesNotThrow(() => validateTryonCategories(['socks', 'socks'], [
    { subcategory: 'stockings', attributes: { sockLength: 'waist' } },
    { subcategory: 'crew-socks' },
  ]));
  // 连裤袜细分即使残留旧短袜筒长也仍算连裤袜。
  assertRuleError(['socks', 'socks'], 'SOCKS', /连裤袜.*最多穿 1 件/, [
    { subcategory: 'tights', attributes: { sockLength: 'ankle' } },
    { subcategory: 'tights' },
  ]);
  assertRuleError(['dresses', 'socks', 'socks'], 'SOCKS', /连裤袜.*最多穿 1 件/, [
    { subcategory: 'stockings', attributes: { sockLength: 'waist' } },
    { subcategory: 'tights' },
  ]);
});

test('validateTryonCategories allows only one wig at a time', () => {
  assertRuleError(['wigs', 'wigs'], 'WIG', /假发同时只能选 1 件/);
  assertRuleError(['costume', 'wigs', 'wigs'], 'WIG', /假发同时只能选 1 件/);
});
