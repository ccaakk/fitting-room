import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, relayEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from '../../http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from '../../ledger.ts';
import type { OotdIdentityReference, OotdSource } from '../../ootd.ts';
import { downloadGenerated } from '../../pose-gen.ts';
import { actualRelayCost, runRelayRequest, sanitizeRelayRequest } from '../../providers/relay-media.ts';
import { RunBlockedError } from '../../run-service.ts';
import type { RunRecorder } from '../../run-store.ts';
import type { OotdSpriteRunRecord, ProviderRunResult } from '../../types.ts';
import { assertPetMatteReady, mattePetPng } from '../matte.ts';
import {
  PET_ACTION_COLS,
  PET_ACTION_ROWS,
} from './layout.ts';
import { buildPetActionSheetRequest } from './prompt.ts';
import {
  composePetActionSkin,
  normalizePetActionSheet,
  slicePetActionSheet,
  type NormalizedPetActionSheet,
  type PetActionSkinResult,
} from './compose.ts';

export type PetActionSheetExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;
export type PetMatteFn = (png: Buffer) => Promise<Buffer>;

export interface PetActionSheetInput {
  sourceRunId: string;
  /** 一套多拍来源才有搭配集 ID；历史结果来源不传。 */
  setId?: string;
  slot: string;
  slotLabel: string;
  shot: OotdSource;
  identity?: OotdIdentityReference;
  config: AppConfig;
  skinId: string;
  displayName: string;
  execute?: PetActionSheetExecutor;
  matte?: PetMatteFn;
  runsDir?: string;
  recordLedger?: (record: OotdSpriteRunRecord) => void;
  recorder?: RunRecorder;
}

export interface PetActionSheetOutcome {
  record: OotdSpriteRunRecord;
  skin?: PetActionSkinResult;
  sheetPng?: Buffer;
  width?: number;
  height?: number;
}

function makePetSheetRunId(slot: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `petsheet-${slot.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 生成前的环境检查：生图 Key 必填；用内部 matte 服务时还要求配置 MATTE_URL（测试注入 matte 时免检）。 */
export function assertPetActionSheetReady(config: AppConfig, options: { matte?: boolean } = {}): void {
  if (!config.relay.apiKey) throw new RunBlockedError('生成桌宠动作表需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  if (options.matte !== false) assertPetMatteReady();
}

/**
 * 生成一张 8×5（40 格）桌宠动作表并合成 momoyu 皮肤：1 次生图 + 40 次内部抠图（不计外部费用）。
 * 复用 sprite 类运行记录走额度预留/结算与账本，失败也会结算。
 */
export async function runPetActionSheet(input: PetActionSheetInput): Promise<PetActionSheetOutcome> {
  const { config, slot } = input;
  assertPetActionSheetReady(config, { matte: !input.matte });

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const slotLabel = input.slotLabel || slot;
  const runId = makePetSheetRunId(slot);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = relayEstimateCostCny(config.relay);

  input.recorder?.reserve({
    runId,
    kind: 'sprite',
    provider: 'relay',
    model: config.relay.model,
    version: config.relay.version,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let sheet: NormalizedPetActionSheet | undefined;
  let skin: PetActionSkinResult | undefined;

  try {
    const body = buildPetActionSheetRequest(input.shot, config.relay, input.identity);
    writeJson(join(runDir, 'request.json'), sanitizeRelayRequest(body));
    const execute = input.execute ?? runRelayRequest;
    result = await execute(config, body);
    if (result.status === 'succeeded' && result.resultUrl) {
      const downloaded = await downloadGenerated(result.resultUrl);
      sheet = await normalizePetActionSheet(downloaded);
      writeFileSync(join(runDir, 'result.png'), sheet.png);

      const cells = await slicePetActionSheet(sheet.png);
      const matte = input.matte ?? ((png: Buffer) => mattePetPng(png));
      const mattedCells = await mapWithLimit(cells, 2, (cell) => matte(cell));
      skin = await composePetActionSkin({ cells: mattedCells, slug: input.skinId, displayName: input.displayName });
    } else if (result.status === 'succeeded') {
      throw new Error('中转返回成功但没有结果图片地址');
    }
  } catch (error) {
    skin = undefined;
    result = {
      ...result,
      status: 'failed',
      error: result.status === 'succeeded'
        ? `云端生成成功但桌宠动作表处理失败：${describeError(error)}`
        : (result.error ?? describeError(error)),
    };
  }

  let resultFile: string | undefined;
  if (sheet) {
    const absolute = join(runDir, 'result.png');
    resultFile = input.runsDir ? absolute : relative(ROOT, absolute).replaceAll('\\', '/');
  }
  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    }),
  );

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
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    resultFile,
    error,
    estimatedSummary: `桌宠动作表 ${slotLabel} · ${config.relay.model}`,
    cols: PET_ACTION_COLS,
    rows: PET_ACTION_ROWS,
    ...(sheet ? { width: sheet.width, height: sheet.height } : {}),
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, ...(skin ? { skin } : {}), ...(sheet ? { sheetPng: sheet.png, width: sheet.width, height: sheet.height } : {}) };
}