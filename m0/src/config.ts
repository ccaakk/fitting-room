import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { imageSizeCatalogFromEnv, type ImageSizeCatalog } from './sizes.ts';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENV_FILE = join(ROOT, '.env');

if (existsSync(ENV_FILE)) {
  loadEnvFile(ENV_FILE);
}

export interface OssConfig {
  region: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  stsToken?: string;
  prefix: string;
}

export type RelayVersion = 'flare' | 'sunburst' | 'standard' | 'highspeed';

/** banana 系列走 gemini 协议，中转不返回实际扣费，估算固定按 ¥0.20/张。 */
export const BANANA_ESTIMATE_CNY = 0.2;

const ALL_RELAY_VERSIONS: readonly RelayVersion[] = ['flare', 'sunburst', 'standard', 'highspeed'];

/** 中转通道的接口协议：media 走 /v1/media/generate 异步任务，gemini 走 Gemini 兼容的 generateContent，openai-images 走 /v1/images/edits/async multipart（文生图 /v1/images/generations/async）+ /v1/images/tasks/{id}，openai-images-sync 走标准同步 /v1/images/edits（multipart）与 /v1/images/generations（JSON）。 */
export type RelayProtocol = 'media' | 'gemini' | 'openai-images' | 'openai-images-sync';

/** 所有可选的中转出图协议（配置、设置文件与网页接口共用同一份校验）。 */
export function isRelayProtocol(raw: unknown): raw is RelayProtocol {
  return raw === 'media' || raw === 'gemini' || raw === 'openai-images' || raw === 'openai-images-sync';
}

/** 管理员配置的可选 AI 模型条目：每个模型自带接口协议。 */
export interface RelayModelOption {
  model: string;
  protocol: RelayProtocol;
}

/** 视觉模型的接口协议：openai-chat 走 /v1/chat/completions，gemini 走原生 generateContent。 */
export type VisionProtocol = 'openai-chat' | 'gemini';

export const VISION_PROTOCOLS: readonly VisionProtocol[] = ['openai-chat', 'gemini'];

/** 所有可选的视觉接口协议（配置、设置文件与网页接口共用同一份校验）。 */
export function isVisionProtocol(raw: unknown): raw is VisionProtocol {
  return raw === 'openai-chat' || raw === 'gemini';
}

/** 管理员配置的可选视觉模型条目：每个模型自带视觉接口协议。 */
export interface VisionModelOption {
  model: string;
  protocol: VisionProtocol;
}

export interface RelayConfig {
  apiKey?: string;
  baseUrl: string;
  model: string;
  version: RelayVersion;
  protocol: RelayProtocol;
  unitCostCny: number;
  /** 照片解析用的视觉理解模型；空表示功能关闭。 */
  visionModel?: string;
  /** 视觉模型接口协议；缺失时按 openai-chat 兼容旧配置。 */
  visionProtocol?: VisionProtocol;
  /** 视觉模型专用 API Key；未设置时视觉请求沿用 apiKey。 */
  visionApiKey?: string;
  /** 视觉模型专用地址；未设置时沿用 baseUrl，设置后仅视觉请求使用。 */
  visionBaseUrl?: string;
  /** 视觉解析单次预估费用（元），未设置时用默认值。 */
  visionUnitCostCny?: number;
  /** 生成后用视觉模型核对版型、必要时修补一次；默认关闭，开启后额外计费。 */
  shapeCheck?: boolean;
  /** 桌宠图集是否用 4K 生图产出 960×1280 高分母版（RELAY_PET_HIRES，默认开；仅 4K 可用协议生效）。 */
  petHires?: boolean;
  /** 网页试衣的出图尺寸目录与默认值（一套多拍固定 2K · 2:3，不使用该目录）；缺省时使用内置 1K/2K/4K × 常用画幅、默认 2K + 2:3。 */
  imageSize?: ImageSizeCatalog;
}

/** 解析 RELAY_PET_HIRES：默认开启，0/false/off/no 显式关闭。 */
export function resolvePetHires(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  const value = raw.trim();
  if (!value) return true;
  return !/^(0|false|off|no)$/i.test(value);
}

/** 生效的视觉协议：旧配置或缺失时一律按 OpenAI Chat 兼容接口处理，不按模型名推断。 */
export function visionProtocolOf(relay: Pick<RelayConfig, 'visionProtocol'>): VisionProtocol {
  return isVisionProtocol(relay.visionProtocol) ? relay.visionProtocol : 'openai-chat';
}

/** 视觉请求专用 Key 优先；未设置时沿用中转/生图 Key。 */
export function resolveVisionApiKey(relay: Pick<RelayConfig, 'apiKey' | 'visionApiKey'>): string | undefined {
  return relay.visionApiKey || relay.apiKey;
}

/** 视觉解析单次预估费用默认值。 */
export const VISION_UNIT_COST_DEFAULT_CNY = 0.05;

export interface AppConfig {
  sampleApiBaseUrl?: string;
  sampleApiKey?: string;
  sampleModel: string;
  sampleUnitCostCny?: number;
  relay: RelayConfig;
  dashscopeApiKey?: string;
  dashscopeBaseUrl: string;
  bailianModel: string;
  aidgeApiKey?: string;
  aidgeEndpoint: string;
  oss?: OssConfig;
  signedUrlTtlSeconds: number;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  costs: {
    bailianUnitCny: number;
    aidge1kUnitCny: number;
    aidge2kUnitCny: number;
  };
}

export function expandEnvReferences(
  raw: string,
  lookup: (name: string) => string | undefined = (name) => process.env[name],
): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match: string, reference: string) => {
    return lookup(reference)?.trim() ?? '';
  });
}

function optionalEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const expanded = expandEnvReferences(raw).trim();
  return expanded ? expanded : undefined;
}

function numberEnv(name: string, fallback: number, options?: { positive?: boolean }): number {
  const raw = optionalEnv(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || (options?.positive && value <= 0)) {
    throw new Error(`环境变量 ${name} 不是有效数字`);
  }
  return value;
}

/** Relay root URL: explicit value, else the origin of SAMPLE_API_BASE_URL, else lk888. */
export function resolveRelayBaseUrl(explicit: string | undefined, sampleApiBaseUrl: string | undefined): string {
  if (explicit) {
    return stripRelayApiSuffix(explicit);
  }
  if (sampleApiBaseUrl) {
    try {
      return new URL(sampleApiBaseUrl).origin;
    } catch {
      // Fall through to the default below.
    }
  }
  return 'https://api.lk888.ai';
}

/** 去掉误粘进根地址的 /v1、/v1beta 及其后的接口路径（如 /v1/media/generate、/v1beta/models/...）。 */
export function stripRelayApiSuffix(raw: string): string {
  let value = raw.trim().replace(/\/+$/, '');
  value = value.replace(/\/v1(?:beta)?(?:\/.*)?$/i, '');
  return value.replace(/\/+$/, '');
}

export function resolveRelayProtocol(raw: string | undefined): RelayProtocol {
  if (!raw) return 'media';
  if (isRelayProtocol(raw)) return raw;
  throw new Error('RELAY_PROTOCOL 只允许 media、gemini、openai-images 或 openai-images-sync');
}

export function resolveVisionProtocol(raw: string | undefined): VisionProtocol {
  if (!raw) return 'openai-chat';
  if (isVisionProtocol(raw)) return raw;
  throw new Error('RELAY_VISION_PROTOCOL 只允许 openai-chat 或 gemini');
}

export function isBananaModel(model: string): boolean {
  return /banana/i.test(model);
}

function isMinimaxModel(model: string): boolean {
  return /minimax/i.test(model);
}

function isTtImageModel(model: string): boolean {
  return /tt-image/i.test(model);
}

/** 单次预估费用：banana 固定 ¥0.20，其余用配置的 RELAY_UNIT_COST_CNY。 */
export function relayEstimateCostCny(relay: Pick<RelayConfig, 'model' | 'unitCostCny'>): number {
  return isBananaModel(relay.model) ? BANANA_ESTIMATE_CNY : relay.unitCostCny;
}

/** 视觉解析单次预估费用：未配置时用默认值。 */
export function visionEstimateCostCny(relay: Pick<RelayConfig, 'visionUnitCostCny'>): number {
  return relay.visionUnitCostCny ?? VISION_UNIT_COST_DEFAULT_CNY;
}

/**
 * 按模型家族解析 version：
 * - minimax 系列只接受 standard / highspeed，默认 standard（配置里残留 flare/sunburst 时也回落到 standard）；
 * - banana 与 tt-image 保持原有语义（banana 默认 sunburst，tt-image 默认 flare）。
 */
export function resolveRelayVersion(raw: string | undefined, model: string): RelayVersion {
  if (raw && !(ALL_RELAY_VERSIONS as readonly string[]).includes(raw)) {
    throw new Error('RELAY_VERSION 只允许 flare、sunburst、standard 或 highspeed');
  }
  if (isMinimaxModel(model)) {
    return raw === 'highspeed' ? 'highspeed' : 'standard';
  }
  if (raw === 'flare' || raw === 'sunburst') return raw;
  return isBananaModel(model) ? 'sunburst' : 'flare';
}

/**
 * 各模型家族支持的 version 参数：
 * - banana（gemini 协议）不传；
 * - minimax 系列只传 standard / highspeed；
 * - tt-image 系列只传 flare / sunburst；
 * - 未知模型不传，避免把某个家族的值发给不认识它的中转。
 */
export function relayVersionParam(model: string, version: RelayVersion): string | undefined {
  if (isBananaModel(model)) return undefined;
  if (isMinimaxModel(model)) return version === 'highspeed' ? 'highspeed' : 'standard';
  if (isTtImageModel(model)) return version === 'sunburst' ? 'sunburst' : 'flare';
  return undefined;
}

export function loadConfig(): AppConfig {
  const bucket = optionalEnv('OSS_BUCKET');
  const accessKeyId = optionalEnv('OSS_ACCESS_KEY_ID');
  const accessKeySecret = optionalEnv('OSS_ACCESS_KEY_SECRET');

  let oss: OssConfig | undefined;
  if (bucket && accessKeyId && accessKeySecret) {
    oss = {
      region: optionalEnv('OSS_REGION') ?? 'oss-cn-beijing',
      bucket,
      accessKeyId,
      accessKeySecret,
      stsToken: optionalEnv('OSS_STS_TOKEN'),
      prefix: (optionalEnv('OSS_PREFIX') ?? 'fitting-room-m0').replace(/^\/+|\/+$/g, ''),
    };
  }

  const sampleUnitCostRaw = optionalEnv('SAMPLE_UNIT_COST_CNY');
  let sampleUnitCostCny: number | undefined;
  if (sampleUnitCostRaw !== undefined) {
    sampleUnitCostCny = Number(sampleUnitCostRaw);
    if (!Number.isFinite(sampleUnitCostCny) || sampleUnitCostCny <= 0) {
      throw new Error('环境变量 SAMPLE_UNIT_COST_CNY 必须大于 0');
    }
  }

  const sampleApiBaseUrl = optionalEnv('SAMPLE_API_BASE_URL');
  const sampleApiKey = optionalEnv('SAMPLE_API_KEY');
  const relayBaseUrl = resolveRelayBaseUrl(optionalEnv('RELAY_BASE_URL'), sampleApiBaseUrl);
  const relayModel = optionalEnv('RELAY_TRYON_MODEL') ?? 'tt-image-2.5';
  const relayVersion = resolveRelayVersion(optionalEnv('RELAY_VERSION'), relayModel);
  const relayProtocol = resolveRelayProtocol(optionalEnv('RELAY_PROTOCOL'));
  const imageSize = imageSizeCatalogFromEnv(optionalEnv);
  const relayUnitCostRaw = optionalEnv('RELAY_UNIT_COST_CNY');
  let relayUnitCostCny = 0.05;
  if (relayUnitCostRaw !== undefined) {
    relayUnitCostCny = Number(relayUnitCostRaw);
    if (!Number.isFinite(relayUnitCostCny) || relayUnitCostCny <= 0) {
      throw new Error('环境变量 RELAY_UNIT_COST_CNY 必须大于 0');
    }
  }
  const visionModel = optionalEnv('RELAY_VISION_MODEL');
  const visionProtocolRaw = optionalEnv('RELAY_VISION_PROTOCOL');
  const visionProtocol = visionProtocolRaw === undefined ? undefined : resolveVisionProtocol(visionProtocolRaw);
  const shapeCheckRaw = optionalEnv('RELAY_SHAPE_CHECK');
  // 默认关闭：试衣固定只调用一次出图；需要生成后逐件核对/自动修补时显式设 true。
  const shapeCheck = shapeCheckRaw === undefined ? false : !/^(0|false|off|no)$/i.test(shapeCheckRaw.trim());
  const visionUnitCostRaw = optionalEnv('RELAY_VISION_UNIT_COST_CNY');
  let visionUnitCostCny = VISION_UNIT_COST_DEFAULT_CNY;
  if (visionUnitCostRaw !== undefined) {
    visionUnitCostCny = Number(visionUnitCostRaw);
    if (!Number.isFinite(visionUnitCostCny) || visionUnitCostCny <= 0) {
      throw new Error('环境变量 RELAY_VISION_UNIT_COST_CNY 必须大于 0');
    }
  }

  return {
    sampleApiBaseUrl,
    sampleApiKey,
    sampleModel: optionalEnv('SAMPLE_GEN_MODEL') ?? 'gpt-image-1',
    sampleUnitCostCny,
    relay: {
      apiKey: optionalEnv('RELAY_API_KEY') ?? sampleApiKey,
      baseUrl: relayBaseUrl,
      model: relayModel,
      version: relayVersion,
      protocol: relayProtocol,
      unitCostCny: relayUnitCostCny,
      visionModel,
      ...(visionProtocol ? { visionProtocol } : {}),
      visionUnitCostCny,
      shapeCheck,
      petHires: resolvePetHires(optionalEnv('RELAY_PET_HIRES')),
      imageSize,
    },
    dashscopeApiKey: optionalEnv('DASHSCOPE_API_KEY'),
    dashscopeBaseUrl: (optionalEnv('DASHSCOPE_BASE_URL') ?? 'https://dashscope.aliyuncs.com/api/v1').replace(/\/+$/, ''),
    bailianModel: optionalEnv('BAILIAN_TRYON_MODEL') ?? 'aitryon-plus',
    aidgeApiKey: optionalEnv('AIDGE_API_KEY'),
    aidgeEndpoint: optionalEnv('AIDGE_ENDPOINT') ?? 'https://aidge.cn-beijing.aliyuncs.com/',
    oss,
    signedUrlTtlSeconds: numberEnv('M0_SIGNED_URL_TTL_SECONDS', 3600, { positive: true }),
    pollIntervalMs: numberEnv('M0_POLL_INTERVAL_MS', 5000, { positive: true }),
    pollTimeoutMs: numberEnv('M0_POLL_TIMEOUT_MS', 300_000, { positive: true }),
    costs: {
      bailianUnitCny: numberEnv('BAILIAN_UNIT_COST_CNY', 0.5),
      aidge1kUnitCny: numberEnv('AIDGE_1K_UNIT_COST_CNY', 0.4),
      aidge2kUnitCny: numberEnv('AIDGE_2K_UNIT_COST_CNY', 0.5),
    },
  };
}

/** Presence-only view, safe to print. Never returns key values. */
export function credentialPresence(config: AppConfig): Record<string, boolean | string> {
  return {
    SAMPLE_API: Boolean(config.sampleApiBaseUrl && config.sampleApiKey),
    SAMPLE_GEN_MODEL: config.sampleModel,
    SAMPLE_UNIT_COST_CNY:
      config.sampleUnitCostCny === undefined ? false : `¥${config.sampleUnitCostCny.toFixed(2)}/张`,
    RELAY_API_KEY: Boolean(config.relay.apiKey),
    RELAY_TRYON_MODEL: `${config.relay.model} · ${config.relay.protocol} · ${config.relay.version} · ¥${relayEstimateCostCny(config.relay).toFixed(2)}/次`,
    DASHSCOPE_API_KEY: Boolean(config.dashscopeApiKey),
    AIDGE_API_KEY: Boolean(config.aidgeApiKey),
    OSS: config.oss ? `${config.oss.region}/${config.oss.bucket}` : false,
  };
}
