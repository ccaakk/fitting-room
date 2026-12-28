import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig, RelayConfig } from '../src/config.ts';
import type { RunRecorder } from '../src/run-store.ts';
import {
  ShapeActionError,
  runShapeRepairAction,
  shapeRepairAvailable,
} from '../src/shape-action.ts';
import type { ShapeRunRecord, TestCase } from '../src/types.ts';

function makeRelay(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    apiKey: 'fake-key',
    baseUrl: 'https://relay.invalid',
    model: 'tt-image-2.5',
    version: 'flare',
    protocol: 'media',
    unitCostCny: 0.05,
    visionModel: 'vision-1',
    visionUnitCostCny: 0.02,
    shapeCheck: true,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<RelayConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: makeRelay(overrides),
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 10,
    pollTimeoutMs: 1000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

function makeCase(attributes?: TestCase['garmentImages'][number]['garmentAttributes']): TestCase {
  return {
    id: 'shape-action-case',
    provider: 'relay',
    mode: 'single',
    person: { url: 'https://example.com/person.jpg' },
    garmentImages: [{
      asset: { url: 'https://example.com/top.jpg' },
      categories: ['tops'],
      detail: 'beige knit top',
      ...(attributes ? { garmentAttributes: attributes } : {}),
    }],
    options: { relayAspectRatio: '2:3', relayResolution: '2K' },
  };
}

const TARGETS = { fit: 'loose', hemLandmark: 'knee', sleeveLength: 'long' } as const;

function observation(fields: Record<string, { visible: boolean; value: string | null }>, usage?: unknown) {
  return {
    status: 'succeeded' as const,
    totalLatencyMs: 1,
    content: JSON.stringify({ fields }),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function matchingObservation(usage?: unknown) {
  return observation({
    fit: { visible: true, value: 'loose' },
    hemLandmark: { visible: true, value: 'knee' },
    sleeveLength: { visible: true, value: 'long' },
  }, usage);
}

function mismatchObservation(usage?: unknown) {
  return observation({
    fit: { visible: true, value: 'slim' },
    hemLandmark: { visible: true, value: 'knee' },
    sleeveLength: { visible: true, value: 'long' },
  }, usage);
}

async function jpegBytes(color: string, width = 24, height = 36): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

function makeRecorder(): {
  recorder: RunRecorder;
  reservations: unknown[];
  settled: ShapeRunRecord[];
} {
  const reservations: unknown[] = [];
  const settled: ShapeRunRecord[] = [];
  return {
    reservations,
    settled,
    recorder: {
      reserve: (input) => { reservations.push(input); },
      settle: (record) => { settled.push(record as ShapeRunRecord); },
    },
  };
}

async function makeSourceRun(
  dir: string,
  caseJson: unknown,
  original: Buffer,
  runId = 'source-run',
): Promise<{ runId: string; runDir: string; resultPath: string }> {
  const runDir = join(dir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'case.json'), JSON.stringify(caseJson), 'utf8');
  const resultPath = join(runDir, 'result.jpg');
  writeFileSync(resultPath, original);
  return { runId, runDir, resultPath };
}

test('shapeRepairAvailable requires the switch, a vision model and a key', () => {
  assert.equal(shapeRepairAvailable(makeConfig()), true);
  assert.equal(shapeRepairAvailable(makeConfig({ shapeCheck: false })), false);
  assert.equal(shapeRepairAvailable(makeConfig({ visionModel: undefined })), false);
  assert.equal(shapeRepairAvailable(makeConfig({ visionModel: '  ' })), false);
  assert.equal(shapeRepairAvailable(makeConfig({ apiKey: undefined })), false);
  assert.equal(shapeRepairAvailable(makeConfig({ apiKey: undefined, visionApiKey: 'vision-key' })), true);
});

test('manual repair backs up the original, replaces the result, settles one shape record and repairs only once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shape-action-success-'));
  const runsDir = join(dir, 'runs');
  try {
    const original = await jpegBytes('#445566');
    const repairedBytes = await jpegBytes('#774444');
    const { runId, runDir, resultPath } = await makeSourceRun(dir, makeCase(TARGETS), original);
    const { recorder, reservations, settled } = makeRecorder();
    let repairCalls = 0;

    const outcome = await runShapeRepairAction({
      sourceRunId: runId,
      sourceRunDir: runDir,
      sourceResultPath: resultPath,
      config: makeConfig(),
      runsDir,
      recorder,
      visionExecute: async () => mismatchObservation({ cost: 0.03 }),
      repairExecute: async () => {
        repairCalls += 1;
        return {
          status: 'succeeded',
          resultUrl: `data:image/jpeg;base64,${repairedBytes.toString('base64')}`,
          usage: { cost: 0.04 },
          totalLatencyMs: 1,
        };
      },
    });

    assert.equal(repairCalls, 1);
    assert.equal(outcome.repaired, true);
    assert.equal(outcome.check.status, 'mismatch');
    assert.deepEqual(outcome.check.mismatches.map((item) => [item.field, item.expected, item.observed]), [
      ['fit', 'loose', 'slim'],
    ]);
    assert.equal(outcome.repair?.status, 'succeeded');
    assert.deepEqual(outcome.repair?.fields, ['fit']);
    assert.equal(outcome.updatedSource.shapeCheck.status, 'mismatch');
    assert.equal(outcome.updatedSource.shapeRepair?.status, 'succeeded');

    // 原结果先备份一次，再覆盖源结果文件。
    const backupPath = join(runDir, 'result-before-shape-repair.jpg');
    assert.equal(outcome.backupPath, backupPath);
    assert.deepEqual(readFileSync(backupPath), original);
    assert.notDeepEqual(readFileSync(resultPath), original);

    // 只产生一条独立的 shape 记录，最坏情况预留、按实际核对+修补结算。
    assert.equal(reservations.length, 1);
    assert.equal(settled.length, 1);
    const record = settled[0]!;
    assert.equal(record.kind, 'shape');
    assert.equal(record.sourceRunId, runId);
    assert.equal(record.status, 'succeeded');
    assert.match(record.runId, /^shape-/);
    assert.equal(record.estimatedCostCny, 0.02 + 0.05);
    assert.equal(record.actualCostCny, 0.03 + 0.04);
    assert.equal(outcome.record.runId, record.runId);
    assert.equal((reservations[0] as { kind: string }).kind, 'shape');
    assert.equal((reservations[0] as { estimatedCostCny: number }).estimatedCostCny, 0.07);
    assert.ok(existsSync(join(runsDir, record.runId, 'summary.json')));

    // 再点一次：备份不覆盖最早的原图，仍然只追加一条新的 shape 记录。
    await runShapeRepairAction({
      sourceRunId: runId,
      sourceRunDir: runDir,
      sourceResultPath: resultPath,
      config: makeConfig(),
      runsDir,
      recorder,
      visionExecute: async () => mismatchObservation({ cost: 0.03 }),
      repairExecute: async () => ({
        status: 'succeeded',
        resultUrl: `data:image/jpeg;base64,${repairedBytes.toString('base64')}`,
        usage: { cost: 0.04 },
        totalLatencyMs: 1,
      }),
    });
    assert.deepEqual(readFileSync(backupPath), original);
    assert.equal(settled.length, 2);
    assert.notEqual(settled[0]!.runId, settled[1]!.runId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a passing manual check leaves the result untouched and skips repair', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shape-action-pass-'));
  const runsDir = join(dir, 'runs');
  try {
    const original = await jpegBytes('#445566');
    const { runId, runDir, resultPath } = await makeSourceRun(dir, makeCase(TARGETS), original);
    const { recorder, reservations, settled } = makeRecorder();
    let repairCalls = 0;

    const outcome = await runShapeRepairAction({
      sourceRunId: runId,
      sourceRunDir: runDir,
      sourceResultPath: resultPath,
      config: makeConfig(),
      runsDir,
      recorder,
      visionExecute: async () => matchingObservation({ cost: 0.03 }),
      repairExecute: async () => {
        repairCalls += 1;
        return { status: 'failed', totalLatencyMs: 1 };
      },
    });

    assert.equal(repairCalls, 0);
    assert.equal(outcome.repaired, false);
    assert.equal(outcome.check.status, 'pass');
    assert.equal(outcome.repair, undefined);
    assert.equal(outcome.updatedSource.shapeRepair, undefined);
    assert.equal(existsSync(join(runDir, 'result-before-shape-repair.jpg')), false);
    assert.deepEqual(readFileSync(resultPath), original);
    assert.equal(reservations.length, 1);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, 'succeeded');
    assert.equal(settled[0]!.actualCostCny, 0.03);
    assert.equal(settled[0]!.shapeRepair, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual repair fails fast with 503 when unavailable or the run has no usable case', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shape-action-errors-'));
  const runsDir = join(dir, 'runs');
  try {
    const original = await jpegBytes('#445566');
    const { runId, runDir, resultPath } = await makeSourceRun(dir, makeCase(TARGETS), original);
    const { recorder, reservations, settled } = makeRecorder();

    for (const config of [
      makeConfig({ shapeCheck: false }),
      makeConfig({ visionModel: undefined }),
      makeConfig({ apiKey: undefined }),
    ]) {
      await assert.rejects(
        runShapeRepairAction({
          sourceRunId: runId,
          sourceRunDir: runDir,
          sourceResultPath: resultPath,
          config,
          runsDir,
          recorder,
        }),
        (error: unknown) => error instanceof ShapeActionError && error.status === 503,
      );
    }
    assert.equal(reservations.length, 0);
    assert.equal(settled.length, 0);

    // 缺 case.json。
    const noCase = join(dir, 'no-case');
    mkdirSync(noCase, { recursive: true });
    const noCaseResult = join(noCase, 'result.jpg');
    writeFileSync(noCaseResult, original);
    await assert.rejects(
      runShapeRepairAction({
        sourceRunId: 'no-case',
        sourceRunDir: noCase,
        sourceResultPath: noCaseResult,
        config: makeConfig(),
        runsDir,
        recorder,
      }),
      (error: unknown) => error instanceof ShapeActionError && error.status === 409,
    );

    // 有 case.json，但没有版型属性（没有蓝图也没有可核对目标）。
    const noTargets = await makeSourceRun(dir, makeCase(undefined), original, 'no-targets');
    await assert.rejects(
      runShapeRepairAction({
        sourceRunId: noTargets.runId,
        sourceRunDir: noTargets.runDir,
        sourceResultPath: noTargets.resultPath,
        config: makeConfig(),
        runsDir,
        recorder,
      }),
      (error: unknown) => error instanceof ShapeActionError && error.status === 409,
    );

    // case.json 损坏。
    const corrupt = join(dir, 'corrupt');
    mkdirSync(corrupt, { recursive: true });
    writeFileSync(join(corrupt, 'case.json'), '{not json', 'utf8');
    const corruptResult = join(corrupt, 'result.jpg');
    writeFileSync(corruptResult, original);
    await assert.rejects(
      runShapeRepairAction({
        sourceRunId: 'corrupt',
        sourceRunDir: corrupt,
        sourceResultPath: corruptResult,
        config: makeConfig(),
        runsDir,
        recorder,
      }),
      (error: unknown) => error instanceof ShapeActionError && error.status === 409,
    );
    assert.equal(reservations.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision failure settles a failed shape record and throws 502 without touching the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shape-action-vision-fail-'));
  const runsDir = join(dir, 'runs');
  try {
    const original = await jpegBytes('#445566');
    const { runId, runDir, resultPath } = await makeSourceRun(dir, makeCase(TARGETS), original);
    const { recorder, settled } = makeRecorder();

    await assert.rejects(
      runShapeRepairAction({
        sourceRunId: runId,
        sourceRunDir: runDir,
        sourceResultPath: resultPath,
        config: makeConfig(),
        runsDir,
        recorder,
        visionExecute: async () => ({ status: 'failed', totalLatencyMs: 1, error: 'vision boom' }),
      }),
      (error: unknown) => error instanceof ShapeActionError && error.status === 502,
    );

    assert.deepEqual(readFileSync(resultPath), original);
    assert.equal(existsSync(join(runDir, 'result-before-shape-repair.jpg')), false);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, 'failed');
    assert.match(settled[0]!.error ?? '', /vision boom/);
    assert.equal(settled[0]!.shapeCheck?.status, 'unverifiable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed repair keeps the original result and marks the shape record failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shape-action-repair-fail-'));
  const runsDir = join(dir, 'runs');
  try {
    const original = await jpegBytes('#445566');
    const { runId, runDir, resultPath } = await makeSourceRun(dir, makeCase(TARGETS), original);
    const { recorder, settled } = makeRecorder();

    const outcome = await runShapeRepairAction({
      sourceRunId: runId,
      sourceRunDir: runDir,
      sourceResultPath: resultPath,
      config: makeConfig(),
      runsDir,
      recorder,
      visionExecute: async () => mismatchObservation({ cost: 0.03 }),
      repairExecute: async () => ({ status: 'failed', totalLatencyMs: 1, error: 'repair boom' }),
    });

    assert.equal(outcome.repaired, false);
    assert.equal(outcome.repair?.status, 'failed');
    assert.equal(outcome.repair?.error, 'repair boom');
    assert.deepEqual(readFileSync(resultPath), original);
    assert.equal(existsSync(join(runDir, 'result-before-shape-repair.jpg')), false);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, 'failed');
    assert.equal(settled[0]!.error, 'repair boom');
    // 修补失败也发生过一次生图调用，没有实际扣费时按生图预估计入。
    assert.equal(settled[0]!.actualCostCny, 0.03 + 0.05);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wrapped multi-stage case.json resolves the last stage and its stage-relative blueprints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shape-action-staged-'));
  const runsDir = join(dir, 'runs');
  try {
    const original = await jpegBytes('#445566');
    const stagedCase: TestCase = {
      ...makeCase(undefined),
      mode: 'outfit',
      garmentImages: [
        { asset: { url: 'https://example.com/skirt.jpg' }, categories: ['bottoms'], detail: 'navy skirt' },
        {
          asset: { url: 'https://example.com/top.jpg' },
          categories: ['tops'],
          detail: 'beige knit top',
          garmentAttributes: TARGETS,
        },
      ],
    };
    const wrapped = {
      testCase: stagedCase,
      stages: [
        { index: 0, garmentIndexes: [0], blueprintIndexes: [], imageCount: 2, base: 'original-person' },
        { index: 1, garmentIndexes: [1], blueprintIndexes: [0], imageCount: 2, base: 'previous-result' },
      ],
    };
    const { runId, runDir, resultPath } = await makeSourceRun(dir, wrapped, original);
    const { recorder, settled } = makeRecorder();
    let lastVisionBody: Record<string, unknown> | undefined;

    const outcome = await runShapeRepairAction({
      sourceRunId: runId,
      sourceRunDir: runDir,
      sourceResultPath: resultPath,
      config: makeConfig(),
      runsDir,
      recorder,
      visionExecute: async (_config, body) => {
        lastVisionBody = body;
        return matchingObservation({ cost: 0.03 });
      },
    });

    assert.equal(outcome.check.status, 'pass');
    assert.deepEqual(outcome.check.checkedFields.sort(), ['fit', 'hemLandmark', 'sleeveLength']);
    assert.match(JSON.stringify(lastVisionBody), /beige knit top/);
    assert.doesNotMatch(JSON.stringify(lastVisionBody), /navy skirt/);
    assert.equal(settled.length, 1);
    assert.equal(settled[0]!.status, 'succeeded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
