// Phase 1 生图编排：参考 OOTD → 多张固定姿势 rig 底图 → 视觉打分选片 → 几何锚点 → 表情变体。
// 用法（在 m0/ 下）：npx tsx scripts/pet/rig-spike/phase1_generate.ts
// 配置走 settings.local.json 覆盖 .env 的同一套逻辑；只打印 Key 是否存在，不输出 Key 或含 Key 的请求。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  ROOT,
  isRelayProtocol,
  loadConfig,
  relayEstimateCostCny,
  visionEstimateCostCny,
  type AppConfig,
} from '../../../src/config.ts';
import { describeError, redactUrlsInText } from '../../../src/http.ts';
import { buildPoseStyleRequest, downloadGenerated, type PoseSource } from '../../../src/pose-gen.ts';
import {
  actualRelayCost,
  runRelayRequest,
  sanitizeRelayRequest,
} from '../../../src/providers/relay-media.ts';
import {
  buildVisionChatBody,
  extractChatContent,
  runChatCompletion,
  sanitizeChatRequest,
} from '../../../src/providers/relay-vision.ts';
import { applyRelaySettings, RelaySettingsStore, SETTINGS_FILE } from '../../../src/settings.ts';
import {
  extractJsonObject,
  mimeFromPath,
  normalizeGenerated,
  parseArgs,
  resolveFromRoot,
  relToRoot,
  timestamp,
  visionDataUrl,
  writeJson,
} from './phase1_utils.ts';
import { asRecord, clamp01, normalizeGeometry, numberInRange, type Geometry } from './phase1_geometry.ts';
import { buildRigPlatePrompt, buildExpressionPrompt, SCORE_PROMPT, GEOMETRY_PROMPT } from './phase1_prompts.ts';

const PHASE1_DIR = join(ROOT, 'scripts/pet/rig-spike/phase1');
const DEFAULT_BUDGET_CNY = 5;

interface CallStats {
  imageCalls: number;
  visionCalls: number;
  imageEstimatedCostCny: number;
  imageActualCostCny: number;
  visionEstimatedCostCny: number;
  visionActualCostCny: number;
}

interface VisionCallRecord {
  tag: string;
  status: string;
  model?: string;
  durationMs: number;
  estimatedCostCny: number;
  actualCostCny?: number;
  providerTaskId?: string;
  error?: string;
}

function buildRunPaths(outDir: string | undefined) {
  const runDir = outDir ? resolveFromRoot(outDir) : join(PHASE1_DIR, `run-${timestamp()}`);
  mkdirSync(runDir, { recursive: true });
  const latestPath = join(PHASE1_DIR, 'latest.json');
  return { runDir, latestPath };
}

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const opts = parseArgs(process.argv.slice(2));
  const config: AppConfig = loadConfig();
  applyRelaySettings(config, new RelaySettingsStore(SETTINGS_FILE, { ...config.relay }));
  if (opts.protocol) {
    if (!isRelayProtocol(opts.protocol)) throw new Error('--protocol 只允许 media、gemini、openai-images 或 openai-images-sync');
    config.relay.protocol = opts.protocol;
  }
  if (!config.relay.apiKey) throw new Error('缺少生图 Key（.env 的 RELAY_API_KEY/SAMPLE_API_KEY 或 settings.local.json 的 relay.apiKey）');
  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel) throw new Error('缺少视觉模型：settings.local.json 里设置 relay.visionModel 或 .env 里 RELAY_VISION_MODEL');
  if (!config.relay.visionApiKey && !config.relay.apiKey) throw new Error('缺少视觉模型 Key');

  const sourcePath = resolveFromRoot(opts.source);
  if (!existsSync(sourcePath)) throw new Error(`参考图不存在：${sourcePath}`);
  const sourceBytes = readFileSync(sourcePath);
  const source: PoseSource = { bytes: sourceBytes, mime: mimeFromPath(sourcePath) };

  const { runDir, latestPath } = buildRunPaths(opts.outDir);
  const imageEstimate = relayEstimateCostCny(config.relay);
  const visionEstimate = visionEstimateCostCny(config.relay);

  console.log(`[library] 运行目录：${relToRoot(runDir)}`);
  console.log(`[library] 生图模型：${config.relay.model} · ${config.relay.protocol} · ¥${imageEstimate.toFixed(2)}/次（预估）`);
  console.log(`[library] 视觉模型：${visionModel} · ${config.relay.visionProtocol ?? 'openai-chat'} · ¥${visionEstimate.toFixed(2)}/次（预估）`);
  console.log(`[library] 预算上限：¥${opts.budgetCny.toFixed(2)}；计划 ${opts.candidates} 张候选 + ${opts.expressions.length} 个表情 + 视觉打分/几何`);

  const stats: CallStats = {
    imageCalls: 0,
    visionCalls: 0,
    imageEstimatedCostCny: 0,
    imageActualCostCny: 0,
    visionEstimatedCostCny: 0,
    visionActualCostCny: 0,
  };
  const visionCalls: VisionCallRecord[] = [];
  const generationCalls: Array<Record<string, unknown>> = [];
  const protocolFallbacks: Array<Record<string, unknown>> = [];
  const candidates: Array<Record<string, unknown>> = [];
  const expressions: Array<Record<string, unknown>> = [];
  let aborted: string | undefined;

  function assertBudget(kind: 'image' | 'vision'): void {
    const spent = stats.imageEstimatedCostCny + stats.visionEstimatedCostCny;
    const next = kind === 'image' ? imageEstimate : visionEstimate;
    if (spent + next > opts.budgetCny + 1e-9) {
      aborted = `预估累计 ¥${(spent + next).toFixed(2)} 超过预算 ¥${opts.budgetCny.toFixed(2)}，停止后续调用`;
      throw new Error(aborted);
    }
  }

  async function imageCall(
    tag: string,
    callDir: string,
    prompt: string,
    image: PoseSource,
  ): Promise<{ file?: string; resultPath: string }> {
    assertBudget('image');
    mkdirSync(callDir, { recursive: true });
    const body = buildPoseStyleRequest(prompt, [{ image, label: 'source' }], config.relay);
    writeJson(join(callDir, 'request.json'), sanitizeRelayRequest(body));
    let result = { status: 'failed' as string, totalLatencyMs: 0, error: '未执行' } as Awaited<ReturnType<typeof runRelayRequest>>;
    let callStart = Date.now();
    // 中转可能不提供 openai-images 的 /v1/images/edits/async：遇到明确的接口不存在错误时自动切到 media 协议重试一次。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      callStart = Date.now();
      result = await runRelayRequest(config, body);
      const errText = result.error ?? '';
      const invalidOpenAiImages = config.relay.protocol === 'openai-images'
        && result.status === 'failed'
        && (/Invalid URL \(POST \/v1\/images\//i.test(errText) || (/\/v1\/images\//.test(errText) && /v1\/media\/generate/i.test(errText)));
      if (attempt === 0 && invalidOpenAiImages) {
        protocolFallbacks.push({
          tag,
          from: 'openai-images',
          to: 'media',
          durationMs: Date.now() - callStart,
          status: result.status,
          error: redactUrlsInText(errText),
          at: new Date().toISOString(),
        });
        console.log('[image] 中转不支持 openai-images 异步接口，自动改用 media 协议重试（不修改 settings.local.json）');
        config.relay.protocol = 'media';
        continue;
      }
      break;
    }
    stats.imageCalls += 1;
    stats.imageEstimatedCostCny += imageEstimate;
    const actual = actualRelayCost(result.usage);
    if (actual !== undefined) stats.imageActualCostCny += actual;
    const record: Record<string, unknown> = {
      tag,
      kind: 'image',
      model: config.relay.model,
      protocol: config.relay.protocol,
      status: result.status,
      providerTaskId: result.providerTaskId,
      durationMs: Date.now() - callStart,
      estimatedCostCny: imageEstimate,
      ...(actual !== undefined ? { actualCostCny: actual } : {}),
      error: result.error ? redactUrlsInText(result.error) : undefined,
    };
    let file: string | undefined;
    if (result.status === 'succeeded' && result.resultUrl) {
      try {
        const downloaded = await downloadGenerated(result.resultUrl);
        const png = await normalizeGenerated(downloaded);
        const resultPath = join(callDir, 'result.png');
        writeFileSync(resultPath, png.png);
        file = relToRoot(resultPath);
        record.resultFile = file;
        record.width = png.width;
        record.height = png.height;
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
    console.log(`[image:${tag}] ${String(record.finalStatus)} · ${String(record.durationMs)}ms · 预估¥${imageEstimate.toFixed(2)}${actual !== undefined ? ` · 实际¥${actual.toFixed(4)}` : ''}${file ? ` → ${file}` : ''}${record.error ? ` · ${String(record.error)}` : ''}`);
    return { file, resultPath: file ? resolveFromRoot(file) : '' };
  }

  async function visionJson(
    tag: string,
    callDir: string,
    prompt: string,
    png: Buffer,
  ): Promise<{ ok: boolean; data?: unknown; error?: string }> {
    assertBudget('vision');
    mkdirSync(callDir, { recursive: true });
    const dataUrl = await visionDataUrl(png);
    let lastError = '';
    for (const jsonMode of [true, false]) {
      assertBudget('vision');
      const body = buildVisionChatBody({ model: visionModel!, prompt, imageDataUrl: dataUrl, jsonMode });
      const safeBody = sanitizeChatRequest(body);
      writeJson(join(callDir, `request-jsonMode-${jsonMode}.json`), safeBody);
      const callStart = Date.now();
      stats.visionCalls += 1;
      stats.visionEstimatedCostCny += visionEstimate;
      const result = await runChatCompletion(config, body);
      const actual = actualRelayCost(result.usage);
      if (actual !== undefined) stats.visionActualCostCny += actual;
      const callRecord: VisionCallRecord = {
        tag: `${tag}${jsonMode ? '' : ':noJsonMode'}`,
        status: result.status,
        model: visionModel,
        durationMs: Date.now() - callStart,
        estimatedCostCny: visionEstimate,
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
      console.log(`[vision:${callRecord.tag}] ${result.status} · ${callRecord.durationMs}ms · 预估¥${visionEstimate.toFixed(2)}${actual !== undefined ? ` · 实际¥${actual.toFixed(4)}` : ''}${result.error ? ` · ${String(callRecord.error)}` : ''}`);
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

  // 1) 多候选 rig 底图
  const rigPrompt = buildRigPlatePrompt();
  const successfulCandidates: Array<{ index: number; png: Buffer; path: string }> = [];
  for (let i = 1; i <= opts.candidates; i += 1) {
    const callDir = join(runDir, 'candidates', `candidate-${i}`);
    try {
      const call = await imageCall(`candidate-${i}`, callDir, rigPrompt, source);
      if (call.file) {
        successfulCandidates.push({ index: i, png: readFileSync(call.resultPath), path: call.file });
      }
    } catch (error) {
      if (aborted) break;
      generationCalls.push({ tag: `candidate-${i}`, kind: 'image', status: 'failed', error: describeError(error), estimatedCostCny: 0 });
      console.log(`[image:candidate-${i}] failed · ${describeError(error)}`);
    }
  }
  if (successfulCandidates.length === 0) {
    const summaryPath = join(runDir, 'summary.json');
    writeJson(summaryPath, {
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      aborted: aborted ?? '没有任何候选生成成功',
      stats,
      visionCalls,
      generationCalls,
      candidates,
      expressions,
    });
    console.error(`没有候选生成成功；已写入 ${relToRoot(summaryPath)}`);
    process.exitCode = 1;
    return;
  }

  // 2) 视觉打分选片
  type Scored = {
    index: number;
    file: string;
    scores: { identityOutfit: number; fullBody: number; rigPose: number; cleanBackground: number; anatomy: number };
    total: number;
    problems: string[];
    status: string;
    error?: string;
  };
  const scored: Scored[] = [];
  for (const cand of successfulCandidates) {
    let sc: Scored | undefined;
    try {
      const dir = join(runDir, 'candidates', `candidate-${cand.index}`);
      const vision = await visionJson(`score-${cand.index}`, dir, SCORE_PROMPT, cand.png);
      if (vision.ok) {
        const raw = asRecord(vision.data);
        const score = (key: string) => clamp01((numberInRange(raw?.[key], 0) / 10)) * 10;
        const scores = {
          identityOutfit: score('identityOutfit'),
          fullBody: score('fullBody'),
          rigPose: score('rigPose'),
          cleanBackground: score('cleanBackground'),
          anatomy: score('anatomy'),
        };
        const total = Object.values(scores).reduce((sum, value) => sum + value, 0);
        sc = {
          index: cand.index,
          file: cand.path,
          scores,
          total,
          problems: Array.isArray(raw?.problems) ? raw!.problems.filter((item): item is string => typeof item === 'string').slice(0, 8) : [],
          status: 'ok',
        };
      } else {
        sc = {
          index: cand.index,
          file: cand.path,
          scores: { identityOutfit: 0, fullBody: 0, rigPose: 0, cleanBackground: 0, anatomy: 0 },
          total: -1,
          problems: [],
          status: 'failed',
          error: vision.error,
        };
      }
    } catch (error) {
      if (aborted) {
        sc = {
          index: cand.index,
          file: cand.path,
          scores: { identityOutfit: 0, fullBody: 0, rigPose: 0, cleanBackground: 0, anatomy: 0 },
          total: -1,
          problems: [],
          status: 'failed',
          error: describeError(error),
        };
      } else {
        sc = {
          index: cand.index,
          file: cand.path,
          scores: { identityOutfit: 0, fullBody: 0, rigPose: 0, cleanBackground: 0, anatomy: 0 },
          total: -1,
          problems: [],
          status: 'failed',
          error: describeError(error),
        };
      }
    }
    scored.push(sc!);
    candidates.push({ ...sc, scoresFile: `candidates/candidate-${sc.index}/score.json` });
    writeJson(join(runDir, 'candidates', `candidate-${sc.index}`, 'score.json'), sc);
    console.log(`[score:candidate-${sc.index}] total=${sc.total.toFixed(1)}/50 · rigPose=${sc.scores.rigPose.toFixed(1)} · identity=${sc.scores.identityOutfit.toFixed(1)} · ${sc.status}${sc.error ? ` · ${sc.error}` : ''}`);
    if (sc.problems.length > 0) console.log(`  issues: ${sc.problems.join(' | ')}`);
  }
  writeJson(join(runDir, 'vision', 'scores.json'), scored);

  const ranked = [...scored].sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    if (b.scores.rigPose !== a.scores.rigPose) return b.scores.rigPose - a.scores.rigPose;
    if (b.scores.identityOutfit !== a.scores.identityOutfit) return b.scores.identityOutfit - a.scores.identityOutfit;
    return a.index - b.index;
  });
  const selected = ranked[0]!;
  if (selected.total < 0) {
    throw new Error('所有候选的视觉打分都失败，无法选片');
  }
  const selectedPng = readFileSync(resolveFromRoot(selected.file));
  const selectedDir = join(runDir, 'selected');
  mkdirSync(selectedDir, { recursive: true });
  const selectedPath = join(selectedDir, 'rig-plate.png');
  writeFileSync(selectedPath, selectedPng);
  console.log(`[select] 选中 candidate-${selected.index}（${selected.total.toFixed(1)}/50）→ ${relToRoot(selectedPath)}`);

  // 3) 几何锚点（用于自动拆层）
  let geometry: Geometry | undefined;
  try {
    const geometryDir = join(runDir, 'selected');
    const vision = await visionJson('geometry', geometryDir, GEOMETRY_PROMPT, selectedPng);
    if (!vision.ok) throw new Error(vision.error ?? '几何视觉调用失败');
    geometry = normalizeGeometry(vision.data);
    writeJson(join(selectedDir, 'geometry.json'), geometry);
    console.log(`[geometry] garment=${geometry.garmentType} · fallbacks=${geometry._fallbacks.length > 0 ? geometry._fallbacks.join(',') : '无'}`);
  } catch (error) {
    if (aborted) {
      console.error(`[geometry] 已停止：${aborted}`);
    } else {
      console.error(`[geometry] 失败：${describeError(error)}`);
    }
  }

  // 4) 表情变体（以入选底图为 Image 1）
  if (geometry && opts.expressions.length > 0) {
    const selectedSource: PoseSource = { bytes: selectedPng, mime: 'image/png' };
    for (const name of opts.expressions) {
      const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_');
      const callDir = join(runDir, 'expressions', safeName);
      try {
        const call = await imageCall(`expr-${safeName}`, callDir, buildExpressionPrompt(name), selectedSource);
        if (call.file) {
          expressions.push({ name, file: call.file, status: 'succeeded' });
          console.log(`[expr:${safeName}] 完成 → ${call.file}`);
        } else {
          expressions.push({ name, file: null, status: 'failed' });
        }
      } catch (error) {
        if (aborted) break;
        expressions.push({ name, file: null, status: 'failed', error: describeError(error) });
        console.log(`[expr:${safeName}] failed · ${describeError(error)}`);
      }
    }
  }

  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    runDir: relToRoot(runDir),
    config: {
      imageModel: config.relay.model,
      imageProtocol: config.relay.protocol,
      visionModel,
      visionProtocol: config.relay.visionProtocol ?? 'openai-chat',
      keyPresent: Boolean(config.relay.apiKey),
      imageEstimateCny: imageEstimate,
      visionEstimateCny: visionEstimate,
      budgetCny: opts.budgetCny,
    },
    source: {
      file: relToRoot(sourcePath),
      bytes: sourceBytes.length,
      sha256: createHash('sha256').update(sourceBytes).digest('hex'),
    },
    plans: { candidates: opts.candidates, expressions: opts.expressions },
    stats,
    candidateCount: successfulCandidates.length,
    candidates: scored,
    selected: {
      candidate: selected.index,
      file: relToRoot(selectedPath),
      originalFile: selected.file,
      total: selected.total,
      scores: selected.scores,
      problems: selected.problems,
    },
    geometry: geometry
      ? { file: relative(runDir, join(selectedDir, 'geometry.json')).replaceAll('\\', '/'), fallbacks: geometry._fallbacks, garmentType: geometry.garmentType }
      : { file: null, error: aborted ? '预算停止' : '几何调用失败' },
    expressions,
    generationCalls,
    protocolFallbacks,
    visionCalls,
    aborted,
    manualTouchups: [] as unknown[],
  };
  const summaryPath = join(runDir, 'summary.json');
  writeJson(summaryPath, summary);
  writeJson(latestPath, {
    runDir: relToRoot(runDir),
    summary: relToRoot(summaryPath),
    selected: relToRoot(selectedPath),
    geometry: geometry ? relToRoot(join(selectedDir, 'geometry.json')) : null,
    updatedAt: new Date().toISOString(),
  });
  const imageActual = stats.imageActualCostCny;
  const visionActual = stats.visionActualCostCny;
  console.log(`\n[done] 生图 ${stats.imageCalls} 次（预估¥${stats.imageEstimatedCostCny.toFixed(2)}${imageActual > 0 ? ` / 实际¥${imageActual.toFixed(4)}` : ''}），视觉 ${stats.visionCalls} 次（预估¥${stats.visionEstimatedCostCny.toFixed(2)}${visionActual > 0 ? ` / 实际¥${visionActual.toFixed(4)}` : ''}），总耗时 ${((Date.now() - startedAtMs) / 1000).toFixed(1)}s`);
  console.log(`[done] summary → ${relToRoot(summaryPath)}`);
  console.log(`[next] 运行 python scripts/pet/rig-spike/auto_fit.py 自动拆层并生成 ai-dress 素材`);
}

main().catch((error) => {
  console.error(`phase1_generate 失败：${describeError(error)}`);
  process.exit(1);
});
