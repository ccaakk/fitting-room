import { preflightAssets, type AssetSourceOptions } from './assets.ts';
import type { AppConfig } from './config.ts';
import { estimateAidgeCost, planAidge } from './providers/aidge.ts';
import { estimateBailianCost, planBailian } from './providers/bailian.ts';
import { estimateRelayCost, planRelay } from './providers/relay-media.ts';
import type { AssetMap, TestCase } from './types.ts';

export interface CasePlan {
  testCase: TestCase;
  estimatedCostCny: number;
  summary: string;
  errors: string[];
}

export function planCase(
  testCase: TestCase,
  assets: AssetMap,
  config: AppConfig,
  assetOptions: AssetSourceOptions = {},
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

export function formatCaseLine(plan: CasePlan): string {
  const state = plan.errors.length === 0 ? '就绪' : '未就绪';
  return `${plan.testCase.id} | ${state} | 预计 ¥${plan.estimatedCostCny.toFixed(2)} | ${plan.summary}`;
}

export function printPlanDetails(plan: CasePlan): void {
  console.log(formatCaseLine(plan));
  if (plan.testCase.notes) console.log(`  说明：${plan.testCase.notes}`);
  for (const error of plan.errors) console.log(`  问题：${error}`);
}
