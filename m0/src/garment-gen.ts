import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { relayEstimateCostCny, relayVersionParam, type AppConfig, type RelayConfig } from './config.ts';
import { describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { normalizeUploadImage } from './image-prep.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import { downloadGenerated } from './pose-gen.ts';
import {
  buildGeminiImageBody,
  runRelayRequest,
  actualRelayCost,
  sanitizeRelayRequest,
  toDataUrl,
} from './providers/relay-media.ts';
import { RunBlockedError } from './run-service.ts';
import type { RunRecorder } from './run-store.ts';
import type { ProviderRunResult, WardrobeRunRecord } from './types.ts';
import {
  describeGarmentShapeInstructionsEn,
  describeVisiblePartsEn,
  type GarmentAttributes,
} from './garment-attributes.ts';
import { describeGarmentDetail, findSubcategory, WARDROBE_MAX_DETAILS } from './wardrobe.ts';

export const GARMENT_ASPECT_RATIO = '1:1';
export const GARMENT_RESOLUTION = '1K';

export interface GarmentSource {
  bytes: Buffer;
  mime: string;
}

export type GarmentExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;

/**
 * 把裁剪图/单品照还原成干净的白底商品图。
 * 带版型属性时以属性为准重塑版型（用户可在衣柜里改属性）；没有版型属性时保留 Image 1 的真实版型。
 * 被遮挡的单品按可见部分补全，绝不抄外层衣服。
 * detailCount > 0 时说明 Image 2..N 是同一件衣服的细节特写，细节以它们为准。
 */
export function buildGarmentPrompt(
  subcategory: string,
  color?: string,
  attributes?: GarmentAttributes,
  detailCount = 0,
): string {
  const detail = describeGarmentDetail(subcategory, color);
  const shape = describeGarmentShapeInstructionsEn(attributes);
  const occluded = attributes?.occluded === true;
  const visibleParts = describeVisiblePartsEn(attributes?.visibleParts);
  const hint = occluded ? attributes?.reconstructionHint?.replace(/\s+/g, ' ').trim() : '';
  const lines = [
    `Extract the garment from Image 1 and turn it into a clean standalone product photo of ${detail}.`,
    occluded
      ? `Image 1 shows only the visible parts of this garment${visibleParts ? ` (${visibleParts})` : ''}, with other clothing or the wearer covering the rest.`
      : 'If a person is wearing or holding the garment, remove the person, hands, body, other clothing and the background completely.',
    occluded
      ? 'Reconstruct a complete, coherent garment, inferring the hidden portions only from the material, colour, construction and design shown in the visible parts.'
      : 'Keep only this single garment.',
    ...(hint
      ? [
          `USER NOTES FOR THE HIDDEN PARTS — the user knows this garment and may be adding their own judgment: "${hint}". Apply these notes to the portions covered in Image 1 and treat them as authoritative over guesses from the visible parts. They do not override clear evidence in Image 1: keep every visible color and design detail exactly as shown, and do not add features the notes do not ask for or invent hidden details the notes rule out.`,
        ]
      : []),
    'Show it flat-laid or naturally standing upright, front view, centered, filling about 80% of the frame.',
    'Keep the exact same color, pattern, print, buttons, zipper, collar, fabric texture and design details as in Image 1. Do not redesign these design details.',
    ...(detailCount > 0
      ? [
          `${detailCount === 1 ? 'Image 2 is a close-up detail photo' : `Images 2-${detailCount + 1} are close-up detail photos`} of the same garment. Use ${detailCount === 1 ? 'it' : 'them'} to reproduce the exact fabric texture, weave or knit, pattern, print, buttons, zipper, trims, stitching and labels ${detailCount === 1 ? 'it shows' : 'they show'}. Where a detail photo and Image 1 show the same detail differently, follow the detail photo. ${detailCount === 1 ? 'It only describes' : 'They only describe'} details: the garment's overall cut, color and shape still come from Image 1 and any fit/shape instructions below. Do not copy the background, hands, hangers or props from the detail ${detailCount === 1 ? 'photo' : 'photos'}.`,
        ]
      : []),
    shape.length > 0
      ? [
          "GARMENT FIT AND SHAPE — HIGHEST PRIORITY. This description is authoritative and overrides the cut visible in Image 1: reshape the garment's silhouette, width, length, shoulder seam position, sleeve length, cuff position and hem landing to match it, even where the photo shows a different cut.",
          ...shape,
          'The resulting shape must be clearly visible in the product photo.',
        ].join(' ')
      : 'Preserve the real cut and proportions seen in Image 1: the same width, length, shoulder seam position, sleeve length, cuff position and hem landing. Do not slim, taper, lengthen, shorten, crop, flare or reshape it into a more standard or flattering product silhouette. A garment that looks loose, boxy, short or asymmetric must stay that way.',
    ...(occluded
      ? [
          'The garment covering it is NOT part of this garment. Never copy the covering garment\'s colour, knit or fabric texture, collar, cuffs or category; the result must be the inner garment itself, not the covering garment or a hybrid.',
          'Do not add decoration, logos or design features that the visible parts do not support. If the visible evidence does not establish the full outline, use the simplest continuous garment consistent with it.',
        ]
      : []),
    'Pure plain white background with soft, even studio lighting and a subtle natural shadow. Photorealistic fabric texture.',
    'No text, no logo, no watermark, no props, no extra items, no people.',
    'Output a square product photo.',
  ];
  return lines.join('\n');
}

/**
 * 按当前中转协议组装请求体：gemini 走 inlineData，media 走 params.images（与姿势生成一致）。
 * 细节图作为附加参考图排在源图之后（Image 2..N），与提示词里的编号对应。
 */
export function buildGarmentRequest(
  prompt: string,
  source: GarmentSource,
  config: RelayConfig,
  detailImages: GarmentSource[] = [],
): Record<string, unknown> {
  if (source.bytes.length === 0) throw new Error('[garment] 参考图为空');
  if (detailImages.length > WARDROBE_MAX_DETAILS) {
    throw new Error(`[garment] 细节图最多 ${WARDROBE_MAX_DETAILS} 张`);
  }
  for (const detail of detailImages) {
    if (detail.bytes.length === 0) throw new Error('[garment] 细节图为空');
  }

  const model = config.model;
  if (config.protocol === 'gemini') {
    const images = [
      { label: 'source', mime: source.mime, bytes: source.bytes },
      ...detailImages.map((detail, index) => ({
        label: `detail ${index + 1}`,
        mime: detail.mime,
        bytes: detail.bytes,
      })),
    ];
    return buildGeminiImageBody(prompt, images, {
      aspectRatio: GARMENT_ASPECT_RATIO,
      imageSize: GARMENT_RESOLUTION,
    });
  }

  const isBanana = /banana/i.test(model);
  const params: Record<string, unknown> = {
    images: [source, ...detailImages].map((image) => toDataUrl(image.bytes, image.mime)),
    ...(isBanana
      ? { aspectRatio: GARMENT_ASPECT_RATIO, imageSize: GARMENT_RESOLUTION }
      : { aspect_ratio: GARMENT_ASPECT_RATIO, resolution: GARMENT_RESOLUTION, quality: 'auto' }),
  };
  const version = relayVersionParam(model, config.version);
  if (version) params.version = version;
  return { model, prompt, params };
}

/** 调用前检查凭证；缺 Key 时抛 RunBlockedError（400）。 */
export function assertGarmentReady(config: AppConfig): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成单品图需要 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeGarmentRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `garment-${stamp}-${suffix}`;
}

export interface GarmentGenerationInput {
  /** 参考图：通常是照片里裁出来的单品图。 */
  image: Buffer;
  /** 同一件衣服的细节特写，作为附加参考图（Image 2..N），最多 4 张。 */
  detailImages?: Buffer[];
  subcategory: string;
  color?: string;
  garmentAttributes?: GarmentAttributes;
  config: AppConfig;
  /** 测试注入；默认走真实中转。 */
  execute?: GarmentExecutor;
  /** 测试用：改写运行目录和账本写入，避免碰真实 runs/。 */
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  /** 托管模式的记账/配额钩子；设置后替代 recordLedger。 */
  recorder?: RunRecorder;
}

export interface GarmentGenerationOutcome {
  record: WardrobeRunRecord;
  /** 成功时为规范化后的 JPEG；失败时为空。 */
  image?: Buffer;
}

/**
 * 重新生成单品图：凭证检查 → 预留额度 → 保存脱敏请求 → 调中转生图 → 下载规范化 → 写运行记录和账本。
 * 结果只返回给调用方，不落 result 文件（用户保存后由衣柜自己落盘）。
 */
export async function runGarmentImageGeneration(input: GarmentGenerationInput): Promise<GarmentGenerationOutcome> {
  const { config, subcategory } = input;
  assertGarmentReady(config);

  const rawDetails = input.detailImages ?? [];
  if (rawDetails.length > WARDROBE_MAX_DETAILS) {
    throw new RunBlockedError(`细节图最多 ${WARDROBE_MAX_DETAILS} 张`, 400);
  }
  let source: Buffer;
  let details: Buffer[];
  try {
    source = await normalizeUploadImage(input.image);
    details = [];
    for (const [index, raw] of rawDetails.entries()) {
      try {
        details.push(await normalizeUploadImage(raw));
      } catch (error) {
        throw new Error(`细节图 ${index + 1}：${describeError(error)}`);
      }
    }
  } catch (error) {
    throw new RunBlockedError(describeError(error), 400);
  }

  const color = input.color?.trim() ?? '';
  const runsRoot = input.runsDir ?? RUNS_DIR;
  const runId = makeGarmentRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const estimatedCostCny = relayEstimateCostCny(config.relay);

  // 付费前预留额度：超限时在这里抛出，中转调用不会发生，也不建运行目录。
  input.recorder?.reserve({
    runId,
    kind: 'garment',
    provider: 'relay',
    model: config.relay.model,
    version: config.relay.version,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  let result: ProviderRunResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let image: Buffer | undefined;

  try {
    const body = buildGarmentRequest(
      buildGarmentPrompt(subcategory, color || undefined, input.garmentAttributes, details.length),
      { bytes: source, mime: 'image/jpeg' },
      config.relay,
      details.map((bytes) => ({ bytes, mime: 'image/jpeg' })),
    );
    writeJson(join(runDir, 'request.json'), sanitizeRelayRequest(body));
    const execute = input.execute ?? runRelayRequest;
    result = await execute(config, body);
  } catch (error) {
    result = {
      status: 'failed',
      totalLatencyMs: Date.now() - startedAtMs,
      error: describeError(error),
    };
  }

  if (result.status === 'succeeded' && result.resultUrl) {
    try {
      const downloaded = await downloadGenerated(result.resultUrl);
      image = await normalizeUploadImage(downloaded);
    } catch (error) {
      image = undefined;
      result = {
        ...result,
        status: 'failed',
        error: `云端生成成功但结果图片处理失败：${describeError(error)}`,
      };
    }
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      rawSubmit: result.rawSubmit,
      rawFinal: result.rawFinal,
    }),
  );

  const subcategoryName = findSubcategory(subcategory)?.name ?? subcategory;
  const record: WardrobeRunRecord = {
    kind: 'garment',
    runId,
    provider: 'relay',
    model: config.relay.model,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    error,
    estimatedSummary: `单品图 ${subcategoryName}${color ? ` ${color}` : ''} · ${config.relay.model}`,
    subcategory,
    ...(color ? { color } : {}),
  };

  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);
  return { record, image };
}
