import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppConfig } from '../src/config.ts';
import type { TestCase } from '../src/types.ts';
import {
  buildShapeEditRequest,
  buildShapeRepairPrompt,
  checkGeneratedShape,
  checkGeneratedShapes,
  estimateShapeReviewCostCny,
  targetShapeFields,
  type ShapeTarget,
} from '../src/shape-check.ts';

function makeConfig(visionModel?: string): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'gemini',
      unitCostCny: 0.05,
      visionModel,
      shapeCheck: true,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 10,
    pollTimeoutMs: 1000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

const TARGETS: ShapeTarget[] = [
  { field: 'fit', value: 'loose' },
  { field: 'hemLandmark', value: 'knee' },
  { field: 'sleeveLength', value: 'long' },
];

function observation(fields: Record<string, { visible: boolean; value: string | null }>) {
  return {
    status: 'succeeded' as const,
    totalLatencyMs: 1,
    content: JSON.stringify({ fields }),
  };
}

test('targetShapeFields keeps only visible shape fields applicable to the category', () => {
  const top = targetShapeFields(['tops'], {
    fit: 'loose',
    hemLandmark: 'knee',
    sleeveLength: 'long',
    layer: 2,
    occluded: true,
    visibleParts: ['hem'],
    drape: 'fluid',
  });
  assert.deepEqual(top.map((target) => target.field), ['fit', 'hemLandmark', 'sleeveLength', 'drape']);

  // 下装没有袖长，也不看 shoe 等无关字段。
  const bottom = targetShapeFields(['bottoms'], { sleeveLength: 'long', hemLandmark: 'ankle' });
  assert.deepEqual(bottom.map((target) => target.field), ['hemLandmark']);

  assert.deepEqual(targetShapeFields(['shoes'], { fit: 'loose' }), []);
  // 鞋只看鞋跟高度和靴筒高度，服装字段不参与。
  assert.deepEqual(targetShapeFields(['shoes'], {
    heelHeight: 'high',
    bootShaftHeight: 'knee',
    fit: 'loose',
    hemLandmark: 'ankle',
  }), [
    { field: 'heelHeight', value: 'high' },
    { field: 'bootShaftHeight', value: 'knee' },
  ]);
  assert.deepEqual(targetShapeFields(['tops'], undefined), []);
});

test('shape check passes when every observable field matches the target', async () => {
  const result = await checkGeneratedShape({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    targets: TARGETS,
    config: makeConfig('vision-1'),
    execute: async () =>
      observation({
        fit: { visible: true, value: 'loose' },
        hemLandmark: { visible: true, value: 'knee' },
        sleeveLength: { visible: true, value: 'long' },
      }),
  });
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.mismatches, []);
  assert.deepEqual(result.checkedFields, ['fit', 'hemLandmark', 'sleeveLength']);
});

test('shape check reports mismatches in code instead of trusting the model verdict', async () => {
  const result = await checkGeneratedShape({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    targets: TARGETS,
    config: makeConfig('vision-1'),
    execute: async () =>
      observation({
        fit: { visible: true, value: 'loose' },
        hemLandmark: { visible: true, value: 'hip' },
        sleeveLength: { visible: true, value: 'elbow' },
      }),
  });
  assert.equal(result.status, 'mismatch');
  assert.deepEqual(
    result.mismatches.map((mismatch) => [mismatch.field, mismatch.expected, mismatch.observed]),
    [
      ['hemLandmark', 'knee', 'hip'],
      ['sleeveLength', 'long', 'elbow'],
    ],
  );
});

test('shape check treats hidden, invalid and unreadable fields as unverifiable rather than mismatches', async () => {
  const hidden = await checkGeneratedShape({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    targets: TARGETS,
    config: makeConfig('vision-1'),
    execute: async () =>
      observation({
        fit: { visible: true, value: 'loose' },
        hemLandmark: { visible: false, value: null },
        sleeveLength: { visible: true, value: 'long sleeves reaching down the arm' },
      }),
  });
  assert.equal(hidden.status, 'pass');
  assert.deepEqual(hidden.checkedFields, ['fit']);
  assert.deepEqual(hidden.unverifiableFields, ['hemLandmark', 'sleeveLength']);

  const allHidden = await checkGeneratedShape({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    targets: TARGETS,
    config: makeConfig('vision-1'),
    execute: async () => ({
      status: 'succeeded',
      totalLatencyMs: 1,
      content: JSON.stringify({
        fields: {
          fit: { visible: false, value: null },
          hemLandmark: { visible: false, value: null },
          sleeveLength: { visible: false, value: null },
        },
      }),
    }),
  });
  assert.equal(allHidden.status, 'unverifiable');
});

test('shape check is skipped when no vision model is configured or the call fails', async () => {
  let called = false;
  const noVision = await checkGeneratedShape({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    targets: TARGETS,
    config: makeConfig(undefined),
    execute: async () => {
      called = true;
      return observation({});
    },
  });
  assert.equal(noVision.status, 'unverifiable');
  assert.equal(noVision.reason, 'vision-not-configured');
  assert.equal(called, false);

  const failed = await checkGeneratedShape({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    targets: TARGETS,
    config: makeConfig('vision-1'),
    execute: async () => ({ status: 'failed', totalLatencyMs: 1, error: 'boom' }),
  });
  assert.equal(failed.status, 'unverifiable');
  assert.match(failed.reason ?? '', /vision request failed/);
});

test('repair prompt names only the mismatched fields with concrete target geometry', () => {
  const prompt = buildShapeRepairPrompt({
    mismatches: [{ field: 'sleeveLength', expected: 'long', observed: 'elbow', label: 'beige knitwear' }],
    blueprintImageNo: 2,
  });
  assert.match(prompt, /Repair only the garment silhouette mismatches listed below in Image 1/);
  assert.match(prompt, /Keep everything else in Image 1 exactly the same/);
  assert.match(prompt, /natural wrinkles and folds/);
  assert.match(prompt, /beige knitwear, Sleeve length: currently elbow-length sleeves; it must be long sleeves/);
  assert.match(prompt, /It has long sleeves reaching down the arm/);
  assert.match(prompt, /Image 2 is the shape blueprint/);
  assert.match(prompt, /outline-only line diagram/);
  assert.match(prompt, /never copy its flat outline-only look, the body diagram, guide lines, panel letters or any text/);
});

test('repair request sends the result image first and the blueprint second, never an old garment photo', () => {
  const result = { bytes: Buffer.from([1, 2, 3]), mime: 'image/jpeg' };
  const blueprint = { bytes: Buffer.from([9, 9]), mime: 'image/png' };
  const config = makeConfig('vision-1');
  const body = buildShapeEditRequest('repair prompt', [result, blueprint], config.relay, {
    aspectRatio: '2:3',
    resolution: '2K',
  });
  const parts = (body.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.equal(parts.length, 3);
  assert.deepEqual(parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'AQID' } });
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: 'CQk=' } });
  assert.deepEqual(parts[2], { text: 'repair prompt' });
});

test('reviewShape aggregates per-garment checks and repairs once with result + blueprint only', async () => {
  const { reviewShape } = await import('../src/shape-check.ts');
  const sharp = (await import('sharp')).default;
  const generated = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#445566' } }).jpeg().toBuffer();
  const repaired = await sharp({ create: { width: 24, height: 36, channels: 3, background: '#774444' } }).jpeg().toBuffer();
  const repairBodies: Array<Record<string, unknown>> = [];
  let visionCalls = 0;
  const outcome = await reviewShape({
    image: generated,
    checks: [
      { garmentLabel: 'beige top', targets: [{ field: 'sleeveLength', value: 'long' }] },
      { garmentLabel: 'navy skirt', targets: [{ field: 'hemLandmark', value: 'ankle' }] },
    ],
    config: makeConfig('vision-1'),
    blueprint: { bytes: Buffer.from([9, 9]), mime: 'image/png' },
    aspectRatio: '2:3',
    resolution: '2K',
    visionExecute: async (_config, body) => {
      visionCalls += 1;
      const prompt = JSON.stringify(body);
      assert.match(prompt, /G1 \(beige top\)/);
      assert.match(prompt, /G2 \(navy skirt\)/);
      return {
        status: 'succeeded',
        totalLatencyMs: 1,
        content: JSON.stringify({
          garments: {
            G1: { fields: { sleeveLength: { visible: true, value: 'elbow' } } },
            G2: { fields: { hemLandmark: { visible: true, value: 'ankle' } } },
          },
        }),
      };
    },
    repairExecute: async (_config, body) => {
      repairBodies.push(body);
      return {
        status: 'succeeded',
        providerTaskId: 'repair-1',
        resultUrl: `data:image/jpeg;base64,${repaired.toString('base64')}`,
        totalLatencyMs: 10,
      };
    },
  });

  assert.equal(visionCalls, 1);
  assert.equal(outcome.repaired, true);
  assert.equal(outcome.check?.status, 'mismatch');
  assert.deepEqual(outcome.check?.mismatches.map((m) => [m.label, m.field]), [['beige top', 'sleeveLength']]);
  assert.equal(outcome.repair?.status, 'succeeded');
  assert.deepEqual(outcome.repair?.fields, ['sleeveLength']);
  assert.ok(outcome.image && outcome.image.length > 0);
  assert.equal(repairBodies.length, 1);
  const parts = ((repairBodies[0]!.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
  assert.equal(parts.length, 3, 'result image + one blueprint sheet + text prompt');
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: 'CQk=' } });
  assert.match(parts[2]!.text as string, /beige top, Sleeve length: currently elbow-length sleeves; it must be long sleeves/);
});

test('batch shape check sends one vision request for all garments', async () => {
  let calls = 0;
  const result = await checkGeneratedShapes({
    image: Buffer.from([1, 2, 3]),
    mime: 'image/jpeg',
    checks: [
      { garmentLabel: 'beige top', targets: [{ field: 'sleeveLength', value: 'long' }] },
      { garmentLabel: 'navy skirt', targets: [{ field: 'hemLandmark', value: 'ankle' }] },
      { garmentLabel: 'grey blazer', targets: [{ field: 'fit', value: 'loose' }] },
    ],
    config: makeConfig('vision-1'),
    execute: async (_config, body) => {
      calls += 1;
      const text = JSON.stringify(body);
      assert.match(text, /G1 \(beige top\): sleeveLength: one of/);
      assert.match(text, /G2 \(navy skirt\): hemLandmark: one of/);
      assert.match(text, /G3 \(grey blazer\): fit: one of/);
      assert.match(text, /Include every listed key in the response/);
      return {
        status: 'succeeded',
        totalLatencyMs: 1,
        content: JSON.stringify({
          garments: {
            G1: { fields: { sleeveLength: { visible: true, value: 'long' } } },
            G2: { fields: { hemLandmark: { visible: true, value: 'ankle' } } },
            // G3 缺失：只把它的字段记为看不清，不影响其它件。
          },
        }),
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.checkedFields, ['sleeveLength', 'hemLandmark']);
  assert.deepEqual(result.unverifiableFields, ['fit']);
  assert.deepEqual(result.mismatches, []);
});

test('batch shape check reports mismatches with garment labels and fails closed on invalid JSON', async () => {
  const mismatch = await checkGeneratedShapes({
    image: Buffer.from([1, 2, 3]),
    checks: [
      { garmentLabel: 'beige top', targets: [{ field: 'fit', value: 'loose' }] },
      { garmentLabel: 'navy skirt', targets: [{ field: 'hemLandmark', value: 'ankle' }] },
    ],
    config: makeConfig('vision-1'),
    execute: async () => ({
      status: 'succeeded',
      totalLatencyMs: 1,
      content: JSON.stringify({
        garments: {
          G1: { fields: { fit: { visible: true, value: 'slim' } } },
          G2: { fields: { hemLandmark: { visible: true, value: 'knee' } } },
        },
      }),
    }),
  });
  assert.equal(mismatch.status, 'mismatch');
  assert.deepEqual(
    mismatch.mismatches.map((item) => [item.label, item.field, item.expected, item.observed]),
    [
      ['beige top', 'fit', 'loose', 'slim'],
      ['navy skirt', 'hemLandmark', 'ankle', 'knee'],
    ],
  );

  const invalid = await checkGeneratedShapes({
    image: Buffer.from([1, 2, 3]),
    checks: [{ garmentLabel: 'beige top', targets: [{ field: 'fit', value: 'loose' }] }],
    config: makeConfig('vision-1'),
    execute: async () => ({ status: 'succeeded', totalLatencyMs: 1, content: 'not json' }),
  });
  assert.equal(invalid.status, 'unverifiable');
  assert.match(invalid.reason ?? '', /invalid JSON/);
});

test('reviewShape does not repair when the merged vision check fails', async () => {
  const { reviewShape } = await import('../src/shape-check.ts');
  let repairs = 0;
  const outcome = await reviewShape({
    image: Buffer.from([1, 2, 3]),
    checks: [
      { garmentLabel: 'beige top', targets: [{ field: 'fit', value: 'loose' }] },
      { garmentLabel: 'navy skirt', targets: [{ field: 'hemLandmark', value: 'ankle' }] },
    ],
    config: makeConfig('vision-1'),
    blueprint: { bytes: Buffer.from([9, 9]), mime: 'image/png' },
    aspectRatio: '2:3',
    resolution: '2K',
    visionExecute: async () => ({ status: 'succeeded', totalLatencyMs: 1, content: 'not json' }),
    repairExecute: async () => {
      repairs += 1;
      return { status: 'failed', totalLatencyMs: 1 };
    },
  });
  assert.equal(repairs, 0);
  assert.equal(outcome.repaired, false);
  assert.equal(outcome.check?.status, 'unverifiable');
});

test('reviewShape records nothing when no vision model is configured', async () => {
  const { reviewShape } = await import('../src/shape-check.ts');
  const outcome = await reviewShape({
    image: Buffer.from([1, 2, 3]),
    checks: [{ garmentLabel: 'beige top', targets: [{ field: 'fit', value: 'loose' }] }],
    config: makeConfig(undefined),
    aspectRatio: '2:3',
    resolution: '2K',
  });
  assert.equal(outcome.repaired, false);
  assert.equal(outcome.check, undefined);
});

test('targetShapeFields includes hem shape and slit structure for dresses and bottoms', () => {
  const dress = targetShapeFields(['dresses'], {
    hemShape: 'high-low',
    hemLandmark: 'upper-thigh',
    backHemLandmark: 'ankle',
    slit: 'both-sides',
    slitLandmark: 'upper-thigh',
  });
  assert.deepEqual(
    dress.map((target) => target.field).sort(),
    ['backHemLandmark', 'hemLandmark', 'hemShape', 'slit', 'slitLandmark'].sort(),
  );
  const bottom = targetShapeFields(['bottoms'], { slit: 'side', slitLandmark: 'knee' });
  assert.deepEqual(bottom, [
    { field: 'slit', value: 'side' },
    { field: 'slitLandmark', value: 'knee' },
  ]);
});

test('shape repair instructions explain dependent back-hem and slit-landmark fields', () => {
  const prompt = buildShapeRepairPrompt({
    mismatches: [
      { field: 'backHemLandmark', expected: 'ankle', observed: 'knee' },
      { field: 'slitLandmark', expected: 'upper-thigh', observed: 'knee' },
    ],
  });
  assert.match(prompt, /back panel.*ankle/i);
  assert.match(prompt, /open slit.*upper thigh/i);
});

test('estimateShapeReviewCostCny counts vision check plus at most one repair only when check would run', () => {
  const garment = (withAttributes: boolean) => ({
    asset: { url: 'https://example.com/top.jpg' },
    categories: ['tops' as const],
    ...(withAttributes ? { garmentAttributes: { fit: 'loose' as const } } : {}),
  });
  const testCase = { garmentImages: [garment(true)] } as Pick<TestCase, 'garmentImages'>;

  // 默认配置没有 visionModel：不会核对，不额外计费。
  assert.equal(estimateShapeReviewCostCny(testCase, makeConfig(undefined)), 0);
  // 关闭开关：不计费。
  const disabled = makeConfig('vision-1');
  disabled.relay.shapeCheck = false;
  assert.equal(estimateShapeReviewCostCny(testCase, disabled), 0);
  // 没有属性锚点或蓝图：没有可核对目标，不计费。
  assert.equal(
    estimateShapeReviewCostCny({ garmentImages: [garment(false)] }, makeConfig('vision-1')),
    0,
  );
  const noKey = makeConfig('vision-1');
  delete noKey.relay.apiKey;
  assert.equal(estimateShapeReviewCostCny(testCase, noKey), 0);

  // 开启核对且有目标：1 次视觉 + 1 次修补（最坏情况）。
  assert.equal(estimateShapeReviewCostCny(testCase, makeConfig('vision-1')), 0.05 + 0.05);
  const custom = makeConfig('vision-1');
  custom.relay.visionUnitCostCny = 0.12;
  custom.relay.unitCostCny = 0.3;
  assert.ok(Math.abs(estimateShapeReviewCostCny(testCase, custom) - 0.42) < 1e-9);
});
