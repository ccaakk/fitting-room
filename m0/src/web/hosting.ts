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
import { asObject, parseTryonSelection, decodeUploadDataUrl, makeWebId, safeFilename, wardrobeDetail, OUTERWEAR_WEAR_LABELS, outerwearWearStyleOf, BAG_CARRY_LABELS, bagCarryStyleOf, SCARF_WEAR_LABELS, scarfWearStyleOf, TIE_WEAR_LABELS, tieWearStyleOf, fitAdjustmentOf, hasFitAdjustment, styleLabelOf, buildTryonCase, toRootRelative, HISTORY_BATCH_DELETE_MAX, parseHistoryBatchDelete, wardrobeFields, wardrobeSlotLabel, parseWardrobeScope, parseWardrobeImport, parseDataUrlImage, parseWardrobeImageChanges, parseWardrobeUpdate, parseVariantImageUpload, WARDROBE_BATCH_DELETE_MAX, parseWardrobeBatchDelete, candidateTextPatch, parseVersionPatch, parseProtocolPatch, parseVisionProtocolPatch, parseVisionModelsPatch, readRelayApiKeyInput, readRelayVisionApiKeyInput, readVisionApiKeyProfileRef, readClearVisionApiKey, parseVisionKeyCommand, findVisionKeySource, resolveVisionKeyForSettings, resolveVisionKeyForProfile, readApiKeyProfileRef, resolveRelayProfileApiKey, ADMIN_RUNS_MAX_LIMIT, ADMIN_RUNS_QUERY_MAX_LENGTH, parseKeysetQuery, parseAdminRunsFilter, parseIsoParam, parseHistoryQuery, parseWardrobeQuery } from './validation.ts';
import type { UploadPayload, OuterwearWearSelection, BagCarrySelection, ScarfWearSelection, TieWearSelection, FitAdjustmentEntry, LayerAssignment, WardrobeSelection, TryonSelection, SelectedUpperEntry, BuiltTryon, HistoryQuery, VisionKeyCommand } from './validation.ts';
import { derivedCostsForRuns, historyItem, ATTRIBUTE_FIELD_CATEGORIES, catalogPayload, historyPersonMatches, historyMatches, historyCounts, historyPage, deleteLocalHistoryRuns, cascadeOotdForRuns, deleteHistoryRuns, handleHistoryDelete, handleHistoryGet, shapeRepairLocks, handleShapeRepair, handleHistoryBatchDelete, bootstrap, serveFixture, serveRunResult, serveWardrobeImage, handleWardrobeImport, serializeVisionStreamEvent, writeNdjsonLine, handleWardrobePhotoParseStream, handleWardrobePhotoParse, handleGarmentRegenerate, photoImportRunnersFor, handlePhotoImportStart, handlePhotoImportCurrent, handlePhotoImportCandidateUpdate, handlePhotoImportGarmentImage, handlePhotoImportSave, handlePhotoImportDismiss, servePhotoImportAsset, handleWardrobeUpdate, handleWardrobeVariantAdd, handleWardrobeVariantUpdate, handleWardrobeVariantDelete, handleWardrobePromote, handleWardrobeBatchDelete, handleWardrobeDelete, serveModelImage, requireImportablePhoto, handleModelImport, handleModelFaceDetailSave, handleModelPatch, handleModelDelete, prebuyItemPayload, savedWardrobePayload, ootdShotLabel, lookSetPayload, assertLookSetQuota, assertVisionQuota, jobStatusOf, jobRecordOf, persistOotdPlanJob, persistOotdJob, persistOotdSpriteJob, pendingOotdScenes, pendingOotdPlans, OOTD_IDENTITY_MAX_BYTES, resolvePersonIdentityReference, resolveOotdIdentityReference, ootdSetImageSize, startOotdJob, startOotdShotSpriteJob, withPlanRunId, appendPlanRunIds, startOotdPlanJob, handleOotdCreate, handleOotdPlan, handleOotdRetry, handleLookSetRender, handleOotdShotSprite, handleLookSetList, handleLookSetGet, OOTD_CARD_DEFAULT_WIDTH, collectOotdCardSlides, serveOotdCard, serveOotdAnimation, serveOotdShotSprite, serveOotdShotSpriteGif, prebuyLocked, handlePrebuyCreate, handleLookSetPatch, handlePrebuyProposals, handlePrebuySaveWardrobe, PREBUY_LOOK_COUNT, candidateGarmentLabel, persistPrebuyJob, startPrebuyRenderJob, handlePrebuyRender, serveLookSetMedia, resolvePosePreset, resolveCustomPose, decodePoseReference, generatePoseForPreset, handlePoseGenerate, handlePoseImport, handlePoseJobStart, handlePoseJobList, handlePoseDelete, requireProductImports, handleProductImport, handleProductImportImage, prepareTryonSelection, prepareTryon, startTryonJob, handleTryonJobStart, handleTryonJobList, handleTryon, handleRelayProfileList, handleRelayProfileGet, handleRelayProfileCreate, handleRelayProfileUpdate, handleRelayProfileDelete, handleRelayProfilesRoute, handleRelaySettingsSave, handleMyModelSave, handleRelaySettingsReset, route } from './routes.ts';
import type { HistoryCounts, OotdJobTarget, OotdCardSlides, PreparedLook, GeneratedPose, PreparedTryon } from './routes.ts';
import { totalSpendCny, userPayload, adminUserPayload, userStoreCache, userStoresFor, scopedDeps, IP_LIMITER_MAX_FAILURES, handleHostedLogin, handleHostedLogout, handlePasswordChange, handleAdmin, adminRunsPayload, serveAdminRunResult } from './auth.ts';
import { findRunRecord } from './core.ts';
import type { UserStores } from './auth.ts';

export async function handleRequest(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export function sendError(res: ServerResponse, error: unknown): void {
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

export function productImportEnabled(): boolean {
  // 商品链接抓图（爬虫）功能已停用，代码保留便于恢复；恢复时删掉下面这行 return false，
  // 由 PRODUCT_IMPORT_ENABLED 环境变量控制（默认开启）。
  return false;
  // const raw = process.env.PRODUCT_IMPORT_ENABLED?.trim().toLowerCase();
  // return raw !== '0' && raw !== 'false' && raw !== 'off';
}

export function createDefaultProductImports(deps: ServerDeps): ProductImportServiceLike | false {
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

export async function main(): Promise<void> {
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
    console.log(`中转地址：${config.relay.baseUrl ? '已配置' : '未配置（AI 调用会被拒绝）'}`);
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
