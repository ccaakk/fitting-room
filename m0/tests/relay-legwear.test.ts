import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRelayContinuationPrompt, buildRelayPrompt } from '../src/providers/relay-media.ts';
import {
  effectiveSockLengthOf,
  sockCoverageOf,
  sockShapeAttributesOf,
} from '../src/sock-profile.ts';
import type { Category, GarmentImageSpec, TestCase } from '../src/types.ts';

function sock(overrides: Partial<GarmentImageSpec> = {}): GarmentImageSpec {
  return {
    asset: { url: 'https://example.com/socks.jpg' },
    categories: ['socks'] as Category[],
    subcategory: 'socks',
    detail: 'a pair of socks',
    ...overrides,
  };
}

function garment(category: Category, detail: string, subcategory?: string): GarmentImageSpec {
  return {
    asset: { url: `https://example.com/${category}.jpg` },
    categories: [category],
    ...(subcategory ? { subcategory } : {}),
    detail,
  };
}

function makeCase(garmentImages: GarmentImageSpec[], options?: TestCase['options']): TestCase {
  return {
    id: 'legwear-test',
    provider: 'relay',
    mode: garmentImages.length === 1 ? 'single' : 'outfit',
    person: { url: 'https://example.com/person.jpg' },
    garmentImages,
    ...(options ? { options } : {}),
  };
}

const continuation = (priorLegwearCount: number) => ({
  priorGarmentCount: 1,
  priorUpperCount: 0,
  priorLegwearCount,
  priorShoeCount: 0,
  priorCategories: ['socks' as Category],
});

test('sock profile resolves default lengths and coverage per subcategory', () => {
  assert.equal(effectiveSockLengthOf('over-knee-socks'), 'over-knee');
  assert.equal(effectiveSockLengthOf('socks'), 'ankle');
  assert.equal(effectiveSockLengthOf('socks', { sockLength: 'knee' }), 'knee');
  assert.equal(sockCoverageOf('tights'), 'tights');
  assert.equal(sockCoverageOf('fishnet-stockings'), 'leg');
  assert.equal(sockCoverageOf('crew-socks'), 'leg');
  assert.equal(sockCoverageOf('slouch-socks'), 'leg');
  assert.equal(sockCoverageOf('socks'), 'foot');
  assert.equal(sockCoverageOf('no-show-socks'), 'foot');
  assert.equal(sockCoverageOf('socks', { sockLength: 'knee' }), 'leg');
  assert.equal(sockCoverageOf('tights', { sockLength: 'ankle' }), 'tights');

  const crew = sock({ subcategory: 'crew-socks' });
  assert.deepEqual(sockShapeAttributesOf(crew), { sockLength: 'mid-calf' });
  assert.equal(crew.garmentAttributes, undefined);
  assert.equal(sockShapeAttributesOf(garment('tops', 'a top')), undefined);
});

test('single sock gets a must-appear lock, toe coverage and reference-photo isolation', () => {
  const prompt = buildRelayPrompt(makeCase([sock()]));
  assert.match(prompt, /LEGWEAR LOCK — HIGHEST PRIORITY\. Image 2 must be worn on the person/);
  assert.doesNotMatch(prompt, /LEGWEAR LAYERING LOCK/);
  assert.match(prompt, /closed rounded toe end made of the sock fabric/);
  assert.match(prompt, /Do not leave bare toes, separate toe shapes, exposed foot skin or an open toe/);
  assert.match(prompt, /Image 2 is used only for the sock's colour, pattern, knit or mesh, sheerness, seams and top-edge band/);
  assert.match(prompt, /If the reference photo shows a foot, toes, leg, bare skin, a shoe or a wearer, ignore those completely and never copy bare toes/);
  assert.match(prompt, /the feet and toes are covered by the selected legwear as described below without changing the foot pose/);
  assert.match(prompt, /Remove the shoes from Image 1: the person wears only these socks on the feet, with no shoes\./);
  assert.doesNotMatch(prompt, /on bare feet/);
  assert.match(prompt, /one smooth rounded fabric shape with the toes wrapped together/);
  assert.match(prompt, /individual toe outlines, separated toe bumps or toe shapes showing through the fabric/);
  assert.match(prompt, /toes are wrapped together inside the closed sock toe, not kept as separate toe shapes from Image 1/);
  assert.match(prompt, /with the toes wrapped together inside the closed sock toe and no bare toes or separate toe shapes copied from Image 1/);
  assert.doesNotMatch(prompt, /Image 1 wins for the scene[^.]*without the legwear exception/);
});

test('sock subcategories without explicit attributes use their default length and shape requirement', () => {
  const crew = buildRelayPrompt(makeCase([sock({ subcategory: 'crew-socks', detail: 'a pair of crew socks' })]));
  assert.match(crew, /Put this legwear on the person's legs and feet, matching the length/);
  assert.match(crew, /Do not shorten it into a foot-only sock/);
  assert.match(crew, /The sock top must end at mid-calf/);
  assert.doesNotMatch(crew, /Put these socks on the person's feet/);

  const slouch = buildRelayPrompt(makeCase([sock({ subcategory: 'slouch-socks', detail: 'a pair of slouch socks' })]));
  assert.match(slouch, /Put this legwear on the person's legs and feet/);
  assert.match(slouch, /The sock top must end at mid-calf/);

  const fishnet = buildRelayPrompt(makeCase([sock({ subcategory: 'fishnet-stockings', detail: 'a pair of fishnet stockings' })]));
  assert.match(fishnet, /Put this legwear on the person's legs and feet/);
  assert.match(fishnet, /The sock top must end above the knee/);
  assert.match(fishnet, /the open diamond mesh continues over and around the toes and closes at the toe tip/);
  assert.match(fishnet, /The mesh wraps the toes together as one closed rounded toe shape/);
  assert.doesNotMatch(fishnet, /opaque, not see-through|do not draw the hosiery opaque/);
});

test('sheer tights keep translucency while forbidding bare or separated toes', () => {
  const prompt = buildRelayPrompt(makeCase([
    sock({
      subcategory: 'tights',
      detail: 'a pair of tights, sheer and translucent',
      garmentAttributes: { sockLength: 'waist', sockSheerness: 'sheer' },
    }),
  ]));
  assert.match(prompt, /Put this legwear on the person's legs from the waist to the toes/);
  assert.match(prompt, /skin tone may show evenly through it, but every toe stays inside the fabric/);
  assert.match(prompt, /Do not leave bare toes, separate toe shapes or an open toe, and do not draw the hosiery opaque\./);
  assert.match(prompt, /The tights must cover the legs from the waist down to the toes\./);
  assert.match(prompt, /one smooth continuous fabric shape with the toes wrapped together/);
});

test('short and no-show socks keep the lower legs uncovered and never reference a shoe', () => {
  const ankle = buildRelayPrompt(makeCase([sock({ garmentAttributes: { sockLength: 'ankle' } })]));
  assert.match(ankle, /Put these socks on the person's feet, matching their color and details\./);
  assert.match(ankle, /Cover only the foot from the sock edge to the toe tips, keep the lower legs above the edge as in Image 1, and do not lengthen these socks into tights\./);
  assert.doesNotMatch(ankle, /tights cover the legs/);

  const noShow = buildRelayPrompt(makeCase([sock({ subcategory: 'no-show-socks', detail: 'a pair of no-show socks' })]));
  assert.match(noShow, /NO SHOES — HIGHEST PRIORITY/);
  assert.match(noShow, /top edge sits just below the ankle/);
  assert.doesNotMatch(noShow, /inside the shoe/i);
  assert.match(noShow, /closed rounded toe end/);
});

test('socks with shoes are worn under the shoes, not over them', () => {
  const prompt = buildRelayPrompt(makeCase([
    sock(),
    garment('shoes', 'black boots'),
  ]));
  assert.match(prompt, /The sock is worn under the shoes from their reference image, not over them\./);
  assert.doesNotMatch(prompt, /NO SHOES/);
});

test('dress with legwear keeps the selected legwear instead of asking for bare legs', () => {
  const dressAndTights = buildRelayPrompt(makeCase([
    garment('dresses', 'a navy dress'),
    sock({
      subcategory: 'tights',
      detail: 'a pair of tights',
      garmentAttributes: { sockLength: 'waist' },
    }),
  ]));
  assert.doesNotMatch(dressAndTights, /legs visible and natural/);
  assert.match(
    dressAndTights,
    /Replace the person's entire outfit with this dress, keeping the legwear on the person's legs and feet as described in the legwear line; the person wears no shoes\./,
  );
  assert.match(dressAndTights, /Do not remove the legwear or redraw the legs, feet or toes as bare\./);

  const dressOnly = buildRelayPrompt(makeCase([garment('dresses', 'a navy dress')]));
  assert.match(
    dressOnly,
    /Replace the person's entire outfit with this dress, keeping the person's legs and footwear visible and natural\./,
  );
});

test('continuation keeps prior legwear and locks single or layered new socks', () => {
  const keep = buildRelayContinuationPrompt(
    makeCase([garment('tops', 'a white shirt')]),
    undefined,
    continuation(1),
  );
  assert.match(keep, /LEGWEAR KEEP LOCK — HIGHEST PRIORITY\. Keep the legwear already worn in Image 1 on the person's legs and feet exactly as shown in Image 1/);
  assert.match(keep, /The feet and toes remain covered by the selected legwear as described below/);
  assert.match(keep, /The toes stay wrapped together inside a smooth closed sock toe/);
  assert.match(keep, /except that the feet and toes are covered by the legwear as described in the legwear lock above/);

  const dressAfterSocks = buildRelayContinuationPrompt(
    makeCase([garment('dresses', 'a navy dress')]),
    undefined,
    continuation(1),
  );
  assert.match(
    dressAfterSocks,
    /Replace the clothing currently worn in Image 1 with this dress, keeping the legwear on the person's legs and feet as described in the legwear line/,
  );
  assert.match(dressAfterSocks, /LEGWEAR KEEP LOCK — HIGHEST PRIORITY/);

  const single = buildRelayContinuationPrompt(
    makeCase([sock()]),
    undefined,
    continuation(0),
  );
  assert.match(single, /LEGWEAR LOCK — HIGHEST PRIORITY/);
  assert.doesNotMatch(single, /LEGWEAR LAYERING LOCK/);

  const layered = buildRelayContinuationPrompt(
    makeCase([sock()]),
    undefined,
    continuation(1),
  );
  assert.match(layered, /LEGWEAR LAYERING LOCK — HIGHEST PRIORITY\. Wear all 2 legwear items together, from inner to outer: the legwear already worn in Image 1 \(inner\) → Image 2 \(outer\)\./);
  assert.match(layered, /Keep the legwear already worn in Image 1 on underneath; every new legwear item in this step is worn over them\./);
  assert.match(layered, /Every toe and toe tip stays inside one smooth, closed, rounded sock toe box/);
});