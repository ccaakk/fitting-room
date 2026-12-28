import type { AppConfig, RelayConfig } from './config.ts';
import {
  hasVisionBaseUrl,
  relayEstimateCostCny,
  relayVersionParam,
  resolveVisionApiKey,
  visionEstimateCostCny,
} from './config.ts';
import {
  GARMENT_BOOT_SHAFT_VALUES,
  GARMENT_CUFF_LANDMARK_VALUES,
  GARMENT_DRAPE_VALUES,
  GARMENT_FIT_VALUES,
  GARMENT_HEEL_HEIGHT_VALUES,
  GARMENT_HEM_LANDMARK_VALUES,
  GARMENT_HEM_SHAPE_VALUES,
  GARMENT_SILHOUETTE_VALUES,
  GARMENT_SLEEVE_LENGTH_VALUES,
  GARMENT_SLIT_LANDMARK_VALUES,
  GARMENT_SLIT_VALUES,
  describeGarmentAttributesEn,
  describeGarmentShapeInstructionsEn,
  describeSilhouetteOverrideEn,
  type GarmentAttributes,
} from './garment-attributes.ts';
import { shapeFamilyOf, type ShapeFamily } from './garment-shape-spec.ts';
import { asRecord } from './http.ts';
import {
  buildGeminiImageBody,
  actualRelayCost,
  runRelayRequest,
  toDataUrl,
  type RelayImage,
} from './providers/relay-media.ts';
import {
  buildVisionChatBody,
  extractChatContent,
  runChatCompletion,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';
import type { Category, ShapeCheckSummary, ShapeRepairSummary, TestCase } from './types.ts';
import { hasRelayBlueprint } from './providers/relay-stages.ts';
import { downloadGenerated } from './pose-gen.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { describeError } from './http.ts';

/**
 * 生成后校验：用视觉模型读取结果图上的版型字段，在代码里与目标逐项比较；
 * 不一致时只修这些差异一次，并且只发结果图和蓝图（绝不发旧单品照，避免又被旧剪裁锚住）。
 */

export type ShapeField =
  | 'fit'
  | 'silhouette'
  | 'hemLandmark'
  | 'hemShape'
  | 'backHemLandmark'
  | 'slit'
  | 'slitLandmark'
  | 'sleeveLength'
  | 'cuffLandmark'
  | 'drape'
  | 'heelHeight'
  | 'bootShaftHeight';

const FIELD_VALUES: Record<ShapeField, readonly string[]> = {
  fit: GARMENT_FIT_VALUES,
  silhouette: GARMENT_SILHOUETTE_VALUES,
  hemLandmark: GARMENT_HEM_LANDMARK_VALUES,
  hemShape: GARMENT_HEM_SHAPE_VALUES,
  backHemLandmark: GARMENT_HEM_LANDMARK_VALUES,
  slit: GARMENT_SLIT_VALUES,
  slitLandmark: GARMENT_SLIT_LANDMARK_VALUES,
  sleeveLength: GARMENT_SLEEVE_LENGTH_VALUES,
  cuffLandmark: GARMENT_CUFF_LANDMARK_VALUES,
  drape: GARMENT_DRAPE_VALUES,
  heelHeight: GARMENT_HEEL_HEIGHT_VALUES,
  bootShaftHeight: GARMENT_BOOT_SHAFT_VALUES,
};

const FIELD_LABELS: Record<ShapeField, string> = {
  fit: 'Fit',
  silhouette: 'Silhouette',
  hemLandmark: 'Hem length',
  hemShape: 'Hem shape',
  backHemLandmark: 'Back hem length',
  slit: 'Slit',
  slitLandmark: 'Slit top position',
  sleeveLength: 'Sleeve length',
  cuffLandmark: 'Cuff position',
  drape: 'Fabric drape',
  heelHeight: 'Heel height',
  bootShaftHeight: 'Boot shaft height',
};

/** 每个蓝图家族能画、也能核对的目标字段；鞋只看鞋跟高度和靴筒高度。 */
const FAMILY_SHAPE_FIELDS: Record<ShapeFamily, readonly ShapeField[]> = {
  tops: ['fit', 'silhouette', 'hemLandmark', 'sleeveLength', 'cuffLandmark', 'drape'],
  dresses: [
    'fit',
    'silhouette',
    'hemLandmark',
    'hemShape',
    'backHemLandmark',
    'slit',
    'slitLandmark',
    'sleeveLength',
    'cuffLandmark',
    'drape',
  ],
  bottoms: ['fit', 'silhouette', 'hemLandmark', 'hemShape', 'backHemLandmark', 'slit', 'slitLandmark', 'drape'],
  shoes: ['heelHeight', 'bootShaftHeight'],
};

export interface ShapeImage {
  bytes: Buffer;
  mime: string;
}

export interface ShapeTarget {
  field: ShapeField;
  value: string;
}

export interface ShapeMismatch {
  field: ShapeField;
  expected: string;
  observed: string;
  /** 这件衣服在提示词里的称呼，例如 "beige knitwear"；多件试衣时用来指明对象。 */
  label?: string;
}

export interface ShapeCheckResult {
  status: 'pass' | 'mismatch' | 'unverifiable';
  checkedFields: ShapeField[];
  unverifiableFields: ShapeField[];
  mismatches: ShapeMismatch[];
  reason?: string;
  costCny?: number;
}

/** 只取该品类能画出、也确实填了的版型字段；下装不看袖子，鞋只看鞋跟高度和靴筒高度。 */
export function targetShapeFields(
  categories: Category[],
  attributes?: GarmentAttributes,
): ShapeTarget[] {
  const family = shapeFamilyOf(categories);
  if (!family || !attributes) return [];
  const targets: ShapeTarget[] = [];
  for (const field of FAMILY_SHAPE_FIELDS[family]) {
    const value = attributes[field];
    if (typeof value === 'string' && FIELD_VALUES[field].includes(value)) {
      targets.push({ field, value });
    }
  }
  return targets;
}

export type ShapeVisionExecutor = (
  config: AppConfig,
  body: Record<string, unknown>,
) => Promise<ChatCompletionResult>;

export interface ShapeCheckItem {
  garmentLabel?: string;
  targets: ShapeTarget[];
}

export interface CheckGeneratedShapeInput {
  /** 生成结果图，而不是旧单品照。 */
  image: Buffer;
  mime?: string;
  targets: ShapeTarget[];
  config: AppConfig;
  /** 提示词里指明检查哪件衣服，多件时尤其需要。 */
  garmentLabel?: string;
  execute?: ShapeVisionExecutor;
}

export interface CheckGeneratedShapesInput {
  /** 生成结果图，而不是旧单品照。 */
  image: Buffer;
  mime?: string;
  checks: ShapeCheckItem[];
  config: AppConfig;
  execute?: ShapeVisionExecutor;
}

function buildCheckPrompt(targets: ShapeTarget[], garmentLabel?: string): string {
  const lines = [
    `You are inspecting one generated fashion image to report the silhouette of ${garmentLabel ? `the ${garmentLabel}` : 'the target garment'}.`,
    'Report only what is clearly visible on the garment in the image. If the garment or that detail is hidden, cropped, too small, or you would have to guess, report visible=false.',
    'For each field, choose exactly one allowed value:',
    ...targets.map((target) => `- ${target.field}: one of ${FIELD_VALUES[target.field].join(' | ')}`),
    'Return strict JSON only, with this shape: {"fields":{"<field>":{"visible":true,"value":"<allowed value>"}}}.',
    'Do not judge whether the garment is correct; only report what you observe.',
  ];
  return lines.join('\n');
}

/** 多件试衣的核对合并在一次视觉请求里，每件一个 G1..Gn 键。 */
function buildCheckBatchPrompt(entries: Array<{ key: string; garmentLabel?: string; targets: ShapeTarget[] }>): string {
  const lines = [
    'You are inspecting one generated fashion image to report the silhouette of several garments at once.',
    'The garments to inspect, each with its own key:',
    ...entries.map((entry) => {
      const fields = entry.targets
        .map((target) => `${target.field}: one of ${FIELD_VALUES[target.field].join(' | ')}`)
        .join('; ');
      return `- ${entry.key}${entry.garmentLabel ? ` (${entry.garmentLabel})` : ''}: ${fields}`;
    }),
    'Report only what is clearly visible on each garment in the image. If a garment or that detail is hidden, cropped, too small, or you would have to guess, report visible=false for that field.',
    'For each field, choose exactly one allowed value from that garment\'s list.',
    'Return strict JSON only, with this shape: {"garments":{"<key>":{"fields":{"<field>":{"visible":true,"value":"<allowed value>"}}}}}.',
    'Include every listed key in the response. Do not judge whether a garment is correct; only report what you observe.',
  ];
  return lines.join('\n');
}

function normalizeObserved(field: ShapeField, raw: string): string | undefined {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
    .replace(/^(the|a)\s+/, '');
  if (FIELD_VALUES[field].includes(normalized)) return normalized;
  return undefined;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return undefined;
    try {
      return asRecord(JSON.parse(text.slice(start, end + 1)));
    } catch {
      return undefined;
    }
  }
}

function unverifiable(reason: string, costCny?: number): ShapeCheckResult {
  return {
    status: 'unverifiable',
    checkedFields: [],
    unverifiableFields: [],
    mismatches: [],
    reason,
    ...(costCny !== undefined ? { costCny } : {}),
  };
}

function compareFields(
  fields: Record<string, unknown>,
  targets: ShapeTarget[],
  garmentLabel?: string,
): { checkedFields: ShapeField[]; unverifiableFields: ShapeField[]; mismatches: ShapeMismatch[] } {
  const checkedFields: ShapeField[] = [];
  const unverifiableFields: ShapeField[] = [];
  const mismatches: ShapeMismatch[] = [];
  for (const target of targets) {
    const entry = asRecord(fields[target.field]);
    if (!entry || entry.visible !== true || typeof entry.value !== 'string') {
      unverifiableFields.push(target.field);
      continue;
    }
    const observed = normalizeObserved(target.field, entry.value);
    if (!observed) {
      unverifiableFields.push(target.field);
      continue;
    }
    checkedFields.push(target.field);
    if (observed !== target.value) {
      mismatches.push({
        field: target.field,
        expected: target.value,
        observed,
        ...(garmentLabel ? { label: garmentLabel } : {}),
      });
    }
  }
  return { checkedFields, unverifiableFields, mismatches };
}

function summarizeCheck(
  checkedFields: ShapeField[],
  unverifiableFields: ShapeField[],
  mismatches: ShapeMismatch[],
  costCny?: number,
): ShapeCheckResult {
  const status = mismatches.length > 0 ? 'mismatch' : checkedFields.length > 0 ? 'pass' : 'unverifiable';
  return {
    status,
    checkedFields,
    unverifiableFields,
    mismatches,
    ...(status === 'unverifiable' ? { reason: 'no-visible-fields' } : {}),
    ...(costCny !== undefined ? { costCny } : {}),
  };
}

export async function checkGeneratedShape(input: CheckGeneratedShapeInput): Promise<ShapeCheckResult> {
  const { targets, config } = input;
  if (targets.length === 0) return unverifiable('no-shape-targets');
  if (config.relay.shapeCheck === false) return unverifiable('shape-check-disabled');
  const model = config.relay.visionModel?.trim();
  if (!model || !hasVisionBaseUrl(config.relay)) return unverifiable('vision-not-configured');

  const body = buildVisionChatBody({
    model,
    prompt: buildCheckPrompt(targets, input.garmentLabel),
    imageDataUrl: toDataUrl(input.image, input.mime ?? 'image/jpeg'),
  });
  let result: ChatCompletionResult;
  try {
    result = input.execute
      ? await input.execute(config, body)
      : await runChatCompletion(config, body);
  } catch (error) {
    return unverifiable(`vision request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const costCny = actualRelayCost(result.usage);
  if (result.status !== 'succeeded') {
    return unverifiable(`vision request failed: ${result.error ?? 'unknown'}`, costCny);
  }
  const content = result.content ?? extractChatContent(result.rawFinal);
  if (!content) return unverifiable('vision request failed: empty response', costCny);
  const parsed = parseJsonObject(content);
  const fields = asRecord(parsed?.fields);
  if (!fields) return unverifiable('vision request failed: invalid JSON', costCny);

  const { checkedFields, unverifiableFields, mismatches } = compareFields(fields, targets, input.garmentLabel);
  return summarizeCheck(checkedFields, unverifiableFields, mismatches, costCny);
}

/**
 * 多件衣服合并核对：只发一次视觉请求，返回合并后的结果。
 * 某件缺失或字段看不清记为 unverifiable，不影响其它件。
 */
export async function checkGeneratedShapes(input: CheckGeneratedShapesInput): Promise<ShapeCheckResult> {
  const { config } = input;
  const checks = input.checks.filter((item) => item.targets.length > 0);
  if (checks.length === 0) return unverifiable('no-shape-targets');
  if (config.relay.shapeCheck === false) return unverifiable('shape-check-disabled');
  const model = config.relay.visionModel?.trim();
  if (!model || !hasVisionBaseUrl(config.relay)) return unverifiable('vision-not-configured');

  const entries = checks.map((item, index) => ({
    key: `G${index + 1}`,
    ...(item.garmentLabel ? { garmentLabel: item.garmentLabel } : {}),
    targets: item.targets,
  }));
  const body = buildVisionChatBody({
    model,
    prompt: buildCheckBatchPrompt(entries),
    imageDataUrl: toDataUrl(input.image, input.mime ?? 'image/jpeg'),
  });
  let result: ChatCompletionResult;
  try {
    result = input.execute
      ? await input.execute(config, body)
      : await runChatCompletion(config, body);
  } catch (error) {
    return unverifiable(`vision request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const costCny = actualRelayCost(result.usage);
  if (result.status !== 'succeeded') {
    return unverifiable(`vision request failed: ${result.error ?? 'unknown'}`, costCny);
  }
  const content = result.content ?? extractChatContent(result.rawFinal);
  if (!content) return unverifiable('vision request failed: empty response', costCny);
  const parsed = parseJsonObject(content);
  const garments = asRecord(parsed?.garments);
  if (!garments) return unverifiable('vision request failed: invalid JSON', costCny);

  const checkedFields: ShapeField[] = [];
  const unverifiableFields: ShapeField[] = [];
  const mismatches: ShapeMismatch[] = [];
  for (const entry of entries) {
    const garment = asRecord(garments[entry.key]);
    const fields = asRecord(garment?.fields) ?? {};
    const compared = compareFields(fields, entry.targets, entry.garmentLabel);
    for (const field of compared.checkedFields) {
      if (!checkedFields.includes(field)) checkedFields.push(field);
    }
    for (const field of compared.unverifiableFields) {
      if (!unverifiableFields.includes(field)) unverifiableFields.push(field);
    }
    mismatches.push(...compared.mismatches);
  }
  return summarizeCheck(checkedFields, unverifiableFields, mismatches, costCny);
}

/** 补全依赖字段的主字段，让短语和修补指令能说明后摆 / 开衩上端，而不是回落到字段名。 */
function attributesForShapeField(field: ShapeField, value: string): GarmentAttributes {
  if (field === 'backHemLandmark') {
    return { hemShape: 'high-low', [field]: value } as GarmentAttributes;
  }
  if (field === 'slitLandmark') {
    return { slit: 'both-sides', [field]: value } as GarmentAttributes;
  }
  return { [field]: value } as GarmentAttributes;
}

function shapePhrase(field: ShapeField, value: string): string {
  return describeGarmentAttributesEn(attributesForShapeField(field, value)) || `${field} ${value}`;
}

function fieldInstruction(field: ShapeField, value: string): string {
  return describeGarmentShapeInstructionsEn(attributesForShapeField(field, value))[0] ?? '';
}

export function buildShapeRepairPrompt(input: {
  mismatches: ShapeMismatch[];
  blueprintImageNo?: number;
}): string {
  const lines = [
    'Repair only the garment silhouette mismatches listed below in Image 1. Keep everything else in Image 1 exactly the same: the person\'s face, body, pose, hands, camera angle, framing, background, lighting, other clothing and accessories, and each garment\'s fabric, surface texture, weave or knit, natural wrinkles and folds.',
    ...input.mismatches.map((mismatch) => {
      const subject = mismatch.label ? `${mismatch.label}, ` : '';
      const instruction = fieldInstruction(mismatch.field, mismatch.expected);
      const override = describeSilhouetteOverrideEn(attributesForShapeField(mismatch.field, mismatch.expected));
      return `- ${subject}${FIELD_LABELS[mismatch.field]}: currently ${shapePhrase(mismatch.field, mismatch.observed)}; it must be ${shapePhrase(mismatch.field, mismatch.expected)}.${instruction ? ` ${instruction}` : ''}${override ? ` ${override}` : ''}`;
    }),
    ...(input.blueprintImageNo !== undefined
      ? [
          `Image ${input.blueprintImageNo} is the shape blueprint sheet: a flat, outline-only line diagram with no fabric, texture, shading or folds. Use it only as a geometry reference for the corrected silhouette; never copy its flat outline-only look, the body diagram, guide lines, panel letters or any text from it into the output. The garment\'s fabric, texture and natural folds stay exactly as in Image 1.`,
        ]
      : []),
    'Output one photorealistic photo that matches Image 1 except for the corrected garment shape. No text, no logo, no watermark.',
  ];
  return lines.join('\n');
}

export interface ShapeEditImage {
  bytes: Buffer;
  mime: string;
}

export function buildShapeEditRequest(
  prompt: string,
  images: ShapeEditImage[],
  config: RelayConfig,
  options: { aspectRatio: string; resolution: string; model?: string },
): Record<string, unknown> {
  if (images.length === 0) throw new Error('[shape] 修补请求至少需要 1 张图');
  const relayImages: RelayImage[] = images.map((image, index) => ({
    label: index === 0 ? 'result' : `reference ${index}`,
    mime: image.mime,
    bytes: image.bytes,
  }));
  if (config.protocol === 'gemini') {
    return buildGeminiImageBody(prompt, relayImages, {
      aspectRatio: options.aspectRatio,
      imageSize: options.resolution,
    });
  }
  const model = options.model ?? config.model;
  const isBanana = /banana/i.test(model);
  const params: Record<string, unknown> = {
    images: images.map((image) => toDataUrl(image.bytes, image.mime)),
    ...(isBanana
      ? { aspectRatio: options.aspectRatio, imageSize: options.resolution }
      : { aspect_ratio: options.aspectRatio, resolution: options.resolution, quality: 'auto' }),
  };
  const version = relayVersionParam(model, config.version);
  if (version) params.version = version;
  return { model, prompt, params };
}

export type ShapeRepairExecutor = (
  config: AppConfig,
  body: Record<string, unknown>,
) => Promise<{ status: 'succeeded' | 'failed'; resultUrl?: string; usage?: unknown; error?: string }>;

export interface ShapeReviewInput {
  /** 结果图（试衣结果是人物图，单品图是白底商品图）。 */
  image: Buffer;
  mime?: string;
  /** 需要核对的每件衣服（多件试衣时合并成一次视觉请求）。 */
  checks: ShapeCheckItem[];
  config: AppConfig;
  /** 修补时附在结果图后面的蓝图（试衣是一张合并面板表，单品图是单品蓝图）。 */
  blueprint?: ShapeImage;
  aspectRatio: string;
  resolution: string;
  model?: string;
  visionExecute?: ShapeVisionExecutor;
  repairExecute?: ShapeRepairExecutor;
}

export interface ShapeReviewOutcome {
  check?: ShapeCheckSummary;
  repair?: ShapeRepairSummary;
  /** 修补成功后的新结果图；没有修补时为 undefined。 */
  image?: Buffer;
  repaired: boolean;
}

const SKIP_REASONS = new Set(['vision-not-configured', 'shape-check-disabled', 'no-shape-targets']);

/**
 * 生成后自动核对/修补的最坏情况预估：1 次视觉核对 + 至多 1 次生图修补。
 * 只在真正会执行时计入（开关未关闭、视觉可用、至少一件有蓝图且有可核对目标）。
 */
export function estimateShapeReviewCostCny(testCase: Pick<TestCase, 'garmentImages'>, config: AppConfig): number {
  if (config.relay.shapeCheck === false) return 0;
  if (!config.relay.visionModel?.trim() || !resolveVisionApiKey(config.relay) || !hasVisionBaseUrl(config.relay)) return 0;
  const hasTargets = testCase.garmentImages.some(
    (garment) =>
      hasRelayBlueprint(garment) &&
      targetShapeFields(garment.categories, garment.garmentAttributes).length > 0,
  );
  if (!hasTargets) return 0;
  return visionEstimateCostCny(config.relay) + relayEstimateCostCny(config.relay);
}

/** 核对被跳过（开关关闭/没配视觉模型/没有可查字段）时不算失败，也不该写记录。 */
export function isShapeCheckSkipReason(reason: string | undefined): boolean {
  return reason !== undefined && SKIP_REASONS.has(reason);
}

/**
 * 一次完整的生成后核对：多件衣服合并成一次视觉请求 → 合并差异 → 最多修补一次（只发结果图 + 蓝图）。
 * 没配视觉模型/关闭开关时不产生记录，也不影响正常结果。
 */
export async function reviewShape(input: ShapeReviewInput): Promise<ShapeReviewOutcome> {
  const checks = input.checks.filter((item) => item.targets.length > 0);
  if (checks.length === 0) return { repaired: false };
  const common = {
    image: input.image,
    mime: input.mime ?? 'image/jpeg',
    config: input.config,
    ...(input.visionExecute ? { execute: input.visionExecute } : {}),
  };
  const result = checks.length === 1
    ? await checkGeneratedShape({
        ...common,
        targets: checks[0]!.targets,
        ...(checks[0]!.garmentLabel ? { garmentLabel: checks[0]!.garmentLabel } : {}),
      })
    : await checkGeneratedShapes({ ...common, checks });
  if (isShapeCheckSkipReason(result.reason)) return { repaired: false };

  const status: ShapeCheckSummary['status'] = result.status;
  const check: ShapeCheckSummary = {
    status,
    checkedFields: [...result.checkedFields],
    ...(result.unverifiableFields.length > 0 ? { unverifiableFields: [...result.unverifiableFields] } : {}),
    mismatches: result.mismatches.map((mismatch) => ({ ...mismatch })),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.costCny !== undefined ? { costCny: result.costCny } : {}),
  };

  if (status !== 'mismatch' || !input.blueprint) return { check, repaired: false };

  const mismatches = result.mismatches;
  const fields = [...new Set(mismatches.map((mismatch) => mismatch.field))];
  try {
    const prompt = buildShapeRepairPrompt({ mismatches, blueprintImageNo: 2 });
    const body = buildShapeEditRequest(
      prompt,
      [
        { bytes: input.image, mime: input.mime ?? 'image/jpeg' },
        { bytes: input.blueprint.bytes, mime: input.blueprint.mime },
      ],
      input.config.relay,
      { aspectRatio: input.aspectRatio, resolution: input.resolution, ...(input.model ? { model: input.model } : {}) },
    );
    const execute = input.repairExecute ?? runRelayRequest;
    const result = await execute(input.config, body);
    if (result.status === 'succeeded' && result.resultUrl) {
      const repairedImage = await normalizeUploadImage(await downloadGenerated(result.resultUrl));
      const repairCost = actualRelayCost(result.usage);
      return {
        check,
        repair: {
          attempted: true,
          status: 'succeeded',
          fields,
          ...(repairCost !== undefined ? { costCny: repairCost } : {}),
        },
        image: repairedImage,
        repaired: true,
      };
    }
    return {
      check,
      repair: {
        attempted: true,
        status: 'failed',
        fields,
        ...(result.error ? { error: result.error } : {}),
      },
      repaired: false,
    };
  } catch (error) {
    return {
      check,
      repair: { attempted: true, status: 'failed', fields, error: describeError(error) },
      repaired: false,
    };
  }
}
