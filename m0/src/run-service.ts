import { reservedSpendCny } from './ledger.ts';
import type { CasePlan } from './plan.ts';
import { AssetUrlResolver, caseNeedsOss, executeCase } from './runner.ts';
import { RELAY_BASE_URL_MISSING_MESSAGE, type AppConfig } from './config.ts';
import type { AssetMap, RunRecord } from './types.ts';

/**
 * 调用被拒绝时抛出的错误。status 用于网页端映射 HTTP 状态码：
 * 配置/凭证问题是 400。
 */
export class RunBlockedError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'RunBlockedError';
    this.status = status;
  }
}

export interface BudgetSnapshot {
  /** 账本里累计的预估花费（元），只用于展示，不再设上限。 */
  reservedCny: number;
}

/** 当前账本占用，CLI 和网页共用。账本是浮点数累加，这里去掉尾差。 */
export function budgetSnapshot(): BudgetSnapshot {
  const round = (value: number): number => Math.round(value * 10000) / 10000;
  return { reservedCny: round(reservedSpendCny()) };
}

/**
 * 真实调用前的统一检查：凭证、OSS 依赖。
 * 任一不满足就抛 RunBlockedError，调用方负责展示 message。
 */
export function checkRunPrerequisites(
  plans: CasePlan[],
  config: AppConfig,
  assets: AssetMap,
): BudgetSnapshot & { totalCny: number } {
  const totalCny = plans.reduce((sum, plan) => sum + plan.estimatedCostCny, 0);

  if (plans.some((plan) => plan.testCase.provider === 'bailian') && !config.dashscopeApiKey) {
    throw new RunBlockedError('选中的百炼用例需要 DASHSCOPE_API_KEY；只跑中转用例可不填');
  }
  if (plans.some((plan) => plan.testCase.provider === 'relay') && !config.relay.baseUrl?.trim()) {
    throw new RunBlockedError(RELAY_BASE_URL_MISSING_MESSAGE);
  }
  if (plans.some((plan) => plan.testCase.provider === 'relay') && !config.relay.apiKey) {
    throw new RunBlockedError('选中的中转用例需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
  if (plans.some((plan) => plan.testCase.provider === 'aidge') && !config.aidgeApiKey) {
    throw new RunBlockedError('选中的用例需要 AIDGE_API_KEY');
  }
  if (plans.some((plan) => caseNeedsOss(plan.testCase, assets)) && !config.oss) {
    throw new RunBlockedError('选中的 Aidge 用例使用本地样图，需要配置 OSS_* 或改用公网 HTTPS url；百炼用例不需要 OSS');
  }

  return { ...budgetSnapshot(), totalCny };
}

/** 执行一个已通过检查的用例，与 CLI 行为完全一致。 */
export async function runCaseChecked(plan: CasePlan, config: AppConfig, assets: AssetMap): Promise<RunRecord> {
  return executeCase(plan, config, new AssetUrlResolver(config, assets));
}
