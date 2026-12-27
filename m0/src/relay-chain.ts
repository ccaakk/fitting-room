import { mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, type AppConfig } from './config.ts';
import { normalizeChainBaseImage, UPLOAD_MAX_BYTES } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { imageSizeFromCaseOptions } from './sizes.ts';
import type { TryonChainPlan } from './plan.ts';
import {
  AssetUrlResolver,
  executeRelayStage,
  makeRunId,
  writeJson,
  writeResultFile,
  type RelayStageBaseImage,
  type RelayStageExecutionInput,
  type RelayStageExecutionResult,
} from './runner.ts';
import type { RunRecorder } from './run-store.ts';
import type { ShapeRepairExecutor, ShapeVisionExecutor } from './shape-check.ts';
import type { RunRecord, TryonStageSummary } from './types.ts';

export interface ExecuteTryonChainOptions {
  /** 运行产物目录；托管模式传该用户的 runs 目录，缺省 RUNS_DIR。 */
  runsDir?: string;
  /** 托管模式的记账/配额钩子；缺省写本地 ledger.jsonl。 */
  recorder?: RunRecorder;
  /** 托管模式允许资源表引用的绝对路径根目录。 */
  allowedRoots?: string[];
  /** 每步开始前回调（1-based）。 */
  onProgress?: (current: number, total: number) => void;
  /** 测试注入：替换单步 relay 执行。 */
  executeStage?: (input: RelayStageExecutionInput) => Promise<RelayStageExecutionResult>;
  shapeVisionExecute?: ShapeVisionExecutor;
  shapeRepairExecute?: ShapeRepairExecutor;
}

/**
 * 执行多步试衣：中间结果只留在内存，作为下一步的 Image 1；
 * 只有最后一步结果落盘。所有步骤合并成一条运行记录，费用按步累加。
 */
export async function executeTryonChain(
  chain: TryonChainPlan,
  config: AppConfig,
  options: ExecuteTryonChainOptions = {},
): Promise<RunRecord> {
  const testCase = chain.testCase;
  const runsRoot = options.runsDir ?? RUNS_DIR;
  const runId = makeRunId(testCase.id);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const totalEstimatedCostCny = chain.totalEstimatedCostCny;
  const perStageCost = chain.stages[0]?.plan.estimatedCostCny ?? 0;

  options.recorder?.reserve({
    runId,
    kind: 'tryon',
    provider: 'relay',
    model: testCase.options?.relayModel ?? config.relay.model,
    version: config.relay.version,
    unitCostCny: perStageCost,
    estimatedCostCny: totalEstimatedCostCny,
    startedAt,
  });

  if (options.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  writeJson(join(runDir, 'case.json'), {
    testCase,
    stages: chain.stages.map(({ stage, continuation }) => ({ ...stage, ...(continuation ? { continuation } : {}) })),
  });

  const resolver = new AssetUrlResolver(config, chain.assets, options.allowedRoots ?? []);
  const runStage = options.executeStage ?? executeRelayStage;
  const stageSummaries: TryonStageSummary[] = [];
  let previous: RelayStageBaseImage | undefined;
  let finalImage: { bytes: Buffer; mime: string } | undefined;
  let failedAt: { index: number; error: string } | undefined;
  let actualCostCny = 0;
  let durationMs = 0;
  let providerTaskId: string | undefined;
  let blueprintUsed = false;
  let shapeCheck: RunRecord['shapeCheck'];
  let shapeRepair: RunRecord['shapeRepair'];

  for (const [position, stagePlan] of chain.stages.entries()) {
    const current = position + 1;
    const total = chain.stages.length;
    const isLast = current === total;
    options.onProgress?.(current, total);

    const stageResult = await runStage({
      testCase: stagePlan.plan.testCase,
      config,
      resolver,
      ...(previous ? { baseImage: previous } : {}),
      ...(stagePlan.continuation ? { continuation: stagePlan.continuation } : {}),
      blueprintGarmentIndexes: stagePlan.stage.blueprintIndexes,
      ...(isLast ? { artifactDir: runDir } : {}),
      ...(options.shapeVisionExecute ? { shapeVisionExecute: options.shapeVisionExecute } : {}),
      ...(options.shapeRepairExecute ? { shapeRepairExecute: options.shapeRepairExecute } : {}),
    });

    const effectiveCost = stageResult.actualCostCny ?? stageResult.estimatedCostCny;
    actualCostCny += effectiveCost;
    durationMs += stageResult.durationMs;
    providerTaskId = stageResult.providerTaskId ?? providerTaskId;
    blueprintUsed = blueprintUsed || Boolean(stageResult.blueprintUsed);
    if (stageResult.shapeCheck) shapeCheck = stageResult.shapeCheck;
    if (stageResult.shapeRepair) shapeRepair = stageResult.shapeRepair;

    stageSummaries.push({
      index: current,
      garmentLabels: stagePlan.plan.testCase.garmentImages.map(
        (garment) => garment.label ?? garment.categories.join('+'),
      ),
      status: stageResult.status,
      estimatedCostCny: stageResult.estimatedCostCny,
      ...(stageResult.actualCostCny !== undefined ? { actualCostCny: stageResult.actualCostCny } : {}),
      durationMs: stageResult.durationMs,
      ...(stageResult.providerTaskId ? { providerTaskId: stageResult.providerTaskId } : {}),
      ...(stageResult.error ? { error: stageResult.error } : {}),
      ...(stageResult.blueprintUsed ? { blueprintUsed: true } : {}),
    });

    if (stageResult.status !== 'succeeded' || !stageResult.image) {
      failedAt = {
        index: current,
        error: stageResult.error ?? '云端生成未返回结果图',
      };
      break;
    }

    if (isLast) {
      finalImage = stageResult.image;
      break;
    }

    try {
      const canReuseJpeg = stageResult.image.mime === 'image/jpeg'
        && stageResult.image.bytes.length <= UPLOAD_MAX_BYTES;
      previous = {
        bytes: canReuseJpeg
          ? stageResult.image.bytes
          : await normalizeChainBaseImage(stageResult.image.bytes),
        mime: 'image/jpeg',
        label: 'previous-result',
      };
    } catch (error) {
      failedAt = {
        index: current,
        error: (error as Error).message,
      };
      break;
    }
  }

  let resultFile: string | undefined;
  if (!failedAt && finalImage) {
    const filePath = writeResultFile(runDir, finalImage);
    resultFile = relative(ROOT, filePath).replaceAll('\\', '/');
  }

  const status = failedAt ? 'failed' : 'succeeded';
  const error = failedAt
    ? `第 ${failedAt.index}/${chain.stages.length} 步失败：${failedAt.error}`
    : undefined;
  const imageSize = imageSizeFromCaseOptions(
    testCase.options?.relayResolution,
    testCase.options?.relayAspectRatio,
  );
  const record: RunRecord = {
    kind: 'tryon',
    runId,
    caseId: testCase.id,
    personId: testCase.personId,
    personName: testCase.personName,
    provider: 'relay',
    mode: testCase.mode,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs,
    status,
    estimatedCostCny: totalEstimatedCostCny,
    actualCostCny,
    ...(providerTaskId ? { providerTaskId } : {}),
    ...(resultFile ? { resultFile } : {}),
    ...(error ? { error } : {}),
    estimatedSummary: `${chain.stages[0]?.plan.summary ?? ''} · 分 ${chain.stages.length} 步`,
    ...(testCase.notes ? { notes: testCase.notes } : {}),
    ...(imageSize ? { imageSize } : {}),
    ...(blueprintUsed ? { blueprintUsed: true } : {}),
    stageCount: chain.stages.length,
    stages: stageSummaries,
    ...(shapeCheck ? { shapeCheck } : {}),
    ...(shapeRepair ? { shapeRepair } : {}),
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (options.recorder) options.recorder.settle(record);
  else appendLedger(record);
  return record;
}
