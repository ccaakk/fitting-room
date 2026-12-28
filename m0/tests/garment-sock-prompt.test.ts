import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGarmentPrompt } from '../src/garment-gen.ts';

test('socks use a dedicated product prompt with a closed toe and no feet or skin', () => {
  const prompt = buildGarmentPrompt('socks', '白色');
  assert.match(prompt, /Extract only the socks from Image 1 and turn it into a clean standalone white-background product photo of a pair of socks in "白色"\./);
  assert.match(prompt, /Remove the person, legs, feet, toes, skin, shoes, mannequin or sock form, hangers, other clothing and the background completely/);
  assert.match(prompt, /Show the complete matching pair side by side, laid flat and fully extended/);
  assert.match(prompt, /CLOSED TOE — HIGHEST PRIORITY: every sock must end in a closed, rounded toe box made of the same sock fabric\./);
  assert.match(prompt, /Do not draw an open toe, a hole, split or separated toes, or a foot, toes, skin or leg shape inside or showing at the toe end\./);
  assert.match(prompt, /If Image 1 shows the toe end open, worn, or with bare toes or a foot inside, do not copy that: reconstruct the unseen closed toe end/);
  assert.match(prompt, /The toe end must be one smooth rounded fabric pouch with the toes wrapped together: do not draw individual toe outlines, separated toe bumps or toe shapes showing through the fabric\./);
  assert.match(prompt, /No text, no logo, no watermark, no props, no extra items, no people, no feet, no toes, no legs, no skin\./);
  assert.match(prompt, /These are ankle-length socks/);
  assert.doesNotMatch(prompt, /flat-laid or naturally standing upright/);
});

test('sock product prompt maps length from attributes and subcategory defaults', () => {
  assert.match(buildGarmentPrompt('no-show-socks'), /low-cut no-show socks/);
  assert.match(buildGarmentPrompt('crew-socks'), /mid-calf socks/);
  assert.match(buildGarmentPrompt('slouch-socks'), /mid-calf socks/);
  assert.match(buildGarmentPrompt('knee-high-socks'), /knee-high socks/);
  assert.match(buildGarmentPrompt('over-knee-socks'), /over-the-knee socks/);
  assert.match(buildGarmentPrompt('fishnet-stockings'), /over-the-knee socks/);

  const tights = buildGarmentPrompt('tights', '肉色');
  assert.match(tights, /single pair of tights laid flat and fully extended/);
  assert.match(tights, /full-length tights \(pantyhose\): one waistband, two full legs and closed toes/);

  // 显式筒长优先；连裤袜细分即使旧数据残留短袜筒长也仍按连裤袜生成。
  const knee = buildGarmentPrompt('socks', undefined, { sockLength: 'knee' });
  assert.match(knee, /knee-high socks/);
  assert.doesNotMatch(knee, /ankle-length socks/);
  const staleTights = buildGarmentPrompt('tights', undefined, { sockLength: 'ankle' });
  assert.match(staleTights, /full-length tights \(pantyhose\)/);
  assert.doesNotMatch(staleTights, /ankle-length socks/);
});

test('sheer and fishnet sock product prompts keep their material and close the toe', () => {
  const fishnet = buildGarmentPrompt('fishnet-stockings', '黑色', { sockSheerness: 'opaque', sockStyle: 'fishnet' });
  assert.match(fishnet, /Keep the open diamond mesh texture exactly as shown: the mesh continues over the toes and closes at the toe tip\./);
  assert.match(fishnet, /Do not replace the mesh with solid or opaque fabric\./);

  const sheer = buildGarmentPrompt('tights', '肉色', { sockLength: 'waist', sockSheerness: 'sheer', sockStyle: 'plain' });
  assert.match(sheer, /Keep the sheer, translucent fabric as shown: it continues over the toes and closes at the toe tip\./);
  assert.match(sheer, /Do not draw it as opaque or solid\./);
});

test('sock detail photos ignore feet and skin like the main reference', () => {
  const prompt = buildGarmentPrompt('socks', '白色', undefined, 1);
  assert.match(prompt, /Image 2 is a close-up detail photo of the same socks\./);
  assert.match(prompt, /Do not copy the background, feet, toes, skin, legs, hands, footwear or props from the detail photo\./);
});

test('special garment dispatch still routes wigs and costumes', () => {
  assert.match(buildGarmentPrompt('wig', '黑色'), /Extract only the wig from Image 1/);
  assert.match(buildGarmentPrompt('costume', '红色'), /Extract the complete look from Image 1/);
  assert.match(
    buildGarmentPrompt('costume', '红色', undefined, 0, { legsBare: true }),
    /There is no legwear in this look — do not add any socks, stockings or tights\./,
  );
});