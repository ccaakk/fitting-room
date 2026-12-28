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

export function derivedCostsForRuns(deps: ServerDeps, runIds: string[]): Map<string, OotdDerivedCost> {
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

export function historyItem(record: StoredRunRecord, derived?: OotdDerivedCost): Record<string, unknown> {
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

export const ATTRIBUTE_FIELD_CATEGORIES: Category[] = [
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

export function catalogPayload(assets: AssetMap, models?: ModelStore): Record<string, unknown> {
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

export interface HistoryCounts {
  all: number;
  ok: number;
  fail: number;
}

/** 删除历史结果的范围：只删 runIds 指定的记录，筛选条件不参与决定删除集合。 */

export function historyPersonMatches(record: StoredRunRecord, keyword: string): boolean {
  const needle = keyword.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [record.personName, record.personId].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(needle);
}

/** 一条记录是否符合当前筛选（不含分页游标）；本地模式与注入的查询器都用它兜底。 */

export function historyMatches(record: StoredRunRecord, query: HistoryQuery): boolean {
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

export function historyCounts(deps: ServerDeps, query: HistoryQuery): HistoryCounts {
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

export function historyPage(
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

export function deleteLocalHistoryRuns(deps: ServerDeps, scope: HistoryDeleteScope): string[] {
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

export function cascadeOotdForRuns(deps: ServerDeps, runIds: string[]): void {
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

export function deleteHistoryRuns(deps: ServerDeps, scope: HistoryDeleteScope): string[] {
  const deleted = deps.deleteRuns ? deps.deleteRuns(scope) : deleteLocalHistoryRuns(deps, scope);
  cascadeOotdForRuns(deps, deleted);
  return deleted;
}

/** 删除一条历史结果；URL 上的 person/from/to 只用于返回当前筛选下的计数。 */

export function handleHistoryDelete(res: ServerResponse, runId: string, url: URL, deps: ServerDeps): void {
  const filter = parseHistoryQuery(url);
  const record = findRunRecord(deps, runId);
  // 与历史列表同样的可见性：只删试衣记录且不在进行中；其它 runId 一律当不存在。
  if (!record || !historyMatches(record, { limit: 0 })) throw new WebError('历史里没有这条记录', 404);
  deleteHistoryRuns(deps, { runIds: [runId] });
  const counts = historyCounts(deps, { limit: 0, person: filter.person, from: filter.from, to: filter.to });
  sendJson(res, 200, { ok: true, counts });
}

/** 单条历史结果（带派生费用）；可见性与历史列表一致，供多拍结束后刷新结果区消费。 */

export function handleHistoryGet(res: ServerResponse, runId: string, deps: ServerDeps): void {
  const record = findRunRecord(deps, runId);
  if (!record || !historyMatches(record, { limit: 0 })) throw new WebError('历史里没有这条记录', 404);
  const derived = derivedCostsForRuns(deps, [runId]).get(runId);
  sendJson(res, 200, { item: historyItem(record, derived) });
}

/** 正在手动核对/修正的源记录，防止同一结果并发提交重复计费。 */

export const shapeRepairLocks = new Set<string>();

/** 手动核对并修正某条试衣结果的版型：核对通过不改图，发现差异时最多修补一次并覆盖原结果。 */

export async function handleShapeRepair(res: ServerResponse, runId: string, deps: ServerDeps): Promise<void> {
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

export async function handleHistoryBatchDelete(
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

export function bootstrap(deps: ServerDeps): Record<string, unknown> {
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

export function serveFixture(res: ServerResponse, assetId: string, assets: AssetMap): void {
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

export async function serveRunResult(res: ServerResponse, runId: string, deps: ServerDeps, url: URL): Promise<void> {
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
