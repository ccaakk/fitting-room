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

import { prepareTryonSelection } from './tryon.ts';
import type { PreparedTryon } from './tryon.ts';

export function prebuyItemPayload(deps: ServerDeps, entry: { itemId: string; variantId: string }): Record<string, unknown> {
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

export function savedWardrobePayload(deps: ServerDeps, saved: PrebuySavedWardrobe): Record<string, unknown> {
  const item = deps.wardrobe?.get(saved.itemId);
  if (!item) return { itemId: saved.itemId, savedAt: saved.savedAt, status: 'missing' };
  return {
    itemId: saved.itemId,
    savedAt: saved.savedAt,
    status: wardrobeScopeOf(item),
    ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
  };
}

export function ootdShotLabel(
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

export function lookSetPayload(set: LookSet, store: LookSetStore, deps: ServerDeps): Record<string, unknown> {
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

export function assertLookSetQuota(deps: ServerDeps, count: number): void {
  if (!deps.currentUser || !deps.budget) return;
  const estimate = count * relayEstimateCostCny(deps.config.relay);
  assertQuotaAvailable(deps.budget().reservedCny, estimate, deps.currentUser.monthlyCapCny);
}

export function assertVisionQuota(deps: ServerDeps): void {
  if (!deps.currentUser || !deps.budget) return;
  const estimate = visionEstimateCostCny(deps.config.relay);
  assertQuotaAvailable(deps.budget().reservedCny, estimate, deps.currentUser.monthlyCapCny);
}

export function jobStatusOf(job: LookSetJobRun): LookSetJob['status'] {
  const failed = job.items.find((item) => item.status === 'failed');
  const cancelled = job.items.some((item) => item.status === 'cancelled');
  return job.active ? 'running' : failed ? 'failed' : cancelled ? 'cancelled' : 'succeeded';
}

export function jobRecordOf(job: LookSetJobRun): LookSetJob {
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

export function persistOotdPlanJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
  store.update(setId, (current) => {
    if (!isOotdPlanSet(current)) return current;
    return { ...current, job: jobRecordOf(job) };
  });
}

export function persistOotdJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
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

export function persistOotdSpriteJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
  store.update(setId, (current) => {
    if (current.kind !== 'ootd') return current;
    const targetSlot = job.items[0]?.key;
    return {
      ...current,
      job: { ...jobRecordOf(job), ...(targetSlot ? { slot: targetSlot } : {}) },
    };
  });
}

export interface OotdJobTarget {
  key: string;
  slot: string;
  plan?: OotdPlanShot;
  scene?: OotdScene;
}

export function pendingOotdScenes(set: Extract<OotdSet, { mode?: undefined }>, store: LookSetStore): OotdSceneId[] {
  return OOTD_SCENE_IDS.filter((sceneId) => {
    const shot = set.shots.find((item) => item.sceneId === sceneId);
    return !shot || shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot);
  });
}

export function pendingOotdPlans(set: OotdPlanSet, store: LookSetStore): OotdJobTarget[] {
  return set.shots
    .filter((shot) => shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot))
    .map((shot) => {
      const plan = set.proposals.find((item) => item.id === shot.planId);
      if (!plan) throw new Error(`多拍方案不存在：${shot.planId}`);
      return { key: plan.id, slot: plan.slot, plan };
    });
}

/** 多拍请求里单张图的 10MB 上限（与 buildPoseStyleRequest 一致）。 */

export const OOTD_IDENTITY_MAX_BYTES = 10 * 1024 * 1024;

/**
 * 多拍的身份参考图：优先用模特保存的面部细节（source-face.jpg）；
 * 没有时仅在模特原图是竖图时裁出头肩照兜底；不返回整张原图，避免把原服装/原姿势带进多拍。
 * 找不到、读失败或超限都返回 undefined，让多拍退回原来的单图流程。
 */

export async function resolvePersonIdentityReference(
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

export async function resolveOotdIdentityReference(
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

export function ootdSetImageSize(set: OotdSet): ImageSize {
  if (set.imageSize && isImageSizeInCatalog(set.imageSize, DEFAULT_IMAGE_SIZE_CATALOG)) {
    return set.imageSize;
  }
  return OOTD_IMAGE_SIZE;
}

export function startOotdJob(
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

export function startOotdShotSpriteJob(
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

export function withPlanRunId(
  existing: string[] | undefined,
  runId: string | undefined,
): { planRunIds: string[] } | Record<string, never> {
  if (!runId) return {};
  return { planRunIds: [...new Set([...(existing ?? []), runId])] };
}

export function appendPlanRunIds(store: LookSetStore, setId: string, runId: string | undefined): void {
  if (!runId) return;
  store.update(setId, (current) => {
    if (!isOotdPlanSet(current)) return current;
    return { ...current, ...withPlanRunId(current.planRunIds, runId) };
  });
}

export function startOotdPlanJob(deps: ServerDeps, store: LookSetStore, set: OotdPlanSet): LookSetJobRun {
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

export async function handleOotdCreate(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export async function handleOotdPlan(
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

export async function handleOotdRetry(res: ServerResponse, setId: string, deps: ServerDeps): Promise<void> {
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

export async function handleLookSetRender(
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

export async function handleOotdShotSprite(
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

export function handleLookSetList(res: ServerResponse, url: URL, deps: ServerDeps): void {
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

export function handleLookSetGet(res: ServerResponse, setId: string, deps: ServerDeps): void {
  const store = lookSetsOf(deps);
  const set = isLookSetId(setId) ? store.get(setId) : undefined;
  if (!set) throw new WebError('搭配集不存在', 404);
  sendJson(res, 200, { set: lookSetPayload(set, store, deps), budget: budgetOf(deps) });
}

/** 画册默认展示缩略图宽度（与页面内联预览一致）；灯箱会显式请求 1024。 */

export const OOTD_CARD_DEFAULT_WIDTH = 640;

export type OotdCardSlides =
  | { ok: true; source: Buffer; shots: Array<{ buffer: Buffer; label: string }>; cardKey?: string }
  | { ok: false; status: number; message: string };

/** 静态画册与动态画册共用：校验图片完整、取出原图与各张多拍图（带标签）、计算新方案的缓存签名。 */

export function collectOotdCardSlides(store: LookSetStore, set: OotdSet): OotdCardSlides {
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

export async function serveOotdCard(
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

export async function serveOotdAnimation(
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

export async function serveOotdShotSprite(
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

export async function serveOotdShotSpriteGif(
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

export function prebuyLocked(set: Extract<LookSet, { kind: 'prebuy' }>, deps: ServerDeps): boolean {
  // 「仅试穿候选」不算正式试衣：之后仍可改条件、生成搭配建议，或再单试候选。
  return (
    set.looks.some((look) => look.proposalId !== CANDIDATE_ONLY_PROPOSAL_ID) ||
    set.job?.status === 'running' ||
    looksetJobsOf(deps).isActive(ownerKeyOf(deps), set.id)
  );
}

export async function handlePrebuyCreate(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export async function handleLookSetPatch(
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

export async function handlePrebuyProposals(res: ServerResponse, setId: string, deps: ServerDeps): Promise<void> {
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

export async function handlePrebuySaveWardrobe(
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

export const PREBUY_LOOK_COUNT = 3;

export function candidateGarmentLabel(candidate: CandidateGarment): string {
  const parts = [findSubcategory(candidate.subcategory)?.name ?? '衣服'];
  if (candidate.color) parts.push(candidate.color);
  if (candidate.pattern) parts.push(candidate.pattern);
  return `候选衣服（${parts.join(' · ')}）`;
}

export function persistPrebuyJob(store: LookSetStore, setId: string, job: LookSetJobRun): void {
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

export interface PreparedLook {
  proposalId: string;
  slot: LookSlot;
  prepared: PreparedTryon;
}

export function startPrebuyRenderJob(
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

export async function handlePrebuyRender(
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

export async function serveLookSetMedia(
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
