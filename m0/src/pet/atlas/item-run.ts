import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { relayEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsInText } from '../../http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from '../../ledger.ts';
import { runRelayRequest } from '../../providers/relay-media.ts';
import type { RunRecorder } from '../../run-store.ts';
import type { OotdSpriteRunRecord } from '../../types.ts';
import { mattePetPng } from '../matte.ts';
import { accumulatePetSkinCost } from '../skins.ts';
import type { PetSkinSource } from '../start-source.ts';
import { ATLAS_DRAFT_BASE, isAtlasDraftItemKey, isAtlasDraftItemReady } from './draft.ts';
import { PET_ATLAS_COLS, PET_ATLAS_ROWS } from './layout.ts';
import { buildPetAtlasPlan } from './plan.ts';
import type { PetAtlasVisionFn } from './qa.ts';
import {
  AtlasRowError,
  createCostTracker,
  generateAtlasActionRow,
  generateAtlasBase,
  type AtlasRowTask,
  type PetAtlasExecutor,
  type PetMatteFn,
} from './rows.ts';
import { generateRunningSlot } from './running-row.ts';
import {
  parseRunningSlotDraftKey,
  RUNNING_ROW_ACTION,
  RUNNING_SLOT_NAMES,
  runningSlotDraftKey,
} from './running-slots.ts';
import { assertPetAtlasReady } from './runtime.ts';
import {
  loadAtlasBase,
  loadAtlasRowProblems,
  removeAtlasPreview,
  saveAtlasBase,
  saveAtlasRow,
  saveAtlasRowProblems,
  saveRunningSlot,
} from './work.ts';

export interface GenerateAtlasItemInput {
  skinId: string;
  displayName: string;
  itemKey: string;
  workDir: string;
  petsDir: string;
  sourceRunId: string;
  setId?: string;
  slot: string;
  slotLabel: string;
  /** 生成标准底图需要来源图片；动作行只用 work 里的底图。 */
  source?: PetSkinSource;
  config: AppConfig;
  runsDir?: string;
  execute?: PetAtlasExecutor;
  matte?: PetMatteFn;
  vision?: PetAtlasVisionFn | false;
  recorder?: RunRecorder;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
}

export interface GenerateAtlasItemOutcome {
  itemKey: string;
  ok: boolean;
  cached?: boolean;
  record?: OotdSpriteRunRecord;
  error?: string;
  problems?: string[];
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeItemRunId(slot: string, itemKey: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  // itemKey 可能含冒号（running-right:A1），Windows 路径里换成下划线。
  const item = itemKey === ATLAS_DRAFT_BASE ? 'base' : `row-${itemKey.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  return `petatlas-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-${item}-${stamp}-${suffix}`;
}

function itemSummaryLabel(itemKey: string): string {
  if (itemKey === ATLAS_DRAFT_BASE) return '标准底图';
  const slot = parseRunningSlotDraftKey(itemKey);
  if (slot) return `向右跑单帧 ${slot}`;
  if (itemKey === RUNNING_ROW_ACTION) return '向右跑单帧';
  return `动作行 ${itemKey}`;
}

function runningSlotTask(
  input: GenerateAtlasItemInput,
  baseBytes: Buffer,
  execute: PetAtlasExecutor,
  matte: PetMatteFn,
  runDir: string,
  costs: ReturnType<typeof createCostTracker>,
  initialProblems: readonly string[] | undefined,
): AtlasRowTask {
  return {
    action: RUNNING_ROW_ACTION,
    base: { bytes: baseBytes, mime: 'image/png' },
    config: input.config,
    execute,
    matte,
    runDir,
    costs,
    ...(initialProblems ? { initialProblems } : {}),
  };
}

/**
 * 生成或重试 12 项中的单项：已完成项直接复用；任务本身只跑指定底图/动作行/跑步单帧并立即落盘。
 * 生图/抠图失败作为业务结果返回 ok:false 并保存原因，仍结算一条失败 run 记录。
 */
export async function generateAtlasItem(input: GenerateAtlasItemInput): Promise<GenerateAtlasItemOutcome> {
  const { config, itemKey, workDir } = input;
  if (!isAtlasDraftItemKey(itemKey)) throw new Error(`未知的图集生成项：${itemKey}`);
  if (await isAtlasDraftItemReady(workDir, itemKey)) {
    return { itemKey, ok: true, cached: true };
  }
  assertPetAtlasReady(config, { matte: !input.matte });
  let baseBytes: Buffer | undefined;
  if (itemKey === ATLAS_DRAFT_BASE) {
    if (!input.source) throw new Error('缺少桌宠来源图片，无法生成标准底图');
  } else {
    baseBytes = loadAtlasBase(workDir);
    if (!baseBytes) throw new Error('标准底图尚未生成，请先生成标准底图');
  }

  const runsRoot = input.runsDir ?? RUNS_DIR;
  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runId = makeItemRunId(input.slot, itemKey);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const plan = buildPetAtlasPlan(config.relay,
    itemKey === ATLAS_DRAFT_BASE
      ? { baseCalls: 1, rowCalls: 0, visionCalls: 0 }
      : itemKey === RUNNING_ROW_ACTION
        ? { baseCalls: 0, rowCalls: 0, runningRowCalls: 1, visionCalls: 0 }
        : { baseCalls: 0, rowCalls: 1, visionCalls: 0 });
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

  const execute = input.execute ?? runRelayRequest;
  const matte = input.matte ?? ((png: Buffer) => mattePetPng(png));
  const costs = createCostTracker();
  let ok = false;
  let errorMessage: string | undefined;
  let problems: string[] | undefined;
  try {
    removeAtlasPreview(workDir, itemKey);
    if (itemKey === ATLAS_DRAFT_BASE) {
      const source = input.source!;
      const image = await generateAtlasBase({
        shot: { bytes: source.shotBytes, mime: source.shotMime },
        ...(source.identity ? { identity: source.identity } : {}),
        config,
        execute,
        runDir,
        costs,
      });
      saveAtlasBase(workDir, image.bytes);
      saveAtlasRowProblems(workDir, ATLAS_DRAFT_BASE, []);
      removeAtlasPreview(workDir, ATLAS_DRAFT_BASE);
    } else if (parseRunningSlotDraftKey(itemKey)) {
      const slot = parseRunningSlotDraftKey(itemKey)!;
      const initialProblems = loadAtlasRowProblems(workDir, itemKey);
      const generated = await generateRunningSlot(
        runningSlotTask(input, baseBytes!, execute, matte, runDir, costs, initialProblems),
        slot,
      );
      saveRunningSlot(workDir, slot, generated.png);
      saveAtlasRowProblems(workDir, itemKey, []);
      removeAtlasPreview(workDir, itemKey);
      if (await isAtlasDraftItemReady(workDir, RUNNING_ROW_ACTION)) {
        saveAtlasRowProblems(workDir, RUNNING_ROW_ACTION, []);
      }
    } else if (itemKey === RUNNING_ROW_ACTION) {
      const initialProblems = loadAtlasRowProblems(workDir, itemKey);
      const failedProblems: string[] = [];
      for (const name of RUNNING_SLOT_NAMES) {
        const slotKey = runningSlotDraftKey(name);
        if (await isAtlasDraftItemReady(workDir, slotKey)) continue;
        try {
          const generated = await generateRunningSlot(
            runningSlotTask(input, baseBytes!, execute, matte, runDir, costs, initialProblems),
            name,
          );
          saveRunningSlot(workDir, name, generated.png);
          saveAtlasRowProblems(workDir, slotKey, []);
          removeAtlasPreview(workDir, slotKey);
        } catch (error) {
          const slotProblems = error instanceof AtlasRowError
            ? error.problems
            : [`${name}: ${describeError(error)}`];
          saveAtlasRowProblems(workDir, slotKey, slotProblems);
          removeAtlasPreview(workDir, slotKey);
          failedProblems.push(...slotProblems);
        }
      }
      if (failedProblems.length > 0) {
        throw new AtlasRowError(
          `动作 ${RUNNING_ROW_ACTION} 有单帧未通过：${failedProblems.join('；')}`,
          RUNNING_ROW_ACTION,
          failedProblems,
        );
      }
      saveAtlasRowProblems(workDir, itemKey, []);
      removeAtlasPreview(workDir, itemKey);
    } else {
      const initialProblems = loadAtlasRowProblems(workDir, itemKey);
      const row = await generateAtlasActionRow({
        action: itemKey,
        base: { bytes: baseBytes!, mime: 'image/png' },
        config,
        execute,
        matte,
        runDir,
        costs,
        ...(initialProblems ? { initialProblems } : {}),
      });
      saveAtlasRow(workDir, itemKey, row.frames);
      saveAtlasRowProblems(workDir, itemKey, []);
      removeAtlasPreview(workDir, itemKey);
    }
    ok = true;
  } catch (error) {
    errorMessage = describeError(error);
    problems = error instanceof AtlasRowError ? error.problems : [errorMessage];
    saveAtlasRowProblems(workDir, itemKey, problems);
    removeAtlasPreview(workDir, itemKey);
  }

  const actualCostCny = costs.total();
  const finalError = errorMessage ? redactUrlsInText(errorMessage) : undefined;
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
    status: ok ? 'succeeded' : 'failed',
    estimatedCostCny: plan.estimatedCostCny,
    ...(actualCostCny !== undefined ? { actualCostCny } : {}),
    ...(finalError ? { error: finalError } : {}),
    estimatedSummary: `桌宠图集 ${input.displayName} · ${itemSummaryLabel(itemKey)}`,
    cols: PET_ATLAS_COLS,
    rows: PET_ATLAS_ROWS,
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  accumulatePetSkinCost(input.petsDir, input.skinId, actualCostCny);
  return {
    itemKey,
    ok,
    record,
    ...(finalError ? { error: finalError } : {}),
    ...(problems ? { problems } : {}),
  };
}
