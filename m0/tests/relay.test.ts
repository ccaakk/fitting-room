import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import test from 'node:test';
import {
  loadConfig,
  relayVersionParam,
  requireRelayBaseUrl,
  resolveRelayBaseUrl,
  resolveRelayVersion,
} from '../src/config.ts';
import {
  actualRelayCost,
  bodyLockLine,
  buildRelayImageLayout,
  prepareRelayShape,
  buildGeminiImageBody,
  buildGeminiUrl,
  buildRelayPrompt,
  buildRelayRequest,
  describeGeminiFailure,
  estimateRelayCost,
  extractGeminiImage,
  FACE_IDENTITY_SUFFIX,
  faceIdentitySuffix,
  faceIdentitySuffixForHeadshot,
  faceIdentitySuffixForReference,
  faceIdentitySuffixForWig,
  WIG_HAIR_PRIORITY_LINE,
  TRYON_EDIT_SCOPE_WIG_LINE,
  extractRelayTaskId,
  parseRelayStatus,
  planRelay,
  runRelayRequest,
  sanitizeGeminiResponse,
  sanitizeRelayRequest,
  sniffImageMime,
  toDataUrl,
  TRYON_COSTUME_HANDS_LINE,
} from '../src/providers/relay-media.ts';
import type { TestCase } from '../src/types.ts';
import type { AppConfig, RelayConfig } from '../src/config.ts';
import { BAG_CARRY_VALUES, SCARF_WEAR_VALUES, TIE_WEAR_VALUES, type BagCarryStyle, type GarmentAttributes, type ScarfWearStyle, type TieWearStyle } from '../src/garment-attributes.ts';
import { BAG_CARRY_RULES, CARRY_EXCEPTIONS_MARKER } from '../src/providers/carry-exceptions.ts';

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

test('fit adjustment overrides appear in the highest-priority shape block', () => {
  const plain = makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops'],
      detail: 'a black T-shirt',
      garmentAttributes: { fit: 'regular' },
    }],
  });
  assert.doesNotMatch(buildRelayPrompt(plain), /intentional fit adjustment requested by the user/);

  const adjusted = makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops'],
      detail: 'a black T-shirt',
      fitAdjustmentOverrides: { fit: 1, length: -1 },
    }],
  });
  const prompt = buildRelayPrompt(adjusted);
  const marker = 'GARMENT FIT AND SHAPE — HIGHEST PRIORITY.';
  assert.ok(prompt.includes(marker));
  const shapeSection = prompt.slice(prompt.indexOf(marker), prompt.indexOf('UPPER-BODY LAYERING LOCK') >= 0
    ? prompt.indexOf('UPPER-BODY LAYERING LOCK')
    : prompt.indexOf('SCENE AND POSE LOCK'));
  assert.match(shapeSection, /Image 2 \(a black T-shirt\): This is an intentional fit adjustment/);
  assert.match(shapeSection, /one step looser/);
  assert.match(shapeSection, /hem one body-landmark step shorter/);
});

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

test('relay prompt appends the model preserve prompt before locking face and scene', () => {
  const prompt = buildRelayPrompt(makeCase({ options: { preservePrompt: '  右眼角有痣，脸型偏圆  ' } }));
  assert.match(prompt, /Additional requirements from the user .*右眼角有痣，脸型偏圆/);
  assert.ok(prompt.indexOf('右眼角有痣，脸型偏圆') < prompt.indexOf(FACE_IDENTITY_SUFFIX));
  assert.ok(prompt.indexOf('右眼角有痣，脸型偏圆') < prompt.indexOf('SCENE AND POSE LOCK'));
  assert.match(prompt, /they cannot change the background, scene, pose or camera angle from Image 1/);
  assert.match(prompt, /SCENE AND POSE LOCK — HIGHEST PRIORITY\. Image 1 is the only source/);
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
  // 只有最内层说替换上衣；外层用绝对位置叠在内层之上并保留内层。
  assert.equal(prompt.match(/Replace the person's top/g)?.length, 1);
  assert.match(prompt, /Image 2: a white shirt, regular fit\. Replace the person's top/);
  assert.match(prompt, /Image 3: a beige knitwear, loose fit\. This is the outer of 2 upper-body layers: wear it over Image 2\./);
  assert.match(prompt, /Keep the inner garment in Image 2 on the person underneath/);
  assert.match(prompt, /Let its collar, cuff remain recognizable only where this garment naturally leaves them exposed/);
  assert.match(prompt, /UPPER-BODY LAYERING LOCK — HIGHEST PRIORITY\. Wear all 2 upper-body layers together, from innermost to outermost: Image 2 \(inner\) → Image 3 \(outer\)/);
  assert.doesNotMatch(prompt, /Image 3: .*Replace the person's top/);
});

test('relay prompt states absolute roles and a global lock for three upper layers', () => {
  const prompt = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/tee.jpg' }, categories: ['tops'], detail: 'a white tee' },
      { asset: { url: 'https://example.com/cardigan.jpg' }, categories: ['tops'], detail: 'a grey cardigan' },
      { asset: { url: 'https://example.com/coat.jpg' }, categories: ['outwear'], detail: 'a black coat', wearStyle: 'open' },
    ],
  }));
  assert.match(prompt, /Image 3: a grey cardigan\. This is the middle of 3 upper-body layers: wear it over Image 2 and under Image 4\./);
  assert.match(prompt, /Image 4: a black coat\. This is the outermost of 3 upper-body layers: wear it over Images 2 and 3\./);
  assert.match(prompt, /Keep the inner layers in Images 2 and 3 on the person underneath; do not replace, remove, swap or merge them/);
  assert.match(prompt, /Never draw an inner layer over this garment/);
  assert.match(prompt, /from innermost to outermost: Image 2 \(innermost\) → Image 3 \(middle\) → Image 4 \(outermost\)/);
  assert.match(prompt, /Every one of these upper-body garments must appear on the person\. Do not omit, replace, swap, merge or flatten any layer\. Image 4 must be worn over the inner layers/);
  assert.match(prompt, /no inner layer may be drawn outside it/);
  assert.match(prompt, /If an outer layer is closed, inner layers may be hidden except where they naturally peek out/);
  assert.doesNotMatch(prompt, /Image 4: .*the inner layer(?!s)/);
  assert.doesNotMatch(buildRelayPrompt(makeCase()), /UPPER-BODY LAYERING LOCK/);

  const closed = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/tee.jpg' }, categories: ['tops'], detail: 'a white tee' },
      { asset: { url: 'https://example.com/cardigan.jpg' }, categories: ['tops'], detail: 'a grey cardigan' },
      { asset: { url: 'https://example.com/coat.jpg' }, categories: ['outwear'], detail: 'a black coat', wearStyle: 'closed' },
    ],
  }));
  assert.match(closed, /Image 4: a black coat\. This is the outermost of 3 upper-body layers: wear it over Images 2 and 3\./);
  assert.match(closed, /Keep the inner layers in Images 2 and 3 on but mostly covered by this closed layer/);
  assert.match(closed, /Do not open the garment or expose the inner layers just to prove they exist/);
  assert.match(closed, /Image 4 must be worn over the inner layers/);
});

test('relay prompt follows the selected outerwear wear style', () => {
  const makeLayered = (wearStyle?: 'open' | 'closed' | 'half-open') => buildRelayPrompt(makeCase({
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
  assert.match(open, /Put this jacket or coat on over the inner garment in Image 2/);
  assert.match(open, /Let its collar, cuff remain recognizable only where this garment naturally leaves them exposed/);
  assert.equal(makeLayered('open'), open);

  const closed = makeLayered('closed');
  assert.match(closed, /wear it fully closed: fasten its buttons or zip it up/);
  assert.match(closed, /Keep the inner garment in Image 2 on but mostly covered by this closed layer/);
  assert.match(closed, /Do not open the garment or expose the inner layers just to prove they exist/);
  assert.doesNotMatch(closed, /Keep the inner garment's collar, cuff visible/);

  const halfOpen = makeLayered('half-open');
  assert.match(halfOpen, /wear it half-open: fasten or zip only part of the front/);
  assert.match(halfOpen, /shows the inner garment in Image 2 underneath/);
  assert.match(halfOpen, /visible only through the actual opening/);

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

test('relay prompt defines an authorised carry exception for every bag carry style', () => {
  const bagCase = (carryStyle?: BagCarryStyle) =>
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
  assert.doesNotMatch(natural, new RegExp(CARRY_EXCEPTIONS_MARKER));
  assert.match(natural, /Keep the same pose, viewing angle, head angle, gaze, expression, hands, feet and background as Image 1\./);

  for (const style of BAG_CARRY_VALUES) {
    const rule = BAG_CARRY_RULES[style];
    const prompt = bagCase(style);
    const start = prompt.indexOf(CARRY_EXCEPTIONS_MARKER);
    assert.ok(start >= 0, `${style} should produce a carry exceptions block`);
    const block = prompt.slice(start, prompt.indexOf('Common limits for every carry exception:'));
    assert.match(prompt, new RegExp(`Apply the ${rule.title} instruction for Image 2 in CARRY EXCEPTIONS`), style);
    assert.match(block, new RegExp(`Image 2 \\(a black handbag\\) — ${rule.title}:`), style);
    assert.ok(block.includes(`Allowed change: ${rule.allowedChange}`), style);
    assert.ok(block.includes(`Placement and contact: ${rule.placement}`), style);
    assert.ok(block.includes(`Hand position: ${rule.handPosition}`), style);
    assert.ok(block.includes(`Not acceptable: ${rule.notAcceptable}`), style);
    assert.doesNotMatch(prompt, /carry this bag naturally/, style);
    assert.doesNotMatch(prompt, /Adjust only the arm or shoulder position/, style);
    assert.match(prompt, /Keep the bag's color, shape and details exact/, style);
  }
});

test('wrist carry overrides every pose lock and spells out the wrist anatomy', () => {
  const prompt = buildRelayPrompt(makeCase({
    options: { preservePrompt: '手里拿着包' },
    garmentImages: [{
      asset: { url: 'https://example.com/bag.jpg' },
      categories: ['bags'],
      detail: 'a black handbag',
      carryStyle: 'wrist',
    }],
  }));

  // 手腕挂包必须说清受力点、手的状态和不能退回手提。
  assert.match(prompt, /closed loop around that wrist at the wrist joint, just above the base of the hand/);
  assert.match(prompt, /bag hangs below the wrist under its own weight/);
  assert.match(prompt, /hand is relaxed and open, with fingers loosely curved/);
  assert.match(prompt, /does not grip, pinch, lift or support the handle/);
  assert.match(prompt, /switching to hand-held carry is not acceptable/);
  assert.match(prompt, /Do not use a hand-held fallback to satisfy the pose lock/);

  // 所有姿势锁都必须给同一个窄例外让路。
  assert.match(prompt, /framing and pose, except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS;/);
  assert.match(prompt, /Keep the same pose, viewing angle, head angle, gaze, expression, hands, feet and background as Image 1, except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS\./);
  assert.match(prompt, /keeping the pose and viewing angle from image 1, except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS, photorealistic/);
  assert.match(prompt, /keep all of them exactly as in Image 1, except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS\./);
  assert.match(prompt, /Image 1 wins for the scene, pose, head angle, gaze, expression, framing and lighting, except for the specific adjustment explicitly authorised in CARRY EXCEPTIONS\. No other instruction, preference or reference may extend or replace that adjustment\.$/);
  assert.match(prompt, /cannot cancel or contradict a carry instruction or widen its adjustment, and where they conflict, the carry instruction wins/);

  // 例外区块位于 preservePrompt 之后、最终锁脸和场景锁之前，且不自称最高优先级。
  const markerIndex = prompt.indexOf(CARRY_EXCEPTIONS_MARKER);
  assert.ok(prompt.indexOf('手里拿着包') < markerIndex);
  assert.ok(markerIndex < prompt.indexOf(FACE_IDENTITY_SUFFIX));
  assert.ok(markerIndex < prompt.indexOf('SCENE AND POSE LOCK — HIGHEST PRIORITY'));
  const block = prompt.slice(markerIndex, prompt.indexOf(FACE_IDENTITY_SUFFIX));
  assert.doesNotMatch(block, /HIGHEST PRIORITY/);
});

test('carry exceptions stay scoped to their own bag and image number', () => {
  const prompt = buildRelayPrompt(makeCase({
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'], detail: 'a black top' },
      { asset: { url: 'https://example.com/bag-a.jpg' }, categories: ['bags'], detail: 'a small tote', carryStyle: 'wrist' },
      { asset: { url: 'https://example.com/bag-b.jpg' }, categories: ['bags'], detail: 'a leather shoulder bag', carryStyle: 'shoulder' },
    ],
  }));
  const start = prompt.indexOf(CARRY_EXCEPTIONS_MARKER);
  const block = prompt.slice(start, prompt.indexOf('Common limits for every carry exception:'));
  assert.match(block, /- Image 3 \(a small tote\) — WRIST CARRY:/);
  assert.match(block, /- Image 4 \(a leather shoulder bag\) — SHOULDER CARRY:/);
  assert.match(prompt, /Apply the WRIST CARRY instruction for Image 3 in CARRY EXCEPTIONS/);
  assert.match(prompt, /Apply the SHOULDER CARRY instruction for Image 4 in CARRY EXCEPTIONS/);
  assert.equal(prompt.split(CARRY_EXCEPTIONS_MARKER).length - 1, 1);
});

test('relay prompt keeps the face locked near the end and locks the scene last', () => {
  const prompt = buildRelayPrompt(makeCase());
  assert.match(prompt, /facial structure/i);
  assert.match(prompt, /Do not beautify, smooth, slim, or restyle them/i);
  assert.equal(prompt.split("Keep the person's face").length - 1, 1);
  assert.match(prompt, /not AI-generated/i);
  assert.match(prompt, /visible pores/i);
  assert.match(prompt, /plastic or waxy skin/i);
  assert.match(prompt, /no HDR/i);
  assert.match(prompt, /unretouched like a real photograph/i);
  assert.ok(prompt.indexOf(FACE_IDENTITY_SUFFIX) < prompt.indexOf('SCENE AND POSE LOCK — HIGHEST PRIORITY'));
  assert.ok(prompt.endsWith('Image 1 wins for the scene, pose, head angle, gaze, expression, framing and lighting.'));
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
  assert.match(promptFor(['bracelets'], 'a gold bracelet'), /around the wrist/i);
  assert.match(promptFor(['rings'], 'a silver ring'), /on (?:a|the) finger/i);
  const brooch = promptFor(['brooches'], 'a pearl brooch');
  assert.match(brooch, /pin this brooch onto the garment/i);
  assert.doesNotMatch(brooch, /around the neck/i);

  const hairPrompt = (subcategory: string, detail: string) =>
    buildRelayPrompt(makeCase({
      garmentImages: [{
        asset: { url: 'https://example.com/hair.jpg' },
        categories: ['hair-accessories'],
        subcategory,
        detail,
      }],
    }));
  assert.match(hairPrompt('hairband', 'a black headband'), /across the top of the head/i);
  assert.match(hairPrompt('hair-clip', 'a pearl hair clip'), /clipped into the hair/i);
  assert.match(hairPrompt('hair-tie', 'a red hair tie'), /hair tie.*base of the ponytail or bun/i);
  assert.match(hairPrompt('hair-clip', 'a pearl hair clip'), /do not restyle|keep the hairstyle/i);

  const stacked = buildRelayPrompt(makeCase({
    garmentImages: [
      { asset: { url: 'https://example.com/ring.jpg' }, categories: ['rings'], subcategory: 'ring', detail: 'a gold ring' },
      { asset: { url: 'https://example.com/bracelet.jpg' }, categories: ['bracelets'], subcategory: 'bracelet', detail: 'a silver bracelet' },
      { asset: { url: 'https://example.com/clip.jpg' }, categories: ['hair-accessories'], subcategory: 'hair-clip', detail: 'a blue hair clip' },
    ],
  }));
  assert.match(stacked, /Image 2: a gold ring\.[^\n]*finger/i);
  assert.match(stacked, /Image 3: a silver bracelet\.[^\n]*wrist/i);
  assert.match(stacked, /Image 4: a blue hair clip\.[^\n]*clipped into the hair/i);
  assert.match(promptFor(['scarves'], 'a scarf'), /around the person's neck/);
  const tie = promptFor(['ties'], 'a tie');
  assert.match(tie, /Image 2: a tie\./);
  assert.match(tie, /knot at the shirt collar/);
  assert.match(tie, /blade hanging down the front/);
  assert.match(promptFor(['bags'], 'a tote bag'), /carry this bag/);
  assert.match(promptFor(['socks'], 'a pair of socks'), /on the person's feet/);

  // 袜类细分：丝袜/连裤袜穿在腿上，普通袜子仍穿在脚上。
  const socksPrompt = (garment: Partial<TestCase['garmentImages'][number]>) =>
    buildRelayPrompt(makeCase({
      garmentImages: [{ asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], ...garment }],
    }));
  const stockings = socksPrompt({ subcategory: 'stockings', detail: 'a pair of stockings' });
  assert.match(stockings, /Put this legwear on the person's legs/);
  const tights = socksPrompt({
    subcategory: 'tights',
    detail: 'a pair of tights, worn from the waist to the toes, sheer and translucent, with the skin showing through',
    garmentAttributes: { sockLength: 'waist', sockSheerness: 'sheer' },
  });
  assert.match(tights, /Put this legwear on the person's legs from the waist to the toes/);
  assert.match(tights, /The tights must cover the legs from the waist down to the toes/);
  assert.match(tights, /The hosiery is sheer and translucent/);
  const kneeHigh = socksPrompt({ subcategory: 'socks', detail: 'a pair of socks', garmentAttributes: { sockLength: 'knee' } });
  assert.match(kneeHigh, /Put this legwear on the person's legs/);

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

test('dress with shoes and socks applies the shoes separately instead of keeping the original footwear', () => {
  const prompt = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'], detail: 'a navy dress' },
      { asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], subcategory: 'socks', detail: 'a pair of socks' },
      { asset: { url: 'https://example.com/shoes.jpg' }, categories: ['shoes'], detail: 'black boots' },
    ],
  }));
  assert.match(
    prompt,
    /Image 2: a navy dress\. Replace the person's entire outfit with this dress, keeping the person's legs visible and natural; the shoes are applied separately from their own reference image\./,
  );
  assert.doesNotMatch(prompt, /legs and footwear visible/);
  assert.match(prompt, /Image 4: black boots\. Replace the person's footwear with these shoes/);
  assert.match(prompt, /Keep the rest of the outfit unchanged; the shoes are applied from their own reference image\./);
  assert.doesNotMatch(prompt, /Keep the person's shoes and the rest of the outfit unchanged/);

  // 只有袜子没有鞋时默认不穿鞋：脱掉 Image 1 的鞋，脚上只剩袜子。
  const socksOnly = buildRelayPrompt(makeCase({
    garmentImages: [{ asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], detail: 'a pair of socks' }],
  }));
  assert.match(
    socksOnly,
    /Remove the shoes from Image 1: the person wears only these socks on bare feet, with no shoes\./,
  );
  assert.match(socksOnly, /NO SHOES — HIGHEST PRIORITY\./);
  assert.doesNotMatch(socksOnly, /Keep the person's shoes and the rest of the outfit unchanged/);
});

test('footwear rule: socks without shoes means no shoes, otherwise keep the model photo shoes', () => {
  const socksPrompt = (garment: Partial<TestCase['garmentImages'][number]> = {}) =>
    buildRelayPrompt(makeCase({
      garmentImages: [{
        asset: { url: 'https://example.com/socks.jpg' },
        categories: ['socks'],
        detail: 'a pair of socks',
        ...garment,
      }],
    }));

  const socks = socksPrompt();
  assert.match(socks, /NO SHOES — HIGHEST PRIORITY/);
  assert.match(socks, /remove the shoes shown in Image 1 completely/i);
  assert.match(socks, /except that the shoes from Image 1 are removed as described below/);
  assert.match(socks, /except the shoes from Image 1, which are removed as described below/);
  assert.doesNotMatch(socks, /KEEP FOOTWEAR/);

  const tights = socksPrompt({
    subcategory: 'tights',
    detail: 'a pair of tights',
    garmentAttributes: { sockLength: 'waist' },
  });
  assert.match(tights, /Remove the shoes from Image 1: the person wears these tights on the feet, with no shoes\./);

  // 两层袜子叠穿且没选鞋：不再要求把鞋穿在袜子上。
  const layered = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/tights.jpg' }, categories: ['socks'], subcategory: 'tights', detail: 'a pair of tights', garmentAttributes: { sockLength: 'waist' } },
      { asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], subcategory: 'socks', detail: 'a pair of socks', garmentAttributes: { sockLength: 'ankle' } },
    ],
  }));
  assert.match(layered, /Do not put shoes on: the person wears only this legwear on the feet, with no shoes\./);
  assert.doesNotMatch(layered, /Put the person's shoes on over all legwear\./);

  // 连衣裙 + 袜子、没有鞋：连衣裙行也不能再要求保留原来的鞋。
  const dressAndSocks = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'], detail: 'a navy dress' },
      { asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], subcategory: 'socks', detail: 'a pair of socks' },
    ],
  }));
  assert.match(
    dressAndSocks,
    /Replace the person's entire outfit with this dress, keeping the person's legs visible and natural; the person wears no shoes\./,
  );
  assert.match(dressAndSocks, /NO SHOES — HIGHEST PRIORITY/);

  // 没选袜子也没选鞋：保留模特照里的鞋。
  const topOnly = buildRelayPrompt(makeCase());
  assert.match(topOnly, /KEEP FOOTWEAR — the person keeps the shoes from Image 1 exactly as they are/);
  assert.doesNotMatch(topOnly, /NO SHOES/);
  assert.doesNotMatch(topOnly, /Remove the shoes/);

  // 选了鞋：按所选鞋替换，不出现不穿鞋的约束。
  const socksAndShoes = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], subcategory: 'socks', detail: 'a pair of socks' },
      { asset: { url: 'https://example.com/shoes.jpg' }, categories: ['shoes'], detail: 'black boots' },
    ],
  }));
  assert.match(socksAndShoes, /the shoes are applied from their own reference image/);
  assert.doesNotMatch(socksAndShoes, /NO SHOES/);
  assert.doesNotMatch(socksAndShoes, /KEEP FOOTWEAR/);

  // 整套造型自带鞋：不额外要求保留原鞋，也不触发脱鞋。
  const costume = buildRelayPrompt(makeCase({
    garmentImages: [{ asset: { url: 'https://example.com/costume.jpg' }, categories: ['costume'], subcategory: 'costume', detail: 'a costume' }],
  }));
  assert.doesNotMatch(costume, /KEEP FOOTWEAR/);
  assert.doesNotMatch(costume, /NO SHOES/);

  // 多步拆分里袜子这一步看不到后面的鞋时，由 options.socksWithoutShoes=false 保留原鞋。
  const laterShoes = buildRelayPrompt(makeCase({
    options: { socksWithoutShoes: false },
    garmentImages: [{ asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], detail: 'a pair of socks' }],
  }));
  assert.match(laterShoes, /Keep the person's shoes and the rest of the outfit unchanged\./);
  assert.doesNotMatch(laterShoes, /NO SHOES/);
});

test('costume replaces the outfit and hair with costume wording and releases the original hairstyle', () => {
  const costume = { asset: { url: 'https://example.com/costume.jpg' }, categories: ['costume' as const], subcategory: 'costume', detail: 'a costume in "红色"' };
  const single = buildRelayPrompt(makeCase({
    garmentImages: [costume],
  }));
  assert.match(
    single,
    /Image 2: a costume in "红色"\. Replace the person's outfit and hair with this costume — clothing, footwear, socks, headwear, jewelry, scarf, tie and the wig\/hairstyle shown in its reference image\. Keep the person's body natural and unchanged\. Keep every part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or hair\./,
  );
  // 整套参考图是无人穿着的整套单品图：只取整套，人物头/手臂/手来自 Image 1；参考图若带人物，绝不复制其身体/裸腿。
  assert.match(single, /The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1\./);
  assert.match(single, /If the reference photo happens to show a person, take only the costume from it and never copy their head, hands, body, skin or bare legs\./);
  // 腿上的饰品属于整套造型：试衣时要戴在模特腿上同一高度，但不复制参考图里的裸腿或皮肤。
  assert.match(single, /Any leg accessories in its reference image \(garters, leg rings, thigh straps, anklets, leg chains\) are part of the costume: wear them on the person's legs at the same height, without copying bare legs or skin\./);
  // 手臂和双手来自 Image 1，不能被裙摆/荷叶边/袖子/披风盖住或吞掉；放在锁脸后缀前，靠近末尾提高权重。
  assert.ok(single.includes(TRYON_COSTUME_HANDS_LINE));
  assert.match(single, /Hands and arms come from Image 1 only/);
  assert.match(single, /all five fingers/);
  assert.match(single, /never cover, hide, crop, clip, shorten, duplicate or merge the hands or fingers/);
  assert.match(single, /never let an arm end in a ruffle, hem, cuff or sleeve without the hand visible/);
  assert.ok(single.indexOf(TRYON_COSTUME_HANDS_LINE) > single.indexOf('Keep the same real body'));
  assert.ok(single.indexOf(TRYON_COSTUME_HANDS_LINE) < single.indexOf('Hairstyle and hair colour follow the costume reference image'));
  assert.doesNotMatch(single, /this dress/);
  assert.doesNotMatch(single, /legs and footwear visible/);
  // 发型跟随整套参考图，脸仍锁死。
  assert.match(
    single,
    /Hairstyle and hair colour follow the costume reference image, not Image 1\./,
  );
  assert.doesNotMatch(single, /expression and hairstyle exactly as in Image 1/);
  assert.match(single, /while fitting the costume; the costume's wig or hairstyle is part of the costume/);

  // 同时选了包：整套造型行保留由各自参考图应用的包，两者不冲突。
  const withBag = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      costume,
      { asset: { url: 'https://example.com/bag.jpg' }, categories: ['bags'], detail: 'a black bag' },
    ],
  }));
  assert.match(
    withBag,
    /Image 2: a costume in "红色"\. Replace the person's outfit and hair with this costume — clothing, footwear, socks, headwear, jewelry, scarf, tie and the wig\/hairstyle shown in its reference image\. Keep the person's body natural and unchanged\. Keep every part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or hair\. Keep any bag or glasses that are applied from their own reference images\./,
  );
  assert.match(withBag, /The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1\./);
  assert.ok(withBag.includes(TRYON_COSTUME_HANDS_LINE));
  assert.doesNotMatch(withBag, /Replace the person's entire outfit with this dress/);
  assert.doesNotMatch(withBag, /this dress/);

  // 普通连衣裙不受影响：仍保留原发型，不出现整套造型的措辞。
  const dress = buildRelayPrompt(makeCase({
    garmentImages: [{ asset: { url: 'https://example.com/dress.jpg' }, categories: ['dresses'], detail: 'a navy dress' }],
  }));
  assert.match(dress, /Replace the person's entire outfit with this dress/);
  assert.doesNotMatch(dress, /Hairstyle and hair colour follow the costume/);
  assert.match(dress, /expression and hairstyle exactly as in Image 1/);
  assert.doesNotMatch(dress, /Hands and arms come from Image 1 only/);
  assert.doesNotMatch(dress, /outfit-only photo/);
});

test('wig replaces the hairstyle completely and releases the hair lock', () => {
  const wig = { asset: { url: 'https://example.com/wig.jpg' }, categories: ['wigs' as const], subcategory: 'wig', detail: 'a wig in "银色"' };
  const single = buildRelayPrompt(makeCase({ mode: 'single', garmentImages: [wig] }));
  assert.match(
    single,
    /Image 2: a wig in "银色"\. Replace the person's original hairstyle completely with this wig — remove all original hair, including the old hairline, fringe, ponytail or bun, and keep only the wig shown in its reference image with the same colour, length, cut, bangs, parting, curls, ponytail or bun, fibre and volume\./,
  );
  assert.match(single, /Keep the person's face, facial features, skin, expression and clothing unchanged\./);
  assert.match(single, /The wig reference photo may show only the wig on a stand, a mannequin head or laid flat: take only the wig and never add the stand, mannequin head or face\./);
  assert.match(single, /This wig wins over any other instruction to keep the hairstyle or hair unchanged\./);
  assert.ok(single.includes(TRYON_EDIT_SCOPE_WIG_LINE));
  assert.ok(single.includes(WIG_HAIR_PRIORITY_LINE));
  assert.ok(single.includes(faceIdentitySuffixForWig(1)));
  assert.match(single, /Replace the person's original hairstyle completely with the wig from its reference image: hairstyle and hair colour follow the wig reference image, not Image 1\./);
  assert.doesNotMatch(single, /treat the person's head, face and hair as a locked, read-only region/);
  assert.doesNotMatch(single, /expression and hairstyle exactly as in Image 1/);
  assert.doesNotMatch(single, /follow the costume reference image/);

  // 与帽子同选时，帽子行照旧保留锁发型措辞，由 WIG_HAIR_PRIORITY_LINE 压过。
  const wigWithHat = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/hat.jpg' }, categories: ['hats'], detail: 'a black hat' },
      wig,
    ],
  }));
  assert.match(wigWithHat, /Keep the person's face, hair and clothing unchanged\./);
  assert.ok(wigWithHat.includes(WIG_HAIR_PRIORITY_LINE));

  // 带身份参考图：不取身份图的发型；头肩照也一样。
  const withIdentity = buildRelayPrompt(makeCase({
    mode: 'single',
    garmentImages: [wig],
    identityReference: { url: 'https://example.com/identity.jpg' },
  }));
  assert.doesNotMatch(withIdentity, /the face, facial structure, hairline, hairstyle, skin tone and skin texture/);
  assert.match(withIdentity, /Do not copy the hairstyle or hair colour from Image 3: the hairstyle, hair colour and any wig come from the wig reference image\./);
  assert.match(withIdentity, /Hairstyle and hair colour follow the wig reference image, not Image 3\./);
  const headshot = buildRelayPrompt(makeCase({
    mode: 'single',
    garmentImages: [wig],
    identityReference: { url: 'https://example.com/identity.jpg' },
    options: { identityHeadshot: true },
  }));
  assert.match(headshot, /Hairstyle and hair colour follow the wig reference image, not Image 3\./);
  assert.doesNotMatch(headshot, /Keep the hairstyle and hair colour from Image 1\./);
});

test('costume plus a separate wig takes hair from the wig reference and keeps the hands rule', () => {
  const costume = { asset: { url: 'https://example.com/costume.jpg' }, categories: ['costume' as const], subcategory: 'costume', detail: 'a costume in "红色"' };
  const wig = { asset: { url: 'https://example.com/wig.jpg' }, categories: ['wigs' as const], subcategory: 'wig', detail: 'a wig in "银色"' };
  const prompt = buildRelayPrompt(makeCase({ mode: 'outfit', garmentImages: [costume, wig] }));
  assert.match(
    prompt,
    /Image 2: a costume in "红色"\. Replace the person's outfit with this costume — clothing, footwear, socks, headwear, jewelry, scarf, tie and the non-hair parts of the look in its reference image\./,
  );
  assert.match(prompt, /Do not take the hairstyle or hair colour from this costume reference: the separate wig replaces the hair\./);
  assert.match(prompt, /Image 3: a wig in "银色"\. Replace the person's original hairstyle completely with this wig/);
  assert.doesNotMatch(prompt, /Replace the person's outfit and hair with this costume/);
  assert.doesNotMatch(prompt, /the wig\/hairstyle shown in its reference image/);
  assert.doesNotMatch(prompt, /follow the costume reference image/);
  assert.ok(prompt.includes(TRYON_EDIT_SCOPE_WIG_LINE));
  assert.ok(prompt.includes(WIG_HAIR_PRIORITY_LINE));
  assert.ok(prompt.includes(TRYON_COSTUME_HANDS_LINE));
  assert.ok(prompt.includes(faceIdentitySuffixForWig(1)));
  assert.match(prompt, /hairstyle and hair colour follow the wig reference image, not Image 1\./);
});

test('costume with old shape attributes gets no blueprint and no shape text in try-on', async () => {
  const testCase = makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/costume.jpg' },
      categories: ['costume'],
      subcategory: 'costume',
      detail: 'a costume in "红色"',
      garmentAttributes: {
        fit: 'loose',
        silhouette: 'a-line',
        hemLandmark: 'knee',
        sleeveLength: 'long',
        cuffLandmark: 'wrist',
        drape: 'medium',
      },
    }],
  });
  const prepared = await prepareRelayShape(testCase);
  assert.equal(prepared.context, undefined);
  const prompt = buildRelayPrompt(testCase);
  assert.doesNotMatch(prompt, /SHAPE BLUEPRINTS/);
  // 基础提示词里固定会提到 "Where the GARMENT FIT AND SHAPE section ..."，
  // 这里要确认的是没有真正生成版型区块（区块标题带 HIGHEST PRIORITY）。
  assert.doesNotMatch(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.doesNotMatch(prompt, /GARMENT SHAPE AND DRAPE —/);
  assert.doesNotMatch(prompt, /ADDITIONAL SHAPE REQUIREMENTS —/);
  assert.doesNotMatch(prompt, /hem ends at the knee/);
  assert.match(prompt, /Replace the person's outfit and hair with this costume/);
  assert.match(prompt, /Hairstyle and hair colour follow the costume reference image/);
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
  // 单品图上限仍是 9 张（不包含姿势人物图、版型蓝图、身份原图）。
  assert.equal(planRelay(makeCase({ mode: 'outfit', garmentImages: accessories(9) })).imageCount, 10);
  assert.throws(
    () => planRelay(makeCase({ mode: 'outfit', garmentImages: accessories(10) })),
    /最多 9 张单品图/,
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

test('relay plan keeps the identity reference and per-garment blueprints outside the nine-garment cap', () => {
  assert.equal(
    planRelay(makeCase({ identityReference: { url: 'https://example.com/identity.jpg' } })).imageCount,
    3,
  );
  const accessories = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      asset: { url: `https://example.com/accessory-${index}.jpg` },
      categories: ['hats' as const],
    }));
  const crowded = makeCase({
    mode: 'outfit',
    garmentImages: accessories(9),
    identityReference: { url: 'https://example.com/identity.jpg' },
  });
  // 姿势人物 1 + 单品 9 + 身份原图 1 = 11 张。
  assert.equal(planRelay(crowded).imageCount, 11);
  // 3 件衣服各一张蓝图：1 + 9 + 3 + 1 = 14 张，不挤占 9 件单品名额。
  assert.equal(planRelay(crowded, [0, 1, 2]).imageCount, 14);
  // 9 件全带蓝图：1 + 9 + 9 + 1 = 20，超过 16 张上限。
  assert.throws(
    () => planRelay(crowded, [0, 1, 2, 3, 4, 5, 6, 7, 8]),
    /超过 16 张上限/,
  );
  // 单品上限仍为 9：第 10 件单品仍拒绝。
  assert.throws(
    () => planRelay(makeCase({ mode: 'outfit', garmentImages: accessories(10) })),
    /最多 9 张单品图/,
  );
});

test('relay prompt with an identity reference keeps facial features on the identity photo and the pose on Image 1', () => {
  const prompt = buildRelayPrompt(makeCase({
    identityReference: { url: 'https://example.com/identity.jpg' },
  }));
  // 人物 1 + 衣服 1 + 身份参考 = Image 3。
  assert.match(prompt, /Image 1 is the person in the chosen pose and the only source for the scene, background, lighting, camera angle, framing, head angle, gaze, expression and pose/);
  assert.match(prompt, /Image 2 is a garment reference photo/);
  assert.match(prompt, /last image \(Image 3\) is the original photo of the same person/);
  assert.match(prompt, /Copy only the person's facial identity/);
  assert.match(prompt, /Never take its head angle, gaze, expression, body, pose, limb positions, clothing, framing, lighting or background/);
  assert.match(prompt, /Keep the head angle, gaze, expression and body pose of Image 1; only the facial features come from Image 3/);
  assert.match(prompt, /never change the pose, head angle, gaze or limb positions to match Image 3/);
  // 衣服编号不变；体型仍参考身份图，锁脸按身份图取五官、表情和头部角度按 Image 1。
  assert.match(prompt, /Image 2: .*Replace the person's top/);
  assert.match(prompt, /Use Image 3 only for body proportions; never take its pose, background, framing or lighting/);
  assert.match(prompt, /Keep the person's face, facial structure, freckles, moles, skin texture, age and hairstyle exactly as in Image 3; keep the expression, gaze and head angle from Image 1/);
  assert.ok(prompt.indexOf(bodyLockLine(3)) < prompt.indexOf(faceIdentitySuffixForReference(3)));
  assert.ok(prompt.indexOf(faceIdentitySuffixForReference(3)) < prompt.indexOf('SCENE AND POSE LOCK — HIGHEST PRIORITY'));
  assert.match(prompt, /Image 3 supplies only facial identity and body proportions; never copy, blend, extend or infer its pose, head angle, gaze, expression, framing, lighting or background/);
  assert.ok(prompt.endsWith('Image 1 wins for the scene, pose, head angle, gaze, expression, framing and lighting.'));
  assert.ok(!prompt.includes(FACE_IDENTITY_SUFFIX), '带身份图时锁脸不能指向 Image 1');
});

test('relay prompt with a headshot identity reference never takes the original body pose', () => {
  const prompt = buildRelayPrompt(makeCase({
    identityReference: { url: 'https://example.com/identity.jpg' },
    options: { identityHeadshot: true },
  }));
  assert.match(prompt, /head-and-shoulders crop of the original photo of the same person/);
  assert.match(prompt, /Copy only the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone — from Image 3/);
  assert.match(prompt, /Image 3 is not a body reference; never take body proportions, pose, background, framing or lighting from it/);
  assert.match(prompt, /Keep the same real body: same height, shoulder width, waist, hips, leg length and body proportions as in Image 1/);
  assert.match(prompt, /Image 3 supplies only facial features; never copy, blend, extend or infer its pose/);
  assert.match(prompt, /copy every facial feature faithfully from Image 3 instead of inventing a generic face, while keeping the head angle, gaze and pose from Image 1/);
  assert.ok(prompt.includes(faceIdentitySuffixForHeadshot(3)));
  assert.match(prompt, /Keep the hairstyle and hair colour from Image 1\./);
  assert.ok(prompt.endsWith('Image 1 wins for the scene, pose, head angle, gaze, expression, framing and lighting.'));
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
  assert.match(plain, /Image 1 is the person and the only source for the scene, background, lighting, camera angle, framing and pose/);
  assert.match(plain, /the other images are garment reference photos/);
  assert.doesNotMatch(plain, /identity reference/);
  assert.ok(plain.endsWith('Image 1 wins for the scene, pose, head angle, gaze, expression, framing and lighting.'));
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

test('relay base URL has no built-in default and follows explicit > deployment default > missing', () => {
  assert.equal(resolveRelayBaseUrl(undefined, undefined), '');
  assert.equal(resolveRelayBaseUrl('   ', ''), '');
  assert.equal(resolveRelayBaseUrl(undefined, 'https://default.example/v1/'), 'https://default.example');
  assert.equal(resolveRelayBaseUrl('https://relay.example.com/v1/', 'https://default.example'), 'https://relay.example.com');
  assert.equal(resolveRelayBaseUrl('https://relay.example.com/', undefined), 'https://relay.example.com');
  assert.throws(() => requireRelayBaseUrl({ baseUrl: '   ' }), /未配置中转地址/);
  assert.equal(resolveRelayVersion(undefined, 'tt-image-2.5'), 'flare');
  assert.equal(resolveRelayVersion(undefined, 'banana-2'), 'sunburst');
  assert.equal(resolveRelayVersion('sunburst', 'tt-image-2.5'), 'sunburst');
  assert.equal(resolveRelayVersion(undefined, 'minimax-h3-image'), 'standard');
  assert.equal(resolveRelayVersion('highspeed', 'minimax-h3-image'), 'highspeed');
  assert.equal(resolveRelayVersion('flare', 'minimax-h3-image'), 'standard');
  assert.equal(resolveRelayVersion('sunburst', 'minimax-h3-image'), 'standard');
  assert.throws(() => resolveRelayVersion('fast', 'tt-image-2.5'), /RELAY_VERSION/);
});

test('loadConfig wires RELAY_DEFAULT_BASE_URL below RELAY_BASE_URL and allows no address', () => {
  const saved = {
    RELAY_BASE_URL: process.env.RELAY_BASE_URL,
    RELAY_DEFAULT_BASE_URL: process.env.RELAY_DEFAULT_BASE_URL,
  };
  try {
    delete process.env.RELAY_BASE_URL;
    delete process.env.RELAY_DEFAULT_BASE_URL;
    assert.equal(loadConfig().relay.baseUrl, '');
    process.env.RELAY_DEFAULT_BASE_URL = 'https://default.example/v1/';
    assert.equal(loadConfig().relay.baseUrl, 'https://default.example');
    process.env.RELAY_BASE_URL = 'https://explicit.example/v1/';
    assert.equal(loadConfig().relay.baseUrl, 'https://explicit.example');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('relay requests fail before contacting any server when base URL is missing', async () => {
  const missing = { relay: { ...RELAY, baseUrl: '' } } as AppConfig;
  await assert.rejects(() => runRelayRequest(missing, {}, 'tt-image-2.5'), /未配置中转地址/);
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


function makeShapeContext(garmentIndexes: number[]) {
  const garmentCount = Math.max(...garmentIndexes) + 1;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  return {
    sheet: { png, signature: 'sheet' },
    panels: garmentIndexes.map((garmentIndex, panelIndex) => ({
      garmentIndex,
      garmentImageNo: garmentIndex + 2,
      imageNo: garmentCount + 2 + panelIndex,
      signature: `sig-${garmentIndex}`,
      png,
    })),
  };
}

test('relay image layout inserts one blueprint image per garment after garments and before identity', () => {
  const plain = buildRelayImageLayout(makeCase());
  assert.deepEqual(plain, { garmentImageNos: [2], blueprintImageNos: [undefined], imageCount: 2 });

  const withBlueprint = buildRelayImageLayout(makeCase(), [0]);
  assert.deepEqual(withBlueprint, { garmentImageNos: [2], blueprintImageNos: [3], imageCount: 3 });

  const withIdentity = buildRelayImageLayout(
    makeCase({ garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'] },
      { asset: { url: 'https://example.com/bottom.jpg' }, categories: ['bottoms'] },
    ], identityReference: { url: 'https://example.com/identity.jpg' } }),
    [0, 1],
  );
  assert.deepEqual(withIdentity, {
    garmentImageNos: [2, 3],
    blueprintImageNos: [4, 5],
    identityImageNo: 6,
    imageCount: 6,
  });

  // 9 件单品：姿势 1 + 单品 9 = 10 张，最多再放 6 张蓝图到 16 张上限。
  const crowded = makeCase({
    mode: 'outfit',
    garmentImages: Array.from({ length: 9 }, () => ({ asset: { url: 'https://example.com/a.jpg' }, categories: ['tops' as const] })),
  });
  assert.equal(buildRelayImageLayout(crowded).imageCount, 10);
  const crowdedBlueprints = buildRelayImageLayout(crowded, [0, 1, 2, 3, 4, 5]);
  assert.equal(crowdedBlueprints.imageCount, 16);
  assert.deepEqual(crowdedBlueprints.blueprintImageNos, [11, 12, 13, 14, 15, 16, undefined, undefined, undefined]);
  assert.throws(() => buildRelayImageLayout(crowded, [0, 1, 2, 3, 4, 5, 6]), /超过 16 张上限/);
  // 再加身份原图只剩 5 个蓝图名额：姿势 1 + 单品 9 + 蓝图 5 + 身份 1 = 16。
  const crowdedAll = buildRelayImageLayout({
    ...crowded,
    identityReference: { url: 'https://example.com/identity.jpg' },
  }, [0, 1, 2, 3, 4]);
  assert.equal(crowdedAll.imageCount, 16);
  assert.equal(crowdedAll.identityImageNo, 16);
  assert.equal(crowdedAll.blueprintImageNos[4], 15);
});

test('relay prompt replaces prose overrides with a blueprint sheet block', () => {
  const testCase = makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops'],
      detail: 'a beige knitwear',
      garmentAttributes: { fit: 'loose', hemLandmark: 'hip', sleeveLength: 'long', drape: 'fluid' },
    }],
  });
  const prompt = buildRelayPrompt(testCase, makeShapeContext([0]));
  assert.match(prompt, /SHAPE BLUEPRINTS — GEOMETRY SOURCE, OUTLINE ONLY\./);
  assert.match(prompt, /Image 3 is a target-silhouette line diagram/);
  assert.match(prompt, /Each has no fabric, no texture, no shading, no folds and no colour/);
  assert.match(prompt, /Never copy or imitate its flat outline-only look/);
  assert.match(prompt, /the body diagram, guide lines or any text/);
  assert.match(prompt, /Image 3 is the outline guide for Image 2 \(a beige knitwear\)/);
  assert.match(prompt, /Image 3 is a shape blueprint, not a garment\./);
  assert.match(prompt, /fit each garment that has a blueprint image to the silhouette in its blueprint image/i);
  assert.match(prompt, /Natural gathering, folds, wrinkles/);
  // 蓝图模式下仍保留逐字段的版型/垂坠文字，不只剩属性短语。
  assert.match(prompt, /GARMENT SHAPE AND DRAPE/);
  assert.match(prompt, /The fabric is fluid and drapes softly, following gravity\./);
  assert.doesNotMatch(prompt, /overrides the reference photo/);
  assert.doesNotMatch(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  // 没有蓝图时维持旧提示词和旧编号。
  const legacy = buildRelayPrompt(testCase);
  assert.match(legacy, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.match(legacy, /Image 2 \(a beige knitwear\)/);
});

test('relay prompt forces an unusually long blueprint hem (mid-calf hoodie) over the photo and category prior', () => {
  const testCase = makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/hoodie.jpg' },
      categories: ['tops'],
      detail: 'a grey hoodie',
      garmentAttributes: { fit: 'loose', silhouette: 'boxy', hemLandmark: 'mid-calf', sleeveLength: 'long' },
    }],
  });
  const prompt = buildRelayPrompt(testCase, makeShapeContext([0]));
  assert.match(prompt, /SHAPE BLUEPRINTS — GEOMETRY SOURCE, OUTLINE ONLY\./);
  assert.match(prompt, /LENGTH AND SILHOUETTE OVERRIDE — HIGHEST PRIORITY FOR SHAPE\./);
  assert.match(prompt, /for example a hoodie with its hem at mid-calf/);
  assert.match(prompt, /never revert to the photo's proportions or to the typical category length/);
  assert.match(prompt, /never shorten it to a standard hip-length or knee-length version/);
  assert.match(prompt, /above all its length, follows its blueprint, not what the photo appears to show/);
  assert.match(prompt, /halfway between the knee and the ankle/);
  assert.match(prompt, /do not shorten the garment or fall back to the usual length for this garment type/);
  // 覆盖句在单品列表之前（提前到 fit lines），而非只埋在末尾。
  const fitIndex = prompt.indexOf('never shorten it to a standard hip-length or knee-length version');
  const garmentListIndex = prompt.indexOf('- Image 2: a grey hoodie');
  assert.ok(fitIndex > 0 && garmentListIndex > fitIndex);
  assert.doesNotMatch(prompt, /overrides the reference photo/);
  assert.doesNotMatch(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
});

test('relay prompt follows the selected scarf and tie wear styles', () => {
  const scarfCase = (scarfWear?: ScarfWearStyle, options: { subcategory?: string; attributes?: GarmentAttributes } = {}) =>
    buildRelayPrompt(makeCase({
      garmentImages: [{
        asset: { url: 'https://example.com/scarf.jpg' },
        categories: ['scarves'],
        ...(options.subcategory ? { subcategory: options.subcategory } : {}),
        detail: 'a grey scarf',
        ...(options.attributes ? { garmentAttributes: options.attributes } : {}),
        ...(scarfWear ? { scarfWear } : {}),
      }],
    }));

  const scarfSentences: Record<ScarfWearStyle, RegExp> = {
    draped: /around the back of the person's neck with both ends hanging naturally down the front of the chest, one on each side/,
    looped: /Wrap this scarf once around the person's neck so it forms a single loop, with both ends hanging down the front of the chest/,
    knotted: /tie the two ends together in one simple knot at the front of the neck near the collarbone, with both ends hanging down from the knot/,
    shawl: /Drape this scarf over the person's shoulders so it covers both shoulders and the upper back, with the two ends hanging down at the sides of the body/,
  };
  const naturalScarf = scarfCase();
  assert.match(naturalScarf, /around the person's neck over the existing clothing/);
  assert.doesNotMatch(naturalScarf, /It sits on top of all clothing/);
  for (const style of SCARF_WEAR_VALUES) {
    const prompt = scarfCase(style);
    assert.match(prompt, scarfSentences[style], style);
    assert.match(prompt, /It sits on top of all clothing, including any coat or outerwear, with its ends lying over the outer layer/);
    assert.match(prompt, /keep the person's pose, arms, hands and the rest of the outfit unchanged/);
    assert.doesNotMatch(prompt, new RegExp(CARRY_EXCEPTIONS_MARKER));
  }
  // 披肩细分用 shawl 名词；穿法选项不做细分限制。
  assert.match(scarfCase('shawl', { subcategory: 'shawl' }), /Drape this shawl over the person's shoulders/);
  // 尺寸短语和形状句同时进入提示词。
  const sizedScarf = scarfCase('looped', { attributes: { scarfLength: 'knee', scarfWidth: 'wide' } });
  assert.match(sizedScarf, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  assert.match(sizedScarf, /worn hanging freely from the neck, its ends reach the knee/);
  assert.match(sizedScarf, /It is a wide scarf, clearly wider than an open hand/);

  const tieCase = (tieWear?: TieWearStyle, attributes?: GarmentAttributes) =>
    buildRelayPrompt(makeCase({
      garmentImages: [{
        asset: { url: 'https://example.com/tie.jpg' },
        categories: ['ties'],
        detail: 'a navy tie',
        ...(attributes ? { garmentAttributes: attributes } : {}),
        ...(tieWear ? { tieWear } : {}),
      }],
    }));
  const naturalTie = tieCase();
  assert.match(naturalTie, /knot at the shirt collar/);
  assert.doesNotMatch(naturalTie, /worn under any coat, jacket or scarf/);
  const tieSentences: Record<TieWearStyle, RegExp> = {
    classic: /shirt collar fully buttoned at the top and the knot snug against the collar, centred/,
    loose: /top shirt button undone and the collar open; slide the knot about 2-3 cm down from the collar/,
  };
  for (const style of TIE_WEAR_VALUES) {
    const prompt = tieCase(style);
    assert.match(prompt, tieSentences[style], style);
    assert.match(prompt, /It is worn under any coat, jacket or scarf; never draw the tie over an outer layer\. If an outer layer is closed, the tie stays hidden underneath it/);
    assert.doesNotMatch(prompt, new RegExp(CARRY_EXCEPTIONS_MARKER));
  }
  const looseLongTie = tieCase('loose', { tieWidth: 'skinny', tieLength: 'long' });
  assert.match(looseLongTie, /2-3 cm lower/);
  assert.match(looseLongTie, /tip ends below the waistband/);
  assert.match(looseLongTie, /a skinny tie: a narrow blade/);
});

test('relay prompt separates text-only shape requirements from blueprint garments', () => {
  const testCase = makeCase({
    mode: 'outfit',
    garmentImages: [
      {
        asset: { url: 'https://example.com/coat.jpg' },
        categories: ['outwear'],
        detail: 'a black coat',
        garmentAttributes: { fit: 'loose', hemLandmark: 'hip' },
      },
      {
        asset: { url: 'https://example.com/scarf.jpg' },
        categories: ['scarves'],
        subcategory: 'scarf',
        detail: 'a grey scarf, ends reach the knee, wide width',
        garmentAttributes: { scarfLength: 'knee', scarfWidth: 'wide' },
        scarfWear: 'draped',
      },
    ],
  });
  const prompt = buildRelayPrompt(testCase, makeShapeContext([0]));
  assert.match(prompt, /GARMENT SHAPE AND DRAPE/);
  assert.match(
    prompt,
    /ADDITIONAL SHAPE REQUIREMENTS — text-only, for items without a blueprint\. These override the width, length and proportions visible in their reference photos:/,
  );
  assert.match(prompt, /Items without a blueprint image \(accessories such as scarves and ties, and legwear\) have no blueprint to follow/);
  assert.doesNotMatch(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY/);
  const drapeStart = prompt.indexOf('GARMENT SHAPE AND DRAPE');
  const additionalStart = prompt.indexOf('ADDITIONAL SHAPE REQUIREMENTS');
  assert.ok(drapeStart > 0 && additionalStart > drapeStart);
  const drapeBlock = prompt.slice(drapeStart, additionalStart);
  assert.match(drapeBlock, /Image 2 \(a black coat\)/);
  assert.doesNotMatch(drapeBlock, /Image 3/);
  const additionalBlock = prompt.slice(additionalStart);
  assert.match(additionalBlock, /Image 3 \(a grey scarf, ends reach the knee, wide width\): .*ends reach the knee/);
  assert.doesNotMatch(additionalBlock, /Image 2 \(a black coat\)/);
});


test('prepareRelayShape builds one blueprint per clothing garment and skips accessories', async () => {
  const ready = await prepareRelayShape(makeCase({
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'], garmentAttributes: { fit: 'loose', hemLandmark: 'hip' } },
      { asset: { url: 'https://example.com/shoes.jpg' }, categories: ['shoes'], garmentAttributes: { fit: 'loose' } },
    ],
  }));
  assert.ok(ready.context);
  assert.equal(ready.context.panels.length, 1);
  assert.deepEqual(
    ready.context.panels.map((panel) => [panel.garmentIndex, panel.garmentImageNo, panel.imageNo]),
    [[0, 2, 4]],
  );

  const accessories = await prepareRelayShape(makeCase({
    mode: 'outfit',
    garmentImages: [
      { asset: { url: 'https://example.com/socks.jpg' }, categories: ['socks'], garmentAttributes: { fit: 'loose' } },
      { asset: { url: 'https://example.com/shoes.jpg' }, categories: ['shoes'], garmentAttributes: { fit: 'loose' } },
      { asset: { url: 'https://example.com/earrings.jpg' }, categories: ['earrings'], garmentAttributes: { fit: 'loose' } },
      { asset: { url: 'https://example.com/hat.jpg' }, categories: ['hats'], garmentAttributes: { fit: 'loose' } },
      { asset: { url: 'https://example.com/scarf.jpg' }, categories: ['scarves'], garmentAttributes: { fit: 'loose' } },
      { asset: { url: 'https://example.com/bag.jpg' }, categories: ['bags'], garmentAttributes: { fit: 'loose' } },
    ],
  }));
  assert.equal(accessories.context, undefined);

  const plain = await prepareRelayShape(makeCase());
  assert.equal(plain.context, undefined);

  // 9 件衣服：姿势 1 + 单品 9 = 10 张，最多放 6 张蓝图到 16 张上限。
  const crowded = await prepareRelayShape(makeCase({
    mode: 'outfit',
    garmentImages: Array.from({ length: 9 }, () => ({
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops' as const],
      garmentAttributes: { fit: 'loose' as const, hemLandmark: 'hip' as const },
    })),
  }));
  assert.equal(crowded.skipped, undefined);
  assert.equal(crowded.context?.panels.length, 6);
  assert.deepEqual(
    crowded.context?.panels.map((panel) => panel.imageNo),
    [11, 12, 13, 14, 15, 16],
  );
});

test('prepareRelayShape builds a side-view shoe blueprint when shoe attributes are set', async () => {
  const boots = {
    asset: { url: 'https://example.com/boots.jpg' },
    categories: ['shoes' as const],
    detail: 'a pair of boots, high heel, knee-high boot shaft',
    garmentAttributes: { heelHeight: 'high' as const, bootShaftHeight: 'knee' as const },
  };
  const ready = await prepareRelayShape(makeCase({ garmentImages: [boots] }));
  assert.ok(ready.context);
  assert.equal(ready.context.panels.length, 1);
  assert.deepEqual(
    ready.context.panels.map((panel) => [panel.garmentIndex, panel.garmentImageNo, panel.imageNo]),
    [[0, 2, 3]],
  );

  const prompt = buildRelayPrompt(makeCase({ garmentImages: [boots] }), ready.context);
  assert.match(
    prompt,
    /For shoes, it is a side view next to a light-grey leg and ground guide, marking the toe shape, sole thickness, heel height and boot shaft height/,
  );
  assert.match(
    prompt,
    /Fit each pair of shoes that has a blueprint image to the side-view outline in its blueprint image: the same toe shape, sole thickness, heel height and boot shaft height/,
  );
  assert.match(prompt, /For shoes, the heel height and boot shaft height in the outline are authoritative/);
});

test('buildRelayRequest includes the per-garment blueprint image at the layout position', () => {
  const testCase = makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops'],
      detail: 'a beige knitwear',
      garmentAttributes: { fit: 'loose', hemLandmark: 'hip' },
    }],
  });
  const shape = makeShapeContext([0]);
  const images = [
    { label: 'person', mime: 'image/jpeg', bytes: Buffer.from('person-bytes') },
    { label: 'top', mime: 'image/jpeg', bytes: Buffer.from('top-bytes') },
    { label: 'shape-blueprint-1', mime: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  ];
  const body = buildRelayRequest(testCase, { ...RELAY, protocol: 'gemini' }, images, shape) as Record<string, unknown>;
  const parts = (body.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.equal(parts.length, 4);
  assert.equal((parts[2]!.inlineData as { mimeType: string }).mimeType, 'image/png');
  assert.match(parts[3]!.text as string, /SHAPE BLUEPRINTS/);
  assert.throws(
    () => buildRelayRequest(testCase, { ...RELAY, protocol: 'gemini' }, images.slice(0, 2), shape),
    /期望 3 张图/,
  );
});

test('layered socks: prompt locks inner tights under outer socks and keeps inner visible', () => {
  const layered = buildRelayPrompt(makeCase({
    mode: 'outfit',
    garmentImages: [
      {
        asset: { url: 'https://example.com/tights.jpg' },
        categories: ['socks'],
        subcategory: 'tights',
        detail: 'a pair of tights',
        garmentAttributes: { sockLength: 'waist', sockSheerness: 'sheer' },
      },
      {
        asset: { url: 'https://example.com/socks.jpg' },
        categories: ['socks'],
        subcategory: 'socks',
        detail: 'a pair of socks',
        garmentAttributes: { sockLength: 'ankle' },
      },
    ],
  }));
  assert.match(layered, /LEGWEAR LAYERING LOCK — HIGHEST PRIORITY/);
  assert.match(layered, /Image 2 \(inner\) → Image 3 \(outer\)/);
  assert.match(layered, /Image 3 is worn over Image 2/);
  assert.match(layered, /keep the inner legwear visible wherever the outer legwear does not cover it/);
  assert.match(layered, /This is the inner legwear; Image 3 is worn over it/);
  assert.match(layered, /put it on over the inner legwear in Image 2/);

  const single = buildRelayPrompt(makeCase({
    garmentImages: [{
      asset: { url: 'https://example.com/tights.jpg' },
      categories: ['socks'],
      subcategory: 'tights',
      detail: 'a pair of tights',
      garmentAttributes: { sockLength: 'waist' },
    }],
  }));
  assert.doesNotMatch(single, /LEGWEAR LAYERING LOCK/);
});
