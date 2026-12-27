import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { visionEstimateCostCny, type AppConfig } from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { actualRelayCost } from './providers/relay-media.ts';
import {
  buildVisionChatBody,
  runChatCompletionStream,
  sanitizeChatRequest,
  type ChatCompletionResult,
  type ChatCompletionStreamOptions,
} from './providers/relay-vision.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { WardrobeRunRecord } from './types.ts';
import {
  assertVisionReady,
  buildVisionPrompt,
  cropCandidate,
  legwearAuditWarnings,
  parseVisionOutput,
  planVisionCandidates,
  resolvePoseReferenceRect,
  VisionCandidateStreamPlanner,
  type CropRect,
  type VisionAction,
  type VisionCandidate,
  type VisionCandidatePlan,
} from './wardrobe-vision.ts';
import { VisionJsonStreamParser } from './vision-stream-json.ts';

export interface VisionStreamParseInput {
  image: Buffer;
  config: AppConfig;
  /** 测试注入流式模型调用。 */
  executeStream?: VisionStreamExecutor;
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  recorder?: RunRecorder;
  signal?: AbortSignal;
}

export type VisionStreamExecutor = (
  config: AppConfig,
  body: Record<string, unknown>,
  options: ChatCompletionStreamOptions,
) => Promise<ChatCompletionResult>;

export type VisionStreamEvent =
  | { type: 'start'; runId: string; model: string }
  | { type: 'candidate'; index: number; candidate: VisionCandidate }
  | {
      type: 'done';
      warnings: string[];
      action: VisionAction | null;
      poseReference?: Buffer;
      record: WardrobeRunRecord;
    }
  | { type: 'error'; error: string; record: WardrobeRunRecord };

/** 模型文本分片队列：模型请求与消费/裁剪并行，先到的分片先处理。 */
class AsyncTextQueue {
  private items: string[] = [];
  private waiters: Array<(value: string | undefined) => void> = [];
  private closed = false;

  push(item: string): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(item);
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length > 0) this.waiters.shift()!(undefined);
  }

  next(): Promise<string | undefined> {
    if (this.items.length > 0) return Promise.resolve(this.items.shift());
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeVisionRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `vision-${stamp}-${suffix}`;
}

interface StreamRunContext {
  config: AppConfig;
  visionModel: string;
  runId: string;
  runDir: string;
  startedAtMs: number;
  startedAt: string;
  estimatedCostCny: number;
  normalized: Buffer;
  width: number;
  height: number;
  recorder?: RunRecorder;
  recordLedger?: (record: WardrobeRunRecord) => void;
}

async function prepareStreamRun(input: VisionStreamParseInput): Promise<StreamRunContext> {
  const { config } = input;
  assertVisionReady(config);
  const visionModel = config.relay.visionModel!.trim();

  let normalized: Buffer;
  try {
    normalized = await normalizeUploadImage(input.image);
  } catch (error) {
    throw new RunBlockedError(describeError(error), 400);
  }
  const meta = await sharp(normalized).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) throw new RunBlockedError('上传内容不是可识别的图片', 400);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makeVisionRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = visionEstimateCostCny(config.relay);

  input.recorder?.reserve({
    runId,
    kind: 'vision',
    provider: 'relay',
    model: visionModel,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  return {
    config,
    visionModel,
    runId,
    runDir,
    startedAtMs,
    startedAt,
    estimatedCostCny,
    normalized,
    width,
    height,
    ...(input.recorder ? { recorder: input.recorder } : {}),
    ...(input.recordLedger ? { recordLedger: input.recordLedger } : {}),
  };
}

interface FinalizeParams {
  status: 'succeeded' | 'failed';
  itemCount: number;
  error?: string;
  providerTaskId?: string;
  usage?: unknown;
  raw?: unknown;
}

function finalizeStreamRun(context: StreamRunContext, params: FinalizeParams): WardrobeRunRecord {
  const error = params.error ? redactUrlsInText(params.error) : undefined;
  writeJson(
    join(context.runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: params.providerTaskId,
      status: params.status,
      usage: params.usage,
      error,
      raw: params.raw,
    }),
  );
  const record: WardrobeRunRecord = {
    kind: 'vision',
    runId: context.runId,
    provider: 'relay',
    model: context.visionModel,
    startedAt: context.startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - context.startedAtMs,
    status: params.status,
    estimatedCostCny: context.estimatedCostCny,
    actualCostCny: actualRelayCost(params.usage),
    ...(params.providerTaskId ? { providerTaskId: params.providerTaskId } : {}),
    ...(error ? { error } : {}),
    estimatedSummary: `视觉识别 ${params.itemCount} 件 · ${context.visionModel}`,
    itemCount: params.itemCount,
  };
  writeJson(join(context.runDir, 'summary.json'), record);
  if (context.recorder) context.recorder.settle(record);
  else (context.recordLedger ?? appendLedger)(record);
  return record;
}

/**
 * 流式照片解析：模型一边输出，一边把已识别的单品裁剪并通过 candidate 事件发出；
 * 结束时用整批规则校验并补全提示/动作。调用方中途 return 会中止上游请求并按失败结算。
 */
export async function* streamWardrobeVisionParse(
  input: VisionStreamParseInput,
): AsyncGenerator<VisionStreamEvent, void, void> {
  const context = await prepareStreamRun(input);
  const abortController = new AbortController();
  const onExternalAbort = (): void => abortController.abort();
  if (input.signal) {
    if (input.signal.aborted) abortController.abort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let settled: WardrobeRunRecord | undefined;
  let modelPromise: Promise<ChatCompletionResult> | undefined;
  const emittedCandidates: VisionCandidate[] = [];
  const emittedPlans: VisionCandidatePlan[] = [];
  const plannedItems: VisionCandidatePlan[] = [];
  const cropWarnings: string[] = [];

  const finalize = (params: FinalizeParams): WardrobeRunRecord => {
    if (settled) return settled;
    settled = finalizeStreamRun(context, params);
    return settled;
  };

  try {
    yield { type: 'start', runId: context.runId, model: context.visionModel };

    const prompt = buildVisionPrompt();
    const imageDataUrl = `data:image/jpeg;base64,${context.normalized.toString('base64')}`;
    const body = buildVisionChatBody(
      { model: context.visionModel, prompt, imageDataUrl },
      { stream: true, includeUsage: true },
    );
    writeJson(join(context.runDir, 'request.json'), sanitizeChatRequest(body));

    const queue = new AsyncTextQueue();
    const execute = input.executeStream ?? runChatCompletionStream;
    modelPromise = Promise.resolve()
      .then(() =>
        execute(context.config, body, {
          signal: abortController.signal,
          onContent: (delta) => queue.push(delta),
        }),
      )
      .then(
        (result) => {
          queue.close();
          return result;
        },
        (error: unknown) => {
          queue.close();
          return {
            status: 'failed' as const,
            totalLatencyMs: Date.now() - context.startedAtMs,
            error: describeError(error),
          };
        },
      );

    const parser = new VisionJsonStreamParser();
    const planner = new VisionCandidateStreamPlanner(context.width, context.height);

    const cropPlan = async (plan: VisionCandidatePlan): Promise<VisionStreamEvent | undefined> => {
      plannedItems.push(plan);
      try {
        const rect: CropRect | null = plan.rect;
        const image = rect ? await cropCandidate(context.normalized, rect) : context.normalized;
        const candidate: VisionCandidate = {
          subcategory: plan.subcategory,
          category: plan.category,
          color: plan.color,
          ...(plan.garmentAttributes ? { garmentAttributes: plan.garmentAttributes } : {}),
          ...(plan.legsBare !== undefined ? { legsBare: plan.legsBare } : {}),
          cropped: rect !== null,
          image,
        };
        const index = emittedCandidates.length;
        emittedCandidates.push(candidate);
        emittedPlans.push(plan);
        return { type: 'candidate', index, candidate };
      } catch (error) {
        cropWarnings.push(`一件单品的裁剪失败，已跳过：${describeError(error)}`);
        return undefined;
      }
    };

    const consumeDelta = async (delta: string): Promise<VisionStreamEvent[]> => {
      const ready: VisionCandidatePlan[] = [];
      for (const event of parser.push(delta)) {
        if (event.type === 'field') {
          if (event.key === 'subject') ready.push(...planner.setSubject(event.value));
          else if (event.key === 'legwearCheck') planner.setLegwearCheck(event.value);
        } else if (event.type === 'item') {
          ready.push(...planner.pushItem(event.value));
        } else if (event.type === 'itemsClosed') {
          ready.push(...planner.closeItems());
        } else if (event.type === 'rootClosed') {
          ready.push(...planner.finish(undefined));
        }
      }
      const out: VisionStreamEvent[] = [];
      for (const plan of ready) {
        const event = await cropPlan(plan);
        if (event) out.push(event);
      }
      return out;
    };

    for (;;) {
      const delta = await queue.next();
      if (delta === undefined) break;
      for (const event of await consumeDelta(delta)) yield event;
    }

    const result = await modelPromise;

    const fail = (message: string): VisionStreamEvent => {
      const error = redactUrlsInText(message);
      const record = finalize({
        status: 'failed',
        itemCount: emittedCandidates.length,
        error,
        providerTaskId: result.providerTaskId,
        usage: result.usage,
        raw: result.rawFinal ?? result.rawSubmit,
      });
      return { type: 'error', error, record };
    };

    if (result.status !== 'succeeded') {
      yield fail(result.error ?? '照片解析失败，请重试');
      return;
    }

    const parsed = parseVisionOutput(result.content ?? '');
    if (!parsed.ok) {
      yield fail(parsed.error);
      return;
    }

    // 正常路径下 itemsClosed 已释放全部候选；模型缺字段/扫描遗漏时在这里兜底。
    for (const plan of planner.finish(parsed.subject)) {
      const event = await cropPlan(plan);
      if (event) yield event;
    }

    const batchPlan = planVisionCandidates(parsed.items, context.width, context.height, parsed.subject, parsed.legwearCheck);
    const warnings = [...batchPlan.warnings];
    warnings.push(...legwearAuditWarnings(parsed.legwearCheck, batchPlan.candidates, parsed.subject));
    if (JSON.stringify(plannedItems) !== JSON.stringify(batchPlan.candidates)) {
      warnings.push('流式识别结果与整批校验不一致，请核对已加入衣柜的单品');
    }
    warnings.push(...cropWarnings);

    if (plannedItems.length > 0 && emittedCandidates.length === 0) {
      yield fail('单品裁剪失败，请重试');
      return;
    }

    const action = parsed.subject && parsed.subject.type !== 'person' ? null : parsed.action;
    let poseReference: Buffer | undefined;
    if (action) {
      try {
        const rect = resolvePoseReferenceRect(parsed.subject, action.props, context.width, context.height);
        poseReference = await cropCandidate(
          context.normalized,
          rect ?? { left: 0, top: 0, width: context.width, height: context.height },
        );
      } catch {
        poseReference = undefined;
      }
    }

    const record = finalize({
      status: 'succeeded',
      itemCount: emittedCandidates.length,
      providerTaskId: result.providerTaskId,
      usage: result.usage,
      raw: result.rawFinal ?? result.rawSubmit,
    });
    yield {
      type: 'done',
      warnings,
      action,
      ...(poseReference ? { poseReference } : {}),
      record,
    };
  } catch (error) {
    if (!settled) {
      const message = redactUrlsInText(describeError(error));
      const record = finalize({
        status: 'failed',
        itemCount: emittedCandidates.length,
        error: message,
      });
      yield { type: 'error', error: message, record };
    }
  } finally {
    input.signal?.removeEventListener('abort', onExternalAbort);
    if (!settled) {
      abortController.abort();
      finalize({
        status: 'failed',
        itemCount: emittedCandidates.length,
        error: '视觉模型请求已取消',
      });
      if (modelPromise) void modelPromise.catch(() => {});
    }
  }
}