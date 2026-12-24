import type { AppConfig, RelayConfig } from './config.ts';
import { relayVersionParam } from './config.ts';
import {
  GARMENT_CUFF_LANDMARK_VALUES,
  GARMENT_DRAPE_VALUES,
  GARMENT_FIT_VALUES,
  GARMENT_HEM_LANDMARK_VALUES,
  GARMENT_SILHOUETTE_VALUES,
  GARMENT_SLEEVE_LENGTH_VALUES,
  describeGarmentAttributesEn,
  describeGarmentShapeInstructionsEn,
  type GarmentAttributes,
} from './garment-attributes.ts';
import { shapeFamilyOf } from './garment-shape-spec.ts';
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
import type { Category, ShapeCheckSummary, ShapeRepairSummary } from './types.ts';
import { downloadGenerated } from './pose-gen.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { describeError } from './http.ts';

/**
 * 生成后校验：用视觉模型读取结果图上的版型字段，在代码里与目标逐项比较；
 * 不一致时只修这些差异一次，并且只发结果图和蓝图（绝不发旧单品照，避免又被旧剪裁锚住）。
 */

export type ShapeField = 'fit' | 'silhouette' | 'hemLandmark' | 'sleeveLength' | 'cuffLandmark' | 'drape';

const FIELD_ORDER: ShapeField[] = ['fit', 'silhouette', 'hemLandmark', 'sleeveLength', 'cuffLandmark', 'drape'];

const FIELD_VALUES: Record<ShapeField, readonly string[]> = {
  fit: GARMENT_FIT_VALUES,
  silhouette: GARMENT_SILHOUETTE_VALUES,
  hemLandmark: GARMENT_HEM_LANDMARK_VALUES,
  sleeveLength: GARMENT_SLEEVE_LENGTH_VALUES,
  cuffLandmark: GARMENT_CUFF_LANDMARK_VALUES,
  drape: GARMENT_DRAPE_VALUES,
};

const FIELD_LABELS: Record<ShapeField, string> = {
  fit: 'Fit',
  silhouette: 'Silhouette',
  hemLandmark: 'Hem length',
  sleeveLength: 'Sleeve length',
  cuffLandmark: 'Cuff position',
  drape: 'Fabric drape',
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

/** 只取该品类能画出、也确实填了的版型字段；下装不看袖子。 */
export function targetShapeFields(
  categories: Category[],
  attributes?: GarmentAttributes,
): ShapeTarget[] {
  const family = shapeFamilyOf(categories);
  if (!family || !attributes) return [];
  const targets: ShapeTarget[] = [];
  for (const field of FIELD_ORDER) {
    if (family === 'bottoms' && (field === 'sleeveLength' || field === 'cuffLandmark')) continue;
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

export async function checkGeneratedShape(input: CheckGeneratedShapeInput): Promise<ShapeCheckResult> {
  const { targets, config } = input;
  if (targets.length === 0) return unverifiable('no-shape-targets');
  if (config.relay.shapeCheck === false) return unverifiable('shape-check-disabled');
  const model = config.relay.visionModel?.trim();
  if (!model) return unverifiable('vision-not-configured');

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
        ...(input.garmentLabel ? { label: input.garmentLabel } : {}),
      });
    }
  }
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

function shapePhrase(field: ShapeField, value: string): string {
  return describeGarmentAttributesEn({ [field]: value } as GarmentAttributes) || `${field} ${value}`;
}

function fieldInstruction(field: ShapeField, value: string): string {
  return describeGarmentShapeInstructionsEn({ [field]: value } as GarmentAttributes)[0] ?? '';
}

export function buildShapeRepairPrompt(input: {
  mismatches: ShapeMismatch[];
  blueprintImageNo?: number;
}): string {
  const lines = [
    'Repair only the garment silhouette mismatches listed below in Image 1. Keep everything else in Image 1 exactly the same: the person\'s face, body, pose, hands, camera angle, framing, background, lighting, other clothing and accessories.',
    ...input.mismatches.map((mismatch) => {
      const subject = mismatch.label ? `${mismatch.label}, ` : '';
      const instruction = fieldInstruction(mismatch.field, mismatch.expected);
      return `- ${subject}${FIELD_LABELS[mismatch.field]}: currently ${shapePhrase(mismatch.field, mismatch.observed)}; it must be ${shapePhrase(mismatch.field, mismatch.expected)}.${instruction ? ` ${instruction}` : ''}`;
    }),
    ...(input.blueprintImageNo !== undefined
      ? [
          `Image ${input.blueprintImageNo} is the shape blueprint sheet. Use it only as a geometry guide for the corrected shape; never copy the body diagram, guide lines, panel letters or any text from it into the output.`,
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
  /** 需要核对的每件衣服（多件试衣时逐件核对后合并差异）。 */
  checks: Array<{ garmentLabel: string; targets: ShapeTarget[] }>;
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
 * 一次完整的生成后核对：逐件检查 → 合并差异 → 最多修补一次（只发结果图 + 蓝图）。
 * 没配视觉模型/关闭开关时不产生记录，也不影响正常结果。
 */
export async function reviewShape(input: ShapeReviewInput): Promise<ShapeReviewOutcome> {
  const checkedFields: string[] = [];
  const unverifiableFields: string[] = [];
  const mismatches: ShapeMismatch[] = [];
  let checkCost = 0;
  let sawCheck = false;
  for (const item of input.checks) {
    if (item.targets.length === 0) continue;
    const result = await checkGeneratedShape({
      image: input.image,
      mime: input.mime ?? 'image/jpeg',
      targets: item.targets,
      config: input.config,
      garmentLabel: item.garmentLabel,
      ...(input.visionExecute ? { execute: input.visionExecute } : {}),
    });
    if (result.reason && SKIP_REASONS.has(result.reason)) continue;
    sawCheck = true;
    if (result.costCny) checkCost += result.costCny;
    for (const field of result.checkedFields) {
      if (!checkedFields.includes(field)) checkedFields.push(field);
    }
    for (const field of result.unverifiableFields) {
      if (!unverifiableFields.includes(field)) unverifiableFields.push(field);
    }
    mismatches.push(...result.mismatches);
  }
  if (!sawCheck) return { repaired: false };

  const status: ShapeCheckSummary['status'] =
    mismatches.length > 0 ? 'mismatch' : checkedFields.length > 0 ? 'pass' : 'unverifiable';
  const check: ShapeCheckSummary = {
    status,
    checkedFields,
    ...(unverifiableFields.length > 0 ? { unverifiableFields } : {}),
    mismatches: mismatches.map((mismatch) => ({ ...mismatch })),
    ...(checkCost > 0 ? { costCny: checkCost } : {}),
  };

  if (status !== 'mismatch' || !input.blueprint) return { check, repaired: false };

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
