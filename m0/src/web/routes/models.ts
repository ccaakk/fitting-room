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

export function serveModelImage(res: ServerResponse, modelId: string, poseId: string, deps: ServerDeps): void {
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

export async function requireImportablePhoto(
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

export async function handleModelImport(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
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

export async function handleModelFaceDetailSave(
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

export async function handleModelPatch(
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

export function handleModelDelete(res: ServerResponse, modelId: string, deps: ServerDeps): void {
  const models = requireModels(deps);
  // 先取消后台任务，避免删完模特后它还继续调用模型；正在跑的那张会失败，剩余条目标取消。
  jobsOf(deps).cancel(ownerKeyOf(deps), modelId);
  if (!models.remove(modelId)) throw new WebError('模特库里没有这个模特', 404);
  sendJson(res, 200, { ok: true });
}

/** 买前试搭建议里的单件衣服：补上名称、配色和正面图地址，供前端直接展示缩略图。 */

export function resolvePosePreset(models: ModelStore, model: ModelProfile, modelId: string, presetId: string): PosePreset {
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

export function resolveCustomPose(raw: string, label?: string): PosePreset {
  try {
    return makeCustomPosePreset(raw, label);
  } catch (error) {
    throw new WebError(error instanceof Error ? error.message : '自定义动作描述无效');
  }
}

/** 解码并规范化自定义姿势的照片参考图（data URL）；只有自定义动作可以使用。 */

export async function decodePoseReference(value: unknown): Promise<Buffer | undefined> {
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

export interface GeneratedPose {
  pose: ModelPose;
  record: PoseRunRecord;
}

/** 生成一张姿势并写入模特库；同步接口和后台任务共用，失败抛中文错误。 */

export async function generatePoseForPreset(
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

export async function handlePoseGenerate(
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

export async function handlePoseImport(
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

export async function handlePoseJobStart(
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

export function handlePoseJobList(res: ServerResponse, deps: ServerDeps): void {
  sendJson(res, 200, { jobs: jobsOf(deps).list(ownerKeyOf(deps)), budget: budgetOf(deps) });
}

export function handlePoseDelete(res: ServerResponse, modelId: string, poseId: string, deps: ServerDeps): void {
  const models = requireModels(deps);
  if (!models.removePose(modelId, poseId)) throw new WebError('找不到这个姿势', 404);
  sendJson(res, 200, { ok: true, sourcePoseId: models.get(modelId)?.sourcePoseId ?? '' });
}
