// 2.5D 桌宠生成流水线：多候选 rig 底图 → 视觉打分选片 → 几何锚点 → 表情变体；落盘 run 目录供排查。
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { AppConfig } from '../../config.ts';
import { describeError, redactUrlsDeep } from '../../http.ts';
import type { PoseSource } from '../../pose-gen.ts';
import { createRigAi, type RigAiDeps, type RigCallStats } from './ai.ts';
import { asRecord, clamp01, normalizeGeometry, numberInRange, type Geometry } from './geometry.ts';
import { buildPetRigPlan, type PetRigPlan } from './plan.ts';
import { GEOMETRY_PROMPT, SCORE_PROMPT, buildExpressionPrompt, buildRigPlatePrompt } from './prompts.ts';

export interface PetRigPipelineInput {
  source: PoseSource;
  config: AppConfig;
  runDir: string;
  skinId: string;
  skinName?: string;
  candidates?: number;
  expressions?: unknown;
  budgetCny?: number;
  ai?: Omit<RigAiDeps, 'config' | 'budgetCny'>;
}

export interface RigCandidateScores {
  identityOutfit: number;
  fullBody: number;
  rigPose: number;
  cleanBackground: number;
  anatomy: number;
}

export interface RigScoredCandidate {
  index: number;
  file: string;
  scores: RigCandidateScores;
  total: number;
  problems: string[];
  status: string;
  error?: string;
}

export interface PetRigExpressionFile {
  name: string;
  png: Buffer;
}

export interface PetRigPipelineResult {
  ok: boolean;
  error?: string;
  aborted?: string;
  plan: PetRigPlan;
  selectedPng?: Buffer;
  geometry?: Geometry;
  expressionPngs: PetRigExpressionFile[];
  stats: RigCallStats;
  estimatedCostCny: number;
  actualCostCny: number;
  summary: Record<string, unknown>;
}

const RIG_CALL_CONCURRENCY = 3;

/** 有限并发执行：保持结果顺序；budget/abort 后不再领取新任务。 */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      if (shouldStop?.()) return;
      const index = next;
      next += 1;
      results[index] = await worker(items[index]!, index);
    }
  };
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, () => run()));
  return results;
}

const ZERO_SCORES: RigCandidateScores = {
  identityOutfit: 0,
  fullBody: 0,
  rigPose: 0,
  cleanBackground: 0,
  anatomy: 0,
};

function relPath(runDir: string, path: string): string {
  return relative(runDir, path).replaceAll('\\', '/');
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(redactUrlsDeep(value), null, 2)}\n`, 'utf8');
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function scoreField(raw: Record<string, unknown> | undefined, key: string): number {
  return clamp01(numberInRange(raw?.[key], 0) / 10) * 10;
}

function rankCandidates(scored: RigScoredCandidate[]): RigScoredCandidate[] {
  return [...scored].sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    if (b.scores.rigPose !== a.scores.rigPose) return b.scores.rigPose - a.scores.rigPose;
    if (b.scores.identityOutfit !== a.scores.identityOutfit) return b.scores.identityOutfit - a.scores.identityOutfit;
    return a.index - b.index;
  });
}

/** 跑完整生成流水线；几何锚点失败或缺候选时返回 ok:false，由上层把皮肤标失败并结算账本。 */
export async function runPetRigPipeline(input: PetRigPipelineInput): Promise<PetRigPipelineResult> {
  const { config, source, runDir } = input;
  if (!config.relay.apiKey) throw new Error('生成 2.5D 桌宠需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  if (!config.relay.visionModel?.trim()) throw new Error('生成 2.5D 桌宠需要配置视觉模型（relay.visionModel）');

  const plan = buildPetRigPlan(config.relay, {
    candidates: input.candidates,
    expressions: input.expressions,
    budgetCny: input.budgetCny,
  });
  const now = input.ai?.now ?? Date.now;
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();
  mkdirSync(runDir, { recursive: true });

  const ai = createRigAi({ ...input.ai, config, budgetCny: plan.budgetCny });
  const visionModel = config.relay.visionModel.trim();
  const candidates: Array<RigScoredCandidate & { scoresFile: string }> = [];
  const expressionRecords: Array<Record<string, unknown>> = [];
  const expressionPngs: PetRigExpressionFile[] = [];
  let geometry: Geometry | undefined;
  let geometryError: string | undefined;
  let selectedPng: Buffer | undefined;
  let selectedSummary: Record<string, unknown> | null = null;


  const baseSummary = (): Record<string, unknown> => ({
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    durationMs: now() - startedAtMs,
    skin: { id: input.skinId, name: input.skinName ?? input.skinId },
    config: {
      imageModel: config.relay.model,
      imageProtocol: config.relay.protocol,
      visionModel,
      visionProtocol: config.relay.visionProtocol ?? 'openai-chat',
      keyPresent: Boolean(config.relay.apiKey),
    },
    plan,
    source: {
      bytes: source.bytes.length,
      sha256: createHash('sha256').update(source.bytes).digest('hex'),
    },
    stats: ai.stats,
    candidates,
    selected: selectedSummary,
    geometry: geometry
      ? { file: 'selected/geometry.json', fallbacks: geometry._fallbacks, garmentType: geometry.garmentType }
      : { error: geometryError ?? null },
    expressions: expressionRecords,
    generationCalls: ai.generationCalls,
    protocolFallbacks: ai.protocolFallbacks,
    visionCalls: ai.visionCalls,
    aborted: ai.aborted ?? null,
  });

  const finish = (ok: boolean, error?: string): PetRigPipelineResult => {
    const summary = baseSummary();
    writeJson(join(runDir, 'summary.json'), summary);
    return {
      ok,
      ...(error ? { error } : {}),
      ...(ai.aborted ? { aborted: ai.aborted } : {}),
      plan,
      ...(selectedPng ? { selectedPng } : {}),
      ...(geometry ? { geometry } : {}),
      expressionPngs,
      stats: ai.stats,
      estimatedCostCny: round4(ai.stats.imageEstimatedCostCny + ai.stats.visionEstimatedCostCny),
      actualCostCny: round4(ai.stats.imageActualCostCny + ai.stats.visionActualCostCny),
      summary,
    };
  };

  // 1) 多候选 rig 底图（并发，默认 3 张同时生成）
  const rigPrompt = buildRigPlatePrompt();
  const candidateIndexes = Array.from({ length: plan.candidates }, (_, idx) => idx + 1);
  const generated = await mapLimit(candidateIndexes, RIG_CALL_CONCURRENCY, async (i) => {
    const callDir = join(runDir, 'candidates', `candidate-${i}`);
    try {
      const call = await ai.imageCall(`candidate-${i}`, callDir, rigPrompt, source);
      if (call.png) {
        return { index: i, png: call.png, file: relPath(runDir, join(callDir, 'result.png')) };
      }
    } catch (error) {
      if (ai.aborted) return undefined;
      ai.generationCalls.push({
        tag: `candidate-${i}`,
        kind: 'image',
        status: 'failed',
        error: describeError(error),
        estimatedCostCny: 0,
      });
    }
    return undefined;
  }, () => Boolean(ai.aborted));
  const successful = generated.filter(
    (item): item is { index: number; png: Buffer; file: string } => Boolean(item),
  );
  if (successful.length === 0) {
    const message = ai.aborted ?? '没有任何候选生成成功';
    return finish(false, message);
  }

  // 2) 视觉打分选片（并发打分，结果按候选顺序落盘）
  const scored = await mapLimit(successful, RIG_CALL_CONCURRENCY, async (cand) => {
    const callDir = join(runDir, 'candidates', `candidate-${cand.index}`);
    let sc: RigScoredCandidate;
    try {
      const vision = await ai.visionJson(`score-${cand.index}`, callDir, SCORE_PROMPT, cand.png);
      if (vision.ok) {
        const raw = asRecord(vision.data);
        const scores: RigCandidateScores = {
          identityOutfit: scoreField(raw, 'identityOutfit'),
          fullBody: scoreField(raw, 'fullBody'),
          rigPose: scoreField(raw, 'rigPose'),
          cleanBackground: scoreField(raw, 'cleanBackground'),
          anatomy: scoreField(raw, 'anatomy'),
        };
        const total = Object.values(scores).reduce((sum, value) => sum + value, 0);
        sc = {
          index: cand.index,
          file: cand.file,
          scores,
          total,
          problems: Array.isArray(raw?.problems)
            ? raw!.problems.filter((item): item is string => typeof item === 'string').slice(0, 8)
            : [],
          status: 'ok',
        };
      } else {
        sc = {
          index: cand.index,
          file: cand.file,
          scores: { ...ZERO_SCORES },
          total: -1,
          problems: [],
          status: 'failed',
          ...(vision.error ? { error: vision.error } : {}),
        };
      }
    } catch (error) {
      sc = {
        index: cand.index,
        file: cand.file,
        scores: { ...ZERO_SCORES },
        total: -1,
        problems: [],
        status: 'failed',
        error: describeError(error),
      };
    }
    return sc;
  });
  for (const sc of scored) {
    candidates.push({ ...sc, scoresFile: `candidates/candidate-${sc.index}/score.json` });
    writeJson(join(runDir, 'candidates', `candidate-${sc.index}`, 'score.json'), sc);
  }
  writeJson(join(runDir, 'vision', 'scores.json'), scored);

  const selected = rankCandidates(scored)[0]!;
  if (selected.total < 0) return finish(false, ai.aborted ?? '所有候选的视觉打分都失败，无法选片');
  const winner = successful.find((item) => item.index === selected.index)!;
  selectedPng = winner.png;
  const selectedDir = join(runDir, 'selected');
  mkdirSync(selectedDir, { recursive: true });
  const selectedPath = join(selectedDir, 'rig-plate.png');
  writeFileSync(selectedPath, selectedPng);
  selectedSummary = {
    candidate: selected.index, file: relPath(runDir, selectedPath), originalFile: selected.file,
    total: selected.total, scores: selected.scores, problems: selected.problems,
  };

  // 3) 几何锚点（自动拆层必需）
  try {
    const vision = await ai.visionJson('geometry', selectedDir, GEOMETRY_PROMPT, selectedPng);
    if (!vision.ok) throw new Error(vision.error ?? '几何视觉调用失败');
    geometry = normalizeGeometry(vision.data);
    writeJson(join(selectedDir, 'geometry.json'), geometry);
  } catch (error) {
    geometryError = ai.aborted ?? describeError(error);
  }

  // 4) 表情变体（并发生成，失败不影响主流程）
  if (geometry && plan.expressions.length > 0) {
    const selectedSource: PoseSource = { bytes: selectedPng, mime: 'image/png' };
    const done = await mapLimit(plan.expressions, RIG_CALL_CONCURRENCY, async (name) => {
      const safeName = name.replace(/[^A-Za-z0-9_-]/g, '_');
      const callDir = join(runDir, 'expressions', safeName);
      try {
        const call = await ai.imageCall(`expr-${safeName}`, callDir, buildExpressionPrompt(name), selectedSource);
        if (call.png) {
          return {
            record: { name, file: relPath(runDir, join(callDir, 'result.png')), status: 'succeeded' },
            png: { name, png: call.png },
          };
        }
        return { record: { name, file: null, status: 'failed' } };
      } catch (error) {
        if (ai.aborted) return undefined;
        return { record: { name, file: null, status: 'failed', error: describeError(error) } };
      }
    }, () => Boolean(ai.aborted));
    for (const item of done) {
      if (!item) continue;
      expressionRecords.push(item.record);
      if (item.png) expressionPngs.push(item.png);
    }
  }

  if (!geometry) return finish(false, geometryError ?? '几何锚点失败');
  return finish(true);
}
