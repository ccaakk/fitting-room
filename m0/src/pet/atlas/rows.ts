import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../../config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from '../../http.ts';
import type { OotdIdentityReference, OotdSource } from '../../ootd.ts';
import { downloadGenerated } from '../../pose-gen.ts';
import { actualRelayCost, sanitizeRelayRequest } from '../../providers/relay-media.ts';
import type { ProviderRunResult } from '../../types.ts';
import { cutoutAtlasCell, sliceAtlasRowStrip } from './chroma.ts';
import { buildAtlasBaseRequest, buildAtlasRowRequest, buildAtlasRunningHalfRequest } from './prompt.ts';
import { sliceAtlasRunningHalf } from './running-split.ts';
import { PET_ATLAS_MAX_BASE_RETRIES, PET_ATLAS_MAX_ROW_RETRIES } from './plan.ts';

export type PetAtlasExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;
export type PetMatteFn = (png: Buffer) => Promise<Buffer>;

export interface AtlasCostTracker {
  add(usage: unknown): void;
  total(): number | undefined;
}

export function createCostTracker(): AtlasCostTracker {
  let total = 0;
  let seen = false;
  return {
    add(usage: unknown) {
      const cost = actualRelayCost(usage);
      if (cost === undefined) return;
      total += cost;
      seen = true;
    },
    total() {
      return seen ? Math.round(total * 10000) / 10000 : undefined;
    },
  };
}

export function mapWithLimit<T, R>(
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
  return Promise.all(workers).then(() => results);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeResponseJson(path: string, result: ProviderRunResult): void {
  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    path,
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    }),
  );
}

async function executeSafely(
  execute: PetAtlasExecutor,
  config: AppConfig,
  body: Record<string, unknown>,
): Promise<ProviderRunResult> {
  try {
    return await execute(config, body);
  } catch (error) {
    return { status: 'failed', totalLatencyMs: 0, error: describeError(error) };
  }
}

export interface AtlasBaseInput {
  shot: OotdSource;
  identity?: OotdIdentityReference;
  config: AppConfig;
  execute: PetAtlasExecutor;
  runDir: string;
  costs: AtlasCostTracker;
}

export interface AtlasBaseImage {
  bytes: Buffer;
  mime: string;
}

/** 生成并落盘标准底图；单次失败自动重试 PET_ATLAS_MAX_BASE_RETRIES 次，仍失败才抛错。 */
export async function generateAtlasBase(input: AtlasBaseInput): Promise<AtlasBaseImage> {
  const dir = join(input.runDir, 'base');
  mkdirSync(dir, { recursive: true });
  const body = buildAtlasBaseRequest(input.shot, input.config.relay, input.identity);
  writeJson(join(dir, 'request.json'), sanitizeRelayRequest(body));
  const maxAttempts = 1 + PET_ATLAS_MAX_BASE_RETRIES;
  let lastReason = '生图失败';
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await executeSafely(input.execute, input.config, body);
    input.costs.add(result.usage);
    writeResponseJson(join(dir, 'response.json'), result);
    if (result.status !== 'succeeded' || !result.resultUrl) {
      lastReason = result.status !== 'succeeded' ? (result.error ?? '生图失败') : '中转返回成功但没有结果图片地址';
      continue;
    }
    try {
      const bytes = await downloadGenerated(result.resultUrl);
      writeFileSync(join(dir, 'result.png'), bytes);
      return { bytes, mime: 'image/png' };
    } catch (error) {
      lastReason = describeError(error);
    }
  }
  throw new Error(`标准底图生成失败：${lastReason}（已尝试 ${maxAttempts} 次）`);
}

export interface AtlasRowTask {
  action: string;
  base: AtlasBaseImage;
  config: AppConfig;
  execute: PetAtlasExecutor;
  matte: PetMatteFn;
  runDir: string;
  costs: AtlasCostTracker;
  /** 视觉 QA 要求修补时，首次尝试就带上问题说明。 */
  initialProblems?: readonly string[];
}

export interface AtlasRowResult {
  action: string;
  frames: Buffer[];
  attempts: number;
}

/** 动作行重试耗尽后的错误，附带最后一次质检/生成问题清单。 */
export class AtlasRowError extends Error {
  readonly action: string;
  readonly problems: string[];

  constructor(message: string, action: string, problems: string[]) {
    super(message);
    this.name = 'AtlasRowError';
    this.action = action;
    this.problems = [...problems];
  }
}

function rowPromptOptions(
  attempt: number,
  initialProblems: readonly string[] | undefined,
  lastProblems: readonly string[] | undefined,
): { retry?: number; problems?: readonly string[] } {
  if (attempt === 0) {
    return initialProblems && initialProblems.length > 0
      ? { retry: 1, problems: initialProblems }
      : {};
  }
  return {
    retry: initialProblems && initialProblems.length > 0 ? attempt + 1 : attempt,
    problems: lastProblems ?? ['previous attempt failed quality checks'],
  };
}

interface ImageRequestResult {
  bytes?: Buffer;
  problem?: string;
}

/** 写请求/响应、执行并下载结果图到指定目录；不抛错，失败原因放进 problem。 */
async function requestImage(
  task: AtlasRowTask,
  dir: string,
  body: Record<string, unknown>,
): Promise<ImageRequestResult> {
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'request.json'), sanitizeRelayRequest(body));
  const result = await executeSafely(task.execute, task.config, body);
  task.costs.add(result.usage);
  writeResponseJson(join(dir, 'response.json'), result);
  if (result.status !== 'succeeded' || !result.resultUrl) {
    return { problem: result.status !== 'succeeded' ? (result.error ?? '生图失败') : '中转返回成功但没有结果图片地址' };
  }
  try {
    const bytes = await downloadGenerated(result.resultUrl);
    writeFileSync(join(dir, 'result.png'), bytes);
    return { bytes };
  } catch (error) {
    return { problem: `download failed: ${describeError(error)}` };
  }
}

async function cutoutAndCheck(
  cells: readonly Buffer[],
  matte: PetMatteFn,
): Promise<{ frames: Buffer[]; problems: string[] }> {
  const frames: Buffer[] = [];
  const problems: string[] = [];
  for (let index = 0; index < cells.length; index += 1) {
    const label = `cell ${index + 1}`;
    try {
      const cut = await cutoutAtlasCell(cells[index]!, { matte });
      if (cut.assessment.ok) frames.push(cut.png);
      else problems.push(`${label}: ${cut.assessment.problems.join('；')}`);
    } catch (error) {
      problems.push(`${label}: ${describeError(error)}`);
    }
  }
  return { frames, problems };
}

/**
 * 生成一个动作行的 4×2 拼图并切格、色键抠图、逐格质检。
 * 质检查不过时只重试该行（最多 PET_ATLAS_MAX_ROW_RETRIES 次），重试提示词带上问题说明。
 */
export async function generateAtlasActionRow(task: AtlasRowTask): Promise<AtlasRowResult> {
  const { action, config } = task;
  const dir = join(task.runDir, action);
  mkdirSync(dir, { recursive: true });
  const maxAttempts = 1 + PET_ATLAS_MAX_ROW_RETRIES;
  let lastProblems: string[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const options = rowPromptOptions(attempt, task.initialProblems, lastProblems);
    try {
      let cells: Buffer[];
      if (action === 'running-right') {
        const first = await requestImage(
          task,
          join(dir, 'first'),
          buildAtlasRunningHalfRequest(action, 'first', task.base, undefined, config.relay, options),
        );
        if (!first.bytes) {
          lastProblems = [`generation failed: ${first.problem ?? '第一半程生图失败'}`];
          continue;
        }
        const second = await requestImage(
          task,
          join(dir, 'second'),
          buildAtlasRunningHalfRequest(
            action,
            'second',
            task.base,
            { bytes: first.bytes, mime: 'image/png' },
            config.relay,
            options,
          ),
        );
        if (!second.bytes) {
          lastProblems = [`generation failed: ${second.problem ?? '第二半程生图失败'}`];
          continue;
        }
        cells = [...(await sliceAtlasRunningHalf(first.bytes)), ...(await sliceAtlasRunningHalf(second.bytes))];
      } else {
        const whole = await requestImage(
          task,
          dir,
          buildAtlasRowRequest(action, task.base, config.relay, options),
        );
        if (!whole.bytes) {
          lastProblems = [`generation failed: ${whole.problem ?? '生图失败'}`];
          continue;
        }
        cells = await sliceAtlasRowStrip(whole.bytes);
      }
      const { frames, problems } = await cutoutAndCheck(cells, task.matte);
      if (problems.length === 0 && frames.length === cells.length) {
        return { action, frames, attempts: attempt + 1 };
      }
      lastProblems = problems.length > 0 ? problems : ['row did not produce 8 valid frames'];
    } catch (error) {
      lastProblems = [`strip processing failed: ${describeError(error)}`];
    }
  }
  throw new AtlasRowError(`动作 ${action} 质检不通过：${lastProblems.join('；')}（已尝试 ${maxAttempts} 次）`, action, lastProblems);
}
