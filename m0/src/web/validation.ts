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

import { WEB_HOST, WEB_PORT, WEB_DIR, UPLOADS_DIR, LOOKSETS_DIR, MAX_BODY_BYTES, HISTORY_PAGE_SIZE, HISTORY_MAX_LIMIT, HISTORY_QUERY_MAX_LENGTH, WARDROBE_PAGE_SIZE, WARDROBE_MAX_LIMIT, WARDROBE_QUERY_MAX_LENGTH, WEB_PERSONS, WEB_GARMENTS, WebError, clientIp, relayCatalog, relayConfigForChoice, imageSizeCatalogPayload, publicRelayPayload, budgetOf, requireWardrobe, requireModels, requireSettings, requireRelayProfiles, relayPayload, shapeCheckPayload, visionPayload, relayPublicPayload, posePayload, modelPayload, wardrobeImageUrl, wardrobePayload, wardrobePagePayload, securityHeaders, sendJson, sendText, mediaTypeFor, sendFile, readThumbWidth, sendImageWithOptionalThumb, readBody, safeRunFile, resultDownloadFilename, SAFE_RUN_DIR_ID, removeRunDir, poseJobsCache, poseJobsFor, jobsOf, photoImportJobsCache, photoImportJobsFor, photoImportJobsOf, tryonJobsCache, tryonJobsFor, tryonJobsOf, lookSetsCache, lookSetsOf, looksetJobsCache, looksetJobsFor, looksetJobsOf, ownerKeyOf, productImportOwner, RELAY_PROFILES_PATH, round4 } from './core.ts';
import type { WebPerson, WebGarment, PoseGenerateFn, HostedConfig, ServerDeps, HistoryDeleteScope } from './core.ts';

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

export interface SelectedUpperEntry {
  source: LayerAssignment['source'];
  id?: string;
  key: string;
  profile: GarmentLayerProfile;
}

/** 网页请求错误：status 直接映射为 HTTP 状态码。 */

export function asObject(value: unknown): Record<string, unknown> {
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

export function makeWebId(): string {
  // executeCase 会在 caseId 后面再拼时间戳生成 runId，这里只保留短随机后缀避免重复。
  return `web-${Math.random().toString(36).slice(2, 8)}`;
}

export function safeFilename(name: string | undefined): string {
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

export function wardrobeDetail(
  item: WardrobeItem,
  variant: WardrobeVariant,
  attributes: GarmentAttributes | undefined,
): string {
  return describeGarmentDetail(item.subcategory, variant.color, attributes, variant.pattern);
}

export const OUTERWEAR_WEAR_LABELS: Record<OuterwearWearStyle, string> = {
  open: '敞开',
  closed: '扣上/拉上',
  'half-open': '半开',
};

/** 查找某件选中外套的临时穿着方式；未指定时返回 undefined，提示词按敞开处理。 */

export function outerwearWearStyleOf(
  selection: TryonSelection,
  source: OuterwearWearSelection['source'],
  id?: string,
): OuterwearWearStyle | undefined {
  return (selection.outerwearWear ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

export const BAG_CARRY_LABELS: Record<BagCarryStyle, string> = {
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

export function bagCarryStyleOf(
  selection: TryonSelection,
  source: BagCarrySelection['source'],
  id?: string,
): BagCarryStyle | undefined {
  return (selection.bagCarry ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

export const SCARF_WEAR_LABELS: Record<ScarfWearStyle, string> = {
  draped: '搭在颈后',
  looped: '绕颈一圈',
  knotted: '颈前打结',
  shawl: '当披肩披',
};

/** 查找某件选中围巾 / 披肩的临时穿法；未指定时返回 undefined，提示词保持通用摆法。 */

export function scarfWearStyleOf(
  selection: TryonSelection,
  source: ScarfWearSelection['source'],
  id?: string,
): ScarfWearStyle | undefined {
  return (selection.scarfWear ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

export const TIE_WEAR_LABELS: Record<TieWearStyle, string> = {
  classic: '标准系法',
  loose: '松开领口',
};

/** 查找某件选中领带的临时系法；未指定时返回 undefined，提示词保持通用系法。 */

export function tieWearStyleOf(
  selection: TryonSelection,
  source: TieWearSelection['source'],
  id?: string,
): TieWearStyle | undefined {
  return (selection.tieWear ?? []).find(
    (entry) => entry.source === source && (source === 'upload' || entry.id === id),
  )?.style;
}

/** 查找某件选中单品的本次版型微调；未设置时返回 undefined。 */

export function fitAdjustmentOf(
  selection: TryonSelection,
  source: FitAdjustmentSource,
  id?: string,
): FitAdjustment | undefined {
  const entry = (selection.fitAdjustments ?? []).find(
    (item) => item.source === source && (source === 'upload' || item.id === id),
  );
  return normalizeFitAdjustment(entry);
}

export function hasFitAdjustment(adjustment: FitAdjustment | undefined): adjustment is FitAdjustment {
  return normalizeFitAdjustment(adjustment) !== undefined;
}

/** 本次试衣给某件单品设置的穿法 / 携带方式 / 版型微调中文标签；没有设置时返回空串。 */

export function styleLabelOf(selection: TryonSelection, source: 'builtin' | 'wardrobe' | 'upload', id?: string): string {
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

export function toRootRelative(absolute: string): string {
  const resolved = resolve(absolute);
  const rel = relative(resolve(ROOT), resolved);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.replaceAll('\\', '/');
  // 托管模式的用户目录可能在 m0 之外：保留绝对路径（正斜杠），由 allowedRoots 放行。
  return resolved.replaceAll('\\', '/');
}

export interface HistoryQuery {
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

export const HISTORY_BATCH_DELETE_MAX = 500;

/** 批量删除历史的请求体：{ ids: string[] }。仿衣柜批量删除：非空、去重、上限 500。 */

export function parseHistoryBatchDelete(body: unknown): string[] {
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

export function wardrobeFields(root: Record<string, unknown>): Record<string, unknown> {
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

export function wardrobeSlotLabel(slot: WardrobeSlot): string {
  if (slot === 'front') return '正面图';
  if (slot === 'back') return '背面图';
  if (slot === 'source') return '原图';
  return `细节图 ${slot.slice('detail-'.length)}`;
}

export function parseWardrobeScope(value: unknown): WardrobeScope {
  if (value === undefined || value === null) return 'permanent';
  if (typeof value !== 'string') throw new WebError('scope 只允许 permanent 或 temporary');
  const scope = value.trim();
  if (!scope) return 'permanent';
  if (!isWardrobeScope(scope)) throw new WebError('scope 只允许 permanent 或 temporary');
  return scope;
}

/** 解析衣柜导入请求：正面图必填，背面图可选，细节最多 4 张；字段与品类走 wardrobe.ts 校验。 */

export function parseWardrobeImport(body: unknown): {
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

export function parseDataUrlImage(value: unknown, label: string): Buffer {
  if (typeof value !== 'string' || !value) throw new WebError(`请上传${label}`);
  try {
    return decodeUploadDataUrl(value);
  } catch (error) {
    throw new WebError(`${label}：${(error as Error).message}`, error instanceof WebError ? error.status : 400);
  }
}

export function parseWardrobeImageChanges(root: Record<string, unknown>): WardrobeImageChanges {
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

export function parseWardrobeUpdate(body: unknown): { input: Record<string, unknown>; imageChanges: WardrobeImageChanges } {
  const root = asObject(body);
  return { input: wardrobeFields(root), imageChanges: parseWardrobeImageChanges(root) };
}

export function parseVariantImageUpload(root: Record<string, unknown>): WardrobeImageInput {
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

export const WARDROBE_BATCH_DELETE_MAX = 500;

export function parseWardrobeBatchDelete(body: unknown): string[] {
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

export function candidateTextPatch(value: unknown, field: string): string | undefined | null {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new WebError(`${field} 必须是字符串`);
  const trimmed = value.trim().replace(/\s+/g, ' ').slice(0, 40);
  return trimmed || null;
}

export function parseVersionPatch(raw: unknown): RelaySettingsPatch['version'] {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new WebError('version 必须是 flare、sunburst、standard、highspeed 或 auto');
  const value = raw.trim();
  if (value === '' || value === 'auto') return '';
  if (value === 'flare' || value === 'sunburst' || value === 'standard' || value === 'highspeed') return value;
  throw new WebError('version 只允许 flare、sunburst、standard、highspeed 或 auto');
}

export function parseProtocolPatch(raw: unknown): RelaySettingsPatch['protocol'] {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new WebError('protocol 必须是 media、gemini、openai-images、openai-images-sync 或 auto');
  const value = raw.trim();
  if (value === '' || value === 'auto') return '';
  if (isRelayProtocol(value)) return value;
  throw new WebError('protocol 只允许 media、gemini、openai-images、openai-images-sync 或 auto');
}

export function parseVisionProtocolPatch(raw: unknown): RelaySettingsPatch['visionProtocol'] {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new WebError('visionProtocol 必须是 openai-chat、gemini 或 auto');
  const value = raw.trim();
  if (value === '' || value === 'auto') return '';
  if (isVisionProtocol(value)) return value;
  throw new WebError('visionProtocol 只允许 openai-chat、gemini 或 auto');
}

export function parseVisionModelsPatch(raw: unknown): RelaySettingsPatch['visionModels'] {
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

export function readRelayApiKeyInput(root: Record<string, unknown>): string | undefined {
  if (root.apiKey === undefined) return undefined;
  if (typeof root.apiKey !== 'string') throw new WebError('apiKey 必须是文本');
  return normalizeApiKey(root.apiKey) || undefined;
}

export function readRelayVisionApiKeyInput(root: Record<string, unknown>): string | undefined {
  if (root.visionApiKey === undefined) return undefined;
  if (typeof root.visionApiKey !== 'string') throw new WebError('visionApiKey 必须是文本');
  return normalizeApiKey(root.visionApiKey) || undefined;
}

export function readVisionApiKeyProfileRef(root: Record<string, unknown>): string | undefined {
  if (root.visionApiKeyFromProfileId === undefined) return undefined;
  if (typeof root.visionApiKeyFromProfileId !== 'string') {
    throw new WebError('visionApiKeyFromProfileId 必须是文本');
  }
  const id = root.visionApiKeyFromProfileId.trim();
  return id || undefined;
}

export function readClearVisionApiKey(root: Record<string, unknown>): boolean {
  if (root.clearVisionApiKey === undefined) return false;
  if (typeof root.clearVisionApiKey !== 'boolean') {
    throw new WebError('clearVisionApiKey 必须是布尔值');
  }
  return root.clearVisionApiKey;
}

export type VisionKeyCommand =
  | { kind: 'keep' }
  | { kind: 'set'; apiKey: string }
  | { kind: 'clear' }
  | { kind: 'profile'; profileId: string };

/** 解析保存请求里的视觉 Key 指令；设置、清除、引用配置三者互斥。 */

export function parseVisionKeyCommand(root: Record<string, unknown>): VisionKeyCommand {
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

export function findVisionKeySource(
  profiles: readonly RelayProfileRecord[],
  profileId: string,
): RelayProfileRecord {
  const source = profiles.find((item) => item.id === profileId);
  if (!source) throw new WebError('读取的配置已不存在，请重新读取', 400);
  return source;
}

/** 保存当前生效设置时解析视觉 Key：引用配置时精确复制其专用 Key，没有则清除。 */

export function resolveVisionKeyForSettings(
  command: Extract<VisionKeyCommand, { kind: 'profile' }>,
  profiles: readonly RelayProfileRecord[],
): { kind: 'set'; apiKey: string } | { kind: 'clear' } {
  const source = findVisionKeySource(profiles, command.profileId);
  return source.visionApiKey
    ? { kind: 'set', apiKey: source.visionApiKey }
    : { kind: 'clear' };
}

/** 保存配置快照时解析视觉 Key：未下指令则复制当前生效的专用 Key。 */

export function resolveVisionKeyForProfile(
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

export function readApiKeyProfileRef(root: Record<string, unknown>): string | undefined {
  if (root.apiKeyFromProfileId === undefined) return undefined;
  if (typeof root.apiKeyFromProfileId !== 'string') {
    throw new WebError('apiKeyFromProfileId 必须是文本');
  }
  const id = root.apiKeyFromProfileId.trim();
  return id || undefined;
}

/** 配置保存时的 Key 来源：表单新输入 → 当前读取的配置 → 当前生效 Key。 */

export function resolveRelayProfileApiKey(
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

export const ADMIN_RUNS_MAX_LIMIT = 200;

export const ADMIN_RUNS_QUERY_MAX_LENGTH = 100;

/**
 * 解析 keyset 分页参数：limit（1..maxLimit）与 beforeStartedAt/beforeRunId 游标。
 * 非法值抛 WebError(400)；管理员生图记录与普通用户历史结果共用。
 */

export function parseKeysetQuery(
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

export function parseAdminRunsFilter(url: URL): AdminRunFilter {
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

export function parseIsoParam(raw: string, name: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new WebError(`${name} 必须是 ISO 时间`);
  return new Date(time).toISOString();
}

/** 解析普通用户历史结果的查询参数；非法值抛 WebError(400)。 */

export function parseHistoryQuery(url: URL): HistoryQuery {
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

export function parseWardrobeQuery(url: URL): WardrobeQuery {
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
