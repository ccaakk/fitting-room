import assert from 'node:assert/strict';
import test from 'node:test';
import { relayVersionParam, resolveRelayBaseUrl, resolveRelayVersion } from '../src/config.ts';
import {
  buildRelayPrompt,
  buildRelayRequest,
  extractRelayTaskId,
  parseRelayStatus,
  planRelay,
  sanitizeRelayRequest,
  toDataUrl,
} from '../src/providers/relay-media.ts';
import type { TestCase } from '../src/types.ts';
import type { RelayConfig } from '../src/config.ts';

const RELAY: RelayConfig = {
  apiKey: 'fake-key',
  baseUrl: 'https://api.lk888.ai',
  model: 'tt-image-2.5',
  version: 'flare',
  unitCostCny: 0.05,
};

function makeCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    id: 'relay-test',
    provider: 'relay',
    mode: 'single',
    person: { url: 'https://example.com/person.jpg' },
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'], label: '上装' },
    ],
    ...overrides,
  };
}

const IMAGES = [
  { label: 'person', mime: 'image/jpeg', bytes: Buffer.from('person-bytes') },
  { label: 'top', mime: 'image/jpeg', bytes: Buffer.from('top-bytes') },
];

test('relay prompt keeps the person and targets the right garment', () => {
  const topPrompt = buildRelayPrompt(makeCase());
  assert.match(topPrompt, /Image 1 is the person/);
  assert.match(topPrompt, /Keep the same face/);
  assert.match(topPrompt, /Replace the person's top/);
  assert.match(topPrompt, /no logo/i);
  // 多姿势：试衣必须保留人物图的姿势和朝向，不能强制转回正面。
  assert.match(topPrompt, /pose, viewing angle/);
  assert.match(topPrompt, /keeping the pose and viewing angle from image 1/);
  assert.doesNotMatch(topPrompt, /front view/i);

  const dressPrompt = buildRelayPrompt(makeCase({
    garmentImages: [{ asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'] }],
  }));
  assert.match(dressPrompt, /dress/);
  assert.doesNotMatch(dressPrompt, /Replace the person's top/);

  const setPrompt = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
      { asset: { url: 'https://example.com/bottom.jpg' }, categories: ['bottoms'] },
    ],
  }));
  assert.match(setPrompt, /Image 2/);
  assert.match(setPrompt, /Image 3/);
});

test('relay prompt includes the wardrobe detail and outwear branch', () => {
  const prompt = buildRelayPrompt(makeCase({
    garmentImages: [
      { asset: { url: 'https://example.com/coat.jpg' }, categories: ['outwear'], detail: 'a black jacket' },
    ],
  }));
  assert.match(prompt, /Image 2: a black jacket\./);
  assert.match(prompt, /over the person's existing top/);

  const detailPrompt = buildRelayPrompt(makeCase({
    garmentImages: [
      { asset: { url: 'https://example.com/jeans.jpg' }, categories: ['bottoms'], detail: 'a black jeans' },
    ],
  }));
  assert.match(detailPrompt, /Image 2: a black jeans\./);
  assert.doesNotMatch(detailPrompt, /a bottom garment/);
});

test('relay plan enforces image counts per mode', () => {
  assert.equal(planRelay(makeCase()).imageCount, 2);
  assert.equal(planRelay(makeCase({ mode: 'outfit' })).imageCount, 2);
  assert.equal(planRelay(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/a.jpg' }, categories: ['tops'] },
      { asset: { url: 'https://example.com/b.jpg' }, categories: ['bottoms'] },
      { asset: { url: 'https://example.com/c.jpg' }, categories: ['shoes'] },
    ],
  })).imageCount, 4);
  assert.throws(
    () => planRelay(makeCase({
      mode: 'outfit',
      garmentImages: [
        { asset: { url: 'https://example.com/a.jpg' }, categories: ['tops'] },
        { asset: { url: 'https://example.com/b.jpg' }, categories: ['bottoms'] },
        { asset: { url: 'https://example.com/c.jpg' }, categories: ['shoes'] },
        { asset: { url: 'https://example.com/d.jpg' }, categories: ['hats'] },
      ],
    })),
    /最多 3 张衣服图/,
  );
  assert.throws(
    () => planRelay(makeCase({
      garmentImages: [
        { asset: { url: 'https://example.com/a.jpg' }, categories: ['tops'] },
        { asset: { url: 'https://example.com/b.jpg' }, categories: ['bottoms'] },
      ],
    })),
    /single 模式/,
  );
});

test('data URLs are stable and carry the mime type', () => {
  const url = toDataUrl(Buffer.from('abc'), 'image/png');
  assert.equal(url, `data:image/png;base64,${Buffer.from('abc').toString('base64')}`);
});

test('relay request inlines images and sets tt-image params', () => {
  const body = buildRelayRequest(makeCase(), RELAY, IMAGES) as Record<string, unknown>;
  const params = body.params as Record<string, unknown>;

  assert.equal(body.model, 'tt-image-2.5');
  assert.equal(params.version, 'flare');
  assert.equal(params.aspect_ratio, '2:3');
  assert.equal(params.resolution, '1K');
  assert.equal(params.quality, 'auto');
  assert.equal((params.images as string[]).length, 2);
  assert.match((params.images as string[])[0]!, /^data:image\/jpeg;base64,/);
});

test('relay request uses banana param names when the model is banana', () => {
  const body = buildRelayRequest(makeCase(), { ...RELAY, model: 'banana-2' }, IMAGES) as Record<string, unknown>;
  const params = body.params as Record<string, unknown>;
  assert.equal(params.aspectRatio, '2:3');
  assert.equal(params.imageSize, '1K');
  assert.equal('version' in params, false);
  assert.equal(relayVersionParam('banana-2', 'flare'), undefined);
});

test('relay request rejects oversized images and wrong counts', () => {
  const huge = [
    { label: 'person', mime: 'image/jpeg', bytes: Buffer.alloc(10 * 1024 * 1024 + 1) },
    IMAGES[1]!,
  ];
  assert.throws(() => buildRelayRequest(makeCase(), RELAY, huge), /10MB/);
  assert.throws(() => buildRelayRequest(makeCase(), RELAY, IMAGES.slice(0, 1)), /期望 2 张图/);
});

test('sanitized request never contains base64 payloads', () => {
  const body = buildRelayRequest(makeCase(), RELAY, IMAGES);
  const snapshot = sanitizeRelayRequest(body);
  const text = JSON.stringify(snapshot);
  assert.doesNotMatch(text, /base64,[A-Za-z0-9+/]{16,}/);
  assert.match(text, /<12 bytes>/);
  assert.equal(snapshot.model, 'tt-image-2.5');
});

test('task id extraction supports nested and flat responses', () => {
  assert.equal(extractRelayTaskId({ code: 200, data: { task_id: 123 } }), '123');
  assert.equal(extractRelayTaskId({ code: 200, data: { task_id: 'abc' } }), 'abc');
  assert.equal(extractRelayTaskId({ task_id: 'flat' }), 'flat');
  assert.throws(() => extractRelayTaskId({ code: 402, msg: '余额不足' }), /code=402/);
  assert.throws(() => extractRelayTaskId({ code: 200, data: {} }), /没有 task_id/);
});

test('status parsing handles success, failure, refund and nesting', () => {
  const success = parseRelayStatus({
    code: 200,
    data: {
      state: 'success',
      is_final: true,
      result_url: 'https://cdn.example.com/out.png',
      result_urls: ['https://cdn.example.com/out.png'],
      cost: 0.0228,
      channel_group: 'XT-25vip',
      duration_seconds: 25.8,
    },
  });
  assert.equal(success.state, 'success');
  assert.equal(success.isFinal, true);
  assert.equal(success.resultUrl, 'https://cdn.example.com/out.png');
  assert.equal(success.channelGroup, 'XT-25vip');

  const failed = parseRelayStatus({
    state: 'failed',
    is_final: true,
    error: 'content blocked',
    refunded: true,
    refunded_amount: 0.0228,
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.refunded, true);
  assert.equal(failed.error, 'content blocked');

  const running = parseRelayStatus({ data: { state: 'running', is_final: false } });
  assert.equal(running.state, 'running');
  assert.equal(running.isFinal, false);

  const odd = parseRelayStatus({ data: { state: 'weird' } });
  assert.equal(odd.state, 'unknown');
});

test('relay base URL and version defaults resolve sensibly', () => {
  assert.equal(resolveRelayBaseUrl(undefined, 'https://api.lk888.ai/v1/images/generations'), 'https://api.lk888.ai');
  assert.equal(resolveRelayBaseUrl('https://relay.example.com/', undefined), 'https://relay.example.com');
  assert.equal(resolveRelayBaseUrl(undefined, undefined), 'https://api.lk888.ai');
  assert.equal(resolveRelayVersion(undefined, 'tt-image-2.5'), 'flare');
  assert.equal(resolveRelayVersion(undefined, 'banana-2'), 'sunburst');
  assert.equal(resolveRelayVersion('sunburst', 'tt-image-2.5'), 'sunburst');
  assert.throws(() => resolveRelayVersion('fast', 'tt-image-2.5'), /RELAY_VERSION/);
});
