import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  isBananaModel,
  isRelayProtocol,
  isVisionProtocol,
  ROOT,
  resolveRelayVersion,
  visionProtocolOf,
  type AppConfig,
  type RelayConfig,
  type RelayModelOption,
  type RelayProtocol,
  type RelayVersion,
  type VisionModelOption,
  type VisionProtocol,
} from './config.ts';
import { transaction, type Db } from './db.ts';
import {
  ImageSizeError,
  normalizeImageSizeCatalog,
  type ImageSizeCatalog,
} from './sizes.ts';

/** 本机覆盖配置：优先级高于 .env，不进仓库。 */
export const SETTINGS_FILE = join(ROOT, 'settings.local.json');

export const RELAY_MODEL_MAX_LENGTH = 100;
const API_KEY_MAX_LENGTH = 512;

/** 模型设置下拉里默认的可选 AI 模型列表（未自定义时使用），每条带自己的接口协议。 */
export const DEFAULT_RELAY_MODELS: readonly RelayModelOption[] = [
  { model: 'tt-image-2.5', protocol: 'media' },
  { model: 'tt-image-3', protocol: 'media' },
  { model: 'banana-3', protocol: 'gemini' },
];
/** 自定义可选模型列表最多条数（去重后）。 */
export const RELAY_MODELS_MAX_COUNT = 20;

/** 保存模型列表时每项可为模型名（旧格式，按名称推断协议）或 { model, protocol? }。 */
export type RelayModelOptionInput = string | { model: string; protocol?: string };

/** 保存视觉模型列表时每项可为模型名或 { model, protocol? }；缺省协议一律按 openai-chat。 */
export type VisionModelOptionInput = string | { model: string; protocol?: string };

export class RelaySettingsError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'RelaySettingsError';
  }
}

/** 覆盖文件里的中转字段；未出现的字段继续使用 .env 的值。 */
export interface RelaySettings {
  /** 空串表示明确清空（不回退 .env），此时试衣会被拒绝。 */
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** 未设置时按模型名自动推断。 */
  version?: RelayVersion;
  /** 接口协议：media（/v1/media/generate 异步任务）、gemini（generateContent 同步）、openai-images（/v1/images/edits/async multipart + /v1/images/tasks/{id}）或 openai-images-sync（同步 /v1/images/edits|generations）；未设置时跟随 .env，默认 media。 */
  protocol?: RelayProtocol;
  /** 自定义的可选 AI 模型列表（每条带接口协议）；未设置时用 DEFAULT_RELAY_MODELS。 */
  models?: RelayModelOption[];
  /** 照片解析用的视觉理解模型；未设置时回退环境变量，null 表示显式关闭视觉。 */
  visionModel?: string | null;
  /** 视觉模型接口协议；未设置时回退环境变量，再默认 openai-chat。 */
  visionProtocol?: VisionProtocol;
  /** 自定义的可选视觉模型列表（每条带视觉协议）；未设置时回退 .env 里的视觉模型单条。 */
  visionModels?: VisionModelOption[];
  /** 视觉模型专用 API Key；未设置时沿用当前 apiKey。 */
  visionApiKey?: string;
  /** 视觉模型专用地址；未设置时沿用当前 baseUrl。 */
  visionBaseUrl?: string;
  /** 网页试衣的出图尺寸目录与默认值（一套多拍固定 2K · 2:3，不使用该目录）；未设置时回退 .env / 内置目录。 */
  imageSize?: ImageSizeCatalog;
  /** 生成后用视觉模型核对版型、必要时修补一次；未设置时回退 .env，默认关闭。 */
  shapeCheck?: boolean;
}

/** 网页保存时的增量修改：undefined 表示保持不变。 */
export interface RelaySettingsPatch {
  /** undefined = 保持；'' = 明确清空；其他 = 设置为该值。 */
  apiKey?: string;
  /** undefined = 保持；'' = 移除覆盖（回退 .env）；其他 = 规范化后设置。 */
  baseUrl?: string;
  /** undefined = 保持；'' = 移除覆盖（回退 .env）；其他 = 设置。 */
  model?: string;
  /** undefined = 保持；'' = 移除覆盖（按模型名自动推断）；其他 = 显式设置。 */
  version?: RelayVersion | '';
  /** undefined = 保持；'' = 移除覆盖（回退 .env，默认 media）；其他 = 显式设置。 */
  protocol?: RelayProtocol | '';
  /** undefined = 保持；[] = 移除覆盖（回退默认列表）；非空 = 规范化后设置。 */
  models?: RelayModelOptionInput[];
  /** undefined = 保持；null = 显式关闭（压过 .env）；'' = 移除覆盖（回退 .env）；其他 = 规范化后设置。 */
  visionModel?: string | null;
  /** undefined = 保持；'' = 移除覆盖（回退 .env，再默认 openai-chat）；其他 = 显式设置。 */
  visionProtocol?: VisionProtocol | '';
  /** undefined = 保持；null = 移除覆盖（回退 .env 推导的视觉模型列表）；数组（含 []）= 规范化后设置。 */
  visionModels?: VisionModelOptionInput[] | null;
  /** undefined = 保持；'' = 移除独立 Key 覆盖（回退当前 apiKey）；其他 = 规范化后设置。 */
  visionApiKey?: string;
  /** undefined = 保持；'' = 移除覆盖（视觉请求回退当前 baseUrl）；其他 = 规范化后设置。 */
  visionBaseUrl?: string;
  /** undefined = 保持；null = 移除覆盖（回退 .env / 内置目录）；对象 = 规范化后设置。 */
  imageSize?: ImageSizeCatalog | null;
  /** undefined = 保持；null = 移除覆盖（回退 .env，默认关闭）；布尔值 = 显式设置。 */
  shapeCheck?: boolean | null;
}

/** 中转根地址：只接受 http(s)，去掉尾部斜杠以及误粘的 /v1 及之后任何接口路径。 */
export function normalizeRelayBaseUrl(raw: string, label = '中转地址'): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new RelaySettingsError(`${label}不能为空`);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RelaySettingsError(`${label}不是合法 URL，例如 https://relay.example`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RelaySettingsError(`${label}只支持 http:// 或 https://`);
  }
  if (url.search || url.hash) {
    throw new RelaySettingsError(`${label}不要带查询参数或 #`);
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  // /v1、/v1beta 及其后面都是具体接口路径（/v1/media/generate、/v1/images/generations、/v1beta/models/...:generateContent），只保留前面的根路径。
  pathname = pathname.replace(/\/v1(?:beta)?(?:\/.*)?$/i, '');
  pathname = pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

export function normalizeRelayModel(raw: string): string {
  const model = raw.trim();
  if (!model) throw new RelaySettingsError('模型名不能为空');
  if (model.length > RELAY_MODEL_MAX_LENGTH) {
    throw new RelaySettingsError(`模型名不能超过 ${RELAY_MODEL_MAX_LENGTH} 个字符`);
  }
  if (/\s/.test(model)) throw new RelaySettingsError('模型名不能包含空白字符');
  return model;
}

interface ModelOptionsSpec<P extends string> {
  listLabel: string;
  parseProtocol: (raw: unknown, position: string) => P;
  defaultProtocol: (model: string) => P;
}

function normalizeModelOptions<P extends string>(
  raw: unknown,
  spec: ModelOptionsSpec<P>,
): Array<{ model: string; protocol: P }> {
  if (!Array.isArray(raw)) throw new RelaySettingsError(`${spec.listLabel}必须是数组`);
  const result: Array<{ model: string; protocol: P }> = [];
  raw.forEach((item, index) => {
    const position = `${spec.listLabel}第 ${index + 1} 项`;
    let rawModel: string;
    let rawProtocol: unknown;
    if (typeof item === 'string') {
      rawModel = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      if (typeof entry.model !== 'string') throw new RelaySettingsError(`${position}：model 必须是文本`);
      rawModel = entry.model;
      rawProtocol = entry.protocol;
    } else {
      throw new RelaySettingsError(`${position}必须是模型名或 { model, protocol } 对象`);
    }
    let model: string;
    try {
      model = normalizeRelayModel(rawModel);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new RelaySettingsError(`${position}：${reason}`);
    }
    const protocol = rawProtocol === undefined
      ? spec.defaultProtocol(model)
      : spec.parseProtocol(rawProtocol, position);
    if (!result.some((entry) => entry.model === model)) result.push({ model, protocol });
  });
  if (result.length > RELAY_MODELS_MAX_COUNT) {
    throw new RelaySettingsError(`${spec.listLabel}最多 ${RELAY_MODELS_MAX_COUNT} 个模型`);
  }
  return result;
}

const RELAY_MODEL_OPTIONS_SPEC: ModelOptionsSpec<RelayProtocol> = {
  listLabel: '可选模型列表',
  parseProtocol: (raw, position) => {
    if (isRelayProtocol(raw)) return raw;
    throw new RelaySettingsError(`${position}：protocol 只允许 media、gemini、openai-images 或 openai-images-sync`);
  },
  defaultProtocol: (model) => (isBananaModel(model) ? 'gemini' : 'media'),
};

const VISION_MODEL_OPTIONS_SPEC: ModelOptionsSpec<VisionProtocol> = {
  listLabel: '视觉模型列表',
  parseProtocol: (raw, position) => {
    if (isVisionProtocol(raw)) return raw;
    throw new RelaySettingsError(`${position}：protocol 只允许 openai-chat 或 gemini`);
  },
  defaultProtocol: () => 'openai-chat',
};

/**
 * 规范化可选 AI 模型列表：接受旧格式字符串（按模型名推断协议）或 { model, protocol? } 对象；
 * 每项按模型名校验、保序去重（保留先出现项）、限制条数；空数组合法。
 */
export function normalizeRelayModelOptions(raw: unknown): RelayModelOption[] {
  return normalizeModelOptions(raw, RELAY_MODEL_OPTIONS_SPEC);
}

/** 规范化可选视觉模型列表：缺省协议一律 openai-chat（不按模型名推断）；空数组合法。 */
export function normalizeVisionModelOptions(raw: unknown): VisionModelOption[] {
  return normalizeModelOptions(raw, VISION_MODEL_OPTIONS_SPEC);
}

/** 下拉里展示的可选模型条目：自定义列表或默认列表，当前模型不在列表里时按当前协议补到最前。 */
export function resolveRelayModelChoices(
  currentModel: string,
  currentProtocol: RelayProtocol,
  override: RelaySettings,
): RelayModelOption[] {
  const choices = override.models && override.models.length > 0
    ? override.models.map((item) => ({ model: item.model, protocol: item.protocol }))
    : DEFAULT_RELAY_MODELS.map((item) => ({ model: item.model, protocol: item.protocol }));
  if (currentModel && !choices.some((item) => item.model === currentModel)) {
    choices.unshift({ model: currentModel, protocol: currentProtocol });
  }
  return choices;
}

/**
 * 下拉里展示的可选视觉模型：显式覆盖列表优先（空数组也是覆盖），否则由纯 .env defaults 推导单条；
 * 当前模型在列表里时把该条协议对齐为生效协议，不在列表里时补到最前；当前关闭（空模型）不补。
 */
export function resolveVisionModelChoices(
  currentModel: string,
  currentProtocol: VisionProtocol,
  override: RelaySettings,
  envDefaults?: RelayConfig,
): VisionModelOption[] {
  const choices = override.visionModels !== undefined
    ? override.visionModels.map((item) => ({ model: item.model, protocol: item.protocol }))
    : (() => {
      const envModel = envDefaults?.visionModel?.trim() ?? '';
      return envModel ? [{ model: envModel, protocol: visionProtocolOf(envDefaults!) }] : [];
    })();
  if (currentModel) {
    const existing = choices.find((item) => item.model === currentModel);
    if (existing) existing.protocol = currentProtocol;
    else choices.unshift({ model: currentModel, protocol: currentProtocol });
  }
  return choices;
}

export function normalizeApiKey(raw: string): string {
  const key = raw.trim();
  if (key.length > API_KEY_MAX_LENGTH) {
    throw new RelaySettingsError(`API Key 不能超过 ${API_KEY_MAX_LENGTH} 个字符`);
  }
  return key;
}

/** 把覆盖叠加到 .env 解析出的中转配置上，返回生效配置。 */
export function resolveRelayConfig(defaults: RelayConfig, override: RelaySettings): RelayConfig {
  const model = override.model ?? defaults.model;
  const version = resolveRelayVersion(override.version, model);
  const protocol = override.protocol ?? defaults.protocol;
  const baseUrl = override.baseUrl ?? defaults.baseUrl;
  const apiKey = override.apiKey === '' ? undefined : (override.apiKey ?? defaults.apiKey);
  const resolved: RelayConfig = { ...defaults, apiKey, baseUrl, model, version, protocol };
  const visionModel = override.visionModel === null ? undefined : (override.visionModel || defaults.visionModel);
  if (visionModel) resolved.visionModel = visionModel;
  else delete resolved.visionModel;
  const visionProtocol = override.visionProtocol ?? defaults.visionProtocol;
  if (visionProtocol) resolved.visionProtocol = visionProtocol;
  else delete resolved.visionProtocol;
  const visionApiKey = override.visionApiKey ?? defaults.visionApiKey;
  if (visionApiKey) resolved.visionApiKey = visionApiKey;
  else delete resolved.visionApiKey;
  const visionBaseUrl = override.visionBaseUrl ?? defaults.visionBaseUrl;
  if (visionBaseUrl) resolved.visionBaseUrl = visionBaseUrl;
  else delete resolved.visionBaseUrl;
  const imageSize = override.imageSize ?? defaults.imageSize;
  if (imageSize) resolved.imageSize = imageSize;
  else delete resolved.imageSize;
  const shapeCheck = override.shapeCheck ?? defaults.shapeCheck;
  if (shapeCheck !== undefined) resolved.shapeCheck = shapeCheck;
  else delete resolved.shapeCheck;
  return resolved;
}

function describeFile(file: string): string {
  return basename(file);
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

/** 中转设置的读写接口：本机写文件，托管模式写数据库里所有账号共享的全局设置。 */
export interface RelaySettingsStoreLike {
  load(): RelaySettings;
  /** 是否存在任一中转覆盖字段。 */
  hasOverride(): boolean;
  effective(): RelayConfig;
  /** 构造时传入的纯 .env 默认中转配置（用于视觉候选列表回退计算）。 */
  envDefaults?(): RelayConfig;
  update(patch: RelaySettingsPatch): RelayConfig;
  clear(): RelayConfig;
}

function parseOverride(label: string, parsed: unknown): RelaySettings {
  const name = label;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RelaySettingsError(`${name} 必须是对象`);
  }
  const relay = (parsed as Record<string, unknown>).relay;
  if (relay === undefined) return {};
  if (!relay || typeof relay !== 'object' || Array.isArray(relay)) {
    throw new RelaySettingsError(`${name} 里的 relay 必须是对象`);
  }
  const raw = relay as Record<string, unknown>;
  const override: RelaySettings = {};
  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== 'string') throw new RelaySettingsError(`${name} 里的 relay.apiKey 必须是文本`);
    override.apiKey = normalizeApiKey(raw.apiKey);
  }
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl !== 'string') throw new RelaySettingsError(`${name} 里的 relay.baseUrl 必须是文本`);
    if (raw.baseUrl.trim()) override.baseUrl = normalizeRelayBaseUrl(raw.baseUrl);
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string') throw new RelaySettingsError(`${name} 里的 relay.model 必须是文本`);
    if (raw.model.trim()) override.model = normalizeRelayModel(raw.model);
  }
  if (raw.version !== undefined) {
    if (raw.version !== 'flare' && raw.version !== 'sunburst' && raw.version !== 'standard' && raw.version !== 'highspeed') {
      throw new RelaySettingsError(`${name} 里的 relay.version 只允许 flare、sunburst、standard 或 highspeed`);
    }
    override.version = raw.version;
  }
  if (raw.protocol !== undefined) {
    if (!isRelayProtocol(raw.protocol)) {
      throw new RelaySettingsError(`${name} 里的 relay.protocol 只允许 media、gemini、openai-images 或 openai-images-sync`);
    }
    override.protocol = raw.protocol;
  }
  if (raw.visionModel !== undefined) {
    if (raw.visionModel === null) {
      override.visionModel = null;
    } else if (typeof raw.visionModel !== 'string') {
      throw new RelaySettingsError(`${name} 里的 relay.visionModel 必须是文本或 null`);
    } else if (raw.visionModel.trim()) {
      override.visionModel = normalizeRelayModel(raw.visionModel);
    }
  }
  if (raw.visionProtocol !== undefined) {
    if (!isVisionProtocol(raw.visionProtocol)) {
      throw new RelaySettingsError(`${name} 里的 relay.visionProtocol 只允许 openai-chat 或 gemini`);
    }
    override.visionProtocol = raw.visionProtocol;
  }
  if (raw.visionModels !== undefined) {
    // 读取时宽松：坏掉的视觉列表忽略（回退 .env 推导），但合法空数组必须保留为显式覆盖。
    try {
      override.visionModels = normalizeVisionModelOptions(raw.visionModels);
    } catch {
      // Ignore malformed stored vision model list.
    }
  }
  if (raw.visionApiKey !== undefined) {
    if (typeof raw.visionApiKey !== 'string') {
      throw new RelaySettingsError(`${name} 里的 relay.visionApiKey 必须是文本`);
    }
    if (raw.visionApiKey.trim()) override.visionApiKey = normalizeApiKey(raw.visionApiKey);
  }
  if (raw.visionBaseUrl !== undefined) {
    if (typeof raw.visionBaseUrl !== 'string') {
      throw new RelaySettingsError(`${name} 里的 relay.visionBaseUrl 必须是文本`);
    }
    if (raw.visionBaseUrl.trim()) override.visionBaseUrl = normalizeRelayBaseUrl(raw.visionBaseUrl, '视觉模型地址');
  }
  if (raw.models !== undefined) {
    // 读取时宽松：手改文件/库里坏掉的列表直接忽略（回退默认列表），不让 bootstrap 因脏数据整体失败。
    try {
      const models = normalizeRelayModelOptions(raw.models);
      if (models.length > 0) override.models = models;
    } catch {
      // Ignore malformed stored model list.
    }
  }
  if (raw.imageSize !== undefined) {
    // 读取时宽松：坏掉的尺寸目录直接忽略（回退 .env / 内置目录），不让 bootstrap 失败。
    try {
      override.imageSize = normalizeImageSizeCatalog(raw.imageSize);
    } catch {
      // Ignore malformed stored image size catalog.
    }
  }
  if (raw.shapeCheck !== undefined) {
    if (typeof raw.shapeCheck !== 'boolean') {
      throw new RelaySettingsError(`${name} 里的 relay.shapeCheck 必须是 true 或 false`);
    }
    override.shapeCheck = raw.shapeCheck;
  }
  return override;
}

/** 把增量修改合并到已有覆盖上；空串表示移除覆盖（apiKey 空串表示明确清空）。 */
export function mergeRelaySettings(current: RelaySettings, patch: RelaySettingsPatch): RelaySettings {
  const next: RelaySettings = { ...current };

  if (patch.apiKey !== undefined) {
    const key = normalizeApiKey(patch.apiKey);
    // 非空写入；明确清除时保留空串，空串在 resolveRelayConfig 里会屏蔽 .env 的 Key。
    next.apiKey = key;
  }

  if (patch.baseUrl !== undefined) {
    const baseUrl = patch.baseUrl.trim() ? normalizeRelayBaseUrl(patch.baseUrl) : '';
    if (baseUrl) next.baseUrl = baseUrl;
    else delete next.baseUrl;
  }

  if (patch.model !== undefined) {
    const model = patch.model.trim() ? normalizeRelayModel(patch.model) : '';
    if (model) next.model = model;
    else delete next.model;
  }

  if (patch.version !== undefined) {
    if (patch.version === '') delete next.version;
    else next.version = patch.version;
  }

  if (patch.protocol !== undefined) {
    if (patch.protocol === '') delete next.protocol;
    else next.protocol = patch.protocol;
  }

  if (patch.models !== undefined) {
    const models = normalizeRelayModelOptions(patch.models);
    if (models.length > 0) next.models = models;
    else delete next.models;
  }

  if (patch.visionModel !== undefined) {
    if (patch.visionModel === null) {
      next.visionModel = null;
    } else {
      const visionModel = patch.visionModel.trim() ? normalizeRelayModel(patch.visionModel) : '';
      if (visionModel) next.visionModel = visionModel;
      else delete next.visionModel;
    }
  }

  if (patch.visionProtocol !== undefined) {
    if (patch.visionProtocol === '') delete next.visionProtocol;
    else next.visionProtocol = patch.visionProtocol;
  }

  if (patch.visionModels !== undefined) {
    if (patch.visionModels === null) delete next.visionModels;
    else next.visionModels = normalizeVisionModelOptions(patch.visionModels);
  }

  if (patch.visionApiKey !== undefined) {
    const visionApiKey = patch.visionApiKey.trim() ? normalizeApiKey(patch.visionApiKey) : '';
    if (visionApiKey) next.visionApiKey = visionApiKey;
    else delete next.visionApiKey;
  }

  if (patch.visionBaseUrl !== undefined) {
    const visionBaseUrl = patch.visionBaseUrl.trim()
      ? normalizeRelayBaseUrl(patch.visionBaseUrl, '视觉模型地址')
      : '';
    if (visionBaseUrl) next.visionBaseUrl = visionBaseUrl;
    else delete next.visionBaseUrl;
  }

  if (patch.imageSize !== undefined) {
    if (patch.imageSize === null) {
      delete next.imageSize;
    } else {
      try {
        next.imageSize = normalizeImageSizeCatalog(patch.imageSize);
      } catch (error) {
        if (error instanceof ImageSizeError) throw new RelaySettingsError(error.message);
        throw error;
      }
    }
  }

  if (patch.shapeCheck !== undefined) {
    if (patch.shapeCheck === null) delete next.shapeCheck;
    else next.shapeCheck = patch.shapeCheck;
  }

  return next;
}

function assertVisionModelChoicesLimit(
  resolved: RelayConfig,
  override: RelaySettings,
  defaults: RelayConfig,
): void {
  const choices = resolveVisionModelChoices(
    resolved.visionModel ?? '',
    visionProtocolOf(resolved),
    override,
    defaults,
  );
  if (choices.length > RELAY_MODELS_MAX_COUNT) {
    throw new RelaySettingsError(`视觉模型列表最多 ${RELAY_MODELS_MAX_COUNT} 个模型`);
  }
}

function hasFields(value: RelaySettings): boolean {
  return Object.values(value).some((entry) => entry !== undefined);
}

/** 本机中转设置的读写；defaults 是纯 .env 解析出的中转配置。 */
export class RelaySettingsStore implements RelaySettingsStoreLike {
  constructor(
    private readonly file: string = SETTINGS_FILE,
    private readonly defaults: RelayConfig,
  ) {}

  load(): RelaySettings {
    if (!existsSync(this.file)) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      throw new RelaySettingsError(`${describeFile(this.file)} 不是合法 JSON`);
    }
    return parseOverride(describeFile(this.file), parsed);
  }

  /** 覆盖文件里是否存在任一中转字段。 */
  hasOverride(): boolean {
    return hasFields(this.load());
  }

  effective(): RelayConfig {
    return resolveRelayConfig(this.defaults, this.load());
  }

  envDefaults(): RelayConfig {
    return { ...this.defaults };
  }

  /** 合并并落盘，返回新的生效配置。没有任何覆盖字段时删除文件。 */
  update(patch: RelaySettingsPatch): RelayConfig {
    const next = mergeRelaySettings(this.load(), patch);
    const resolved = resolveRelayConfig(this.defaults, next);
    assertVisionModelChoicesLimit(resolved, next, this.defaults);
    if (hasFields(next)) {
      writeJsonAtomic(this.file, { relay: next });
    } else {
      this.removeFile();
    }
    return resolved;
  }

  clear(): RelayConfig {
    this.removeFile();
    return resolveRelayConfig(this.defaults, {});
  }

  private removeFile(): void {
    if (existsSync(this.file)) rmSync(this.file, { force: true });
  }
}

/** 托管模式：存在 SQLite app_settings 里的共享中转设置，defaults 是纯 .env 解析出的中转配置。 */
export const RELAY_SETTINGS_KEY = 'relay';

export class DbRelaySettingsStore implements RelaySettingsStoreLike {
  constructor(
    private readonly db: Db,
    private readonly defaults: RelayConfig,
  ) {}

  load(): RelaySettings {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(RELAY_SETTINGS_KEY) as
      | { value: string }
      | undefined;
    if (!row) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      throw new RelaySettingsError('数据库里的中转设置不是合法 JSON');
    }
    return parseOverride('数据库里的中转设置', parsed);
  }

  hasOverride(): boolean {
    return hasFields(this.load());
  }

  effective(): RelayConfig {
    return resolveRelayConfig(this.defaults, this.load());
  }

  envDefaults(): RelayConfig {
    return { ...this.defaults };
  }

  update(patch: RelaySettingsPatch): RelayConfig {
    return transaction(this.db, () => {
      const next = mergeRelaySettings(this.load(), patch);
      const resolved = resolveRelayConfig(this.defaults, next);
      assertVisionModelChoicesLimit(resolved, next, this.defaults);
      if (hasFields(next)) {
        this.db
          .prepare(
            `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(RELAY_SETTINGS_KEY, JSON.stringify({ relay: next }), new Date().toISOString());
      } else {
        this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(RELAY_SETTINGS_KEY);
      }
      return resolved;
    });
  }

  clear(): RelayConfig {
    this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(RELAY_SETTINGS_KEY);
    return resolveRelayConfig(this.defaults, {});
  }
}

/** 用解析后的配置替换运行中的 relay 配置，并清掉已移除的可选覆盖字段。 */
export function replaceRelayConfig(target: RelayConfig, next: RelayConfig): void {
  const mutable = target as unknown as Record<string, unknown>;
  for (const key of ['apiKey', 'visionModel', 'visionProtocol', 'visionApiKey', 'visionBaseUrl', 'imageSize', 'shapeCheck'] as const) {
    if (next[key] === undefined) delete mutable[key];
  }
  Object.assign(target, next);
}

/** 原地更新 config.relay，让运行中的服务下一次请求立即使用新配置。 */
export function applyRelaySettings(config: AppConfig, store: RelaySettingsStoreLike): void {
  replaceRelayConfig(config.relay, store.effective());
}
