import { preflightAssets, type AssetSourceOptions } from './assets.ts';
import type { AppConfig } from './config.ts';
import { estimateAidgeCost, planAidge } from './providers/aidge.ts';
import { estimateBailianCost, planBailian } from './providers/bailian.ts';
import { buildRelayImageLayout, estimateRelayCost, planRelay } from './providers/relay-media.ts';
import {
  buildStageCase,
  continuationContext,
  planRelayStages,
  type RelayContinuationContext,
  type RelayStageChain,
  type RelayStagePlan,
} from './providers/relay-stages.ts';
import { estimateShapeReviewCostCny } from './shape-check.ts';
import type { AssetMap, TestCase } from './types.ts';

export interface CasePlan {
  testCase: TestCase;
  estimatedCostCny: number;
  summary: string;
  errors: string[];
}

export interface PlanCaseOptions {
  /** 多步试衣只有最后一步会执行生成后版型核对；中间步骤传 false。 */
  includeShapeReview?: boolean;
}

export function planCase(
  testCase: TestCase,
  assets: AssetMap,
  config: AppConfig,
  assetOptions: AssetSourceOptions = {},
  options: PlanCaseOptions = {},
): CasePlan {
  const errors = preflightAssets(testCase, assets, assetOptions);
  let estimatedCostCny = 0;
  let summary = '配置无效';

  try {
    if (testCase.provider === 'bailian') {
      const plan = planBailian(testCase);
      estimatedCostCny = estimateBailianCost(config);
      const top = plan.topImageIndex !== undefined ? testCase.garmentImages[plan.topImageIndex]! : undefined;
      const bottom = plan.bottomImageIndex !== undefined ? testCase.garmentImages[plan.bottomImageIndex]! : undefined;
      const parts = [
        top ? `上装=${top.label ?? top.categories.join('+')}` : undefined,
        bottom ? `下装=${bottom.label ?? bottom.categories.join('+')}` : undefined,
      ].filter((item): item is string => Boolean(item));
      summary = `百炼 ${testCase.mode} · ${plan.topImageIndex === undefined || plan.bottomImageIndex === undefined ? '单件/连体' : '上装+下装'} · ${parts.join(' / ')}`;
    } else if (testCase.provider === 'relay') {
      const plan = planRelay(testCase);
      estimatedCostCny = estimateRelayCost(config);
      if (options.includeShapeReview !== false) {
        estimatedCostCny += estimateShapeReviewCostCny(testCase, config);
      }
      const labels = testCase.garmentImages.map((garment) => garment.label ?? garment.categories.join('+'));
      summary = `中转 ${testCase.mode} · ${plan.imageCount} 张图（人物+${plan.imageCount - 1} 件）· ${labels.join(' / ')} · ${plan.aspectRatio} ${plan.resolution}`;
    } else {
      const plan = planAidge(testCase);
      estimatedCostCny = estimateAidgeCost(config);
      summary = `Aidge ${testCase.mode} · ${testCase.garmentImages.length} 张图 / ${plan.itemCount} 件 · ClothType=${plan.categories.join(',')} · TryonType=${plan.tryonType}`;
    }
  } catch (error) {
    errors.push((error as Error).message);
  }

  return { testCase, estimatedCostCny, summary, errors };
}

export interface TryonChainStagePlan {
  stage: RelayStagePlan;
  plan: CasePlan;
  continuation?: RelayContinuationContext;
}

export interface TryonChainPlan {
  testCase: TestCase;
  assets: AssetMap;
  stages: TryonChainStagePlan[];
  totalEstimatedCostCny: number;
  split: boolean;
  chain: RelayStageChain;
}

/**
 * 规划一次网页试衣：完整参考图 <=16 时就是单步；超过时按依赖顺序拆成多步，
 * 每一步单独做凭证/用例预检，费用按步数累加。
 */
export function planTryonChain(
  testCase: TestCase,
  assets: AssetMap,
  config: AppConfig,
  assetOptions: AssetSourceOptions = {},
): TryonChainPlan {
  const chain = planRelayStages(testCase);
  const stages = chain.stages.map((stage, index): TryonChainStagePlan => {
    const stageCase = buildStageCase(testCase, stage);
    const plan = planCase(stageCase, assets, config, assetOptions, {
      includeShapeReview: index === chain.stages.length - 1,
    });
    try {
      buildRelayImageLayout(stageCase, stage.blueprintIndexes);
    } catch (error) {
      plan.errors.push((error as Error).message);
    }
    return {
      stage,
      plan,
      ...(index > 0 ? { continuation: continuationContext(testCase, chain, index) } : {}),
    };
  });
  return {
    testCase,
    assets,
    stages,
    totalEstimatedCostCny: stages.reduce((sum, stage) => sum + stage.plan.estimatedCostCny, 0),
    split: chain.split,
    chain,
  };
}

export function formatCaseLine(plan: CasePlan): string {
  const state = plan.errors.length === 0 ? '就绪' : '未就绪';
  return `${plan.testCase.id} | ${state} | 预计 ¥${plan.estimatedCostCny.toFixed(2)} | ${plan.summary}`;
}

export function printPlanDetails(plan: CasePlan): void {
  console.log(formatCaseLine(plan));
  if (plan.testCase.notes) console.log(`  说明：${plan.testCase.notes}`);
  for (const error of plan.errors) console.log(`  问题：${error}`);
}
