import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRelayContinuationPrompt,
  prepareRelayStageShape,
  TRYON_COSTUME_HANDS_LINE,
  TRYON_EDIT_SCOPE_WIG_LINE,
  WIG_HAIR_PRIORITY_LINE,
} from '../src/providers/relay-media.ts';
import type { Category, TestCase } from '../src/types.ts';

function garment(category: Category, detail: string, blueprint = true) {
  return {
    asset: { url: `https://example.com/${category}.jpg` },
    categories: [category] as Category[],
    detail,
    ...(blueprint ? { garmentAttributes: { fit: 'regular' as const } } : {}),
  };
}

function makeCase(garments: TestCase['garmentImages'], identity = true, socksWithoutShoes?: boolean): TestCase {
  return {
    id: 'continuation-test',
    provider: 'relay',
    mode: garments.length === 1 ? 'single' : 'outfit',
    person: { url: 'https://example.com/person.jpg' },
    ...(identity ? { identityReference: { url: 'https://example.com/identity.jpg' } } : {}),
    garmentImages: garments,
    options: {
      relayAspectRatio: '2:3',
      relayResolution: '2K',
      ...(socksWithoutShoes !== undefined ? { socksWithoutShoes } : {}),
    },
  };
}

test('continuation prompt places relative fit overrides in the shape requirements block', () => {
  const testCase = makeCase([{
    asset: { url: 'https://example.com/tops.jpg' },
    categories: ['tops'],
    detail: 'a black T-shirt',
    fitAdjustmentOverrides: { fit: 1, sleeve: -1 },
  }]);
  const prompt = buildRelayContinuationPrompt(testCase, undefined, {
    priorGarmentCount: 1,
    priorUpperCount: 1,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['tops'],
  });
  assert.match(prompt, /GARMENT FIT AND SHAPE — HIGHEST PRIORITY FOR THE NEW GARMENTS/);
  assert.match(prompt, /intentional fit adjustment requested by the user/);
  assert.match(prompt, /sleeves one step shorter/);
});

test('prepareRelayStageShape renders exactly the planned blueprints without truncating', async () => {
  const testCase = makeCase(
    Array.from({ length: 7 }, (_, index) => garment('tops', `top ${index + 1}`)),
  );
  const shape = await prepareRelayStageShape(testCase, [0, 1, 2, 3, 4, 5, 6]);

  assert.equal(shape.context?.panels.length, 7);
  assert.deepEqual(shape.context?.panels.map((panel) => panel.imageNo), [9, 10, 11, 12, 13, 14, 15]);
  assert.equal(shape.context?.panels[6]?.garmentImageNo, 8);
});

test('continuation prompt preserves the previous outfit and layers a new top over an existing top', () => {
  const testCase = makeCase([garment('tops', 'a black jacket')]);
  const prompt = buildRelayContinuationPrompt(testCase, undefined, {
    priorGarmentCount: 2,
    priorUpperCount: 1,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['tops', 'bottoms'],
  });

  assert.match(prompt, /Image 1 is the current try-on result from the previous step/i);
  assert.match(prompt, /already worn in Image 1/i);
  assert.match(prompt, /over the upper layer already worn in Image 1/i);
  assert.doesNotMatch(prompt, /Replace the person's top/);
  assert.match(prompt, /Image 3 is the original photo of the same person/);
});

test('continuation prompt replaces the original top when no prior top exists', () => {
  const testCase = makeCase([garment('tops', 'a white shirt')]);
  const prompt = buildRelayContinuationPrompt(testCase, undefined, {
    priorGarmentCount: 1,
    priorUpperCount: 0,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['bottoms'],
  });

  assert.match(prompt, /Replace the top currently worn in Image 1/);
});

test('continuation prompt counts every prior layer when Image 1 already holds a stack', () => {
  const testCase = makeCase([garment('tops', 'a wool coat')]);
  const prompt = buildRelayContinuationPrompt(testCase, undefined, {
    priorGarmentCount: 7,
    priorUpperCount: 7,
    priorLegwearCount: 2,
    priorShoeCount: 0,
    priorCategories: ['tops', 'socks'],
  });

  assert.match(prompt, /Wear all 8 upper-body layers together/);
  assert.match(prompt, /the 7 upper layers already worn in Image 1/i);
  assert.match(prompt, /over the 7 upper layers already worn in Image 1/i);
});

test('continuation prompt puts shoes over existing legwear and keeps accessories non-destructive', () => {
  const shoes = buildRelayContinuationPrompt(makeCase([garment('shoes', 'black boots', false)]), undefined, {
    priorGarmentCount: 1,
    priorUpperCount: 0,
    priorLegwearCount: 1,
    priorShoeCount: 0,
    priorCategories: ['socks'],
  });
  assert.match(shoes, /over the legwear already worn in Image 1/i);
  assert.match(shoes, /do not remove the legwear/i);

  const hat = buildRelayContinuationPrompt(makeCase([garment('hats', 'a wool hat', false)]), undefined, {
    priorGarmentCount: 2,
    priorUpperCount: 1,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['tops', 'bottoms'],
  });
  assert.match(hat, /Keep the clothing already worn in Image 1 unchanged/);
});

test('continuation prompt applies shoes separately when a dress and shoes arrive in the same step', () => {
  const prompt = buildRelayContinuationPrompt(
    makeCase([garment('dresses', 'a navy dress'), garment('shoes', 'black boots', false)]),
    undefined,
    {
      priorGarmentCount: 1,
      priorUpperCount: 0,
      priorLegwearCount: 1,
      priorShoeCount: 0,
      priorCategories: ['socks'],
    },
  );
  assert.match(
    prompt,
    /Replace the clothing currently worn in Image 1 with this dress, keeping the legwear on the person's legs and feet as described in the legwear line; the shoes are applied separately from their own reference image\./,
  );
  assert.doesNotMatch(prompt, /legs and footwear visible/);
  assert.match(prompt, /Image 3: black boots\. Put these shoes on over the legwear already worn in Image 1/);
});

test('continuation prompt removes the shoes when socks arrive without shoes', () => {
  const prompt = buildRelayContinuationPrompt(
    makeCase([garment('socks', 'a pair of socks', false)]),
    undefined,
    {
      priorGarmentCount: 1,
      priorUpperCount: 0,
      priorLegwearCount: 0,
      priorShoeCount: 0,
      priorCategories: ['tops'],
    },
  );
  assert.match(prompt, /Remove the shoes from Image 1: the person wears only these socks on the feet, with no shoes\./);
  assert.match(prompt, /NO SHOES — HIGHEST PRIORITY/);
  assert.match(prompt, /replaces or removes that item/);
  assert.match(prompt, /The shoes from Image 1 are removed as described in the legwear line below\./);
  assert.match(prompt, /except that the shoes from Image 1 are removed as described above/);
  assert.doesNotMatch(prompt, /Keep the person's shoes and the rest of the outfit unchanged/);
});

test('continuation prompt keeps the original shoes when the whole selection has shoes in a later step', () => {
  const prompt = buildRelayContinuationPrompt(
    makeCase([garment('socks', 'a pair of socks', false)], true, false),
    undefined,
    {
      priorGarmentCount: 1,
      priorUpperCount: 0,
      priorLegwearCount: 0,
      priorShoeCount: 0,
      priorCategories: ['tops'],
    },
  );
  assert.match(prompt, /Keep the person's shoes and the rest of the outfit unchanged\./);
  assert.doesNotMatch(prompt, /NO SHOES/);
  assert.doesNotMatch(prompt, /Remove the shoes/);
  assert.doesNotMatch(prompt, /replaces or removes that item/);

  // 续接步骤没有袜子也没有鞋时保留模特照里的鞋。
  const topOnly = buildRelayContinuationPrompt(
    makeCase([garment('tops', 'a white shirt')]),
    undefined,
    {
      priorGarmentCount: 1,
      priorUpperCount: 0,
      priorLegwearCount: 0,
      priorShoeCount: 0,
      priorCategories: ['bottoms'],
    },
  );
  assert.match(topOnly, /KEEP FOOTWEAR — the person keeps the shoes from Image 1 exactly as they are/);
});

test('continuation prompt replaces the outfit and hair with a costume using costume wording', () => {
  const testCase = makeCase([
    {
      asset: { url: 'https://example.com/costume.jpg' },
      categories: ['costume'],
      subcategory: 'costume',
      detail: 'a costume in "红色"',
    },
  ]);
  const prompt = buildRelayContinuationPrompt(testCase, undefined, {
    priorGarmentCount: 1,
    priorUpperCount: 0,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['tops'],
  });
  assert.match(
    prompt,
    /Image 2: a costume in "红色"\. Replace the clothing, accessories and hair currently worn in Image 1 with this costume — including its footwear, headwear, jewelry and wig\/hairstyle — and do not keep the previously worn accessories\. Keep every part of the look shown in its reference image — do not drop its lower-body garments, legwear, shoes, headwear or hair\./,
  );
  // 整套参考图没有人物/手：人物头、手臂和手来自 Image 1，手不能被裙摆等盖住或吞掉。
  assert.match(prompt, /The costume reference photo is an outfit-only photo with no person, head, hands or body; the person's head, arms and hands come from Image 1\./);
  assert.ok(prompt.includes(TRYON_COSTUME_HANDS_LINE));
  assert.match(prompt, /Hands and arms come from Image 1 only/);
  assert.match(prompt, /all five fingers/);
  assert.doesNotMatch(prompt, /with this dress/);
  // 续接的整套造型同样放开原发型，只锁脸。
  assert.match(prompt, /Hairstyle and hair colour follow the costume reference image, not Image 3\./);
  assert.doesNotMatch(prompt, /expression and hairstyle exactly as in Image 3/);
  assert.match(prompt, /the hairstyle, hair colour and any wig come from the costume reference image/);
  assert.match(prompt, /while fitting the costume; the costume's wig or hairstyle is part of the costume/);

  // 非整套续接不加手部保护句。
  const topOnly = makeCase([garment('tops', 'a white shirt')]);
  const topPrompt = buildRelayContinuationPrompt(topOnly, undefined, {
    priorGarmentCount: 1,
    priorUpperCount: 1,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['bottoms'],
  });
  assert.doesNotMatch(topPrompt, /Hands and arms come from Image 1 only/);
  assert.doesNotMatch(topPrompt, /outfit-only photo/);
});

test('continuation prompt replaces the current hairstyle with a wig and releases the hair lock', () => {
  const wig = { asset: { url: 'https://example.com/wig.jpg' }, categories: ['wigs' as const], subcategory: 'wig', detail: 'a wig in "银色"' };
  const prompt = buildRelayContinuationPrompt(
    makeCase([wig]),
    undefined,
    {
      priorGarmentCount: 1,
      priorUpperCount: 0,
      priorLegwearCount: 0,
      priorShoeCount: 0,
      priorCategories: ['tops'],
    },
  );
  assert.match(
    prompt,
    /Image 2: a wig in "银色"\. Replace the hairstyle currently shown in Image 1 with this wig — remove the hair currently shown completely and keep only the wig from its reference image with the same colour, length, cut, bangs, parting and fibre\./,
  );
  assert.match(prompt, /This wig wins over any instruction to keep the existing hairstyle unchanged\./);
  assert.match(prompt, /except the hairstyle, which the wig line below replaces completely/);
  assert.ok(prompt.includes(TRYON_EDIT_SCOPE_WIG_LINE));
  assert.ok(prompt.includes(WIG_HAIR_PRIORITY_LINE));
  assert.match(prompt, /Hairstyle and hair colour follow the wig reference image, not Image 3\./);
  assert.match(prompt, /Do not copy the hairstyle or hair colour from Image 3: the hairstyle, hair colour and any wig come from the wig reference image\./);
  assert.match(prompt, /the hairstyle, hair colour and any wig come from the wig reference image\./);
  assert.doesNotMatch(prompt, /the face, facial structure, hairline, hairstyle, skin tone and skin texture/);
  assert.doesNotMatch(prompt, /expression and hairstyle exactly as in Image 3/);
  assert.doesNotMatch(prompt, /follow the costume reference image/);
});

test('continuation costume plus a separate wig only takes non-hair parts from the costume', () => {
  const costume = { asset: { url: 'https://example.com/costume.jpg' }, categories: ['costume' as const], subcategory: 'costume', detail: 'a costume in "红色"' };
  const wig = { asset: { url: 'https://example.com/wig.jpg' }, categories: ['wigs' as const], subcategory: 'wig', detail: 'a wig in "银色"' };
  const prompt = buildRelayContinuationPrompt(
    makeCase([costume, wig], false),
    undefined,
    {
      priorGarmentCount: 1,
      priorUpperCount: 0,
      priorLegwearCount: 0,
      priorShoeCount: 0,
      priorCategories: ['tops'],
    },
  );
  assert.match(
    prompt,
    /Image 2: a costume in "红色"\. Replace the clothing, accessories and non-hair parts currently worn in Image 1 with this costume — including its footwear, headwear, jewelry and scarf\/tie — and do not keep the previously worn non-hair accessories\./,
  );
  assert.match(prompt, /Do not take the hairstyle or hair colour from this costume reference: the separate wig replaces the hair\./);
  assert.match(prompt, /Image 3: a wig in "银色"\. Replace the hairstyle currently shown in Image 1 with this wig/);
  assert.doesNotMatch(prompt, /Replace the clothing, accessories and hair currently worn in Image 1 with this costume/);
  assert.doesNotMatch(prompt, /follow the costume reference image/);
  assert.ok(prompt.includes(TRYON_COSTUME_HANDS_LINE));
  assert.ok(prompt.includes(TRYON_EDIT_SCOPE_WIG_LINE));
  assert.ok(prompt.includes(WIG_HAIR_PRIORITY_LINE));
  assert.match(prompt, /hairstyle and hair colour follow the wig reference image, not Image 1\./);
});

test('continuation prompt with a headshot identity reference keeps the pose and body on Image 1', () => {
  const testCase = makeCase([garment('tops', 'a white shirt')]);
  testCase.options = { ...testCase.options, identityHeadshot: true };
  const prompt = buildRelayContinuationPrompt(testCase, undefined, {
    priorGarmentCount: 1,
    priorUpperCount: 0,
    priorLegwearCount: 0,
    priorShoeCount: 0,
    priorCategories: ['bottoms'],
  });

  assert.match(prompt, /Image 3 is a head-and-shoulders crop of the original photo of the same person, supplied as a facial-features reference only/);
  assert.match(prompt, /Copy only the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone — from Image 3/);
  assert.match(prompt, /Image 3 is not a body reference; never take body proportions, pose, background, framing or lighting from it/);
  assert.match(prompt, /Keep the head angle, gaze, expression and body pose of Image 1; only the facial features come from Image 3/);
  assert.match(prompt, /copy every facial feature faithfully from Image 3 instead of inventing a generic face, while keeping the head angle, gaze and pose from Image 1/);
  assert.match(prompt, /Keep the person's facial features — face shape, facial structure, freckles, moles, skin texture and age — exactly as in Image 3; keep the expression, gaze and head angle from Image 1\. Keep the hairstyle and hair colour from Image 1\./);
  assert.match(prompt, /Image 3 supplies only facial features; never copy, blend, extend or infer its pose, head angle, gaze, expression, body, limbs, framing, lighting or background/);
  assert.ok(prompt.endsWith('Image 1 wins for the scene, pose, head angle, gaze, expression, framing, lighting and existing clothing.'));
});
