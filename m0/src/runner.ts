import { mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { caseAssetRefs, loadAssetBytes, resolveAssetSource } from './assets.ts';
import type { AppConfig } from './config.ts';
import { ROOT } from './config.ts';
import { DashScopeTempStore } from './dashscope-temp.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { OssAssetStore } from './oss.ts';
import type { RunRecorder } from './run-store.ts';
import type { CasePlan } from './plan.ts';
import { estimateAidgeCost, buildAidgeQueryParams, runAidge } from './providers/aidge.ts';
import {
  estimateBailianCost,
  buildBailianPayload,
  effectiveBailianModel,
  runBailian,
} from './providers/bailian.ts';
import {
  buildRelayRequest,
  estimateRelayCost,
  runRelay,
  actualRelayCost,
  sanitizeRelayRequest,
  type RelayImage,
} from './providers/relay-media.ts';
import type { AssetMap, AssetRef, ProviderName, ProviderRunResult, RunRecord } from './types.ts';

export interface AssetTarget {
  provider: ProviderName;
  /** 必须与试衣请求使用的模型一致；百炼本地文件临时上传时需要。 */
  bailianModel?: string;
}

export type FileDelivery = 'dashscope-temp' | 'oss' | 'unavailable';

/** relay 通道直接内联图片字节，不使用这里返回的 URL。 */
export function selectFileDelivery(provider: ProviderName, hasOss: boolean): FileDelivery {
  if (provider === 'bailian') return 'dashscope-temp';
  if (provider === 'relay') return 'unavailable';
  return hasOss ? 'oss' : 'unavailable';
}

export class AssetUrlResolver {
  private readonly store?: OssAssetStore;
  private readonly tempStore?: DashScopeTempStore;

  constructor(
    config: AppConfig,
    readonly assets: AssetMap,
    readonly allowedRoots: string[] = [],
  ) {
    if (config.oss) this.store = new OssAssetStore(config.oss, config.signedUrlTtlSeconds);
    if (config.dashscopeApiKey) {
      this.tempStore = new DashScopeTempStore({
        apiKey: config.dashscopeApiKey,
        baseUrl: config.dashscopeBaseUrl,
      });
    }
  }

  async resolve(ref: AssetRef, target: AssetTarget): Promise<string> {
    const source = resolveAssetSource(ref, this.assets, { allowedRoots: this.allowedRoots });
    if (source.kind === 'url') return source.url!;

    const filePath = source.filePath;
    if (!filePath) throw new Error(`资源 ${source.label} 缺少本地文件路径`);

    const delivery = selectFileDelivery(target.provider, Boolean(this.store));
    if (delivery === 'dashscope-temp') {
      if (!target.bailianModel) throw new Error('百炼本地样图缺少模型名，无法临时上传');
      if (!this.tempStore) {
        throw new Error(`资源 ${source.label} 是本地文件，调用百炼需要 DASHSCOPE_API_KEY 才能临时上传`);
      }
      return (await this.tempStore.upload(filePath, target.bailianModel)).url;
    }
    if (delivery === 'oss') {
      return (await this.store!.uploadAndSign(filePath)).url;
    }
    throw new Error(
      `资源 ${source.label} 是本地文件，Aidge 需要公网 HTTPS URL，请配置 OSS_* 或在 assets.json 中改用公网 url`,
    );
  }
}

export function caseHasLocalAssets(testCase: CasePlan['testCase'], assets: AssetMap): boolean {
  return caseAssetRefs(testCase).some(({ ref }) => {
    try {
      return resolveAssetSource(ref, assets).kind === 'file';
    } catch {
      return false;
    }
  });
}

/** 只有 Aidge 的本地文件需要 OSS；百炼走临时上传，relay 直接内联字节。 */
export function caseNeedsOss(testCase: CasePlan['testCase'], assets: AssetMap): boolean {
  return testCase.provider === 'aidge' && caseHasLocalAssets(testCase, assets);
}

function makeRunId(caseId: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  return `${caseId}-${stamp}`;
}

/** 按 provider 选择单价；试衣与账本共用。 */
export function estimateCaseCost(testCase: CasePlan['testCase'], config: AppConfig): number {
  if (testCase.provider === 'bailian') return estimateBailianCost(config);
  if (testCase.provider === 'relay') return estimateRelayCost(config);
  return estimateAidgeCost(config);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function chooseImageExtension(contentType: string | null, url: string): string {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('png')) return '.png';
  if (type.includes('webp')) return '.webp';
  if (type.includes('jpeg') || type.includes('jpg')) return '.jpg';
  if (url.startsWith('data:')) {
    // Gemini 协议会把生成图片作为 data URL 返回；避免对整个多 MB 字符串做 URL 解析。
    const head = url.slice(5, url.indexOf(',') >= 0 ? url.indexOf(',') : 64).toLowerCase();
    if (head.includes('png')) return '.png';
    if (head.includes('webp')) return '.webp';
    if (head.includes('jpeg') || head.includes('jpg')) return '.jpg';
    return '.png';
  }
  const pathname = new URL(url).pathname.toLowerCase();
  const ext = extname(pathname);
  return ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.png';
}

async function downloadResult(url: string, runDir: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载结果图片失败 HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('下载结果图片为空');
  const ext = chooseImageExtension(response.headers.get('content-type'), url);
  const filePath = join(runDir, `result${ext}`);
  writeFileSync(filePath, bytes);
  return filePath;
}

export interface ExecuteCaseOptions {
  /** 运行产物目录；托管模式传该用户的 runs 目录，缺省 RUNS_DIR。 */
  runsDir?: string;
  /** 托管模式的记账/配额钩子；缺省写本地 ledger.jsonl。 */
  recorder?: RunRecorder;
}

export async function executeCase(
  plan: CasePlan,
  config: AppConfig,
  resolver: AssetUrlResolver,
  options: ExecuteCaseOptions = {},
): Promise<RunRecord> {
  if (plan.errors.length > 0) {
    throw new Error(`用例 ${plan.testCase.id} 尚未就绪，不能执行`);
  }

  const testCase = plan.testCase;
  const runsRoot = options.runsDir ?? RUNS_DIR;
  const runId = makeRunId(testCase.id);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = estimateCaseCost(testCase, config);

  // 付费前预留额度：超限时在这里抛出，厂商调用不会发生，也不建运行目录。
  options.recorder?.reserve({
    runId,
    kind: 'tryon',
    provider: testCase.provider,
    model: testCase.provider === 'relay'
      ? (testCase.options?.relayModel ?? config.relay.model)
      : testCase.provider === 'bailian'
        ? effectiveBailianModel(testCase, config)
        : undefined,
    version: testCase.provider === 'relay' ? config.relay.version : undefined,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (options.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  writeJson(join(runDir, 'case.json'), testCase);

  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let requestSnapshot: unknown;

  try {
    if (testCase.provider === 'relay') {
      // relay 通道直接读取本地字节并内联，不经过 URL 解析。
      const assetOptions = { allowedRoots: resolver.allowedRoots };
      const loaded = await Promise.all([
        loadAssetBytes(testCase.person, resolver.assets, assetOptions),
        ...testCase.garmentImages.map((garment) => loadAssetBytes(garment.asset, resolver.assets, assetOptions)),
        // 身份参考图排在最后一张，服装图编号 Image 2.. 不受影响。
        ...(testCase.identityReference
          ? [loadAssetBytes(testCase.identityReference, resolver.assets, assetOptions)]
          : []),
      ]);
      const images: RelayImage[] = loaded.map((asset) => ({
        label: asset.label,
        mime: asset.mime,
        bytes: asset.bytes,
      }));
      const body = buildRelayRequest(testCase, config.relay, images);
      requestSnapshot = sanitizeRelayRequest(body);
      writeJson(join(runDir, 'request.json'), requestSnapshot);
      result = await runRelay(testCase, config, images);
    } else {
      const target: AssetTarget = testCase.provider === 'bailian'
        ? { provider: 'bailian', bailianModel: effectiveBailianModel(testCase, config) }
        : { provider: 'aidge' };
      const [personUrl, ...garmentUrls] = await Promise.all([
        resolver.resolve(testCase.person, target),
        ...testCase.garmentImages.map((garment) => resolver.resolve(garment.asset, target)),
      ]);

      if (!personUrl) throw new Error('人物图 URL 解析失败');

      if (testCase.provider === 'bailian') {
        const payload = buildBailianPayload(testCase, config, personUrl, garmentUrls);
        requestSnapshot = redactUrlsDeep(payload);
        writeJson(join(runDir, 'request.json'), requestSnapshot);
        result = await runBailian(testCase, config, personUrl, garmentUrls);
      } else {
        const params = buildAidgeQueryParams(testCase, personUrl, garmentUrls);
        requestSnapshot = redactUrlsDeep(params);
        writeJson(join(runDir, 'request.json'), requestSnapshot);
        result = await runAidge(testCase, config, personUrl, garmentUrls);
      }
    }
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  let resultFile: string | undefined;
  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      const downloaded = await downloadResult(result.resultUrl, runDir);
      resultFile = relative(ROOT, downloaded).replaceAll('\\', '/');
    } catch (error) {
      result = {
        ...result,
        status: 'failed',
        error: `云端生成成功但结果下载失败：${describeError(error)}`,
      };
    }
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(join(runDir, 'response.json'), redactUrlsDeep({
    providerTaskId: result.providerTaskId,
    status: result.status,
    usage: result.usage,
    error,
    rawSubmit: result.rawSubmit,
    rawFinal: result.rawFinal,
    request: requestSnapshot,
  }));

  const record: RunRecord = {
    kind: 'tryon',
    runId,
    caseId: testCase.id,
    personId: testCase.personId,
    personName: testCase.personName,
    provider: testCase.provider,
    mode: testCase.mode,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    resultFile,
    error,
    estimatedSummary: plan.summary,
    notes: testCase.notes,
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (options.recorder) options.recorder.settle(record);
  else appendLedger(record);
  return record;
}
