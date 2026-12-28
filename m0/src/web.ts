import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadAssets } from './assets.ts';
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
} from './auth.ts';
import {
  isRelayProtocol,
  isVisionProtocol,
  loadConfig,
  ROOT,
  relayEstimateCostCny,
  resolveRelayVersion,
  resolveVisionApiKey,
  visionEstimateCostCny,
  visionProtocolOf,
  type AppConfig,
  type RelayConfig,
  type RelayModelOption,
} from './config.ts';
import { ensureThumb, parseThumbWidth, THUMB_CACHE_CONTROL } from './thumbs.ts';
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
} from './sizes.ts';
import type { Db } from './db.ts';
import sharp from 'sharp';
import {
  cropIdentityHeadshot,
  faceDetailBoxFromHeadBox,
  normalizeFaceDetailBox,
  normalizeUploadImage,
  UPLOAD_MAX_BYTES,
} from './image-prep.ts';
import {
  checkModelPhoto as defaultCheckModelPhoto,
  type ModelPhotoCheckFn,
  type ModelPhotoCheckResult,
} from './model-photo-check.ts';
import { findPosePreset, makeCustomPosePreset, POSE_PRESETS, type PosePreset } from './model-presets.ts';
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
} from './models.ts';
import { assertPoseReady, runPoseGeneration } from './pose-gen.ts';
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
} from './garment-attributes.ts';
import { isGarmentLayer, solveUpperLayerPlacement } from './tryon-layers.ts';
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
} from './garment-fit-adjust.ts';
import {
  runGarmentImageGeneration,
  type GarmentGenerationOutcome,
} from './garment-gen.ts';
import {
  runWardrobeVisionParse,
  type VisionParseOutcome,
} from './wardrobe-vision.ts';
import {
  streamWardrobeVisionParse,
  type VisionStreamEvent,
  type VisionStreamParseInput,
} from './wardrobe-vision-stream.ts';
import {
  markPoseJobFatal,
  PoseJobConflictError,
  PoseJobRegistry,
  type PoseJobItemSpec,
} from './pose-jobs.ts';
import {
  PhotoImportJobError,
  PhotoImportRegistry,
  type PhotoImportGarmentInput,
  type PhotoImportRunners,
  type PhotoImportWardrobeInput,
} from './photo-import-jobs.ts';
import { budgetSnapshot, checkRunPrerequisites, RunBlockedError, runCaseChecked } from './run-service.ts';
import { planTryonChain, type CasePlan, type TryonChainPlan } from './plan.ts';
import { executeTryonChain, type ExecuteTryonChainOptions } from './relay-chain.ts';
import { ProductImportError } from './product-import/errors.ts';
import { ProductImportService, type ProductImportServiceLike } from './product-import/service.ts';
import { ProductImportStore } from './product-import/store.ts';
import { loadRunRecords, writeReport } from './report.ts';
import { AssetUrlResolver, executeCase } from './runner.ts';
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
} from './run-store.ts';
import {
  runShapeRepairAction,
  shapeRepairAvailable,
  ShapeActionError,
} from './shape-action.ts';
import type { ShapeRepairExecutor, ShapeVisionExecutor } from './shape-check.ts';
import {
  TryonJobConflictError,
  TryonJobNotFoundError,
  TryonJobRegistry,
  type TryonJob,
  type TryonJobResult,
} from './tryon-jobs.ts';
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
} from './settings.ts';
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
} from './relay-profiles.ts';
import { RUNS_DIR } from './ledger.ts';
import { describeError } from './http.ts';
import {
  LookSetJobConflictError,
  LookSetJobRegistry,
  markLookSetJobFatal,
  type LookSetJobRun,
  type LookSetJobRunItem,
} from './lookset-jobs.ts';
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
} from './looksets.ts';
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
} from './prebuy.ts';
import { composeOotdCard, composeOotdPlanCard } from './ootd-card.ts';
import { composeOotdAnimation } from './ootd-anim.ts';
import { generateOotdPlan, type OotdPlanInput, type OotdPlanOutcome } from './ootd-plan.ts';
import {
  assertOotdSpriteReady,
  composeOotdSpriteGif,
  OOTD_SPRITE_FRAME_MS,
  ootdSpriteInputKey,
  runOotdShotSprite,
  type OotdShotSpriteInput,
  type OotdShotSpriteOutcome,
} from './ootd-sprite.ts';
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
} from './ootd.ts';
import {
  assertPetActionSheetReady,
  runPetActionSheet,
  type PetActionSheetInput,
  type PetActionSheetOutcome,
} from './pet-action-sheet.ts';
import {
  completePetSkin,
  createPetSkin,
  deletePetSkin,
  failPetSkin,
  getPetSkin,
  isPetSkinId,
  listPetSkins,
  newPetSkinId,
  normalizePetSkinDisplayName,
  petSkinBundlePath,
  petSkinMediaPath,
  type PetSkinRecord,
  type PetSkinSourceKind,
} from './pet-skins.ts';
import { createPetToken, getPetTokenUser, listPetTokens, revokePetToken } from './pet-tokens.ts';
import { startDailySchedule } from './retention.ts';
import {
  createUserModelStore,
  createUserWardrobeStore,
  userPaths,
} from './user-data.ts';
import { WardrobeStoreRegistry } from './wardrobe-registry.ts';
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
} from './users.ts';
import {
  MAX_TRYON_GARMENTS,
  TryonRuleError,
  validateTryonCategories,
} from './tryon-rules.ts';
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
} from './wardrobe.ts';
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
} from './types.ts';
import {
  loadLocalDerivedRuns,
  summarizeOotdDerivedCost,
  type OotdDerivedCost,
} from './ootd-cost.ts';

export const WEB_HOST = '127.0.0.1';
export const WEB_PORT = 5173;
export const WEB_DIR = join(ROOT, 'web');
export const UPLOADS_DIR = join(RUNS_DIR, 'uploads');
/** 本地模式的搭配集目录；托管模式按用户在 DATA_DIR/users/<id>/sets 下。 */
export const LOOKSETS_DIR = join(ROOT, 'sets');
/** 请求体上限：衣柜导入最多 6 张图，Base64 膨胀后留足余量。 */
const MAX_BODY_BYTES = 30 * 1024 * 1024;
/** 历史结果分页：默认每页条数、单页上限与模特关键词长度上限。 */
const HISTORY_PAGE_SIZE = 20;
const HISTORY_MAX_LIMIT = 100;
const HISTORY_QUERY_MAX_LENGTH = 100;
/** 衣柜分页：默认每页条数、单页上限与关键词长度上限。 */
const WARDROBE_PAGE_SIZE = 20;
const WARDROBE_MAX_LIMIT = 100;
const WARDROBE_QUERY_MAX_LENGTH = 100;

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

export interface UploadPayload {
  /** 手动上传的图片 data URL；与 assetId 互斥。 */
  dataUrl?: string;
  /** 链接解析得到的临时资产 <importId>:<imageId>；与 dataUrl 互斥。 */
  assetId?: string;
  filename?: string;
  /** 细分 id；服务端据此反推大类。 */
  subcategory: string;
  /** 仅服务端内部使用：已归一化的图片文件路径（买前试搭复用候选图），客户端无法传入。 */
  preparedFile?: string;
  /** 仅服务端内部使用：候选图在提示词里的展示名。 */
  preparedLabel?: string;
  /** 仅服务端内部使用：资源备注。 */
  preparedNote?: string;
}

export interface OuterwearWearSelection {
  source: 'builtin' | 'wardrobe' | 'upload';
  id?: string;
  style: OuterwearWearStyle;
}

export interface BagCarrySelection {
  source: 'builtin' | 'wardrobe' | 'upload';
  id?: string;
  style: BagCarryStyle;
}

export interface ScarfWearSelection {
  source: 'builtin' | 'wardrobe' | 'upload';
  id?: string;
  style: ScarfWearStyle;
}

export interface TieWearSelection {
  source: 'builtin' | 'wardrobe' | 'upload';
  id?: string;
  style: TieWearStyle;
}

export interface FitAdjustmentEntry extends FitAdjustmentSelection {}

export interface LayerAssignment {
  source: 'builtin' | 'wardrobe' | 'upload';
  id?: string;
  layer: 0 | 1 | 2;
}

export interface WardrobeSelection {
  itemId: string;
  variantId: string;
}

export interface TryonSelection {
  personId: string;
  poseId?: string;
  garmentIds: string[];
  wardrobeIds: string[];
  /** 每件已选衣柜单品本次使用的配色；缺省表示主变体（兼容旧请求）。 */
  wardrobeVariants?: Record<string, string>;
  upload?: UploadPayload;
  layerAssignments?: LayerAssignment[];
  outerwearWear?: OuterwearWearSelection[];
  bagCarry?: BagCarrySelection[];
  scarfWear?: ScarfWearSelection[];
  tieWear?: TieWearSelection[];
  /** 本次试衣的版型微调；只对本次生效，不写回衣柜。 */
  fitAdjustments?: FitAdjustmentEntry[];
  /** 本次试衣的出图尺寸；缺省时用配置里的默认尺寸。 */
  imageSize?: ImageSize;
}

interface SelectedUpperEntry {
  source: LayerAssignment['source'];
  id?: string;
  key: string;
  profile: GarmentLayerProfile;
}

/** 网页请求错误：status 直接映射为 HTTP 状态码。 */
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

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new WebError('请求体必须是 JSON 对象');
}

/** 校验并整理网页提交的选择；不合法时抛 WebError(400)。 */
export function parseTryonSelection(body: unknown, wardrobe?: WardrobeStore, models?: ModelStore): TryonSelection {
  const root = asObject(body);
  const personId = typeof root.personId === 'string' ? root.personId : '';
  if (models) {
    const model = models.get(personId);
    if (!model) throw new WebError('请选择一个有效的模特');
    if (root.poseId !== undefined && root.poseId !== null && typeof root.poseId !== 'string') {
      throw new WebError('poseId 必须是字符串');
    }
  } else if (!WEB_PERSONS.some((person) => person.id === personId)) {
    throw new WebError('请选择一个有效的模特');
  }

  let poseId: string | undefined;
  if (root.poseId !== undefined && root.poseId !== null) {
    if (typeof root.poseId !== 'string' || !root.poseId) throw new WebError('poseId 必须是字符串');
    poseId = root.poseId;
    if (models && !models.getPose(personId, poseId)) {
      throw new WebError('这个姿势不属于所选模特');
    }
  }

  const rawIds = root.garmentIds === undefined ? [] : root.garmentIds;
  if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== 'string')) {
    throw new WebError('garmentIds 必须是字符串数组');
  }
  const garmentIds = [...new Set(rawIds as string[])];
  for (const id of garmentIds) {
    if (!WEB_GARMENTS.some((garment) => garment.id === id)) {
      throw new WebError(`未知的内置衣服：${id}`);
    }
  }

  let wardrobeIds: string[];
  let wardrobeVariants: Record<string, string> | undefined;
  if (root.wardrobeSelections !== undefined) {
    if (root.wardrobeIds !== undefined) {
      throw new WebError('wardrobeSelections 和 wardrobeIds 只能提供一种');
    }
    if (!Array.isArray(root.wardrobeSelections)) throw new WebError('wardrobeSelections 必须是数组');
    const selections: WardrobeSelection[] = [];
    for (const value of root.wardrobeSelections) {
      const entry = asObject(value);
      if (typeof entry.itemId !== 'string' || !entry.itemId || typeof entry.variantId !== 'string' || !entry.variantId) {
        throw new WebError('wardrobeSelections 的每项都需要 itemId 和 variantId');
      }
      if (selections.some((selection) => selection.itemId === entry.itemId)) {
        throw new WebError('同一件单品只能选择一次，请直接切换配色');
      }
      selections.push({ itemId: entry.itemId, variantId: entry.variantId });
    }
    wardrobeIds = selections.map((selection) => selection.itemId);
    wardrobeVariants = Object.fromEntries(selections.map((selection) => [selection.itemId, selection.variantId]));
    const missingWardrobeIds = wardrobeIds.filter((id) => !wardrobe?.get(id));
    if (missingWardrobeIds.length > 0) {
      throw new WebError(`衣柜里没有这件衣服：${missingWardrobeIds.join('、')}`, 400, {
        code: 'WARDROBE_ITEMS_MISSING',
        missingWardrobeIds,
      });
    }
    const missingVariants = selections.filter(
      (selection) => !findWardrobeVariant(wardrobe!.get(selection.itemId)!, selection.variantId),
    );
    if (missingVariants.length > 0) {
      throw new WebError(
        `所选配色已不存在：${missingVariants.map((selection) => `${selection.itemId}/${selection.variantId}`).join('、')}`,
        400,
        { code: 'WARDROBE_VARIANTS_MISSING', missingWardrobeVariants: missingVariants },
      );
    }
  } else {
    const rawWardrobeIds = root.wardrobeIds === undefined ? [] : root.wardrobeIds;
    if (!Array.isArray(rawWardrobeIds) || rawWardrobeIds.some((id) => typeof id !== 'string')) {
      throw new WebError('wardrobeIds 必须是字符串数组');
    }
    wardrobeIds = [...new Set(rawWardrobeIds as string[])];
    const missingWardrobeIds = wardrobeIds.filter((id) => !wardrobe?.get(id));
    if (missingWardrobeIds.length > 0) {
      throw new WebError(`衣柜里没有这件衣服：${missingWardrobeIds.join('、')}`, 400, {
        code: 'WARDROBE_ITEMS_MISSING',
        missingWardrobeIds,
      });
    }
  }

  let upload: UploadPayload | undefined;
  if (root.upload !== undefined && root.upload !== null) {
    const raw = asObject(root.upload);
    if (raw.dataUrl !== undefined && raw.assetId !== undefined) {
      throw new WebError('上传图片只能提供 dataUrl 或 assetId 其中一种');
    }
    const dataUrl = typeof raw.dataUrl === 'string' ? raw.dataUrl : '';
    const assetId = typeof raw.assetId === 'string' ? raw.assetId.trim() : '';
    if (!dataUrl && !assetId) {
      if (raw.assetId !== undefined) throw new WebError('上传图片缺少有效的 assetId');
      throw new WebError('上传图片缺少 dataUrl');
    }
    const subcategory = typeof raw.subcategory === 'string' ? raw.subcategory : '';
    if (!findSubcategory(subcategory)) {
      throw new WebError('上传图片需要选择有效的衣服品类');
    }
    upload = {
      ...(assetId ? { assetId } : { dataUrl }),
      filename: typeof raw.filename === 'string' ? raw.filename : undefined,
      subcategory,
    };
  }

  // 连衣裙 / 整套造型 / 袜子 / 上限规则和搭配建议共用，避免两处规则漂移。
  const categories: Category[] = [
    ...garmentIds.map((id) => WEB_GARMENTS.find((garment) => garment.id === id)!.category),
    ...wardrobeIds.map((id) => wardrobe!.get(id)!.category),
    ...(upload ? [categoryOfSubcategory(upload.subcategory)] : []),
  ];
  try {
    validateTryonCategories(categories);
  } catch (error) {
    if (error instanceof TryonRuleError) throw new WebError(error.message);
    throw error;
  }

  // 本次上装/外套层次：前端会发送完整分配；旧客户端省略时按可穿层次自动求解。
  const selectedUpper: SelectedUpperEntry[] = [];
  for (const id of garmentIds) {
    const garment = WEB_GARMENTS.find((item) => item.id === id)!;
    if (!isUpperBodyCategory(garment.category)) continue;
    const profile = resolveLayerProfile(undefined, garment.category);
    if (profile) selectedUpper.push({ source: 'builtin', id, key: `builtin:${id}`, profile });
  }
  for (const id of wardrobeIds) {
    const item = wardrobe!.get(id)!;
    if (!isUpperBodyCategory(item.category)) continue;
    const profile = resolveLayerProfile(item.garmentAttributes, item.category);
    if (profile) selectedUpper.push({ source: 'wardrobe', id, key: `wardrobe:${id}`, profile });
  }
  if (upload) {
    const category = categoryOfSubcategory(upload.subcategory);
    if (isUpperBodyCategory(category)) {
      const profile = resolveLayerProfile(undefined, category);
      if (profile) selectedUpper.push({ source: 'upload', key: 'upload', profile });
    }
  }

  const layerAssignments: LayerAssignment[] = [];
  if (root.layerAssignments !== undefined && root.layerAssignments !== null) {
    if (!Array.isArray(root.layerAssignments)) throw new WebError('layerAssignments 必须是数组');
    const seenKeys = new Set<string>();
    const seenLayers = new Set<number>();
    for (const rawEntry of root.layerAssignments) {
      const entry = asObject(rawEntry);
      const source = entry.source;
      if (source !== 'builtin' && source !== 'wardrobe' && source !== 'upload') {
        throw new WebError('穿着层次的来源不合法');
      }
      if (!isGarmentLayer(entry.layer)) throw new WebError('穿着层次不合法');

      let id: string | undefined;
      let key: string;
      let selectedReference = false;
      if (source === 'upload') {
        if (!upload) throw new WebError('穿着层次对应的单品不在本次选择中');
        key = 'upload';
        selectedReference = true;
      } else {
        if (typeof entry.id !== 'string' || !entry.id) {
          throw new WebError('穿着层次缺少单品 id');
        }
        id = entry.id;
        if (source === 'builtin') {
          selectedReference = garmentIds.includes(id);
          if (!selectedReference) throw new WebError('穿着层次对应的单品不在本次选择中');
        } else {
          selectedReference = wardrobeIds.includes(id);
          if (!selectedReference) throw new WebError('穿着层次对应的单品不在本次选择中');
        }
        key = `${source}:${id}`;
      }
      const upper = selectedUpper.find((item) => item.key === key);
      if (!upper) {
        if (selectedReference) throw new WebError('只有上装或外套可以设置穿着层次');
        throw new WebError('穿着层次对应的单品不在本次选择中');
      }
      if (!upper.profile.allowed.includes(entry.layer)) {
        throw new WebError('这件衣服不能穿在所选层次');
      }
      if (seenKeys.has(key)) throw new WebError('同一件上装只能指定一个穿着层次');
      if (seenLayers.has(entry.layer)) throw new WebError('同一穿着层次只能安排一件上装');
      seenKeys.add(key);
      seenLayers.add(entry.layer);
      layerAssignments.push({
        source,
        ...(id !== undefined ? { id } : {}),
        layer: entry.layer,
      });
    }
    if (layerAssignments.length !== selectedUpper.length) {
      throw new WebError('所有已选上装/外套都需要指定穿着层次');
    }
  } else if (selectedUpper.length > 0) {
    // 旧客户端没有 layerAssignments：能自动排开就排开，排不开时保留旧行为不额外报错。
    const placement = solveUpperLayerPlacement(
      selectedUpper.map((item) => ({
        key: item.key,
        allowed: item.profile.allowed,
        preferred: item.profile.preferred,
      })),
    );
    for (const item of selectedUpper) {
      layerAssignments.push({
        source: item.source,
        ...(item.id !== undefined ? { id: item.id } : {}),
        layer: placement?.[item.key] ?? item.profile.preferred,
      });
    }
  }

  const outerwearWear: OuterwearWearSelection[] = [];
  if (root.outerwearWear !== undefined && root.outerwearWear !== null) {
    if (!Array.isArray(root.outerwearWear)) throw new WebError('outerwearWear 必须是数组');
    const seen = new Set<string>();
    for (const rawEntry of root.outerwearWear) {
      const entry = asObject(rawEntry);
      const source = entry.source;
      if (source !== 'builtin' && source !== 'wardrobe' && source !== 'upload') {
        throw new WebError('外套穿着方式的来源不合法');
      }
      const style = entry.style;
      if (
        typeof style !== 'string' ||
        !(OUTERWEAR_WEAR_VALUES as readonly string[]).includes(style)
      ) {
        throw new WebError('外套穿着方式不合法');
      }

      let id: string | undefined;
      let category: Category | undefined;
      let key: string;
      if (source === 'upload') {
        if (!upload) throw new WebError('穿着方式对应的外套不在本次选择中');
        category = categoryOfSubcategory(upload.subcategory);
        key = 'upload';
      } else {
        if (typeof entry.id !== 'string' || !entry.id) {
          throw new WebError('外套穿着方式缺少单品 id');
        }
        id = entry.id;
        if (source === 'builtin') {
          if (!garmentIds.includes(id)) throw new WebError('穿着方式对应的外套不在本次选择中');
          category = WEB_GARMENTS.find((garment) => garment.id === id)?.category;
        } else {
          if (!wardrobeIds.includes(id)) throw new WebError('穿着方式对应的外套不在本次选择中');
          category = wardrobe!.get(id)?.category;
        }
        key = `${source}:${id}`;
      }
      if (category !== 'outwear') throw new WebError('只有外套可以设置穿着方式');
      if (seen.has(key)) throw new WebError('同一件外套只能设置一种穿着方式');
      seen.add(key);
      outerwearWear.push({
        source,
        ...(id !== undefined ? { id } : {}),
        style: style as OuterwearWearStyle,
      });
    }
  }

  const bagCarry: BagCarrySelection[] = [];
  if (root.bagCarry !== undefined && root.bagCarry !== null) {
    if (!Array.isArray(root.bagCarry)) throw new WebError('bagCarry 必须是数组');
    const seen = new Set<string>();
    for (const rawEntry of root.bagCarry) {
      const entry = asObject(rawEntry);
      const source = entry.source;
      if (source !== 'builtin' && source !== 'wardrobe' && source !== 'upload') {
        throw new WebError('包包携带方式的来源不合法');
      }
      const style = entry.style;
      if (typeof style !== 'string' || !(BAG_CARRY_VALUES as readonly string[]).includes(style)) {
        throw new WebError('包包携带方式不合法');
      }

      let id: string | undefined;
      let category: Category | undefined;
      let key: string;
      if (source === 'upload') {
        if (!upload) throw new WebError('携带方式对应的包包不在本次选择中');
        category = categoryOfSubcategory(upload.subcategory);
        key = 'upload';
      } else {
        if (typeof entry.id !== 'string' || !entry.id) {
          throw new WebError('包包携带方式缺少单品 id');
        }
        id = entry.id;
        if (source === 'builtin') {
          if (!garmentIds.includes(id)) throw new WebError('携带方式对应的包包不在本次选择中');
          category = WEB_GARMENTS.find((garment) => garment.id === id)?.category;
        } else {
          if (!wardrobeIds.includes(id)) throw new WebError('携带方式对应的包包不在本次选择中');
          category = wardrobe!.get(id)?.category;
        }
        key = `${source}:${id}`;
      }
      if (category !== 'bags') throw new WebError('只有包包可以设置携带方式');
      if (seen.has(key)) throw new WebError('同一只包包只能设置一种携带方式');
      seen.add(key);
      bagCarry.push({
        source,
        ...(id !== undefined ? { id } : {}),
        style: style as BagCarryStyle,
      });
    }
  }

  const scarfWear: ScarfWearSelection[] = [];
  if (root.scarfWear !== undefined && root.scarfWear !== null) {
    if (!Array.isArray(root.scarfWear)) throw new WebError('scarfWear 必须是数组');
    const seen = new Set<string>();
    for (const rawEntry of root.scarfWear) {
      const entry = asObject(rawEntry);
      const source = entry.source;
      if (source !== 'builtin' && source !== 'wardrobe' && source !== 'upload') {
        throw new WebError('围巾穿着方式的来源不合法');
      }
      const style = entry.style;
      if (typeof style !== 'string' || !(SCARF_WEAR_VALUES as readonly string[]).includes(style)) {
        throw new WebError('围巾穿着方式不合法');
      }

      let id: string | undefined;
      let category: Category | undefined;
      let key: string;
      if (source === 'upload') {
        if (!upload) throw new WebError('穿着方式对应的围巾不在本次选择中');
        category = categoryOfSubcategory(upload.subcategory);
        key = 'upload';
      } else {
        if (typeof entry.id !== 'string' || !entry.id) {
          throw new WebError('围巾穿着方式缺少单品 id');
        }
        id = entry.id;
        if (source === 'builtin') {
          if (!garmentIds.includes(id)) throw new WebError('穿着方式对应的围巾不在本次选择中');
          category = WEB_GARMENTS.find((garment) => garment.id === id)?.category;
        } else {
          if (!wardrobeIds.includes(id)) throw new WebError('穿着方式对应的围巾不在本次选择中');
          category = wardrobe!.get(id)?.category;
        }
        key = `${source}:${id}`;
      }
      if (category !== 'scarves') throw new WebError('只有围巾或披肩可以设置穿着方式');
      if (seen.has(key)) throw new WebError('同一件围巾只能设置一种穿着方式');
      seen.add(key);
      scarfWear.push({
        source,
        ...(id !== undefined ? { id } : {}),
        style: style as ScarfWearStyle,
      });
    }
  }

  const tieWear: TieWearSelection[] = [];
  if (root.tieWear !== undefined && root.tieWear !== null) {
    if (!Array.isArray(root.tieWear)) throw new WebError('tieWear 必须是数组');
    const seen = new Set<string>();
    for (const rawEntry of root.tieWear) {
      const entry = asObject(rawEntry);
      const source = entry.source;
      if (source !== 'builtin' && source !== 'wardrobe' && source !== 'upload') {
        throw new WebError('领带穿着方式的来源不合法');
      }
      const style = entry.style;
      if (typeof style !== 'string' || !(TIE_WEAR_VALUES as readonly string[]).includes(style)) {
        throw new WebError('领带穿着方式不合法');
      }

      let id: string | undefined;
      let category: Category | undefined;
      let key: string;
      if (source === 'upload') {
        if (!upload) throw new WebError('穿着方式对应的领带不在本次选择中');
        category = categoryOfSubcategory(upload.subcategory);
        key = 'upload';
      } else {
        if (typeof entry.id !== 'string' || !entry.id) {
          throw new WebError('领带穿着方式缺少单品 id');
        }
        id = entry.id;
        if (source === 'builtin') {
          if (!garmentIds.includes(id)) throw new WebError('穿着方式对应的领带不在本次选择中');
          category = WEB_GARMENTS.find((garment) => garment.id === id)?.category;
        } else {
          if (!wardrobeIds.includes(id)) throw new WebError('穿着方式对应的领带不在本次选择中');
          category = wardrobe!.get(id)?.category;
        }
        key = `${source}:${id}`;
      }
      if (category !== 'ties') throw new WebError('只有领带可以设置穿着方式');
      if (seen.has(key)) throw new WebError('同一件领带只能设置一种穿着方式');
      seen.add(key);
      tieWear.push({
        source,
        ...(id !== undefined ? { id } : {}),
        style: style as TieWearStyle,
      });
    }
  }

  const fitAdjustments: FitAdjustmentEntry[] = [];
  if (root.fitAdjustments !== undefined && root.fitAdjustments !== null) {
    if (!Array.isArray(root.fitAdjustments)) throw new WebError('fitAdjustments 必须是数组');
    const seen = new Set<string>();
    for (const rawEntry of root.fitAdjustments) {
      const entry = asObject(rawEntry);
      if (!isValidFitAdjustment(entry)) {
        throw new WebError('版型微调必须是范围内且至少一项非零的整数步进');
      }
      const source = entry.source;
      if (typeof source !== 'string' || !(FIT_ADJUSTMENT_SOURCES as readonly string[]).includes(source)) {
        throw new WebError('版型微调的来源不合法');
      }
      let id: string | undefined;
      let category: Category | undefined;
      let key: string;
      if (source === 'upload') {
        if (!upload) throw new WebError('版型微调对应的单品不在本次选择中');
        category = categoryOfSubcategory(upload.subcategory);
        key = 'upload';
      } else {
        if (typeof entry.id !== 'string' || !entry.id) throw new WebError('版型微调缺少单品 id');
        id = entry.id;
        if (source === 'builtin') {
          if (!garmentIds.includes(id)) throw new WebError('版型微调对应的单品不在本次选择中');
          category = WEB_GARMENTS.find((garment) => garment.id === id)?.category;
        } else {
          if (!wardrobeIds.includes(id)) throw new WebError('版型微调对应的单品不在本次选择中');
          category = wardrobe!.get(id)?.category;
        }
        key = `${source}:${id}`;
      }
      const allowed = applicableFitAdjustmentFields(category);
      if (allowed.length === 0) throw new WebError('只有上装、外套、下装和连衣裙可以微调版型');
      const adjustment = normalizeFitAdjustment({
        ...(typeof entry.fit === 'number' ? { fit: entry.fit } : {}),
        ...(typeof entry.length === 'number' ? { length: entry.length } : {}),
        ...(typeof entry.sleeve === 'number' ? { sleeve: entry.sleeve } : {}),
      })!;
      for (const axis of ['fit', 'length', 'sleeve'] as const) {
        if (adjustment[axis] !== undefined && !allowed.includes(axis)) {
          throw new WebError('这件衣服不支持所选的版型微调');
        }
      }
      if (seen.has(key)) throw new WebError('同一件单品只能设置一组版型微调');
      seen.add(key);
      fitAdjustments.push({
        source: source as FitAdjustmentSource,
        ...(id !== undefined ? { id } : {}),
        ...adjustment,
      });
    }
  }

  let imageSize: ImageSize | undefined;
  if (root.imageSize !== undefined && root.imageSize !== null) {
    try {
      imageSize = parseImageSize(root.imageSize);
    } catch (error) {
      if (error instanceof ImageSizeError) throw new WebError(error.message, 400);
      throw error;
    }
  }

  return {
    personId,
    poseId,
    garmentIds,
    wardrobeIds,
    ...(wardrobeVariants ? { wardrobeVariants } : {}),
    upload,
    layerAssignments,
    outerwearWear,
    bagCarry,
    scarfWear,
    tieWear,
    fitAdjustments,
    ...(imageSize ? { imageSize } : {}),
  };
}

/** 解析 data:image/...;base64,...，只接受常见图片类型和 10MB 以内。 */
export function decodeUploadDataUrl(dataUrl: string): Buffer {
  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) throw new WebError('上传图片必须是 JPEG、PNG 或 WebP 的 data URL');
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length === 0) throw new WebError('上传图片内容为空');
  if (bytes.length > UPLOAD_MAX_BYTES) throw new WebError('上传图片不能超过 10MB', 413);
  return bytes;
}

function makeWebId(): string {
  // executeCase 会在 caseId 后面再拼时间戳生成 runId，这里只保留短随机后缀避免重复。
  return `web-${Math.random().toString(36).slice(2, 8)}`;
}

function safeFilename(name: string | undefined): string {
  const base = (name ?? 'upload').replace(/[^A-Za-z0-9._-]/g, '_').slice(-40);
  return base || 'upload';
}

export interface BuiltTryon {
  testCase: TestCase;
  /** 上传图/衣柜图会追加到这个 assets 副本里，供 plan/execute 读取本地文件。 */
  assets: AssetMap;
  uploadFile?: string;
}

/** 衣柜条目 + 本次所选配色 → 试衣提示词里的英文描述。 */
function wardrobeDetail(
  item: WardrobeItem,
  variant: WardrobeVariant,
  attributes: GarmentAttributes | undefined,
): string {
  return describeGarmentDetail(item.subcategory, variant.color, attributes, variant.pattern);
}

const OUTERWEAR_WEAR_LABELS: Record<OuterwearWearStyle, string> = {
  open: '敞开',
  closed: '扣上/拉上',
  'half-open': '半开',
};

/** 查找某件选中外套的临时穿着方式；未指定时返回 undefined，提示词按敞开处理。 */
function outerwearWearStyleOf(
  selection: TryonSelection,
  source: OuterwearWearSelection['source'],
  id?: string,
): OuterwearWearStyle | undefined {
  return (selection.outerwearWear ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

const BAG_CARRY_LABELS: Record<BagCarryStyle, string> = {
  shoulder: '单肩背',
  crossbody: '斜挎',
  handheld: '手提',
  backpack: '双肩背',
  forearm: '手挽在臂弯',
  clutch: '手拿/夹在腋下',
  wrist: '挂在手腕',
  front: '背在胸前',
};

/** 查找某件选中包包的临时携带方式；未指定时返回 undefined，保持自然携带。 */
function bagCarryStyleOf(
  selection: TryonSelection,
  source: BagCarrySelection['source'],
  id?: string,
): BagCarryStyle | undefined {
  return (selection.bagCarry ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

const SCARF_WEAR_LABELS: Record<ScarfWearStyle, string> = {
  draped: '搭在颈后',
  looped: '绕颈一圈',
  knotted: '颈前打结',
  shawl: '当披肩披',
};

/** 查找某件选中围巾 / 披肩的临时穿法；未指定时返回 undefined，提示词保持通用摆法。 */
function scarfWearStyleOf(
  selection: TryonSelection,
  source: ScarfWearSelection['source'],
  id?: string,
): ScarfWearStyle | undefined {
  return (selection.scarfWear ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

const TIE_WEAR_LABELS: Record<TieWearStyle, string> = {
  classic: '标准系法',
  loose: '松开领口',
};

/** 查找某件选中领带的临时系法；未指定时返回 undefined，提示词保持通用系法。 */
function tieWearStyleOf(
  selection: TryonSelection,
  source: TieWearSelection['source'],
  id?: string,
): TieWearStyle | undefined {
  return (selection.tieWear ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

/** 查找某件选中单品的本次版型微调；未设置时返回 undefined。 */
function fitAdjustmentOf(
  selection: TryonSelection,
  source: FitAdjustmentSource,
  id?: string,
): FitAdjustment | undefined {
  const entry = (selection.fitAdjustments ?? []).find(
    (item) => item.source === source && (source === 'upload' || item.id === id),
  );
  return normalizeFitAdjustment(entry);
}

function hasFitAdjustment(adjustment: FitAdjustment | undefined): adjustment is FitAdjustment {
  return normalizeFitAdjustment(adjustment) !== undefined;
}

/** 本次试衣给某件单品设置的穿法 / 携带方式 / 版型微调中文标签；没有设置时返回空串。 */
function styleLabelOf(selection: TryonSelection, source: 'builtin' | 'wardrobe' | 'upload', id?: string): string {
  const wearStyle = outerwearWearStyleOf(selection, source, id);
  const carryStyle = bagCarryStyleOf(selection, source, id);
  const scarfWear = scarfWearStyleOf(selection, source, id);
  const tieWear = tieWearStyleOf(selection, source, id);
  const labels: string[] = [];
  if (wearStyle) labels.push(OUTERWEAR_WEAR_LABELS[wearStyle]);
  else if (carryStyle) labels.push(BAG_CARRY_LABELS[carryStyle]);
  else if (scarfWear) labels.push(SCARF_WEAR_LABELS[scarfWear]);
  else if (tieWear) labels.push(TIE_WEAR_LABELS[tieWear]);
  const fitLabel = describeFitAdjustmentLabelZh(fitAdjustmentOf(selection, source, id));
  if (fitLabel) labels.push(fitLabel);
  return labels.join(' · ');
}

/**
 * 把网页选择转换成标准 TestCase：固定模特 + 内置衣服 + 衣柜条目 + 可选上传图。
 * 上传图会先规范成 JPEG 写到 runs/uploads/；衣柜只用正面图，再以相对路径注册进 assets 副本。
 */
export async function buildTryonCase(
  selection: TryonSelection,
  assets: AssetMap,
  wardrobe?: WardrobeStore,
  models?: ModelStore,
  uploadsDir: string = UPLOADS_DIR,
  productImports?: Pick<ProductImportServiceLike, 'resolveForTryon'>,
  productImportOwner = 'local',
  imageSize?: ImageSize,
): Promise<BuiltTryon> {
  const webId = makeWebId();
  const caseId = webId;
  const assetCopy: AssetMap = { ...assets };
  const garments: TestCase['garmentImages'] = [];
  const upperSlots: Array<{ index: number; key: string; profile: GarmentLayerProfile }> = [];

  for (const id of selection.garmentIds) {
    const garment = WEB_GARMENTS.find((item) => item.id === id)!;
    const wearStyle = outerwearWearStyleOf(selection, 'builtin', id);
    const carryStyle = bagCarryStyleOf(selection, 'builtin', id);
    const scarfWear = scarfWearStyleOf(selection, 'builtin', id);
    const tieWear = tieWearStyleOf(selection, 'builtin', id);
    const styleLabel = styleLabelOf(selection, 'builtin', id);
    const adjusted = applyFitAdjustment(
      undefined,
      garment.category,
      fitAdjustmentOf(selection, 'builtin', id),
    );
    const garmentIndex = garments.length;
    garments.push({
      asset: id,
      categories: [garment.category],
      ...(garment.subcategory ? { subcategory: garment.subcategory } : {}),
      label: `${garment.name}（${garment.note}）${styleLabel ? ` · ${styleLabel}` : ''}`,
      detail: garment.subcategory ? describeGarmentDetail(garment.subcategory) : undefined,
      ...(wearStyle ? { wearStyle } : {}),
      ...(carryStyle ? { carryStyle } : {}),
      ...(scarfWear ? { scarfWear } : {}),
      ...(tieWear ? { tieWear } : {}),
      ...(hasFitAdjustment(adjusted.unanchored) ? { fitAdjustmentOverrides: adjusted.unanchored } : {}),
    });
    const profile = resolveLayerProfile(undefined, garment.category);
    if (profile) upperSlots.push({ index: garmentIndex, key: `builtin:${id}`, profile });
  }

  for (const id of selection.wardrobeIds) {
    const item = wardrobe?.get(id);
    if (!item) throw new WebError(`衣柜里没有这件衣服：${id}`);
    const requestedVariantId = selection.wardrobeVariants?.[id];
    const variant = findWardrobeVariant(item, requestedVariantId);
    if (!variant || (requestedVariantId && variant.id !== requestedVariantId)) {
      throw new WebError(`所选配色已不存在：${id}/${requestedVariantId ?? '主配色'}`, 400, {
        code: 'WARDROBE_VARIANTS_MISSING',
        missingWardrobeVariants: [{ itemId: id, variantId: requestedVariantId ?? primaryWardrobeVariant(item).id }],
      });
    }
    const frontPath = wardrobe!.resolveImage(id, 'front', variant.id);
    if (!frontPath) throw new WebError(`衣柜条目 ${id} 的所选配色缺少正面图`);
    const legacyAssetId = variant.id === primaryWardrobeVariant(item).id;
    const assetId = legacyAssetId ? `${webId}-wd-${id}` : `${webId}-wd-${id}-${variant.id}`;
    // 任务被接受后单品可能被删除或到期清理；复制到本次任务的上传目录，后台执行只读快照。
    mkdirSync(uploadsDir, { recursive: true });
    const snapshotName = legacyAssetId
      ? `${webId}-wd-${safeFilename(id)}.jpg`
      : `${webId}-wd-${safeFilename(id)}-${safeFilename(variant.id)}.jpg`;
    const snapshotPath = join(uploadsDir, snapshotName);
    copyFileSync(frontPath, snapshotPath);
    assetCopy[assetId] = { file: toRootRelative(snapshotPath), note: '衣柜正面图快照' };
    const name = wardrobeDisplayName(item);
    const wearStyle = outerwearWearStyleOf(selection, 'wardrobe', id);
    const carryStyle = bagCarryStyleOf(selection, 'wardrobe', id);
    const scarfWear = scarfWearStyleOf(selection, 'wardrobe', id);
    const tieWear = tieWearStyleOf(selection, 'wardrobe', id);
    const styleLabel = styleLabelOf(selection, 'wardrobe', id);
    const garmentIndex = garments.length;
    const colorway = wardrobeVariantLabel(variant, item.variants.indexOf(variant));
    // 只按当前品类适用的字段使用版型属性：旧数据里整套造型可能残留单件版型字段，
    // 不能让它进入描述或触发身材/形状约束。
    const filteredAttributes = filterGarmentAttributesByCategory(item.garmentAttributes, item.category);
    // 本次版型微调只作用于副本：蓝图、提示词和版型核对目标都读调整后的属性，衣柜原数据不变。
    const adjusted = applyFitAdjustment(
      filteredAttributes,
      item.category,
      fitAdjustmentOf(selection, 'wardrobe', id),
    );
    const attributes = adjusted.attributes;
    garments.push({
      asset: assetId,
      categories: [item.category],
      subcategory: item.subcategory,
      label: `${name}（${findSubcategory(item.subcategory)?.name ?? '衣服'} · ${colorway}）${styleLabel ? ` · ${styleLabel}` : ''}`,
      detail: wardrobeDetail(item, variant, attributes),
      ...(attributes ? { garmentAttributes: attributes } : {}),
      ...(wearStyle ? { wearStyle } : {}),
      ...(carryStyle ? { carryStyle } : {}),
      ...(scarfWear ? { scarfWear } : {}),
      ...(tieWear ? { tieWear } : {}),
      ...(hasFitAdjustment(adjusted.unanchored) ? { fitAdjustmentOverrides: adjusted.unanchored } : {}),
    });
    const profile = resolveLayerProfile(attributes, item.category);
    if (profile) upperSlots.push({ index: garmentIndex, key: `wardrobe:${id}`, profile });
  }

  let uploadFile: string | undefined;
  if (selection.upload) {
    let absolute: string;
    let assetNote: string;
    let garmentLabel: string;
    if (selection.upload.preparedFile) {
      // 服务端内部已归一化的图片（买前试搭候选图）：直接复制快照，不再解码或重新归一化。
      mkdirSync(uploadsDir, { recursive: true });
      absolute = join(uploadsDir, `${webId}-candidate.jpg`);
      copyFileSync(selection.upload.preparedFile, absolute);
      uploadFile = absolute;
      assetNote = selection.upload.preparedNote ?? '买前试搭候选衣服图';
      garmentLabel = selection.upload.preparedLabel ?? `候选衣服（${findSubcategory(selection.upload.subcategory)?.name ?? '衣服'}）`;
    } else {
      let raw: Buffer;
      let filenameSource: string | undefined;
      if (selection.upload.assetId) {
        if (!productImports) {
          throw new ProductImportError('IMPORT_EXPIRED', 410, '解析结果已失效，请重新解析或手动上传图片', {
            fallback: 'manual',
          });
        }
        raw = productImports.resolveForTryon(productImportOwner, selection.upload.assetId);
        filenameSource = selection.upload.filename ?? 'link-import';
      } else if (selection.upload.dataUrl) {
        raw = decodeUploadDataUrl(selection.upload.dataUrl);
        filenameSource = selection.upload.filename;
      } else {
        throw new WebError('上传图片缺少 dataUrl');
      }
      // 上传图放在 uploadsDir（本地是 runs/uploads，托管是该用户的 runs/uploads）。
      mkdirSync(uploadsDir, { recursive: true });
      let normalized: Buffer;
      try {
        normalized = await normalizeUploadImage(raw);
      } catch (error) {
        throw new WebError((error as Error).message);
      }
      const filename = `${webId}-${safeFilename(filenameSource).replace(/\.[^.]+$/, '')}.jpg`;
      absolute = join(uploadsDir, filename);
      writeFileSync(absolute, normalized);
      uploadFile = absolute;
      assetNote = '网页上传的衣服图';
      garmentLabel = `上传图片（${findSubcategory(selection.upload.subcategory)!.name}）`;
    }

    const assetId = `${webId}-upload`;
    assetCopy[assetId] = { file: toRootRelative(absolute), note: assetNote };
    const subcategory = findSubcategory(selection.upload.subcategory)!;
    const wearStyle = outerwearWearStyleOf(selection, 'upload');
    const carryStyle = bagCarryStyleOf(selection, 'upload');
    const scarfWear = scarfWearStyleOf(selection, 'upload');
    const tieWear = tieWearStyleOf(selection, 'upload');
    const styleLabel = styleLabelOf(selection, 'upload');
    const adjusted = applyFitAdjustment(
      undefined,
      subcategory.category,
      fitAdjustmentOf(selection, 'upload'),
    );
    const garmentIndex = garments.length;
    garments.push({
      asset: assetId,
      categories: [subcategory.category],
      subcategory: subcategory.id,
      label: `${garmentLabel}${styleLabel ? ` · ${styleLabel}` : ''}`,
      detail: describeGarmentDetail(selection.upload.subcategory),
      ...(wearStyle ? { wearStyle } : {}),
      ...(carryStyle ? { carryStyle } : {}),
      ...(scarfWear ? { scarfWear } : {}),
      ...(tieWear ? { tieWear } : {}),
      ...(hasFitAdjustment(adjusted.unanchored) ? { fitAdjustmentOverrides: adjusted.unanchored } : {}),
    });
    const profile = resolveLayerProfile(undefined, subcategory.category);
    if (profile) upperSlots.push({ index: garmentIndex, key: 'upload', profile });
  }
  let personRef = selection.personId;
  let personName = WEB_PERSONS.find((item) => item.id === selection.personId)?.name ?? selection.personId;
  let poseLabel = '';
  let preservePrompt = '';
  let identityRef: string | undefined;
  let identityHeadshot = false;
  if (models) {
    const model = models.get(selection.personId);
    if (!model) throw new WebError('请选择一个有效的模特');
    const pose = models.getPose(selection.personId, selection.poseId);
    if (!pose) throw new WebError('这个姿势不属于所选模特');
    const posePath = models.resolveImage(selection.personId, pose.id);
    if (!posePath) throw new WebError('所选姿势的图片不存在，请重新选择或生成');
    // 任务被接受后模特或姿势可能被删除；复制到本次任务的上传目录，后台执行只读快照。
    mkdirSync(uploadsDir, { recursive: true });
    const poseSnapshot = join(uploadsDir, `${webId}-person${extname(posePath) || '.jpg'}`);
    copyFileSync(posePath, poseSnapshot);
    const assetId = `${webId}-person`;
    assetCopy[assetId] = { file: toRootRelative(poseSnapshot), note: `模特 ${model.name} · ${pose.label}` };
    personRef = assetId;
    personName = model.name;
    poseLabel = pose.label;
    preservePrompt = model.preservePrompt?.trim() ?? '';
    // 选中的是生成过的姿势时，附上模特原始全身照作身份参考，避免试衣在已经漂移过的脸上继续漂。
    // 身份原图不占 9 件单品名额，选满 9 件单品时也照常附带。
    // 全身照会连同原图姿势一起竞争：竖图只裁头部和肩部，只用来锁五官，不把原图站姿带进结果。
    const referencePath = models.resolveReference(selection.personId);
    if (referencePath && resolve(referencePath) !== resolve(posePath)) {
      const identityId = `${webId}-identity`;
      const savedFacePath = models.resolveSourceFaceDetail(selection.personId);
      const identitySnapshot = join(
        uploadsDir,
        `${webId}-identity${savedFacePath ? '.jpg' : ''}`,
      );
      if (savedFacePath) {
        // 已在导入或手动优化时裁好面部细节：直接复用保存图，不再每次试衣重新裁。
        copyFileSync(savedFacePath, identitySnapshot);
        identityHeadshot = true;
        assetCopy[identityId] = {
          file: toRootRelative(identitySnapshot),
          note: `模特 ${model.name} · 面部细节（身份参考）`,
        };
      } else {
        const headshot = await cropIdentityHeadshot(readFileSync(referencePath));
        // 旧模特尚无保存的面部细节：保留固定比例裁切兜底，直到用户手动优化。
        const fallbackSnapshot = join(
          uploadsDir,
          `${webId}-identity${headshot.cropped ? '.jpg' : extname(referencePath) || '.jpg'}`,
        );
        writeFileSync(fallbackSnapshot, headshot.bytes);
        identityHeadshot = headshot.cropped;
        assetCopy[identityId] = {
          file: toRootRelative(fallbackSnapshot),
          note: headshot.cropped
            ? `模特 ${model.name} · 原始全身照头部裁切（身份参考）`
            : `模特 ${model.name} · 原始全身照（身份参考）`,
        };
      }
      identityRef = identityId;
    }
  }

  // 上装/外套按本次层次从内到外排列，图片编号即叠穿顺序；只在上装原位置之间重排。
  const orderedGarments = [...garments];
  if (upperSlots.length > 1) {
    const assignedByKey = new Map(
      (selection.layerAssignments ?? []).map((entry) => [
        entry.source === 'upload' ? 'upload' : `${entry.source}:${entry.id}`,
        entry.layer,
      ]),
    );
    const sortedSlots = upperSlots
      .map((slot) => ({
        slot,
        layer: assignedByKey.get(slot.key) ?? slot.profile.preferred,
      }))
      .sort((a, b) => a.layer - b.layer || a.slot.index - b.slot.index);
    upperSlots.forEach((slot, position) => {
      orderedGarments[slot.index] = garments[sortedSlots[position]!.slot.index]!;
    });
  }
  // 袜子叠穿：按筒长自动从内到外排列（覆盖多的在内，同筒长保持选择顺序），只在袜子原位置之间重排。
  const sockSlots = garments
    .map((garment, index) => ({
      index,
      garment,
      rank: sockLayerRankOf(garment.subcategory, garment.garmentAttributes),
    }))
    .filter((slot) => slot.garment.categories.includes('socks'));
  if (sockSlots.length > 1) {
    const sortedSocks = [...sockSlots].sort((a, b) => b.rank - a.rank || a.index - b.index);
    sockSlots.forEach((slot, position) => {
      orderedGarments[slot.index] = garments[sortedSocks[position]!.index]!;
    });
  }
  const effectiveSize = imageSize ?? selection.imageSize ?? DEFAULT_IMAGE_SIZE;
  const testCase: TestCase = {
    id: caseId,
    provider: 'relay',
    mode: orderedGarments.length === 1 ? 'single' : 'outfit',
    person: personRef,
    // 记下模特 id 与名称，历史结果据此按模特筛选与展示。
    personId: selection.personId,
    personName,
    ...(identityRef ? { identityReference: identityRef } : {}),
    garmentImages: orderedGarments,
    options: {
      relayAspectRatio: effectiveSize.aspectRatio,
      relayResolution: effectiveSize.resolution,
      ...(preservePrompt ? { preservePrompt } : {}),
      ...(identityHeadshot ? { identityHeadshot: true } : {}),
    },
    notes: `网页预览：${personName}${poseLabel ? `（${poseLabel}）` : ''} + ${orderedGarments.map((garment) => garment.label).join(' + ')}`,
  };
  return { testCase, assets: assetCopy, uploadFile };
}

function toRootRelative(absolute: string): string {
  const resolved = resolve(absolute);
  const rel = relative(resolve(ROOT), resolved);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.replaceAll('\\', '/');
  // 托管模式的用户目录可能在 m0 之外：保留绝对路径（正斜杠），由 allowedRoots 放行。
  return resolved.replaceAll('\\', '/');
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
function clientIp(req: IncomingMessage, trustProxy: boolean): string {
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

interface ServerDeps {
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
  /** 测试时注入假桌宠动作表生成函数，默认走真实中转 + 内部抠图服务。 */
  generatePetActionSheet?: (input: PetActionSheetInput) => Promise<PetActionSheetOutcome>;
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
  /** 当前用户的桌宠皮肤目录（DATA_DIR/users/<id>/pets）。 */
  petsDir?: string;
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
function relayCatalog(relay: RelayConfig, override: RelaySettings): RelayModelOption[] {
  return resolveRelayModelChoices(relay.model, relay.protocol, override);
}

/** 按模型列表条目生成生效中转配置：模型与协议取自条目，版本按覆盖或条目模型名推断。 */
function relayConfigForChoice(relay: RelayConfig, override: RelaySettings, entry: RelayModelOption): RelayConfig {
  return {
    ...relay,
    model: entry.model,
    protocol: entry.protocol,
    version: resolveRelayVersion(override.version, entry.model),
  };
}

/** 出图尺寸目录的网页载荷：启用的选项 + 内置支持的全部选项（管理员设置页用来勾选启用）。 */
function imageSizeCatalogPayload(relay: RelayConfig): Record<string, unknown> {
  return {
    ...imageSizeCatalogOf(relay),
    supportedResolutions: [...IMAGE_RESOLUTIONS],
    supportedAspectRatios: [...IMAGE_ASPECT_RATIOS],
  };
}

/** 普通用户公开的中转信息：只有名称和结果，不含协议、Key、地址、覆盖状态。 */
function publicRelayPayload(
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

function budgetOf(deps: ServerDeps): { reservedCny: number } {
  return (deps.budget ?? budgetSnapshot)();
}

function requireWardrobe(deps: ServerDeps): WardrobeStore {
  if (!deps.wardrobe) throw new WebError('衣柜未初始化', 500);
  return deps.wardrobe;
}

function requireModels(deps: ServerDeps): ModelStore {
  if (!deps.models) throw new WebError('模特库未初始化', 500);
  return deps.models;
}

function requireSettings(deps: ServerDeps): RelaySettingsStoreLike {
  if (!deps.settings) throw new WebError('中转设置未初始化', 500);
  return deps.settings;
}

function requireRelayProfiles(deps: ServerDeps): RelayProfileStoreLike {
  if (!deps.relayProfiles) throw new WebError('模型配置库未初始化', 500);
  return deps.relayProfiles;
}

/**
 * 中转配置的网页展示对象。Key 只给"是否已配置 + 尾号"，绝不返回明文。
 * overrideActive 表示设置有覆盖 .env 默认值的字段（本地是 settings.local.json，托管是数据库共享设置）。
 */
function relayPayload(deps: ServerDeps): Record<string, unknown> {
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
    visionConfigured: Boolean(relay.visionModel && resolveVisionApiKey(relay)),
    imageSize: imageSizeCatalogPayload(relay),
    imageSizeOverride: Boolean(override.imageSize),
    shapeCheck: Boolean(relay.shapeCheck),
    shapeCheckOverride: typeof override.shapeCheck === 'boolean',
  };
}

/** 生成后版型核对/手动修正的可用性（所有用户可见）：开关开启且视觉模型可用。 */
function shapeCheckPayload(deps: ServerDeps): Record<string, unknown> {
  return { available: shapeRepairAvailable(deps.config) };
}

/** 照片解析功能的可用性（所有用户可见，不含 Key / 地址）。 */
function visionPayload(deps: ServerDeps): Record<string, unknown> {
  const model = deps.config.relay.visionModel?.trim() ?? '';
  return {
    available: Boolean(model && resolveVisionApiKey(deps.config.relay)),
    model: model || undefined,
  };
}

/** 托管模式给普通用户的安全模型信息：模型名/版本/单价、可选模型名与自己的选择；不含协议、Key、地址。 */
function relayPublicPayload(deps: ServerDeps): Record<string, unknown> {
  const relay = deps.config.relay;
  const view = deps.relayUserView;
  if (view) {
    return publicRelayPayload(relay, view.models, view.defaultModel, view.preferredModel);
  }
  const override = deps.settings?.load() ?? {};
  const models = relayCatalog(relay, override).map((item) => item.model);
  return publicRelayPayload(relay, models, relay.model, null);
}

function posePayload(modelId: string, pose: ModelPose): Record<string, unknown> {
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

function modelPayload(model: ModelProfile, models?: ModelStore): Record<string, unknown> {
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

function wardrobeImageUrl(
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
function wardrobePayload(item: WardrobeItem): Record<string, unknown> {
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
function wardrobePagePayload(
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
function securityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "frame-ancestors 'none'",
  };
}

function sendJson(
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

function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, { 'Content-Type': type, ...securityHeaders() });
  res.end(text);
}

function mediaTypeFor(filePath: string): string {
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

function sendFile(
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
function readThumbWidth(res: ServerResponse, url: URL): number | undefined | null {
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
async function sendImageWithOptionalThumb(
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

async function readBody(req: IncomingMessage): Promise<unknown> {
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
function safeRunFile(filePath: string, runsRoot: string = RUNS_DIR): string | undefined {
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
function derivedCostsForRuns(deps: ServerDeps, runIds: string[]): Map<string, OotdDerivedCost> {
  const result = new Map<string, OotdDerivedCost>();
  if (runIds.length === 0) return result;
  try {
    const wanted = new Set(runIds);
    const planRunIdsBySource = new Map<string, string[]>();
    for (const set of lookSetsOf(deps).list('ootd')) {
      if (set.kind !== 'ootd' || !wanted.has(set.sourceRunId)) continue;
      const planRunIds = planRunIdsBySource.get(set.sourceRunId) ?? [];
      if (isOotdPlanSet(set)) {
        for (const runId of set.planRunIds ?? []) {
          if (typeof runId === 'string' && runId && !planRunIds.includes(runId)) planRunIds.push(runId);
        }
      }
      planRunIdsBySource.set(set.sourceRunId, planRunIds);
    }
    if (planRunIdsBySource.size === 0) return result;

    const sourceRunIds = [...planRunIdsBySource.keys()];
    const planRunIds = [...new Set([...planRunIdsBySource.values()].flat())];
    const query = { sourceRunIds, planRunIds };
    const records = deps.listDerivedRuns
      ? deps.listDerivedRuns(query)
      : loadLocalDerivedRuns(resolve(deps.runsDir ?? RUNS_DIR), query);
    // 多拍按记录里的 sourceRunId 归属；方案分析按 manifest 登记的 planRunIds 归属（同一 plan runId 只算一次）。
    const planOwner = new Map<string, string>();
    for (const [sourceRunId, ids] of planRunIdsBySource) {
      for (const id of ids) if (!planOwner.has(id)) planOwner.set(id, sourceRunId);
    }
    for (const sourceRunId of sourceRunIds) {
      const plans = records.plans.filter((plan) => planOwner.get(plan.runId) === sourceRunId);
      const shots = records.shots.filter((shot) => shot.sourceRunId === sourceRunId);
      const sprites = (records.sprites ?? []).filter((sprite) => sprite.sourceRunId === sourceRunId);
      const summary = summarizeOotdDerivedCost({ plans, shots, sprites });
      if (summary) result.set(sourceRunId, summary);
    }
  } catch {
    // 派生费用只做展示增强，读取失败不影响历史列表。
  }
  return result;
}

function historyItem(record: StoredRunRecord, derived?: OotdDerivedCost): Record<string, unknown> {
  return {
    runId: record.runId,
    caseId: record.caseId,
    personId: record.personId,
    personName: record.personName,
    provider: record.provider,
    mode: record.mode,
    status: record.status,
    durationMs: record.durationMs,
    estimatedCostCny: record.estimatedCostCny,
    actualCostCny: record.actualCostCny,
    startedAt: record.startedAt,
    resultUrl: record.resultFile ? `/media/run/${encodeURIComponent(record.runId)}/result` : undefined,
    downloadUrl: record.resultFile ? `/media/run/${encodeURIComponent(record.runId)}/result?download=1` : undefined,
    error: record.error,
    notes: record.notes,
    ...('stageCount' in record ? { stageCount: record.stageCount } : {}),
    ...('blueprintUsed' in record ? { blueprintUsed: record.blueprintUsed } : {}),
    ...('shapeCheck' in record ? { shapeCheck: record.shapeCheck } : {}),
    ...('shapeRepair' in record ? { shapeRepair: record.shapeRepair } : {}),
    ...(derived ? { derivedCost: derived } : {}),
  };
}

const ATTRIBUTE_FIELD_CATEGORIES: Category[] = [
  'tops',
  'outwear',
  'bottoms',
  'dresses',
  'costume',
  'tops_and_bottoms',
  'socks',
  'shoes',
  'hats',
  'bags',
  'glasses',
  'scarves',
  'ties',
  'necklaces',
  'earrings',
  'bracelets',
  'rings',
  'brooches',
  'hair-accessories',
  'wigs',
];

function catalogPayload(assets: AssetMap, models?: ModelStore): Record<string, unknown> {
  return {
    models: (models?.list() ?? []).map((model) => modelPayload(model, models)),
    presets: POSE_PRESETS,
    // 兼容旧的固定人物字段；页面改用 models。
    persons: WEB_PERSONS.map((person) => ({
      ...person,
      mediaUrl: `/media/fixture/${encodeURIComponent(person.id)}`,
    })),
    garments: WEB_GARMENTS.map((garment) => ({
      ...garment,
      mediaUrl: `/media/fixture/${encodeURIComponent(garment.id)}`,
    })),
    taxonomy: GARMENT_TAXONOMY,
    // 各品类可编辑的版型 / 袜类字段，前端按它收起无关字段。
    attributeFieldsByCategory: Object.fromEntries(
      ATTRIBUTE_FIELD_CATEGORIES.map((category) => [category, applicableGarmentAttributeFields(category)]),
    ),
    // 袜子叠穿排序：筒长取值顺序（越小越靠外）+ 各细分缺省筒长，前后端共用。
    sockLayering: {
      lengths: GARMENT_SOCK_LENGTH_VALUES,
      defaultLengths: SOCK_LENGTH_DEFAULTS,
    },
    maxGarments: MAX_TRYON_GARMENTS,
    // 只给前端展示用；assets 里没有的资源会被标成不可用。
    assetReady: Object.fromEntries(
      [...WEB_PERSONS, ...WEB_GARMENTS].map((item) => [item.id, Boolean(assets[item.id])]),
    ),
  };
}

/** 历史结果列表的查询条件：模特关键词、时间范围与状态筛选。 */
interface HistoryQuery {
  limit: number;
  before?: KeysetCursor;
  /** 模特关键词，模糊匹配记录里的 personName / personId。 */
  person?: string;
  /** started_at 的 ISO 下限/上限（含）。 */
  from?: string;
  to?: string;
  /** 只看成功或失败；总数统计不受它影响。 */
  status?: 'succeeded' | 'failed';
}

/** 历史结果总数：全部 / 成功 / 失败。 */
interface HistoryCounts {
  all: number;
  ok: number;
  fail: number;
}

/** 删除历史结果的范围：只删 runIds 指定的记录，筛选条件不参与决定删除集合。 */
interface HistoryDeleteScope {
  runIds: string[];
}

/** 模特关键词是否命中；本地模式读文件没有 SQL LIKE，这里做同样的模糊匹配。 */
function historyPersonMatches(record: StoredRunRecord, keyword: string): boolean {
  const needle = keyword.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [record.personName, record.personId].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(needle);
}

/** 一条记录是否符合当前筛选（不含分页游标）；本地模式与注入的查询器都用它兜底。 */
function historyMatches(record: StoredRunRecord, query: HistoryQuery): boolean {
  // 后台试衣进行中会先落一条 reserved 行，不算历史结果，避免刷新时显示成一条「失败」。
  if (record.kind && record.kind !== 'tryon') return false;
  if (record.status === 'reserved') return false;
  if (query.status === 'succeeded' && record.status !== 'succeeded') return false;
  if (query.status === 'failed' && record.status === 'succeeded') return false;
  if (query.person && !historyPersonMatches(record, query.person)) return false;
  if (query.from && record.startedAt < query.from) return false;
  if (query.to && record.startedAt > query.to) return false;
  return true;
}

/**
 * 历史结果总数：只按模特与时间范围统计，不受状态筛选与分页影响。
 * 托管模式走数据库 COUNT；本地模式读全部记录后统计。
 */
function historyCounts(deps: ServerDeps, query: HistoryQuery): HistoryCounts {
  if (deps.countRuns) {
    const counts = deps.countRuns({ person: query.person, from: query.from, to: query.to });
    return { all: counts.total, ok: counts.succeeded, fail: counts.failed };
  }
  const listRuns = deps.listRuns ?? (() => loadRunRecords());
  const rows = listRuns({ person: query.person, from: query.from, to: query.to });
  const range: HistoryQuery = { limit: 0, person: query.person, from: query.from, to: query.to };
  let all = 0;
  let ok = 0;
  for (const record of rows) {
    if (!historyMatches(record, range)) continue;
    all += 1;
    if (record.status === 'succeeded') ok += 1;
  }
  return { all, ok, fail: all - ok };
}

/** 按 startedAt desc, runId desc 排序，应用筛选与 before 游标后截取一页，并附上全量总数。 */
function historyPage(
  deps: ServerDeps,
  query: HistoryQuery,
): { items: Record<string, unknown>[]; hasMore: boolean; counts: HistoryCounts } {
  const listRuns = deps.listRuns ?? (() => loadRunRecords());
  const rows = listRuns({
    limit: query.limit + 1,
    before: query.before,
    person: query.person,
    from: query.from,
    to: query.to,
    status: query.status,
    excludeReserved: true,
  });
  const matched = rows.filter((record) => historyMatches(record, query)).sort(
    (a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId),
  );
  // 游标再兜一次底：本地模式一次读全量，托管模式的 SQL 已经按游标过滤。
  const after = query.before
    ? matched.filter(
        (record) =>
          record.startedAt < query.before!.startedAt ||
          (record.startedAt === query.before!.startedAt && record.runId < query.before!.runId),
      )
    : matched;
  const page = after.slice(0, query.limit + 1);
  const visible = page.slice(0, query.limit);
  const derived = derivedCostsForRuns(deps, visible.map((record) => record.runId));
  return {
    items: visible.map((record) => historyItem(record, derived.get(record.runId))),
    hasMore: page.length > query.limit,
    counts: historyCounts(deps, query),
  };
}

/** run 目录名：与保留期清理同样的安全约束，只允许 runs 根目录下的直接子目录。 */
const SAFE_RUN_DIR_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 删除 runs/<runId> 目录（结果图、缩略图、请求/响应记录）；越界目录名直接拒绝。 */
function removeRunDir(runsRoot: string, runId: string): boolean {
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
function deleteLocalHistoryRuns(deps: ServerDeps, scope: HistoryDeleteScope): string[] {
  const records = deps.listRuns ? deps.listRuns({}) : loadRunRecords();
  const idSet = new Set(scope.runIds);
  const runsRoot = resolve(deps.runsDir ?? RUNS_DIR);
  const deleted: string[] = [];
  for (const record of records) {
    if (!idSet.has(record.runId)) continue;
    if (!historyMatches(record, { limit: 0 })) continue;
    if (removeRunDir(runsRoot, record.runId)) deleted.push(record.runId);
  }
  if (deleted.length > 0) (deps.refreshReport ?? writeReport)();
  return deleted;
}

/**
 * 删除历史结果后清理由它生成的「一套多拍」画册：画册入口（历史卡片 / 结果区按钮）都指向源 run，
 * 源 run 删掉后画册再无入口，随历史一起删；正在跑的画册任务先取消。
 * 尽力而为：清理失败只留待保留期处理，不把已经成功的历史删除报成失败。
 */
function cascadeOotdForRuns(deps: ServerDeps, runIds: string[]): void {
  if (runIds.length === 0) return;
  const ids = new Set(runIds);
  try {
    const store = lookSetsOf(deps);
    for (const set of store.list('ootd')) {
      if (set.kind !== 'ootd' || !ids.has(set.sourceRunId)) continue;
      try {
        looksetJobsOf(deps).cancel(ownerKeyOf(deps), set.id);
      } catch {
        // 取消失败不阻止删目录。
      }
      try {
        store.remove(set.id);
      } catch {
        // 删不掉时交给保留期清理。
      }
    }
  } catch {
    // 读画册列表失败同样忽略。
  }
}

function deleteHistoryRuns(deps: ServerDeps, scope: HistoryDeleteScope): string[] {
  const deleted = deps.deleteRuns ? deps.deleteRuns(scope) : deleteLocalHistoryRuns(deps, scope);
  cascadeOotdForRuns(deps, deleted);
  return deleted;
}

/** 删除一条历史结果；URL 上的 person/from/to 只用于返回当前筛选下的计数。 */
function handleHistoryDelete(res: ServerResponse, runId: string, url: URL, deps: ServerDeps): void {
  const filter = parseHistoryQuery(url);
  const record = findRunRecord(deps, runId);
  // 与历史列表同样的可见性：只删试衣记录且不在进行中；其它 runId 一律当不存在。
  if (!record || !historyMatches(record, { limit: 0 })) throw new WebError('历史里没有这条记录', 404);
  deleteHistoryRuns(deps, { runIds: [runId] });
  const counts = historyCounts(deps, { limit: 0, person: filter.person, from: filter.from, to: filter.to });
  sendJson(res, 200, { ok: true, counts });
}

/** 单条历史结果（带派生费用）；可见性与历史列表一致，供多拍结束后刷新结果区消费。 */
function handleHistoryGet(res: ServerResponse, runId: string, deps: ServerDeps): void {
  const record = findRunRecord(deps, runId);
  if (!record || !historyMatches(record, { limit: 0 })) throw new WebError('历史里没有这条记录', 404);
  const derived = derivedCostsForRuns(deps, [runId]).get(runId);
  sendJson(res, 200, { item: historyItem(record, derived) });
}

/** 正在手动核对/修正的源记录，防止同一结果并发提交重复计费。 */
const shapeRepairLocks = new Set<string>();

/** 手动核对并修正某条试衣结果的版型：核对通过不改图，发现差异时最多修补一次并覆盖原结果。 */
async function handleShapeRepair(res: ServerResponse, runId: string, deps: ServerDeps): Promise<void> {
  if (!shapeRepairAvailable(deps.config)) {
    throw new WebError('版型核对未开启或视觉模型未配置，无法核对修正', 503);
  }
  const record = findRunRecord(deps, runId);
  if (!record || (record.kind && record.kind !== 'tryon')) {
    throw new WebError('历史里没有这条记录', 404);
  }
  if (record.status !== 'succeeded' || !record.resultFile) {
    throw new WebError('这条记录没有可修正的试衣结果', 409);
  }
  const runsRoot = deps.runsDir ?? RUNS_DIR;
  const resultPath = safeRunFile(resolve(ROOT, record.resultFile), runsRoot);
  if (!resultPath || !existsSync(resultPath)) {
    throw new WebError('结果图文件不存在', 410);
  }
  const lockKey = `${resolve(runsRoot)}:${ownerKeyOf(deps)}:${runId}`;
  if (shapeRepairLocks.has(lockKey)) {
    throw new WebError('这条结果正在核对修正，请稍候再试', 409);
  }
  shapeRepairLocks.add(lockKey);
  try {
    const outcome = await runShapeRepairAction({
      sourceRunId: runId,
      sourceRunDir: dirname(resultPath),
      sourceResultPath: resultPath,
      config: deps.config,
      ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
      ...(deps.recorder ? { recorder: deps.recorder } : {}),
      ...(deps.shapeVisionExecute ? { visionExecute: deps.shapeVisionExecute } : {}),
      ...(deps.shapeRepairExecute ? { repairExecute: deps.shapeRepairExecute } : {}),
    });
    const updatedSource: StoredRunRecord = {
      ...record,
      kind: 'tryon',
      shapeCheck: outcome.updatedSource.shapeCheck,
    };
    if (outcome.updatedSource.shapeRepair) {
      updatedSource.shapeRepair = outcome.updatedSource.shapeRepair;
    } else {
      delete updatedSource.shapeRepair;
    }
    if (deps.updateRun) {
      deps.updateRun(updatedSource);
    } else {
      const summaryPath = join(dirname(resultPath), 'summary.json');
      writeFileSync(summaryPath, `${JSON.stringify(updatedSource, null, 2)}\n`, 'utf8');
    }
    (deps.refreshReport ?? writeReport)();
    sendJson(res, 200, {
      ok: true,
      repaired: outcome.repaired,
      shapeCheck: outcome.updatedSource.shapeCheck,
      ...(outcome.updatedSource.shapeRepair ? { shapeRepair: outcome.updatedSource.shapeRepair } : {}),
      record: outcome.record,
      item: historyItem(updatedSource),
      budget: budgetOf(deps),
    });
  } finally {
    shapeRepairLocks.delete(lockKey);
  }
}

const HISTORY_BATCH_DELETE_MAX = 500;

/** 批量删除历史的请求体：{ ids: string[] }。仿衣柜批量删除：非空、去重、上限 500。 */
function parseHistoryBatchDelete(body: unknown): string[] {
  const root = asObject(body);
  const raw = root.ids;
  if (!Array.isArray(raw) || raw.length === 0) throw new WebError('请选择要删除的历史记录');
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim()) throw new WebError('历史记录 id 必须是非空字符串');
    const id = value.trim();
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > HISTORY_BATCH_DELETE_MAX) {
    throw new WebError(`一次最多删除 ${HISTORY_BATCH_DELETE_MAX} 条历史记录`);
  }
  return ids;
}

/**
 * 按 id 批量删除历史结果：删除集合只来自请求体 ids。
 * URL 上的 person/from/to 只决定返回的 counts（与单条删除一致）；不存在的、越权的、
 * 非试衣或进行中的 id 一律忽略（幂等，与衣柜批量删除一致）。
 */
async function handleHistoryBatchDelete(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ServerDeps,
): Promise<void> {
  const ids = parseHistoryBatchDelete(await readBody(req));
  const filter = parseHistoryQuery(url);
  const deletedRunIds = deleteHistoryRuns(deps, { runIds: ids });
  const counts = historyCounts(deps, { limit: 0, person: filter.person, from: filter.from, to: filter.to });
  sendJson(res, 200, { deleted: deletedRunIds.length, deletedRunIds, counts });
}

function bootstrap(deps: ServerDeps): Record<string, unknown> {
  const history = historyPage(deps, { limit: HISTORY_PAGE_SIZE });
  const wardrobe = deps.wardrobe;
  const payload: Record<string, unknown> = {
    catalog: catalogPayload(deps.assets, deps.models),
    wardrobe: wardrobePagePayload(
      wardrobe?.list() ?? [],
      { limit: WARDROBE_PAGE_SIZE },
      wardrobe?.counts() ?? { permanent: 0, temporary: 0 },
    ),
    relay: deps.currentUser && !deps.currentUser.isAdmin ? relayPublicPayload(deps) : relayPayload(deps),
    vision: visionPayload(deps),
    shapeCheck: shapeCheckPayload(deps),
    budget: budgetOf(deps),
    history: history.items,
    historyHasMore: history.hasMore,
    historyCounts: history.counts,
    poseJobs: jobsOf(deps).list(ownerKeyOf(deps)),
    photoImport: photoImportJobsOf(deps).current(ownerKeyOf(deps)),
    tryonJobs: tryonJobsOf(deps).list(ownerKeyOf(deps)),
  };
  if (deps.me) payload.me = deps.me();
  return payload;
}

/** 处理 /media/fixture/:id，只认固定目录里的资源。 */
function serveFixture(res: ServerResponse, assetId: string, assets: AssetMap): void {
  const allowed = [...WEB_PERSONS, ...WEB_GARMENTS].some((item) => item.id === assetId);
  if (!allowed) {
    sendText(res, 404, '没有这个资源');
    return;
  }
  const definition = assets[assetId];
  if (!definition) {
    sendText(res, 404, '资源未配置');
    return;
  }
  if (definition.url) {
    res.writeHead(302, { Location: definition.url });
    res.end();
    return;
  }
  if (!definition.file) {
    sendText(res, 404, '资源未配置');
    return;
  }
  sendFile(res, resolve(ROOT, definition.file), { noStore: true });
}

async function serveRunResult(res: ServerResponse, runId: string, deps: ServerDeps, url: URL): Promise<void> {
  // 优先按 runId 直查，避免受历史列表分页限制导致旧结果图取不到。
  const record = deps.getRun
    ? deps.getRun(runId)
    : (deps.listRuns?.() ?? loadRunRecords()).find((item) => item.runId === runId);
  if (!record || record.kind !== 'tryon' || !record.resultFile) {
    sendText(res, 404, '结果图不存在');
    return;
  }
  const filePath = safeRunFile(resolve(ROOT, record.resultFile), deps.runsDir ?? RUNS_DIR);
  if (!filePath) {
    sendText(res, 404, '结果图不存在');
    return;
  }
  await sendImageWithOptionalThumb(res, filePath, url, {
    download: url.searchParams.get('download') === '1',
    downloadFilename: resultDownloadFilename(record),
  });
}

/** 处理衣柜图片：只认记录里登记过的槽位，路径必须落在衣柜目录内。 */
async function serveWardrobeImage(res: ServerResponse, id: string, slot: string, deps: ServerDeps, url: URL): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  if (!isWardrobeSlot(slot)) {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const filePath = wardrobe.resolveImage(id, slot, url.searchParams.get('variant') ?? undefined);
  if (!filePath) {
    sendText(res, 404, '图片不存在');
    return;
  }
  await sendImageWithOptionalThumb(res, filePath, url);
}

function wardrobeFields(root: Record<string, unknown>): Record<string, unknown> {
  return {
    subcategory: root.subcategory,
    brand: root.brand,
    model: root.model,
    color: root.color,
    pattern: root.pattern,
    link: root.link,
    notes: root.notes,
    // 按键是否存在转发：没带 = 编辑时保留原值，null = 清空。
    ...(Object.prototype.hasOwnProperty.call(root, 'garmentAttributes')
      ? { garmentAttributes: root.garmentAttributes }
      : {}),
  };
}

function wardrobeSlotLabel(slot: WardrobeSlot): string {
  if (slot === 'front') return '正面图';
  if (slot === 'back') return '背面图';
  if (slot === 'source') return '原图';
  return `细节图 ${slot.slice('detail-'.length)}`;
}

function parseWardrobeScope(value: unknown): WardrobeScope {
  if (value === undefined || value === null) return 'permanent';
  if (typeof value !== 'string') throw new WebError('scope 只允许 permanent 或 temporary');
  const scope = value.trim();
  if (!scope) return 'permanent';
  if (!isWardrobeScope(scope)) throw new WebError('scope 只允许 permanent 或 temporary');
  return scope;
}

/** 解析衣柜导入请求：正面图必填，背面图可选，细节最多 4 张；字段与品类走 wardrobe.ts 校验。 */
function parseWardrobeImport(body: unknown): {
  input: Record<string, unknown>;
  files: { front: Buffer; back?: Buffer; details: Buffer[] };
  scope: WardrobeScope;
} {
  const root = asObject(body);
  const images = asObject(root.images);
  const dataUrl = (value: unknown, label: string): Buffer => {
    if (typeof value !== 'string' || !value) throw new WebError(`请上传${label}`);
    try {
      return decodeUploadDataUrl(value);
    } catch (error) {
      throw new WebError(`${label}：${(error as Error).message}`, error instanceof WebError ? error.status : 400);
    }
  };

  const front = dataUrl(images.front, '正面图');
  // 背面图可选：缺省、null 或空字符串都视为没传。
  const rawBack = images.back;
  const back = typeof rawBack === 'string' && rawBack ? dataUrl(rawBack, '背面图') : undefined;
  const rawDetails = images.details === undefined ? [] : images.details;
  if (!Array.isArray(rawDetails)) throw new WebError('细节图必须是数组');
  if (rawDetails.length > WARDROBE_MAX_DETAILS) {
    throw new WebError(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`);
  }
  const details = rawDetails.map((value, index) => dataUrl(value, `细节图 ${index + 1}`));

  return {
    input: wardrobeFields(root),
    files: { front, back, details },
    scope: parseWardrobeScope(root.scope),
  };
}

async function handleWardrobeImport(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  const body = await readBody(req);
  const { input, files, scope } = parseWardrobeImport(body);
  let item: WardrobeItem;
  try {
    item = await wardrobe.add(input, files, scope);
  } catch (error) {
    throw new WebError((error as Error).message);
  }
  sendJson(res, 200, { item: wardrobePayload(item), counts: wardrobe.counts() });
}

/** 解析请求体里的单张 data URL 图片；缺省或格式不对抛 400。 */
function parseDataUrlImage(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !value) throw new WebError(`请上传${label}`);
  try {
    return decodeUploadDataUrl(value);
  } catch (error) {
    throw new WebError(`${label}：${(error as Error).message}`, error instanceof WebError ? error.status : 400);
  }
}

function serializeVisionStreamEvent(event: VisionStreamEvent): Record<string, unknown> {
  if (event.type === 'start') return { type: 'start', model: event.model };
  if (event.type === 'candidate') {
    return {
      type: 'candidate',
      index: event.index,
      candidate: {
        index: event.index,
        subcategory: event.candidate.subcategory,
        category: event.candidate.category,
        color: event.candidate.color,
        garmentAttributes: event.candidate.garmentAttributes,
        ...(event.candidate.legsBare !== undefined ? { legsBare: event.candidate.legsBare } : {}),
        cropped: event.candidate.cropped,
        image: `data:image/jpeg;base64,${event.candidate.image.toString('base64')}`,
      },
    };
  }
  if (event.type === 'done') {
    return {
      type: 'done',
      warnings: event.warnings,
      action: event.action
        ? {
            ...event.action,
            ...(event.poseReference
              ? { referenceImage: `data:image/jpeg;base64,${event.poseReference.toString('base64')}` }
              : {}),
          }
        : null,
    };
  }
  return { type: 'error', error: event.error };
}

function writeNdjsonLine(res: ServerResponse, payload: Record<string, unknown>): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  const flushed = res.write(`${JSON.stringify(payload)}\n`);
  if (flushed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ok: boolean): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      resolve(ok);
    };
    const onDrain = (): void => finish(true);
    const onClose = (): void => finish(false);
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}

/** 请求带 stream:true 时，边解析边把候选作为 NDJSON 行写出。 */
async function handleWardrobePhotoParseStream(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  bytes: Buffer,
): Promise<void> {
  const parse = deps.streamWardrobePhoto ?? streamWardrobeVisionParse;
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  const iterator = parse({
    image: bytes,
    config: deps.config,
    runsDir: deps.runsDir,
    recorder: deps.recorder,
    signal: controller.signal,
  });

  let first: IteratorResult<VisionStreamEvent, void>;
  try {
    first = await iterator.next();
  } catch (error) {
    res.off('close', onClose);
    throw error;
  }
  if (first.done) {
    res.off('close', onClose);
    throw new WebError('照片解析失败，请重试', 502);
  }
  if (first.value.type === 'error') {
    res.off('close', onClose);
    throw new WebError(first.value.error, 502);
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
    ...securityHeaders(),
  });
  res.flushHeaders();
  req.socket?.setNoDelay(true);

  let finished = false;
  try {
    let ok = await writeNdjsonLine(res, serializeVisionStreamEvent(first.value));
    if (ok) {
      for (;;) {
        let next: IteratorResult<VisionStreamEvent, void>;
        try {
          next = await iterator.next();
        } catch (error) {
          await writeNdjsonLine(res, {
            type: 'error',
            error: error instanceof Error ? error.message : String(error),
          });
          finished = true;
          break;
        }
        if (next.done) {
          finished = true;
          break;
        }
        if (next.value.type === 'done' || next.value.type === 'error') finished = true;
        ok = await writeNdjsonLine(res, serializeVisionStreamEvent(next.value));
        if (!ok || finished) break;
      }
    }
    if (!finished && !res.destroyed) {
      await writeNdjsonLine(res, { type: 'error', error: '照片解析中断，请重试' });
      finished = true;
    }
  } finally {
    res.off('close', onClose);
    if (!finished) controller.abort();
    if (!res.writableEnded) res.end();
    if (!finished) void iterator.return(undefined as never).catch(() => {});
  }
}

/** 从照片解析衣柜候选单品：视觉模型识别 + 按 bbox 裁剪（单件人物照用整张原图）。 */
async function handleWardrobePhotoParse(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const root = asObject(await readBody(req));
  const bytes = parseDataUrlImage(root.image, '照片');
  if (root.stream === true) {
    await handleWardrobePhotoParseStream(req, res, deps, bytes);
    return;
  }
  const parse = deps.parseWardrobePhoto ?? runWardrobeVisionParse;
  const outcome = await parse({
    image: bytes,
    config: deps.config,
    runsDir: deps.runsDir,
    recorder: deps.recorder,
  });
  if (outcome.record.status !== 'succeeded') {
    throw new WebError(outcome.record.error ?? '照片解析失败，请重试', 502);
  }
  sendJson(res, 200, {
    candidates: outcome.candidates.map((candidate, index) => ({
      index,
      subcategory: candidate.subcategory,
      category: candidate.category,
      color: candidate.color,
      garmentAttributes: candidate.garmentAttributes,
      ...(candidate.legsBare !== undefined ? { legsBare: candidate.legsBare } : {}),
      cropped: candidate.cropped,
      image: `data:image/jpeg;base64,${candidate.image.toString('base64')}`,
    })),
    warnings: outcome.warnings,
    action: outcome.action
      ? {
          ...outcome.action,
          ...(outcome.poseReference
            ? { referenceImage: `data:image/jpeg;base64,${outcome.poseReference.toString('base64')}` }
            : {}),
        }
      : null,
  });
}

/** 用中转生图模型把一件单品还原成干净的白底商品图；可带细节图作附加参考。 */
async function handleGarmentRegenerate(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const root = asObject(await readBody(req));
  const bytes = parseDataUrlImage(root.image, '单品图');
  const subcategory = typeof root.subcategory === 'string' ? root.subcategory.trim() : '';
  if (!findSubcategory(subcategory)) throw new WebError('请选择有效的细分品类');
  const colorRaw = typeof root.color === 'string' ? root.color.trim() : '';
  const color = colorRaw.slice(0, 40);
  const patternRaw = typeof root.pattern === 'string' ? root.pattern.trim() : '';
  const pattern = patternRaw.slice(0, 60);
  const garmentAttributes = parseGarmentAttributes(root.garmentAttributes);
  const legsBare = typeof root.legsBare === 'boolean' ? root.legsBare : undefined;
  const rawDetails = root.details === undefined ? [] : root.details;
  if (!Array.isArray(rawDetails)) throw new WebError('细节图必须是数组');
  if (rawDetails.length > WARDROBE_MAX_DETAILS) {
    throw new WebError(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`);
  }
  const detailImages = rawDetails.map((value, index) => parseDataUrlImage(value, `细节图 ${index + 1}`));
  const generate = deps.generateGarmentImage ?? runGarmentImageGeneration;
  const outcome = await generate({
    image: bytes,
    ...(detailImages.length > 0 ? { detailImages } : {}),
    subcategory,
    color: color || undefined,
    ...(pattern ? { pattern } : {}),
    garmentAttributes,
    ...(legsBare !== undefined ? { legsBare } : {}),
    config: deps.config,
    runsDir: deps.runsDir,
    recorder: deps.recorder,
  });
  if (outcome.record.status !== 'succeeded' || !outcome.image) {
    throw new WebError(outcome.record.error ?? '生成单品图失败，请重试', 502);
  }
  sendJson(res, 200, { image: `data:image/jpeg;base64,${outcome.image.toString('base64')}` });
}

/** 照片导入后台任务使用的识别/单品生成/衣柜写入闭包，捕获发起请求时的作用域依赖。 */
function photoImportRunnersFor(deps: ServerDeps): PhotoImportRunners {
  const parse = deps.streamWardrobePhoto ?? streamWardrobeVisionParse;
  const generate = deps.generateGarmentImage ?? runGarmentImageGeneration;
  return {
    parse: ({ image, signal }) => parse({
      image,
      config: deps.config,
      runsDir: deps.runsDir,
      recorder: deps.recorder,
      signal,
    }),
    generateGarment: async (input: PhotoImportGarmentInput) => {
      const outcome = await generate({
        image: input.image,
        subcategory: input.subcategory,
        ...(input.color ? { color: input.color } : {}),
        ...(input.garmentAttributes ? { garmentAttributes: input.garmentAttributes } : {}),
        ...(input.legsBare !== undefined ? { legsBare: input.legsBare } : {}),
        config: deps.config,
        runsDir: deps.runsDir,
        recorder: deps.recorder,
      });
      if (outcome.record.status !== 'succeeded' || !outcome.image) {
        throw new Error(outcome.record.error ?? '生成单品图失败，请重试');
      }
      return outcome.image;
    },
    saveWardrobe: async (input: PhotoImportWardrobeInput) => {
      const wardrobe = requireWardrobe(deps);
      const item = await wardrobe.add(
        {
          subcategory: input.subcategory,
          color: input.color ?? '',
          ...(input.garmentAttributes ? { garmentAttributes: input.garmentAttributes } : {}),
        },
        { front: input.image, details: [] },
        input.scope,
      );
      return { id: item.id };
    },
  };
}

/** 开始一次照片导入：立即返回快照，识别在服务端后台继续，客户端断开不影响。 */
async function handlePhotoImportStart(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  if (!visionPayload(deps).available) {
    throw new WebError('视觉识别模型未配置，请联系管理员在“模型设置”中填写', 503);
  }
  const root = asObject(await readBody(req));
  const image = parseDataUrlImage(root.image, '照片');
  const scope = parseWardrobeScope(root.scope);
  const fileName = typeof root.fileName === 'string' ? root.fileName.trim().slice(0, 200) : '';
  const job = photoImportJobsOf(deps).start(
    ownerKeyOf(deps),
    { image, fileName, scope },
    photoImportRunnersFor(deps),
  );
  sendJson(res, 202, { job });
}

function handlePhotoImportCurrent(res: ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { job: photoImportJobsOf(deps).current(ownerKeyOf(deps)) });
}

async function handlePhotoImportCandidateUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  taskId: string,
  candidateId: string,
  deps: ServerDeps,
): Promise<void> {
  const root = asObject(await readBody(req));
  const patch: Parameters<PhotoImportRegistry['updateCandidate']>[3] = {};
  if (Object.prototype.hasOwnProperty.call(root, 'subcategory')) {
    if (typeof root.subcategory !== 'string') throw new WebError('subcategory 必须是文本');
    patch.subcategory = root.subcategory;
  }
  if (Object.prototype.hasOwnProperty.call(root, 'category')) {
    if (typeof root.category !== 'string') throw new WebError('category 必须是文本');
    patch.category = root.category;
  }
  if (Object.prototype.hasOwnProperty.call(root, 'color')) {
    if (typeof root.color !== 'string') throw new WebError('color 必须是文本');
    patch.color = root.color;
  }
  if (Object.prototype.hasOwnProperty.call(root, 'garmentAttributes')) {
    patch.garmentAttributes = root.garmentAttributes;
  }
  if (root.expectedRevision !== undefined) {
    if (typeof root.expectedRevision !== 'number' || !Number.isInteger(root.expectedRevision) || root.expectedRevision < 0) {
      throw new WebError('expectedRevision 必须是非负整数');
    }
    patch.expectedRevision = root.expectedRevision;
  }
  const job = photoImportJobsOf(deps).updateCandidate(ownerKeyOf(deps), taskId, candidateId, patch);
  sendJson(res, 200, { job });
}

function handlePhotoImportGarmentImage(
  res: ServerResponse,
  taskId: string,
  candidateId: string,
  deps: ServerDeps,
): void {
  const job = photoImportJobsOf(deps).startGarment(ownerKeyOf(deps), taskId, candidateId);
  sendJson(res, 202, { job });
}

function handlePhotoImportSave(
  res: ServerResponse,
  taskId: string,
  candidateId: string,
  deps: ServerDeps,
): void {
  const job = photoImportJobsOf(deps).saveCandidate(ownerKeyOf(deps), taskId, candidateId);
  sendJson(res, 202, { job });
}

function handlePhotoImportDismiss(res: ServerResponse, taskId: string, deps: ServerDeps): void {
  photoImportJobsOf(deps).dismiss(ownerKeyOf(deps), taskId);
  sendJson(res, 200, { ok: true });
}

function servePhotoImportAsset(
  res: ServerResponse,
  taskId: string,
  assetId: string,
  deps: ServerDeps,
): void {
  let decodedTaskId: string;
  let decodedAssetId: string;
  try {
    decodedTaskId = decodeURIComponent(taskId);
    decodedAssetId = decodeURIComponent(assetId);
  } catch {
    sendText(res, 404, '图片不存在');
    return;
  }
  const asset = photoImportJobsOf(deps).getAsset(ownerKeyOf(deps), decodedTaskId, decodedAssetId);
  if (!asset) {
    sendText(res, 404, '图片不存在');
    return;
  }
  res.writeHead(200, {
    'Content-Type': asset.contentType,
    'Content-Length': String(asset.bytes.length),
    'Cache-Control': 'private, no-store',
    ...securityHeaders(),
  });
  res.end(asset.bytes);
}

/** images 里省略=不变、null=删除、data URL=替换/新增；单品和变体编辑共用。 */
function parseWardrobeImageChanges(root: Record<string, unknown>): WardrobeImageChanges {
  const imageChanges: WardrobeImageChanges = {};
  if (root.images !== undefined) {
    if (!root.images || typeof root.images !== 'object' || Array.isArray(root.images)) {
      throw new WebError('images 必须是对象');
    }
    for (const [slot, value] of Object.entries(root.images as Record<string, unknown>)) {
      if (!isWardrobeSlot(slot)) throw new WebError(`未知的图片槽位：${slot}`);
      if (value === null) {
        if (slot === 'front') throw new WebError('正面图不能删除');
        imageChanges[slot] = null;
        continue;
      }
      if (typeof value !== 'string' || !value) {
        throw new WebError(`${wardrobeSlotLabel(slot)}必须是图片 data URL 或 null`);
      }
      try {
        imageChanges[slot] = decodeUploadDataUrl(value);
      } catch (error) {
        throw new WebError(
          `${wardrobeSlotLabel(slot)}：${(error as Error).message}`,
          error instanceof WebError ? error.status : 400,
        );
      }
    }
  }
  return imageChanges;
}

/** 解析编辑请求：元数据全量，images 里省略=不变、null=删除、data URL=替换/新增。 */
function parseWardrobeUpdate(body: unknown): { input: Record<string, unknown>; imageChanges: WardrobeImageChanges } {
  const root = asObject(body);
  return { input: wardrobeFields(root), imageChanges: parseWardrobeImageChanges(root) };
}

async function handleWardrobeUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  deps: ServerDeps,
): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  if (!wardrobe.get(id)) throw new WebError('衣柜里没有这件衣服', 404);
  const body = await readBody(req);
  const { input, imageChanges } = parseWardrobeUpdate(body);
  let item: WardrobeItem | undefined;
  try {
    item = await wardrobe.update(id, input, imageChanges);
  } catch (error) {
    throw new WebError((error as Error).message);
  }
  if (!item) throw new WebError('衣柜里没有这件衣服', 404);
  sendJson(res, 200, { item: wardrobePayload(item), counts: wardrobe.counts() });
}

function parseVariantImageUpload(root: Record<string, unknown>): WardrobeImageInput {
  const images = asObject(root.images);
  const dataUrl = (value: unknown, label: string): Buffer => {
    if (typeof value !== 'string' || !value) throw new WebError(`请上传${label}`);
    try {
      return decodeUploadDataUrl(value);
    } catch (error) {
      throw new WebError(`${label}：${(error as Error).message}`, error instanceof WebError ? error.status : 400);
    }
  };
  const front = dataUrl(images.front, '正面图');
  const rawBack = images.back;
  const back = typeof rawBack === 'string' && rawBack ? dataUrl(rawBack, '背面图') : undefined;
  const rawDetails = images.details === undefined ? [] : images.details;
  if (!Array.isArray(rawDetails)) throw new WebError('细节图必须是数组');
  if (rawDetails.length > WARDROBE_MAX_DETAILS) throw new WebError(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`);
  const details = rawDetails.map((value, index) => dataUrl(value, `细节图 ${index + 1}`));
  return { front, ...(back ? { back } : {}), details };
}

/** 新增变体只接收颜色、图案和它自己的整套图片，不接受品类、版型等共享字段。 */
async function handleWardrobeVariantAdd(
  req: IncomingMessage,
  res: ServerResponse,
  itemId: string,
  deps: ServerDeps,
): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  if (!wardrobe.get(itemId)) throw new WebError('衣柜里没有这件衣服', 404);
  const root = asObject(await readBody(req));
  const files = parseVariantImageUpload(root);
  const input = { color: root.color, pattern: root.pattern };
  let item: WardrobeItem | undefined;
  try {
    item = await wardrobe.addVariant(itemId, input, files);
  } catch (error) {
    throw new WebError((error as Error).message);
  }
  if (!item) throw new WebError('衣柜里没有这件衣服', 404);
  sendJson(res, 200, { item: wardrobePayload(item), counts: wardrobe.counts() });
}

async function handleWardrobeVariantUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  itemId: string,
  variantId: string,
  deps: ServerDeps,
): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  const item = wardrobe.get(itemId);
  if (!item) throw new WebError('衣柜里没有这件衣服', 404);
  if (!findWardrobeVariant(item, variantId)) throw new WebError('这件衣服没有这个配色', 404);
  const root = asObject(await readBody(req));
  const input = { color: root.color, pattern: root.pattern };
  let updated: WardrobeItem | undefined;
  try {
    updated = await wardrobe.updateVariant(itemId, variantId, input, parseWardrobeImageChanges(root));
  } catch (error) {
    throw new WebError((error as Error).message);
  }
  if (!updated) throw new WebError('这件衣服没有这个配色', 404);
  sendJson(res, 200, { item: wardrobePayload(updated), counts: wardrobe.counts() });
}

function handleWardrobeVariantDelete(
  res: ServerResponse,
  itemId: string,
  variantId: string,
  deps: ServerDeps,
): void {
  const wardrobe = requireWardrobe(deps);
  if (!wardrobe.get(itemId)) throw new WebError('衣柜里没有这件衣服', 404);
  let item: WardrobeItem | undefined;
  try {
    item = wardrobe.removeVariant(itemId, variantId);
  } catch (error) {
    throw new WebError((error as Error).message);
  }
  if (!item) throw new WebError('这件衣服没有这个配色', 404);
  sendJson(res, 200, { item: wardrobePayload(item), counts: wardrobe.counts() });
}

function handleWardrobePromote(res: ServerResponse, id: string, deps: ServerDeps): void {
  const wardrobe = requireWardrobe(deps);
  const item = wardrobe.promote(id);
  if (!item) throw new WebError('衣柜里没有这件衣服', 404);
  sendJson(res, 200, { item: wardrobePayload(item), counts: wardrobe.counts() });
}

const WARDROBE_BATCH_DELETE_MAX = 500;

function parseWardrobeBatchDelete(body: unknown): string[] {
  const root = asObject(body);
  const raw = root.ids;
  if (!Array.isArray(raw) || raw.length === 0) throw new WebError('请选择要删除的衣服');
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim()) throw new WebError('衣服 id 必须是非空字符串');
    const id = value.trim();
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > WARDROBE_BATCH_DELETE_MAX) {
    throw new WebError(`一次最多删除 ${WARDROBE_BATCH_DELETE_MAX} 件衣服`);
  }
  return ids;
}

async function handleWardrobeBatchDelete(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  const ids = parseWardrobeBatchDelete(await readBody(req));
  const result = wardrobe.removeMany(ids);
  sendJson(res, 200, { ...result, counts: wardrobe.counts() });
}

function handleWardrobeDelete(res: ServerResponse, id: string, deps: ServerDeps): void {
  const wardrobe = requireWardrobe(deps);
  if (!wardrobe.remove(id)) {
    throw new WebError('衣柜里没有这件衣服', 404);
  }
  sendJson(res, 200, { ok: true, counts: wardrobe.counts() });
}

/**
 * 处理模特图片：只认模特库里登记过的姿势。
 * - face-source：自定义模特（含棚拍）的原始全身照，仅供“优化面部细节”弹窗框选，仍不登记为姿势。
 * - source：自定义原图模特的原始全身照；棚拍模特走原有约定不通过该路由公开。
 * 内置模特两者都不允许。
 */
function serveModelImage(res: ServerResponse, modelId: string, poseId: string, deps: ServerDeps): void {
  const models = requireModels(deps);
  if (poseId === 'face-source' || poseId === 'source') {
    const model = models.get(modelId);
    if (!model || model.builtin || (poseId === 'source' && model.style === 'studio')) {
      sendText(res, 404, '图片不存在');
      return;
    }
    const sourceFile = models.resolveReference(modelId);
    if (!sourceFile) {
      sendText(res, 404, '图片不存在');
      return;
    }
    sendFile(res, sourceFile, { noStore: true });
    return;
  }
  const filePath = models.resolveImage(modelId, poseId);
  if (!filePath) {
    sendText(res, 404, '图片不存在');
    return;
  }
  sendFile(res, filePath, { noStore: true });
}

/** 导入模特 / 姿势照片前的强制校验：不合格 400，无法确认 502，额度/配置错误按 RunBlockedError 透传。 */
async function requireImportablePhoto(
  image: Buffer,
  deps: ServerDeps,
  options: { allowModeledFigure?: boolean } = {},
): Promise<Extract<ModelPhotoCheckResult, { status: 'passed' }>> {
  const check = deps.checkModelPhoto ?? defaultCheckModelPhoto;
  const result = await check({
    image,
    config: deps.config,
    ...(deps.recorder ? { recorder: deps.recorder } : {}),
    ...(options.allowModeledFigure ? { allowModeledFigure: true } : {}),
  });
  if (result.status === 'rejected') throw new WebError(result.message, 400);
  if (result.status === 'failed') throw new WebError(result.message, 502);
  return result;
}

async function handleModelImport(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const models = requireModels(deps);
  const root = asObject(await readBody(req));
  if (typeof root.dataUrl !== 'string' || !root.dataUrl) throw new WebError('请上传一张模特照片');
  if (root.studio !== undefined && typeof root.studio !== 'boolean') {
    throw new WebError('studio 必须是布尔值');
  }
  // 先校验字段，避免无效表单也发起付费视觉校验。
  normalizeModelName(root);
  const preservePrompt = normalizePreservePrompt(root.preservePrompt);
  const requestedGender = normalizeModelGender(root.gender);
  const bytes = decodeUploadDataUrl(root.dataUrl);

  // 一次视觉调用同时完成主体校验和头部定位；导入模特放行建模图，校验不通过不保存模特、不写文件。
  const check = await requireImportablePhoto(bytes, deps, { allowModeledFigure: true });

  // 校验通过后用同一次结果换算面部细节框；框缺失或换算失败不阻断导入，前端可手动优化。
  let faceDetailBox: [number, number, number, number] | undefined;
  try {
    if (check.headBox) {
      faceDetailBox = faceDetailBoxFromHeadBox(check.headBox, check.imageSize.width, check.imageSize.height);
    }
  } catch {
    faceDetailBox = undefined;
  }

  // 用户手动指定的性别优先；否则用本次照片校验的视觉模型识别结果。
  const gender = requestedGender ?? check.subjectGender;
  const model = await models.add({ name: root.name }, bytes, {
    style: root.studio === true ? 'studio' : 'original',
    preservePrompt,
    ...(gender ? { gender } : {}),
    ...(faceDetailBox ? { faceDetailBox } : {}),
  });
  sendJson(res, 200, { model: modelPayload(model, models), budget: budgetOf(deps) });
}

async function handleModelFaceDetailSave(
  req: IncomingMessage,
  res: ServerResponse,
  modelId: string,
  deps: ServerDeps,
): Promise<void> {
  const models = requireModels(deps);
  const root = asObject(await readBody(req));
  const saved = await models.saveSourceFaceDetail(modelId, root.box);
  sendJson(res, 200, { faceDetailReady: true, faceDetailBox: saved.box });
}

async function handleModelPatch(
  req: IncomingMessage,
  res: ServerResponse,
  modelId: string,
  deps: ServerDeps,
): Promise<void> {
  const models = requireModels(deps);
  const body = asObject(await readBody(req));
  if (!('gender' in body)) throw new WebError('请提供要修改的字段');
  const model = models.setGender(modelId, body.gender);
  sendJson(res, 200, { model: modelPayload(model, models), budget: budgetOf(deps) });
}

function handleModelDelete(res: ServerResponse, modelId: string, deps: ServerDeps): void {
  const models = requireModels(deps);
  // 先取消后台任务，避免删完模特后它还继续调用模型；正在跑的那张会失败，剩余条目标取消。
  jobsOf(deps).cancel(ownerKeyOf(deps), modelId);
  if (!models.remove(modelId)) throw new WebError('模特库里没有这个模特', 404);
  sendJson(res, 200, { ok: true });
}

/** 后台任务表：本地模式按基础 deps 复用一个；托管模式由 scopedDeps 把基础 deps 的那份传进 scoped。 */
const poseJobsCache = new WeakMap<ServerDeps, PoseJobRegistry>();

function poseJobsFor(deps: ServerDeps): PoseJobRegistry {
  let registry = poseJobsCache.get(deps);
  if (!registry) {
    registry = new PoseJobRegistry();
    poseJobsCache.set(deps, registry);
  }
  return registry;
}

function jobsOf(deps: ServerDeps): PoseJobRegistry {
  return deps.poseJobs ?? poseJobsFor(deps);
}

/** 照片导入任务表：与姿势任务表同样的复用方式。 */
const photoImportJobsCache = new WeakMap<ServerDeps, PhotoImportRegistry>();

function photoImportJobsFor(deps: ServerDeps): PhotoImportRegistry {
  let registry = photoImportJobsCache.get(deps);
  if (!registry) {
    registry = new PhotoImportRegistry();
    photoImportJobsCache.set(deps, registry);
  }
  return registry;
}

function photoImportJobsOf(deps: ServerDeps): PhotoImportRegistry {
  return deps.photoImportJobs ?? photoImportJobsFor(deps);
}

/** 试衣后台任务表：与姿势任务表同样的复用方式。 */
const tryonJobsCache = new WeakMap<ServerDeps, TryonJobRegistry>();

function tryonJobsFor(deps: ServerDeps): TryonJobRegistry {
  let registry = tryonJobsCache.get(deps);
  if (!registry) {
    registry = new TryonJobRegistry();
    tryonJobsCache.set(deps, registry);
  }
  return registry;
}

function tryonJobsOf(deps: ServerDeps): TryonJobRegistry {
  return deps.tryonJobs ?? tryonJobsFor(deps);
}

/** 搭配集存储：本地模式按 deps 复用一个默认目录的实例，首次创建时把上次残留任务标成失败。 */
const lookSetsCache = new WeakMap<ServerDeps, LookSetStore>();

function lookSetsOf(deps: ServerDeps): LookSetStore {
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
const looksetJobsCache = new WeakMap<ServerDeps, LookSetJobRegistry>();

function looksetJobsFor(deps: ServerDeps): LookSetJobRegistry {
  let registry = looksetJobsCache.get(deps);
  if (!registry) {
    registry = new LookSetJobRegistry();
    looksetJobsCache.set(deps, registry);
  }
  return registry;
}

function looksetJobsOf(deps: ServerDeps): LookSetJobRegistry {
  return deps.looksetJobs ?? looksetJobsFor(deps);
}

function findRunRecord(deps: ServerDeps, runId: string): StoredRunRecord | undefined {
  if (deps.getRun) return deps.getRun(runId);
  return (deps.listRuns?.() ?? loadRunRecords()).find((item) => item.runId === runId);
}

/** 买前试搭建议里的单件衣服：补上名称、配色和正面图地址，供前端直接展示缩略图。 */
function prebuyItemPayload(deps: ServerDeps, entry: { itemId: string; variantId: string }): Record<string, unknown> {
  const item = deps.wardrobe?.get(entry.itemId);
  if (!item) return { ...entry, missing: true };
  const variant = findWardrobeVariant(item, entry.variantId);
  const version = item.updatedAt ?? '';
  return {
    ...entry,
    name: wardrobeDisplayName(item),
    category: item.category,
    subcategory: item.subcategory,
    subcategoryName: findSubcategory(item.subcategory)?.name,
    ...(variant
      ? {
          color: variant.color,
          pattern: variant.pattern,
          variantLabel: wardrobeVariantLabel(variant, item.variants.indexOf(variant)),
        }
      : {}),
    image: variant
      ? wardrobeImageUrl(item.id, 'front', variant.id, version, true)
      : wardrobeImageUrl(item.id, 'front', undefined, version, false),
  };
}

/** 买前试搭当前关联的衣柜单品；范围与到期时间现查，被删/到期显示 missing。 */
function savedWardrobePayload(deps: ServerDeps, saved: PrebuySavedWardrobe): Record<string, unknown> {
  const item = deps.wardrobe?.get(saved.itemId);
  if (!item) return { itemId: saved.itemId, savedAt: saved.savedAt, status: 'missing' };
  return {
    itemId: saved.itemId,
    savedAt: saved.savedAt,
    status: wardrobeScopeOf(item),
    ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
  };
}

function ootdShotLabel(
  set: OotdSet,
  shot: OotdShot | { sceneId: OotdSceneId },
): { title: string; labelEn: string } {
  if (isOotdPlanSet(set)) {
    const plan = set.proposals.find((item) => item.id === (shot as OotdShot).planId);
    return {
      title: plan?.title ?? (shot as OotdShot).planId,
      labelEn: plan?.labelEn ?? (shot as OotdShot).planId.toUpperCase(),
    };
  }
  const scene = OOTD_SCENES.find((item) => item.id === (shot as { sceneId: OotdSceneId }).sceneId);
  return {
    title: scene?.label ?? String((shot as { sceneId: OotdSceneId }).sceneId),
    labelEn: scene?.labelEn ?? String((shot as { sceneId: OotdSceneId }).sceneId).toUpperCase(),
  };
}

function lookSetPayload(set: LookSet, store: LookSetStore, deps: ServerDeps): Record<string, unknown> {
  const base = {
    id: set.id,
    kind: set.kind,
    createdAt: set.createdAt,
    updatedAt: set.updatedAt,
    active: looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id),
    ...(set.job ? { job: set.job } : {}),
  };
  if (set.kind === 'ootd') {
    const shots = set.shots.map((shot) => {
      const imageUrl = shot.status === 'succeeded' && store.hasSlot(set.id, shot.slot)
        ? { url: `/media/lookset/${set.id}/${shot.slot}` }
        : {};
      const spriteMeta = shot.status === 'succeeded' && store.hasSlot(set.id, shot.slot)
        ? set.shotSprites?.[shot.slot]
        : undefined;
      const spriteSlot = shotSpriteSlot(shot.slot);
      const spriteGifSlot = shotSpriteGifSlot(shot.slot);
      const spriteUrl = spriteMeta && store.hasSlot(set.id, spriteSlot)
        ? {
            spriteUrl: `/media/lookset/${set.id}/${spriteSlot}`,
            spriteDownloadUrl: `/media/lookset/${set.id}/${spriteSlot}?download=1`,
            spriteGifUrl: `/media/lookset/${set.id}/${spriteGifSlot}`,
            spriteGifDownloadUrl: `/media/lookset/${set.id}/${spriteGifSlot}?download=1`,
            sprite: {
              cols: spriteMeta.cols,
              rows: spriteMeta.rows,
              frameMs: spriteMeta.frameMs,
              width: spriteMeta.width,
              height: spriteMeta.height,
              generatedAt: spriteMeta.generatedAt,
            },
          }
        : {};
      return { ...shot, ...ootdShotLabel(set, shot), ...imageUrl, ...spriteUrl };
    });
    const complete =
      shots.length > 0 &&
      shots.every((shot) => shot.status === 'succeeded' && store.hasSlot(set.id, shot.slot));
    const plan = isOotdPlanSet(set);
    return {
      ...base,
      mode: plan ? 'plan' : 'legacy',
      sourceRunId: set.sourceRunId,
      ...(set.personName ? { personName: set.personName } : {}),
      ...(set.imageSize ? { imageSize: set.imageSize } : {}),
      sourceUrl: `/media/lookset/${set.id}/source`,
      ...(plan
        ? {
            ...(set.planBatchId ? { planBatchId: set.planBatchId } : {}),
            proposals: set.proposals,
            ...(set.analysis ? { analysis: set.analysis } : {}),
          }
        : {}),
      shots,
      costs: {
        shotCny: relayEstimateCostCny(deps.config.relay),
        planCny: deps.config.relay.visionModel ? visionEstimateCostCny(deps.config.relay) : 0,
        spriteCny: relayEstimateCostCny(deps.config.relay),
      },
      ...(complete
        ? {
            cardUrl: `/media/lookset/${set.id}/card`,
            cardDownloadUrl: `/media/lookset/${set.id}/card?download=1`,
            cardAnimUrl: `/media/lookset/${set.id}/card-anim`,
            cardAnimDownloadUrl: `/media/lookset/${set.id}/card-anim?download=1`,
          }
        : {}),
    };
  }
  const selectedCandidateId = set.candidates?.length
    ? set.selectedCandidateId ?? set.candidates[0]!.id
    : 'candidate';
  const candidateViews = set.candidates?.length
    ? set.candidates.map((item) => ({
        id: item.id,
        selected: item.id === selectedCandidateId,
        ...item.candidate,
        ...(item.garmentAttributes ? { garmentAttributes: item.garmentAttributes } : {}),
        cropped: item.cropped,
        ...(store.hasSlot(set.id, item.id)
          ? { imageUrl: `/media/lookset/${set.id}/${item.id}` }
          : {}),
      }))
    : [
        {
          id: 'candidate',
          selected: true,
          ...set.candidate,
          cropped: false,
          ...(store.hasSlot(set.id, 'candidate')
            ? { imageUrl: `/media/lookset/${set.id}/candidate` }
            : {}),
        },
      ];
  return {
    ...base,
    candidate: set.candidate,
    selectedCandidateId,
    candidates: candidateViews,
    ...(set.modelId ? { modelId: set.modelId } : {}),
    ...(set.poseId ? { poseId: set.poseId } : {}),
    ...(set.recognition ? { recognition: set.recognition } : {}),
    ...(set.savedWardrobe ? { savedWardrobe: savedWardrobePayload(deps, set.savedWardrobe) } : {}),
    ...(set.proposalsError ? { proposalsError: set.proposalsError } : {}),
    candidateUrl: `/media/lookset/${set.id}/candidate`,
    proposals: set.proposals.map((proposal) => ({
      ...proposal,
      items: proposal.items.map((entry) => prebuyItemPayload(deps, entry)),
    })),
    looks: set.looks.map((look) => ({
      ...look,
      ...(look.status === 'succeeded' && store.hasSlot(set.id, look.slot)
        ? { url: `/media/lookset/${set.id}/${look.slot}` }
        : {}),
    })),
  };
}

/** 托管模式入队前按本次要生成的张数做额度预检；本地模式只记录不设上限。 */
function assertLookSetQuota(deps: ServerDeps, count: number): void {
  if (!deps.currentUser || !deps.budget) return;
  const estimate = count * relayEstimateCostCny(deps.config.relay);
  assertQuotaAvailable(deps.budget().reservedCny, estimate, deps.currentUser.monthlyCapCny);
}

function assertVisionQuota(deps: ServerDeps): void {
  if (!deps.currentUser || !deps.budget) return;
  const estimate = visionEstimateCostCny(deps.config.relay);
  assertQuotaAvailable(deps.budget().reservedCny, estimate, deps.currentUser.monthlyCapCny);
}

function jobStatusOf(job: LookSetJobRun): LookSetJob['status'] {
  const failed = job.items.find((item) => item.status === 'failed');
  const cancelled = job.items.some((item) => item.status === 'cancelled');
  return job.active ? 'running' : failed ? 'failed' : cancelled ? 'cancelled' : 'succeeded';
}

function jobRecordOf(job: LookSetJobRun): LookSetJob {
  const failed = job.items.find((item) => item.status === 'failed');
  return {
    id: job.id,
    operation: job.operation,
    status: jobStatusOf(job),
    startedAt: job.startedAt,
    ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
    ...(failed?.error ? { error: failed.error } : {}),
  };
}

function persistOotdPlanJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
  store.update(setId, (current) => {
    if (!isOotdPlanSet(current)) return current;
    return { ...current, job: jobRecordOf(job) };
  });
}

function persistOotdJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
  store.update(setId, (current) => {
    if (current.kind !== 'ootd') return current;
    const byKey = new Map(job.items.map((item) => [item.key, item]));
    const jobRecord = jobRecordOf(job);
    // 多拍图换了新的 runId（重新生成）时，旧的精灵动图不能再对应这张图，删掉其元数据。
    const nextSprites = { ...(current.shotSprites ?? {}) };
    const dropStaleSprite = (slot: string, previousRunId: string | undefined, item: LookSetJobRunItem): void => {
      if (!nextSprites[slot]) return;
      if (item.runId !== previousRunId) delete nextSprites[slot];
    };
    const spritesField = Object.keys(nextSprites).length > 0 ? { shotSprites: nextSprites } : { shotSprites: undefined };
    if (isOotdPlanSet(current)) {
      const shots: OotdShot[] = current.shots.map((shot) => {
        const item = byKey.get(shot.planId);
        if (!item) return shot;
        dropStaleSprite(shot.slot, shot.runId, item);
        return {
          planId: shot.planId,
          slot: shot.slot,
          status: item.status,
          ...(item.runId ? { runId: item.runId } : {}),
          ...(item.error ? { error: item.error } : {}),
        };
      });
      return { ...current, shots, ...spritesField, job: jobRecord };
    }
    const shots = current.shots.map((shot) => {
      const item = byKey.get(shot.sceneId);
      if (!item) return shot;
      dropStaleSprite(shot.slot, shot.runId, item);
      return {
        sceneId: shot.sceneId,
        slot: shot.slot,
        status: item.status,
        ...(item.runId ? { runId: item.runId } : {}),
        ...(item.error ? { error: item.error } : {}),
      };
    });
    return { ...current, shots, ...spritesField, job: jobRecord };
  });
}

/** 只更新 sprite 任务的 job（含目标 shot slot），绝不改动 shots 或已有精灵图。 */
function persistOotdSpriteJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
  store.update(setId, (current) => {
    if (current.kind !== 'ootd') return current;
    const targetSlot = job.items[0]?.key;
    return {
      ...current,
      job: { ...jobRecordOf(job), ...(targetSlot ? { slot: targetSlot } : {}) },
    };
  });
}

interface OotdJobTarget {
  key: string;
  slot: string;
  plan?: OotdPlanShot;
  scene?: OotdScene;
}

function pendingOotdScenes(set: Extract<OotdSet, { mode?: undefined }>, store: LookSetStore): OotdSceneId[] {
  return OOTD_SCENE_IDS.filter((sceneId) => {
    const shot = set.shots.find((item) => item.sceneId === sceneId);
    return !shot || shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot);
  });
}

function pendingOotdPlans(set: OotdPlanSet, store: LookSetStore): OotdJobTarget[] {
  return set.shots
    .filter((shot) => shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot))
    .map((shot) => {
      const plan = set.proposals.find((item) => item.id === shot.planId);
      if (!plan) throw new Error(`多拍方案不存在：${shot.planId}`);
      return { key: plan.id, slot: plan.slot, plan };
    });
}

/** 多拍请求里单张图的 10MB 上限（与 buildPoseStyleRequest 一致）。 */
const OOTD_IDENTITY_MAX_BYTES = 10 * 1024 * 1024;

/**
 * 多拍的身份参考图：优先用模特保存的面部细节（source-face.jpg）；
 * 没有时仅在模特原图是竖图时裁出头肩照兜底；不返回整张原图，避免把原服装/原姿势带进多拍。
 * 找不到、读失败或超限都返回 undefined，让多拍退回原来的单图流程。
 */
async function resolvePersonIdentityReference(
  deps: ServerDeps,
  personId: string | undefined,
): Promise<OotdIdentityReference | undefined> {
  const models = deps.models;
  if (!models || !personId) return undefined;
  const usable = (bytes: Buffer) => bytes.length > 0 && bytes.length <= OOTD_IDENTITY_MAX_BYTES;
  try {
    const facePath = models.resolveSourceFaceDetail(personId);
    if (facePath) {
      const bytes = readFileSync(facePath);
      if (usable(bytes)) return { bytes, mime: 'image/jpeg', source: 'face-detail' };
    }
  } catch {
    // 读不到已保存的面部细节时继续尝试原图裁切兜底。
  }
  try {
    const referencePath = models.resolveReference(personId);
    if (!referencePath) return undefined;
    const headshot = await cropIdentityHeadshot(readFileSync(referencePath));
    if (!headshot.cropped || !usable(headshot.bytes)) return undefined;
    return { bytes: headshot.bytes, mime: 'image/jpeg', source: 'headshot-crop' };
  } catch {
    return undefined;
  }
}

async function resolveOotdIdentityReference(
  deps: ServerDeps,
  set: OotdSet,
): Promise<OotdIdentityReference | undefined> {
  const personId = set.personId ?? findRunRecord(deps, set.sourceRunId)?.personId;
  return resolvePersonIdentityReference(deps, personId);
}

/**
 * 一套多拍的实际出图尺寸：旧搭配集保留创建时锁定的合法尺寸（即使管理员后来停用了该尺寸）；
 * 新建搭配集固定 2K · 2:3，缺尺寸的旧搭配集也回退到该固定值，均不受尺寸目录影响。
 */
function ootdSetImageSize(set: OotdSet): ImageSize {
  if (set.imageSize && isImageSizeInCatalog(set.imageSize, DEFAULT_IMAGE_SIZE_CATALOG)) {
    return set.imageSize;
  }
  return OOTD_IMAGE_SIZE;
}

function startOotdJob(
  deps: ServerDeps,
  store: LookSetStore,
  set: OotdSet,
  targets: OotdJobTarget[],
  identity?: OotdIdentityReference,
): LookSetJobRun {
  const imageSize = ootdSetImageSize(set);
  try {
    return looksetJobsOf(deps).start(
      ownerKeyOf(deps),
      set.id,
      'shots',
      targets.map((target) => target.key),
      async (item) => {
        const target = targets.find((entry) => entry.key === item.key);
        if (!target) throw new Error(`未知的多拍项：${item.key}`);
        const sourceBytes = readFileSync(store.slotPath(set.id, 'source'));
        try {
          const generate = deps.generateOotdShot ?? runOotdShot;
          const outcome = await generate({
            sourceRunId: set.sourceRunId,
            ...(target.plan ? { plan: target.plan } : {}),
            ...(target.scene ? { scene: target.scene } : {}),
            source: { bytes: sourceBytes, mime: 'image/jpeg' },
            ...(identity ? { identity } : {}),
            imageSize,
            config: deps.config,
            ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
            ...(deps.recorder ? { recorder: deps.recorder } : {}),
          });
          if (outcome.record.status !== 'succeeded' || !outcome.image) {
            throw new Error(outcome.record.error || '多拍生成失败');
          }
          store.writeSlot(set.id, target.slot, outcome.image);
          return { runId: outcome.record.runId };
        } catch (error) {
          // 额度不足或凭证缺失时剩余项必然也失败，直接短路，不再调用厂商。
          if (error instanceof QuotaExceededError || error instanceof RunBlockedError) {
            throw markLookSetJobFatal(error);
          }
          throw error;
        }
      },
      // 选中的几张同时请求生图，总耗时接近最慢的一张。
      { onUpdate: (job) => persistOotdJob(store, set.id, job), concurrency: targets.length },
    );
  } catch (error) {
    if (error instanceof LookSetJobConflictError) throw new WebError(error.message, 409);
    throw error;
  }
}

/** 为某一张多拍图启动精灵动图任务：1 次付费生图，成功后原子替换该槽位文件并写元数据。 */
function startOotdShotSpriteJob(
  deps: ServerDeps,
  store: LookSetStore,
  set: OotdSet,
  slot: ShotSlot,
  slotLabel: string,
  shotBytes: Buffer,
  identity?: OotdIdentityReference,
): LookSetJobRun {
  try {
    return looksetJobsOf(deps).start(
      ownerKeyOf(deps),
      set.id,
      'sprite',
      [slot],
      async () => {
        const generate = deps.generateOotdShotSprite ?? runOotdShotSprite;
        const outcome = await generate({
          sourceRunId: set.sourceRunId,
          setId: set.id,
          slot,
          slotLabel,
          shot: { bytes: shotBytes, mime: 'image/jpeg' },
          ...(identity ? { identity } : {}),
          config: deps.config,
          ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
          ...(deps.recorder ? { recorder: deps.recorder } : {}),
        });
        if (outcome.record.status !== 'succeeded' || !outcome.png) {
          throw new Error(outcome.record.error || '精灵动图生成失败');
        }
        const spriteSlot = shotSpriteSlot(slot);
        const spritePath = store.slotPath(set.id, spriteSlot);
        const tempPath = `${spritePath}.tmp-${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(tempPath, outcome.png);
        renameSync(tempPath, spritePath);
        // 精灵图已更新：清掉该槽位旧的 GIF 动图缓存，下次下载时按新图重新合成。
        rmSync(store.slotPath(set.id, shotSpriteGifSlot(slot)), { force: true });
        const meta: OotdSpriteMeta = {
          inputKey: ootdSpriteInputKey(shotBytes, identity),
          cols: outcome.record.cols,
          rows: outcome.record.rows,
          frameMs: OOTD_SPRITE_FRAME_MS,
          width: outcome.width ?? outcome.record.width ?? 0,
          height: outcome.height ?? outcome.record.height ?? 0,
          generatedAt: outcome.record.finishedAt,
          runId: outcome.record.runId,
        };
        store.update(set.id, (current) => {
          if (current.kind !== 'ootd') return current;
          return { ...current, shotSprites: { ...(current.shotSprites ?? {}), [slot]: meta } };
        });
        return { runId: outcome.record.runId };
      },
      { onUpdate: (job) => persistOotdSpriteJob(store, set.id, job), concurrency: 1 },
    );
  } catch (error) {
    if (error instanceof LookSetJobConflictError) throw new WebError(error.message, 409);
    throw error;
  }
}

/** 把一次方案分析（vision）runId 追加进 manifest 的 planRunIds，供派生费用归属；已存在时不重复。 */
function withPlanRunId(
  existing: string[] | undefined,
  runId: string | undefined,
): { planRunIds: string[] } | Record<string, never> {
  if (!runId) return {};
  return { planRunIds: [...new Set([...(existing ?? []), runId])] };
}

function appendPlanRunIds(store: LookSetStore, setId: string, runId: string | undefined): void {
  if (!runId) return;
  store.update(setId, (current) => {
    if (!isOotdPlanSet(current)) return current;
    return { ...current, ...withPlanRunId(current.planRunIds, runId) };
  });
}

function startOotdPlanJob(deps: ServerDeps, store: LookSetStore, set: OotdPlanSet): LookSetJobRun {
  try {
    return looksetJobsOf(deps).start(
      ownerKeyOf(deps),
      set.id,
      'plan',
      ['plan'],
      async () => {
        const sourceBytes = readFileSync(store.slotPath(set.id, 'source'));
        const generate = deps.generateOotdPlan ?? generateOotdPlan;
        const outcome = await generate({
          source: { bytes: sourceBytes, mime: 'image/jpeg' },
          config: deps.config,
          ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
          ...(deps.recorder ? { recorder: deps.recorder } : {}),
        });
        if (outcome.error || outcome.proposals.length !== OOTD_PLAN_COUNT) {
          // 失败尝试也产生费用：先把 runId 记进 manifest，再按失败结束任务。
          appendPlanRunIds(store, set.id, outcome.record?.runId);
          throw new Error(outcome.error || '拍摄方案生成失败');
        }
        const planBatchId = `ootdplan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        store.update(set.id, (current) => {
          if (!isOotdPlanSet(current)) return current;
          return {
            ...current,
            proposals: outcome.proposals,
            planBatchId,
            ...withPlanRunId(current.planRunIds, outcome.record?.runId),
            ...(outcome.analysis ? { analysis: outcome.analysis } : {}),
            cardKey: undefined,
          };
        });
        return { ...(outcome.record?.runId ? { runId: outcome.record.runId } : {}) };
      },
      { onUpdate: (job) => persistOotdPlanJob(store, set.id, job), concurrency: 1 },
    );
  } catch (error) {
    if (error instanceof LookSetJobConflictError) throw new WebError(error.message, 409);
    throw error;
  }
}

async function handleOotdCreate(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const body = asObject(await readBody(req));
  const sourceRunId = typeof body.sourceRunId === 'string' ? body.sourceRunId.trim() : '';
  if (!sourceRunId) throw new WebError('缺少 sourceRunId');
  const store = lookSetsOf(deps);
  const record = findRunRecord(deps, sourceRunId);
  if (!record || record.kind !== 'tryon') throw new WebError('试衣结果不存在', 404);
  if (record.status !== 'succeeded' || !record.resultFile) {
    throw new WebError('这次试衣没有可用的结果图，无法生成多拍', 410);
  }
  const resultFile = safeRunFile(resolve(ROOT, record.resultFile), deps.runsDir ?? RUNS_DIR);
  if (!resultFile || !existsSync(resultFile)) throw new WebError('结果图文件不存在', 410);

  const existing = store.findOotdBySourceRun(sourceRunId);
  if (existing) {
    sendJson(res, 200, { set: lookSetPayload(existing, store, deps), budget: budgetOf(deps) });
    return;
  }

  // 一套多拍暂时固定 2K · 2:3：忽略请求里的 imageSize、不继承源试衣尺寸、也不读取尺寸目录。
  const set = store.createOotd({
    sourceRunId,
    sourceImage: readFileSync(resultFile),
    ...(record.personName ? { personName: record.personName } : {}),
    ...(record.personId ? { personId: record.personId } : {}),
    imageSize: OOTD_IMAGE_SIZE,
  });
  sendJson(res, 200, {
    set: lookSetPayload(store.get(set.id) ?? set, store, deps),
    budget: budgetOf(deps),
  });
}

async function handleOotdPlan(
  res: ServerResponse,
  setId: string,
  deps: ServerDeps,
): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set || set.kind !== 'ootd') throw new WebError('搭配集不存在', 404);
  if (!isOotdPlanSet(set)) throw new WebError('旧版多拍不支持重新生成方案', 400);
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在处理，等它完成后再试', 409);
  }
  if (set.shots.length > 0) throw new WebError('已经开始生成图片，方案已锁定', 409);
  if (!deps.config.relay.visionModel?.trim() || !resolveVisionApiKey(deps.config.relay)) {
    throw new WebError('未配置视觉模型，无法分析穿搭生成拍摄方案');
  }
  assertVisionQuota(deps);
  startOotdPlanJob(deps, store, set);
  sendJson(res, 200, {
    set: lookSetPayload(store.get(set.id) ?? set, store, deps),
    budget: budgetOf(deps),
  });
}

async function handleOotdRetry(res: ServerResponse, setId: string, deps: ServerDeps): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set || set.kind !== 'ootd') throw new WebError('搭配集不存在', 404);
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在生成，等它完成后再试', 409);
  }
  let targets: OotdJobTarget[];
  if (isOotdPlanSet(set)) {
    if (set.shots.length === 0) throw new WebError('还没有开始生成图片', 400);
    targets = pendingOotdPlans(set, store);
  } else {
    targets = pendingOotdScenes(set, store).map((sceneId) => {
      const scene = findOotdScene(sceneId);
      if (!scene) throw new WebError(`未知的多拍场景：${sceneId}`);
      return { key: sceneId, slot: shotSlotForScene(sceneId), scene };
    });
  }
  if (targets.length === 0) {
    sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
    return;
  }
  assertOotdReady(deps.config);
  assertLookSetQuota(deps, targets.length);
  const identity = await resolveOotdIdentityReference(deps, set);
  startOotdJob(deps, store, set, targets, identity);
  sendJson(res, 200, {
    set: lookSetPayload(store.get(set.id) ?? set, store, deps),
    budget: budgetOf(deps),
  });
}

async function handleLookSetRender(
  req: IncomingMessage,
  res: ServerResponse,
  setId: string,
  deps: ServerDeps,
): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set || set.kind !== 'ootd') {
    await handlePrebuyRender(req, res, setId, deps);
    return;
  }
  if (!isOotdPlanSet(set)) throw new WebError('旧版多拍不支持重新选择方案', 400);
  const body = asObject(await readBody(req));
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在处理，等它完成后再试', 409);
  }
  if (set.shots.length > 0) throw new WebError('已经开始生成图片，方案已锁定', 409);
  if (set.proposals.length !== OOTD_PLAN_COUNT) throw new WebError('请先生成 4 个拍摄方案');
  if (!Array.isArray(body.planIds) || body.planIds.some((id) => typeof id !== 'string')) {
    throw new WebError('planIds 必须是字符串数组');
  }
  const planIds = [...new Set(body.planIds as string[])];
  if (planIds.length < OOTD_MIN_SHOTS || planIds.length > OOTD_MAX_SHOTS) {
    throw new WebError(`请选择 ${OOTD_MIN_SHOTS}–${OOTD_MAX_SHOTS} 个拍摄方案`);
  }
  const unknown = planIds.filter((id) => !set.proposals.some((proposal) => proposal.id === id));
  if (unknown.length > 0) throw new WebError(`拍摄方案不存在：${unknown.join('、')}`);
  const selected = set.proposals.filter((proposal) => planIds.includes(proposal.id));
  assertOotdReady(deps.config);
  assertLookSetQuota(deps, selected.length);
  const identity = await resolveOotdIdentityReference(deps, set);
  // 解析面部细节是异步的：写入 waiting shots 前再确认一次没有别的请求抢先启动任务，
  // 否则后面的回滚会把正在运行的 shots 清空。
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在处理，等它完成后再试', 409);
  }
  const shots: OotdShot[] = selected.map((plan) => ({
    planId: plan.id,
    slot: plan.slot,
    status: 'waiting' as const,
  }));
  const previousJob = set.job;
  store.update(set.id, (current) => {
    if (!isOotdPlanSet(current)) return current;
    return { ...current, shots, cardKey: undefined };
  });
  try {
    startOotdJob(
      deps,
      store,
      set,
      selected.map((plan) => ({ key: plan.id, slot: plan.slot, plan })),
      identity,
    );
  } catch (error) {
    store.update(set.id, (current) => {
      if (!isOotdPlanSet(current)) return current;
      return { ...current, shots: [], ...(previousJob ? { job: previousJob } : {}) };
    });
    throw error;
  }
  sendJson(res, 200, {
    set: lookSetPayload(store.get(set.id) ?? set, store, deps),
    budget: budgetOf(deps),
  });
}

/** 某张已成功的多拍图按需生成精灵动图：1 次付费生图；同 set 同时只能有一个任务。 */
async function handleOotdShotSprite(
  res: ServerResponse,
  setId: string,
  slotRaw: string,
  deps: ServerDeps,
): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set || set.kind !== 'ootd') throw new WebError('搭配集不存在', 404);
  if (!isShotSlot(slotRaw)) throw new WebError('多拍图不存在', 404);
  const slot = slotRaw;
  const shot = set.shots.find((item) => item.slot === slot);
  if (!shot) throw new WebError('多拍图不存在', 404);
  if (shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) {
    throw new WebError('请先完成这张多拍图', 409);
  }
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在处理，等它完成后再试', 409);
  }
  assertOotdSpriteReady(deps.config);
  assertLookSetQuota(deps, 1);
  const shotBytes = readFileSync(store.slotPath(set.id, shot.slot));
  const shotLabel = ootdShotLabel(set, shot).title;
  const identity = await resolveOotdIdentityReference(deps, set);
  // 解析面部细节是异步的：启动前再确认一次没有别的请求抢先启动任务。
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在处理，等它完成后再试', 409);
  }
  startOotdShotSpriteJob(deps, store, set, slot, shotLabel, shotBytes, identity);
  sendJson(res, 200, {
    set: lookSetPayload(store.get(set.id) ?? set, store, deps),
    budget: budgetOf(deps),
  });
}

function handleLookSetList(res: ServerResponse, url: URL, deps: ServerDeps): void {
  const kindRaw = (url.searchParams.get('kind') ?? '').trim();
  let kind: LookSetKind | undefined;
  if (kindRaw) {
    if (kindRaw !== 'prebuy' && kindRaw !== 'ootd') throw new WebError('kind 只允许 prebuy 或 ootd');
    kind = kindRaw;
  }
  const store = lookSetsOf(deps);
  sendJson(res, 200, {
    sets: store.list(kind).map((set) => lookSetPayload(set, store, deps)),
    budget: budgetOf(deps),
  });
}

function handleLookSetGet(res: ServerResponse, setId: string, deps: ServerDeps): void {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set) throw new WebError('搭配集不存在', 404);
  sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
}

/** 画册默认展示缩略图宽度（与页面内联预览一致）；灯箱会显式请求 1024。 */
const OOTD_CARD_DEFAULT_WIDTH = 640;

type OotdCardSlides =
  | { ok: true; source: Buffer; shots: Array<{ buffer: Buffer; label: string }>; cardKey?: string }
  | { ok: false; status: number; message: string };

/** 静态画册与动态画册共用：校验图片完整、取出原图与各张多拍图（带标签）、计算新方案的缓存签名。 */
function collectOotdCardSlides(store: LookSetStore, set: OotdSet): OotdCardSlides {
  if (!store.hasSlot(set.id, 'source')) {
    return { ok: false, status: 409, message: '原图缺失，暂时不能合成画册' };
  }
  const source = readFileSync(store.slotPath(set.id, 'source'));

  if (isOotdPlanSet(set)) {
    if (set.shots.length < OOTD_MIN_SHOTS) {
      return { ok: false, status: 409, message: '还没有选择拍摄方案' };
    }
    const shots: Array<{ buffer: Buffer; label: string }> = [];
    const keyParts: string[] = [set.planBatchId ?? ''];
    for (const shot of set.shots) {
      const plan = set.proposals.find((item) => item.id === shot.planId);
      if (!plan || shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) {
        return { ok: false, status: 409, message: '还有多拍图片没有生成，暂时不能合成画册' };
      }
      shots.push({ buffer: readFileSync(store.slotPath(set.id, shot.slot)), label: plan.labelEn });
      keyParts.push(`${shot.planId}:${shot.slot}:${shot.runId ?? ''}:${plan.labelEn}`);
    }
    return { ok: true, source, shots, cardKey: keyParts.join('|') };
  }

  const shots: Array<{ buffer: Buffer; label: string }> = [];
  for (const sceneId of OOTD_SCENE_IDS) {
    const slot = shotSlotForScene(sceneId);
    const shot = set.shots.find((item) => item.sceneId === sceneId);
    if (!shot || shot.status !== 'succeeded' || !store.hasSlot(set.id, slot)) {
      return { ok: false, status: 409, message: '还有多拍图片没有生成，暂时不能合成画册' };
    }
    const scene = OOTD_SCENES.find((item) => item.id === sceneId);
    shots.push({
      buffer: readFileSync(store.slotPath(set.id, slot)),
      label: scene?.labelEn ?? sceneId.toUpperCase(),
    });
  }
  return { ok: true, source, shots };
}

/** 画册按需合成并缓存；旧数据用旧四格模板，新数据按选中方案动态排版。 */
async function serveOotdCard(
  res: ServerResponse,
  store: LookSetStore,
  set: LookSet,
  url: URL,
): Promise<void> {
  if (set.kind !== 'ootd') {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const download = url.searchParams.get('download') === '1';
  const collected = collectOotdCardSlides(store, set);
  if (!collected.ok) {
    sendText(res, collected.status, collected.message);
    return;
  }

  if (isOotdPlanSet(set)) {
    const cardKey = collected.cardKey!;
    const cardPath = store.slotPath(set.id, 'card-plan');
    if (!existsSync(cardPath) || set.cardKey !== cardKey) {
      try {
        const png = await composeOotdPlanCard({ source: collected.source, shots: collected.shots });
        const tempPath = `${cardPath}.tmp-${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(tempPath, png);
        renameSync(tempPath, cardPath);
        store.update(set.id, (current) => {
          if (!isOotdPlanSet(current)) return current;
          return { ...current, cardKey };
        });
      } catch (error) {
        sendText(res, 500, `合成画册失败：${describeError(error)}`);
        return;
      }
    }
    await sendImageWithOptionalThumb(res, cardPath, url, {
      download,
      downloadFilename: `ootd-${set.id}.png`,
      defaultWidth: OOTD_CARD_DEFAULT_WIDTH,
    });
    return;
  }

  const [street, cafe, studio] = collected.shots;
  const cardPath = store.slotPath(set.id, 'card');
  if (!existsSync(cardPath)) {
    try {
      const png = await composeOotdCard({
        source: collected.source,
        shots: { street: street!.buffer, cafe: cafe!.buffer, studio: studio!.buffer },
      });
      store.writeSlot(set.id, 'card', png);
    } catch (error) {
      sendText(res, 500, `合成画册失败：${describeError(error)}`);
      return;
    }
  }
  await sendImageWithOptionalThumb(res, cardPath, url, {
    download,
    downloadFilename: `ootd-${set.id}.png`,
    defaultWidth: OOTD_CARD_DEFAULT_WIDTH,
  });
}

/** 动态画册：原图 + 各张多拍图的循环 WebP，纯本地合成，首次请求时生成并缓存。 */
async function serveOotdAnimation(
  res: ServerResponse,
  store: LookSetStore,
  set: LookSet,
  url: URL,
): Promise<void> {
  if (set.kind !== 'ootd') {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const download = url.searchParams.get('download') === '1';
  const collected = collectOotdCardSlides(store, set);
  if (!collected.ok) {
    sendText(res, collected.status, collected.message);
    return;
  }
  const animPath = store.slotPath(set.id, 'card-anim');
  const stalePlan = isOotdPlanSet(set) && (set.cardKey !== collected.cardKey || !existsSync(animPath));
  if (!existsSync(animPath) || stalePlan) {
    try {
      const webp = await composeOotdAnimation({
        slides: [
          { buffer: collected.source, label: 'ORIGINAL' },
          ...collected.shots.map((shot) => ({ buffer: shot.buffer, label: shot.label })),
        ],
      });
      const tempPath = `${animPath}.tmp-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tempPath, webp);
      renameSync(tempPath, animPath);
      if (isOotdPlanSet(set)) {
        const cardKey = collected.cardKey;
        store.update(set.id, (current) => {
          if (!isOotdPlanSet(current)) return current;
          return { ...current, cardKey };
        });
      }
    } catch (error) {
      sendText(res, 500, `合成动态画册失败：${describeError(error)}`);
      return;
    }
  }
  sendFile(res, animPath, {
    noStore: true,
    ...(download ? { downloadFilename: `ootd-${set.id}.webp` } : {}),
  });
}

/** 某张多拍图的精灵动图：已生成并登记元数据才提供；原图分辨率直出，不做缩略。 */
async function serveOotdShotSprite(
  res: ServerResponse,
  store: LookSetStore,
  set: LookSet,
  baseSlot: ShotSlot,
  url: URL,
): Promise<void> {
  if (set.kind !== 'ootd') {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const spriteSlot = shotSpriteSlot(baseSlot);
  const meta = set.shotSprites?.[baseSlot];
  const spritePath = store.slotPath(set.id, spriteSlot);
  if (!meta || !existsSync(spritePath)) {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const download = url.searchParams.get('download') === '1';
  sendFile(res, spritePath, {
    noStore: true,
    ...(download ? { downloadFilename: `ootd-${set.id}-${spriteSlot}.png` } : {}),
  });
}

/** 某张多拍图精灵图的循环 GIF 动图：按需把精灵图切成 6 帧合成并缓存到独立槽位。 */
async function serveOotdShotSpriteGif(
  res: ServerResponse,
  store: LookSetStore,
  set: LookSet,
  baseSlot: ShotSlot,
  url: URL,
): Promise<void> {
  if (set.kind !== 'ootd') {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const meta = set.shotSprites?.[baseSlot];
  const spritePath = store.slotPath(set.id, shotSpriteSlot(baseSlot));
  if (!meta || !existsSync(spritePath)) {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const gifSlot = shotSpriteGifSlot(baseSlot);
  const gifPath = store.slotPath(set.id, gifSlot);
  if (!existsSync(gifPath)) {
    try {
      const gif = await composeOotdSpriteGif(readFileSync(spritePath), {
        cols: meta.cols,
        rows: meta.rows,
        frameMs: meta.frameMs,
      });
      const tempPath = `${gifPath}.tmp-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tempPath, gif);
      renameSync(tempPath, gifPath);
    } catch (error) {
      sendText(res, 500, `合成灵动图动图失败：${describeError(error)}`);
      return;
    }
  }
  const download = url.searchParams.get('download') === '1';
  sendFile(res, gifPath, {
    noStore: true,
    ...(download ? { downloadFilename: `ootd-${set.id}-${baseSlot}-sprite.gif` } : {}),
  });
}

// ---------- 买前试搭：候选识别、手动修改、搭配建议 ----------

function prebuyLocked(set: Extract<LookSet, { kind: 'prebuy' }>, deps: ServerDeps): boolean {
  // 「仅试穿候选」不算正式试衣：之后仍可改条件、生成搭配建议，或再单试候选。
  return (
    set.looks.some((look) => look.proposalId !== CANDIDATE_ONLY_PROPOSAL_ID) ||
    set.job?.status === 'running' ||
    looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)
  );
}

async function handlePrebuyCreate(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const body = asObject(await readBody(req));
  const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl : '';
  if (!dataUrl) throw new WebError('请上传候选衣服图片');
  let raw: Buffer;
  try {
    raw = decodeUploadDataUrl(dataUrl);
  } catch (error) {
    throw new WebError(describeError(error), 400);
  }
  let normalized: Buffer;
  try {
    normalized = await normalizeUploadImage(raw);
  } catch (error) {
    throw new WebError(`候选衣服图片无法识别：${describeError(error)}`, 400);
  }

  const recognize = deps.recognizeCandidate ?? runCandidateRecognition;
  let outcome: CandidateRecognitionOutcome;
  try {
    outcome = await recognize({
      image: normalized,
      config: deps.config,
      ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
      ...(deps.recorder ? { recorder: deps.recorder } : {}),
    });
  } catch (error) {
    outcome = { candidates: [], error: describeError(error) };
  }
  const outcomeCandidates = Array.isArray(outcome.candidates)
    ? outcome.candidates.slice(0, MAX_PREBUY_CANDIDATES)
    : [];
  const options: PrebuyCandidateInput[] = outcomeCandidates.map((item) => {
    const rawCandidate = item.candidate;
    const found = rawCandidate.subcategory ? findSubcategory(rawCandidate.subcategory) : undefined;
    const color = typeof rawCandidate.color === 'string' ? rawCandidate.color.trim().slice(0, 40) : '';
    const pattern = typeof rawCandidate.pattern === 'string' ? rawCandidate.pattern.trim().slice(0, 40) : '';
    const candidate: CandidateGarment = found && rawCandidate.category
      ? {
          subcategory: found.id,
          category: found.category,
          ...(color ? { color } : {}),
          ...(pattern ? { pattern } : {}),
          source: 'vision',
        }
      : {
          subcategory: '',
          category: '',
          ...(color ? { color } : {}),
          ...(pattern ? { pattern } : {}),
          source: 'manual',
        };
    return {
      candidate,
      image: Buffer.isBuffer(item.image) ? item.image : normalized,
      cropped: item.cropped === true,
      ...(item.garmentAttributes ? { garmentAttributes: item.garmentAttributes } : {}),
    };
  });
  const defaultIndex = Math.max(
    0,
    options.findIndex((item) => item.candidate.category && findSubcategory(item.candidate.subcategory)),
  );
  const storedCandidates = options.length > 0
    ? options
    : [{ candidate: { subcategory: '', category: '', source: 'manual' } as CandidateGarment, image: normalized, cropped: false }];
  const store = lookSetsOf(deps);
  const created = store.createPrebuy({ candidates: storedCandidates, selectedIndex: defaultIndex });
  const recognition = outcomeCandidates.length > 0
    ? ({ status: 'succeeded' } as const)
    : {
        status: outcome.skipped ? ('skipped' as const) : ('failed' as const),
        ...(outcome.error ? { error: outcome.error } : {}),
      };
  const saved = store.update(created.id, (current) =>
    current.kind === 'prebuy' ? { ...current, recognition } : current,
  );
  sendJson(res, 200, { set: lookSetPayload(saved, store, deps), budget: budgetOf(deps) });
}

function candidateTextPatch(value: unknown, field: string): string | undefined | null {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new WebError(`${field} 必须是字符串`);
  const trimmed = value.trim().replace(/\s+/g, ' ').slice(0, 40);
  return trimmed || null;
}

async function handleLookSetPatch(
  req: IncomingMessage,
  res: ServerResponse,
  setId: string,
  deps: ServerDeps,
): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set) throw new WebError('搭配集不存在', 404);
  if (set.kind !== 'prebuy') throw new WebError('只有买前试搭支持修改候选信息', 400);
  if (prebuyLocked(set, deps)) throw new WebError('已经开始试衣，不能再修改候选衣服', 409);

  const body = asObject(await readBody(req));
  if (body.selectedCandidateId !== undefined) {
    if (body.subcategory !== undefined || body.color !== undefined || body.pattern !== undefined) {
      throw new WebError('切换候选时不能同时修改品类、颜色或图案', 400);
    }
    if (typeof body.selectedCandidateId !== 'string') {
      throw new WebError('selectedCandidateId 必须是字符串');
    }
    const requestedId = body.selectedCandidateId.trim();
    if (set.candidates?.length) {
      const currentId = set.selectedCandidateId ?? set.candidates[0]!.id;
      const target = set.candidates.find((item) => item.id === requestedId);
      if (!target) throw new WebError('请选择一个有效的候选衣服', 400);
      if (requestedId === currentId) {
        sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
        return;
      }
      if (!store.hasSlot(setId, target.id)) {
        throw new WebError('候选衣服图片不存在，请重新上传', 410);
      }
      store.copySlot(setId, 'candidate', store.slotPath(setId, target.id));
      const updated = store.update(setId, (current) => {
        if (current.kind !== 'prebuy') return current;
        const {
          proposalsError: _oldError,
          proposalsGender: _oldGender,
          savedWardrobe: _oldSaved,
          job: _oldJob,
          ...rest
        } = current;
        return {
          ...rest,
          candidate: target.candidate,
          selectedCandidateId: target.id,
          proposals: [],
          looks: [],
        };
      });
      sendJson(res, 200, { set: lookSetPayload(updated, store, deps), budget: budgetOf(deps) });
      return;
    }
    if (requestedId !== 'candidate') throw new WebError('请选择一个有效的候选衣服', 400);
    sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
    return;
  }
  let subcategory = set.candidate.subcategory;
  let category = set.candidate.category;
  let color = set.candidate.color;
  let pattern = set.candidate.pattern;
  let candidateChanged = false;

  if (body.subcategory !== undefined) {
    if (typeof body.subcategory !== 'string') throw new WebError('subcategory 必须是字符串');
    const found = findSubcategory(body.subcategory.trim());
    if (!found) throw new WebError('请选择有效的衣服品类');
    if (found.id !== set.candidate.subcategory) candidateChanged = true;
    subcategory = found.id;
    category = found.category;
  }
  const colorPatch = candidateTextPatch(body.color, 'color');
  if (colorPatch !== undefined) {
    color = colorPatch ?? undefined;
    if (color !== set.candidate.color) candidateChanged = true;
  }
  const patternPatch = candidateTextPatch(body.pattern, 'pattern');
  if (patternPatch !== undefined) {
    pattern = patternPatch ?? undefined;
    if (pattern !== set.candidate.pattern) candidateChanged = true;
  }

  let modelId = set.modelId;
  let poseId = set.poseId;
  let selectionChanged = false;
  if (body.modelId !== undefined) {
    if (typeof body.modelId !== 'string') throw new WebError('modelId 必须是字符串');
    const requested = body.modelId.trim();
    if (requested) {
      const models = requireModels(deps);
      if (!models.get(requested)) throw new WebError('请选择一个有效的模特');
      if (poseId && !models.getPose(requested, poseId)) poseId = undefined;
    }
    const nextModelId = requested || undefined;
    if (nextModelId !== modelId) selectionChanged = true;
    modelId = nextModelId;
    if (poseId !== set.poseId) selectionChanged = true;
  }
  if (body.poseId !== undefined) {
    if (typeof body.poseId !== 'string') throw new WebError('poseId 必须是字符串');
    const requested = body.poseId.trim();
    const nextPoseId = requested || undefined;
    if (requested) {
      const models = requireModels(deps);
      const owner = modelId ? models.get(modelId) : undefined;
      if (!owner || !models.getPose(owner.id, requested)) throw new WebError('这个姿势不属于所选模特');
    }
    if (nextPoseId !== poseId) selectionChanged = true;
    poseId = nextPoseId;
  }

  if (!candidateChanged && !selectionChanged) {
    sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
    return;
  }
  const nextModelGender = modelId && deps.models
    ? modelGenderOf(deps.models.get(modelId))
    : undefined;
  const nextCandidate: CandidateGarment = {
    subcategory,
    category,
    ...(color ? { color } : {}),
    ...(pattern ? { pattern } : {}),
    source: candidateChanged ? 'manual' : set.candidate.source,
    ...(candidateChanged ? {} : set.candidate.confidence !== undefined ? { confidence: set.candidate.confidence } : {}),
  };
  const updated = store.update(setId, (current) => {
    if (current.kind !== 'prebuy') return current;
    const { modelId: _oldModel, poseId: _oldPose, ...rest } = current;
    // 候选本身变了，旧搭配建议和候选结果都失效；只改模特/姿势时，建议仍有效。
    if (candidateChanged) {
      const {
        proposalsError: _oldError,
        proposalsGender: _oldGender,
        ...withoutError
      } = rest;
      const selectedId = current.selectedCandidateId ?? current.candidates?.[0]?.id;
      const nextCandidates = current.candidates?.map((item) =>
        item.id === selectedId ? { ...item, candidate: nextCandidate } : item,
      );
      return {
        ...withoutError,
        candidate: nextCandidate,
        ...(nextCandidates ? { candidates: nextCandidates } : {}),
        ...(modelId ? { modelId } : {}),
        ...(poseId ? { poseId } : {}),
        proposals: [],
        looks: [],
      };
    }
    // 换成男模特时，旧建议可能包含女款单品（原先未按性别筛选或给女模特生成），清掉后重新生成。
    // 男模特→女模特或未知性别不需要清：原建议里的单品对女模特都适用。
    const genderNeedsRegenerate =
      current.proposals.length > 0 &&
      nextModelGender === 'male' &&
      current.proposalsGender !== 'male';
    if (genderNeedsRegenerate) {
      const {
        proposalsError: _oldError,
        proposalsGender: _oldGender,
        ...withoutProposals
      } = rest;
      return {
        ...withoutProposals,
        candidate: nextCandidate,
        ...(modelId ? { modelId } : {}),
        ...(poseId ? { poseId } : {}),
        proposals: [],
        looks: [],
      };
    }
    return {
      ...rest,
      candidate: nextCandidate,
      ...(modelId ? { modelId } : {}),
      ...(poseId ? { poseId } : {}),
      looks: current.looks.filter((look) => look.proposalId !== CANDIDATE_ONLY_PROPOSAL_ID),
    };
  });
  sendJson(res, 200, { set: lookSetPayload(updated, store, deps), budget: budgetOf(deps) });
}

async function handlePrebuyProposals(res: ServerResponse, setId: string, deps: ServerDeps): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set) throw new WebError('搭配集不存在', 404);
  if (set.kind !== 'prebuy') throw new WebError('只有买前试搭支持生成搭配建议', 400);
  if (prebuyLocked(set, deps)) throw new WebError('已经开始试衣，不能再重新生成搭配建议', 409);
  if (!isCandidateReady(set.candidate)) throw new WebError('请先选择候选衣服的品类');

  const catalog = buildPrebuyCatalog(requireWardrobe(deps).list('permanent'));
  // 部分测试环境不提供模特库或尚未选模特：此时视为未知性别，不做筛选。
  const modelGender = deps.models && set.modelId
    ? modelGenderOf(deps.models.get(set.modelId))
    : undefined;
  const propose = deps.proposePrebuy ?? generatePrebuyProposals;
  let outcome: ProposalGenerationOutcome;
  try {
    outcome = await propose({
      candidate: set.candidate,
      catalog,
      ...(modelGender ? { modelGender } : {}),
      config: deps.config,
      ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
      ...(deps.recorder ? { recorder: deps.recorder } : {}),
    });
  } catch (error) {
    if (error instanceof PrebuyFeasibilityError) {
      // 记下失败原因（刷新后仍能提供「仅试穿候选」），并把更新后的 set 随 422 一起返回。
      const failed = store.update(setId, (current) => {
        if (current.kind !== 'prebuy') return current;
        return {
          ...current,
          proposalsError: {
            message: error.message,
            ...(error.missing.length > 0 ? { missing: error.missing } : {}),
          },
        };
      });
      throw new WebError(error.message, error.status, {
        missing: error.missing,
        set: lookSetPayload(failed, store, deps),
      });
    }
    throw error;
  }
  const updated = store.update(setId, (current) => {
    if (current.kind !== 'prebuy') return current;
    const { proposalsError: _old, proposalsGender: _oldGender, ...rest } = current;
    // 生成建议不改变候选条件：保留独立槽位里的候选结果，只清掉旧建议结果。
    const looks = current.looks.filter(
      (look) => look.proposalId === CANDIDATE_ONLY_PROPOSAL_ID && look.slot === CANDIDATE_LOOK_SLOT,
    );
    return {
      ...rest,
      proposals: outcome.proposals,
      looks,
      ...(modelGender ? { proposalsGender: modelGender } : {}),
    };
  });
  sendJson(res, 200, {
    set: lookSetPayload(updated, store, deps),
    ...(outcome.warning ? { warning: outcome.warning } : {}),
    budget: budgetOf(deps),
  });
}

async function handlePrebuySaveWardrobe(
  res: ServerResponse,
  setId: string,
  deps: ServerDeps,
): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set) throw new WebError('搭配集不存在', 404);
  if (set.kind !== 'prebuy') throw new WebError('只有买前试搭支持加入衣柜', 400);
  if (!isCandidateReady(set.candidate)) throw new WebError('请先选择候选衣服的品类');

  const wardrobe = requireWardrobe(deps);
  const linked = set.savedWardrobe ? wardrobe.get(set.savedWardrobe.itemId) : undefined;
  if (linked && wardrobeScopeOf(linked) === 'permanent') {
    sendJson(res, 200, {
      set: lookSetPayload(set, store, deps),
      item: wardrobePayload(linked),
      counts: wardrobe.counts(),
      created: false,
    });
    return;
  }

  const candidatePath = store.slotPath(set.id, 'candidate');
  if (!existsSync(candidatePath)) throw new WebError('候选衣服图片不存在，请重新上传', 410);

  let item: WardrobeItem | undefined;
  let created = false;
  try {
    if (linked) {
      // update 不是局部更新：把候选里没有的字段从旧条目带回，避免清掉用户后来补的信息。
      item = await wardrobe.update(
        linked.id,
        {
          subcategory: set.candidate.subcategory,
          color: set.candidate.color,
          pattern: set.candidate.pattern,
          brand: linked.brand,
          model: linked.model,
          link: linked.link,
          notes: linked.notes,
        },
        {},
      );
    }
    if (!item) {
      item = await wardrobe.add(
        {
          subcategory: set.candidate.subcategory,
          ...(set.candidate.color ? { color: set.candidate.color } : {}),
          ...(set.candidate.pattern ? { pattern: set.candidate.pattern } : {}),
        },
        { front: readFileSync(candidatePath) },
        'temporary',
      );
      created = true;
    }
  } catch (error) {
    throw new WebError((error as Error).message);
  }

  const savedAt = new Date().toISOString();
  const updated = store.update(setId, (current) =>
    current.kind === 'prebuy'
      ? { ...current, savedWardrobe: { itemId: item.id, savedAt } }
      : current,
  );
  sendJson(res, 200, {
    set: lookSetPayload(updated, store, deps),
    item: wardrobePayload(item),
    counts: wardrobe.counts(),
    created,
  });
}

// ---------- 买前试搭：批量试衣 ----------

// 新生成只会有 1 套建议；这里保留 3 个槽位以兼容旧数据里已经有三套的搭配集。
const PREBUY_LOOK_COUNT = 3;

function candidateGarmentLabel(candidate: CandidateGarment): string {
  const parts = [findSubcategory(candidate.subcategory)?.name ?? '衣服'];
  if (candidate.color) parts.push(candidate.color);
  if (candidate.pattern) parts.push(candidate.pattern);
  return `候选衣服（${parts.join(' · ')}）`;
}

function persistPrebuyJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
  store.update(setId, (current) => {
    if (current.kind !== 'prebuy') return current;
    const byProposal = new Map(job.items.map((item) => [item.key, item]));
    const looks = current.looks.map((look) => {
      const item = byProposal.get(look.proposalId);
      if (!item) return look;
      return {
        proposalId: look.proposalId,
        slot: look.slot,
        status: item.status,
        ...(item.runId ? { runId: item.runId } : {}),
        ...(item.error ? { error: item.error } : {}),
      };
    });
    const failed = job.items.find((item) => item.status === 'failed');
    const cancelled = job.items.some((item) => item.status === 'cancelled');
    const status = job.active ? 'running' : failed ? 'failed' : cancelled ? 'cancelled' : 'succeeded';
    return {
      ...current,
      looks,
      job: {
        id: job.id,
        operation: 'render',
        status,
        startedAt: job.startedAt,
        ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
        ...(failed?.error ? { error: failed.error } : {}),
      },
    };
  });
}

interface PreparedLook {
  proposalId: string;
  slot: LookSlot;
  prepared: PreparedTryon;
}

function startPrebuyRenderJob(
  deps: ServerDeps,
  store: LookSetStore,
  set: PrebuySet,
  preparedLooks: PreparedLook[],
): LookSetJobRun {
  const byProposal = new Map(preparedLooks.map((look) => [look.proposalId, look]));
  try {
    return looksetJobsOf(deps).start(
      ownerKeyOf(deps),
      set.id,
      'render',
      preparedLooks.map((look) => look.proposalId),
      async (item) => {
        const look = byProposal.get(item.key);
        if (!look) throw new Error(`未知的搭配建议：${item.key}`);
        try {
          let record: RunRecord;
          if (look.prepared.chain) {
            const executeChain = deps.executeTryonChain ?? executeTryonChain;
            record = await executeChain(look.prepared.chain, deps.config, {
              ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
              ...(deps.recorder ? { recorder: deps.recorder } : {}),
              ...(deps.allowedRoots ? { allowedRoots: deps.allowedRoots } : {}),
            });
          } else {
            const execute = deps.execute ?? runCaseChecked;
            record = await execute(look.prepared.plan!, deps.config, look.prepared.assets);
          }
          if (record.status !== 'succeeded' || !record.resultFile) {
            throw new Error(record.error || '试衣失败');
          }
          const resultFile = safeRunFile(resolve(ROOT, record.resultFile), deps.runsDir ?? RUNS_DIR);
          if (!resultFile || !existsSync(resultFile)) throw new Error('试衣结果图文件不存在');
          const jpeg = await sharp(readFileSync(resultFile)).jpeg({ quality: 92 }).toBuffer();
          store.writeSlot(set.id, look.slot, jpeg);
          (deps.refreshReport ?? writeReport)();
          return { runId: record.runId };
        } catch (error) {
          // 额度不足或凭证缺失时剩余套必然也失败，直接短路，不再调用厂商。
          if (error instanceof QuotaExceededError || error instanceof RunBlockedError) {
            throw markLookSetJobFatal(error);
          }
          throw error;
        }
      },
      // 待生成的几套同时请求生图，总耗时接近最慢的一套。
      { onUpdate: (job) => persistPrebuyJob(store, set.id, job), concurrency: preparedLooks.length },
    );
  } catch (error) {
    if (error instanceof LookSetJobConflictError) throw new WebError(error.message, 409);
    throw error;
  }
}

async function handlePrebuyRender(
  req: IncomingMessage,
  res: ServerResponse,
  setId: string,
  deps: ServerDeps,
): Promise<void> {
  const body = asObject(await readBody(req));
  if (body.candidateOnly !== undefined && typeof body.candidateOnly !== 'boolean') {
    throw new WebError('candidateOnly 必须是布尔值');
  }
  const candidateOnly = body.candidateOnly === true;
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set) throw new WebError('搭配集不存在', 404);
  if (set.kind !== 'prebuy') throw new WebError('只有买前试搭支持批量试衣', 400);
  if (looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)) {
    throw new WebError('这个搭配集正在生成，等它完成后再试', 409);
  }
  if (!isCandidateReady(set.candidate)) throw new WebError('请先选择候选衣服的品类');
  const locked = prebuyLocked(set, deps);
  if (candidateOnly) {
    if (body.proposalIds !== undefined) throw new WebError('仅试穿候选不需要 proposalIds');
  } else if (set.proposals.length === 0) {
    throw new WebError('请先生成搭配建议');
  }

  let proposalIds: string[] | undefined;
  if (body.proposalIds !== undefined) {
    if (!Array.isArray(body.proposalIds) || body.proposalIds.some((id) => typeof id !== 'string')) {
      throw new WebError('proposalIds 必须是字符串数组');
    }
    proposalIds = [...new Set(body.proposalIds as string[])];
    if (proposalIds.length === 0) throw new WebError('请至少选择一套搭配');
    const unknown = proposalIds.filter((id) => !set.proposals.some((proposal) => proposal.id === id));
    if (unknown.length > 0) throw new WebError(`搭配建议不存在：${unknown.join('、')}`);
  }
  // 「仅试穿候选」：不搭配任何衣柜单品，只把模特姿势/面部细节和候选衣服送去试衣。
  const candidateOnlyProposal: PrebuyProposal = {
    id: CANDIDATE_ONLY_PROPOSAL_ID,
    title: '仅试穿候选',
    reason: '不搭配衣柜单品，先单独试穿候选衣服。',
    source: 'candidate',
    items: [],
  };
  const selected = candidateOnly
    ? [candidateOnlyProposal]
    : set.proposals
        .slice(0, PREBUY_LOOK_COUNT)
        .filter((proposal) => !proposalIds || proposalIds.includes(proposal.id));

  const requestedModelId =
    typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined;
  let requestedPoseId: string | undefined;
  if (body.poseId !== undefined && body.poseId !== null) {
    if (typeof body.poseId !== 'string') throw new WebError('poseId 必须是字符串');
    requestedPoseId = body.poseId.trim() || undefined;
  }
  const hasRequestedPose = body.poseId !== undefined && body.poseId !== null;
  let modelId: string | undefined;
  let poseId: string | undefined;
  if (locked) {
    // 已有正式建议结果时，仅试穿候选也沿用锁定条件，不能借这次试衣改模特或姿势。
    if (requestedModelId && requestedModelId !== set.modelId) {
      throw new WebError('已经开始试衣，不能再修改模特或姿势', 409);
    }
    if (hasRequestedPose && requestedPoseId !== set.poseId) {
      throw new WebError('已经开始试衣，不能再修改模特或姿势', 409);
    }
    modelId = set.modelId;
    poseId = set.poseId;
  } else {
    modelId = requestedModelId ?? set.modelId;
    poseId = hasRequestedPose ? requestedPoseId : set.poseId;
  }
  if (!modelId) throw new WebError('请选择一个有效的模特');
  const models = requireModels(deps);
  const model = models.get(modelId);
  if (!model) throw new WebError('请选择一个有效的模特');
  if (poseId && !models.getPose(model.id, poseId)) throw new WebError('这个姿势不属于所选模特');
  const modelGender = modelGenderOf(model);

  // 已成功的套（且图片仍在）绝不重跑；只补缺失/失败的。
  const pending: Array<{ proposal: PrebuyProposal; slot: LookSlot }> = [];
  for (const proposal of selected) {
    const index = candidateOnly ? -1 : set.proposals.indexOf(proposal);
    const slot: LookSlot = candidateOnly ? CANDIDATE_LOOK_SLOT : lookSlotForIndex(index);
    const existing = set.looks.find((look) => look.proposalId === proposal.id);
    if (existing?.status === 'succeeded' && existing.slot === slot && store.hasSlot(set.id, slot)) continue;
    pending.push({ proposal, slot });
  }
  if (pending.length === 0) {
    sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
    return;
  }

  if (!candidateOnly) {
    // 入队前再次校验衣柜单品、配色、品类规则和完整度；缺失整批阻断，不预留、不调用。
    const wardrobe = requireWardrobe(deps);
    const missingItemIds = new Set<string>();
    const missingVariants: Array<{ itemId: string; variantId: string }> = [];
    const unsuitableNames: string[] = [];
    for (const { proposal } of pending) {
      for (const entry of proposal.items) {
        const item = wardrobe.get(entry.itemId);
        if (!item) {
          missingItemIds.add(entry.itemId);
          continue;
        }
        const variant = findWardrobeVariant(item, entry.variantId);
        if (!variant || variant.id !== entry.variantId) missingVariants.push(entry);
        if (!isSubcategorySuitableForGender(item.subcategory, modelGender)) {
          const label = findSubcategory(item.subcategory)?.name ?? item.subcategory;
          if (!unsuitableNames.includes(label)) unsuitableNames.push(label);
        }
      }
    }
    if (unsuitableNames.length > 0) {
      throw new WebError(
        `当前模特不适合这套搭配建议里的${unsuitableNames.join('、')}，请重新生成搭配建议`,
        400,
        { code: 'PREBUY_PROPOSALS_STALE', unsuitableCategories: unsuitableNames },
      );
    }
    if (missingItemIds.size > 0 || missingVariants.length > 0) {
      const parts: string[] = [];
      if (missingItemIds.size > 0) parts.push(`已不在衣柜里：${[...missingItemIds].join('、')}`);
      if (missingVariants.length > 0) {
        parts.push(`配色已不存在：${missingVariants.map((entry) => `${entry.itemId}/${entry.variantId}`).join('、')}`);
      }
      throw new WebError(`搭配引用的衣柜单品已失效（${parts.join('；')}），请重新生成搭配建议`, 400, {
        code: 'PREBUY_WARDROBE_MISSING',
        ...(missingItemIds.size > 0 ? { missingWardrobeIds: [...missingItemIds] } : {}),
        ...(missingVariants.length > 0 ? { missingWardrobeVariants: missingVariants } : {}),
      });
    }
    for (const { proposal } of pending) {
      const categories: Category[] = [
        set.candidate.category as Category,
        ...proposal.items.map((entry) => wardrobe.get(entry.itemId)!.category),
      ];
      let rulesOk = true;
      try {
        validateTryonCategories(categories);
      } catch {
        rulesOk = false;
      }
      if (!rulesOk || !isCompleteOutfit(set.candidate.category as Category, categories)) {
        throw new WebError('搭配建议已失效，请重新生成搭配建议', 400);
      }
    }
  }

  const candidatePath = store.slotPath(set.id, 'candidate');
  if (!existsSync(candidatePath)) throw new WebError('候选衣服图片不存在，请重新上传', 410);
  const candidateLabel = candidateGarmentLabel(set.candidate);

  const preparedLooks: PreparedLook[] = [];
  let totalEstimateCny = 0;
  for (const { proposal, slot } of pending) {
    const selection: TryonSelection = {
      personId: model.id,
      ...(poseId ? { poseId } : {}),
      garmentIds: [],
      wardrobeIds: proposal.items.map((entry) => entry.itemId),
      ...(proposal.items.length > 0
        ? { wardrobeVariants: Object.fromEntries(proposal.items.map((entry) => [entry.itemId, entry.variantId])) }
        : {}),
      upload: {
        subcategory: set.candidate.subcategory,
        preparedFile: candidatePath,
        preparedLabel: candidateLabel,
        preparedNote: '买前试搭候选衣服图',
      },
    };
    const prepared = await prepareTryonSelection(selection, deps);
    totalEstimateCny += prepared.estimateCny;
    preparedLooks.push({ proposalId: proposal.id, slot, prepared });
  }
  // 批量额度预检：所有待生成套的预估费用之和，不足时整批不开始。
  if (deps.currentUser && deps.budget) {
    assertQuotaAvailable(deps.budget().reservedCny, totalEstimateCny, deps.currentUser.monthlyCapCny);
  }

  const pendingIds = new Set(preparedLooks.map((look) => look.proposalId));
  const updated = store.update(set.id, (current) => {
    if (current.kind !== 'prebuy') return current;
    const currentProposals = current.proposals.slice(0, PREBUY_LOOK_COUNT);
    const proposalIndexes = new Map(currentProposals.map((proposal, index) => [proposal.id, index]));
    const byProposal = new Map<string, PrebuyLook>();
    for (const look of current.looks) {
      if (pendingIds.has(look.proposalId)) continue;
      if (look.proposalId === CANDIDATE_ONLY_PROPOSAL_ID) {
        // 只保留独立槽位的结果；旧版落在 look-1 的记录不保留，避免与第 1 套抢文件。
        if (look.slot === CANDIDATE_LOOK_SLOT && look.status !== 'waiting' && look.status !== 'running') {
          byProposal.set(look.proposalId, look);
        }
        continue;
      }
      const index = proposalIndexes.get(look.proposalId);
      if (index === undefined) continue;
      if (look.status === 'succeeded') {
        if (look.slot === lookSlotForIndex(index) && store.hasSlot(set.id, look.slot)) {
          byProposal.set(look.proposalId, look);
        }
      } else if (look.status === 'failed' || look.status === 'cancelled') {
        byProposal.set(look.proposalId, look);
      }
    }
    for (const look of preparedLooks) {
      byProposal.set(look.proposalId, { proposalId: look.proposalId, slot: look.slot, status: 'waiting' });
    }
    const looks = currentProposals
      .map((proposal) => byProposal.get(proposal.id))
      .filter((look): look is PrebuyLook => Boolean(look));
    const candidateLook = byProposal.get(CANDIDATE_ONLY_PROPOSAL_ID);
    if (candidateLook) looks.push(candidateLook);
    const { modelId: _oldModel, poseId: _oldPose, ...rest } = current;
    return {
      ...rest,
      candidate: current.candidate,
      modelId: model.id,
      ...(poseId ? { poseId } : {}),
      looks,
    };
  });

  startPrebuyRenderJob(deps, store, updated as PrebuySet, preparedLooks);
  sendJson(res, 200, {
    set: lookSetPayload(store.get(set.id) ?? updated, store, deps),
    budget: budgetOf(deps),
  });
}

async function serveLookSetMedia(
  res: ServerResponse,
  setId: string,
  slot: string,
  deps: ServerDeps,
  url: URL,
): Promise<void> {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set || !lookSetSlotFile(slot)) {
    sendText(res, 404, '没有这个图片');
    return;
  }
  if (isPrebuyCandidateId(slot) && set.kind !== 'prebuy') {
    sendText(res, 404, '没有这个图片');
    return;
  }
  const spriteGifBase = shotSlotOfSpriteGifSlot(slot);
  if (spriteGifBase) {
    await serveOotdShotSpriteGif(res, store, set, spriteGifBase, url);
    return;
  }
  const spriteBase = shotSlotOfSpriteSlot(slot);
  if (spriteBase) {
    await serveOotdShotSprite(res, store, set, spriteBase, url);
    return;
  }
  if (slot === 'card') {
    await serveOotdCard(res, store, set, url);
    return;
  }
  if (slot === 'card-anim') {
    await serveOotdAnimation(res, store, set, url);
    return;
  }
  if (!store.hasSlot(setId, slot)) {
    sendText(res, 404, '图片不存在');
    return;
  }
  await sendImageWithOptionalThumb(
    res,
    store.slotPath(setId, slot),
    url,
    slot === 'card-plan' ? { defaultWidth: OOTD_CARD_DEFAULT_WIDTH } : {},
  );
}

/** 任务按 owner 隔离：托管模式每个用户一份，本地模式共用 local。 */
function ownerKeyOf(deps: ServerDeps): string {
  return deps.currentUser ? `user:${deps.currentUser.id}` : 'local';
}

/** 校验单个预设：存在、studio 限制、未生成过（已生成返回 409）。 */
function resolvePosePreset(models: ModelStore, model: ModelProfile, modelId: string, presetId: string): PosePreset {
  const found = findPosePreset(presetId);
  if (!found) throw new WebError('请选择有效的姿势预设');
  if (found.studioOnly && model.style !== 'studio') {
    throw new WebError('这个姿势只适用于勾选“生成棚拍套图”的模特');
  }
  if (models.hasPreset(modelId, presetId)) {
    throw new WebError('这个姿势已经生成过了，删掉旧图后可以重新生成', 409);
  }
  return found;
}

function resolveCustomPose(raw: string, label?: string): PosePreset {
  try {
    return makeCustomPosePreset(raw, label);
  } catch (error) {
    throw new WebError(error instanceof Error ? error.message : '自定义动作描述无效');
  }
}

/** 解码并规范化自定义姿势的照片参考图（data URL）；只有自定义动作可以使用。 */
async function decodePoseReference(value: unknown): Promise<Buffer | undefined> {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new WebError('姿势参考图格式不正确');
  let bytes: Buffer;
  try {
    bytes = decodeUploadDataUrl(value);
  } catch (error) {
    throw new WebError(`姿势参考图：${error instanceof Error ? error.message : '格式不正确'}`, 400);
  }
  try {
    return await normalizeUploadImage(bytes);
  } catch (error) {
    throw new WebError(`姿势参考图：${error instanceof Error ? error.message : '无法识别'}`, 400);
  }
}

interface GeneratedPose {
  pose: ModelPose;
  record: PoseRunRecord;
}

/** 生成一张姿势并写入模特库；同步接口和后台任务共用，失败抛中文错误。 */
async function generatePoseForPreset(
  deps: ServerDeps,
  model: ModelProfile,
  preset: PosePreset,
  poseReference?: Buffer,
): Promise<GeneratedPose> {
  const models = requireModels(deps);
  // 棚拍模特保存后还没有任何姿势，生成依据始终是私有原图，不是某个可见姿势。
  const sourcePath = models.resolveReference(model.id);
  if (!sourcePath) throw new WebError('原始全身照不存在，无法生成姿势');
  const source = readFileSync(sourcePath);

  // 付费前先做凭证检查；真实生成函数内部还会再检查一次。
  assertPoseReady(deps.config);
  const generate = deps.generatePose ?? ((input) => runPoseGeneration({
    modelId: input.modelId,
    preset: input.preset,
    source: { bytes: input.source, mime: 'image/jpeg' },
    style: input.style,
    preservePrompt: input.preservePrompt,
    config: input.config,
    ...(input.poseReference ? { poseReference: { bytes: input.poseReference, mime: 'image/jpeg' } } : {}),
  }));
  const outcome = await generate({
    modelId: model.id,
    preset,
    source,
    style: model.style,
    preservePrompt: model.preservePrompt,
    config: deps.config,
    ...(poseReference ? { poseReference } : {}),
  });
  if (outcome.record.status !== 'succeeded' || !outcome.image) {
    throw new WebError(`生成失败：${outcome.record.error ?? '没有返回图片'}`, 502);
  }

  const pose = preset.custom
    ? models.addCustomPose(model.id, preset, outcome.image, preset.prompt)
    : models.addGeneratedPose(model.id, preset.id, outcome.image);
  return { pose, record: outcome.record };
}

async function handlePoseGenerate(
  req: IncomingMessage,
  res: ServerResponse,
  modelId: string,
  deps: ServerDeps,
): Promise<void> {
  const models = requireModels(deps);
  const model = models.get(modelId);
  if (!model) throw new WebError('模特库里没有这个模特', 404);
  if (model.builtin) throw new WebError('内置模特的姿势由命令行生成候选后登记，不能在本机直接生成', 409);

  const root = asObject(await readBody(req));
  const presetId = typeof root.presetId === 'string' ? root.presetId.trim() : '';
  const customRaw = typeof root.customPrompt === 'string' ? root.customPrompt : '';
  const customLabel = typeof root.customLabel === 'string' ? root.customLabel : undefined;
  const hasPoseReference = root.poseReference !== undefined && root.poseReference !== null;
  if (presetId && customRaw.trim()) {
    throw new WebError('预设和自定义动作只能二选一');
  }

  let preset: PosePreset;
  let poseReference: Buffer | undefined;
  if (presetId) {
    if (hasPoseReference) throw new WebError('只有自定义动作可以使用姿势参考图');
    preset = resolvePosePreset(models, model, modelId, presetId);
  } else if (customRaw.trim()) {
    preset = resolveCustomPose(customRaw, customLabel);
    poseReference = await decodePoseReference(root.poseReference);
    // 自定义动作允许重复生成，不做去重。
  } else {
    if (hasPoseReference) throw new WebError('只有自定义动作可以使用姿势参考图');
    throw new WebError('请选择姿势预设或填写自定义动作');
  }

  const outcome = await generatePoseForPreset(deps, model, preset, poseReference);
  const updated = models.get(modelId);
  sendJson(res, 200, {
    pose: posePayload(modelId, outcome.pose),
    sourcePoseId: updated?.sourcePoseId ?? '',
    record: outcome.record,
    budget: budgetOf(deps),
  });
}

/**
 * 直接导入一张用户照片作为姿势：先调用视觉模型校验主体人物完整全身入镜，通过后才写入。
 * 校验是一次付费视觉调用，会记账并受月度额度约束；失败不写文件、不占导入配额。
 */
async function handlePoseImport(
  req: IncomingMessage,
  res: ServerResponse,
  modelId: string,
  deps: ServerDeps,
): Promise<void> {
  const models = requireModels(deps);
  const model = models.get(modelId);
  if (!model) throw new WebError('模特库里没有这个模特', 404);
  if (model.builtin) throw new WebError('内置模特的姿势不能在本机修改', 409);

  const root = asObject(await readBody(req));
  if (typeof root.dataUrl !== 'string' || !root.dataUrl) throw new WebError('请选择一张照片');
  const bytes = decodeUploadDataUrl(root.dataUrl);
  // 付费校验前先检查导入数量上限，超限时不调用视觉模型。
  assertImportedQuota(model);
  await requireImportablePhoto(bytes, deps);
  const pose = await models.addImportedPose(modelId, bytes);
  sendJson(res, 200, {
    pose: posePayload(modelId, pose),
    sourcePoseId: models.get(modelId)?.sourcePoseId ?? '',
    budget: budgetOf(deps),
  });
}

/**
 * 启动后台姿势生成任务：校验后立即返回，服务端按顺序逐张生成并写进模特库。
 * 同一模特已有进行中的任务时返回 409。
 */
async function handlePoseJobStart(
  req: IncomingMessage,
  res: ServerResponse,
  modelId: string,
  deps: ServerDeps,
): Promise<void> {
  const models = requireModels(deps);
  const model = models.get(modelId);
  if (!model) throw new WebError('模特库里没有这个模特', 404);
  if (model.builtin) throw new WebError('内置模特的姿势由命令行生成候选后登记，不能在本机直接生成', 409);

  const root = asObject(await readBody(req));
  const customRaw = typeof root.customPrompt === 'string' ? root.customPrompt : '';
  const customLabel = typeof root.customLabel === 'string' ? root.customLabel : undefined;
  const hasPoseReference = root.poseReference !== undefined && root.poseReference !== null;
  let presetIds: string[] = [];
  if (root.presetIds !== undefined) {
    if (!Array.isArray(root.presetIds)) throw new WebError('presetIds 必须是数组');
    for (const value of root.presetIds) {
      if (typeof value !== 'string') throw new WebError('presetIds 必须是字符串数组');
      const trimmed = value.trim();
      if (trimmed) presetIds.push(trimmed);
    }
    presetIds = [...new Set(presetIds)];
  }
  if (presetIds.length > 0 && customRaw.trim()) throw new WebError('预设和自定义动作只能二选一');

  const specs: PoseJobItemSpec[] = [];
  let poseReference: Buffer | undefined;
  if (presetIds.length > 0) {
    if (hasPoseReference) throw new WebError('只有自定义动作可以使用姿势参考图');
    for (const presetId of presetIds) {
      const preset = resolvePosePreset(models, model, modelId, presetId);
      specs.push({ presetId: preset.id, label: preset.name });
    }
  } else if (customRaw.trim()) {
    const preset = resolveCustomPose(customRaw, customLabel);
    poseReference = await decodePoseReference(root.poseReference);
    specs.push({
      presetId: preset.id,
      label: preset.name,
      customPrompt: preset.prompt,
      ...(preset.customLabel ? { customLabel: preset.customLabel } : {}),
      ...(poseReference ? { poseReference } : {}),
    });
  } else {
    if (hasPoseReference) throw new WebError('只有自定义动作可以使用姿势参考图');
    throw new WebError('请选择姿势预设或填写自定义动作');
  }

  const sourcePath = models.resolveReference(modelId);
  if (!sourcePath) throw new WebError('原始全身照不存在，无法生成姿势');
  assertPoseReady(deps.config);

  let job;
  try {
    job = jobsOf(deps).start(ownerKeyOf(deps), modelId, specs, async (item) => {
      const current = models.get(modelId);
      if (!current) throw new Error('模特已被删除');
      const preset = item.customPrompt
        ? makeCustomPosePreset(item.customPrompt, item.customLabel)
        : findPosePreset(item.presetId)!;
      try {
        const generated = await generatePoseForPreset(deps, current, preset, item.poseReference);
        return {
          pose: posePayload(modelId, generated.pose),
          sourcePoseId: models.get(modelId)?.sourcePoseId ?? '',
        };
      } catch (error) {
        // 额度不足之类后续条目也必然失败，标成致命让任务直接结束剩余条目。
        if (error instanceof QuotaExceededError || (error instanceof RunBlockedError && error.status === 403)) {
          throw markPoseJobFatal(error instanceof Error ? error : new Error(String(error)));
        }
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof PoseJobConflictError) throw new WebError(error.message, 409);
    throw error;
  }
  sendJson(res, 200, { job, budget: budgetOf(deps) });
}

function handlePoseJobList(res: ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { jobs: jobsOf(deps).list(ownerKeyOf(deps)), budget: budgetOf(deps) });
}

function handlePoseDelete(res: ServerResponse, modelId: string, poseId: string, deps: ServerDeps): void {
  const models = requireModels(deps);
  if (!models.removePose(modelId, poseId)) throw new WebError('找不到这个姿势', 404);
  sendJson(res, 200, { ok: true, sourcePoseId: models.get(modelId)?.sourcePoseId ?? '' });
}

function productImportOwner(deps: ServerDeps): string {
  return deps.currentUser ? `user:${deps.currentUser.id}` : 'local';
}

function requireProductImports(deps: ServerDeps): ProductImportServiceLike {
  if (!deps.productImports) {
    throw new ProductImportError('IMPORT_DISABLED', 503, '链接解析暂未开启，请手动上传图片。', {
      fallback: 'manual',
    });
  }
  return deps.productImports;
}

async function handleProductImport(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const service = requireProductImports(deps);
  const body = asObject(await readBody(req));
  const text = typeof body.text === 'string' ? body.text : '';
  const result = await service.importText(productImportOwner(deps), text);
  sendJson(res, 200, result);
}

function handleProductImportImage(
  res: ServerResponse,
  importId: string,
  imageId: string,
  size: string | null,
  deps: ServerDeps,
): void {
  const service = requireProductImports(deps);
  const bytes = service.getImage(productImportOwner(deps), importId, imageId, size ?? undefined);
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Content-Length': String(bytes.length),
    'Cache-Control': 'private, max-age=1800',
    ...securityHeaders(),
  });
  res.end(bytes);
}

interface PreparedTryon {
  plan?: CasePlan;
  chain?: TryonChainPlan;
  assets: AssetMap;
  /** 本次试衣（含多步链）的预估费用；批量预检时汇总用。 */
  estimateCny: number;
}

/** 把已经校验好的选择准备成可执行用例（落盘上传图、生成用例、检查凭证），不做额度预检。 */
async function prepareTryonSelection(selection: TryonSelection, deps: ServerDeps): Promise<PreparedTryon> {
  const sizeCatalog = imageSizeCatalogOf(deps.config.relay);
  if (selection.imageSize && !isImageSizeInCatalog(selection.imageSize, sizeCatalog)) {
    throw new WebError('所选出图尺寸已不在可选范围内，请重新选择', 400);
  }
  const imageSize = resolveImageSize(selection.imageSize, sizeCatalog);
  const built = await buildTryonCase(
    selection,
    deps.assets,
    deps.wardrobe,
    deps.models,
    deps.uploadsDir ?? UPLOADS_DIR,
    deps.productImports || undefined,
    productImportOwner(deps),
    imageSize,
  );

  const chain = planTryonChain(built.testCase, built.assets, deps.config, { allowedRoots: deps.allowedRoots });
  const errors = chain.stages.flatMap((stage) => stage.plan.errors);
  if (errors.length > 0) {
    throw new WebError(`用例未就绪：${errors.join('；')}`);
  }
  checkRunPrerequisites(chain.stages.map((stage) => stage.plan), deps.config, built.assets);
  if (chain.split) return { chain, assets: built.assets, estimateCny: chain.totalEstimatedCostCny };
  return { plan: chain.stages[0]!.plan, assets: built.assets, estimateCny: chain.totalEstimatedCostCny };
}

/**
 * 试衣前的同步准备：校验选择、把上传图/商品链接图落盘、生成用例、检查凭证，并做月度额度预检。
 * 都在入队前完成，所以商品链接临时图 30 分钟过期不影响后台执行。
 */
async function prepareTryon(req: IncomingMessage, deps: ServerDeps): Promise<PreparedTryon> {
  const body = await readBody(req);
  const selection = parseTryonSelection(body, deps.wardrobe, deps.models);
  const prepared = await prepareTryonSelection(selection, deps);
  // 托管模式入队前按总预估额度预检；多步按全部步骤之和判断，后台 reserve 还会再查一次。
  if (deps.currentUser && deps.budget) {
    assertQuotaAvailable(
      deps.budget().reservedCny,
      prepared.estimateCny,
      deps.currentUser.monthlyCapCny,
    );
  }
  return prepared;
}

/** 把准备好的试衣入队到后台执行；同一用户已有进行中的任务时转成 409。 */
function startTryonJob(deps: ServerDeps, prepared: PreparedTryon): TryonJob {
  try {
    return tryonJobsOf(deps).start(ownerKeyOf(deps), async (reportProgress) => {
      let record: RunRecord;
      if (prepared.chain) {
        const executeChain = deps.executeTryonChain ?? executeTryonChain;
        record = await executeChain(prepared.chain, deps.config, {
          ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
          ...(deps.recorder ? { recorder: deps.recorder } : {}),
          ...(deps.allowedRoots ? { allowedRoots: deps.allowedRoots } : {}),
          onProgress: reportProgress,
        });
      } else {
        const execute = deps.execute ?? runCaseChecked;
        record = await execute(prepared.plan!, deps.config, prepared.assets);
      }
      (deps.refreshReport ?? writeReport)();
      return {
        record,
        resultUrl: record.resultFile ? `/media/run/${encodeURIComponent(record.runId)}/result` : undefined,
        downloadUrl: record.resultFile ? `/media/run/${encodeURIComponent(record.runId)}/result?download=1` : undefined,
      };
    });
  } catch (error) {
    if (error instanceof TryonJobConflictError) throw new WebError(error.message, 409);
    throw error;
  }
}

/** 后台试衣：准备完成后立即返回任务快照，生成在服务端继续，刷新页面不会中断。 */
async function handleTryonJobStart(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const prepared = await prepareTryon(req, deps);
  const job = startTryonJob(deps, prepared);
  sendJson(res, 200, { job, budget: budgetOf(deps) });
}

function handleTryonJobList(res: ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { jobs: tryonJobsOf(deps).list(ownerKeyOf(deps)), budget: budgetOf(deps) });
}

/** 旧的同步试衣接口：内部同样走后台任务，只是等任务结束后按原结构返回（兼容旧客户端与测试）。 */
async function handleTryon(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const prepared = await prepareTryon(req, deps);
  const job = startTryonJob(deps, prepared);
  let result: TryonJobResult;
  try {
    result = await tryonJobsOf(deps).wait(ownerKeyOf(deps), job.id);
  } catch (error) {
    if (error instanceof TryonJobNotFoundError) throw new WebError(error.message, 404);
    throw error;
  }
  sendJson(res, 200, { ...result, budget: budgetOf(deps) });
}

function parseVersionPatch(raw: unknown): RelaySettingsPatch['version'] {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new WebError('version 必须是 flare、sunburst、standard、highspeed 或 auto');
  const value = raw.trim();
  if (value === '' || value === 'auto') return '';
  if (value === 'flare' || value === 'sunburst' || value === 'standard' || value === 'highspeed') return value;
  throw new WebError('version 只允许 flare、sunburst、standard、highspeed 或 auto');
}

function parseProtocolPatch(raw: unknown): RelaySettingsPatch['protocol'] {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new WebError('protocol 必须是 media、gemini、openai-images、openai-images-sync 或 auto');
  const value = raw.trim();
  if (value === '' || value === 'auto') return '';
  if (isRelayProtocol(value)) return value;
  throw new WebError('protocol 只允许 media、gemini、openai-images、openai-images-sync 或 auto');
}

function parseVisionProtocolPatch(raw: unknown): RelaySettingsPatch['visionProtocol'] {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new WebError('visionProtocol 必须是 openai-chat、gemini 或 auto');
  const value = raw.trim();
  if (value === '' || value === 'auto') return '';
  if (isVisionProtocol(value)) return value;
  throw new WebError('visionProtocol 只允许 openai-chat、gemini 或 auto');
}

function parseVisionModelsPatch(raw: unknown): RelaySettingsPatch['visionModels'] {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw)) throw new WebError('visionModels 必须是数组或 null');
  for (const item of raw) {
    if (typeof item === 'string') continue;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new WebError('visionModels 每项必须是模型名或 { model, protocol } 对象');
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.model !== 'string') throw new WebError('visionModels 每项的 model 必须是文本');
    if (entry.protocol !== undefined && typeof entry.protocol !== 'string') {
      throw new WebError('visionModels 每项的 protocol 必须是 openai-chat 或 gemini');
    }
  }
  // 规范化（空项、空白、超长、超条数、协议值）在 store.update 里统一做，失败抛 RelaySettingsError。
  return raw as NonNullable<RelaySettingsPatch['visionModels']>;
}

const RELAY_PROFILES_PATH = '/api/settings/relay/profiles';

function readRelayApiKeyInput(root: Record<string, unknown>): string | undefined {
  if (root.apiKey === undefined) return undefined;
  if (typeof root.apiKey !== 'string') throw new WebError('apiKey 必须是文本');
  return normalizeApiKey(root.apiKey) || undefined;
}

function readRelayVisionApiKeyInput(root: Record<string, unknown>): string | undefined {
  if (root.visionApiKey === undefined) return undefined;
  if (typeof root.visionApiKey !== 'string') throw new WebError('visionApiKey 必须是文本');
  return normalizeApiKey(root.visionApiKey) || undefined;
}

function readVisionApiKeyProfileRef(root: Record<string, unknown>): string | undefined {
  if (root.visionApiKeyFromProfileId === undefined) return undefined;
  if (typeof root.visionApiKeyFromProfileId !== 'string') {
    throw new WebError('visionApiKeyFromProfileId 必须是文本');
  }
  const id = root.visionApiKeyFromProfileId.trim();
  return id || undefined;
}

function readClearVisionApiKey(root: Record<string, unknown>): boolean {
  if (root.clearVisionApiKey === undefined) return false;
  if (typeof root.clearVisionApiKey !== 'boolean') {
    throw new WebError('clearVisionApiKey 必须是布尔值');
  }
  return root.clearVisionApiKey;
}

type VisionKeyCommand =
  | { kind: 'keep' }
  | { kind: 'set'; apiKey: string }
  | { kind: 'clear' }
  | { kind: 'profile'; profileId: string };

/** 解析保存请求里的视觉 Key 指令；设置、清除、引用配置三者互斥。 */
function parseVisionKeyCommand(root: Record<string, unknown>): VisionKeyCommand {
  const entered = readRelayVisionApiKeyInput(root);
  const clear = readClearVisionApiKey(root);
  const profileId = readVisionApiKeyProfileRef(root);
  const count = Number(Boolean(entered)) + Number(clear) + Number(Boolean(profileId));
  if (count > 1) {
    throw new WebError('visionApiKey、clearVisionApiKey 和 visionApiKeyFromProfileId 只能提供一个');
  }
  if (entered) return { kind: 'set', apiKey: entered };
  if (clear) return { kind: 'clear' };
  if (profileId) return { kind: 'profile', profileId };
  return { kind: 'keep' };
}

function findVisionKeySource(
  profiles: readonly RelayProfileRecord[],
  profileId: string,
): RelayProfileRecord {
  const source = profiles.find((item) => item.id === profileId);
  if (!source) throw new WebError('读取的配置已不存在，请重新读取', 400);
  return source;
}

/** 保存当前生效设置时解析视觉 Key：引用配置时精确复制其专用 Key，没有则清除。 */
function resolveVisionKeyForSettings(
  command: Extract<VisionKeyCommand, { kind: 'profile' }>,
  profiles: readonly RelayProfileRecord[],
): { kind: 'set'; apiKey: string } | { kind: 'clear' } {
  const source = findVisionKeySource(profiles, command.profileId);
  return source.visionApiKey
    ? { kind: 'set', apiKey: source.visionApiKey }
    : { kind: 'clear' };
}

/** 保存配置快照时解析视觉 Key：未下指令则复制当前生效的专用 Key。 */
function resolveVisionKeyForProfile(
  command: VisionKeyCommand,
  profiles: readonly RelayProfileRecord[],
  activeVisionApiKey: string | undefined,
): string | undefined {
  if (command.kind === 'set') return command.apiKey;
  if (command.kind === 'clear') return undefined;
  if (command.kind === 'profile') {
    return findVisionKeySource(profiles, command.profileId).visionApiKey;
  }
  return activeVisionApiKey || undefined;
}

function readApiKeyProfileRef(root: Record<string, unknown>): string | undefined {
  if (root.apiKeyFromProfileId === undefined) return undefined;
  if (typeof root.apiKeyFromProfileId !== 'string') {
    throw new WebError('apiKeyFromProfileId 必须是文本');
  }
  const id = root.apiKeyFromProfileId.trim();
  return id || undefined;
}

/** 配置保存时的 Key 来源：表单新输入 → 当前读取的配置 → 当前生效 Key。 */
function resolveRelayProfileApiKey(
  root: Record<string, unknown>,
  profiles: readonly RelayProfileRecord[],
  activeApiKey: string | undefined,
): string | undefined {
  const entered = readRelayApiKeyInput(root);
  if (entered) return entered;
  const sourceId = readApiKeyProfileRef(root);
  if (sourceId) {
    const source = profiles.find((item) => item.id === sourceId);
    if (!source) throw new WebError('读取的配置已不存在，请重新读取', 400);
    if (source.apiKey) return source.apiKey;
  }
  return activeApiKey || undefined;
}

function handleRelayProfileList(res: ServerResponse, deps: ServerDeps): void {
  const profiles = requireRelayProfiles(deps).load();
  sendJson(res, 200, { profiles: profiles.map(relayProfilePayload) });
}

function handleRelayProfileGet(res: ServerResponse, id: string, deps: ServerDeps): void {
  const profile = requireRelayProfiles(deps).load().find((item) => item.id === id);
  if (!profile) throw new RelayProfileNotFoundError();
  sendJson(res, 200, { profile: relayProfilePayload(profile) });
}

async function handleRelayProfileCreate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
): Promise<void> {
  const store = requireRelayProfiles(deps);
  const root = asObject(await readBody(req));
  const profiles = store.load();
  const input = parseRelayProfileInput(root);
  const command = parseVisionKeyCommand(root);
  const apiKey = resolveRelayProfileApiKey(root, profiles, deps.config.relay.apiKey);
  const visionApiKey = resolveVisionKeyForProfile(command, profiles, deps.config.relay.visionApiKey);
  const result = addRelayProfile(profiles, input, apiKey, undefined, visionApiKey);
  store.save(result.profiles);
  sendJson(res, 201, { profile: relayProfilePayload(result.profile) });
}

async function handleRelayProfileUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  deps: ServerDeps,
): Promise<void> {
  const store = requireRelayProfiles(deps);
  const root = asObject(await readBody(req));
  const profiles = store.load();
  if (!profiles.some((item) => item.id === id)) throw new RelayProfileNotFoundError();
  const input = parseRelayProfileInput(root);
  const command = parseVisionKeyCommand(root);
  const apiKey = resolveRelayProfileApiKey(root, profiles, deps.config.relay.apiKey);
  const visionApiKey = resolveVisionKeyForProfile(command, profiles, deps.config.relay.visionApiKey);
  const result = updateRelayProfile(profiles, id, input, apiKey, undefined, visionApiKey);
  store.save(result.profiles);
  sendJson(res, 200, { profile: relayProfilePayload(result.profile) });
}

function handleRelayProfileDelete(res: ServerResponse, id: string, deps: ServerDeps): void {
  const store = requireRelayProfiles(deps);
  const profiles = store.load();
  store.save(deleteRelayProfile(profiles, id));
  sendJson(res, 200, { deleted: true, id });
}

/** 处理 /api/settings/relay/profiles 及其子路径；不是该前缀时返回 false。 */
async function handleRelayProfilesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: ServerDeps,
): Promise<boolean> {
  if (path !== RELAY_PROFILES_PATH && !path.startsWith(`${RELAY_PROFILES_PATH}/`)) return false;
  const method = req.method ?? 'GET';

  if (path === RELAY_PROFILES_PATH) {
    if (method === 'GET') {
      handleRelayProfileList(res, deps);
      return true;
    }
    if (method === 'POST') {
      await handleRelayProfileCreate(req, res, deps);
      return true;
    }
    sendJson(res, 405, { error: '不支持的请求方法' });
    return true;
  }

  const rest = path.slice(RELAY_PROFILES_PATH.length + 1);
  if (!rest || rest.includes('/')) return false;
  let id: string;
  try {
    id = decodeURIComponent(rest);
  } catch {
    throw new WebError('配置 id 无效', 400);
  }
  if (method === 'GET') {
    handleRelayProfileGet(res, id, deps);
    return true;
  }
  if (method === 'PUT') {
    await handleRelayProfileUpdate(req, res, id, deps);
    return true;
  }
  if (method === 'DELETE') {
    handleRelayProfileDelete(res, id, deps);
    return true;
  }
  sendJson(res, 405, { error: '不支持的请求方法' });
  return true;
}

/** 保存本机中转设置：留空的 Key 保持原值，空串的地址/模型回退 .env。 */
async function handleRelaySettingsSave(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const store = requireSettings(deps);
  const root = asObject(await readBody(req));
  const patch: RelaySettingsPatch = {};
  const apiKeyProfileId = readApiKeyProfileRef(root);
  const visionKeyCommand = parseVisionKeyCommand(root);

  if (root.apiKey !== undefined) {
    if (typeof root.apiKey !== 'string') throw new WebError('apiKey 必须是文本');
    const key = root.apiKey.trim();
    if (key) patch.apiKey = key;
  }
  if (root.clearApiKey !== undefined) {
    if (typeof root.clearApiKey !== 'boolean') throw new WebError('clearApiKey 必须是布尔值');
    if (root.clearApiKey) patch.apiKey = '';
  }
  if (root.baseUrl !== undefined) {
    if (typeof root.baseUrl !== 'string') throw new WebError('baseUrl 必须是文本');
    patch.baseUrl = root.baseUrl;
  }
  if (root.model !== undefined) {
    if (typeof root.model !== 'string') throw new WebError('model 必须是文本');
    patch.model = root.model;
  }
  const version = parseVersionPatch(root.version);
  if (version !== undefined) patch.version = version;
  const protocol = parseProtocolPatch(root.protocol);
  if (protocol !== undefined) patch.protocol = protocol;
  if (root.visionModel !== undefined) {
    if (root.visionModel === null) patch.visionModel = null;
    else if (typeof root.visionModel !== 'string') throw new WebError('visionModel 必须是文本或 null');
    else patch.visionModel = root.visionModel;
  }
  const visionProtocol = parseVisionProtocolPatch(root.visionProtocol);
  if (visionProtocol !== undefined) patch.visionProtocol = visionProtocol;
  const visionModels = parseVisionModelsPatch(root.visionModels);
  if (visionModels !== undefined) patch.visionModels = visionModels;
  if (root.visionBaseUrl !== undefined) {
    if (typeof root.visionBaseUrl !== 'string') throw new WebError('visionBaseUrl 必须是文本');
    patch.visionBaseUrl = root.visionBaseUrl;
  }
  if (visionKeyCommand.kind !== 'keep') {
    let resolvedVisionKey: { kind: 'set'; apiKey: string } | { kind: 'clear' };
    if (visionKeyCommand.kind === 'profile') {
      const profiles = requireRelayProfiles(deps).load();
      resolvedVisionKey = resolveVisionKeyForSettings(visionKeyCommand, profiles);
    } else if (visionKeyCommand.kind === 'set') {
      resolvedVisionKey = visionKeyCommand;
    } else {
      resolvedVisionKey = { kind: 'clear' };
    }
    patch.visionApiKey = resolvedVisionKey.kind === 'set' ? resolvedVisionKey.apiKey : '';
  }
  if (root.imageSize !== undefined) {
    // 规范化（空列表、未知画幅、默认不在启用列表）在 store.update 里统一做，失败抛 RelaySettingsError。
    if (root.imageSize !== null && (typeof root.imageSize !== 'object' || Array.isArray(root.imageSize))) {
      throw new WebError('imageSize 必须是尺寸目录对象或 null');
    }
    patch.imageSize = root.imageSize === null ? null : (root.imageSize as ImageSizeCatalog);
  }
  if (root.shapeCheck !== undefined) {
    if (root.shapeCheck === null) patch.shapeCheck = null;
    else if (typeof root.shapeCheck !== 'boolean') throw new WebError('shapeCheck 必须是布尔值或 null');
    else patch.shapeCheck = root.shapeCheck;
  }
  if (root.models !== undefined) {
    if (!Array.isArray(root.models)) throw new WebError('models 必须是数组');
    for (const item of root.models) {
      if (typeof item === 'string') continue;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new WebError('models 每项必须是模型名或 { model, protocol } 对象');
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.model !== 'string') throw new WebError('models 每项的 model 必须是文本');
      if (entry.protocol !== undefined && typeof entry.protocol !== 'string') {
        throw new WebError('models 每项的 protocol 必须是 media、gemini、openai-images 或 openai-images-sync');
      }
    }
    // 规范化（空项、空白、超长、超条数、协议值）在 store.update 里统一做，失败抛 RelaySettingsError。
    patch.models = root.models as NonNullable<RelaySettingsPatch['models']>;
  }

  // 读取配置后留空 Key：沿用该配置里保存的 Key（不经过浏览器明文）。
  if (patch.apiKey === undefined && apiKeyProfileId) {
    const source = requireRelayProfiles(deps).load().find((item) => item.id === apiKeyProfileId);
    if (!source) throw new WebError('读取的配置已不存在，请重新读取后再保存', 400);
    if (source.apiKey !== undefined) patch.apiKey = source.apiKey;
  }

  // 校验失败抛 RelaySettingsError，不会落盘。
  const next = store.update(patch);
  replaceRelayConfig(deps.config.relay, next);
  const body: Record<string, unknown> = { relay: relayPayload(deps) };
  // 托管模式下花费是按用户记的，这里不返回全局账本；本地模式保持原样。
  if (!deps.hosted) body.budget = budgetSnapshot();
  sendJson(res, 200, body);
}

/** 普通用户选择自己的 AI 模型：按账号存 users.preferred_model；空串清除偏好、回退管理员全局默认。 */
async function handleMyModelSave(
  req: IncomingMessage,
  res: ServerResponse,
  user: SessionUser,
  deps: ServerDeps,
): Promise<void> {
  if (user.isAdmin) throw new WebError('管理员请在“模型设置”里修改全局模型', 403);
  const body = asObject(await readBody(req));
  if (typeof body.model !== 'string') throw new WebError('model 必须是文本');
  const requested = body.model.trim();
  const override = deps.settings?.load() ?? {};
  const catalog = relayCatalog(deps.config.relay, override);
  let entry: RelayModelOption | undefined;
  if (requested) {
    entry = catalog.find((item) => item.model === requested);
    if (!entry) throw new WebError('请选择管理员配置的模型', 400);
  }
  setUserPreferredModel(deps.hosted!.db, user.id, entry ? entry.model : null);
  const relay = entry ? relayConfigForChoice(deps.config.relay, override, entry) : deps.config.relay;
  sendJson(res, 200, {
    relay: publicRelayPayload(
      relay,
      catalog.map((item) => item.model),
      deps.config.relay.model,
      entry ? entry.model : null,
    ),
  });
}

/** 删除中转设置覆盖，恢复 .env 里的中转配置。 */
function handleRelaySettingsReset(res: ServerResponse, deps: ServerDeps): void {
  const store = requireSettings(deps);
  replaceRelayConfig(deps.config.relay, store.clear());
  const body: Record<string, unknown> = { relay: relayPayload(deps) };
  if (!deps.hosted) body.budget = budgetSnapshot();
  sendJson(res, 200, body);
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function totalSpendCny(db: Db, userId: number): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(COALESCE(actual_cost_cny, estimated_cost_cny)), 0) AS total FROM runs WHERE user_id = ?')
    .get(userId) as { total: number };
  return row.total;
}

/** /api/me、/api/auth/login、/api/bootstrap.me 共用的身份对象。 */
function userPayload(
  hosted: HostedConfig,
  user: { id: number; username: string; isAdmin: boolean; mustChangePassword: boolean; monthlyCapCny: number | null },
): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    isAdmin: user.isAdmin,
    mustChangePassword: user.mustChangePassword,
    monthlyCapCny: user.monthlyCapCny,
    monthlySpendCny: round4(monthlySpendCny(hosted.db, user.id)),
  };
}

/** 管理员用户列表里的展示对象：含禁用状态与本月/累计花费。 */
function adminUserPayload(hosted: HostedConfig, user: UserRecord): Record<string, unknown> {
  return {
    ...userPayload(hosted, user),
    disabled: Boolean(user.disabledAt),
    createdAt: user.createdAt,
    totalSpendCny: round4(totalSpendCny(hosted.db, user.id)),
  };
}

interface UserStores {
  models: ModelStore;
  wardrobe: WardrobeStore;
  lookSets: LookSetStore;
}

/**
 * 每个进程、每个用户复用同一份 Store 实例：Store 的保存是"整表替换"，
 * 若每个请求各建一份快照，两个并发请求（比如生成姿势时的等待 + 另一个导入）后保存的会覆盖先保存的。
 */
const userStoreCache = new WeakMap<ServerDeps, Map<number, UserStores>>();

function userStoresFor(deps: ServerDeps, hosted: HostedConfig, userId: number): UserStores {
  let byUser = userStoreCache.get(deps);
  if (!byUser) {
    byUser = new Map();
    userStoreCache.set(deps, byUser);
  }
  let stores = byUser.get(userId);
  if (!stores) {
    const lookSets = new LookSetStore(userPaths(hosted.dataDir, userId).setsDir);
    lookSets.markStaleJobs();
    stores = {
      models: createUserModelStore(hosted.db, hosted.dataDir, userId, deps.assets),
      wardrobe: deps.wardrobeStores
        ? deps.wardrobeStores.get(userId)
        : createUserWardrobeStore(hosted.db, hosted.dataDir, userId),
      lookSets,
    };
    byUser.set(userId, stores);
  }
  return stores;
}

/**
 * 托管模式：把基础 deps 变成"当前用户"的作用域。
 * 模特/衣柜/运行目录全部换成该用户的，记账器绑定该用户的月度额度；
 * 中转设置保留共享 store，供管理员 bootstrap 展示覆盖状态（普通用户只拿到可选模型名与自己的选择）。
 * 普通用户若在管理员模型列表里选过模型，则本次请求的生效配置换成该条目自带的模型与协议；管理员始终用全局默认。
 */
function scopedDeps(deps: ServerDeps, user: SessionUser): ServerDeps {
  const hosted = deps.hosted!;
  const paths = userPaths(hosted.dataDir, user.id);
  const { models, wardrobe, lookSets } = userStoresFor(deps, hosted, user.id);
  const recorder = dbRunRecorder(hosted.db, user.id, user.monthlyCapCny);
  const allowedRoots = [paths.root];
  const override = deps.settings?.load() ?? {};
  const catalog = relayCatalog(deps.config.relay, override);
  let scopedConfig = deps.config;
  let activePreferredModel: string | null = null;
  if (!user.isAdmin && user.preferredModel) {
    const entry = catalog.find((item) => item.model === user.preferredModel);
    if (entry) {
      scopedConfig = { ...deps.config, relay: relayConfigForChoice(deps.config.relay, override, entry) };
      activePreferredModel = entry.model;
    }
  }
  const scoped: ServerDeps = {
    ...deps,
    config: scopedConfig,
    hosted: undefined,
    // 基础 deps 共享同一份任务表，每个用户按 ownerKeyOf（user:<id>）隔离。
    poseJobs: poseJobsFor(deps),
    photoImportJobs: photoImportJobsFor(deps),
    tryonJobs: tryonJobsFor(deps),
    looksetJobs: looksetJobsFor(deps),
    models,
    wardrobe,
    lookSets,
    uploadsDir: paths.uploadsDir,
    runsDir: paths.runsDir,
    petsDir: paths.petsDir,
    allowedRoots,
    currentUser: user,
    recorder,
    budget: () => ({ reservedCny: round4(monthlySpendCny(hosted.db, user.id)) }),
    me: () => userPayload(hosted, user),
    listRuns: (query) =>
      listRunsFromDb(hosted.db, user.id, {
        kind: 'tryon',
        limit: query?.limit,
        before: query?.before,
        person: query?.person,
        from: query?.from,
        to: query?.to,
        status: query?.status,
        excludeReserved: query?.excludeReserved,
      }),
    countRuns: (query) =>
      countRunsFromDb(hosted.db, user.id, {
        kind: 'tryon',
        person: query?.person,
        from: query?.from,
        to: query?.to,
      }),
    getRun: (runId) => getRunById(hosted.db, user.id, runId),
    updateRun: (record) => {
      updateRunSummary(hosted.db, user.id, record);
    },
    listDerivedRuns: (query) => ({
      shots: listShotRunsBySourceRunIds(hosted.db, user.id, query.sourceRunIds),
      sprites: listSpriteRunsBySourceRunIds(hosted.db, user.id, query.sourceRunIds),
      // vision 行的 summary 就是 WardrobeRunRecord，mapRunRow 已展开；类型上补一次断言。
      plans: query.planRunIds
        .map((runId) => getRunById(hosted.db, user.id, runId))
        .filter((record) => record?.kind === 'vision') as unknown as WardrobeRunRecord[],
    }),
    deleteRuns: (scope) => {
      const ids = deleteMatchingRuns(hosted.db, user.id, {
        kind: 'tryon',
        excludeReserved: true,
        runIds: scope.runIds,
      });
      for (const id of ids) removeRunDir(paths.runsDir, id);
      return ids;
    },
    refreshReport: () => undefined,
    relayUserView: user.isAdmin
      ? undefined
      : {
          defaultModel: deps.config.relay.model,
          preferredModel: activePreferredModel,
          models: catalog.map((item) => item.model),
        },
  };
  if (!deps.execute) {
    scoped.execute = (plan, config, assets) =>
      executeCase(plan, config, new AssetUrlResolver(config, assets, allowedRoots), {
        runsDir: paths.runsDir,
        recorder,
      });
  }
  if (!deps.generatePose) {
    scoped.generatePose = (input) =>
      runPoseGeneration({
        modelId: input.modelId,
        preset: input.preset,
        source: { bytes: input.source, mime: 'image/jpeg' },
        style: input.style,
        preservePrompt: input.preservePrompt,
        config: input.config,
        ...(input.poseReference ? { poseReference: { bytes: input.poseReference, mime: 'image/jpeg' } } : {}),
        runsDir: paths.runsDir,
        recorder,
      });
  }
  return scoped;
}

/** 同一来源 IP 跨用户名失败的总上限；防止拿字典刷不同用户名绕过单账号限速。 */
const IP_LIMITER_MAX_FAILURES = 20;

async function handleHostedLogin(req: IncomingMessage, res: ServerResponse, hosted: HostedConfig): Promise<void> {
  const body = asObject(await readBody(req));
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password) throw new WebError('请输入用户名和密码');
  const ip = clientIp(req, hosted.trustProxy === true);
  const userKey = `${ip}|${username.toLowerCase()}`;
  const ipKey = `${ip}|*`;
  if (hosted.limiter.isBlocked(userKey) || hosted.limiter.isBlocked(ipKey, IP_LIMITER_MAX_FAILURES)) {
    throw new WebError('登录失败次数过多，请稍后再试', 429);
  }
  const user = await authenticate(hosted.db, username, password);
  if (!user) {
    hosted.limiter.recordFailure(userKey);
    hosted.limiter.recordFailure(ipKey);
    throw new WebError('用户名或密码错误', 401);
  }
  hosted.limiter.reset(userKey);
  cleanupExpiredSessions(hosted.db);
  const { token } = createSession(hosted.db, user.id);
  res.setHeader('Set-Cookie', sessionCookie(token, { secure: hosted.cookieSecure }));
  sendJson(res, 200, { user: userPayload(hosted, user) });
}

function handleHostedLogout(req: IncomingMessage, res: ServerResponse, hosted: HostedConfig): void {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) revokeSession(hosted.db, token);
  res.setHeader('Set-Cookie', clearSessionCookie({ secure: hosted.cookieSecure }));
  sendJson(res, 200, { ok: true });
}

async function handlePasswordChange(
  req: IncomingMessage,
  res: ServerResponse,
  user: SessionUser,
  hosted: HostedConfig,
): Promise<void> {
  const body = asObject(await readBody(req));
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const verified = await authenticate(hosted.db, user.username, currentPassword);
  if (!verified) throw new WebError('当前密码不正确');
  await changePassword(hosted.db, user.id, body.newPassword);
  // changePassword 注销了该用户全部旧会话；给当前客户端补发一个新会话，避免改密后被立刻踢出。
  const { token } = createSession(hosted.db, user.id);
  res.setHeader('Set-Cookie', sessionCookie(token, { secure: hosted.cookieSecure }));
  sendJson(res, 200, { ok: true });
}

async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  operator: SessionUser,
  hosted: HostedConfig,
): Promise<void> {
  const method = req.method ?? 'GET';
  const path = url.pathname;

  if (method === 'GET' && path === '/api/admin/users') {
    sendJson(res, 200, { users: listUsers(hosted.db).map((user) => adminUserPayload(hosted, user)) });
    return;
  }
  if (method === 'POST' && path === '/api/admin/users') {
    const body = asObject(await readBody(req));
    if (body.isAdmin !== undefined && typeof body.isAdmin !== 'boolean') {
      throw new WebError('isAdmin 必须是布尔值');
    }
    const { user, tempPassword } = await createUserWithTempPassword(hosted.db, {
      username: body.username,
      isAdmin: body.isAdmin === true,
    });
    sendJson(res, 200, { user: adminUserPayload(hosted, user), tempPassword });
    return;
  }
  const resetMatch = /^\/api\/admin\/users\/(\d+)\/reset-password$/.exec(path);
  if (method === 'POST' && resetMatch) {
    const userId = Number(resetMatch[1]);
    const { tempPassword } = await resetUserPassword(hosted.db, userId);
    sendJson(res, 200, { user: adminUserPayload(hosted, getUserById(hosted.db, userId)!), tempPassword });
    return;
  }
  const userMatch = /^\/api\/admin\/users\/(\d+)$/.exec(path);
  if (method === 'PATCH' && userMatch) {
    const userId = Number(userMatch[1]);
    const body = asObject(await readBody(req));
    if (body.disabled !== undefined) {
      if (typeof body.disabled !== 'boolean') throw new WebError('disabled 必须是布尔值');
      if (userId === operator.id && body.disabled) throw new WebError('不能禁用当前登录的管理员账号');
      setUserDisabled(hosted.db, userId, body.disabled);
    }
    if (body.monthlyCapCny !== undefined) {
      setUserMonthlyCap(hosted.db, userId, body.monthlyCapCny === null ? null : Number(body.monthlyCapCny));
    }
    sendJson(res, 200, { user: adminUserPayload(hosted, getUserById(hosted.db, userId)!) });
    return;
  }
  if (method === 'GET' && path === '/api/admin/usage') {
    const month = url.searchParams.get('month') ?? '';
    const match = /^(\d{4})-(\d{2})$/.exec(month);
    const monthIndex = match ? Number(match[2]) - 1 : -1;
    if (!match || monthIndex < 0 || monthIndex > 11) throw new WebError('month 参数格式应为 YYYY-MM');
    const start = new Date(Date.UTC(Number(match[1]), monthIndex, 1)).toISOString();
    const end = new Date(Date.UTC(Number(match[1]), monthIndex + 1, 1)).toISOString();
    const rows = hosted.db
      .prepare(
        `SELECT user_id, COUNT(*) AS runs, COALESCE(SUM(COALESCE(actual_cost_cny, estimated_cost_cny)), 0) AS spend FROM runs
         WHERE started_at >= ? AND started_at < ? GROUP BY user_id`,
      )
      .all(start, end) as unknown as Array<{ user_id: number; runs: number; spend: number }>;
    const byUser = new Map(rows.map((row) => [row.user_id, row]));
    const users = listUsers(hosted.db).map((user) => ({
      id: user.id,
      username: user.username,
      runs: byUser.get(user.id)?.runs ?? 0,
      spendCny: round4(byUser.get(user.id)?.spend ?? 0),
    }));
    sendJson(res, 200, { month, users });
    return;
  }
  if (method === 'GET' && path === '/api/admin/runs') {
    sendJson(res, 200, adminRunsPayload(hosted, url));
    return;
  }
  const runResultMatch = /^\/api\/admin\/runs\/([^/]+)\/result$/.exec(path);
  if (method === 'GET' && runResultMatch) {
    let runId: string;
    try {
      runId = decodeURIComponent(runResultMatch[1]!);
    } catch {
      sendText(res, 404, '结果图不存在');
      return;
    }
    await serveAdminRunResult(res, runId, hosted, url);
    return;
  }
  sendText(res, 404, '没有这个接口');
}

const ADMIN_RUNS_MAX_LIMIT = 200;
const ADMIN_RUNS_QUERY_MAX_LENGTH = 100;

/**
 * 解析 keyset 分页参数：limit（1..maxLimit）与 beforeStartedAt/beforeRunId 游标。
 * 非法值抛 WebError(400)；管理员生图记录与普通用户历史结果共用。
 */
function parseKeysetQuery(
  url: URL,
  options: { defaultLimit: number; maxLimit: number },
): { limit: number; before?: KeysetCursor } {
  const params = url.searchParams;
  let limit = options.defaultLimit;
  const limitRaw = (params.get('limit') ?? '').trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) throw new WebError(`limit 必须是 1-${options.maxLimit} 的整数`);
    limit = Number(limitRaw);
    if (limit < 1 || limit > options.maxLimit) {
      throw new WebError(`limit 必须是 1-${options.maxLimit} 的整数`);
    }
  }
  const beforeStartedAt = (params.get('beforeStartedAt') ?? '').trim();
  const beforeRunId = (params.get('beforeRunId') ?? '').trim();
  if (Boolean(beforeStartedAt) !== Boolean(beforeRunId)) {
    throw new WebError('beforeStartedAt 和 beforeRunId 必须同时提供');
  }
  const result: { limit: number; before?: KeysetCursor } = { limit };
  if (beforeStartedAt && beforeRunId) result.before = { startedAt: beforeStartedAt, runId: beforeRunId };
  return result;
}

/** 解析管理员生图记录的查询参数；非法值抛 WebError(400)。 */
function parseAdminRunsFilter(url: URL): AdminRunFilter {
  const params = url.searchParams;
  const q = (params.get('q') ?? '').trim();
  if (q.length > ADMIN_RUNS_QUERY_MAX_LENGTH) {
    throw new WebError(`搜索关键词不能超过 ${ADMIN_RUNS_QUERY_MAX_LENGTH} 个字符`);
  }
  const kindRaw = (params.get('kind') ?? '').trim();
  if (
    kindRaw &&
    kindRaw !== 'tryon' &&
    kindRaw !== 'pose' &&
    kindRaw !== 'vision' &&
    kindRaw !== 'garment' &&
    kindRaw !== 'shot' &&
    kindRaw !== 'sprite' &&
    kindRaw !== 'shape'
  ) {
    throw new WebError('kind 只允许 tryon、pose、vision、garment、shot、sprite 或 shape');
  }
  const statusRaw = (params.get('status') ?? '').trim();
  if (statusRaw && statusRaw !== 'succeeded' && statusRaw !== 'failed' && statusRaw !== 'reserved') {
    throw new WebError('status 只允许 succeeded、failed 或 reserved');
  }
  const { limit, before } = parseKeysetQuery(url, {
    defaultLimit: 20,
    maxLimit: ADMIN_RUNS_MAX_LIMIT,
  });
  const filter: AdminRunFilter = { q, limit };
  if (
    kindRaw === 'tryon' ||
    kindRaw === 'pose' ||
    kindRaw === 'vision' ||
    kindRaw === 'garment' ||
    kindRaw === 'shot' ||
    kindRaw === 'sprite' ||
    kindRaw === 'shape'
  ) {
    filter.kind = kindRaw;
  }
  if (statusRaw === 'succeeded' || statusRaw === 'failed' || statusRaw === 'reserved') filter.status = statusRaw;
  if (before) filter.before = before;
  return filter;
}

/** 解析 ISO 时间范围参数：只接受能被 Date 解析的值，非法值抛 WebError(400)。 */
function parseIsoParam(raw: string, name: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new WebError(`${name} 必须是 ISO 时间`);
  return new Date(time).toISOString();
}

/** 解析普通用户历史结果的查询参数；非法值抛 WebError(400)。 */
function parseHistoryQuery(url: URL): HistoryQuery {
  const { limit, before } = parseKeysetQuery(url, {
    defaultLimit: HISTORY_PAGE_SIZE,
    maxLimit: HISTORY_MAX_LIMIT,
  });
  const params = url.searchParams;
  const query: HistoryQuery = { limit };
  if (before) query.before = before;

  const person = (params.get('person') ?? '').trim();
  if (person.length > HISTORY_QUERY_MAX_LENGTH) {
    throw new WebError(`模特关键词不能超过 ${HISTORY_QUERY_MAX_LENGTH} 个字符`);
  }
  if (person) query.person = person;

  const from = parseIsoParam(params.get('from') ?? '', 'from');
  const to = parseIsoParam(params.get('to') ?? '', 'to');
  if (from && to && from > to) throw new WebError('开始时间不能晚于结束时间');
  if (from) query.from = from;
  if (to) query.to = to;

  const statusRaw = (params.get('status') ?? '').trim();
  if (statusRaw && statusRaw !== 'succeeded' && statusRaw !== 'failed') {
    throw new WebError('status 只允许 succeeded 或 failed');
  }
  if (statusRaw === 'succeeded' || statusRaw === 'failed') query.status = statusRaw;

  return query;
}

/** 解析衣柜的筛选与分页参数；非法值抛 WebError(400)。 */
function parseWardrobeQuery(url: URL): WardrobeQuery {
  const params = url.searchParams;
  const q = (params.get('q') ?? '').trim();
  if (q.length > WARDROBE_QUERY_MAX_LENGTH) {
    throw new WebError(`搜索关键词不能超过 ${WARDROBE_QUERY_MAX_LENGTH} 个字符`);
  }
  const categoryRaw = (params.get('category') ?? '').trim();
  if (categoryRaw && categoryRaw !== 'all') {
    const valid = GARMENT_TAXONOMY.some((group) => group.id === categoryRaw);
    if (!valid) throw new WebError('category 只允许全部或大类 id');
  }
  const subcategoryRaw = (params.get('subcategory') ?? '').trim();
  if (subcategoryRaw && !findSubcategory(subcategoryRaw)) {
    throw new WebError('subcategory 只允许细分品类 id');
  }
  let limit = WARDROBE_PAGE_SIZE;
  const limitRaw = (params.get('limit') ?? '').trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) throw new WebError(`limit 必须是 1-${WARDROBE_MAX_LIMIT} 的整数`);
    limit = Number(limitRaw);
    if (limit < 1 || limit > WARDROBE_MAX_LIMIT) {
      throw new WebError(`limit 必须是 1-${WARDROBE_MAX_LIMIT} 的整数`);
    }
  }
  const beforeCreatedAt = (params.get('beforeCreatedAt') ?? '').trim();
  const beforeId = (params.get('beforeId') ?? '').trim();
  if (Boolean(beforeCreatedAt) !== Boolean(beforeId)) {
    throw new WebError('beforeCreatedAt 和 beforeId 必须同时提供');
  }
  const query: WardrobeQuery = { q, limit };
  if (categoryRaw && categoryRaw !== 'all') query.category = categoryRaw;
  if (subcategoryRaw) query.subcategory = subcategoryRaw;
  if (beforeCreatedAt && beforeId) query.before = { createdAt: beforeCreatedAt, id: beforeId };
  return query;
}

function adminRunsPayload(hosted: HostedConfig, url: URL): Record<string, unknown> {
  const page = listAdminRuns(hosted.db, parseAdminRunsFilter(url));
  return {
    runs: page.rows.map((row) => {
      const resultUrl = row.hasResult ? `/api/admin/runs/${encodeURIComponent(row.runId)}/result` : undefined;
      return {
        ...row,
        resultUrl,
        downloadUrl: resultUrl ? `${resultUrl}?download=1` : undefined,
      };
    }),
    matched: page.matched,
    spendCny: round4(page.spendCny),
  };
}

/** 管理员查看任意用户的生图结果：只允许读取该条记录所属用户 runs 目录内的文件。 */
async function serveAdminRunResult(res: ServerResponse, runId: string, hosted: HostedConfig, url: URL): Promise<void> {
  const row = hosted.db.prepare('SELECT user_id, kind, result_file FROM runs WHERE run_id = ?').get(runId) as
    | { user_id: number; kind: string; result_file: string | null }
    | undefined;
  if (!row?.result_file) {
    sendText(res, 404, '结果图不存在');
    return;
  }
  const filePath = safeRunFile(resolve(ROOT, row.result_file), userPaths(hosted.dataDir, row.user_id).runsDir);
  if (!filePath) {
    sendText(res, 404, '结果图不存在');
    return;
  }
  await sendImageWithOptionalThumb(res, filePath, url, {
    download: url.searchParams.get('download') === '1',
    downloadFilename: resultDownloadFilename({ runId, resultFile: row.result_file, kind: row.kind }),
  });
}

/** 桌宠皮肤的本地默认目录（托管模式用 DATA_DIR/users/<id>/pets）。 */
function petSkinsDirOf(deps: ServerDeps): string {
  return deps.petsDir ?? join(RUNS_DIR, 'pets');
}

/** 桌宠生成任务在共享任务表里的 owner 命名空间，避免和搭配集任务冲突。 */
function petJobOwner(deps: ServerDeps): string {
  return `${ownerKeyOf(deps)}:pet`;
}

function petSkinPayload(record: PetSkinRecord): Record<string, unknown> {
  const sourceKind = record.sourceKind ?? 'lookset-shot';
  const sourceLabel = record.sourceLabel ?? record.slotLabel ?? record.slot ?? '桌宠';
  const base: Record<string, unknown> = {
    id: record.id,
    displayName: record.displayName,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.setId ? { setId: record.setId } : {}),
    ...(record.slot ? { slot: record.slot } : {}),
    slotLabel: record.slotLabel ?? sourceLabel,
    sourceKind,
    sourceLabel,
    sourceRunId: record.sourceRunId,
    frameKeys: record.frameKeys,
    idleCycle: record.idleCycle,
    actions: record.actions,
    actionStepsMs: record.actionStepsMs,
  };
  if (record.finishedAt) base.finishedAt = record.finishedAt;
  if (record.error) base.error = record.error;
  if (record.runId) base.runId = record.runId;
  if (record.estimatedCostCny !== undefined) base.estimatedCostCny = record.estimatedCostCny;
  if (record.actualCostCny !== undefined) base.actualCostCny = record.actualCostCny;
  if (record.bundleBytes !== undefined) base.bundleBytes = record.bundleBytes;
  if (record.status === 'succeeded') {
    base.frameUrls = Object.fromEntries(
      record.frameKeys.map((key) => [key, `/media/pet/${record.id}/${encodeURIComponent(key)}`]),
    );
    base.sourceUrl = `/media/pet/${record.id}/source`;
    base.bundleUrl = `/api/pet/skins/${record.id}/bundle`;
  }
  return base;
}

/** 托管网页端的个人令牌管理：仅在登录 Cookie 分支调用，依赖数据库。 */
async function handlePetTokens(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  hosted: HostedConfig,
  user: SessionUser,
): Promise<void> {
  const method = req.method ?? 'GET';
  if (path === '/api/pet-tokens') {
    if (method === 'GET') {
      sendJson(res, 200, {
        tokens: listPetTokens(hosted.db, user.id),
        serverUrl: hosted.appOrigin ?? '',
      });
      return;
    }
    if (method === 'POST') {
      const raw = await readBody(req);
      const body = asObject(raw);
      const created = createPetToken(hosted.db, user.id, body.name);
      sendJson(res, 200, {
        token: created.token,
        summary: created.summary,
        tokens: listPetTokens(hosted.db, user.id),
        serverUrl: hosted.appOrigin ?? '',
      });
      return;
    }
    sendJson(res, 405, { error: '不支持的请求方法' });
    return;
  }
  const match = /^\/api\/pet-tokens\/([^/]+)$/.exec(path);
  if (match && method === 'DELETE') {
    let id: string;
    try {
      id = decodeURIComponent(match[1]!);
    } catch {
      throw new WebError('令牌不存在', 404);
    }
    if (!revokePetToken(hosted.db, user.id, id)) throw new WebError('令牌不存在或已撤销', 404);
    sendJson(res, 200, { tokens: listPetTokens(hosted.db, user.id) });
    return;
  }
  sendJson(res, 405, { error: '不支持的请求方法' });
}

/** 桌宠来源列表的托管分页大小；默认 60 条的运行记录列表不够覆盖「所有历史结果」。 */
const PET_SOURCE_HISTORY_PAGE = 200;
const PET_SOURCE_HISTORY_MAX_PAGES = 1000;
/** 桌宠来源接口的分页与搜索参数限制。 */
const PET_SOURCE_PAGE_SIZE = 20;
const PET_SOURCE_MAX_LIMIT = 100;
const PET_SOURCE_QUERY_MAX_LENGTH = 100;

interface PetSourcesQuery {
  q: string;
  limit: number;
  offset: number;
}

function parsePetSourcesQuery(url: URL): PetSourcesQuery {
  const params = url.searchParams;
  const q = (params.get('q') ?? '').trim();
  if (q.length > PET_SOURCE_QUERY_MAX_LENGTH) {
    throw new WebError(`搜索关键词不能超过 ${PET_SOURCE_QUERY_MAX_LENGTH} 个字符`);
  }
  let limit = PET_SOURCE_PAGE_SIZE;
  const limitRaw = (params.get('limit') ?? '').trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) throw new WebError(`limit 必须是 1-${PET_SOURCE_MAX_LIMIT} 的整数`);
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > PET_SOURCE_MAX_LIMIT) {
      throw new WebError(`limit 必须是 1-${PET_SOURCE_MAX_LIMIT} 的整数`);
    }
  }
  let offset = 0;
  const offsetRaw = (params.get('offset') ?? '').trim();
  if (offsetRaw) {
    if (!/^\d+$/.test(offsetRaw)) throw new WebError('offset 必须是非负整数');
    offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset)) throw new WebError('offset 必须是非负整数');
  }
  return { q, limit, offset };
}

function petHistoryLabel(record: StoredRunRecord): string {
  const person = record.personName?.trim();
  return person ? `${person} · 试衣结果` : '试衣结果';
}

/** 历史结果图的实际文件路径；记录类型不是试衣、文件缺失或越界都返回 undefined。 */
function petHistoryResultFile(
  deps: ServerDeps,
  record: StoredRunRecord,
): string | undefined {
  if (record.kind !== 'tryon' || record.status !== 'succeeded' || !record.resultFile) return undefined;
  const filePath = safeRunFile(resolve(ROOT, record.resultFile), deps.runsDir ?? RUNS_DIR);
  if (!filePath) return undefined;
  try {
    if (!statSync(filePath).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return filePath;
}

function petResultMime(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

/**
 * 取当前用户全部成功且有文件的历史结果记录。
 * 托管模式的 listRuns 默认只返回 60 条，必须用 keyset 游标翻到底；
 * 本地 loadRunRecords 忽略 before，只能调用一次。
 */
function listAllPetHistoryRecords(deps: ServerDeps): StoredRunRecord[] {
  if (!deps.listRuns) return loadRunRecords().filter((record) => record.kind === 'tryon');
  const seen = new Set<string>();
  const records: StoredRunRecord[] = [];
  let before: KeysetCursor | undefined;
  for (let page = 0; page < PET_SOURCE_HISTORY_MAX_PAGES; page += 1) {
    const rows = deps.listRuns({
      limit: PET_SOURCE_HISTORY_PAGE,
      status: 'succeeded',
      excludeReserved: true,
      ...(before ? { before } : {}),
    });
    let last: StoredRunRecord | undefined;
    let added = 0;
    for (const row of rows) {
      last = row;
      if (seen.has(row.runId)) continue;
      seen.add(row.runId);
      records.push(row);
      added += 1;
    }
    if (rows.length < PET_SOURCE_HISTORY_PAGE || added === 0 || !last) break;
    const next: KeysetCursor = { startedAt: last.startedAt, runId: last.runId };
    if (before && before.startedAt === next.startedAt && before.runId === next.runId) break;
    before = next;
  }
  return records;
}

interface PetSourceEntry {
  kind: string;
  key: string;
  createdAt: string;
  payload: Record<string, unknown>;
  /** 小写后的搜索文本：模特名、标题、来源标签、案例等。 */
  searchText: string;
}

/** 桌宠可选的来源图：所有成功的历史结果 + 所有已完成的一套多拍造型图，按时间倒序。 */
function listPetSources(deps: ServerDeps): PetSourceEntry[] {
  const items: PetSourceEntry[] = [];
  for (const record of listAllPetHistoryRecords(deps)) {
    if (!petHistoryResultFile(deps, record)) continue;
    const title = petHistoryLabel(record);
    const key = `history:${record.runId}`;
    items.push({
      kind: 'history',
      key,
      createdAt: record.startedAt,
      payload: {
        kind: 'history',
        key,
        runId: record.runId,
        url: `/media/run/${encodeURIComponent(record.runId)}/result`,
        title,
        ...(record.personName ? { personName: record.personName } : {}),
        createdAt: record.startedAt,
      },
      searchText: [title, '历史结果', record.personName, record.personId, record.caseId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase(),
    });
  }
  const store = lookSetsOf(deps);
  for (const set of store.list('ootd')) {
    if (set.kind !== 'ootd') continue;
    for (const shot of set.shots) {
      if (shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) continue;
      const shotLabel = ootdShotLabel(set, shot).title;
      const person = set.personName?.trim();
      const key = `lookset:${set.id}:${shot.slot}`;
      const title = person ? `${person} · ${shotLabel}` : shotLabel;
      items.push({
        kind: 'lookset-shot',
        key,
        createdAt: set.createdAt,
        payload: {
          kind: 'lookset-shot',
          key,
          setId: set.id,
          slot: shot.slot,
          slotLabel: shotLabel,
          sourceRunId: set.sourceRunId,
          url: `/media/lookset/${set.id}/${shot.slot}`,
          title,
          ...(person ? { personName: person } : {}),
          createdAt: set.createdAt,
        },
        searchText: [title, '一套多拍', person, set.personId, shotLabel, shot.slot]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
      });
    }
  }
  items.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      a.kind.localeCompare(b.kind) ||
      a.key.localeCompare(b.key),
  );
  return items;
}

/** 搜索后分页：total/hasMore 都按过滤后的集合计算。 */
function petSourcesPage(
  deps: ServerDeps,
  query: PetSourcesQuery,
): { sources: Record<string, unknown>[]; total: number; hasMore: boolean; offset: number } {
  const all = listPetSources(deps);
  const needle = query.q.trim().toLowerCase();
  const matched = needle ? all.filter((item) => item.searchText.includes(needle)) : all;
  const visible = matched.slice(query.offset, query.offset + query.limit);
  return {
    sources: visible.map((item) => item.payload),
    total: matched.length,
    hasMore: query.offset + visible.length < matched.length,
    offset: query.offset,
  };
}

/** 从一张历史结果或已完成的多拍造型图启动桌宠动作表任务：1 次生图，后台抠图并打包。 */
async function handlePetSkinCreate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  petsDir: string,
): Promise<void> {
  const body = asObject(await readBody(req));
  const runIdRaw = typeof body.runId === 'string' ? body.runId.trim() : '';
  const setId = typeof body.setId === 'string' ? body.setId.trim() : '';
  const slotRaw = typeof body.slot === 'string' ? body.slot.trim() : '';
  if (runIdRaw && (setId || slotRaw)) throw new WebError('只能选择一张来源图片', 400);

  let sourceKind: PetSkinSourceKind;
  let sourceRunId: string;
  let sourceLabel: string;
  let setIdForRecord: string | undefined;
  let slot: string;
  let shotBytes: Buffer;
  let shotMime: string;
  let identity: Awaited<ReturnType<typeof resolvePersonIdentityReference>>;

  if (runIdRaw) {
    const resultRecord = findRunRecord(deps, runIdRaw);
    if (!resultRecord || resultRecord.kind !== 'tryon') throw new WebError('结果图不存在', 404);
    if (resultRecord.status !== 'succeeded') throw new WebError('这张历史结果还没生成成功', 409);
    const filePath = petHistoryResultFile(deps, resultRecord);
    if (!filePath) throw new WebError('结果图文件不存在', 409);
    try {
      shotBytes = readFileSync(filePath);
    } catch {
      throw new WebError('结果图文件不存在', 409);
    }
    sourceKind = 'history';
    sourceRunId = resultRecord.runId;
    sourceLabel = petHistoryLabel(resultRecord);
    slot = 'history';
    shotMime = petResultMime(filePath);
    identity = await resolvePersonIdentityReference(deps, resultRecord.personId);
  } else {
    if (!setId || !isLookSetId(setId)) throw new WebError('请选择一套搭配造型');
    if (!slotRaw || !isShotSlot(slotRaw)) throw new WebError('造型图不存在', 404);
    const store = lookSetsOf(deps);
    const set = store.get(setId);
    if (!set || set.kind !== 'ootd') throw new WebError('搭配集不存在', 404);
    const shot = set.shots.find((item) => item.slot === slotRaw);
    if (!shot) throw new WebError('造型图不存在', 404);
    if (shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) {
      throw new WebError('请先完成这张造型图', 409);
    }
    shotBytes = readFileSync(store.slotPath(set.id, shot.slot));
    sourceKind = 'lookset-shot';
    sourceRunId = set.sourceRunId;
    sourceLabel = ootdShotLabel(set, shot).title;
    setIdForRecord = set.id;
    slot = shot.slot;
    shotMime = 'image/jpeg';
    identity = await resolveOotdIdentityReference(deps, set);
  }

  const needsMatte = !deps.generatePetActionSheet;
  assertPetActionSheetReady(deps.config, { matte: needsMatte });
  assertLookSetQuota(deps, 1);
  const id = newPetSkinId();
  const displayName = normalizePetSkinDisplayName(body.displayName, `${sourceLabel} 桌宠`);
  const record = createPetSkin(petsDir, {
    id,
    displayName,
    sourceRunId,
    sourceKind,
    sourceLabel,
    ...(setIdForRecord ? { setId: setIdForRecord, slot, slotLabel: sourceLabel } : {}),
  });

  const runner = async (): Promise<{ runId: string }> => {
    try {
      const generate = deps.generatePetActionSheet ?? runPetActionSheet;
      const outcome = await generate({
        sourceRunId,
        ...(setIdForRecord ? { setId: setIdForRecord } : {}),
        slot,
        slotLabel: sourceLabel,
        shot: { bytes: shotBytes, mime: shotMime },
        ...(identity ? { identity } : {}),
        config: deps.config,
        skinId: id,
        displayName,
        ...(deps.runsDir ? { runsDir: deps.runsDir } : {}),
        ...(deps.recorder ? { recorder: deps.recorder } : {}),
      });
      if (outcome.record.status !== 'succeeded' || !outcome.skin) {
        const message = outcome.record.error || '桌宠动作表生成失败';
        failPetSkin(petsDir, id, message);
        throw new Error(message);
      }
      completePetSkin(petsDir, id, {
        manifest: outcome.skin.manifest,
        files: outcome.skin.files,
        ...(outcome.sheetPng ? { sourceSheetPng: outcome.sheetPng } : {}),
        runId: outcome.record.runId,
        estimatedCostCny: outcome.record.estimatedCostCny,
        actualCostCny: outcome.record.actualCostCny,
      });
      return { runId: outcome.record.runId };
    } catch (error) {
      failPetSkin(petsDir, id, describeError(error));
      throw error;
    }
  };

  try {
    looksetJobsOf(deps).start(petJobOwner(deps), id, 'sprite', [slot], runner, { concurrency: 1 });
  } catch (error) {
    if (error instanceof LookSetJobConflictError) {
      failPetSkin(petsDir, id, '任务启动冲突，请重试');
      throw new WebError(error.message, 409);
    }
    throw error;
  }
  sendJson(res, 200, {
    skin: petSkinPayload(getPetSkin(petsDir, id) ?? record),
    budget: budgetOf(deps),
  });
}

/**
 * 桌宠皮肤接口：Cookie 网页端可用全部方法；Bearer 令牌端（routePet）只允许查询和下载。
 */
async function handlePetSkinsApi(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  options: { allowMutations: boolean },
): Promise<void> {
  const method = req.method ?? 'GET';
  const path = new URL(req.url ?? '/', `http://${WEB_HOST}`).pathname;
  const petsDir = petSkinsDirOf(deps);

  if (path === '/api/pet/skins') {
    if (method === 'GET' || method === 'HEAD') {
      sendJson(res, 200, {
        skins: listPetSkins(petsDir).map(petSkinPayload),
        budget: budgetOf(deps),
      });
      return;
    }
    if (method === 'POST' && options.allowMutations) {
      await handlePetSkinCreate(req, res, deps, petsDir);
      return;
    }
    sendJson(res, method === 'POST' ? 403 : 405, { error: '不支持的请求方法' });
    return;
  }

  const bundleMatch = /^\/api\/pet\/skins\/([^/]+)\/bundle$/.exec(path);
  if (bundleMatch && (method === 'GET' || method === 'HEAD')) {
    let id: string;
    try {
      id = decodeURIComponent(bundleMatch[1]!);
    } catch {
      throw new WebError('桌宠皮肤不存在', 404);
    }
    const bundlePath = petSkinBundlePath(petsDir, id);
    if (!bundlePath) throw new WebError('桌宠皮肤还没生成好或不存在', 404);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': statSync(bundlePath).size,
      'Content-Disposition': `attachment; filename="fitting-${id}.zip"`,
      'Cache-Control': 'no-store',
      ...securityHeaders(),
    });
    res.end(readFileSync(bundlePath));
    return;
  }

  const itemMatch = /^\/api\/pet\/skins\/([^/]+)$/.exec(path);
  if (!itemMatch) {
    sendJson(res, 404, { error: '没有这个接口' });
    return;
  }
  let id: string;
  try {
    id = decodeURIComponent(itemMatch[1]!);
  } catch {
    throw new WebError('桌宠皮肤不存在', 404);
  }
  if (method === 'GET' || method === 'HEAD') {
    const record = getPetSkin(petsDir, id);
    if (!record) throw new WebError('桌宠皮肤不存在', 404);
    sendJson(res, 200, { skin: petSkinPayload(record), budget: budgetOf(deps) });
    return;
  }
  if (method === 'DELETE' && options.allowMutations) {
    if (!isPetSkinId(id)) throw new WebError('桌宠皮肤不存在', 404);
    if (looksetJobsOf(deps).isActive(petJobOwner(deps), id)) {
      throw new WebError('这个桌宠皮肤正在生成，等它完成后再删', 409);
    }
    if (!deletePetSkin(petsDir, id)) throw new WebError('桌宠皮肤不存在', 404);
    sendJson(res, 200, {
      skins: listPetSkins(petsDir).map(petSkinPayload),
      budget: budgetOf(deps),
    });
    return;
  }
  sendJson(res, method === 'DELETE' ? 403 : 405, { error: '不支持的请求方法' });
}

/** 桌宠个人令牌专用路由：只开放 /api/pet/skins*（列表、详情、bundle 下载；写入类方法一律 403）。 */
async function routePet(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  url: URL,
): Promise<void> {
  if (url.pathname === '/api/pet/skins' || url.pathname.startsWith('/api/pet/skins/')) {
    await handlePetSkinsApi(req, res, deps, { allowMutations: false });
    return;
  }
  sendJson(res, 404, { error: '没有这个接口' });
}

/** 本地模式与托管模式共用的路由表；deps 在托管模式下已经是当前用户的作用域。 */
async function route(req: IncomingMessage, res: ServerResponse, deps: ServerDeps, url: URL): Promise<void> {
  const path = url.pathname;
  const isHeadOrGet = req.method === 'GET' || req.method === 'HEAD';
  if (isHeadOrGet && (path === '/' || path === '/index.html')) {
    sendFile(res, join(WEB_DIR, 'index.html'), { noStore: true });
    return;
  }
  if (isHeadOrGet && (path === '/app.js' || path === '/layer-plan.js' || path === '/style.css')) {
    sendFile(res, join(WEB_DIR, path.slice(1)), { noStore: true });
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/model/')) {
    const rest = path.slice('/media/model/'.length);
    const match = /^([^/]+)\/([^/]+)$/.exec(rest);
    if (!match) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    serveModelImage(res, decodeURIComponent(match[1]!), decodeURIComponent(match[2]!), deps);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/fixture/')) {
    serveFixture(res, decodeURIComponent(path.slice('/media/fixture/'.length)), deps.assets);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/run/')) {
    const rest = path.slice('/media/run/'.length);
    const match = /^([^/]+)\/result$/.exec(rest);
    if (!match) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    await serveRunResult(res, decodeURIComponent(match[1]!), deps, url);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/lookset/')) {
    const rest = path.slice('/media/lookset/'.length);
    const match = /^([^/]+)\/([^/]+)$/.exec(rest);
    if (!match) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    await serveLookSetMedia(res, decodeURIComponent(match[1]!), decodeURIComponent(match[2]!), deps, url);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/wardrobe/')) {
    const rest = path.slice('/media/wardrobe/'.length);
    const match = /^([^/]+)\/([^/]+)$/.exec(rest);
    if (!match) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    await serveWardrobeImage(res, decodeURIComponent(match[1]!), decodeURIComponent(match[2]!), deps, url);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/photo-import/')) {
    const rest = path.slice('/media/photo-import/'.length);
    const match = /^([^/]+)\/([^/]+)$/.exec(rest);
    if (!match) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    servePhotoImportAsset(res, match[1]!, match[2]!, deps);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/media/pet/')) {
    const rest = path.slice('/media/pet/'.length);
    const match = /^([^/]+)\/([^/]+)$/.exec(rest);
    if (!match) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    let petId: string;
    let petKey: string;
    try {
      petId = decodeURIComponent(match[1]!);
      petKey = decodeURIComponent(match[2]!);
    } catch {
      sendText(res, 404, '没有这个资源');
      return;
    }
    const mediaPath = petSkinMediaPath(petSkinsDirOf(deps), petId, petKey);
    if (!mediaPath) {
      sendText(res, 404, '没有这个资源');
      return;
    }
    sendFile(res, mediaPath, { noStore: true });
    return;
  }
  if (req.method === 'POST' && path === '/api/models') {
    await handleModelImport(req, res, deps);
    return;
  }
  if (req.method === 'POST' && path.startsWith('/api/models/')) {
    const rest = path.slice('/api/models/'.length);
    const faceDetailMatch = /^([^/]+)\/face-detail$/.exec(rest);
    if (faceDetailMatch) {
      await handleModelFaceDetailSave(req, res, decodeURIComponent(faceDetailMatch[1]!), deps);
      return;
    }
    const importMatch = /^([^/]+)\/poses\/import$/.exec(rest);
    if (importMatch) {
      await handlePoseImport(req, res, decodeURIComponent(importMatch[1]!), deps);
      return;
    }
    const poseMatch = /^([^/]+)\/poses$/.exec(rest);
    if (poseMatch) {
      await handlePoseGenerate(req, res, decodeURIComponent(poseMatch[1]!), deps);
      return;
    }
    const jobMatch = /^([^/]+)\/pose-jobs$/.exec(rest);
    if (jobMatch) {
      await handlePoseJobStart(req, res, decodeURIComponent(jobMatch[1]!), deps);
      return;
    }
  }
  if (req.method === 'PATCH' && path.startsWith('/api/models/')) {
    const rest = path.slice('/api/models/'.length);
    const modelMatch = /^([^/]+)$/.exec(rest);
    if (modelMatch) {
      await handleModelPatch(req, res, decodeURIComponent(modelMatch[1]!), deps);
      return;
    }
  }
  if (req.method === 'DELETE' && path.startsWith('/api/models/')) {
    const rest = path.slice('/api/models/'.length);
    const poseMatch = /^([^/]+)\/poses\/([^/]+)$/.exec(rest);
    if (poseMatch) {
      handlePoseDelete(res, decodeURIComponent(poseMatch[1]!), decodeURIComponent(poseMatch[2]!), deps);
      return;
    }
    const modelMatch = /^([^/]+)$/.exec(rest);
    if (modelMatch) {
      handleModelDelete(res, decodeURIComponent(modelMatch[1]!), deps);
      return;
    }
  }
  if (req.method === 'POST' && path === '/api/wardrobe/batch-delete') {
    await handleWardrobeBatchDelete(req, res, deps);
    return;
  }
  if (path === '/api/photo-import') {
    if (req.method === 'GET') {
      handlePhotoImportCurrent(res, deps);
      return;
    }
  }
  if (req.method === 'POST' && path === '/api/photo-import/tasks') {
    await handlePhotoImportStart(req, res, deps);
    return;
  }
  if (path.startsWith('/api/photo-import/tasks/')) {
    const rest = path.slice('/api/photo-import/tasks/'.length);
    const dismissMatch = /^([^/]+)$/.exec(rest);
    if (dismissMatch && req.method === 'DELETE') {
      handlePhotoImportDismiss(res, decodeURIComponent(dismissMatch[1]!), deps);
      return;
    }
    const imageMatch = /^([^/]+)\/candidates\/([^/]+)\/garment-image$/.exec(rest);
    if (imageMatch && req.method === 'POST') {
      handlePhotoImportGarmentImage(
        res,
        decodeURIComponent(imageMatch[1]!),
        decodeURIComponent(imageMatch[2]!),
        deps,
      );
      return;
    }
    const saveMatch = /^([^/]+)\/candidates\/([^/]+)\/save$/.exec(rest);
    if (saveMatch && req.method === 'POST') {
      handlePhotoImportSave(
        res,
        decodeURIComponent(saveMatch[1]!),
        decodeURIComponent(saveMatch[2]!),
        deps,
      );
      return;
    }
    const candidateMatch = /^([^/]+)\/candidates\/([^/]+)$/.exec(rest);
    if (candidateMatch && req.method === 'PATCH') {
      await handlePhotoImportCandidateUpdate(
        req,
        res,
        decodeURIComponent(candidateMatch[1]!),
        decodeURIComponent(candidateMatch[2]!),
        deps,
      );
      return;
    }
  }
  if (req.method === 'POST' && path === '/api/wardrobe/parse-photo') {
    await handleWardrobePhotoParse(req, res, deps);
    return;
  }
  if (req.method === 'POST' && path === '/api/wardrobe/regenerate-garment') {
    await handleGarmentRegenerate(req, res, deps);
    return;
  }
  if (path === '/api/wardrobe') {
    if (req.method === 'GET') {
      const wardrobe = requireWardrobe(deps);
      const scope = parseWardrobeScope(url.searchParams.get('scope'));
      sendJson(res, 200, wardrobePagePayload(wardrobe.list(scope), parseWardrobeQuery(url), wardrobe.counts()));
      return;
    }
    if (req.method === 'POST') {
      await handleWardrobeImport(req, res, deps);
      return;
    }
  }
  if (path.startsWith('/api/wardrobe/')) {
    const variantsMatch = /^\/api\/wardrobe\/([^/]+)\/variants$/.exec(path);
    if (variantsMatch && req.method === 'POST') {
      await handleWardrobeVariantAdd(req, res, decodeURIComponent(variantsMatch[1]!), deps);
      return;
    }
    const variantMatch = /^\/api\/wardrobe\/([^/]+)\/variants\/([^/]+)$/.exec(path);
    if (variantMatch) {
      const itemId = decodeURIComponent(variantMatch[1]!);
      const variantId = decodeURIComponent(variantMatch[2]!);
      if (req.method === 'PUT') {
        await handleWardrobeVariantUpdate(req, res, itemId, variantId, deps);
        return;
      }
      if (req.method === 'DELETE') {
        handleWardrobeVariantDelete(res, itemId, variantId, deps);
        return;
      }
    }
    const promoteMatch = /^\/api\/wardrobe\/([^/]+)\/promote$/.exec(path);
    if (promoteMatch && req.method === 'POST') {
      handleWardrobePromote(res, decodeURIComponent(promoteMatch[1]!), deps);
      return;
    }
    const itemMatch = /^\/api\/wardrobe\/([^/]+)$/.exec(path);
    if (itemMatch) {
      const id = decodeURIComponent(itemMatch[1]!);
      if (req.method === 'GET') {
        const wardrobe = requireWardrobe(deps);
        const item = wardrobe.get(id);
        if (!item) throw new WebError('衣柜里没有这件衣服', 404);
        sendJson(res, 200, { item: wardrobePayload(item) });
        return;
      }
      if (req.method === 'PUT') {
        await handleWardrobeUpdate(req, res, id, deps);
        return;
      }
      if (req.method === 'DELETE') {
        handleWardrobeDelete(res, id, deps);
        return;
      }
    }
  }
  if (path === '/api/settings/relay') {
    if (req.method === 'PUT') {
      await handleRelaySettingsSave(req, res, deps);
      return;
    }
    if (req.method === 'DELETE') {
      handleRelaySettingsReset(res, deps);
      return;
    }
  }
  if (await handleRelayProfilesRoute(req, res, path, deps)) return;
  if (path === '/api/history') {
    if (req.method === 'GET') {
      const page = historyPage(deps, parseHistoryQuery(url));
      sendJson(res, 200, { items: page.items, hasMore: page.hasMore, counts: page.counts });
      return;
    }
  }
  if (req.method === 'POST' && path === '/api/history/batch-delete') {
    await handleHistoryBatchDelete(req, res, url, deps);
    return;
  }
  const shapeRepairMatch = /^\/api\/history\/([^/]+)\/shape-repair$/.exec(path);
  if (shapeRepairMatch && req.method === 'POST') {
    await handleShapeRepair(res, decodeURIComponent(shapeRepairMatch[1]!), deps);
    return;
  }
  const historyDeleteMatch = /^\/api\/history\/([^/]+)$/.exec(path);
  if (historyDeleteMatch && req.method === 'DELETE') {
    handleHistoryDelete(res, decodeURIComponent(historyDeleteMatch[1]!), url, deps);
    return;
  }
  if (historyDeleteMatch && req.method === 'GET') {
    handleHistoryGet(res, decodeURIComponent(historyDeleteMatch[1]!), deps);
    return;
  }
  if (req.method === 'GET' && path === '/api/bootstrap') {
    sendJson(res, 200, bootstrap(deps));
    return;
  }
  if (req.method === 'GET' && path === '/api/pose-jobs') {
    handlePoseJobList(res, deps);
    return;
  }
  if (req.method === 'GET' && path === '/api/tryon-jobs') {
    handleTryonJobList(res, deps);
    return;
  }
  if (req.method === 'POST' && path === '/api/tryon-jobs') {
    await handleTryonJobStart(req, res, deps);
    return;
  }
  if (req.method === 'POST' && path === '/api/looksets/ootd') {
    await handleOotdCreate(req, res, deps);
    return;
  }
  if (req.method === 'POST' && path === '/api/looksets/prebuy') {
    await handlePrebuyCreate(req, res, deps);
    return;
  }
  if (req.method === 'GET' && path === '/api/looksets') {
    handleLookSetList(res, url, deps);
    return;
  }
  if (path.startsWith('/api/looksets/')) {
    const retryMatch = /^\/api\/looksets\/([^/]+)\/retry$/.exec(path);
    if (retryMatch && req.method === 'POST') {
      await handleOotdRetry(res, decodeURIComponent(retryMatch[1]!), deps);
      return;
    }
    const proposalsMatch = /^\/api\/looksets\/([^/]+)\/proposals$/.exec(path);
    if (proposalsMatch && req.method === 'POST') {
      await handlePrebuyProposals(res, decodeURIComponent(proposalsMatch[1]!), deps);
      return;
    }
    const wardrobeMatch = /^\/api\/looksets\/([^/]+)\/wardrobe$/.exec(path);
    if (wardrobeMatch && req.method === 'POST') {
      await handlePrebuySaveWardrobe(res, decodeURIComponent(wardrobeMatch[1]!), deps);
      return;
    }
    const planMatch = /^\/api\/looksets\/([^/]+)\/plan$/.exec(path);
    if (planMatch && req.method === 'POST') {
      await handleOotdPlan(res, decodeURIComponent(planMatch[1]!), deps);
      return;
    }
    const renderMatch = /^\/api\/looksets\/([^/]+)\/render$/.exec(path);
    if (renderMatch && req.method === 'POST') {
      await handleLookSetRender(req, res, decodeURIComponent(renderMatch[1]!), deps);
      return;
    }
    const shotSpriteMatch = /^\/api\/looksets\/([^/]+)\/shots\/([^/]+)\/sprite$/.exec(path);
    if (shotSpriteMatch && req.method === 'POST') {
      await handleOotdShotSprite(
        res,
        decodeURIComponent(shotSpriteMatch[1]!),
        decodeURIComponent(shotSpriteMatch[2]!),
        deps,
      );
      return;
    }
    const getMatch = /^\/api\/looksets\/([^/]+)$/.exec(path);
    if (getMatch && req.method === 'GET') {
      handleLookSetGet(res, decodeURIComponent(getMatch[1]!), deps);
      return;
    }
    if (getMatch && req.method === 'PATCH') {
      await handleLookSetPatch(req, res, decodeURIComponent(getMatch[1]!), deps);
      return;
    }
  }
  if (req.method === 'POST' && path === '/api/product-imports') {
    await handleProductImport(req, res, deps);
    return;
  }
  if (req.method === 'GET' && path.startsWith('/api/product-imports/')) {
    const match = /^\/api\/product-imports\/([^/]+)\/images\/([^/]+)$/.exec(path);
    if (match) {
      let importId: string;
      let imageId: string;
      try {
        importId = decodeURIComponent(match[1]!);
        imageId = decodeURIComponent(match[2]!);
      } catch {
        throw new ProductImportError('IMPORT_NOT_FOUND', 404, '解析结果不存在，请重新解析商品链接');
      }
      handleProductImportImage(res, importId, imageId, url.searchParams.get('size'), deps);
      return;
    }
  }
  if (req.method === 'POST' && path === '/api/tryon') {
    await handleTryon(req, res, deps);
    return;
  }
  if (path === '/api/pet/sources') {
    if (!isHeadOrGet) {
      sendJson(res, 405, { error: '不支持的请求方法' });
      return;
    }
    sendJson(res, 200, petSourcesPage(deps, parsePetSourcesQuery(url)));
    return;
  }
  if (path === '/api/pet/skins' || path.startsWith('/api/pet/skins/')) {
    await handlePetSkinsApi(req, res, deps, { allowMutations: true });
    return;
  }
  sendText(res, 404, '没有这个页面');
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${WEB_HOST}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // 静态页面、静态资源和健康检查：两种模式都无需登录；HEAD 按 HTTP 语义与 GET 同响应（body 由 Node 丢弃）。
  const isHeadOrGet = method === 'GET' || method === 'HEAD';
  if (isHeadOrGet && (path === '/' || path === '/index.html')) {
    sendFile(res, join(WEB_DIR, 'index.html'), { noStore: true });
    return;
  }
  if (isHeadOrGet && (path === '/app.js' || path === '/layer-plan.js' || path === '/style.css')) {
    sendFile(res, join(WEB_DIR, path.slice(1)), { noStore: true });
    return;
  }
  if (isHeadOrGet && path === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }

  const hosted = deps.hosted;
  if (!hosted) {
    await route(req, res, deps, url);
    return;
  }

  // 桌宠个人令牌（Authorization: Bearer）：只开放 /api/pet/*，不要求 Cookie，也不走浏览器
  // Origin / X-FR-Client 校验；令牌不能访问其他接口。
  if (path.startsWith('/api/pet/') && req.headers.authorization) {
    const petUser = getPetTokenUser(hosted.db, req.headers.authorization);
    if (!petUser) {
      sendJson(res, 401, { error: '桌宠令牌无效或已撤销' });
      return;
    }
    await routePet(req, res, scopedDeps(deps, petUser), url);
    return;
  }

  // 托管模式：非 GET 请求先过跨站防护，再查会话。
  if (method !== 'GET' && method !== 'HEAD' && !checkMutationGuards(req.headers, hosted.appOrigin)) {
    sendJson(res, 403, { error: '请求来源校验失败' });
    return;
  }
  if (method === 'POST' && path === '/api/auth/login') {
    await handleHostedLogin(req, res, hosted);
    return;
  }

  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? '';
  const user = getSessionUser(hosted.db, token);
  if (!user) {
    sendJson(res, 401, { error: '请先登录' });
    return;
  }

  if (method === 'POST' && path === '/api/auth/logout') {
    handleHostedLogout(req, res, hosted);
    return;
  }
  if (method === 'GET' && path === '/api/me') {
    sendJson(res, 200, { user: userPayload(hosted, user) });
    return;
  }
  if (method === 'PATCH' && path === '/api/me/password') {
    await handlePasswordChange(req, res, user, hosted);
    return;
  }
  if (path.startsWith('/api/admin/')) {
    if (!user.isAdmin) {
      sendJson(res, 403, { error: '需要管理员权限' });
      return;
    }
    await handleAdmin(req, res, url, user, hosted);
    return;
  }
  if (user.mustChangePassword) {
    sendJson(res, 403, { error: '首次登录请先修改密码', code: 'password_change_required' });
    return;
  }
  if (path === '/api/pet-tokens' || path.startsWith('/api/pet-tokens/')) {
    await handlePetTokens(req, res, path, hosted, user);
    return;
  }
  if (path === '/api/me/model') {
    if (method === 'PUT') {
      await handleMyModelSave(req, res, user, deps);
      return;
    }
    sendJson(res, 405, { error: '不支持的请求方法' });
    return;
  }
  if (
    path === '/api/settings/relay' ||
    path === RELAY_PROFILES_PATH ||
    path.startsWith(`${RELAY_PROFILES_PATH}/`)
  ) {
    if (!user.isAdmin) {
      sendJson(res, 403, { error: '需要管理员权限' });
      return;
    }
    if (path === '/api/settings/relay') {
      if (method === 'PUT') {
        await handleRelaySettingsSave(req, res, deps);
        return;
      }
      if (method === 'DELETE') {
        handleRelaySettingsReset(res, deps);
        return;
      }
      sendJson(res, 405, { error: '不支持的请求方法' });
      return;
    }
    if (await handleRelayProfilesRoute(req, res, path, deps)) return;
    sendJson(res, 404, { error: '没有这个接口' });
    return;
  }

  await route(req, res, scopedDeps(deps, user), url);
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (error instanceof ProductImportError) {
    const headers: Record<string, string> = {};
    if (error.retryAfter !== undefined) headers['Retry-After'] = String(error.retryAfter);
    const payload: Record<string, unknown> = { code: error.code, error: error.message };
    if (error.fallback) payload.fallback = error.fallback;
    if (error.retryAfter !== undefined) payload.retryAfter = error.retryAfter;
    if (error.status >= 500 && error.code !== 'IMPORT_DISABLED') console.error(`[product-import] ${error.code}`);
    sendJson(res, error.status, payload, headers);
    return;
  }
  const status =
    error instanceof WebError ||
    error instanceof RunBlockedError ||
    error instanceof ModelError ||
    error instanceof RelaySettingsError ||
    error instanceof RelayProfileNotFoundError ||
    error instanceof UserError ||
    error instanceof QuotaExceededError ||
    error instanceof LookSetJobConflictError ||
    error instanceof PhotoImportJobError ||
    error instanceof ShapeActionError
      ? error.status
      : 500;
  const message = error instanceof Error ? error.message : String(error);
  if (status >= 500) console.error(`[preview] ${message}`);
  const payload = error instanceof WebError && error.details ? { ...error.details, error: message } : { error: message };
  sendJson(res, status, payload);
}

function productImportEnabled(): boolean {
  // 商品链接抓图（爬虫）功能已停用，代码保留便于恢复；恢复时删掉下面这行 return false，
  // 由 PRODUCT_IMPORT_ENABLED 环境变量控制（默认开启）。
  return false;
  // const raw = process.env.PRODUCT_IMPORT_ENABLED?.trim().toLowerCase();
  // return raw !== '0' && raw !== 'false' && raw !== 'off';
}

function createDefaultProductImports(deps: ServerDeps): ProductImportServiceLike | false {
  if (!productImportEnabled()) return false;
  const rootDir = deps.hosted
    ? join(deps.hosted.dataDir, 'product-imports')
    : join(RUNS_DIR, 'product-imports');
  const service = new ProductImportService({ store: new ProductImportStore(rootDir) });
  service.cleanup();
  return service;
}

export function createPreviewServer(provided: ServerDeps): Server {
  // 托管模式未显式注入时，用数据库里的全局设置覆盖 .env 默认值（caller 也可提前注入）。
  let deps = provided;
  if (deps.hosted && !deps.wardrobeStores) {
    const { db, dataDir } = deps.hosted;
    deps = {
      ...deps,
      wardrobeStores: new WardrobeStoreRegistry((userId) => createUserWardrobeStore(db, dataDir, userId)),
    };
  }
  if (deps.hosted && !deps.settings) {
    const settings = new DbRelaySettingsStore(deps.hosted.db, { ...deps.config.relay });
    applyRelaySettings(deps.config, settings);
    deps = { ...deps, settings };
  }
  if (deps.hosted && !deps.relayProfiles) {
    deps = { ...deps, relayProfiles: new DbRelayProfileStore(deps.hosted.db) };
  }
  if (deps.productImports === undefined) {
    deps = { ...deps, productImports: createDefaultProductImports(deps) };
  }
  return createServer((req, res) => {
    void handleRequest(req, res, deps).catch((error: unknown) => sendError(res, error));
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const assets = loadAssets();
  // .env 解析结果作为默认值；settings.local.json（预览页“模型设置”保存）覆盖它。
  const settings = new RelaySettingsStore(SETTINGS_FILE, { ...config.relay });
  applyRelaySettings(config, settings);
  // 已保存的模型设置配置放独立文件，避免恢复 .env 时连带清掉。
  const relayProfiles = new FileRelayProfileStore();
  const portRaw = process.env.M0_WEB_PORT?.trim();
  const port = portRaw ? Number(portRaw) : WEB_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('M0_WEB_PORT 必须是 1-65535 的整数');
  }

  const wardrobe = new WardrobeStore();
  const server = createPreviewServer({
    config,
    assets,
    models: new ModelStore(),
    wardrobe,
    settings,
    relayProfiles,
  });
  // 端口被占用时给出可操作的中文提示，而不是直接抛 EADDRINUSE。
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`启动失败：端口 ${port} 已被占用。请先停止旧进程，或用 M0_WEB_PORT 换一个端口。`);
    } else {
      console.error(`启动失败：${error.message}`);
    }
    process.exitCode = 1;
  });
  server.listen(port, WEB_HOST, () => {
    const budget = budgetSnapshot();
    console.log(`M0 本地预览已启动：http://${WEB_HOST}:${port}`);
    console.log(`试衣模型：${config.relay.model} · ${config.relay.protocol} · ${config.relay.version} · 每次预估 ¥${relayEstimateCostCny(config.relay).toFixed(2)}`);
    console.log(`中转 Key：${config.relay.apiKey ? '已配置' : '未配置（试衣会被拒绝）'}`);
    console.log(`账本累计预估花费：¥${budget.reservedCny.toFixed(2)}（只记录，不设上限）`);
    console.log('只监听本机 127.0.0.1；按 Ctrl+C 停止。');
    // 本地模式只有一份衣柜，也按同样的保留规则每日清理到期临时单品。
    startDailySchedule({
      log: (line) => console.log(line),
      run: () => {
        const result = wardrobe.pruneExpired();
        if (result.deleted.length > 0) {
          console.log(`[wardrobe-retention] 清理到期临时单品：items=${result.deleted.length}`);
        }
      },
    });
  });
}

// 只有直接运行 src/web.ts 时才启动服务；被测试 import 时只导出函数。
if (process.argv[1] && resolve(process.argv[1]) === resolve(join(ROOT, 'src/web.ts'))) {
  main().catch((error) => {
    console.error(`启动失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
