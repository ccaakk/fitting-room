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

export async function serveWardrobeImage(res: ServerResponse, id: string, slot: string, deps: ServerDeps, url: URL): Promise<void> {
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

export async function handleWardrobeImport(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export function serializeVisionStreamEvent(event: VisionStreamEvent): Record<string, unknown> {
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

export function writeNdjsonLine(res: ServerResponse, payload: Record<string, unknown>): Promise<boolean> {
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

export async function handleWardrobePhotoParseStream(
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

export async function handleWardrobePhotoParse(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export async function handleGarmentRegenerate(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export function photoImportRunnersFor(deps: ServerDeps): PhotoImportRunners {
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

export async function handlePhotoImportStart(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export function handlePhotoImportCurrent(res: ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { job: photoImportJobsOf(deps).current(ownerKeyOf(deps)) });
}

export async function handlePhotoImportCandidateUpdate(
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

export function handlePhotoImportGarmentImage(
  res: ServerResponse,
  taskId: string,
  candidateId: string,
  deps: ServerDeps,
): void {
  const job = photoImportJobsOf(deps).startGarment(ownerKeyOf(deps), taskId, candidateId);
  sendJson(res, 202, { job });
}

export function handlePhotoImportSave(
  res: ServerResponse,
  taskId: string,
  candidateId: string,
  deps: ServerDeps,
): void {
  const job = photoImportJobsOf(deps).saveCandidate(ownerKeyOf(deps), taskId, candidateId);
  sendJson(res, 202, { job });
}

export function handlePhotoImportDismiss(res: ServerResponse, taskId: string, deps: ServerDeps): void {
  photoImportJobsOf(deps).dismiss(ownerKeyOf(deps), taskId);
  sendJson(res, 200, { ok: true });
}

export function servePhotoImportAsset(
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

export async function handleWardrobeUpdate(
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

export async function handleWardrobeVariantAdd(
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

export async function handleWardrobeVariantUpdate(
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

export function handleWardrobeVariantDelete(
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

export function handleWardrobePromote(res: ServerResponse, id: string, deps: ServerDeps): void {
  const wardrobe = requireWardrobe(deps);
  const item = wardrobe.promote(id);
  if (!item) throw new WebError('衣柜里没有这件衣服', 404);
  sendJson(res, 200, { item: wardrobePayload(item), counts: wardrobe.counts() });
}

export async function handleWardrobeBatchDelete(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
): Promise<void> {
  const wardrobe = requireWardrobe(deps);
  const ids = parseWardrobeBatchDelete(await readBody(req));
  const result = wardrobe.removeMany(ids);
  sendJson(res, 200, { ...result, counts: wardrobe.counts() });
}

export function handleWardrobeDelete(res: ServerResponse, id: string, deps: ServerDeps): void {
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
