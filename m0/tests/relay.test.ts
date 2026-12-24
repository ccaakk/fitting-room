import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import test from 'node:test';
import { relayVersionParam, resolveRelayBaseUrl, resolveRelayVersion } from '../src/config.ts';
import {
  actualRelayCost,
  bodyLockLine,
  buildGeminiImageBody,
  buildGeminiUrl,
  buildRelayPrompt,
  buildRelayRequest,
  describeGeminiFailure,
  estimateRelayCost,
  extractGeminiImage,
  FACE_IDENTITY_SUFFIX,
  faceIdentitySuffix,
  extractRelayTaskId,
  parseRelayStatus,
  planRelay,
  runRelayRequest,
  sanitizeGeminiResponse,
  sanitizeRelayRequest,
  sniffImageMime,
  toDataUrl,
} from '../src/providers/relay-media.ts';
import type { TestCase } from '../src/types.ts';
import type { AppConfig, RelayConfig } from '../src/config.ts';

const RELAY: RelayConfig = {
  apiKey: 'fake-key',
  baseUrl: 'https://api.lk888.ai',
  model: 'tt-image-2.5',
  version: 'flare',
  protocol: 'media',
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
  assert.match(topPrompt, /Keep the person's face/);
  assert.match(topPrompt, /Replace the person's top/);
  assert.match(topPrompt, /no logo/i);
  // 多姿势：试衣必须保留人物图的姿势和朝向，不能强制转回正面。
  assert.match(topPrompt, /Keep the same pose, viewing angle/);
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

test('relay prompt demands exact garment colors and removal of original clothing', () => {
  const prompt = buildRelayPrompt(makeCase());
  assert.match(prompt, /other images are garment reference photos/);
  assert.match(prompt, /true colors as shown in the reference image/);
  assert.match(prompt, /do not tint, lighten, darken or recolor/);
  assert.match(prompt, /remove the original clothing completely/);
  assert.match(prompt, /do not let the original color, pattern or logo show through/);
  assert.match(prompt, /never copy or swap colors, patterns or logos between different garment images/);
});

test('relay prompt appends the model preserve prompt before the face lock', () => {
  const prompt = buildRelayPrompt(makeCase({ options: { preservePrompt: '  右眼角有痣，脸型偏圆  ' } }));
  assert.match(prompt, /Additional requirements from the user .*右眼角有痣，脸型偏圆/);
  assert.ok(prompt.indexOf('右眼角有痣，脸型偏圆') < prompt.indexOf(FACE_IDENTITY_SUFFIX));
  assert.ok(prompt.endsWith(FACE_IDENTITY_SUFFIX));
  assert.doesNotMatch(buildRelayPrompt(makeCase()), /Additional requirements from the user/);
});

test('relay prompt locks body proportions and keeps the real garment fit', () => {
  const prompt = buildRelayPrompt(makeCase());
  assert.match(prompt, /same real body: same height, shoulder width, waist, hips/);
  assert.match(prompt, /never change the body to make a garment look better or to make it fit/);
  assert.match(prompt, /Do not slim, shorten, lengthen, crop, tuck in, blouse, flare or restyle/);
  assert.match(prompt, /keep visible excess fabric and natural folds/);
});

test('relay prompt treats garment fit attributes as authoritative over the reference photo', () => {
  const prompt = buildRelayPrompt(makeCase({
    garmentImages: [
      {
        asset: { url: 'https://example.com/top.jpg' },
        categories: ['tops'],
        detail: 'a white shirt, oversized fit, boxy cut, hem ends at the hip',
        garmentAttributes: { fit: 'oversized', silhouette: 'boxy', hemLandmark: 'hip' },
      },
    ],
  }));
  assert.match(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.match(prompt, /Image 2 \(a white shirt, oversized fit, boxy cut, hem ends at the hip\): It is deliberately oversized/);
  assert.match(prompt, /shoulder seams falling beyond the natural shoulder/);
  assert.match(prompt, /The hem must end exactly at the hip bone/);
  // 带版型的单品行不能再说“按参考图抄 cut”，否则和末尾的版型区块打架。
  assert.match(prompt, /Replace the person's top with this garment, matching its color, pattern and details\./);
  assert.doesNotMatch(prompt, /matching its color, pattern, cut and details/);
  // 版型区块在单品列表之后、身体和脸的锁定之前。
  const shapeIndex = prompt.lastIndexOf('GARMENT FIT AND SHAPE — HIGHEST PRIORITY');
  const bodyLockIndex = prompt.indexOf('Keep the same real body: same height, shoulder width, waist, hips');
  assert.ok(shapeIndex > prompt.indexOf('- Image 2:'));
  assert.ok(shapeIndex < bodyLockIndex);
  assert.ok(bodyLockIndex < prompt.indexOf(FACE_IDENTITY_SUFFIX));
  assert.match(prompt, /or the reference photo's own proportions when none is given/);
});

test('relay prompt layers an outer top over an inner top instead of replacing it', () => {
  const prompt = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      {
        asset: { url: 'https://example.com/shirt.jpg' },
        categories: ['tops'],
        detail: 'a white shirt, regular fit',
        garmentAttributes: { layer: 0, occluded: true, visibleParts: ['collar', 'cuff'] },
      },
      {
        asset: { url: 'https://example.com/knit.jpg' },
        categories: ['tops'],
        detail: 'a beige knitwear, loose fit',
        garmentAttributes: { layer: 2 },
      },
    ],
  }));
  // 只有最内层说替换上衣；外层必须叠在内层之上并保留内层。
  assert.equal(prompt.match(/Replace the person's top/g)?.length, 1);
  assert.match(prompt, /Image 2: a white shirt, regular fit\. Replace the person's top/);
  assert.match(prompt, /Image 3: a beige knitwear, loose fit\. Layer this garment over the garment in Image 2/);
  assert.match(prompt, /Keep the inner garment's collar, cuff visible/);
  assert.doesNotMatch(prompt, /Image 3: .*Replace the person's top/);
});

test('relay prompt follows the selected outerwear wear style', () => {
  const makeLayered = (wearStyle?: 'open' | 'closed' | 'half-open' | 'draped') => buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      {
        asset: { url: 'https://example.com/shirt.jpg' },
        categories: ['tops'],
        detail: 'a white shirt',
        garmentAttributes: { layer: 0, visibleParts: ['collar', 'cuff'] },
      },
      {
        asset: { url: 'https://example.com/coat.jpg' },
        categories: ['outwear'],
        detail: 'a black coat',
        ...(wearStyle ? { wearStyle } : {}),
      },
    ],
  }));

  const open = makeLayered();
  assert.match(open, /Put this jacket or coat on over the garment in Image 2 \(the inner layer\)/);
  assert.match(open, /Keep the inner garment's collar, cuff visible/);
  assert.equal(makeLayered('open'), open);

  const closed = makeLayered('closed');
  assert.match(closed, /wear it fully closed: fasten its buttons or zip it up/);
  assert.match(closed, /mostly covered/);
  assert.doesNotMatch(closed, /Keep the inner garment's collar, cuff visible/);

  const halfOpen = makeLayered('half-open');
  assert.match(halfOpen, /wear it half-open: fasten or zip only part of the front/);
  assert.match(halfOpen, /shows the inner garment underneath/);

  const draped = makeLayered('draped');
  assert.match(draped, /Drape this jacket or coat over the person's shoulders without putting the arms through the sleeves/);
  assert.match(draped, /both sleeves hang naturally down at the sides/);

  const singleClosed = buildRelayPrompt(makeCase({
    mode: 'single',
    garmentImages: [{
      asset: { url: 'https://example.com/coat.jpg' },
      categories: ['outwear'],
      detail: 'a black coat',
      wearStyle: 'closed',
    }],
  }));
  assert.match(singleClosed, /over the person's existing top and wear it fully closed/);
  assert.doesNotMatch(singleClosed, /keeping the top underneath visible/);
});

test('relay prompt follows the selected bag carry style', () => {
  const bagCase = (carryStyle?: 'shoulder' | 'crossbody' | 'handheld' | 'backpack' | 'forearm' | 'clutch' | 'wrist' | 'front') =>
    buildRelayPrompt(makeCase({
      garmentImages: [{
        asset: { url: 'https://example.com/bag.jpg' },
        categories: ['bags'],
        detail: 'a black handbag',
        ...(carryStyle ? { carryStyle } : {}),
      }],
    }));

  const natural = bagCase();
  assert.match(natural, /carry this bag naturally/);
  assert.doesNotMatch(natural, /carry this bag crossbody/);

  const expected: Array<[
    'shoulder' | 'crossbody' | 'handheld' | 'backpack' | 'forearm' | 'clutch' | 'wrist' | 'front',
    RegExp,
  ]> = [
    ['shoulder', /Wear this bag on one shoulder/],
    ['crossbody', /Wear this bag crossbody/],
    ['handheld', /hold this bag by its top handle/],
    ['backpack', /wear this bag on their back with both shoulder straps/],
    ['forearm', /hooked over the forearm at the crook of the elbow/],
    ['clutch', /hold this bag in one hand or tuck it under the arm/],
    ['wrist', /Hang this bag from the person's wrist/],
    ['front', /bag positioned in front of the chest/],
  ];
  for (const [style, pattern] of expected) {
    const prompt = bagCase(style);
    assert.match(prompt, pattern, style);
    assert.doesNotMatch(prompt, /carry this bag naturally/, style);
    assert.match(prompt, /Keep the bag's color, shape and details exact/);
  }
});

test('relay prompt keeps the face locked at the end and asks for a real, non-AI-looking photo', () => {
  const prompt = buildRelayPrompt(makeCase());
  assert.ok(prompt.endsWith(FACE_IDENTITY_SUFFIX), '锁脸后缀应压在最后一行');
  assert.match(prompt, /facial structure/i);
  assert.match(prompt, /Do not beautify, smooth, slim, or restyle them/i);
  assert.equal(prompt.split("Keep the person's face").length - 1, 1);
  assert.match(prompt, /not AI-generated/i);
  assert.match(prompt, /visible pores/i);
  assert.match(prompt, /plastic or waxy skin/i);
  assert.match(prompt, /no HDR/i);
  assert.match(prompt, /unretouched like a real photograph/i);
});

test('relay prompt describes accessories and coexists with a dress', () => {
  const promptFor = (categories: TestCase['garmentImages'][number]['categories'], detail?: string) =>
    buildRelayPrompt(makeCase({
      garmentImages: [
        { asset: { url: 'https://example.com/accessory.jpg' }, categories, detail },
      ],
    }));

  const hat = promptFor(['hats'], 'a black baseball cap');
  assert.match(hat, /Image 2: a black baseball cap\./);
  assert.match(hat, /on the person's head/);
  assert.match(promptFor(['glasses'], 'a pair of sunglasses'), /over the eyes/);
  assert.match(promptFor(['necklaces'], 'a silver necklace'), /around the neck/);
  assert.match(promptFor(['earrings'], 'a pair of earrings'), /on the ears/);
  assert.match(promptFor(['scarves'], 'a scarf'), /around the person's neck/);
  assert.match(promptFor(['bags'], 'a tote bag'), /carry this bag/);
  assert.match(promptFor(['socks'], 'a pair of socks'), /on the person's feet/);

  // 连衣裙 + 配饰：两条说明都在，配饰不会被连衣裙分支吞掉。
  const dressAndHat = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'], detail: 'a navy dress' },
      { asset: { url: 'https://example.com/hat.jpg' }, categories: ['hats'], detail: 'a straw hat' },
    ],
  }));
  assert.match(dressAndHat, /Image 2: a navy dress\. Replace the person's entire outfit/);
  assert.match(dressAndHat, /Image 3: a straw hat\. Put this hat on the person's head/);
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
  const accessories = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      asset: { url: `https://example.com/accessory-${index}.jpg` },
      categories: ['hats' as const],
    }));
  // 中转最多 10 张参考图：人物 1 张 + 衣服/配饰 9 张。
  assert.equal(planRelay(makeCase({ mode: 'outfit', garmentImages: accessories(9) })).imageCount, 10);
  assert.throws(
    () => planRelay(makeCase({ mode: 'outfit', garmentImages: accessories(10) })),
    /最多 9 张衣服图/,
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

test('relay plan counts the identity reference image and enforces the total cap', () => {
  assert.equal(
    planRelay(makeCase({ identityReference: { url: 'https://example.com/identity.jpg' } })).imageCount,
    3,
  );
  const accessories = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      asset: { url: `https://example.com/accessory-${index}.jpg` },
      categories: ['hats' as const],
    }));
  // 人物 1 + 衣服 8 + 身份参考 1 = 10 张。
  assert.equal(planRelay(makeCase({
    mode: 'outfit',
    garmentImages: accessories(8),
    identityReference: { url: 'https://example.com/identity.jpg' },
  })).imageCount, 10);
  assert.throws(
    () => planRelay(makeCase({
      mode: 'outfit',
      garmentImages: accessories(9),
      identityReference: { url: 'https://example.com/identity.jpg' },
    })),
    /身份参考图/,
  );
});

test('relay prompt with an identity reference points the face lock at the original photo', () => {
  const prompt = buildRelayPrompt(makeCase({
    identityReference: { url: 'https://example.com/identity.jpg' },
  }));
  // 人物 1 + 衣服 1 + 身份参考 = Image 3。
  assert.match(prompt, /Image 1 is the person in the chosen pose/);
  assert.match(prompt, /Image 2 is a garment reference photo/);
  assert.match(prompt, /last image \(Image 3\) is the original photo of the same person/);
  assert.match(prompt, /Use it only to copy the person's identity/);
  assert.match(prompt, /Do not copy its pose, clothing or background/);
  assert.match(prompt, /Where the face in Image 1 differs from Image 3, keep the original identity from Image 3/);
  // 衣服编号不变；锁脸和体型都指向身份参考图，并压在最后。
  assert.match(prompt, /Image 2: .*Replace the person's top/);
  assert.ok(prompt.endsWith(faceIdentitySuffix(3)));
  assert.ok(prompt.indexOf(bodyLockLine(3)) < prompt.indexOf(faceIdentitySuffix(3)));
  assert.ok(!prompt.includes(FACE_IDENTITY_SUFFIX), '带身份图时锁脸不能再指向 Image 1');
});

test('relay prompt hardens the head as a read-only region for try-on', () => {
  for (const prompt of [
    buildRelayPrompt(makeCase()),
    buildRelayPrompt(makeCase({ identityReference: { url: 'https://example.com/identity.jpg' } })),
  ]) {
    assert.match(prompt, /This is a clothing edit, not a face edit/);
    assert.match(prompt, /read-only region/);
    assert.match(prompt, /The face is small in a full-body shot/);
  }
  const plain = buildRelayPrompt(makeCase());
  assert.match(plain, /Image 1 is the person; the other images are garment reference photos/);
  assert.doesNotMatch(plain, /identity reference/);
  assert.ok(plain.endsWith(FACE_IDENTITY_SUFFIX));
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

test('actual relay cost comes from usage and refunds reduce it', async () => {
  assert.equal(actualRelayCost({ cost: 0.0228 }), 0.0228);
  assert.equal(actualRelayCost({ cost: 0.0228, refunded: false }), 0.0228);
  assert.equal(actualRelayCost({ cost: 0.0228, refunded: true, refundedAmount: 0.0228 }), 0);
  assert.equal(actualRelayCost({ cost: 0.0228, refunded: true, refundedAmount: 0.01 }), 0.0128);
  assert.equal(actualRelayCost({ refunded: true, refundedAmount: 0.0228 }), 0);
  assert.equal(actualRelayCost({ refunded: true }), 0);
  // Gemini 同步响应只有 token 用量，没有钱数，回退 undefined（调用方用预估）。
  assert.equal(actualRelayCost({ promptTokenCount: 120, candidatesTokenCount: 30 }), undefined);
  assert.equal(actualRelayCost(undefined), undefined);
});

test('relay base URL and version defaults resolve sensibly', () => {
  assert.equal(resolveRelayBaseUrl(undefined, 'https://api.lk888.ai/v1/images/generations'), 'https://api.lk888.ai');
  assert.equal(resolveRelayBaseUrl('https://relay.example.com/', undefined), 'https://relay.example.com');
  assert.equal(resolveRelayBaseUrl(undefined, undefined), 'https://api.lk888.ai');
  assert.equal(resolveRelayVersion(undefined, 'tt-image-2.5'), 'flare');
  assert.equal(resolveRelayVersion(undefined, 'banana-2'), 'sunburst');
  assert.equal(resolveRelayVersion('sunburst', 'tt-image-2.5'), 'sunburst');
  assert.equal(resolveRelayVersion(undefined, 'minimax-h3-image'), 'standard');
  assert.equal(resolveRelayVersion('highspeed', 'minimax-h3-image'), 'highspeed');
  assert.equal(resolveRelayVersion('flare', 'minimax-h3-image'), 'standard');
  assert.equal(resolveRelayVersion('sunburst', 'minimax-h3-image'), 'standard');
  assert.throws(() => resolveRelayVersion('fast', 'tt-image-2.5'), /RELAY_VERSION/);
});

test('relay version parameter follows the model family', () => {
  assert.equal(relayVersionParam('tt-image-2.5', 'flare'), 'flare');
  assert.equal(relayVersionParam('tt-image-3', 'sunburst'), 'sunburst');
  assert.equal(relayVersionParam('tt-image-3', 'standard'), 'flare');
  assert.equal(relayVersionParam('minimax-h3-image', 'flare'), 'standard');
  assert.equal(relayVersionParam('minimax-h3-image', 'sunburst'), 'standard');
  assert.equal(relayVersionParam('minimax-h3-image', 'standard'), 'standard');
  assert.equal(relayVersionParam('minimax-h3-image', 'highspeed'), 'highspeed');
  assert.equal(relayVersionParam('banana-3', 'sunburst'), undefined);
  assert.equal(relayVersionParam('custom-model', 'flare'), undefined);

  const minimax = buildRelayRequest(makeCase(), { ...RELAY, model: 'minimax-h3-image' }, IMAGES) as any;
  assert.equal(minimax.params.version, 'standard');
  const fast = buildRelayRequest(
    makeCase(),
    { ...RELAY, model: 'minimax-h3-image', version: 'highspeed' },
    IMAGES,
  ) as any;
  assert.equal(fast.params.version, 'highspeed');
  const unknown = buildRelayRequest(makeCase(), { ...RELAY, model: 'custom-model' }, IMAGES) as any;
  assert.equal('version' in unknown.params, false);
});

test('banana models are estimated at 0.2 CNY while other models use the configured unit cost', () => {
  assert.equal(estimateRelayCost(makeAppConfig()), 0.05);
  assert.equal(estimateRelayCost(makeAppConfig({ model: 'banana-3', protocol: 'gemini', unitCostCny: 0.05 })), 0.2);
  assert.equal(estimateRelayCost(makeAppConfig({ model: 'nano-banana-pro', unitCostCny: 0.03 })), 0.2);
  assert.equal(estimateRelayCost(makeAppConfig({ model: 'minimax-h3-image', unitCostCny: 0.08 })), 0.08);
});

function makeAppConfig(relay: Partial<RelayConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: { ...RELAY, ...relay },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

test('gemini protocol builds generateContent body with inline images and text', () => {
  const body = buildRelayRequest(
    makeCase(),
    { ...RELAY, model: 'banana-3', protocol: 'gemini' },
    IMAGES,
  ) as any;
  assert.equal(Array.isArray(body.contents), true);
  const parts = body.contents[0].parts as any[];
  assert.equal(parts.length, 3);
  assert.equal(parts[0].inlineData.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(parts[0].inlineData.data, 'base64').toString(), 'person-bytes');
  assert.equal(Buffer.from(parts[1].inlineData.data, 'base64').toString(), 'top-bytes');
  assert.match(parts[2].text, /Image 1 is the person/);
  assert.deepEqual(body.generationConfig, {
    responseModalities: ['TEXT', 'IMAGE'],
    imageConfig: { aspectRatio: '2:3', imageSize: '1K' },
  });
  assert.equal('model' in body, false);
  assert.equal('prompt' in body, false);
  assert.equal('params' in body, false);

  const snapshot = sanitizeRelayRequest(body) as any;
  assert.equal(snapshot.contents[0].parts[0].inlineData.data, '<12 bytes>');
  assert.equal(snapshot.contents[0].parts[1].inlineData.data, '<9 bytes>');
  assert.equal(snapshot.contents[0].parts[0].inlineData.mimeType, 'image/jpeg');
  assert.match(snapshot.contents[0].parts[2].text, /Image 1 is the person/);
  assert.equal(JSON.stringify(snapshot).includes('cGVyc29u'), false);
});

test('gemini url targets v1beta generateContent and strips models/ prefix', () => {
  assert.equal(buildGeminiUrl('https://api.lk888.ai', 'banana-3'), 'https://api.lk888.ai/v1beta/models/banana-3:generateContent');
  assert.equal(buildGeminiUrl('https://relay.example/root', 'models/banana-3'), 'https://relay.example/root/v1beta/models/banana-3:generateContent');
});

test('extractGeminiImage reads camelCase, snake_case, wrapped and fileUri responses', () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const base64 = bytes.toString('base64');
  const camel = extractGeminiImage({
    candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/jpeg', data: base64 } }] }, finishReason: 'STOP' }],
    responseId: 'resp-1',
    usageMetadata: { totalTokenCount: 12 },
  });
  assert.equal(camel?.resultUrl, `data:image/jpeg;base64,${base64}`);
  assert.equal(camel?.responseId, 'resp-1');
  assert.deepEqual(camel?.usage, { totalTokenCount: 12 });

  const snake = extractGeminiImage({
    candidates: [{ content: { parts: [{ inline_data: { mime_type: 'image/png', data: `data:image/png;base64,${base64}` } }] } }],
  });
  assert.equal(snake?.resultUrl, `data:image/png;base64,${base64}`);

  const wrapped = extractGeminiImage({
    code: 200,
    data: { candidates: [{ content: { parts: [{ inlineData: { data: base64 } }] } }] },
  });
  assert.equal(wrapped?.resultUrl, `data:image/jpeg;base64,${base64}`);

  const file = extractGeminiImage({
    candidates: [{ content: { parts: [{ fileData: { fileUri: 'https://cdn.example/out.png' } }] } }],
  });
  assert.equal(file?.resultUrl, 'https://cdn.example/out.png');

  assert.equal(extractGeminiImage({ candidates: [{ content: { parts: [{ text: 'no image' }] } }] }), undefined);
  assert.equal(extractGeminiImage('not json'), undefined);
});

test('describeGeminiFailure explains blocks, finish reasons and errors', () => {
  assert.match(
    describeGeminiFailure({ promptFeedback: { blockReason: 'SAFETY' } }),
    /blockReason=SAFETY/,
  );
  assert.match(
    describeGeminiFailure({ candidates: [{ finishReason: 'IMAGE_SAFETY', content: { parts: [{ text: 'sorry' }] } }] }),
    /finishReason=IMAGE_SAFETY.*sorry/,
  );
  assert.match(describeGeminiFailure({ error: { code: 400, message: 'bad request' } }), /bad request/);
  assert.match(describeGeminiFailure({ candidates: [] }), /Gemini 未返回图片/);
});

test('sanitizeGeminiResponse replaces inline image base64 with byte summaries', () => {
  const bytes = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const safe = sanitizeGeminiResponse({
    candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: bytes.toString('base64') } }] } }],
  }) as any;
  assert.equal(safe.candidates[0].content.parts[0].inlineData.data, '<8 bytes>');
  assert.equal(safe.candidates[0].content.parts[0].inlineData.mimeType, 'image/jpeg');
  assert.equal(JSON.stringify(safe).includes(bytes.toString('base64')), false);
  assert.equal(sniffImageMime(Buffer.from([1, 2, 3, 4])), undefined);
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
});

test('runRelayRequest dispatches gemini protocol to v1beta generateContent with x-goog-api-key', async () => {
  const requests: Array<{ url?: string; method?: string; headers: IncomingHttpHeaders; body: any }> = [];
  const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      requests.push({ url: req.url, method: req.method, headers: req.headers, body: JSON.parse(raw) });
      if (req.url === '/v1beta/models/banana-3:generateContent' && req.headers['x-goog-api-key'] === 'fake-key') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [{
            content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/jpeg', data: imageBytes.toString('base64') } }] },
            finishReason: 'STOP',
          }],
          responseId: 'resp-1',
          usageMetadata: { totalTokenCount: 10 },
        }));
      } else if (req.url === '/v1beta/models/no-image:generateContent') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ candidates: [{ finishReason: 'IMAGE_SAFETY', content: { parts: [{ text: 'blocked' }] } }] }));
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: 'bad request' } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const config = makeAppConfig({ baseUrl, model: 'banana-3', protocol: 'gemini' });
    const body = buildGeminiImageBody('hello', IMAGES, { aspectRatio: '2:3', imageSize: '1K' });
    const result = await runRelayRequest(config, body, 'banana-3');
    assert.equal(result.status, 'succeeded');
    assert.match(result.resultUrl ?? '', /^data:image\/jpeg;base64,/);
    assert.equal(Buffer.from((result.resultUrl ?? '').split(',')[1]!, 'base64').equals(imageBytes), true);
    assert.equal(result.providerTaskId, 'resp-1');
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, 'POST');
    assert.equal(requests[0]!.url, '/v1beta/models/banana-3:generateContent');
    assert.equal(requests[0]!.headers['x-goog-api-key'], 'fake-key');
    assert.equal(requests[0]!.headers.authorization, undefined);
    assert.deepEqual(requests[0]!.body.contents[0].parts[2], { text: 'hello' });
    assert.equal(JSON.stringify(result.rawSubmit).includes(imageBytes.toString('base64')), false);
    assert.match(JSON.stringify(result.rawFinal), /<8 bytes>/);

    // data URL 可以被 fetch 下载并识别 content-type（runner / pose-gen 依赖这点落盘）。
    const fetched = await fetch(result.resultUrl!);
    assert.equal(fetched.headers.get('content-type'), 'image/jpeg');
    assert.equal(Buffer.from(await fetched.arrayBuffer()).equals(imageBytes), true);

    const noImage = await runRelayRequest(config, body, 'no-image');
    assert.equal(noImage.status, 'failed');
    assert.match(noImage.error ?? '', /finishReason=IMAGE_SAFETY/);
    assert.match(noImage.error ?? '', /blocked/);

    const bad = await runRelayRequest(config, body, 'missing-model');
    assert.equal(bad.status, 'failed');
    assert.match(bad.error ?? '', /Gemini 请求失败 HTTP 400/);
    assert.match(bad.error ?? '', /bad request/);
    assert.equal(JSON.stringify(bad.rawSubmit).includes('fake-key'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
