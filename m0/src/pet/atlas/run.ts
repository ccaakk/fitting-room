import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import { ROOT, relayEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsInText } from '../../http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from '../../ledger.ts';
import type { OotdIdentityReference, OotdSource } from '../../ootd.ts';
import { runRelayRequest } from '../../providers/relay-media.ts';
import { RunBlockedError } from '../../run-service.ts';
import type { RunRecorder } from '../../run-store.ts';
import type { OotdSpriteRunRecord } from '../../types.ts';
import { assertPetMatteReady, mattePetPng } from '../matte.ts';
import { composeAtlasSkin, type ComposeAtlasResult } from './compose.ts';
import {
  ATLAS_GENERATED_ACTIONS,
  PET_ATLAS_COLS,
  PET_ATLAS_H,
  PET_ATLAS_ROWS,
  PET_ATLAS_W,
} from './layout.ts';
import { buildPetAtlasPlan } from './plan.ts';
import { PET_ATLAS_KEY_COLOR } from './prompt.ts';
import {
  asAtlasVisionOutcome,
  buildAtlasContactSheet,
  runAtlasVisionQa,
  type AtlasQaVerdict,
  type PetAtlasVisionQaOutcome,
} from './qa.ts';
import {
  createCostTracker,
  generateAtlasActionRow,
  generateAtlasBase,
  mapWithLimit,
  type AtlasRowResult,
  type PetAtlasExecutor,
  type PetMatteFn,
} from './rows.ts';

export type PetAtlasVisionFn = (
  config: AppConfig,
  contactSheetPng: Buffer,
) => Promise<AtlasQaVerdict | PetAtlasVisionQaOutcome>;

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
}

export interface PetAtlasOutcome {
  record: OotdSpriteRunRecord;
  skin?: ComposeAtlasResult;
  atlasPng?: Buffer;
}

interface QaReport {
  skipped: boolean;
  verdict?: AtlasQaVerdict;
  error?: string;
  reason?: string;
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

function repairActions(verdict: AtlasQaVerdict): string[] {
  const actions = new Set<string>();
  for (const name of verdict.repairRows) {
    if (name === 'running-left') actions.add('running-right');
    else if (ATLAS_GENERATED_ACTIONS.includes(name)) actions.add(name);
  }
  return [...actions];
}

async function evaluateAtlasQa(
  visionFn: PetAtlasVisionFn | false | undefined,
  config: AppConfig,
  atlasPng: Buffer,
  runDir: string,
): Promise<QaReport> {
  const qaDir = join(runDir, 'qa');
  mkdirSync(qaDir, { recursive: true });
  if (visionFn === false) {
    const report: QaReport = { skipped: true, reason: '已禁用图集视觉质检' };
    writeJson(join(qaDir, 'report.json'), report);
    return report;
  }
  const contactSheet = await buildAtlasContactSheet(atlasPng);
  writeFileSync(join(qaDir, 'contact-sheet.png'), contactSheet);
  let raw: AtlasQaVerdict | PetAtlasVisionQaOutcome;
  try {
    raw = await (visionFn ?? runAtlasVisionQa)(config, contactSheet);
  } catch (error) {
    raw = { skipped: false, error: describeError(error) };
  }
  const outcome = asAtlasVisionOutcome(raw);
  const report: QaReport = {
    skipped: outcome.skipped,
    ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
  };
  writeJson(join(qaDir, 'report.json'), report);
  return report;
}

async function composeAndWrite(
  runDir: string,
  rows: readonly AtlasRowResult[],
  input: PetAtlasInput,
): Promise<{ compose: ComposeAtlasResult; atlasPng: Buffer }> {
  const compose = await composeAtlasSkin({
    rows: rows.map(({ action, frames }) => ({ action, frames })),
    slug: input.skinId,
    displayName: input.displayName,
    ...(input.description ? { description: input.description } : {}),
  });
  const webp = compose.files.get('spritesheet.webp');
  if (!webp) throw new Error('图集合成失败：缺少 spritesheet.webp');
  const atlasPng = await sharp(webp).png().toBuffer();
  writeFileSync(join(runDir, 'result.png'), atlasPng);
  writeFileSync(join(runDir, 'spritesheet.webp'), webp);
  writeJson(join(runDir, 'atlas-summary.json'), {
    cols: PET_ATLAS_COLS,
    rows: PET_ATLAS_ROWS,
    width: PET_ATLAS_W,
    height: PET_ATLAS_H,
    keyColor: PET_ATLAS_KEY_COLOR,
    ...compose.report,
  });
  return { compose, atlasPng };
}

/**
 * 生成 8×9 桌宠精灵图集：1 张标准底图 + 8 个动作行（每行 4×2 拼图）→ 逐格色键抠图与质检
 * → 合成 spritesheet.webp / atlas.json 与 momoyu 兼容的 72 帧 + pet.json。
 * 某行质检不过只重试该行；视觉 QA 不通过时只重生成被点名的行。失败也结算记录。
 */
export async function runPetAtlas(input: PetAtlasInput): Promise<PetAtlasOutcome> {
  const { config, slot } = input;
  assertPetAtlasReady(config, { matte: !input.matte });
  const plan = buildPetAtlasPlan(config.relay);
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

  try {
    const base = await generateAtlasBase({
      shot: input.shot,
      ...(input.identity ? { identity: input.identity } : {}),
      config,
      execute,
      runDir,
      costs,
    });
    let rows = await mapWithLimit(ATLAS_GENERATED_ACTIONS, 3, (action) =>
      generateAtlasActionRow({ action, base, config, execute, matte, runDir, costs }),
    );
    let built = await composeAndWrite(runDir, rows, input);
    compose = built.compose;
    atlasPng = built.atlasPng;

    let report = await evaluateAtlasQa(input.vision, config, atlasPng, runDir);
    if (report.verdict && !report.verdict.ok) {
      const targets = repairActions(report.verdict);
      if (targets.length === 0) {
        throw new Error(`图集视觉质检未通过：${report.verdict.problems.join('；') || '模型未指出具体问题'}`);
      }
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
        rows = rows.map((row) => (row.action === action ? repaired : row));
      }
      built = await composeAndWrite(runDir, rows, input);
      compose = built.compose;
      atlasPng = built.atlasPng;
      report = await evaluateAtlasQa(input.vision, config, atlasPng, runDir);
      if (report.verdict && !report.verdict.ok) {
        throw new Error(`图集视觉质检修补后仍未通过：${report.verdict.problems.join('；') || '模型未指出具体问题'}`);
      }
    }
  } catch (error) {
    compose = undefined;
    atlasPng = undefined;
    failure = describeError(error);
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
  return {
    record,
    ...(compose ? { skin: compose } : {}),
    ...(atlasPng ? { atlasPng } : {}),
  };
}
