import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadAssets } from '../../assets.ts';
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
} from '../../auth.ts';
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
} from '../../config.ts';
import { ensureThumb, parseThumbWidth, THUMB_CACHE_CONTROL } from '../../thumbs.ts';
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
} from '../../sizes.ts';
import type { Db } from '../../db.ts';
import sharp from 'sharp';
import {
  cropIdentityHeadshot,
  faceDetailBoxFromHeadBox,
  normalizeFaceDetailBox,
  normalizeUploadImage,
  UPLOAD_MAX_BYTES,
} from '../../image-prep.ts';
import {
  checkModelPhoto as defaultCheckModelPhoto,
  type ModelPhotoCheckFn,
  type ModelPhotoCheckResult,
} from '../../model-photo-check.ts';
import { findPosePreset, makeCustomPosePreset, POSE_PRESETS, type PosePreset } from '../../model-presets.ts';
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
} from '../../models.ts';
import { assertPoseReady, runPoseGeneration } from '../../pose-gen.ts';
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
} from '../../garment-attributes.ts';
import { isGarmentLayer, solveUpperLayerPlacement } from '../../tryon-layers.ts';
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
} from '../../garment-fit-adjust.ts';
import {
  runGarmentImageGeneration,
  type GarmentGenerationOutcome,
} from '../../garment-gen.ts';
import {
  runWardrobeVisionParse,
  type VisionParseOutcome,
} from '../../wardrobe-vision.ts';
import {
  streamWardrobeVisionParse,
  type VisionStreamEvent,
  type VisionStreamParseInput,
} from '../../wardrobe-vision-stream.ts';
import {
  markPoseJobFatal,
  PoseJobConflictError,
  PoseJobRegistry,
  type PoseJobItemSpec,
} from '../../pose-jobs.ts';
import {
  PhotoImportJobError,
  PhotoImportRegistry,
  type PhotoImportGarmentInput,
  type PhotoImportRunners,
  type PhotoImportWardrobeInput,
} from '../../photo-import-jobs.ts';
import { budgetSnapshot, checkRunPrerequisites, RunBlockedError, runCaseChecked } from '../../run-service.ts';
import { planTryonChain, type CasePlan, type TryonChainPlan } from '../../plan.ts';
import { executeTryonChain, type ExecuteTryonChainOptions } from '../../relay-chain.ts';
import { ProductImportError } from '../../product-import/errors.ts';
import { ProductImportService, type ProductImportServiceLike } from '../../product-import/service.ts';
import { ProductImportStore } from '../../product-import/store.ts';
import { loadRunRecords, writeReport } from '../../report.ts';
import { AssetUrlResolver, executeCase } from '../../runner.ts';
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
} from '../../run-store.ts';
import {
  runShapeRepairAction,
  shapeRepairAvailable,
  ShapeActionError,
} from '../../shape-action.ts';
import type { ShapeRepairExecutor, ShapeVisionExecutor } from '../../shape-check.ts';
import {
  TryonJobConflictError,
  TryonJobNotFoundError,
  TryonJobRegistry,
  type TryonJob,
  type TryonJobResult,
} from '../../tryon-jobs.ts';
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
} from '../../settings.ts';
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
} from '../../relay-profiles.ts';
import { RUNS_DIR } from '../../ledger.ts';
import { describeError } from '../../http.ts';
import {
  LookSetJobConflictError,
  LookSetJobRegistry,
  markLookSetJobFatal,
  type LookSetJobRun,
  type LookSetJobRunItem,
} from '../../lookset-jobs.ts';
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
} from '../../looksets.ts';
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
} from '../../prebuy.ts';
import { composeOotdCard, composeOotdPlanCard } from '../../ootd-card.ts';
import { composeOotdAnimation } from '../../ootd-anim.ts';
import { generateOotdPlan, type OotdPlanInput, type OotdPlanOutcome } from '../../ootd-plan.ts';
import {
  assertOotdSpriteReady,
  composeOotdSpriteGif,
  OOTD_SPRITE_FRAME_MS,
  ootdSpriteInputKey,
  runOotdShotSprite,
  type OotdShotSpriteInput,
  type OotdShotSpriteOutcome,
} from '../../ootd-sprite.ts';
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
} from '../../ootd.ts';
import { startDailySchedule } from '../../retention.ts';
import {
  createUserModelStore,
  createUserWardrobeStore,
  userPaths,
} from '../../user-data.ts';
import { WardrobeStoreRegistry } from '../../wardrobe-registry.ts';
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
} from '../../users.ts';
import {
  MAX_TRYON_GARMENTS,
  TryonRuleError,
  validateTryonCategories,
} from '../../tryon-rules.ts';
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
} from '../../wardrobe.ts';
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
} from '../../types.ts';
import {
  loadLocalDerivedRuns,
  summarizeOotdDerivedCost,
  type OotdDerivedCost,
} from '../../ootd-cost.ts';

import { WEB_HOST, WEB_PORT, WEB_DIR, UPLOADS_DIR, LOOKSETS_DIR, MAX_BODY_BYTES, HISTORY_PAGE_SIZE, HISTORY_MAX_LIMIT, HISTORY_QUERY_MAX_LENGTH, WARDROBE_PAGE_SIZE, WARDROBE_MAX_LIMIT, WARDROBE_QUERY_MAX_LENGTH, WEB_PERSONS, WEB_GARMENTS, WebError, clientIp, findRunRecord, relayCatalog, relayConfigForChoice, imageSizeCatalogPayload, publicRelayPayload, budgetOf, requireWardrobe, requireModels, requireSettings, requireRelayProfiles, relayPayload, shapeCheckPayload, visionPayload, relayPublicPayload, posePayload, modelPayload, wardrobeImageUrl, wardrobePayload, wardrobePagePayload, securityHeaders, sendJson, sendText, mediaTypeFor, sendFile, readThumbWidth, sendImageWithOptionalThumb, readBody, safeRunFile, resultDownloadFilename, SAFE_RUN_DIR_ID, removeRunDir, poseJobsCache, poseJobsFor, jobsOf, photoImportJobsCache, photoImportJobsFor, photoImportJobsOf, tryonJobsCache, tryonJobsFor, tryonJobsOf, lookSetsCache, lookSetsOf, looksetJobsCache, looksetJobsFor, looksetJobsOf, ownerKeyOf, productImportOwner, RELAY_PROFILES_PATH, round4 } from '../core.ts';
import type { WebPerson, WebGarment, PoseGenerateFn, HostedConfig, ServerDeps, HistoryDeleteScope } from '../core.ts';
import { asObject, parseTryonSelection, decodeUploadDataUrl, makeWebId, safeFilename, wardrobeDetail, OUTERWEAR_WEAR_LABELS, outerwearWearStyleOf, BAG_CARRY_LABELS, bagCarryStyleOf, SCARF_WEAR_LABELS, scarfWearStyleOf, TIE_WEAR_LABELS, tieWearStyleOf, fitAdjustmentOf, hasFitAdjustment, styleLabelOf, buildTryonCase, toRootRelative, HISTORY_BATCH_DELETE_MAX, parseHistoryBatchDelete, wardrobeFields, wardrobeSlotLabel, parseWardrobeScope, parseWardrobeImport, parseDataUrlImage, parseWardrobeImageChanges, parseWardrobeUpdate, parseVariantImageUpload, WARDROBE_BATCH_DELETE_MAX, parseWardrobeBatchDelete, candidateTextPatch, parseVersionPatch, parseProtocolPatch, parseVisionProtocolPatch, parseVisionModelsPatch, readRelayApiKeyInput, readRelayVisionApiKeyInput, readVisionApiKeyProfileRef, readClearVisionApiKey, parseVisionKeyCommand, findVisionKeySource, resolveVisionKeyForSettings, resolveVisionKeyForProfile, readApiKeyProfileRef, resolveRelayProfileApiKey, ADMIN_RUNS_MAX_LIMIT, ADMIN_RUNS_QUERY_MAX_LENGTH, parseKeysetQuery, parseAdminRunsFilter, parseIsoParam, parseHistoryQuery, parseWardrobeQuery } from '../validation.ts';
import type { UploadPayload, OuterwearWearSelection, BagCarrySelection, ScarfWearSelection, TieWearSelection, FitAdjustmentEntry, LayerAssignment, WardrobeSelection, TryonSelection, SelectedUpperEntry, BuiltTryon, HistoryQuery, VisionKeyCommand } from '../validation.ts';

export function handleRelayProfileList(res: ServerResponse, deps: ServerDeps): void {
  const profiles = requireRelayProfiles(deps).load();
  sendJson(res, 200, { profiles: profiles.map(relayProfilePayload) });
}

export function handleRelayProfileGet(res: ServerResponse, id: string, deps: ServerDeps): void {
  const profile = requireRelayProfiles(deps).load().find((item) => item.id === id);
  if (!profile) throw new RelayProfileNotFoundError();
  sendJson(res, 200, { profile: relayProfilePayload(profile) });
}

export async function handleRelayProfileCreate(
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

export async function handleRelayProfileUpdate(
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

export function handleRelayProfileDelete(res: ServerResponse, id: string, deps: ServerDeps): void {
  const store = requireRelayProfiles(deps);
  const profiles = store.load();
  store.save(deleteRelayProfile(profiles, id));
  sendJson(res, 200, { deleted: true, id });
}

/** 处理 /api/settings/relay/profiles 及其子路径；不是该前缀时返回 false。 */

export async function handleRelayProfilesRoute(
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

export async function handleRelaySettingsSave(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export async function handleMyModelSave(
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

export function handleRelaySettingsReset(res: ServerResponse, deps: ServerDeps): void {
  const store = requireSettings(deps);
  replaceRelayConfig(deps.config.relay, store.clear());
  const body: Record<string, unknown> = { relay: relayPayload(deps) };
  if (!deps.hosted) body.budget = budgetSnapshot();
  sendJson(res, 200, body);
}
