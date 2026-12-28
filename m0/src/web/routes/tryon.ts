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

export function requireProductImports(deps: ServerDeps): ProductImportServiceLike {
  if (!deps.productImports) {
    throw new ProductImportError('IMPORT_DISABLED', 503, '链接解析暂未开启，请手动上传图片。', {
      fallback: 'manual',
    });
  }
  return deps.productImports;
}

export async function handleProductImport(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const service = requireProductImports(deps);
  const body = asObject(await readBody(req));
  const text = typeof body.text === 'string' ? body.text : '';
  const result = await service.importText(productImportOwner(deps), text);
  sendJson(res, 200, result);
}

export function handleProductImportImage(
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

export interface PreparedTryon {
  plan?: CasePlan;
  chain?: TryonChainPlan;
  assets: AssetMap;
  /** 本次试衣（含多步链）的预估费用；批量预检时汇总用。 */
  estimateCny: number;
}

/** 把已经校验好的选择准备成可执行用例（落盘上传图、生成用例、检查凭证），不做额度预检。 */

export async function prepareTryonSelection(selection: TryonSelection, deps: ServerDeps): Promise<PreparedTryon> {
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

export async function prepareTryon(req: IncomingMessage, deps: ServerDeps): Promise<PreparedTryon> {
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

export function startTryonJob(deps: ServerDeps, prepared: PreparedTryon): TryonJob {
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

export async function handleTryonJobStart(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const prepared = await prepareTryon(req, deps);
  const job = startTryonJob(deps, prepared);
  sendJson(res, 200, { job, budget: budgetOf(deps) });
}

export function handleTryonJobList(res: ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { jobs: tryonJobsOf(deps).list(ownerKeyOf(deps)), budget: budgetOf(deps) });
}

/** 旧的同步试衣接口：内部同样走后台任务，只是等任务结束后按原结构返回（兼容旧客户端与测试）。 */

export async function handleTryon(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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
