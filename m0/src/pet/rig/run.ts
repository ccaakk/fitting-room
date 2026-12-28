import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, relayEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from '../../http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from '../../ledger.ts';
import type { OotdSource } from '../../ootd.ts';
import { RunBlockedError } from '../../run-service.ts';
import type { RunRecorder } from '../../run-store.ts';
import type { OotdSpriteRunRecord } from '../../types.ts';
import { packageRigSkin, type PackagedRigSkin } from './package.ts';
import { runPetRigPipeline, type PetRigPipelineInput, type PetRigPipelineResult } from './pipeline.ts';
import { buildPetRigPlan, type PetRigPlan } from './plan.ts';
import { PET_RIG_CANVAS, PET_RIG_WINDOW, type PetRigWorkerRequest, type PetRigWorkerResponse } from './types.ts';
import { assertPetRigReady, callRigfitAutoFit } from './worker-client.ts';

export type PetRigAutoFitFn = (request: PetRigWorkerRequest) => Promise<PetRigWorkerResponse>;

export interface PetRigRunInput {
  sourceRunId: string;
  /** 一套多拍来源才有搭配集 ID；历史结果来源不传。 */
  setId?: string;
  slot: string;
  slotLabel: string;
  shot: OotdSource;
  config: AppConfig;
  skinId: string;
  displayName: string;
  plan?: PetRigPlan;
  candidates?: number;
  expressions?: unknown;
  budgetCny?: number;
  ai?: PetRigPipelineInput['ai'];
  autoFit?: PetRigAutoFitFn;
  runsDir?: string;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
  recorder?: RunRecorder;
}

export interface PetRigRunOutcome {
  record: OotdSpriteRunRecord;
  skin?: PackagedRigSkin;
  generation?: PetRigPipelineResult;
}

function makePetRigRunId(slot: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `petrig-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(redactUrlsDeep(value), null, 2)}\n`, 'utf8');
}

/** 2.5D 桌宠生成前的环境检查：生图 Key、视觉模型与内部拆层服务（测试注入 autoFit 时跳过拆层服务检查）。 */
export function assertPetRigRunReady(config: AppConfig, options: { autoFit?: boolean } = {}): void {
  if (!config.relay.apiKey) throw new RunBlockedError('生成 2.5D 桌宠需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  if (!config.relay.visionModel?.trim()) throw new RunBlockedError('生成 2.5D 桌宠需要配置视觉模型（relay.visionModel）');
  assertPetRigReady(options);
}

/**
 * 生成 2.5D 骨骼桌宠：多候选生图 + 视觉选片/几何锚点 + 表情变体 + 内部拆层 + 扁平打包。
 * 复用 sprite 类运行记录走额度预留/结算与账本，失败也会结算。
 */
export async function runPetRig(input: PetRigRunInput): Promise<PetRigRunOutcome> {
  const { config, slot } = input;
  assertPetRigRunReady(config, { autoFit: !input.autoFit });
  const plan = input.plan ?? buildPetRigPlan(config.relay, {
    candidates: input.candidates,
    expressions: input.expressions,
    budgetCny: input.budgetCny,
  });

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const slotLabel = input.slotLabel || slot;
  const runId = makePetRigRunId(slot);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  input.recorder?.reserve({
    runId,
    kind: 'sprite',
    provider: 'relay',
    model: config.relay.model,
    version: config.relay.version,
    unitCostCny: relayEstimateCostCny(config.relay),
    estimatedCostCny: plan.estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  let generation: PetRigPipelineResult | undefined;
  let skin: PackagedRigSkin | undefined;
  let errorMessage: string | undefined;

  try {
    generation = await runPetRigPipeline({
      source: input.shot,
      config,
      runDir,
      skinId: input.skinId,
      skinName: input.displayName,
      candidates: plan.candidates,
      expressions: plan.expressions,
      budgetCny: plan.budgetCny,
      ...(input.ai ? { ai: input.ai } : {}),
    });
    writeJson(join(runDir, 'rig-summary.json'), generation.summary);
    if (generation.expressionPngs.length > 0) {
      for (const expr of generation.expressionPngs) {
        const dir = join(runDir, 'expressions', expr.name.replace(/[^A-Za-z0-9_-]/g, '_'));
        writeFileSync(join(dir, 'result.png'), expr.png);
      }
    }
    if (!generation.ok || !generation.selectedPng || !generation.geometry) {
      throw new Error(generation.error || generation.aborted || '2.5D 桌宠生成失败');
    }
    const request: PetRigWorkerRequest = {
      v: 1,
      skin: { id: input.skinId, name: input.displayName },
      canvas: { ...PET_RIG_CANVAS },
      window: { ...PET_RIG_WINDOW },
      rigPlatePngBase64: generation.selectedPng.toString('base64'),
      geometry: generation.geometry as unknown as Record<string, unknown>,
      expressions: generation.expressionPngs.map((expr) => ({
        name: expr.name,
        pngBase64: expr.png.toString('base64'),
      })),
    };
    const autoFit = input.autoFit ?? callRigfitAutoFit;
    const worker = await autoFit(request);
    writeJson(join(runDir, 'auto-fit-report.json'), {
      report: worker.report,
      layout: worker.layout,
      textures: Object.keys(worker.rig.textures),
      expressions: Object.keys(worker.rig.expressions ?? {}),
    });
    skin = packageRigSkin({ worker, skinId: input.skinId, displayName: input.displayName });
  } catch (error) {
    skin = undefined;
    errorMessage = redactUrlsInText(describeError(error));
  }

  const selectedPath = generation?.selectedPng ? join(runDir, 'selected', 'rig-plate.png') : undefined;
  const resultFile = selectedPath
    ? (input.runsDir ? selectedPath : relative(ROOT, selectedPath).replaceAll('\\', '/'))
    : undefined;
  const estimatedCostCny = generation ? generation.estimatedCostCny : plan.estimatedCostCny;
  const actualCostCny = generation && generation.actualCostCny > 0 ? generation.actualCostCny : undefined;

  const record: OotdSpriteRunRecord = {
    kind: 'sprite',
    runId,
    sourceRunId: input.sourceRunId,
    ...(input.setId ? { setId: input.setId } : {}),
    slot,
    label: slotLabel,
    provider: 'relay',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: skin ? 'succeeded' : 'failed',
    estimatedCostCny,
    ...(actualCostCny !== undefined ? { actualCostCny } : {}),
    ...(resultFile ? { resultFile } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    estimatedSummary: `2.5D 桌宠 ${slotLabel} · ${config.relay.model}`,
    cols: 0,
    rows: 0,
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, ...(skin ? { skin } : {}), ...(generation ? { generation } : {}) };
}
