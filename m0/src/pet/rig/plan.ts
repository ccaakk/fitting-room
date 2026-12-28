// 2.5D 桌宠生成计划：默认候选/表情数量与费用预估（列表接口和任务启动共用）。
import { relayEstimateCostCny, visionEstimateCostCny, type RelayConfig } from '../../config.ts';

export const PET_RIG_DEFAULT_CANDIDATES = 3;
export const PET_RIG_MAX_CANDIDATES = 6;
export const PET_RIG_DEFAULT_EXPRESSIONS = ['smile', 'surprised'] as const;
export const PET_RIG_MAX_EXPRESSIONS = 4;
export const PET_RIG_DEFAULT_BUDGET_CNY = 5;
export const PET_RIG_EXPRESSION_NAME = /^[a-z0-9_-]{1,24}$/;

export interface PetRigPlan {
  candidates: number;
  expressions: string[];
  budgetCny: number;
  imageCalls: number;
  visionCalls: number;
  imageEstimateCny: number;
  visionEstimateCny: number;
  estimatedCostCny: number;
}

export interface PetRigPlanOptions {
  candidates?: unknown;
  expressions?: unknown;
  budgetCny?: unknown;
}

/** 规范表情名：去重、只允许小写安全名、最多 4 个；未传或全非法时回落到默认 smile/surprised。 */
export function normalizeRigExpressionNames(raw: unknown): string[] {
  const source = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [...PET_RIG_DEFAULT_EXPRESSIONS];
  const names: string[] = [];
  for (const item of source) {
    const name = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (!PET_RIG_EXPRESSION_NAME.test(name) || names.includes(name)) continue;
    names.push(name);
    if (names.length >= PET_RIG_MAX_EXPRESSIONS) break;
  }
  return names.length > 0 ? names : [...PET_RIG_DEFAULT_EXPRESSIONS];
}

export function normalizeRigCandidateCount(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return PET_RIG_DEFAULT_CANDIDATES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > PET_RIG_MAX_CANDIDATES) {
    throw new Error(`候选数量必须是 1 到 ${PET_RIG_MAX_CANDIDATES} 的整数`);
  }
  return value;
}

/** 生成计划与预估费用：每张候选/表情 1 次生图；每个候选 1 次打分 + 1 次几何锚点视觉调用。 */
export function buildPetRigPlan(relay: RelayConfig, options: PetRigPlanOptions = {}): PetRigPlan {
  const candidates = normalizeRigCandidateCount(options.candidates);
  const expressions = normalizeRigExpressionNames(options.expressions);
  const budgetRaw = options.budgetCny ?? PET_RIG_DEFAULT_BUDGET_CNY;
  const budgetCny = Number(budgetRaw);
  if (!Number.isFinite(budgetCny) || budgetCny <= 0) throw new Error('预算必须是正数');
  const imageEstimateCny = relayEstimateCostCny(relay);
  const visionEstimateCny = visionEstimateCostCny(relay);
  const imageCalls = candidates + expressions.length;
  const visionCalls = candidates + 1;
  const estimatedCostCny = imageCalls * imageEstimateCny + visionCalls * visionEstimateCny;
  return {
    candidates,
    expressions,
    budgetCny,
    imageCalls,
    visionCalls,
    imageEstimateCny,
    visionEstimateCny,
    estimatedCostCny: Math.round(estimatedCostCny * 10000) / 10000,
  };
}
