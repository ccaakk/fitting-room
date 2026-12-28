import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadAssets } from '../assets.ts';
import {
  checkMutationGuards,
  cleanupExpiredSessions,
  clearSessionCookie,
  createSession,
  getSessionUser,
  LoginLimiter,
  parseCookies,
  revokeSession,
  sessionCookie,
  SESSION_COOKIE,
  type SessionUser,
} from '../auth.ts';
import {
  isRelayProtocol,
  isVisionProtocol,
  loadConfig,
  hasVisionBaseUrl,
  ROOT,
  relayEstimateCostCny,
  resolveRelayVersion,
  resolveVisionApiKey,
  visionEstimateCostCny,
  visionProtocolOf,
  type AppConfig,
  type RelayConfig,
  type RelayModelOption,
} from '../config.ts';
import { ensureThumb, parseThumbWidth, THUMB_CACHE_CONTROL } from '../thumbs.ts';
import {
  DEFAULT_IMAGE_SIZE,
  DEFAULT_IMAGE_SIZE_CATALOG,
  IMAGE_ASPECT_RATIOS,
  IMAGE_RESOLUTIONS,
  imageSizeCatalogOf,
  parseImageSize,
  resolveImageSize,
  isImageSizeInCatalog,
  ImageSizeError,
  type ImageSize,
  type ImageSizeCatalog,
} from '../sizes.ts';
import type { Db } from '../db.ts';
import sharp from 'sharp';
import {
  cropIdentityHeadshot,
  faceDetailBoxFromHeadBox,
  normalizeFaceDetailBox,
  normalizeUploadImage,
  UPLOAD_MAX_BYTES,
} from '../image-prep.ts';
import {
  checkModelPhoto as defaultCheckModelPhoto,
  type ModelPhotoCheckFn,
  type ModelPhotoCheckResult,
} from '../model-photo-check.ts';
import { findPosePreset, makeCustomPosePreset, POSE_PRESETS, type PosePreset } from '../model-presets.ts';
import {
  assertImportedQuota,
  modelGenderOf,
  ModelError,
  ModelStore,
  normalizeModelGender,
  normalizeModelName,
  normalizePreservePrompt,
  type ModelPose,
  type ModelProfile,
  type ModelStyle,
} from '../models.ts';
import { assertPoseReady, runPoseGeneration } from '../pose-gen.ts';
import {
  BAG_CARRY_VALUES,
  GARMENT_SOCK_LENGTH_VALUES,
  OUTERWEAR_WEAR_VALUES,
  SCARF_WEAR_VALUES,
  SOCK_LENGTH_DEFAULTS,
  TIE_WEAR_VALUES,
  applicableGarmentAttributeFields,
  filterGarmentAttributesByCategory,
  isUpperBodyCategory,
  parseGarmentAttributes,
  resolveLayerProfile,
  sockLayerRankOf,
  type BagCarryStyle,
  type GarmentAttributes,
  type GarmentLayerProfile,
  type OuterwearWearStyle,
  type ScarfWearStyle,
  type TieWearStyle,
} from '../garment-attributes.ts';
import { isGarmentLayer, solveUpperLayerPlacement } from '../tryon-layers.ts';
import {
  applicableFitAdjustmentFields,
  applyFitAdjustment,
  describeFitAdjustmentLabelZh,
  FIT_ADJUSTMENT_SOURCES,
  isValidFitAdjustment,
  normalizeFitAdjustment,
  type FitAdjustment,
  type FitAdjustmentSelection,
  type FitAdjustmentSource,
} from '../garment-fit-adjust.ts';
import {
  runGarmentImageGeneration,
  type GarmentGenerationOutcome,
} from '../garment-gen.ts';
import {
  runWardrobeVisionParse,
  type VisionParseOutcome,
} from '../wardrobe-vision.ts';
import {
  streamWardrobeVisionParse,
  type VisionStreamEvent,
  type VisionStreamParseInput,
} from '../wardrobe-vision-stream.ts';
import {
  markPoseJobFatal,
  PoseJobConflictError,
  PoseJobRegistry,
  type PoseJobItemSpec,
} from '../pose-jobs.ts';
import {
  PhotoImportJobError,
  PhotoImportRegistry,
  type PhotoImportGarmentInput,
  type PhotoImportRunners,
  type PhotoImportWardrobeInput,
} from '../photo-import-jobs.ts';
import { budgetSnapshot, checkRunPrerequisites, RunBlockedError, runCaseChecked } from '../run-service.ts';
import { planTryonChain, type CasePlan, type TryonChainPlan } from '../plan.ts';
import { executeTryonChain, type ExecuteTryonChainOptions } from '../relay-chain.ts';
import { ProductImportError } from '../product-import/errors.ts';
import { ProductImportService, type ProductImportServiceLike } from '../product-import/service.ts';
import { ProductImportStore } from '../product-import/store.ts';
import { loadRunRecords, writeReport } from '../report.ts';
import { AssetUrlResolver, executeCase } from '../runner.ts';
import {
  assertQuotaAvailable,
  countRuns as countRunsFromDb,
  dbRunRecorder,
  deleteMatchingRuns,
  getRunById,
  listAdminRuns,
  listRuns as listRunsFromDb,
  listShotRunsBySourceRunIds,
  listSpriteRunsBySourceRunIds,
  monthlySpendCny,
  QuotaExceededError,
  updateRunSummary,
  type AdminRunFilter,
  type CountRunsOptions,
  type KeysetCursor,
  type ListRunsOptions,
  type RunRecorder,
} from '../run-store.ts';
import {
  runShapeRepairAction,
  shapeRepairAvailable,
  ShapeActionError,
} from '../shape-action.ts';
import type { ShapeRepairExecutor, ShapeVisionExecutor } from '../shape-check.ts';
import {
  TryonJobConflictError,
  TryonJobNotFoundError,
  TryonJobRegistry,
  type TryonJob,
  type TryonJobResult,
} from '../tryon-jobs.ts';
import {
  applyRelaySettings,
  DbRelaySettingsStore,
  normalizeApiKey,
  replaceRelayConfig,
  RelaySettingsError,
  RelaySettingsStore,
  resolveRelayModelChoices,
  resolveVisionModelChoices,
  SETTINGS_FILE,
  type RelaySettings,
  type RelaySettingsPatch,
  type RelaySettingsStoreLike,
} from '../settings.ts';
import {
  addRelayProfile,
  DbRelayProfileStore,
  deleteRelayProfile,
  FileRelayProfileStore,
  parseRelayProfileInput,
  relayProfilePayload,
  RelayProfileNotFoundError,
  updateRelayProfile,
  type RelayProfileRecord,
  type RelayProfileStoreLike,
} from '../relay-profiles.ts';
import { RUNS_DIR } from '../ledger.ts';
import { describeError } from '../http.ts';
import {
  LookSetJobConflictError,
  LookSetJobRegistry,
  markLookSetJobFatal,
  type LookSetJobRun,
  type LookSetJobRunItem,
} from '../lookset-jobs.ts';
import {
  CANDIDATE_LOOK_SLOT,
  CANDIDATE_ONLY_PROPOSAL_ID,
  isLookSetId,
  isOotdPlanSet,
  isPrebuyCandidateId,
  isShotSlot,
  LookSetStore,
  lookSetSlotFile,
  lookSlotForIndex,
  MAX_PREBUY_CANDIDATES,
  OOTD_MAX_SHOTS,
  OOTD_MIN_SHOTS,
  OOTD_PLAN_COUNT,
  OOTD_SCENE_IDS,
  shotSlotForPlan,
  shotSlotForScene,
  shotSlotOfSpriteGifSlot,
  shotSlotOfSpriteSlot,
  shotSpriteGifSlot,
  shotSpriteSlot,
  type CandidateGarment,
  type LookSet,
  type LookSetJob,
  type LookSetKind,
  type LookSlot,
  type OotdPlanSet,
  type OotdPlanShot,
  type OotdSceneId,
  type OotdSet,
  type OotdShot,
  type OotdSpriteMeta,
  type ShotSlot,
  type PrebuyCandidateInput,
  type PrebuyLook,
  type PrebuyProposal,
  type PrebuySavedWardrobe,
  type PrebuySet,
} from '../looksets.ts';
import {
  buildPrebuyCatalog,
  generatePrebuyProposals,
  isCandidateReady,
  isCompleteOutfit,
  PrebuyFeasibilityError,
  runCandidateRecognition,
  type CandidateRecognitionInput,
  type CandidateRecognitionOutcome,
  type ProposalGenerationInput,
  type ProposalGenerationOutcome,
} from '../prebuy.ts';
import { composeOotdCard, composeOotdPlanCard } from '../ootd-card.ts';
import { composeOotdAnimation } from '../ootd-anim.ts';
import { generateOotdPlan, type OotdPlanInput, type OotdPlanOutcome } from '../ootd-plan.ts';
import {
  assertOotdSpriteReady,
  composeOotdSpriteGif,
  OOTD_SPRITE_FRAME_MS,
  ootdSpriteInputKey,
  runOotdShotSprite,
  type OotdShotSpriteInput,
  type OotdShotSpriteOutcome,
} from '../ootd-sprite.ts';
import {
  assertOotdReady,
  findOotdScene,
  OOTD_IMAGE_SIZE,
  OOTD_SCENES,
  runOotdShot,
  type OotdIdentityReference,
  type OotdScene,
  type OotdShotInput,
  type OotdShotOutcome,
} from '../ootd.ts';
import { startDailySchedule } from '../retention.ts';
import {
  createUserModelStore,
  createUserWardrobeStore,
  userPaths,
} from '../user-data.ts';
import { WardrobeStoreRegistry } from '../wardrobe-registry.ts';
import {
  authenticate,
  changePassword,
  createUserWithTempPassword,
  getUserById,
  listUsers,
  resetUserPassword,
  setUserDisabled,
  setUserMonthlyCap,
  setUserPreferredModel,
  UserError,
  type UserRecord,
} from '../users.ts';
import {
  MAX_TRYON_GARMENTS,
  TryonRuleError,
  validateTryonCategories,
} from '../tryon-rules.ts';
import {
  categoryOfSubcategory,
  describeGarmentDetail,
  findSubcategory,
  findWardrobeVariant,
  GARMENT_TAXONOMY,
  isFrontShapeStale,
  isSubcategorySuitableForGender,
  isWardrobeScope,
  isWardrobeSlot,
  isWardrobeVariantFrontShapeStale,
  primaryWardrobeVariant,
  queryWardrobe,
  WARDROBE_MAX_DETAILS,
  WardrobeStore,
  wardrobeDisplayName,
  wardrobeScopeOf,
  wardrobeVariantLabel,
  type WardrobeCounts,
  type WardrobeImageChanges,
  type WardrobeImageInput,
  type WardrobeItem,
  type WardrobeQuery,
  type WardrobeScope,
  type WardrobeSlot,
  type WardrobeVariant,
} from '../wardrobe.ts';
import type {
  AssetMap,
  Category,
  OotdSpriteRunRecord,
  PoseRunRecord,
  RunRecord,
  ShotRunRecord,
  StoredRunRecord,
  TestCase,
  WardrobeRunRecord,
} from '../types.ts';
import {
  loadLocalDerivedRuns,
  summarizeOotdDerivedCost,
  type OotdDerivedCost,
} from '../ootd-cost.ts';


export const WEB_HOST = '127.0.0.1';

export const WEB_PORT = 5173;

export const WEB_DIR = join(ROOT, 'web');

export const UPLOADS_DIR = join(RUNS_DIR, 'uploads');
/** 本地模式的搭配集目录；托管模式按用户在 DATA_DIR/users/<id>/sets 下。 */

export const LOOKSETS_DIR = join(ROOT, 'sets');
/** 请求体上限：衣柜导入最多 6 张图，Base64 膨胀后留足余量。 */

export const MAX_BODY_BYTES = 30 * 1024 * 1024;
/** 历史结果分页：默认每页条数、单页上限与模特关键词长度上限。 */

export const HISTORY_PAGE_SIZE = 20;

export const HISTORY_MAX_LIMIT = 100;

export const HISTORY_QUERY_MAX_LENGTH = 100;
/** 衣柜分页：默认每页条数、单页上限与关键词长度上限。 */

export const WARDROBE_PAGE_SIZE = 20;

export const WARDROBE_MAX_LIMIT = 100;

export const WARDROBE_QUERY_MAX_LENGTH = 100;

/** 网页目录只暴露这几个固定模特和内置衣服，不做任意资源读取。 */

export interface WebPerson {
  id: string;
  name: string;
  note: string;
}

export interface WebGarment {
  id: string;
  name: string;
  note: string;
  category: Category;
  /** 细分 id，见 GARMENT_TAXONOMY；用于生成试衣提示词。 */
  subcategory?: string;
}

export const WEB_PERSONS: WebPerson[] = [
  { id: 'modelFemale', name: '女模特', note: '固定全身正面' },
  { id: 'modelMale', name: '男模特', note: '固定全身正面' },
];

export const WEB_GARMENTS: WebGarment[] = [
  { id: 'topTee', name: '白色 T 恤', note: '上装 · T恤', category: 'tops', subcategory: 'tshirt' },
  { id: 'bottomJeans', name: '牛仔裤', note: '下装 · 牛仔裤', category: 'bottoms', subcategory: 'jeans' },
  { id: 'dress', name: '藏青连衣裙', note: '连衣裙', category: 'dresses', subcategory: 'dress' },
  { id: 'outfitTopBottomShoes', name: '整套搭配', note: '上装 + 下装 + 鞋', category: 'tops_and_bottoms' },
];

export class WebError extends Error {
  readonly status: number;
  /** 附加到 JSON 错误响应的机器可读字段，例如缺失的衣柜 id 列表。 */
  readonly details?: Record<string, unknown>;

  constructor(message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'WebError';
    this.status = status;
    this.details = details;
  }
}

export type PoseGenerateFn = (input: {
  modelId: string;
  preset: PosePreset;
  source: Buffer;
  style: ModelStyle;
  preservePrompt: string;
  /** 照片参考图（Image 2）：自定义动作时跟随识别照片一起传给生图模型。 */
  poseReference?: Buffer;
  /** 当前请求的生效配置（托管普通用户会带上其选择的模型与协议）。 */
  config: AppConfig;
}) => Promise<{ record: PoseRunRecord; image?: Buffer }>;

/** 托管模式配置：设置后启用登录、按用户隔离数据、关闭本机 relay 设置。 */

export interface HostedConfig {
  db: Db;
  /** 所有用户的图片和运行产物根目录（DATA_DIR）。 */
  dataDir: string;
  /** 生产必须 true（HTTPS）；本地 http 调试用 false。 */
  cookieSecure: boolean;
  limiter: LoginLimiter;
  /** 站点源，例如 https://fitexample.top；设置后非 GET 请求的 Origin 必须与它一致。 */
  appOrigin?: string;
  /** 显式信任反向代理（TRUST_PROXY=1）时，登录限速按 X-Forwarded-For 最右一项识别来源 IP。 */
  trustProxy?: boolean;
}

/** 登录限速用的来源 IP：只有显式信任反代时才读 X-Forwarded-For 的最右一项。 */

export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remote = req.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return remote;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : remote;
}

/** 按 runId 取一条运行记录：托管模式走 deps.getRun，本地模式读本机 runs 摘要。 */
export function findRunRecord(deps: ServerDeps, runId: string): StoredRunRecord | undefined {
  if (deps.getRun) return deps.getRun(runId);
  return (deps.listRuns?.() ?? loadRunRecords()).find((item) => item.runId === runId);
}

export interface ServerDeps {
  config: AppConfig;
  assets: AssetMap;
  /** 模特库；测试时可指向临时目录。 */
  models?: ModelStore;
  /** 衣柜存储；测试时可指向临时目录。 */
  wardrobe?: WardrobeStore;
  /** 托管模式的每用户衣柜注册表；Web 和每日清理共用，保证拿到同一份内存快照。 */
  wardrobeStores?: WardrobeStoreRegistry;
  /** 中转设置覆盖：本地模式是 settings.local.json，托管模式是数据库里的共享设置；未注入时相关接口返回 500。 */
  settings?: RelaySettingsStoreLike;
  /** 已保存的模型设置配置；本地模式写独立文件，托管模式写数据库。 */
  relayProfiles?: RelayProfileStoreLike;
  listRuns?: (query?: ListRunsOptions) => StoredRunRecord[];
  /** 历史结果总数统计（不受状态筛选影响）；未注入时按 listRuns/本地记录统计。 */
  countRuns?: (query?: CountRunsOptions) => { total: number; succeeded: number; failed: number };
  /** 按 runId 直查一条记录（取结果图用，不受列表分页限制）；托管模式按用户隔离。 */
  getRun?: (runId: string) => StoredRunRecord | undefined;
  /** 回写一条已存在的运行记录摘要（手动版型修正后更新源记录）；本地缺省写 summary.json。 */
  updateRun?: (record: StoredRunRecord) => void;
  /** 一套多拍的派生付费记录（方案分析 + 所有多拍尝试 + 精灵动图尝试）；本地缺省读 runs/<runId>/summary.json，托管按用户查数据库。 */
  listDerivedRuns?: (query: { sourceRunIds: string[]; planRunIds: string[] }) => {
    shots: ShotRunRecord[];
    plans: WardrobeRunRecord[];
    sprites?: OotdSpriteRunRecord[];
  };
  /** 删除历史结果（托管按用户+数据库；本地缺省由 handler 删 runs/<runId> 目录）。返回实际删掉的 runId。 */
  deleteRuns?: (scope: HistoryDeleteScope) => string[];
  /** 测试时注入假执行函数，默认走真实中转调用。 */
  execute?: (plan: CasePlan, config: AppConfig, assets: AssetMap) => Promise<RunRecord>;
  /** 测试时注入假多步执行函数，默认走真实 relay 链式调用。 */
  executeTryonChain?: (
    chain: TryonChainPlan,
    config: AppConfig,
    options?: ExecuteTryonChainOptions,
  ) => Promise<RunRecord>;
  /** 测试时注入假姿势生成函数，默认走真实中转调用。 */
  generatePose?: PoseGenerateFn;
  /** 测试时注入假照片校验函数，默认走真实视觉模型调用；导入模特和导入姿势照片前强制校验。 */
  checkModelPhoto?: ModelPhotoCheckFn;
  /** 测试时注入假照片解析函数，默认走真实视觉模型调用。 */
  parseWardrobePhoto?: (input: {
    image: Buffer;
    config: AppConfig;
    runsDir?: string;
    recorder?: RunRecorder;
  }) => Promise<VisionParseOutcome>;
  /** 测试时注入假流式照片解析器，默认走真实流式视觉模型调用。 */
  streamWardrobePhoto?: (input: VisionStreamParseInput) => AsyncGenerator<VisionStreamEvent, void, void>;
  /** 测试时注入假单品图生成函数，默认走真实中转生图。 */
  generateGarmentImage?: (input: {
    image: Buffer;
    detailImages?: Buffer[];
    subcategory: string;
    color?: string;
    pattern?: string;
    garmentAttributes?: GarmentAttributes;
    legsBare?: boolean;
    config: AppConfig;
    runsDir?: string;
    recorder?: RunRecorder;
  }) => Promise<GarmentGenerationOutcome>;
  /** 托管模式按用户绑定的记账器；本地模式不设置（写账本）。 */
  recorder?: RunRecorder;
  /** 姿势后台任务表；本地模式自动按 deps 创建，托管模式由 scopedDeps 传入基础 deps 共享的那份。 */
  poseJobs?: PoseJobRegistry;
  /** 照片导入任务表；本地模式自动按 deps 创建，托管模式由 scopedDeps 传入基础 deps 共享的那份。 */
  photoImportJobs?: PhotoImportRegistry;
  /** 试衣后台任务表；本地模式自动按 deps 创建，托管模式由 scopedDeps 传入基础 deps 共享的那份。 */
  tryonJobs?: TryonJobRegistry;
  /** 搭配集存储；本地模式默认 m0/sets，托管模式按用户注入。 */
  lookSets?: LookSetStore;
  /** 搭配集后台任务表；本地模式自动创建，托管模式由 scopedDeps 共享。 */
  looksetJobs?: LookSetJobRegistry;
  /** 测试时注入假多拍生成函数，默认走真实中转调用。 */
  generateOotdShot?: (input: OotdShotInput) => Promise<OotdShotOutcome>;
  /** 测试时注入假精灵动图生成函数，默认走真实中转调用。 */
  generateOotdShotSprite?: (input: OotdShotSpriteInput) => Promise<OotdShotSpriteOutcome>;
  /** 测试时注入假 OOTD 拍摄方案生成函数，默认走真实视觉模型调用。 */
  generateOotdPlan?: (input: OotdPlanInput) => Promise<OotdPlanOutcome>;
  /** 测试时注入假候选识别函数，默认走真实视觉模型调用。 */
  recognizeCandidate?: (input: CandidateRecognitionInput) => Promise<CandidateRecognitionOutcome>;
  /** 测试时注入假版型核对/修补执行函数，默认走真实中转调用。 */
  shapeVisionExecute?: ShapeVisionExecutor;
  shapeRepairExecute?: ShapeRepairExecutor;
  /** 测试时注入假搭配建议函数，默认走真实文本模型 + 规则兜底。 */
  proposePrebuy?: (input: ProposalGenerationInput) => Promise<ProposalGenerationOutcome>;
  /** 测试时注入空实现，避免改写真实 runs/report.md。 */
  refreshReport?: () => unknown;
  /** 商品链接解析服务；false 表示显式关闭（仍可手动上传）。未注入时按开关创建默认实例。 */
  productImports?: ProductImportServiceLike | false;
  /** 设置后进入托管（多用户）模式。 */
  hosted?: HostedConfig;
  // ---- 以下字段由托管模式按请求填充，本地模式不使用 ----
  currentUser?: SessionUser;
  uploadsDir?: string;
  runsDir?: string;
  /** 允许资源表引用的绝对路径根目录（该用户的 DATA_DIR 子目录）。 */
  allowedRoots?: string[];
  budget?: () => { reservedCny: number };
  /** 当前用户的 /api/bootstrap 身份信息。 */
  me?: () => Record<string, unknown>;
  /** 托管普通用户的可选模型视图：bootstrap 只暴露模型名，不含协议/Key/地址。 */
  relayUserView?: {
    defaultModel: string;
    preferredModel: string | null;
    models: string[];
  };
}

/** 当前全局模型目录：管理员自定义列表（含每条协议）或默认列表，当前模型不在列表里时补到最前。 */

export function relayCatalog(relay: RelayConfig, override: RelaySettings): RelayModelOption[] {
  return resolveRelayModelChoices(relay.model, relay.protocol, override);
}

/** 按模型列表条目生成生效中转配置：模型与协议取自条目，版本按覆盖或条目模型名推断。 */

export function relayConfigForChoice(relay: RelayConfig, override: RelaySettings, entry: RelayModelOption): RelayConfig {
  return {
    ...relay,
    model: entry.model,
    protocol: entry.protocol,
    version: resolveRelayVersion(override.version, entry.model),
  };
}

/** 出图尺寸目录的网页载荷：启用的选项 + 内置支持的全部选项（管理员设置页用来勾选启用）。 */

export function imageSizeCatalogPayload(relay: RelayConfig): Record<string, unknown> {
  return {
    ...imageSizeCatalogOf(relay),
    supportedResolutions: [...IMAGE_RESOLUTIONS],
    supportedAspectRatios: [...IMAGE_ASPECT_RATIOS],
  };
}

/** 普通用户公开的中转信息：只有名称和结果，不含协议、Key、地址、覆盖状态。 */

export function publicRelayPayload(
  relay: RelayConfig,
  models: readonly string[],
  defaultModel: string,
  preferredModel: string | null,
): Record<string, unknown> {
  return {
    model: relay.model,
    version: relay.version,
    unitCostCny: relayEstimateCostCny(relay),
    models: [...models],
    defaultModel,
    preferredModel,
    // 出图尺寸目录是出图选项，不涉及接口地址/Key，普通用户也需要它来渲染选择器。
    imageSize: imageSizeCatalogPayload(relay),
  };
}

export function budgetOf(deps: ServerDeps): { reservedCny: number } {
  return (deps.budget ?? budgetSnapshot)();
}

export function requireWardrobe(deps: ServerDeps): WardrobeStore {
  if (!deps.wardrobe) throw new WebError('衣柜未初始化', 500);
  return deps.wardrobe;
}

export function requireModels(deps: ServerDeps): ModelStore {
  if (!deps.models) throw new WebError('模特库未初始化', 500);
  return deps.models;
}

export function requireSettings(deps: ServerDeps): RelaySettingsStoreLike {
  if (!deps.settings) throw new WebError('中转设置未初始化', 500);
  return deps.settings;
}

export function requireRelayProfiles(deps: ServerDeps): RelayProfileStoreLike {
  if (!deps.relayProfiles) throw new WebError('模型配置库未初始化', 500);
  return deps.relayProfiles;
}

/**
 * 中转配置的网页展示对象。Key 只给"是否已配置 + 尾号"，绝不返回明文。
 * overrideActive 表示设置有覆盖 .env 默认值的字段（本地是 settings.local.json，托管是数据库共享设置）。
 */

export function relayPayload(deps: ServerDeps): Record<string, unknown> {
  const relay = deps.config.relay;
  const key = relay.apiKey ?? '';
  const visionKey = relay.visionApiKey ?? '';
  const override = deps.settings?.load() ?? {};
  const visionProtocol = visionProtocolOf(relay);
  const envDefaults = deps.settings?.envDefaults?.();
  return {
    model: relay.model,
    version: relay.version,
    protocol: relay.protocol,
    baseUrl: relay.baseUrl,
    keyConfigured: Boolean(relay.apiKey),
    keyHint: key.length > 8 ? `尾号 ${key.slice(-4)}` : undefined,
    unitCostCny: relayEstimateCostCny(relay),
    models: relayCatalog(relay, override),
    modelsOverride: Boolean(override.models),
    overrideActive: Object.keys(override).length > 0,
    versionOverride: Boolean(override.version),
    visionModel: relay.visionModel ?? '',
    visionProtocol,
    visionModels: resolveVisionModelChoices(relay.visionModel ?? '', visionProtocol, override, envDefaults),
    visionModelsOverride: override.visionModels !== undefined,
    // 只返回已保存的专用 Key 是否存在与尾号，绝不返回明文。
    visionKeyConfigured: Boolean(relay.visionApiKey),
    visionKeyHint: visionKey.length > 8 ? `尾号 ${visionKey.slice(-4)}` : undefined,
    // 只返回已保存的覆盖值；留空表示视觉请求沿用 baseUrl，不把回退地址写进来。
    visionBaseUrl: relay.visionBaseUrl ?? '',
    visionConfigured: Boolean(relay.visionModel && resolveVisionApiKey(relay) && hasVisionBaseUrl(relay)),
    imageSize: imageSizeCatalogPayload(relay),
    imageSizeOverride: Boolean(override.imageSize),
    shapeCheck: Boolean(relay.shapeCheck),
    shapeCheckOverride: typeof override.shapeCheck === 'boolean',
  };
}

/** 生成后版型核对/手动修正的可用性（所有用户可见）：开关开启且视觉模型可用。 */

export function shapeCheckPayload(deps: ServerDeps): Record<string, unknown> {
  return { available: shapeRepairAvailable(deps.config) };
}

/** 照片解析功能的可用性（所有用户可见，不含 Key / 地址）。 */

export function visionPayload(deps: ServerDeps): Record<string, unknown> {
  const model = deps.config.relay.visionModel?.trim() ?? '';
  return {
    available: Boolean(model && resolveVisionApiKey(deps.config.relay) && hasVisionBaseUrl(deps.config.relay)),
    model: model || undefined,
  };
}

/** 托管模式给普通用户的安全模型信息：模型名/版本/单价、可选模型名与自己的选择；不含协议、Key、地址。 */

export function relayPublicPayload(deps: ServerDeps): Record<string, unknown> {
  const relay = deps.config.relay;
  const view = deps.relayUserView;
  if (view) {
    return publicRelayPayload(relay, view.models, view.defaultModel, view.preferredModel);
  }
  const override = deps.settings?.load() ?? {};
  const models = relayCatalog(relay, override).map((item) => item.model);
  return publicRelayPayload(relay, models, relay.model, null);
}

export function posePayload(modelId: string, pose: ModelPose): Record<string, unknown> {
  return {
    id: pose.id,
    presetId: pose.presetId,
    label: pose.label,
    source: pose.source,
    generated: pose.generated,
    createdAt: pose.createdAt,
    ...(pose.customPrompt ? { customPrompt: pose.customPrompt } : {}),
    mediaUrl: `/media/model/${encodeURIComponent(modelId)}/${encodeURIComponent(pose.id)}`,
  };
}

export function modelPayload(model: ModelProfile, models?: ModelStore): Record<string, unknown> {
  const face = model.builtin ? undefined : models?.getSourceFaceDetail(model.id);
  return {
    id: model.id,
    name: model.name,
    builtin: model.builtin,
    style: model.style,
    ...(model.gender ? { gender: model.gender } : {}),
    sourcePoseId: model.sourcePoseId,
    preservePrompt: model.preservePrompt,
    createdAt: model.createdAt,
    faceDetailReady: Boolean(face),
    ...(face ? { faceDetailBox: face.box } : {}),
    poses: model.poses.map((pose) => posePayload(model.id, pose)),
  };
}

export function wardrobeImageUrl(
  itemId: string,
  slot: WardrobeSlot,
  variantId: string | undefined,
  version: string,
  variantInQuery: boolean,
): string {
  const params: string[] = [];
  if (variantInQuery && variantId) params.push(`variant=${encodeURIComponent(variantId)}`);
  if (version) params.push(`v=${encodeURIComponent(version)}`);
  const query = params.length > 0 ? `?${params.join('&')}` : '';
  return `/media/wardrobe/${encodeURIComponent(itemId)}/${slot}${query}`;
}

/** 衣柜条目 → 前端展示对象；顶层 color/images 仍投影主变体，variants 提供可切换的全部配色。 */

export function wardrobePayload(item: WardrobeItem): Record<string, unknown> {
  const version = item.updatedAt ?? '';
  const primary = primaryWardrobeVariant(item);
  const variantPayload = (variant: WardrobeVariant, index: number): Record<string, unknown> => ({
    id: variant.id,
    color: variant.color,
    pattern: variant.pattern,
    label: wardrobeVariantLabel(variant, index),
    frontShapeStale: isWardrobeVariantFrontShapeStale(item, variant),
    images: Object.fromEntries(
      (Object.keys(variant.images) as WardrobeSlot[]).map((slot) => [
        slot,
        wardrobeImageUrl(item.id, slot, variant.id, version, true),
      ]),
    ),
  });
  return {
    id: item.id,
    category: item.category,
    subcategory: item.subcategory,
    subcategoryName: findSubcategory(item.subcategory)?.name,
    brand: item.brand,
    model: item.model,
    color: item.color,
    pattern: primary.pattern,
    link: item.link,
    notes: item.notes,
    garmentAttributes: item.garmentAttributes,
    frontShapeStale: isFrontShapeStale(item),
    name: wardrobeDisplayName(item),
    scope: wardrobeScopeOf(item),
    expiresAt: item.expiresAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    images: Object.fromEntries(
      (Object.keys(item.images) as WardrobeSlot[]).map((slot) => [
        slot,
        wardrobeImageUrl(item.id, slot, undefined, version, false),
      ]),
    ),
    variants: item.variants.map(variantPayload),
  };
}

/** 衣柜分页响应：items + 命中总数 + 是否还有下一页 + 全量颜色候选 + 两个范围的总数。 */

export function wardrobePagePayload(
  items: WardrobeItem[],
  query: WardrobeQuery,
  counts: WardrobeCounts,
): Record<string, unknown> {
  const page = queryWardrobe(items, query);
  return {
    items: page.items.map(wardrobePayload),
    matched: page.matched,
    total: page.total,
    hasMore: page.hasMore,
    colors: page.colors,
    counts,
  };
}

/** 所有响应都带的防嗅探 / 禁止被嵌入 iframe 的头。 */

export function securityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "frame-ancestors 'none'",
  };
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...securityHeaders(),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'Content-Type': type, ...securityHeaders() });
  res.end(text);
}

export function mediaTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.html':
      return 'text/html; charset=utf-8';
    default:
      return 'image/jpeg';
  }
}

export function sendFile(
  res: ServerResponse,
  filePath: string,
  options: { downloadFilename?: string; noStore?: boolean; cacheControl?: string } = {},
): void {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    sendText(res, 404, '文件不存在');
    return;
  }
  const headers: Record<string, string | number> = {
    'Content-Type': mediaTypeFor(filePath),
    'Content-Length': statSync(filePath).size,
    ...securityHeaders(),
  };
  // 用户照片和试衣结果不进共享缓存；静态页也统一 no-store，方便本地改动立即生效。
  // 缩略图用 cacheControl 单独指定（private 长缓存，仅浏览器自己存）。
  if (options.cacheControl) headers['Cache-Control'] = options.cacheControl;
  else if (options.noStore) headers['Cache-Control'] = 'private, no-store';
  if (options.downloadFilename) {
    headers['Content-Disposition'] = `attachment; filename="${options.downloadFilename}"`;
  }
  res.writeHead(200, headers);
  res.end(readFileSync(filePath));
}

/** 解析 ?w= 缩略图宽度；非法时直接回 400 并返回 null（响应已结束）。 */

export function readThumbWidth(res: ServerResponse, url: URL): number | undefined | null {
  try {
    return parseThumbWidth(url.searchParams.get('w'));
  } catch (error) {
    sendText(res, 400, error instanceof Error ? error.message : '缩略图宽度不合法');
    return null;
  }
}

/**
 * 发送图片：列表请求带 ?w= 时优先发磁盘缓存的缩略图（浏览器可长缓存），
 * 下载或缩略图生成失败时回退原图。
 * defaultWidth 只用于没有 w 的默认展示地址：内容可能随原图更新而变化，所以不能长缓存。
 */

export async function sendImageWithOptionalThumb(
  res: ServerResponse,
  sourcePath: string,
  url: URL,
  options: { download?: boolean; downloadFilename?: string; defaultWidth?: number } = {},
): Promise<void> {
  if (!options.download) {
    const explicitWidth = readThumbWidth(res, url);
    if (explicitWidth === null) return;
    const width = explicitWidth ?? options.defaultWidth;
    if (width !== undefined) {
      const thumbPath = await ensureThumb(sourcePath, width);
      if (thumbPath) {
        sendFile(
          res,
          thumbPath,
          explicitWidth !== undefined ? { cacheControl: THUMB_CACHE_CONTROL } : { noStore: true },
        );
        return;
      }
    }
  }
  sendFile(res, sourcePath, {
    noStore: true,
    ...(options.download && options.downloadFilename ? { downloadFilename: options.downloadFilename } : {}),
  });
}

export async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new WebError(`请求体超过 ${Math.floor(MAX_BODY_BYTES / 1024 / 1024)}MB 限制`, 413);
    chunks.push(buffer);
  }
  if (total === 0) throw new WebError('请求体为空');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new WebError('请求体不是合法 JSON');
  }
}

/** 只允许读取 runsRoot（本地 runs/，托管是该用户的 runs 目录）内的文件，防止目录穿越。 */

export function safeRunFile(filePath: string, runsRoot: string = RUNS_DIR): string | undefined {
  const root = resolve(runsRoot) + sep;
  const absolute = resolve(filePath);
  return absolute.startsWith(root) ? absolute : undefined;
}

/** 下载原图时的文件名：tryon-<runId>.<ext>；扩展名只认图片格式，runId 清洗为安全字符。 */

export function resultDownloadFilename(record: Pick<RunRecord, 'runId' | 'resultFile'> & { kind?: string }): string {
  const ext = extname(record.resultFile ?? '').toLowerCase();
  const safeExt = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? ext : '.jpg';
  const safeRunId = record.runId.replace(/[^A-Za-z0-9._-]/g, '_');
  const prefix = record.kind === 'pose' ? 'pose' : 'tryon';
  return `${prefix}-${safeRunId}${safeExt}`;
}

/**
 * 一套多拍派生到源试衣结果的费用（方案分析 + 所有多拍尝试，含失败/重试）。
 * 只用于展示层展示，不改源记录、不参与月度统计（月度已按每条 run 计入）；读取失败时返回空 Map。
 */

export interface HistoryDeleteScope {
  runIds: string[];
}

/** 模特关键词是否命中；本地模式读文件没有 SQL LIKE，这里做同样的模糊匹配。 */

export const SAFE_RUN_DIR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 删除 runs/<runId> 目录（结果图、缩略图、请求/响应记录）；越界目录名直接拒绝。 */

export function removeRunDir(runsRoot: string, runId: string): boolean {
  if (!SAFE_RUN_DIR_ID.test(runId) || runId.includes('..') || runId === 'uploads' || runId === 'samples') {
    return false;
  }
  const root = resolve(runsRoot);
  const dir = resolve(root, runId);
  if (dirname(dir) !== root) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/**
 * 本地模式（未注入 deleteRuns）删历史结果：runs/ 下每个目录就是一条记录，
 * 只删 runIds 指定、且属于历史可见范围（试衣、非进行中）的目录，再刷新 report.md。
 */

export const poseJobsCache = new WeakMap<ServerDeps, PoseJobRegistry>();

export function poseJobsFor(deps: ServerDeps): PoseJobRegistry {
  let registry = poseJobsCache.get(deps);
  if (!registry) {
    registry = new PoseJobRegistry();
    poseJobsCache.set(deps, registry);
  }
  return registry;
}

export function jobsOf(deps: ServerDeps): PoseJobRegistry {
  return deps.poseJobs ?? poseJobsFor(deps);
}

/** 照片导入任务表：与姿势任务表同样的复用方式。 */

export const photoImportJobsCache = new WeakMap<ServerDeps, PhotoImportRegistry>();

export function photoImportJobsFor(deps: ServerDeps): PhotoImportRegistry {
  let registry = photoImportJobsCache.get(deps);
  if (!registry) {
    registry = new PhotoImportRegistry();
    photoImportJobsCache.set(deps, registry);
  }
  return registry;
}

export function photoImportJobsOf(deps: ServerDeps): PhotoImportRegistry {
  return deps.photoImportJobs ?? photoImportJobsFor(deps);
}

/** 试衣后台任务表：与姿势任务表同样的复用方式。 */

export const tryonJobsCache = new WeakMap<ServerDeps, TryonJobRegistry>();

export function tryonJobsFor(deps: ServerDeps): TryonJobRegistry {
  let registry = tryonJobsCache.get(deps);
  if (!registry) {
    registry = new TryonJobRegistry();
    tryonJobsCache.set(deps, registry);
  }
  return registry;
}

export function tryonJobsOf(deps: ServerDeps): TryonJobRegistry {
  return deps.tryonJobs ?? tryonJobsFor(deps);
}

/** 搭配集存储：本地模式按 deps 复用一个默认目录的实例，首次创建时把上次残留任务标成失败。 */

export const lookSetsCache = new WeakMap<ServerDeps, LookSetStore>();

export function lookSetsOf(deps: ServerDeps): LookSetStore {
  if (deps.lookSets) return deps.lookSets;
  let store = lookSetsCache.get(deps);
  if (!store) {
    store = new LookSetStore(LOOKSETS_DIR);
    store.markStaleJobs();
    lookSetsCache.set(deps, store);
  }
  return store;
}

/** 搭配集后台任务表：与姿势/试衣任务表同样的复用方式。 */

export const looksetJobsCache = new WeakMap<ServerDeps, LookSetJobRegistry>();

export function looksetJobsFor(deps: ServerDeps): LookSetJobRegistry {
  let registry = looksetJobsCache.get(deps);
  if (!registry) {
    registry = new LookSetJobRegistry();
    looksetJobsCache.set(deps, registry);
  }
  return registry;
}

export function looksetJobsOf(deps: ServerDeps): LookSetJobRegistry {
  return deps.looksetJobs ?? looksetJobsFor(deps);
}

export function ownerKeyOf(deps: ServerDeps): string {
  return deps.currentUser ? `user:${deps.currentUser.id}` : 'local';
}

/** 校验单个预设：存在、studio 限制、未生成过（已生成返回 409）。 */

export function productImportOwner(deps: ServerDeps): string {
  return deps.currentUser ? `user:${deps.currentUser.id}` : 'local';
}

export const RELAY_PROFILES_PATH = '/api/settings/relay/profiles';

export function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}
