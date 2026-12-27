import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OotdSpriteRunRecord, ShotRunRecord, WardrobeRunRecord } from './types.ts';

/** 一条派生付费调用的明细（一套多拍里的方案分析、某次多拍图尝试或某次精灵动图生成）。 */
export interface OotdDerivedCostItem {
  kind: 'plan' | 'shot' | 'sprite';
  runId: string;
  label: string;
  status: 'succeeded' | 'failed';
  costCny: number;
}

/**
 * 一套多拍派生到源试衣结果的费用汇总（只在展示层派生，不改源记录、不参与月度统计）。
 * 金额口径同账本：有实际扣费取实际，没有时回退预估。
 */
export interface OotdDerivedCost {
  /** planCny + shotCny + spriteCny。 */
  totalCny: number;
  /** 方案分析合计（含重跑/失败）。 */
  planCny: number;
  /** 所有多拍尝试合计（含失败/重试）。 */
  shotCny: number;
  /** 所有精灵动图尝试合计（含失败/重生成）。 */
  spriteCny: number;
  /** 成功的多拍张数。 */
  shotCount: number;
  /** 所有多拍尝试记录条数。 */
  shotAttempts: number;
  /** 所有方案分析记录条数。 */
  planAttempts: number;
  /** 所有精灵动图尝试记录条数。 */
  spriteAttempts: number;
  /** 先方案、再多拍、后精灵动图，各组按开始时间升序。 */
  items: OotdDerivedCostItem[];
}

export interface DerivedRunCostFields {
  estimatedCostCny?: number;
  actualCostCny?: number;
}

export interface LocalDerivedRunsQuery {
  sourceRunIds: string[];
  planRunIds: string[];
}

export interface LocalDerivedRuns {
  shots: ShotRunRecord[];
  plans: WardrobeRunRecord[];
  sprites: OotdSpriteRunRecord[];
}

const PLAN_LABEL = '方案分析';

/** 与 web.ts 的 round4 同口径：金额最多保留 4 位小数，去掉浮点尾巴。 */
function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** 单条 run 的记账口径：有有限的实际扣费就用实际（0 也算），否则回退预估，都没有算 0。 */
export function derivedRunCostCny(record: DerivedRunCostFields): number {
  if (typeof record.actualCostCny === 'number' && Number.isFinite(record.actualCostCny)) {
    return record.actualCostCny;
  }
  if (typeof record.estimatedCostCny === 'number' && Number.isFinite(record.estimatedCostCny)) {
    return record.estimatedCostCny;
  }
  return 0;
}

function byStartedAt(a: { startedAt: string; runId: string }, b: { startedAt: string; runId: string }): number {
  return a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId);
}

function itemStatus(status: string): 'succeeded' | 'failed' {
  return status === 'succeeded' ? 'succeeded' : 'failed';
}

/** 把一套多拍历次方案分析与多拍尝试汇总成派生费用；没有任何费用时返回 undefined。 */
export function summarizeOotdDerivedCost(input: {
  plans: WardrobeRunRecord[];
  shots: ShotRunRecord[];
  sprites?: OotdSpriteRunRecord[];
}): OotdDerivedCost | undefined {
  const plans = [...input.plans].sort(byStartedAt);
  const shots = [...input.shots].sort(byStartedAt);
  const sprites = [...(input.sprites ?? [])].sort(byStartedAt);
  if (plans.length === 0 && shots.length === 0 && sprites.length === 0) return undefined;

  let planRaw = 0;
  let shotRaw = 0;
  let spriteRaw = 0;
  const items: OotdDerivedCostItem[] = [];
  for (const plan of plans) {
    const cost = derivedRunCostCny(plan);
    planRaw += cost;
    items.push({
      kind: 'plan',
      runId: plan.runId,
      label: PLAN_LABEL,
      status: itemStatus(plan.status),
      costCny: round4(cost),
    });
  }
  for (const shot of shots) {
    const cost = derivedRunCostCny(shot);
    shotRaw += cost;
    items.push({
      kind: 'shot',
      runId: shot.runId,
      label: shot.label || shot.sceneId,
      status: itemStatus(shot.status),
      costCny: round4(cost),
    });
  }
  for (const sprite of sprites) {
    const cost = derivedRunCostCny(sprite);
    spriteRaw += cost;
    items.push({
      kind: 'sprite',
      runId: sprite.runId,
      label: sprite.label || sprite.slot,
      status: itemStatus(sprite.status),
      costCny: round4(cost),
    });
  }
  const totalCny = round4(planRaw + shotRaw + spriteRaw);
  if (totalCny <= 0) return undefined;
  return {
    totalCny,
    planCny: round4(planRaw),
    shotCny: round4(shotRaw),
    spriteCny: round4(spriteRaw),
    shotCount: shots.filter((shot) => shot.status === 'succeeded').length,
    shotAttempts: shots.length,
    planAttempts: plans.length,
    spriteAttempts: sprites.length,
    items,
  };
}

const SAFE_RUN_DIR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 读取 runs/<runId>/summary.json；目录名非法、文件缺失或 JSON 损坏时返回 undefined。 */
function readRunSummary(runsRoot: string, runId: string): Record<string, unknown> | undefined {
  if (!SAFE_RUN_DIR_ID.test(runId) || runId.includes('..')) return undefined;
  const path = join(runsRoot, runId, 'summary.json');
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 本地模式读取派生记录：多拍按 summary 里的 sourceRunId 归属，方案分析按 manifest 登记的 planRunIds 读取。
 * 缺失、损坏或目录名非法的记录直接跳过，不抛错。
 */
export function loadLocalDerivedRuns(runsRoot: string, query: LocalDerivedRunsQuery): LocalDerivedRuns {
  const shots: ShotRunRecord[] = [];
  const sprites: OotdSpriteRunRecord[] = [];
  const plans: WardrobeRunRecord[] = [];
  const sources = new Set(query.sourceRunIds);

  if (sources.size > 0) {
    let names: string[] = [];
    try {
      if (existsSync(runsRoot)) names = readdirSync(runsRoot);
    } catch {
      names = [];
    }
    for (const name of names) {
      const record = readRunSummary(runsRoot, name);
      if (!record || (record.kind !== 'shot' && record.kind !== 'sprite')) continue;
      if (typeof record.sourceRunId !== 'string' || !sources.has(record.sourceRunId)) continue;
      if (record.kind === 'sprite') sprites.push(record as unknown as OotdSpriteRunRecord);
      else shots.push(record as unknown as ShotRunRecord);
    }
  }
  for (const runId of new Set(query.planRunIds)) {
    const record = readRunSummary(runsRoot, runId);
    if (record && record.kind === 'vision') plans.push(record as unknown as WardrobeRunRecord);
  }
  return {
    shots: shots.sort(byStartedAt),
    plans: plans.sort(byStartedAt),
    sprites: sprites.sort(byStartedAt),
  };
}