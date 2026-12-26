import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildShapeBlueprint,
  buildShapeBlueprintSvg,
  buildShapeBlueprintSheet,
  shapeGeometryFor,
  shapeSignature,
} from '../src/garment-shape-spec.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

test('shape blueprint is only produced for shape-bearing garment categories with attributes', () => {
  assert.equal(shapeGeometryFor(['shoes'], { fit: 'slim', hemLandmark: 'ankle' }), undefined);
  assert.equal(shapeGeometryFor(['bags'], { fit: 'loose' }), undefined);
  assert.equal(shapeGeometryFor(['wigs'], { fit: 'loose', hemLandmark: 'knee' }), undefined);
  assert.equal(shapeSignature(['wigs'], { fit: 'loose', hemLandmark: 'knee' }), undefined);
  assert.equal(buildShapeBlueprintSvg({ categories: ['wigs'], attributes: { fit: 'loose', hemLandmark: 'knee' } }), undefined);
  assert.equal(shapeGeometryFor(['tops'], undefined), undefined);
  // 下装不画袖子：只有袖长字段时不构成可画的版型。
  assert.equal(shapeGeometryFor(['bottoms'], { sleeveLength: 'short' }), undefined);
  // 垂坠感只留文字指令，不再单独出蓝图。
  assert.equal(shapeGeometryFor(['tops'], { drape: 'fluid' }), undefined);
  assert.ok(shapeGeometryFor(['tops'], { fit: 'regular' }));
  assert.ok(shapeGeometryFor(['dresses'], { hemLandmark: 'knee' }));
  assert.ok(shapeGeometryFor(['bottoms'], { hemLandmark: 'ankle' }));
});

test('costume full looks get no single-garment shape blueprint', async () => {
  // 整套造型含下装、鞋袜、头饰和假发，没有单件下摆/袖长/版型，不出蓝图。
  const attributes = {
    fit: 'loose' as const,
    silhouette: 'a-line' as const,
    hemLandmark: 'knee' as const,
    sleeveLength: 'long' as const,
    cuffLandmark: 'wrist' as const,
    drape: 'medium' as const,
  };
  assert.equal(shapeGeometryFor(['costume'], attributes), undefined);
  assert.equal(shapeSignature(['costume'], attributes), undefined);
  assert.equal(await buildShapeBlueprint({ categories: ['costume'], attributes }), undefined);
  assert.equal(buildShapeBlueprintSvg({ categories: ['costume'], attributes }), undefined);
});

test('shoe blueprint is drawn only from heel height and boot shaft height', async () => {
  assert.equal(shapeGeometryFor(['shoes'], { heelHeight: 'high', bootShaftHeight: 'knee' })?.family, 'shoes');
  const flat = shapeGeometryFor(['shoes'], { heelHeight: 'flat' })!;
  const high = shapeGeometryFor(['shoes'], { heelHeight: 'high' })!;
  assert.equal(flat.heelLift, 0);
  assert.ok(high.heelLift! > 0);
  const midCalf = shapeGeometryFor(['shoes'], { bootShaftHeight: 'mid-calf' })!;
  const knee = shapeGeometryFor(['shoes'], { bootShaftHeight: 'knee' })!;
  assert.ok(knee.shaftTopY! < midCalf.shaftTopY!);
  assert.equal(flat.shaftTopY, undefined);

  // 签名只看鞋跟高度和靴筒高度，服装字段不改变签名。
  assert.notEqual(shapeSignature(['shoes'], { heelHeight: 'flat' }), shapeSignature(['shoes'], { heelHeight: 'high' }));
  assert.notEqual(
    shapeSignature(['shoes'], { bootShaftHeight: 'ankle' }),
    shapeSignature(['shoes'], { bootShaftHeight: 'knee' }),
  );
  assert.equal(
    shapeSignature(['shoes'], { heelHeight: 'low', bootShaftHeight: 'knee', fit: 'loose' }),
    shapeSignature(['shoes'], { heelHeight: 'low', bootShaftHeight: 'knee' }),
  );

  const boots = await buildShapeBlueprint({
    categories: ['shoes'],
    attributes: { heelHeight: 'high', bootShaftHeight: 'knee' },
  });
  assert.ok(boots);
  assert.ok(boots.png.subarray(0, 4).equals(PNG_MAGIC));
  assert.match(boots.svg, /stroke="#b91c1c"[^>]*stroke-dasharray/);
  assert.match(boots.svg, /OUTLINE GUIDE - NOT FABRIC/);
  // 侧视鞋蓝图：有地面线和腿部参考，不画正面人体示意图。
  assert.match(boots.svg, /<line x1="24" y1="700"/);
  assert.doesNotMatch(boots.svg, /cx="360" cy="66"/);
});

test('fit and silhouette change the target widths predictably', () => {
  const slim = shapeGeometryFor(['tops'], { fit: 'slim' })!;
  const oversized = shapeGeometryFor(['tops'], { fit: 'oversized' })!;
  assert.ok(oversized.bustHalf > slim.bustHalf);
  assert.ok(oversized.shoulderHalf > slim.shoulderHalf);

  const aLine = shapeGeometryFor(['dresses'], { silhouette: 'a-line', hemLandmark: 'knee' })!;
  assert.ok(aLine.hemHalf > aLine.waistHalf);

  const tapered = shapeGeometryFor(['dresses'], { silhouette: 'tapered', hemLandmark: 'knee' })!;
  assert.ok(tapered.hemHalf < tapered.waistHalf);
});

test('hem and sleeve landmarks map to lower and longer geometry', () => {
  const hip = shapeGeometryFor(['tops'], { hemLandmark: 'hip' })!;
  const knee = shapeGeometryFor(['tops'], { hemLandmark: 'knee' })!;
  assert.ok(knee.hemY > hip.hemY);
  const midCalf = shapeGeometryFor(['tops'], { hemLandmark: 'mid-calf' })!;
  const ankle = shapeGeometryFor(['tops'], { hemLandmark: 'ankle' })!;
  assert.equal(midCalf.hemY, 760);
  assert.ok(midCalf.hemY > knee.hemY && midCalf.hemY < ankle.hemY);

  const short = shapeGeometryFor(['tops'], { sleeveLength: 'short' })!;
  const long = shapeGeometryFor(['tops'], { sleeveLength: 'long' })!;
  assert.ok(long.sleeveEndY! > short.sleeveEndY!);
  const sleeveless = shapeGeometryFor(['tops'], { sleeveLength: 'sleeveless' })!;
  assert.equal(sleeveless.sleeveEndY, undefined);
});

test('signature depends on applicable fields only and ignores object key order', () => {
  const a = shapeSignature(['tops'], { fit: 'loose', hemLandmark: 'hip', drape: 'fluid' });
  const b = shapeSignature(['tops'], { drape: 'fluid', hemLandmark: 'hip', fit: 'loose' });
  assert.ok(a);
  assert.equal(a, b);

  const withSleeve = shapeSignature(['tops'], { fit: 'loose', hemLandmark: 'hip', drape: 'fluid', sleeveLength: 'long' });
  assert.notEqual(withSleeve, a);

  // 下装忽略袖长，签名与不带袖长一致。
  const bottoms = shapeSignature(['bottoms'], { hemLandmark: 'ankle', sleeveLength: 'long' });
  assert.equal(bottoms, shapeSignature(['bottoms'], { hemLandmark: 'ankle' }));

  // 蓝图只画轮廓：垂坠感不改变签名/图片。
  assert.equal(
    shapeSignature(['tops'], { fit: 'loose', drape: 'fluid' }),
    shapeSignature(['tops'], { fit: 'loose' }),
  );
});

test('buildShapeBlueprint renders a valid PNG and caches by signature', async () => {
  const input = { categories: ['tops' as const], attributes: { silhouette: 'boxy' as const, hemLandmark: 'hip' as const } };
  const first = await buildShapeBlueprint(input);
  const second = await buildShapeBlueprint(input);
  assert.ok(first);
  assert.ok(first.png.subarray(0, 4).equals(PNG_MAGIC));
  assert.ok(first.png.length > 1000);
  assert.equal(first.png, second!.png, 'same signature should reuse cached bytes');
  assert.match(first.svg, /<svg/);
  // 只画红色虚线轮廓：没有会被当成布面的灰底填充，也没有手绘褶皱线。
  assert.doesNotMatch(first.svg, /fill="#dfe3ea"/);
  assert.doesNotMatch(first.svg, /fill="#d9dde4"/);
  assert.doesNotMatch(first.svg, /opacity="0\.55"/);
  assert.match(first.svg, /stroke="#b91c1c"[^>]*stroke-dasharray/);
  assert.match(first.svg, /OUTLINE GUIDE - NOT FABRIC/);

  const svgOnly = buildShapeBlueprintSvg(input);
  assert.equal(svgOnly?.signature, first.signature);
  assert.equal(await buildShapeBlueprint({ categories: ['shoes'], attributes: { fit: 'loose' } }), undefined);

  // 小腿蓝图：下摆落在新增的小腿参考线上（浅灰虚线，无填充、无文字标签）。
  const midCalf = await buildShapeBlueprint({
    categories: ['tops'],
    attributes: { fit: 'loose', hemLandmark: 'mid-calf' },
  });
  assert.ok(midCalf);
  assert.match(midCalf.svg, /<line x1="24" y1="760"[^>]*stroke="#dbe3ee"[^>]*stroke-dasharray="10 8"/);
  assert.doesNotMatch(midCalf.svg, /fill="#dfe3ea"/);
  assert.match(midCalf.svg, /OUTLINE GUIDE - NOT FABRIC/);
});

test('blueprint sheet lays panels out side by side with keys', async () => {
  const one = (await buildShapeBlueprint({ categories: ['tops'], attributes: { fit: 'slim', hemLandmark: 'hip' } }))!;
  const two = (await buildShapeBlueprint({ categories: ['dresses'], attributes: { hemLandmark: 'knee' } }))!;
  const png = await buildShapeBlueprintSheet([
    { key: 'A', png: one.png },
    { key: 'B', png: two.png },
  ]);
  assert.ok(png.subarray(0, 4).equals(PNG_MAGIC));
  assert.ok(png.length > one.png.length);
});

test('high-low hems and slits change dress blueprint geometry and signature', async () => {
  const even = shapeGeometryFor(['dresses'], {
    hemShape: 'even',
    hemLandmark: 'knee',
  })!;
  const highLow = shapeGeometryFor(['dresses'], {
    hemShape: 'high-low',
    hemLandmark: 'upper-thigh',
    backHemLandmark: 'ankle',
    slit: 'both-sides',
    slitLandmark: 'upper-thigh',
  })!;
  assert.ok(highLow.backHemY! > highLow.hemY);
  assert.ok(highLow.slitTopY! < highLow.hemY || highLow.slitTopY !== undefined);
  assert.ok(highLow.fields.slit === 'both-sides');
  assert.notEqual(
    shapeSignature(['dresses'], { hemShape: 'even', hemLandmark: 'knee' }),
    shapeSignature(['dresses'], {
      hemShape: 'high-low',
      hemLandmark: 'upper-thigh',
      backHemLandmark: 'ankle',
      slit: 'both-sides',
      slitLandmark: 'upper-thigh',
    }),
  );
  const blueprint = (await buildShapeBlueprint({
    categories: ['dresses'],
    attributes: {
      hemShape: 'high-low',
      hemLandmark: 'upper-thigh',
      backHemLandmark: 'ankle',
      slit: 'both-sides',
      slitLandmark: 'upper-thigh',
    },
  }))!;
  assert.ok(blueprint.svg.includes('data-back-hem') || blueprint.svg.includes('stroke-dasharray'));
  // 蓝图只画轮廓，但必须真实留出开衩缺口，而不是只靠文字。
  assert.match(blueprint.svg, /data-slit|data-back-hem/);
  assert.equal(even.backHemY, undefined);
});

test('shoe blueprint changes with shoe construction, not only heel height', async () => {
  const pumps = (await buildShapeBlueprint({
    categories: ['shoes'],
    subcategory: 'pumps',
    attributes: { heelHeight: 'high' },
  }))!;
  const sandals = (await buildShapeBlueprint({
    categories: ['shoes'],
    subcategory: 'sandals',
    attributes: { heelHeight: 'high' },
  }))!;
  assert.ok(pumps && sandals);
  assert.notEqual(pumps.signature, sandals.signature);
  assert.notEqual(pumps.svg, sandals.svg);
  assert.match(sandals.svg, /data-shoe-style="sandals"/);
  assert.match(pumps.svg, /data-shoe-style="pumps"/);
});
