import { mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { caseAssetRefs, loadAssetBytes, resolveAssetSource } from './assets.ts';
import type { AppConfig } from './config.ts';
import { ROOT, relayEstimateCostCny, visionEstimateCostCny } from './config.ts';
import { DashScopeTempStore } from './dashscope-temp.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { downloadImage } from './image-download.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { imageSizeFromCaseOptions } from './sizes.ts';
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
  buildRelayContinuationPrompt,
  buildRelayRequest,
  estimateRelayCost,
  prepareRelayStageShape,
  runRelay,
  actualRelayCost,
  sanitizeRelayRequest,
  sniffImageMime,
  type RelayImage,
  type RelayShapeContext,
} from './providers/relay-media.ts';
import { hasRelayBlueprint, type RelayContinuationContext } from './providers/relay-stages.ts';
import type { AssetMap, AssetRef, ProviderName, ProviderRunResult, RunRecord, TestCase } from './types.ts';
import {
  estimateShapeReviewCostCny,
  reviewShape,
  targetShapeFields,
  type ShapeRepairExecutor,
  type ShapeVisionExecutor,
} from './shape-check.ts';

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

export function makeRunId(caseId: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  return `${caseId}-${stamp}`;
}

/** 按 provider 选择单价；试衣与账本共用。 */
export function estimateCaseCost(testCase: CasePlan['testCase'], config: AppConfig): number {
  if (testCase.provider === 'bailian') return estimateBailianCost(config);
  if (testCase.provider === 'relay') return estimateRelayCost(config);
  return estimateAidgeCost(config);
}

export function writeJson(path: string, value: unknown): void {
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

async function fetchResultBytes(url: string): Promise<{ bytes: Buffer; mime: string }> {
  const downloaded = await downloadImage(url, { label: '结果图片' });
  const bytes = downloaded.bytes;
  const header = (downloaded.contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const mime = sniffImageMime(bytes)
    ?? (/^image\/[a-z0-9.+-]+$/i.test(header) ? header : 'image/png');
  return { bytes, mime };
}

export function resultExtension(mime: string): string {
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/png') return '.png';
  return '.png';
}

export function writeResultFile(runDir: string, image: { bytes: Buffer; mime: string }): string {
  const filePath = join(runDir, `result${resultExtension(image.mime)}`);
  writeFileSync(filePath, image.bytes);
  return filePath;
}

async function downloadResult(url: string, runDir: string): Promise<string> {
  const image = await fetchResultBytes(url);
  return writeResultFile(runDir, image);
}

export interface RelayStageBaseImage {
  bytes: Buffer;
  mime: string;
  label?: string;
}

export interface RelayStageExecutionInput {
  testCase: TestCase;
  config: AppConfig;
  resolver: AssetUrlResolver;
  /** 第 2 步起传入上一步结果；第 1 步省略，使用 testCase.person。 */
  baseImage?: RelayStageBaseImage;
  /** 多步后续步骤的延续上下文；省略即单步提示词。 */
  continuation?: RelayContinuationContext;
  /** 精确指定本步要渲染的蓝图下标；省略时取全部有蓝图的单品。 */
  blueprintGarmentIndexes?: number[];
  /** 只有最终步骤/单步传运行目录；中间步骤不落盘。 */
  artifactDir?: string;
  shapeVisionExecute?: ShapeVisionExecutor;
  shapeRepairExecute?: ShapeRepairExecutor;
}

export interface RelayStageExecutionResult {
  status: 'succeeded' | 'failed';
  image?: { bytes: Buffer; mime: string };
  estimatedCostCny: number;
  actualCostCny?: number;
  durationMs: number;
  providerTaskId?: string;
  error?: string;
  shapeCheck?: RunRecord['shapeCheck'];
  shapeRepair?: RunRecord['shapeRepair'];
  blueprintUsed?: boolean;
  blueprintSkipped?: string;
}

function allRelayBlueprintIndexes(testCase: TestCase): number[] {
  return testCase.garmentImages
    .map((garment, index) => (hasRelayBlueprint(garment) ? index : -1))
    .filter((index) => index >= 0);
}

/**
 * 一步 relay 的实际费用：中转返回的实际扣费 + 版型核对/修补费用（拿不到实际值时按预估兜底）。
 * 中转本身拿不到实际扣费时整步返回 undefined，由调用方回退到预估（不额外叠加核对费用）。
 */
export function relayStageActualCostCny(
  usage: unknown,
  shapeCheck: RunRecord['shapeCheck'],
  shapeRepair: RunRecord['shapeRepair'],
  config: AppConfig,
): number | undefined {
  let total = actualRelayCost(usage);
  if (total === undefined) return undefined;
  if (shapeCheck) total += shapeCheck.costCny ?? visionEstimateCostCny(config.relay);
  if (shapeRepair?.attempted) total += shapeRepair.costCny ?? relayEstimateCostCny(config.relay);
  return total;
}

/**
 * 执行一步 relay 试衣：结果只保存在内存，不写结果图。
 * 只有传入 artifactDir 时才写蓝图、请求/响应快照和版型核对记录。
 */
export async function executeRelayStage(input: RelayStageExecutionInput): Promise<RelayStageExecutionResult> {
  const startedAtMs = Date.now();
  const { testCase, config, resolver } = input;
  const estimatedCostCny =
    estimateCaseCost(testCase, config) +
    (input.artifactDir ? estimateShapeReviewCostCny(testCase, config) : 0);
  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let relayShape: RelayShapeContext | undefined;
  let blueprintSkipped: string | undefined;
  let image: { bytes: Buffer; mime: string } | undefined;

  try {
    const blueprintIndexes = input.blueprintGarmentIndexes ?? allRelayBlueprintIndexes(testCase);
    const prepared = await prepareRelayStageShape(testCase, blueprintIndexes);
    relayShape = prepared.context;
    blueprintSkipped = prepared.skipped;
    if (relayShape && input.artifactDir) {
      writeFileSync(join(input.artifactDir, 'shape-blueprint-sheet.png'), relayShape.sheet.png);
      for (const panel of relayShape.panels) {
        writeFileSync(
          join(input.artifactDir, `shape-blueprint-${panel.garmentIndex + 1}.png`),
          panel.png,
        );
      }
    }
    const shape = relayShape;
    const assetOptions = { allowedRoots: resolver.allowedRoots };
    const [personAsset, garmentAssets, identityAsset] = await Promise.all([
      input.baseImage ? Promise.resolve(undefined) : loadAssetBytes(testCase.person, resolver.assets, assetOptions),
      Promise.all(testCase.garmentImages.map((garment) => loadAssetBytes(garment.asset, resolver.assets, assetOptions))),
      testCase.identityReference
        ? loadAssetBytes(testCase.identityReference, resolver.assets, assetOptions)
        : Promise.resolve(undefined),
    ]);
    const base: RelayImage = input.baseImage
      ? { label: input.baseImage.label ?? 'previous-result', mime: input.baseImage.mime, bytes: input.baseImage.bytes }
      : { label: personAsset!.label, mime: personAsset!.mime, bytes: personAsset!.bytes };
    const images: RelayImage[] = [
      base,
      ...garmentAssets.map((asset) => ({ label: asset.label, mime: asset.mime, bytes: asset.bytes })),
      ...(shape
        ? [...shape.panels]
            .sort((a, b) => a.imageNo - b.imageNo)
            .map((panel) => ({
              label: `shape-blueprint-${panel.garmentIndex + 1}`,
              mime: 'image/png',
              bytes: panel.png,
            }))
        : []),
      ...(identityAsset
        ? [{ label: identityAsset.label, mime: identityAsset.mime, bytes: identityAsset.bytes }]
        : []),
    ];
    const prompt = input.continuation
      ? buildRelayContinuationPrompt(testCase, shape, input.continuation)
      : undefined;
    const body = buildRelayRequest(testCase, config.relay, images, shape, prompt);
    const requestSnapshot = sanitizeRelayRequest(body);
    if (input.artifactDir) writeJson(join(input.artifactDir, 'request.json'), requestSnapshot);
    result = await runRelay(testCase, config, images, shape, prompt);
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      image = await fetchResultBytes(result.resultUrl);
    } catch (error) {
      result = {
        ...result,
        status: 'failed',
        error: `云端生成成功但结果下载失败：${describeError(error)}`,
      };
    }
  }

  let shapeCheck: RunRecord['shapeCheck'];
  let shapeRepair: RunRecord['shapeRepair'];
  if (relayShape && result.status === 'succeeded' && image) {
    try {
      const checks = relayShape.panels.flatMap((panel) => {
        const garment = testCase.garmentImages[panel.garmentIndex];
        if (!garment) return [];
        const targets = targetShapeFields(garment.categories, garment.garmentAttributes);
        if (targets.length === 0) return [];
        return [{
          garmentLabel: garment.detail?.trim() || `the garment in Image ${panel.imageNo}`,
          targets,
        }];
      });
      const outcome = await reviewShape({
        image: image.bytes,
        mime: image.mime,
        checks,
        config,
        blueprint: { bytes: relayShape.sheet.png, mime: 'image/png' },
        aspectRatio: testCase.options?.relayAspectRatio ?? '2:3',
        resolution: testCase.options?.relayResolution ?? '1K',
        model: testCase.options?.relayModel ?? config.relay.model,
        ...(input.shapeVisionExecute ? { visionExecute: input.shapeVisionExecute } : {}),
        ...(input.shapeRepairExecute ? { repairExecute: input.shapeRepairExecute } : {}),
      });
      shapeCheck = outcome.check;
      shapeRepair = outcome.repair;
      if (outcome.repaired && outcome.image) {
        image = { bytes: outcome.image, mime: 'image/jpeg' };
      }
      if (input.artifactDir && (outcome.check || outcome.repair)) {
        writeJson(join(input.artifactDir, 'shape-review.json'), { check: outcome.check, repair: outcome.repair });
      }
    } catch {
      // 校验/修补是增强步骤，失败不影响已经生成的结果。
    }
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  if (input.artifactDir) {
    writeJson(join(input.artifactDir, 'response.json'), redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    }));
  }
  const actualCostCny = relayStageActualCostCny(result.usage, shapeCheck, shapeRepair, config);
  return {
    status: result.status,
    image,
    estimatedCostCny,
    actualCostCny,
    durationMs: Date.now() - startedAtMs,
    providerTaskId: result.providerTaskId,
    error,
    shapeCheck,
    shapeRepair,
    blueprintUsed: relayShape ? true : undefined,
    blueprintSkipped: !relayShape && blueprintSkipped ? blueprintSkipped : undefined,
  };
}

export interface ExecuteCaseOptions {
  /** 运行产物目录；托管模式传该用户的 runs 目录，缺省 RUNS_DIR。 */
  runsDir?: string;
  /** 托管模式的记账/配额钩子；缺省写本地 ledger.jsonl。 */
  recorder?: RunRecorder;
  /** 测试注入：版型校验 / 修补；默认走真实中转。 */
  shapeVisionExecute?: ShapeVisionExecutor;
  shapeRepairExecute?: ShapeRepairExecutor;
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
  const estimatedCostCny =
    estimateCaseCost(testCase, config) +
    (testCase.provider === 'relay' ? estimateShapeReviewCostCny(testCase, config) : 0);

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

  if (testCase.provider === 'relay') {
    const stage = await executeRelayStage({
      testCase,
      config,
      resolver,
      artifactDir: runDir,
      ...(options.shapeVisionExecute ? { shapeVisionExecute: options.shapeVisionExecute } : {}),
      ...(options.shapeRepairExecute ? { shapeRepairExecute: options.shapeRepairExecute } : {}),
    });
    let resultFile: string | undefined;
    if (stage.status === 'succeeded' && stage.image) {
      const filePath = writeResultFile(runDir, stage.image);
      resultFile = relative(ROOT, filePath).replaceAll('\\', '/');
    }
    const imageSize = imageSizeFromCaseOptions(
      testCase.options?.relayResolution,
      testCase.options?.relayAspectRatio,
    );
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
      durationMs: stage.durationMs,
      status: stage.status,
      estimatedCostCny: stage.estimatedCostCny,
      actualCostCny: stage.actualCostCny,
      providerTaskId: stage.providerTaskId,
      resultFile,
      error: stage.error,
      estimatedSummary: plan.summary,
      notes: testCase.notes,
      ...(imageSize ? { imageSize } : {}),
      ...(stage.blueprintUsed ? { blueprintUsed: true } : {}),
      ...(stage.blueprintSkipped ? { blueprintSkipped: stage.blueprintSkipped } : {}),
      ...(stage.shapeCheck ? { shapeCheck: stage.shapeCheck } : {}),
      ...(stage.shapeRepair ? { shapeRepair: stage.shapeRepair } : {}),
    };
    writeJson(join(runDir, 'summary.json'), record);
    if (options.recorder) options.recorder.settle(record);
    else appendLedger(record);
    return record;
  }

  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let requestSnapshot: unknown;

  try {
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
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  let resultFile: string | undefined;
  let resultAbsPath: string | undefined;
  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      const downloaded = await downloadResult(result.resultUrl, runDir);
      resultAbsPath = downloaded;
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
