import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.ts';
import { asRecord, describeError, errorSnippet, requestJson } from '../http.ts';
import type { Category, ProviderRunResult, TestCase } from '../types.ts';

export interface AidgePlan {
  categories: Category[];
  tryonType: 'singletryon' | 'multitryon';
  mode: 'lite' | 'plus';
  resolution: '1K';
  itemCount: number;
}

function fail(message: string): never {
  throw new Error(`[aidge] ${message}`);
}

export function planAidge(testCase: TestCase): AidgePlan {
  const images = testCase.garmentImages;
  if (images.length === 0) fail('至少需要 1 张衣服图');
  if (images.length > 2) fail('ClothImageUrl 最多 2 张图片；多件商品请合并在图片中，不要直接传 3 张以上');

  const categories: Category[] = [];
  let itemCount = 0;
  images.forEach((garment, index) => {
    if (garment.categories.length === 0) fail(`garmentImages[${index}] 至少指定 1 个类别`);
    itemCount += garment.categories.length;
    for (const category of garment.categories) {
      // 外部接口不认识整套造型；它本身就是一件整身衣物，按连衣裙上报。
      const mapped = category === 'costume' ? 'dresses' : category;
      if (!categories.includes(mapped)) categories.push(mapped);
    }
  });

  if (itemCount > 6) fail('标准版单次搭配最多 6 件服装及配饰');
  if (categories.length > 14) fail('ClothType 类别数量异常');

  if (testCase.options?.aidgeResolution === '2K') {
    fail('同步接口只支持 1K；2K 仅异步单件可用，本 M0 工具不执行 2K');
  }

  const tryonType = testCase.options?.tryonType ?? (testCase.mode === 'single' ? 'singletryon' : 'multitryon');
  if (tryonType === 'singletryon' && (images.length !== 1 || itemCount !== 1)) {
    fail('singletryon 要求恰好 1 张图片且该图片只有 1 件主体商品');
  }
  if (testCase.mode === 'single' && tryonType !== 'singletryon') {
    fail('single 用例必须使用 singletryon');
  }

  return {
    categories,
    tryonType,
    mode: testCase.options?.aidgeMode ?? 'plus',
    resolution: '1K',
    itemCount,
  };
}

export function estimateAidgeCost(config: AppConfig): number {
  return config.costs.aidge1kUnitCny;
}

export function buildAidgeQueryParams(
  testCase: TestCase,
  personUrl: string,
  garmentUrls: string[],
): Record<string, string> {
  const plan = planAidge(testCase);
  const params: Record<string, string> = {
    Format: 'JSON',
    ModelImageUrl: personUrl,
    ClothImageUrl: garmentUrls.join(','),
    ClothType: plan.categories.join(','),
    Resolution: plan.resolution,
    TryonType: plan.tryonType,
    Mode: plan.mode,
    Quality: testCase.options?.quality ?? 'high',
  };
  if (testCase.options?.ratio) params.Ratio = testCase.options.ratio;
  return params;
}

export async function runAidge(
  testCase: TestCase,
  config: AppConfig,
  personUrl: string,
  garmentUrls: string[],
): Promise<ProviderRunResult> {
  if (!config.aidgeApiKey) throw new Error('缺少 AIDGE_API_KEY');

  const startedAt = Date.now();
  const params = buildAidgeQueryParams(testCase, personUrl, garmentUrls);
  const url = new URL(config.aidgeEndpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  let response: Awaited<ReturnType<typeof requestJson>>;
  try {
    response = await requestJson(
      url.toString(),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.aidgeApiKey}`,
          'x-acs-action': 'AiTryOn',
          'x-acs-version': '2026-04-28',
          'x-acs-date': new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          'x-acs-signature-nonce': randomUUID(),
          'x-acs-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          Accept: 'application/json',
        },
      },
      90_000,
    );
  } catch (error) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }

  const root = asRecord(response.json);
  const data = asRecord(root?.Data);
  const imageUrl = typeof data?.ImageUrl === 'string' ? data.ImageUrl : undefined;

  if (!response.ok || root?.Success !== true || !imageUrl) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      rawFinal: response.json ?? response.text,
      error: `HTTP ${response.status}: ${errorSnippet(response)}`,
    };
  }

  return {
    status: 'succeeded',
    resultUrl: imageUrl,
    totalLatencyMs: Date.now() - startedAt,
    rawFinal: response.json,
    usage: data?.UsageMap,
  };
}
