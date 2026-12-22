import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, type AppConfig, type RelayConfig } from './config.ts';
import { POSE_ASPECT_RATIO, POSE_RESOLUTION, RESULT_IMAGE_MAX_BYTES, buildPosePrompt } from './core/pose-prompt.ts';
import { buildRelayParamsSpec, materializeRelayParams } from './core/relay.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import type { ModelStyle } from './models.ts';
import type { PosePreset } from './model-presets.ts';
import {
  runRelayMedia,
  sanitizeRelayRequest,
  toDataUrl,
} from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { PoseRunRecord, ProviderRunResult } from './types.ts';

export { POSE_ASPECT_RATIO, POSE_RESOLUTION, buildPosePrompt } from './core/pose-prompt.ts';
const RESULT_MAX_BYTES = RESULT_IMAGE_MAX_BYTES;

export interface PoseSource {
  bytes: Buffer;
  mime: string;
}

export type PoseExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

function fail(message: string): never {
  throw new Error(`[pose] ${message}`);
}

export function buildPoseRequest(
  preset: PosePreset,
  source: PoseSource,
  config: RelayConfig,
  style: ModelStyle = 'original',
  preservePrompt = '',
): Record<string, unknown> {
  if (source.bytes.length === 0) fail('原图为空');
  if (source.bytes.length > RESULT_MAX_BYTES) fail('原图超过 10MB 限制');

  const spec = buildRelayParamsSpec({
    model: config.model,
    prompt: buildPosePrompt(preset, style, preservePrompt),
    version: config.version,
    aspectRatio: POSE_ASPECT_RATIO,
    resolution: POSE_RESOLUTION,
  });
  return { model: spec.model, prompt: spec.prompt, params: materializeRelayParams(spec, [toDataUrl(source.bytes, source.mime)]) };
}

/** 调用前检查凭证；缺 Key 时抛 RunBlockedError（400）。 */
export function assertPoseReady(config: AppConfig): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成姿势需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

async function downloadGenerated(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载生成图片失败 HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > RESULT_MAX_BYTES) throw new Error('生成的图片超过 10MB 限制');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('下载的生成图片为空');
  if (bytes.length > RESULT_MAX_BYTES) throw new Error('生成的图片超过 10MB 限制');
  return bytes;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makePoseRunId(modelId: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `pose-${modelId.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

export interface PoseGenerationInput {
  modelId: string;
  preset: PosePreset;
  source: PoseSource;
  config: AppConfig;
  /** 由服务端从模特记录决定，不能由网页请求直接指定。 */
  style?: ModelStyle;
  /** 导入模特时填写的保真补充关键词，由服务端从模特记录读取。 */
  preservePrompt?: string;
  /** 测试注入；默认走真实中转。 */
  execute?: PoseExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: PoseRunRecord) => void;
}

export interface PoseGenerationOutcome {
  record: PoseRunRecord;
  /** 成功时为规范化后的 JPEG；失败时为空。 */
  image?: Buffer;
}

/**
 * 生成一张姿势图：凭证检查 → 保存脱敏请求 → 提交轮询 → 下载规范化 → 写运行记录和账本。
 * 每次尝试无论成败都记账；图片是否写入模特库由调用方决定。
 */
export async function runPoseGeneration(input: PoseGenerationInput): Promise<PoseGenerationOutcome> {
  const { modelId, preset, source, config } = input;
  const style: ModelStyle = input.style === 'studio' ? 'studio' : 'original';
  assertPoseReady(config);

  const runsRoot = input.runsDir ?? RUNS_DIR;
  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runId = makePoseRunId(modelId);
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  let requestSnapshot: unknown;
  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let image: Buffer | undefined;

  try {
    const body = buildPoseRequest(preset, source, config.relay, style, input.preservePrompt ?? '');
    requestSnapshot = sanitizeRelayRequest(body);
    writeJson(join(runDir, 'request.json'), requestSnapshot);
    const execute = input.execute ?? runRelayMedia;
    result = await execute(config, body);
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  let resultFile: string | undefined;
  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      const downloaded = await downloadGenerated(result.resultUrl);
      image = await normalizeUploadImage(downloaded);
      const absolute = join(runDir, 'result.jpg');
      writeFileSync(absolute, image);
      resultFile = input.runsDir ? absolute : relative(ROOT, absolute).replaceAll('\\', '/');
    } catch (error) {
      image = undefined;
      result = {
        ...result,
        status: 'failed',
        error: `云端生成成功但结果图片处理失败：${describeError(error)}`,
      };
    }
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(join(runDir, 'response.json'), redactUrlsDeep({
    providerTaskId: result.providerTaskId,
    status: result.status,
    usage: result.usage,
    error,
    rawSubmit: result.rawSubmit,
    rawFinal: result.rawFinal,
  }));

  const record: PoseRunRecord = {
    kind: 'pose',
    runId,
    modelId,
    presetId: preset.id,
    style,
    provider: 'relay',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny: config.relay.unitCostCny,
    providerTaskId: result.providerTaskId,
    resultFile,
    error,
    estimatedSummary: `${style === 'studio' ? '棚拍姿势生成' : '姿势生成'} ${preset.name} · ${config.relay.model}`,
  };

  writeJson(join(runDir, 'summary.json'), record);
  (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}
