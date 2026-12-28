// 2.5D 桌宠生成的生图/视觉调用层：预算保护、脱敏落盘、费用统计；调用函数可注入便于测试。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { relayEstimateCostCny, visionEstimateCostCny, type AppConfig } from '../../config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from '../../http.ts';
import { buildPoseStyleRequest, downloadGenerated, type PoseSource } from '../../pose-gen.ts';
import { actualRelayCost, runRelayRequest, sanitizeRelayRequest } from '../../providers/relay-media.ts';
import {
  buildVisionChatBody,
  extractChatContent,
  runChatCompletion,
  sanitizeChatRequest,
  type ChatCompletionResult,
} from '../../providers/relay-vision.ts';
import type { ProviderRunResult } from '../../types.ts';

export type RigImageExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;
export type RigVisionExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ChatCompletionResult>;
export type RigImageDownloader = (url: string) => Promise<Buffer>;
export type RigPngNormalizer = (input: Buffer) => Promise<{ png: Buffer; width: number; height: number }>;

export interface RigAiDeps {
  config: AppConfig;
  budgetCny: number;
  execute?: RigImageExecutor;
  vision?: RigVisionExecutor;
  download?: RigImageDownloader;
  normalize?: RigPngNormalizer;
  now?: () => number;
}

export interface RigCallStats {
  imageCalls: number;
  visionCalls: number;
  imageEstimatedCostCny: number;
  imageActualCostCny: number;
  visionEstimatedCostCny: number;
  visionActualCostCny: number;
}

export interface RigVisionCallRecord {
  tag: string;
  status: string;
  model?: string;
  durationMs: number;
  estimatedCostCny: number;
  actualCostCny?: number;
  providerTaskId?: string;
  error?: string;
}

export interface RigImageCallResult {
  png?: Buffer;
  width?: number;
  height?: number;
  resultPath?: string;
}

export interface RigAi {
  readonly imageEstimateCny: number;
  readonly visionEstimateCny: number;
  readonly stats: RigCallStats;
  readonly visionCalls: RigVisionCallRecord[];
  readonly generationCalls: Array<Record<string, unknown>>;
  readonly protocolFallbacks: Array<Record<string, unknown>>;
  readonly aborted: string | undefined;
  imageCall(tag: string, callDir: string, prompt: string, image: PoseSource): Promise<RigImageCallResult>;
  visionJson(tag: string, callDir: string, prompt: string, png: Buffer): Promise<{ ok: boolean; data?: unknown; error?: string }>;
}

export async function normalizeRigPng(input: Buffer): Promise<{ png: Buffer; width: number; height: number }> {
  const decoded = await sharp(input, { animated: false }).rotate().png().toBuffer({ resolveWithObject: true });
  return { png: decoded.data, width: decoded.info.width, height: decoded.info.height };
}

async function visionDataUrl(png: Buffer): Promise<string> {
  const small = await sharp(png).resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  return `data:image/jpeg;base64,${small.toString('base64')}`;
}

function extractJsonObject(text: string): unknown {
  let cleaned = text.trim();
  const fenced = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) cleaned = fenced[1]!.trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // 某些模型会在 JSON 前后加说明文字，截取最外层大括号再试一次。
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error('输出不是 JSON');
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(redactUrlsDeep(value), null, 2)}\n`, 'utf8');
}

export function createRigAi(deps: RigAiDeps): RigAi {
  const runtime: AppConfig = { ...deps.config, relay: { ...deps.config.relay } };
  const execute = deps.execute ?? runRelayRequest;
  const runVision = deps.vision ?? runChatCompletion;
  const download = deps.download ?? downloadGenerated;
  const normalize = deps.normalize ?? normalizeRigPng;
  const now = deps.now ?? Date.now;
  const imageEstimateCny = relayEstimateCostCny(runtime.relay);
  const visionEstimateCny = visionEstimateCostCny(runtime.relay);
  const visionModel = runtime.relay.visionModel?.trim() ?? '';
  const stats: RigCallStats = {
    imageCalls: 0,
    visionCalls: 0,
    imageEstimatedCostCny: 0,
    imageActualCostCny: 0,
    visionEstimatedCostCny: 0,
    visionActualCostCny: 0,
  };
  const visionCalls: RigVisionCallRecord[] = [];
  const generationCalls: Array<Record<string, unknown>> = [];
  const protocolFallbacks: Array<Record<string, unknown>> = [];
  let aborted: string | undefined;
  let reservedCny = 0;

  /** 预算预留：并发调用时把在途调用也算进已用预估，防止多个请求同时通过检查后超预算。 */
  function reserveBudget(kind: 'image' | 'vision'): () => void {
    const spent = stats.imageEstimatedCostCny + stats.visionEstimatedCostCny;
    const cost = kind === 'image' ? imageEstimateCny : visionEstimateCny;
    if (spent + reservedCny + cost > deps.budgetCny + 1e-9) {
      aborted = `预估累计 ¥${(spent + reservedCny + cost).toFixed(2)} 超过预算 ¥${deps.budgetCny.toFixed(2)}，停止后续调用`;
      throw new Error(aborted);
    }
    reservedCny += cost;
    let committed = false;
    return () => {
      if (committed) return;
      committed = true;
      reservedCny -= cost;
      if (kind === 'image') {
        stats.imageCalls += 1;
        stats.imageEstimatedCostCny += cost;
      } else {
        stats.visionCalls += 1;
        stats.visionEstimatedCostCny += cost;
      }
    };
  }

  async function imageCall(tag: string, callDir: string, prompt: string, image: PoseSource): Promise<RigImageCallResult> {
    const commit = reserveBudget('image');
    mkdirSync(callDir, { recursive: true });
    const body = buildPoseStyleRequest(prompt, [{ image, label: 'source' }], runtime.relay);
    writeJson(join(callDir, 'request.json'), sanitizeRelayRequest(body));
    let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
    let callStart = now();
    const protocolAtStart = runtime.relay.protocol;
    try {
      // 中转可能不提供 openai-images 的 /v1/images/edits/async：遇到明确的接口不存在错误时自动切到 media 协议重试一次。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        callStart = now();
        result = await execute(runtime, body);
        const errText = result.error ?? '';
        const invalidOpenAiImages = protocolAtStart === 'openai-images'
          && result.status === 'failed'
          && (/Invalid URL \(POST \/v1\/images\//i.test(errText) || (/\/v1\/images\//.test(errText) && /v1\/media\/generate/i.test(errText)));
        if (attempt === 0 && invalidOpenAiImages) {
          if (runtime.relay.protocol === 'openai-images') runtime.relay.protocol = 'media';
          protocolFallbacks.push({
            tag,
            from: 'openai-images',
            to: 'media',
            durationMs: now() - callStart,
            status: result.status,
            error: redactUrlsInText(errText),
            at: new Date(now()).toISOString(),
          });
          continue;
        }
        break;
      }
    } finally {
      commit();
    }
    const actual = actualRelayCost(result.usage);
    if (actual !== undefined) stats.imageActualCostCny += actual;
    const record: Record<string, unknown> = {
      tag,
      kind: 'image',
      model: runtime.relay.model,
      protocol: runtime.relay.protocol,
      status: result.status,
      providerTaskId: result.providerTaskId,
      durationMs: now() - callStart,
      estimatedCostCny: imageEstimateCny,
      ...(actual !== undefined ? { actualCostCny: actual } : {}),
      error: result.error ? redactUrlsInText(result.error) : undefined,
    };
    const out: RigImageCallResult = {};
    if (result.status === 'succeeded' && result.resultUrl) {
      try {
        const downloaded = await download(result.resultUrl);
        const normalized = await normalize(downloaded);
        const resultPath = join(callDir, 'result.png');
        writeFileSync(resultPath, normalized.png);
        out.png = normalized.png;
        out.width = normalized.width;
        out.height = normalized.height;
        out.resultPath = resultPath;
        record.width = normalized.width;
        record.height = normalized.height;
      } catch (error) {
        result = { ...result, status: 'failed', error: `云端生成成功但结果图片处理失败：${describeError(error)}` };
        record.status = 'failed';
        record.error = redactUrlsInText(String(result.error));
      }
    }
    record.finalStatus = result.status;
    writeJson(join(callDir, 'response.json'), {
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error: record.error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    });
    generationCalls.push(record);
    return out;
  }

  async function visionJson(
    tag: string,
    callDir: string,
    prompt: string,
    png: Buffer,
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    mkdirSync(callDir, { recursive: true });
    const dataUrl = await visionDataUrl(png);
    let lastError = '';
    for (const jsonMode of [true, false]) {
      const commit = reserveBudget('vision');
      const body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl: dataUrl, jsonMode });
      writeJson(join(callDir, `request-jsonMode-${jsonMode}.json`), sanitizeChatRequest(body));
      const callStart = now();
      let result: ChatCompletionResult;
      try {
        result = await runVision(runtime, body);
      } finally {
        commit();
      }
      const actual = actualRelayCost(result.usage);
      if (actual !== undefined) stats.visionActualCostCny += actual;
      const callRecord: RigVisionCallRecord = {
        tag: `${tag}${jsonMode ? '' : ':noJsonMode'}`,
        status: result.status,
        model: visionModel,
        durationMs: now() - callStart,
        estimatedCostCny: visionEstimateCny,
        ...(actual !== undefined ? { actualCostCny: actual } : {}),
        providerTaskId: result.providerTaskId,
        ...(result.error ? { error: redactUrlsInText(result.error) } : {}),
      };
      visionCalls.push(callRecord);
      writeJson(join(callDir, `response-jsonMode-${jsonMode}.json`), {
        providerTaskId: result.providerTaskId,
        status: result.status,
        usage: result.usage,
        error: callRecord.error,
        content: result.content,
      });
      if (result.status !== 'succeeded') {
        lastError = result.error ? redactUrlsInText(result.error) : '视觉调用失败';
        continue;
      }
      const content = result.content ?? extractChatContent(result.rawFinal ?? result.rawSubmit) ?? '';
      if (!content.trim()) {
        lastError = '视觉模型没有返回文本内容';
        continue;
      }
      try {
        return { ok: true, data: extractJsonObject(content) };
      } catch (error) {
        lastError = `视觉输出无法解析为 JSON：${describeError(error)}`;
      }
    }
    return { ok: false, error: lastError || '视觉调用失败' };
  }

  return {
    imageEstimateCny,
    visionEstimateCny,
    stats,
    visionCalls,
    generationCalls,
    protocolFallbacks,
    get aborted() {
      return aborted;
    },
    imageCall,
    visionJson,
  };
}
