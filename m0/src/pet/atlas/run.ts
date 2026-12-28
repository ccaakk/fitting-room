import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, relayEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsInText } from '../../http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from '../../ledger.ts';
import type { OotdIdentityReference, OotdSource } from '../../ootd.ts';
import { runRelayRequest } from '../../providers/relay-media.ts';
import { RunBlockedError } from '../../run-service.ts';
import type { RunRecorder } from '../../run-store.ts';
import type { OotdSpriteRunRecord } from '../../types.ts';
import { assertPetMatteReady, mattePetPng } from '../matte.ts';
import type { ComposeAtlasResult } from './compose.ts';
import {
  ATLAS_GENERATED_ACTIONS,
  PET_ATLAS_COLS,
  PET_ATLAS_H,
  PET_ATLAS_ROWS,
  PET_ATLAS_W,
} from './layout.ts';
import { writeComposedAtlas } from './output.ts';
import { buildPetAtlasPlan } from './plan.ts';
import { evaluateAtlasQa, repairActions, type PetAtlasVisionFn } from './qa.ts';
import {
  AtlasRowError,
  createCostTracker,
  generateAtlasActionRow,
  generateAtlasBase,
  mapWithLimit,
  type AtlasBaseImage,
  type AtlasRowResult,
  type PetAtlasExecutor,
  type PetMatteFn,
} from './rows.ts';
import {
  invalidateAtlasRows,
  loadAtlasRowProblems,
  loadAtlasWork,
  saveAtlasBase,
  saveAtlasRow,
  saveAtlasRowProblems,
} from './work.ts';

export interface PetAtlasInput {
  sourceRunId: string;
  setId?: string;
  slot: string;
  slotLabel: string;
  shot: OotdSource;
  identity?: OotdIdentityReference;
  config: AppConfig;
  skinId: string;
  displayName: string;
  description?: string;
  execute?: PetAtlasExecutor;
  matte?: PetMatteFn;
  /** 视觉 QA：注入函数用于测试；false 表示跳过视觉复核。 */
  vision?: PetAtlasVisionFn | false;
  runsDir?: string;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
  recorder?: RunRecorder;
  /** 可选中间进度目录：保留底图/已完成动作行，失败后重试只补跑缺失部分。 */
  workDir?: string;
}

export interface PetAtlasOutcome {
  record: OotdSpriteRunRecord;
  skin?: ComposeAtlasResult;
  atlasPng?: Buffer;
  /** 失败时尚未完成/未通过的动作行；底图缺失时视为全部动作行。 */
  failedActions?: string[];
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makePetAtlasRunId(slot: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `petatlas-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

/** 生成前的环境检查：生图 Key 必填；使用内部 matte 兜底时还要求配置 MATTE_URL。 */
export function assertPetAtlasReady(config: AppConfig, options: { matte?: boolean } = {}): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成桌宠图集需要生图 Key：请配置 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
  if (options.matte !== false) assertPetMatteReady();
}

const composeAndWrite = (runDir: string, rows: readonly AtlasRowResult[], input: PetAtlasInput) =>
  writeComposedAtlas(runDir, rows, {
    skinId: input.skinId,
    displayName: input.displayName,
    ...(input.description ? { description: input.description } : {}),
  });

/**
 * 生成 8×9 桌宠精灵图集：1 张标准底图 + 8 个动作行（每行 4×2 拼图）→ 逐格色键抠图与质检
 * → 合成 spritesheet.webp / atlas.json 与 momoyu 兼容的 72 帧 + pet.json。
 * 某行质检不过只重试该行；视觉 QA 不通过时只重生成被点名的行。失败也结算记录。
 */
export async function runPetAtlas(input: PetAtlasInput): Promise<PetAtlasOutcome> {
  const { config, slot } = input;
  assertPetAtlasReady(config, { matte: !input.matte });
  const workDir = input.workDir;
  const saved = workDir ? await loadAtlasWork(workDir) : undefined;
  const savedBase = saved?.base;
  const savedRows = saved?.rows ?? new Map<string, Buffer[]>();
  const plan = buildPetAtlasPlan(config.relay, {
    baseCalls: savedBase ? 0 : 1,
    rowCalls: ATLAS_GENERATED_ACTIONS.filter((action) => !savedRows.has(action)).length,
  });
  const runsRoot = input.runsDir ?? RUNS_DIR;
  const slotLabel = input.slotLabel || slot;
  const runId = makePetAtlasRunId(slot);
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

  const execute = input.execute ?? runRelayRequest;
  const matte = input.matte ?? ((png: Buffer) => mattePetPng(png));
  const costs = createCostTracker();
  let compose: ComposeAtlasResult | undefined;
  let atlasPng: Buffer | undefined;
  let failure: string | undefined;
  let baseImage: AtlasBaseImage | undefined;
  const completed = new Map<string, AtlasRowResult>();
  for (const [action, frames] of savedRows) completed.set(action, { action, frames, attempts: 0 });

  try {
    if (savedBase) {
      baseImage = { bytes: savedBase, mime: 'image/png' };
    } else {
      baseImage = await generateAtlasBase({
        shot: input.shot,
        ...(input.identity ? { identity: input.identity } : {}),
        config,
        execute,
        runDir,
        costs,
      });
      if (workDir) {
        saveAtlasBase(workDir, baseImage.bytes);
        saveAtlasRowProblems(workDir, 'base', []);
      }
    }
    const base = baseImage;
    const rowResults = await mapWithLimit(ATLAS_GENERATED_ACTIONS, 3, async (action) => {
      const cached = completed.get(action);
      if (cached) return { ok: true as const, row: cached };
      const initialProblems = workDir ? loadAtlasRowProblems(workDir, action) : undefined;
      try {
        const row = await generateAtlasActionRow({
          action,
          base,
          config,
          execute,
          matte,
          runDir,
          costs,
          ...(initialProblems ? { initialProblems } : {}),
        });
        completed.set(action, row);
        if (workDir) {
          saveAtlasRow(workDir, action, row.frames);
          saveAtlasRowProblems(workDir, action, []);
        }
        return { ok: true as const, row };
      } catch (error) {
        const message = describeError(error);
        if (workDir) {
          saveAtlasRowProblems(workDir, action, error instanceof AtlasRowError ? error.problems : [message]);
        }
        return { ok: false as const, error: message };
      }
    });
    const rowFailures = rowResults.filter((item): item is { ok: false; error: string } => !item.ok);
    if (rowFailures.length > 0) throw new Error(rowFailures.map((item) => item.error).join('；'));
    let rows = rowResults.flatMap((item) => (item.ok ? [item.row] : []));
    let built = await composeAndWrite(runDir, rows, input);
    compose = built.compose;
    atlasPng = built.atlasPng;

    let report = await evaluateAtlasQa(input.vision, config, atlasPng, runDir);
    if (report.verdict && !report.verdict.ok) {
      const targets = repairActions(report.verdict);
      if (targets.length === 0) {
        throw new Error(`图集视觉质检未通过：${report.verdict.problems.join('；') || '模型未指出具体问题'}`);
      }
      for (const action of targets) completed.delete(action);
      if (workDir) invalidateAtlasRows(workDir, targets, report.verdict.problems);
      for (const action of targets) {
        const repaired = await generateAtlasActionRow({
          action,
          base,
          config,
          execute,
          matte,
          runDir: join(runDir, 'repair'),
          costs,
          initialProblems: report.verdict.problems,
        });
        completed.set(action, repaired);
        if (workDir) {
          saveAtlasRow(workDir, action, repaired.frames);
          saveAtlasRowProblems(workDir, action, []);
        }
        rows = rows.map((row) => (row.action === action ? repaired : row));
      }
      built = await composeAndWrite(runDir, rows, input);
      compose = built.compose;
      atlasPng = built.atlasPng;
      report = await evaluateAtlasQa(input.vision, config, atlasPng, runDir);
      if (report.verdict && !report.verdict.ok) {
        const retryTargets = repairActions(report.verdict);
        for (const action of retryTargets) completed.delete(action);
        if (workDir) invalidateAtlasRows(workDir, retryTargets, report.verdict.problems);
        throw new Error(`图集视觉质检修补后仍未通过：${report.verdict.problems.join('；') || '模型未指出具体问题'}`);
      }
    }
  } catch (error) {
    compose = undefined;
    atlasPng = undefined;
    failure = describeError(error);
    if (workDir && !baseImage) saveAtlasRowProblems(workDir, 'base', [failure]);
  }

  const error = failure ? redactUrlsInText(failure) : undefined;
  const actualCostCny = costs.total();
  const resultFile = atlasPng
    ? (input.runsDir
        ? join(runDir, 'result.png')
        : relative(ROOT, join(runDir, 'result.png')).replaceAll('\\', '/'))
    : undefined;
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
    status: compose ? 'succeeded' : 'failed',
    estimatedCostCny: plan.estimatedCostCny,
    ...(actualCostCny !== undefined ? { actualCostCny } : {}),
    ...(resultFile ? { resultFile } : {}),
    ...(error ? { error } : {}),
    estimatedSummary: `桌宠图集 ${slotLabel} · ${config.relay.model}`,
    cols: PET_ATLAS_COLS,
    rows: PET_ATLAS_ROWS,
    ...(atlasPng ? { width: PET_ATLAS_W, height: PET_ATLAS_H } : {}),
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  const failedActions = compose
    ? undefined
    : baseImage
      ? ATLAS_GENERATED_ACTIONS.filter((action) => !completed.has(action))
      : [...ATLAS_GENERATED_ACTIONS];
  return {
    record,
    ...(compose ? { skin: compose } : {}),
    ...(atlasPng ? { atlasPng } : {}),
    ...(failedActions ? { failedActions } : {}),
  };
}
