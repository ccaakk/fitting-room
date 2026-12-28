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
import { derivedCostsForRuns, historyItem, ATTRIBUTE_FIELD_CATEGORIES, catalogPayload, historyPersonMatches, historyMatches, historyCounts, historyPage, deleteLocalHistoryRuns, cascadeOotdForRuns, deleteHistoryRuns, handleHistoryDelete, handleHistoryGet, shapeRepairLocks, handleShapeRepair, handleHistoryBatchDelete, bootstrap, serveFixture, serveRunResult } from './history.ts';
import type { HistoryCounts } from './history.ts';
import { serveWardrobeImage, handleWardrobeImport, serializeVisionStreamEvent, writeNdjsonLine, handleWardrobePhotoParseStream, handleWardrobePhotoParse, handleGarmentRegenerate, photoImportRunnersFor, handlePhotoImportStart, handlePhotoImportCurrent, handlePhotoImportCandidateUpdate, handlePhotoImportGarmentImage, handlePhotoImportSave, handlePhotoImportDismiss, servePhotoImportAsset, handleWardrobeUpdate, handleWardrobeVariantAdd, handleWardrobeVariantUpdate, handleWardrobeVariantDelete, handleWardrobePromote, handleWardrobeBatchDelete, handleWardrobeDelete } from './wardrobe.ts';
import { serveModelImage, requireImportablePhoto, handleModelImport, handleModelFaceDetailSave, handleModelPatch, handleModelDelete, resolvePosePreset, resolveCustomPose, decodePoseReference, generatePoseForPreset, handlePoseGenerate, handlePoseImport, handlePoseJobStart, handlePoseJobList, handlePoseDelete } from './models.ts';
import type { GeneratedPose } from './models.ts';
import { prebuyItemPayload, savedWardrobePayload, ootdShotLabel, lookSetPayload, assertLookSetQuota, assertVisionQuota, jobStatusOf, jobRecordOf, persistOotdPlanJob, persistOotdJob, persistOotdSpriteJob, pendingOotdScenes, pendingOotdPlans, OOTD_IDENTITY_MAX_BYTES, resolvePersonIdentityReference, resolveOotdIdentityReference, ootdSetImageSize, startOotdJob, startOotdShotSpriteJob, withPlanRunId, appendPlanRunIds, startOotdPlanJob, handleOotdCreate, handleOotdPlan, handleOotdRetry, handleLookSetRender, handleOotdShotSprite, handleLookSetList, handleLookSetGet, OOTD_CARD_DEFAULT_WIDTH, collectOotdCardSlides, serveOotdCard, serveOotdAnimation, serveOotdShotSprite, serveOotdShotSpriteGif, prebuyLocked, handlePrebuyCreate, handleLookSetPatch, handlePrebuyProposals, handlePrebuySaveWardrobe, PREBUY_LOOK_COUNT, candidateGarmentLabel, persistPrebuyJob, startPrebuyRenderJob, handlePrebuyRender, serveLookSetMedia } from './looks.ts';
import type { OotdJobTarget, OotdCardSlides, PreparedLook } from './looks.ts';
import { requireProductImports, handleProductImport, handleProductImportImage, prepareTryonSelection, prepareTryon, startTryonJob, handleTryonJobStart, handleTryonJobList, handleTryon } from './tryon.ts';
import type { PreparedTryon } from './tryon.ts';
import { handleRelayProfileList, handleRelayProfileGet, handleRelayProfileCreate, handleRelayProfileUpdate, handleRelayProfileDelete, handleRelayProfilesRoute, handleRelaySettingsSave, handleMyModelSave, handleRelaySettingsReset } from './settings.ts';

export async function route(req: IncomingMessage, res: ServerResponse, deps: ServerDeps, url: URL): Promise<void> {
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
  sendText(res, 404, '没有这个页面');
}
