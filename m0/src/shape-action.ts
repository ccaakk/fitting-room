import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import sharp from 'sharp';
import type { AppConfig } from './config.ts';
import { RUNS_DIR, appendLedger, ensureRunsDir } from './ledger.ts';
import { describeError } from './http.ts';
import {
  prepareRelayStageShape,
  sniffImageMime,
} from './providers/relay-media.ts';
import {
  buildStageCase,
  planRelayStages,
  type RelayStagePlan,
} from './providers/relay-stages.ts';
import type { RunRecorder } from './run-store.ts';
import {
  reviewShape,
  targetShapeFields,
  type ShapeCheckItem,
  type ShapeRepairExecutor,
  type ShapeReviewOutcome,
  type ShapeVisionExecutor,
} from './shape-check.ts';
import type {
  ShapeCheckSummary,
  ShapeRepairSummary,
  ShapeRunRecord,
  StoredRunRecord,
  TestCase,
} from './types.ts';
import { hasVisionBaseUrl, relayEstimateCostCny, resolveVisionApiKey, visionEstimateCostCny } from './config.ts';

export class ShapeActionError extends Error {
  readonly status: number;

  constructor(message: string, status = 409) {
    super(message);
    this.name = 'ShapeActionError';
    this.status = status;
  }
}

/** 手动“核对并修正版型”是否可用：开关开启且视觉模型与 Key 可用。 */
export function shapeRepairAvailable(config: AppConfig): boolean {
  return Boolean(
    config.relay.shapeCheck &&
    config.relay.visionModel?.trim() &&
    resolveVisionApiKey(config.relay) &&
    hasVisionBaseUrl(config.relay),
  );
}

interface SavedShapeContext {
  testCase: TestCase;
  checks: ShapeCheckItem[];
  blueprint: { bytes: Buffer; mime: string };
  aspectRatio: string;
  resolution: string;
  model: string;
}

function parseStagePlan(raw: unknown, testCase: TestCase): RelayStagePlan | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.garmentIndexes)) return undefined;
  if (value.garmentIndexes.some((index) => !Number.isInteger(index))) return undefined;
  const garmentIndexes = value.garmentIndexes as number[];
  if (garmentIndexes.length === 0) return undefined;
  if (garmentIndexes.some((index) => index < 0 || index >= testCase.garmentImages.length)) return undefined;
  const rawBlueprints = value.blueprintIndexes === undefined ? [] : value.blueprintIndexes;
  if (!Array.isArray(rawBlueprints) || rawBlueprints.some((index) => !Number.isInteger(index))) {
    return undefined;
  }
  const blueprintIndexes = rawBlueprints as number[];
  if (blueprintIndexes.some((index) => index < 0 || index >= garmentIndexes.length)) return undefined;
  return {
    index: typeof value.index === 'number' && Number.isInteger(value.index) ? value.index : 0,
    garmentIndexes,
    blueprintIndexes,
    imageCount: typeof value.imageCount === 'number' && Number.isInteger(value.imageCount)
      ? value.imageCount
      : 0,
    base: value.base === 'original-person' ? 'original-person' : 'previous-result',
  };
}

/** 解析运行目录里的 case.json：单步 TestCase 或 { testCase, stages }（多步取最后阶段）。 */
function parseSavedTryonCase(raw: unknown): { testCase: TestCase; stage: RelayStagePlan } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ShapeActionError('该次运行的 case.json 无效，无法核对版型', 409);
  }
  const root = raw as Record<string, unknown>;
  const wrapped = root.testCase && typeof root.testCase === 'object' && !Array.isArray(root.testCase);
  const candidate = (wrapped ? root.testCase : root) as Record<string, unknown>;
  if (!Array.isArray(candidate.garmentImages) || candidate.garmentImages.length === 0) {
    throw new ShapeActionError('该次运行缺少衣物用例，无法核对版型', 409);
  }
  const testCase = candidate as unknown as TestCase;
  if (wrapped && Array.isArray(root.stages) && root.stages.length > 0) {
    const stage = parseStagePlan(root.stages[root.stages.length - 1], testCase);
    if (!stage) throw new ShapeActionError('该次运行的阶段信息无效，无法核对版型', 409);
    return { testCase, stage };
  }
  const chain = planRelayStages(testCase);
  const stage = chain.stages[chain.stages.length - 1];
  if (!stage) throw new ShapeActionError('该次运行没有可核对的阶段', 409);
  return { testCase, stage };
}

/** 从保存的 case.json 重建最后一次出图对应的版型蓝图与核对目标。 */
async function loadSavedShapeContext(casePath: string): Promise<SavedShapeContext> {
  if (!existsSync(casePath)) {
    throw new ShapeActionError('该次运行缺少 case.json，无法核对版型', 409);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(casePath, 'utf8'));
  } catch {
    throw new ShapeActionError('该次运行的 case.json 损坏，无法核对版型', 409);
  }
  const { testCase, stage } = parseSavedTryonCase(raw);
  const stageCase = buildStageCase(testCase, stage);
  let prepared: Awaited<ReturnType<typeof prepareRelayStageShape>>;
  try {
    prepared = await prepareRelayStageShape(stageCase, stage.blueprintIndexes);
  } catch (error) {
    throw new ShapeActionError(`重建版型蓝图失败：${describeError(error)}`, 409);
  }
  if (!prepared.context) {
    throw new ShapeActionError('该次运行没有可用的版型蓝图，无法核对版型', 409);
  }
  const checks = prepared.context.panels.flatMap((panel): ShapeCheckItem[] => {
    const garment = stageCase.garmentImages[panel.garmentIndex];
    if (!garment) return [];
    const targets = targetShapeFields(garment.categories, garment.garmentAttributes);
    if (targets.length === 0) return [];
    return [{
      garmentLabel: garment.detail?.trim() || `the garment in Image ${panel.imageNo}`,
      targets,
    }];
  });
  if (checks.length === 0) {
    throw new ShapeActionError('这次试衣没有可核对的版型属性', 409);
  }
  return {
    testCase,
    checks,
    blueprint: { bytes: prepared.context.sheet.png, mime: 'image/png' },
    aspectRatio: testCase.options?.relayAspectRatio ?? '2:3',
    resolution: testCase.options?.relayResolution ?? '1K',
    model: testCase.options?.relayModel ?? '',
  };
}

async function writeRepairedResult(targetPath: string, jpegBytes: Buffer): Promise<void> {
  const ext = extname(targetPath).toLowerCase();
  let bytes = jpegBytes;
  if (ext === '.png') bytes = await sharp(jpegBytes).png().toBuffer();
  else if (ext === '.webp') bytes = await sharp(jpegBytes).webp({ quality: 92 }).toBuffer();
  writeFileSync(targetPath, bytes);
}

function makeShapeRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `shape-${stamp}-${suffix}`;
}

function shapeRecordSummary(check: ShapeCheckSummary, repair?: ShapeRepairSummary): string {
  const statusLabel = check.status === 'pass'
    ? '版型已验证'
    : check.status === 'mismatch'
      ? '发现版型差异'
      : '无法判断版型';
  const repairLabel = repair?.attempted
    ? (repair.status === 'succeeded' ? ' · 修补成功' : ' · 修补失败')
    : '';
  return `手动版型核对：${statusLabel}${repairLabel}`;
}

function actualShapeCostCny(outcome: ShapeReviewOutcome, config: AppConfig): number | undefined {
  const check = outcome.check;
  if (!check || check.costCny === undefined) return undefined;
  let total = check.costCny;
  if (outcome.repair?.attempted) {
    total += outcome.repair.costCny ?? relayEstimateCostCny(config.relay);
  }
  return total;
}

export interface ShapeRepairInput {
  sourceRunId: string;
  /** 源试衣运行目录（含 case.json）与结果图绝对路径；调用方负责越界校验。 */
  sourceRunDir: string;
  sourceResultPath: string;
  config: AppConfig;
  /** 运行目录；托管模式传该用户的 runs 目录，缺省 RUNS_DIR。 */
  runsDir?: string;
  /** 托管模式的记账/配额钩子；缺省写本地账本。 */
  recorder?: RunRecorder;
  /** 测试用：替换账本写入，避免碰真实 ledger。 */
  recordLedger?: (record: ShapeRunRecord) => void;
  /** 测试注入：视觉核对与一次修补。 */
  visionExecute?: ShapeVisionExecutor;
  repairExecute?: ShapeRepairExecutor;
}

export interface ShapeRepairOutcome {
  record: ShapeRunRecord;
  check: ShapeCheckSummary;
  repair?: ShapeRepairSummary;
  repaired: boolean;
  /** 源记录应回写的版型字段。 */
  updatedSource: {
    shapeCheck: ShapeCheckSummary;
    shapeRepair?: ShapeRepairSummary;
  };
  /** 首次修补前保留的原结果备份路径；未修补或备份已存在时为 undefined。 */
  backupPath?: string;
}

/**
 * 手动“核对并修正版型”：读取源运行保存的 case.json 与结果图，重建版型目标和蓝图，
 * 复用自动核对/一次修补逻辑；成功修补时备份原结果并覆盖源结果文件。
 * 额外费用记在独立的 shape 运行记录上（预留最坏情况，按实际结算）。
 */
export async function runShapeRepairAction(input: ShapeRepairInput): Promise<ShapeRepairOutcome> {
  const { config } = input;
  if (!shapeRepairAvailable(config)) {
    throw new ShapeActionError('版型核对未开启或视觉模型未配置，无法核对修正', 503);
  }
  const context = await loadSavedShapeContext(join(input.sourceRunDir, 'case.json'));
  if (!existsSync(input.sourceResultPath)) {
    throw new ShapeActionError('试衣结果图不存在，无法核对版型', 409);
  }
  const resultBytes = readFileSync(input.sourceResultPath);
  const model = context.model || config.relay.model;
  const estimatedCostCny = visionEstimateCostCny(config.relay) + relayEstimateCostCny(config.relay);
  const runId = makeShapeRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  input.recorder?.reserve({
    runId,
    kind: 'shape',
    provider: 'relay',
    model,
    version: config.relay.version,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  const runsRoot = input.runsDir ?? RUNS_DIR;
  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const finish = (record: ShapeRunRecord): void => {
    writeFileSync(join(runDir, 'summary.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    if (input.recorder) input.recorder.settle(record);
    else if (input.recordLedger) input.recordLedger(record);
    else appendLedger(record);
  };

  let outcome: ShapeReviewOutcome;
  try {
    outcome = await reviewShape({
      image: resultBytes,
      mime: sniffImageMime(resultBytes) ?? 'image/jpeg',
      checks: context.checks,
      config,
      blueprint: context.blueprint,
      aspectRatio: context.aspectRatio,
      resolution: context.resolution,
      model,
      ...(input.visionExecute ? { visionExecute: input.visionExecute } : {}),
      ...(input.repairExecute ? { repairExecute: input.repairExecute } : {}),
    });
  } catch (error) {
    const failure = new ShapeActionError(`版型核对失败：${describeError(error)}`, 500);
    finish({
      kind: 'shape',
      runId,
      sourceRunId: input.sourceRunId,
      provider: 'relay',
      model,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      status: 'failed',
      estimatedCostCny,
      error: failure.message,
      estimatedSummary: '手动版型核对：执行失败',
    });
    throw failure;
  }

  const check = outcome.check;
  if (!check) {
    finish({
      kind: 'shape',
      runId,
      sourceRunId: input.sourceRunId,
      provider: 'relay',
      model,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      status: 'failed',
      estimatedCostCny,
      actualCostCny: 0,
      error: '版型核对未开启或没有可核对目标',
      estimatedSummary: '手动版型核对：未执行',
    });
    throw new ShapeActionError('版型核对未开启或没有可核对目标', 503);
  }

  const visionFailure = check.status === 'unverifiable' && Boolean(check.reason?.startsWith('vision request failed'));
  if (visionFailure) {
    const failure = new ShapeActionError(`版型核对失败：${check.reason ?? '视觉模型未返回有效结果'}`, 502);
    const actualCostCny = check.costCny;
    finish({
      kind: 'shape',
      runId,
      sourceRunId: input.sourceRunId,
      provider: 'relay',
      model,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      status: 'failed',
      estimatedCostCny,
      ...(actualCostCny !== undefined ? { actualCostCny } : {}),
      error: failure.message,
      estimatedSummary: shapeRecordSummary(check, outcome.repair),
      shapeCheck: check,
      ...(outcome.repair ? { shapeRepair: outcome.repair } : {}),
    });
    throw failure;
  }

  let backupPath: string | undefined;
  if (outcome.repaired && outcome.image) {
    try {
      const candidate = join(input.sourceRunDir, 'result-before-shape-repair.jpg');
      if (!existsSync(candidate)) {
        copyFileSync(input.sourceResultPath, candidate);
        backupPath = candidate;
      }
      await writeRepairedResult(input.sourceResultPath, outcome.image);
    } catch (error) {
      const failure = new ShapeActionError(`保存修正结果失败：${describeError(error)}`, 500);
      const actualCostCny = actualShapeCostCny(outcome, config);
      finish({
        kind: 'shape',
        runId,
        sourceRunId: input.sourceRunId,
        provider: 'relay',
        model,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        status: 'failed',
        estimatedCostCny,
        ...(actualCostCny !== undefined ? { actualCostCny } : {}),
        error: failure.message,
        estimatedSummary: shapeRecordSummary(check, outcome.repair),
        shapeCheck: check,
        ...(outcome.repair ? { shapeRepair: outcome.repair } : {}),
      });
      throw failure;
    }
  }

  const repairFailed = outcome.repair?.status === 'failed';
  const actualCostCny = actualShapeCostCny(outcome, config);
  const record: ShapeRunRecord = {
    kind: 'shape',
    runId,
    sourceRunId: input.sourceRunId,
    provider: 'relay',
    model,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: repairFailed ? 'failed' : 'succeeded',
    estimatedCostCny,
    ...(actualCostCny !== undefined ? { actualCostCny } : {}),
    ...(repairFailed && outcome.repair?.error ? { error: outcome.repair.error } : {}),
    estimatedSummary: shapeRecordSummary(check, outcome.repair),
    shapeCheck: check,
    ...(outcome.repair ? { shapeRepair: outcome.repair } : {}),
  };
  finish(record);
  return {
    record,
    check,
    ...(outcome.repair ? { repair: outcome.repair } : {}),
    repaired: Boolean(outcome.repaired && outcome.image),
    updatedSource: {
      shapeCheck: check,
      ...(outcome.repair ? { shapeRepair: outcome.repair } : {}),
    },
    ...(backupPath ? { backupPath } : {}),
  };
}

/** 供测试与调用方判断引用路径是否属于同一源记录。 */
export function isTryonSourceRecord(record: StoredRunRecord): boolean {
  return (record.kind === undefined || record.kind === 'tryon') && record.status === 'succeeded';
}
