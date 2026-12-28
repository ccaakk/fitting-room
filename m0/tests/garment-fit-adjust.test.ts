import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applicableFitAdjustmentFields,
  applyFitAdjustment,
  describeFitAdjustmentLabelZh,
  describeFitAdjustmentOverrideEn,
  isValidFitAdjustment,
  normalizeFitAdjustment,
} from '../src/garment-fit-adjust.ts';

test('fit adjustment applicability is limited to tops, outerwear, bottoms and dresses', () => {
  assert.deepEqual(applicableFitAdjustmentFields('tops'), ['fit', 'length', 'sleeve']);
  assert.deepEqual(applicableFitAdjustmentFields('outwear'), ['fit', 'length', 'sleeve']);
  assert.deepEqual(applicableFitAdjustmentFields('dresses'), ['fit', 'length', 'sleeve']);
  assert.deepEqual(applicableFitAdjustmentFields('bottoms'), ['fit', 'length']);
  assert.deepEqual(applicableFitAdjustmentFields('tops_and_bottoms'), []);
  assert.deepEqual(applicableFitAdjustmentFields('costume'), []);
  assert.deepEqual(applicableFitAdjustmentFields('shoes'), []);
  assert.deepEqual(applicableFitAdjustmentFields('socks'), []);
});

test('validation accepts bounded integer deltas and rejects empty or out-of-range input', () => {
  assert.equal(isValidFitAdjustment({ fit: 1 }), true);
  assert.equal(isValidFitAdjustment({ fit: -2, length: 1, sleeve: -1 }), true);
  assert.equal(isValidFitAdjustment({ fit: 0 }), false);
  assert.equal(isValidFitAdjustment({}), false);
  assert.equal(isValidFitAdjustment({ fit: 3 }), false);
  assert.equal(isValidFitAdjustment({ length: 2 }), false);
  assert.equal(isValidFitAdjustment({ sleeve: 1.5 }), false);
  assert.equal(isValidFitAdjustment({ fit: '1' }), false);
  assert.equal(isValidFitAdjustment({ other: 1 }), false);
  assert.equal(normalizeFitAdjustment({ fit: 0, length: 0 }), undefined);
  assert.deepEqual(normalizeFitAdjustment({ fit: 0, sleeve: -1 }), { sleeve: -1 });
});

test('anchored adjustments step fit, drop conflicting silhouette, and leave the input untouched', () => {
  const original = { fit: 'regular' as const, silhouette: 'fitted' as const, drape: 'structured' as const };
  const result = applyFitAdjustment(original, 'tops', { fit: 1 });
  assert.deepEqual(result.unanchored, {});
  assert.equal(result.attributes?.fit, 'loose');
  assert.equal(result.attributes?.silhouette, undefined);
  assert.equal(result.attributes?.drape, 'structured');
  assert.equal(original.fit, 'regular');
  assert.equal(original.silhouette, 'fitted');

  const cutPreserved = applyFitAdjustment({ fit: 'regular', silhouette: 'a-line' }, 'dresses', { fit: -1 });
  assert.equal(cutPreserved.attributes?.fit, 'slim');
  assert.equal(cutPreserved.attributes?.silhouette, 'a-line');

  const clamped = applyFitAdjustment({ fit: 'slim' }, 'tops', { fit: -1 });
  assert.equal(clamped.attributes?.fit, 'slim');
});

test('length adjustment steps the hem, moves high-low back hem, and drops slit landmark above the new hem', () => {
  const longer = applyFitAdjustment(
    { hemLandmark: 'upper-thigh', hemShape: 'high-low', backHemLandmark: 'knee', slitLandmark: 'upper-thigh' },
    'dresses',
    { length: 1 },
  );
  assert.equal(longer.attributes?.hemLandmark, 'knee');
  assert.equal(longer.attributes?.backHemLandmark, 'mid-calf');
  assert.equal(longer.attributes?.slitLandmark, 'upper-thigh');

  // 下摆抬到开衩上端或更高时开衩就落在裙摆外了，去掉开衩落点。
  const cutAboveSlit = applyFitAdjustment(
    { hemLandmark: 'knee', slit: 'side', slitLandmark: 'knee' },
    'dresses',
    { length: -1 },
  );
  assert.equal(cutAboveSlit.attributes?.hemLandmark, 'upper-thigh');
  assert.equal(cutAboveSlit.attributes?.slitLandmark, undefined);

  const shorter = applyFitAdjustment(
    { hemLandmark: 'knee', slit: 'side', slitLandmark: 'knee' },
    'dresses',
    { length: -1 },
  );
  assert.equal(shorter.attributes?.hemLandmark, 'upper-thigh');
  assert.equal(shorter.attributes?.slit, 'side');
  assert.equal(shorter.attributes?.slitLandmark, undefined);

  const floorClamp = applyFitAdjustment({ hemLandmark: 'floor' }, 'bottoms', { length: 1 });
  assert.equal(floorClamp.attributes?.hemLandmark, 'floor');
});

test('sleeve adjustment steps sleeve length and drops cuff landmark; sleeveless is a no-op', () => {
  const shorter = applyFitAdjustment({ sleeveLength: 'long', cuffLandmark: 'wrist' }, 'tops', { sleeve: -1 });
  assert.equal(shorter.attributes?.sleeveLength, 'three-quarter');
  assert.equal(shorter.attributes?.cuffLandmark, undefined);

  const sleeveless = applyFitAdjustment({ sleeveLength: 'sleeveless' }, 'dresses', { sleeve: 1 });
  assert.equal(sleeveless.attributes?.sleeveLength, 'sleeveless');
  assert.deepEqual(sleeveless.unanchored, {});
});

test('fields without stored attributes become unanchored relative overrides instead of guessed defaults', () => {
  const result = applyFitAdjustment(undefined, 'tops', { fit: 1, length: -1, sleeve: 1 });
  assert.equal(result.attributes, undefined);
  assert.deepEqual(result.unanchored, { fit: 1, length: -1, sleeve: 1 });

  // 锚点字段留在属性里，缺失字段才进相对指令。
  const mixed = applyFitAdjustment({ fit: 'regular' }, 'tops', { fit: 1, length: 1 });
  assert.equal(mixed.attributes?.fit, 'loose');
  assert.deepEqual(mixed.unanchored, { length: 1 });
});

test('Chinese labels and English overrides describe every requested axis', () => {
  assert.equal(describeFitAdjustmentLabelZh({ fit: 1, length: -1, sleeve: 1 }), '更宽松、下摆缩短、袖长加长');
  assert.equal(describeFitAdjustmentLabelZh({ fit: -2 }), '更修身（两档）');
  assert.equal(describeFitAdjustmentLabelZh({}), '');
  const english = describeFitAdjustmentOverrideEn({ fit: 1, length: 1, sleeve: -1 });
  assert.match(english, /intentional fit adjustment requested by the user/);
  assert.match(english, /one step looser/);
  assert.match(english, /hem one body-landmark step longer/);
  assert.match(english, /sleeves one step shorter/);
  assert.match(english, /Keep the same color, pattern, fabric and design details/);
  assert.equal(describeFitAdjustmentOverrideEn({ fit: 0 }), '');
});
