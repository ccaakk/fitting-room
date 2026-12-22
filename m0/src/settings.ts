import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ROOT, resolveRelayVersion, type AppConfig, type RelayConfig, type RelayVersion } from './config.ts';

/** 本机覆盖配置：优先级高于 .env，不进仓库。 */
export const SETTINGS_FILE = join(ROOT, 'settings.local.json');

export const RELAY_MODEL_MAX_LENGTH = 100;
const API_KEY_MAX_LENGTH = 512;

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
}

/** 中转根地址：只接受 http(s)，去掉尾部斜杠以及误粘的 /v1 及之后任何接口路径。 */
export function normalizeRelayBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new RelaySettingsError('中转地址不能为空');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new RelaySettingsError('中转地址不是合法 URL，例如 https://api.lk888.ai');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RelaySettingsError('中转地址只支持 http:// 或 https://');
  }
  if (url.search || url.hash) {
    throw new RelaySettingsError('中转地址不要带查询参数或 #');
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  // /v1 及其后面都是具体接口路径（/v1/media/generate、/v1/images/generations 等），只保留前面的根路径。
  pathname = pathname.replace(/\/v1(?:\/.*)?$/, '');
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

function normalizeApiKey(raw: string): string {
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
  const baseUrl = override.baseUrl ?? defaults.baseUrl;
  const apiKey = override.apiKey === '' ? undefined : (override.apiKey ?? defaults.apiKey);
  return { ...defaults, apiKey, baseUrl, model, version };
}

function describeFile(file: string): string {
  return basename(file);
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

function parseOverride(file: string, parsed: unknown): RelaySettings {
  const name = describeFile(file);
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
    if (raw.version !== 'flare' && raw.version !== 'sunburst') {
      throw new RelaySettingsError(`${name} 里的 relay.version 只允许 flare 或 sunburst`);
    }
    override.version = raw.version;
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

  return next;
}

function hasFields(value: RelaySettings): boolean {
  return Object.values(value).some((entry) => entry !== undefined);
}

/** 本机中转设置的读写；defaults 是纯 .env 解析出的中转配置。 */
export class RelaySettingsStore {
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
    return parseOverride(this.file, parsed);
  }

  /** 覆盖文件里是否存在任一中转字段。 */
  hasOverride(): boolean {
    return hasFields(this.load());
  }

  effective(): RelayConfig {
    return resolveRelayConfig(this.defaults, this.load());
  }

  /** 合并并落盘，返回新的生效配置。没有任何覆盖字段时删除文件。 */
  update(patch: RelaySettingsPatch): RelayConfig {
    const next = mergeRelaySettings(this.load(), patch);
    if (hasFields(next)) {
      writeJsonAtomic(this.file, { relay: next });
    } else {
      this.removeFile();
    }
    return resolveRelayConfig(this.defaults, next);
  }

  clear(): RelayConfig {
    this.removeFile();
    return resolveRelayConfig(this.defaults, {});
  }

  private removeFile(): void {
    if (existsSync(this.file)) rmSync(this.file, { force: true });
  }
}

/** 原地更新 config.relay，让运行中的服务下一次请求立即使用新配置。 */
export function applyRelaySettings(config: AppConfig, store: RelaySettingsStore): void {
  Object.assign(config.relay, store.effective());
}
