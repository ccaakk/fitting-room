import assert from 'node:assert/strict';
import test from 'node:test';
import { TryonRuleError, validateTryonCategories } from '../src/tryon-rules.ts';

function assertRuleError(categories: Parameters<typeof validateTryonCategories>[0], code: string, message: RegExp) {
  assert.throws(
    () => validateTryonCategories(categories),
    (error: unknown) => error instanceof TryonRuleError && error.code === code && message.test(error.message),
  );
}

test('validateTryonCategories accepts complete outfits and allowed companions', () => {
  assert.doesNotThrow(() => validateTryonCategories(['tops', 'bottoms', 'shoes']));
  assert.doesNotThrow(() => validateTryonCategories(['dresses', 'shoes', 'bags']));
  assert.doesNotThrow(() => validateTryonCategories(['costume', 'bags', 'glasses']));
  assert.doesNotThrow(() => validateTryonCategories(['tops', 'socks', 'socks']));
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
  assertRuleError(['costume', 'tops'], 'COSTUME', /整套造型只能另外搭配包和眼镜/);
  assertRuleError(['costume', 'costume'], 'COSTUME', /整套造型只能另外搭配包和眼镜/);
});

test('validateTryonCategories limits layered socks', () => {
  assertRuleError(['tops', 'bottoms', 'shoes', 'socks', 'socks', 'socks'], 'SOCKS', /袜子最多叠穿 2 件/);
});
