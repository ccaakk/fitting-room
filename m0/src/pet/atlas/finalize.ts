import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, relayEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsInText } from '../../http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from '../../ledger.ts';
import type { RunRecorder } from '../../run-store.ts';
import type { OotdSpriteRunRecord } from '../../types.ts';
import { accumulatePetSkinCost, completePetSkin, getPetSkin, petSkinDir } from '../skins.ts';
import { resolvePetCanvas } from '../canvas.ts';
import { ATLAS_DRAFT_BASE } from './draft.ts';
import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_COLS, PET_ATLAS_H, PET_ATLAS_ROWS, PET_ATLAS_W } from './layout.ts';
import { writeComposedAtlas } from './output.ts';
import { buildPetAtlasPlan } from './plan.ts';
import {
  evaluateAtlasQa,
  problemsForAtlasAction,
  repairActions,
  type PetAtlasVisionFn,
  type QaReport,
} from './qa.ts';
import type { AtlasRowResult } from './rows.ts';
import { invalidateAtlasRows, loadAtlasBase, loadAtlasCanvas, loadAtlasRow, removeAtlasWork } from './work.ts';
import type { ComposeAtlasResult } from './compose.ts';

export interface FinalizeAtlasInput {
  skinId: string;
  displayName: string;
  description?: string;
  workDir: string;
  petsDir: string;
  sourceRunId: string;
  setId?: string;
  slot: string;
  slotLabel: string;
  config: AppConfig;
  runsDir?: string;
  vision?: PetAtlasVisionFn | false;
  recorder?: RunRecorder;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
}

export type FinalizeAtlasStatus = 'succeeded' | 'qa-failed' | 'failed';

export interface FinalizeAtlasOutcome {
  status: FinalizeAtlasStatus;
  record: OotdSpriteRunRecord;
  skin?: ComposeAtlasResult;
  atlasPng?: Buffer;
  failedItems?: string[];
  problems?: string[];
  error?: string;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function makeFinalizeRunId(slot: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `petatlas-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-finalize-${stamp}-${suffix}`;
}

/** 从 work 读取全部 12 项产物（向右跑由 4 张单帧组装），要求全部就绪；返回合成所需的 8 个动作行。 */
async function loadReadyRows(workDir: string): Promise<AtlasRowResult[]> {
  const missing: string[] = [];
  if (!loadAtlasBase(workDir)) missing.push(ATLAS_DRAFT_BASE);
  const rows: AtlasRowResult[] = [];
  for (const action of ATLAS_GENERATED_ACTIONS) {
    const frames = await loadAtlasRow(workDir, action);
    if (!frames) {
      missing.push(action);
      continue;
    }
    rows.push({ action, frames, attempts: 0 });
  }
  if (missing.length > 0) {
    throw new Error(`图集素材尚未全部生成完成：缺少 ${missing.join('、')}`);
  }
  return rows;
}

/**
 * 下一步生成桌宠：合成图集/帧/zip 并做视觉复核。
 * 复核点名失败时只作废点名行并保存原因，不自动重生成；成功时写入成品并清理 work。
 */
export async function finalizeAtlas(input: FinalizeAtlasInput): Promise<FinalizeAtlasOutcome> {
  const { config, workDir } = input;
  const rows = await loadReadyRows(workDir);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runId = makeFinalizeRunId(input.slot);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const plan = buildPetAtlasPlan(config.relay, { baseCalls: 0, rowCalls: 0, visionCalls: 1 });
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
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const before = getPetSkin(input.petsDir, input.skinId);
  let status: FinalizeAtlasStatus = 'failed';
  let compose: ComposeAtlasResult | undefined;
  let atlasPng: Buffer | undefined;
  let report: QaReport | undefined;
  let failure: string | undefined;
  let failedItems: string[] | undefined;
  let problems: string[] | undefined;
  let visionCostRecorded = false;

  try {
    const canvas = loadAtlasCanvas(workDir) ?? resolvePetCanvas(config.relay);
    const built = await writeComposedAtlas(runDir, rows, {
      skinId: input.skinId,
      displayName: input.displayName,
      ...(input.description ? { description: input.description } : {}),
      canvas,
    });
    compose = built.compose;
    atlasPng = built.atlasPng;
    report = await evaluateAtlasQa(input.vision, config, atlasPng, runDir);
    const verdict = report.verdict;
    if (verdict && !verdict.ok) {
      const targets = repairActions(verdict);
      for (const target of targets) {
        const rowProblems = problemsForAtlasAction(verdict, target);
        invalidateAtlasRows(
          workDir,
          [target],
          rowProblems.length > 0 ? rowProblems : ['图集视觉复核要求重新生成该动作行'],
        );
      }
      status = 'qa-failed';
      failedItems = targets;
      problems = verdict.problems;
      failure = `图集视觉复核未通过：${verdict.problems.join('；') || '模型未指出具体问题'}`;
      if (report.costCny !== undefined) {
        accumulatePetSkinCost(input.petsDir, input.skinId, report.costCny);
        visionCostRecorded = true;
      }
    } else {
      const totalActual =
        before?.actualCostCny !== undefined || report.costCny !== undefined
          ? round4((before?.actualCostCny ?? 0) + (report.costCny ?? 0))
          : undefined;
      completePetSkin(input.petsDir, input.skinId, {
        manifest: compose.manifest,
        files: compose.files,
        sourceSheetPng: atlasPng,
        frameLayout: compose.frameLayout,
        runId,
        estimatedCostCny: before?.estimatedCostCny ?? plan.estimatedCostCny,
        ...(totalActual !== undefined ? { actualCostCny: totalActual } : {}),
      });
      // 保留标准底图到成品目录（不进 bundle），供后续 POST /actions 追加新动作复用身份与服装。
      const baseBytes = loadAtlasBase(workDir);
      if (baseBytes) writeFileSync(join(petSkinDir(input.petsDir, input.skinId), 'base.png'), baseBytes);
      removeAtlasWork(workDir);
      status = 'succeeded';
    }
  } catch (error) {
    status = 'failed';
    failure = describeError(error);
    if (report?.costCny !== undefined && !visionCostRecorded) {
      accumulatePetSkinCost(input.petsDir, input.skinId, report.costCny);
      visionCostRecorded = true;
    }
  }

  const finalError = failure ? redactUrlsInText(failure) : undefined;
  const resultFile = status === 'succeeded' && atlasPng
    ? (input.runsDir ? join(runDir, 'result.png') : relative(ROOT, join(runDir, 'result.png')).replaceAll('\\', '/'))
    : undefined;
  const record: OotdSpriteRunRecord = {
    kind: 'sprite',
    runId,
    sourceRunId: input.sourceRunId,
    ...(input.setId ? { setId: input.setId } : {}),
    slot: input.slot,
    label: input.slotLabel,
    provider: 'relay',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: status === 'succeeded' ? 'succeeded' : 'failed',
    estimatedCostCny: plan.estimatedCostCny,
    ...(report?.costCny !== undefined ? { actualCostCny: report.costCny } : {}),
    ...(resultFile ? { resultFile } : {}),
    ...(finalError ? { error: finalError } : {}),
    estimatedSummary: `桌宠图集 ${input.displayName} · 合成与视觉复核`,
    cols: PET_ATLAS_COLS,
    rows: PET_ATLAS_ROWS,
    ...(status === 'succeeded' && atlasPng ? { width: PET_ATLAS_W, height: PET_ATLAS_H } : {}),
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return {
    status,
    record,
    ...(compose ? { skin: compose } : {}),
    ...(atlasPng ? { atlasPng } : {}),
    ...(failedItems ? { failedItems } : {}),
    ...(problems ? { problems } : {}),
    ...(finalError ? { error: finalError } : {}),
  };
}
