import type { AppConfig } from '../config.ts';
import { asRecord, describeError, errorSnippet, HttpError, requestJson, sleep } from '../http.ts';
import type { ProviderRunResult, TestCase } from '../types.ts';

export interface BailianPlan {
  topImageIndex?: number;
  bottomImageIndex?: number;
}

const BAILIAN_CATEGORIES = new Set(['tops', 'bottoms', 'dresses', 'costume', 'tops_and_bottoms']);
const ALLOWED_RESOLUTIONS = new Set([-1, 1024, 1280]);

function fail(message: string): never {
  throw new Error(`[bailian] ${message}`);
}

/**
 * OutfitAnyone-Plus accepts at most one top and one bottom image.
 * Dresses / one-pieces are sent as the top garment with no bottom garment.
 */
export function planBailian(testCase: TestCase): BailianPlan {
  if (testCase.garmentImages.length === 0) fail('至少需要 1 张衣服图');
  if (testCase.mode === 'single' && testCase.garmentImages.length !== 1) {
    fail('single 模式只能有 1 张衣服图');
  }
  if (testCase.mode === 'outfit' && testCase.garmentImages.length > 2) {
    fail('outfit 模式最多 2 张衣服图（上装 + 下装）');
  }

  let topImageIndex: number | undefined;
  let bottomImageIndex: number | undefined;
  let onePieceIndex: number | undefined;

  testCase.garmentImages.forEach((garment, index) => {
    if (garment.categories.length !== 1) {
      fail(`garmentImages[${index}] 必须且只能指定 1 个类别；百炼不支持一张图多件`);
    }
    const category = garment.categories[0]!;
    if (!BAILIAN_CATEGORIES.has(category)) {
      fail(`garmentImages[${index}] 类别 ${category} 不在百炼支持范围内`);
    }
    if (category === 'tops') {
      if (topImageIndex !== undefined) fail('只能有一张上装图');
      topImageIndex = index;
    } else if (category === 'bottoms') {
      if (bottomImageIndex !== undefined) fail('只能有一张下装图');
      bottomImageIndex = index;
    } else {
      if (onePieceIndex !== undefined) fail('连衣裙/连体衣只能有一张');
      onePieceIndex = index;
    }
  });

  if (onePieceIndex !== undefined && (topImageIndex !== undefined || bottomImageIndex !== undefined)) {
    fail('连衣裙/连体衣不能与上装或下装同时提交');
  }
  if (topImageIndex === undefined && bottomImageIndex === undefined && onePieceIndex === undefined) {
    fail('没有可提交的衣服');
  }

  const resolution = testCase.options?.resolution ?? -1;
  if (!ALLOWED_RESOLUTIONS.has(resolution)) {
    fail(`resolution 只允许 -1、1024 或 1280，当前为 ${resolution}`);
  }

  return {
    topImageIndex: topImageIndex ?? onePieceIndex,
    bottomImageIndex,
  };
}

export function effectiveBailianModel(testCase: TestCase, config: AppConfig): string {
  return testCase.options?.model ?? config.bailianModel;
}

export function buildBailianHeaders(apiKey: string, inputUrls: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'X-DashScope-Async': 'enable',
  };
  if (inputUrls.some((url) => /^oss:\/\//i.test(url))) {
    headers['X-DashScope-OssResourceResolve'] = 'enable';
  }
  return headers;
}

export function estimateBailianCost(config: AppConfig): number {
  return config.costs.bailianUnitCny;
}

export function buildBailianPayload(
  testCase: TestCase,
  config: AppConfig,
  personUrl: string,
  garmentUrls: string[],
): Record<string, unknown> {
  const plan = planBailian(testCase);
  const input: Record<string, string> = { person_image_url: personUrl };
  if (plan.topImageIndex !== undefined) input.top_garment_url = garmentUrls[plan.topImageIndex]!;
  if (plan.bottomImageIndex !== undefined) input.bottom_garment_url = garmentUrls[plan.bottomImageIndex]!;

  return {
    model: effectiveBailianModel(testCase, config),
    input,
    parameters: {
      restore_face: testCase.options?.restoreFace ?? true,
      resolution: testCase.options?.resolution ?? -1,
    },
  };
}

function extractBailianTaskId(json: unknown): string | undefined {
  const output = asRecord(asRecord(json)?.output);
  return typeof output?.task_id === 'string' ? output.task_id : undefined;
}

function extractBailianFailure(json: unknown, fallback: string): string {
  const root = asRecord(json);
  const output = asRecord(root?.output);
  const code = (typeof root?.code === 'string' && root.code) || (typeof output?.code === 'string' && output.code) || undefined;
  const message =
    (typeof root?.message === 'string' && root.message) ||
    (typeof output?.message === 'string' && output.message) ||
    fallback;
  return code ? `${code}: ${message}` : message;
}

function extractBailianResultUrl(json: unknown): string | undefined {
  const output = asRecord(asRecord(json)?.output);
  if (!output) return undefined;
  const results = output.results;
  if (Array.isArray(results)) {
    for (const item of results) {
      const record = asRecord(item);
      if (typeof record?.url === 'string' && record.url) return record.url;
    }
  }
  return typeof output.image_url === 'string' ? output.image_url : undefined;
}

export async function runBailian(
  testCase: TestCase,
  config: AppConfig,
  personUrl: string,
  garmentUrls: string[],
): Promise<ProviderRunResult> {
  if (!config.dashscopeApiKey) throw new Error('缺少 DASHSCOPE_API_KEY');

  const startedAt = Date.now();
  const payload = buildBailianPayload(testCase, config, personUrl, garmentUrls);
  const headers = buildBailianHeaders(config.dashscopeApiKey, [personUrl, ...garmentUrls]);

  let submit: Awaited<ReturnType<typeof requestJson>>;
  const submitStartedAt = Date.now();
  try {
    submit = await requestJson(
      `${config.dashscopeBaseUrl}/services/aigc/image2image/image-synthesis`,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      60_000,
    );
  } catch (error) {
    return {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAt,
      error: describeError(error),
    };
  }
  const submitLatencyMs = Date.now() - submitStartedAt;

  if (!submit.ok) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json ?? submit.text,
      error: `提交失败 HTTP ${submit.status}: ${errorSnippet(submit)}`,
    };
  }

  const taskId = extractBailianTaskId(submit.json);
  if (!taskId) {
    return {
      status: 'failed',
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json,
      error: `提交响应中没有 output.task_id：${errorSnippet(submit)}`,
    };
  }

  const deadline = startedAt + config.pollTimeoutMs;
  let rawFinal: unknown = submit.json;

  while (Date.now() < deadline) {
    await sleep(config.pollIntervalMs);

    let poll: Awaited<ReturnType<typeof requestJson>>;
    try {
      poll = await requestJson(
        `${config.dashscopeBaseUrl}/tasks/${encodeURIComponent(taskId)}`,
        { method: 'GET', headers: { Authorization: `Bearer ${config.dashscopeApiKey}` } },
        30_000,
      );
    } catch (error) {
      if (error instanceof HttpError) {
        // Transient network errors are retried until the deadline.
        continue;
      }
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        error: describeError(error),
      };
    }

    rawFinal = poll.json ?? poll.text;
    if (!poll.ok) {
      if (poll.status >= 500 || poll.status === 429) continue;
      return {
        status: 'failed',
        providerTaskId: taskId,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        error: `查询失败 HTTP ${poll.status}: ${errorSnippet(poll)}`,
      };
    }

    const output = asRecord(asRecord(poll.json)?.output);
    const taskStatus = typeof output?.task_status === 'string' ? output.task_status : 'UNKNOWN';
    const root = asRecord(poll.json);

    if (taskStatus === 'SUCCEEDED') {
      const resultUrl = extractBailianResultUrl(poll.json);
      if (!resultUrl) {
        return {
          status: 'failed',
          providerTaskId: taskId,
          submitLatencyMs,
          totalLatencyMs: Date.now() - startedAt,
          rawSubmit: submit.json,
          rawFinal,
          usage: root?.usage,
          error: '任务成功但响应中没有结果图片 URL',
        };
      }
      return {
        status: 'succeeded',
        providerTaskId: taskId,
        resultUrl,
        submitLatencyMs,
        totalLatencyMs: Date.now() - startedAt,
        rawSubmit: submit.json,
        rawFinal,
        usage: root?.usage,
      };
    }

    if (taskStatus === 'PENDING' || taskStatus === 'RUNNING') continue;

    return {
      status: 'failed',
      providerTaskId: taskId,
      submitLatencyMs,
      totalLatencyMs: Date.now() - startedAt,
      rawSubmit: submit.json,
      rawFinal,
      usage: root?.usage,
      error: extractBailianFailure(poll.json, `任务状态 ${taskStatus}`),
    };
  }

  return {
    status: 'failed',
    providerTaskId: taskId,
    submitLatencyMs,
    totalLatencyMs: Date.now() - startedAt,
    rawSubmit: submit.json,
    rawFinal,
    error: `轮询超时（${config.pollTimeoutMs}ms），任务可能仍在云端处理，请按 providerTaskId 人工核对`,
  };
}
