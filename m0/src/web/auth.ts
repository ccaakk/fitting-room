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

export function totalSpendCny(db: Db, userId: number): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(COALESCE(actual_cost_cny, estimated_cost_cny)), 0) AS total FROM runs WHERE user_id = ?')
    .get(userId) as { total: number };
  return row.total;
}

/** /api/me、/api/auth/login、/api/bootstrap.me 共用的身份对象。 */

export function userPayload(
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

export function adminUserPayload(hosted: HostedConfig, user: UserRecord): Record<string, unknown> {
  return {
    ...userPayload(hosted, user),
    disabled: Boolean(user.disabledAt),
    createdAt: user.createdAt,
    totalSpendCny: round4(totalSpendCny(hosted.db, user.id)),
  };
}

export interface UserStores {
  models: ModelStore;
  wardrobe: WardrobeStore;
  lookSets: LookSetStore;
}

/**
 * 每个进程、每个用户复用同一份 Store 实例：Store 的保存是"整表替换"，
 * 若每个请求各建一份快照，两个并发请求（比如生成姿势时的等待 + 另一个导入）后保存的会覆盖先保存的。
 */

export const userStoreCache = new WeakMap<ServerDeps, Map<number, UserStores>>();

export function userStoresFor(deps: ServerDeps, hosted: HostedConfig, userId: number): UserStores {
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

export function scopedDeps(deps: ServerDeps, user: SessionUser): ServerDeps {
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

export const IP_LIMITER_MAX_FAILURES = 20;

export async function handleHostedLogin(req: IncomingMessage, res: ServerResponse, hosted: HostedConfig): Promise<void> {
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

export function handleHostedLogout(req: IncomingMessage, res: ServerResponse, hosted: HostedConfig): void {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) revokeSession(hosted.db, token);
  res.setHeader('Set-Cookie', clearSessionCookie({ secure: hosted.cookieSecure }));
  sendJson(res, 200, { ok: true });
}

export async function handlePasswordChange(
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

export async function handleAdmin(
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

export function adminRunsPayload(hosted: HostedConfig, url: URL): Record<string, unknown> {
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

export async function serveAdminRunResult(res: ServerResponse, runId: string, hosted: HostedConfig, url: URL): Promise<void> {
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
