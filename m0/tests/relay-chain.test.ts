import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { planCase, planTryonChain } from '../src/plan.ts';
import { executeTryonChain } from '../src/relay-chain.ts';
import { AssetUrlResolver, executeRelayStage, relayStageActualCostCny } from '../src/runner.ts';
import type { RunRecorder } from '../src/run-store.ts';
import type { RunRecord, TestCase } from '../src/types.ts';

function makeConfig(): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

function makeSplitCase(): TestCase {
  const blueprint = { fit: 'regular' as const };
  const garment = (index: number, withBlueprint: boolean) => ({
    asset: { url: `https://example.com/garment-${index}.jpg` },
    categories: ['tops' as const],
    label: `garment-${index}`,
    detail: `garment ${index}`,
    ...(withBlueprint ? { garmentAttributes: blueprint } : {}),
  });
  return {
    id: 'chain-test',
    provider: 'relay',
    mode: 'outfit',
    person: { url: 'https://example.com/person.jpg' },
    personId: 'model-1',
    personName: 'Model',
    identityReference: { url: 'https://example.com/identity.jpg' },
    garmentImages: [
      ...Array.from({ length: 6 }, (_, index) => garment(index, true)),
      ...Array.from({ length: 3 }, (_, index) => garment(index + 6, false)),
    ],
    options: { relayAspectRatio: '2:3', relayResolution: '2K' },
    notes: 'chain notes',
  };
}

function makeRecorder(): { recorder: RunRecorder; reservations: unknown[]; settled: RunRecord[] } {
  const reservations: unknown[] = [];
  const settled: RunRecord[] = [];
  return {
    reservations,
    settled,
    recorder: {
      reserve: (input) => { reservations.push(input); },
      settle: (record) => { settled.push(record as RunRecord); },
    },
  };
}

function approx(actual: number | undefined, expected: number): void {
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} != ~${expected}`);
}

test('multi-stage chain keeps intermediate images in memory and settles one combined record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-chain-'));
  const { recorder, reservations, settled } = makeRecorder();
  const chain = planTryonChain(makeSplitCase(), {}, makeConfig());
  assert.equal(chain.split, true);
  assert.equal(chain.stages.length, 2);

  const calls: Array<{ base?: Buffer; artifactDir?: string; continuation?: unknown }> = [];
  const progress: Array<[number, number]> = [];
  const stageImages = [Buffer.from('stage-one'), Buffer.from('stage-two')];

  try {
    const record = await executeTryonChain(chain, makeConfig(), {
      runsDir: dir,
      recorder,
      onProgress: (current, total) => progress.push([current, total]),
      executeStage: async (input) => {
        const index = calls.length;
        calls.push({
          base: input.baseImage?.bytes,
          artifactDir: input.artifactDir,
          continuation: input.continuation,
        });
        return {
          status: 'succeeded',
          image: { bytes: stageImages[index]!, mime: 'image/jpeg' },
          estimatedCostCny: 0.05,
          actualCostCny: 0.04,
          durationMs: 100,
          providerTaskId: `task-${index + 1}`,
          blueprintUsed: true,
        };
      },
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.base, undefined);
    assert.deepEqual(calls[0]!.continuation, undefined);
    assert.equal(calls[1]!.base?.toString(), 'stage-one');
    assert.ok(calls[1]!.continuation);
    assert.equal(calls[0]!.artifactDir, undefined);
    assert.ok(calls[1]!.artifactDir);
    assert.deepEqual(progress, [[1, 2], [2, 2]]);

    assert.equal(reservations.length, 1);
    assert.equal((reservations[0] as { estimatedCostCny: number }).estimatedCostCny, 0.1);
    assert.equal(settled.length, 1);
    assert.equal(record.status, 'succeeded');
    assert.deepEqual(record.imageSize, { resolution: '2K', aspectRatio: '2:3' });
    assert.equal(record.estimatedCostCny, 0.1);
    assert.equal(record.actualCostCny, 0.08);
    assert.equal(record.durationMs, 200);
    assert.equal(record.stageCount, 2);
    assert.equal(record.stages?.length, 2);
    assert.ok(record.resultFile);

    const runDir = join(dir, record.runId);
    assert.deepEqual(readdirSync(runDir).sort(), ['case.json', 'result.jpg', 'summary.json']);
    assert.equal(readFileSync(join(runDir, 'result.jpg')).toString(), 'stage-two');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a relay stage fails instead of silently dropping blueprints when the image set overflows', async () => {
  const config = makeConfig();
  const testCase = makeSplitCase();
  testCase.identityReference = undefined;
  testCase.garmentImages[6]!.garmentAttributes = { fit: 'regular' };
  const result = await executeRelayStage({
    testCase,
    config,
    resolver: new AssetUrlResolver(config, {}, []),
    blueprintGarmentIndexes: testCase.garmentImages.map((_, index) => index),
  });

  assert.equal(result.status, 'failed');
  assert.match(result.error ?? '', /超过 16 张上限/);
});

test('a later stage failure fails the whole chain without exposing the intermediate image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-chain-fail-'));
  const { recorder, settled } = makeRecorder();
  const chain = planTryonChain(makeSplitCase(), {}, makeConfig());

  try {
    const record = await executeTryonChain(chain, makeConfig(), {
      runsDir: dir,
      recorder,
      executeStage: async (input) => {
        if (input.baseImage) {
          return {
            status: 'failed',
            estimatedCostCny: 0.05,
            actualCostCny: 0.04,
            durationMs: 50,
            error: 'upstream failed',
          };
        }
        return {
          status: 'succeeded',
          image: { bytes: Buffer.from('stage-one'), mime: 'image/jpeg' },
          estimatedCostCny: 0.05,
          actualCostCny: 0.04,
          durationMs: 100,
        };
      },
    });

    assert.equal(record.status, 'failed');
    assert.equal(record.resultFile, undefined);
    assert.match(record.error ?? '', /第 2\/2 步失败：upstream failed/);
    assert.equal(record.actualCostCny, 0.08);
    assert.equal(record.estimatedCostCny, 0.1);
    assert.equal(record.stages?.length, 2);
    assert.equal(settled.length, 1);

    const runDir = join(dir, record.runId);
    assert.deepEqual(readdirSync(runDir).sort(), ['case.json', 'summary.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shape review cost is estimated only on the final chain stage', () => {
  const base = makeConfig();
  const config: AppConfig = {
    ...base,
    relay: {
      ...base.relay,
      visionModel: 'vision-1',
      visionUnitCostCny: 0.02,
      shapeCheck: true,
    },
  };
  const testCase = makeSplitCase();
  // 让最后一步也有带版型属性的衣服，核对才会落在最后一步。
  testCase.garmentImages[8]!.garmentAttributes = { fit: 'regular' };

  const chain = planTryonChain(testCase, {}, config);
  assert.equal(chain.stages.length, 2);
  approx(chain.stages[0]!.plan.estimatedCostCny, 0.05);
  approx(chain.stages[1]!.plan.estimatedCostCny, 0.05 + 0.02 + 0.05);
  approx(chain.totalEstimatedCostCny, 0.05 + 0.12);

  // 单步 planCase 默认同样计入核对与修补的最坏估算。
  const single = planCase(
    {
      id: 'single-shape',
      provider: 'relay',
      mode: 'single',
      person: { url: 'https://example.com/person.jpg' },
      garmentImages: [{
        asset: { url: 'https://example.com/top.jpg' },
        categories: ['tops'],
        garmentAttributes: { fit: 'loose' },
      }],
    },
    {},
    config,
  );
  approx(single.estimatedCostCny, 0.05 + 0.02 + 0.05);
});

test('relay stage actual cost includes shape check and repair with estimate fallback', () => {
  const base = makeConfig();
  const config: AppConfig = {
    ...base,
    relay: {
      ...base.relay,
      visionModel: 'vision-1',
      visionUnitCostCny: 0.02,
      shapeCheck: true,
    },
  };
  const check = (costCny?: number) => ({
    status: 'mismatch' as const,
    checkedFields: ['fit'],
    mismatches: [{ field: 'fit', expected: 'loose', observed: 'slim' }],
    ...(costCny !== undefined ? { costCny } : {}),
  });

  // 没有核对/修补：只记录中转实际扣费。
  approx(relayStageActualCostCny({ cost: 0.04 }, undefined, undefined, config), 0.04);
  // 中转拿不到实际扣费：整步回退预估，不叠加核对费用。
  assert.equal(relayStageActualCostCny({ tokens: 10 }, check(0.03), undefined, config), undefined);
  assert.equal(relayStageActualCostCny(undefined, check(0.03), undefined, config), undefined);
  // 核对有实际费用；修补成功有实际费用。
  approx(relayStageActualCostCny({ cost: 0.04 }, check(0.03), undefined, config), 0.07);
  approx(
    relayStageActualCostCny(
      { cost: 0.04 },
      check(0.03),
      { attempted: true, status: 'succeeded', fields: ['fit'], costCny: 0.06 },
      config,
    ),
    0.13,
  );
  // 没有实际费用时按预估兜底（视觉 0.02、生图 0.05）；没尝试修补不叠加。
  approx(relayStageActualCostCny({ cost: 0.04 }, check(), undefined, config), 0.06);
  approx(
    relayStageActualCostCny(
      { cost: 0.04 },
      check(),
      { attempted: false, status: 'skipped', fields: [] },
      config,
    ),
    0.06,
  );
  approx(
    relayStageActualCostCny(
      { cost: 0.04 },
      check(0.03),
      { attempted: true, status: 'failed', fields: ['fit'], error: 'boom' },
      config,
    ),
    0.12,
  );
});
