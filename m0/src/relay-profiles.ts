import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  isRelayProtocol,
  isVisionProtocol,
  ROOT,
  type RelayModelOption,
  type RelayProtocol,
  type RelayVersion,
  type VisionModelOption,
  type VisionProtocol,
} from './config.ts';
import { transaction, type Db } from './db.ts';
import {
  normalizeApiKey,
  normalizeRelayBaseUrl,
  normalizeRelayModel,
  normalizeRelayModelOptions,
  normalizeVisionModelOptions,
  RELAY_MODELS_MAX_COUNT,
  resolveRelayModelChoices,
  RelaySettingsError,
  writeJsonAtomic,
} from './settings.ts';

/** 已保存的模型设置配置；本机写独立文件，托管模式写 app_settings。 */
export const RELAY_PROFILES_FILE = join(ROOT, 'relay-profiles.local.json');
export const RELAY_PROFILES_KEY = 'relay_profiles';
export const RELAY_PROFILE_NAME_MAX_LENGTH = 40;
export const RELAY_PROFILES_MAX_COUNT = 20;

/** 表单级快照：空 baseUrl / visionBaseUrl 表示保存后回退，缺省 version 表示自动；visionModel 空串表示该配置关闭视觉。 */
export interface RelayProfileInput {
  name: string;
  baseUrl: string;
  model: string;
  protocol: RelayProtocol;
  version?: RelayVersion;
  models: RelayModelOption[];
  visionModel: string;
  visionProtocol: VisionProtocol;
  visionModels: VisionModelOption[];
  visionBaseUrl: string;
  /** 生成后核对版型并自动修补（每次额外 1 次视觉 + 至多 1 次生图）；旧配置缺省按关闭。 */
  shapeCheck: boolean;
}

export interface RelayProfileRecord extends RelayProfileInput {
  id: string;
  /** 仅保存在服务端 / 本机文件，接口只返回是否已配置与尾号。 */
  apiKey?: string;
  /** 视觉模型专用 Key；未保存时视觉请求沿用 apiKey。 */
  visionApiKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RelayProfilePayload {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  protocol: RelayProtocol;
  version: RelayVersion | 'auto';
  models: RelayModelOption[];
  visionModel: string;
  visionProtocol: VisionProtocol;
  visionModels: VisionModelOption[];
  visionBaseUrl: string;
  shapeCheck: boolean;
  keyConfigured: boolean;
  keyHint?: string;
  visionKeyConfigured: boolean;
  visionKeyHint?: string;
  createdAt: string;
  updatedAt: string;
}

export class RelayProfileNotFoundError extends Error {
  readonly status = 404;

  constructor(message = '配置不存在') {
    super(message);
    this.name = 'RelayProfileNotFoundError';
  }
}

export function normalizeRelayProfileName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new RelaySettingsError('配置名称不能为空');
  if (name.length > RELAY_PROFILE_NAME_MAX_LENGTH) {
    throw new RelaySettingsError(`配置名称不能超过 ${RELAY_PROFILE_NAME_MAX_LENGTH} 个字符`);
  }
  if ([...name].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 32 || code === 127;
  })) {
    throw new RelaySettingsError('配置名称不能包含控制字符');
  }
  return name;
}

function normalizeProfileApiKey(raw: string): string {
  return normalizeApiKey(raw);
}

/** 校验并规范化“保存为配置”请求里的表单字段（不含 Key 来源解析）。 */
export function parseRelayProfileInput(root: unknown): RelayProfileInput {
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new RelaySettingsError('配置内容必须是对象');
  }
  const raw = root as Record<string, unknown>;

  if (typeof raw.name !== 'string') throw new RelaySettingsError('配置名称必须是文本');
  const name = normalizeRelayProfileName(raw.name);

  let baseUrl = '';
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl !== 'string') throw new RelaySettingsError('中转地址必须是文本');
    if (raw.baseUrl.trim()) baseUrl = normalizeRelayBaseUrl(raw.baseUrl);
  }

  if (typeof raw.model !== 'string') throw new RelaySettingsError('模型必须是文本');
  const model = normalizeRelayModel(raw.model);

  if (!isRelayProtocol(raw.protocol)) {
    throw new RelaySettingsError('protocol 只允许 media、gemini、openai-images 或 openai-images-sync');
  }
  const protocol = raw.protocol;

  let version: RelayVersion | undefined;
  if (raw.version !== undefined && raw.version !== '' && raw.version !== 'auto') {
    if (
      raw.version !== 'flare' &&
      raw.version !== 'sunburst' &&
      raw.version !== 'standard' &&
      raw.version !== 'highspeed'
    ) {
      throw new RelaySettingsError('version 只允许 auto、flare、sunburst、standard 或 highspeed');
    }
    version = raw.version;
  }

  let models: RelayModelOption[] = [];
  if (raw.models !== undefined) models = normalizeRelayModelOptions(raw.models);
  // 配置里保存完整的可选列表，且一定包含当前模型，回填表单时不用再依赖当前生效配置。
  const normalizedModels = resolveRelayModelChoices(
    model,
    protocol,
    models.length > 0 ? { models } : {},
  );

  let visionModel = '';
  if (raw.visionModel !== undefined) {
    if (typeof raw.visionModel !== 'string') throw new RelaySettingsError('视觉模型必须是文本');
    if (raw.visionModel.trim()) visionModel = normalizeRelayModel(raw.visionModel);
  }

  let visionProtocol: VisionProtocol = 'openai-chat';
  if (raw.visionProtocol !== undefined && raw.visionProtocol !== '') {
    if (!isVisionProtocol(raw.visionProtocol)) {
      throw new RelaySettingsError('visionProtocol 只允许 openai-chat 或 gemini');
    }
    visionProtocol = raw.visionProtocol;
  }

  let visionModels: VisionModelOption[];
  if (raw.visionModels !== undefined) {
    visionModels = normalizeVisionModelOptions(raw.visionModels);
  } else {
    visionModels = visionModel ? [{ model: visionModel, protocol: visionProtocol }] : [];
  }
  // 配置里保存完整的视觉候选列表：当前模型必须出现且协议与下拉一致；关闭视觉时保留候选列表。
  if (visionModel) {
    const existing = visionModels.find((entry) => entry.model === visionModel);
    if (existing) existing.protocol = visionProtocol;
    else visionModels.unshift({ model: visionModel, protocol: visionProtocol });
    if (visionModels.length > RELAY_MODELS_MAX_COUNT) {
      throw new RelaySettingsError(`视觉模型列表最多 ${RELAY_MODELS_MAX_COUNT} 个模型`);
    }
  }

  let visionBaseUrl = '';
  if (raw.visionBaseUrl !== undefined) {
    if (typeof raw.visionBaseUrl !== 'string') throw new RelaySettingsError('视觉模型地址必须是文本');
    if (raw.visionBaseUrl.trim()) visionBaseUrl = normalizeRelayBaseUrl(raw.visionBaseUrl, '视觉模型地址');
  }

  if (raw.shapeCheck !== undefined && typeof raw.shapeCheck !== 'boolean') {
    throw new RelaySettingsError('shapeCheck 必须是 true 或 false');
  }
  const shapeCheck = raw.shapeCheck === true;

  const input: RelayProfileInput = {
    name,
    baseUrl,
    model,
    protocol,
    models: normalizedModels.map((entry) => ({ ...entry })),
    visionModel,
    visionProtocol,
    visionModels: visionModels.map((entry) => ({ ...entry })),
    visionBaseUrl,
    shapeCheck,
  };
  if (version) input.version = version;
  return input;
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function cloneProfile(record: RelayProfileRecord): RelayProfileRecord {
  const copy: RelayProfileRecord = {
    ...record,
    models: record.models.map((entry) => ({ ...entry })),
    visionModels: record.visionModels.map((entry) => ({ ...entry })),
  };
  if (record.apiKey === undefined) delete copy.apiKey;
  if (record.visionApiKey === undefined) delete copy.visionApiKey;
  return copy;
}

function cloneProfileInput(input: RelayProfileInput): RelayProfileInput {
  const copy: RelayProfileInput = {
    name: input.name,
    baseUrl: input.baseUrl,
    model: input.model,
    protocol: input.protocol,
    models: input.models.map((entry) => ({ ...entry })),
    visionModel: input.visionModel,
    visionProtocol: input.visionProtocol,
    visionModels: input.visionModels.map((entry) => ({ ...entry })),
    visionBaseUrl: input.visionBaseUrl,
    shapeCheck: input.shapeCheck,
  };
  if (input.version) copy.version = input.version;
  return copy;
}

function withNormalizedKey(apiKey: string | undefined): string | undefined {
  if (apiKey === undefined) return undefined;
  const key = normalizeProfileApiKey(apiKey);
  return key || undefined;
}

function newProfileId(): string {
  return `rp_${randomBytes(8).toString('hex')}`;
}

export function addRelayProfile(
  profiles: readonly RelayProfileRecord[],
  input: RelayProfileInput,
  apiKey: string | undefined,
  now = new Date().toISOString(),
  visionApiKey?: string,
): { profiles: RelayProfileRecord[]; profile: RelayProfileRecord } {
  if (profiles.length >= RELAY_PROFILES_MAX_COUNT) {
    throw new RelaySettingsError(`最多保存 ${RELAY_PROFILES_MAX_COUNT} 套配置`);
  }
  if (profiles.some((item) => sameName(item.name, input.name))) {
    throw new RelaySettingsError(`已存在同名配置“${input.name}”`);
  }
  const profile: RelayProfileRecord = {
    ...cloneProfileInput(input),
    id: newProfileId(),
    createdAt: now,
    updatedAt: now,
  };
  const key = withNormalizedKey(apiKey);
  if (key) profile.apiKey = key;
  const visionKey = withNormalizedKey(visionApiKey);
  if (visionKey) profile.visionApiKey = visionKey;
  return { profiles: [...profiles.map(cloneProfile), profile], profile };
}

export function updateRelayProfile(
  profiles: readonly RelayProfileRecord[],
  id: string,
  input: RelayProfileInput,
  apiKey: string | undefined,
  now = new Date().toISOString(),
  visionApiKey?: string,
): { profiles: RelayProfileRecord[]; profile: RelayProfileRecord } {
  const index = profiles.findIndex((item) => item.id === id);
  if (index < 0) throw new RelayProfileNotFoundError();
  if (profiles.some((item, itemIndex) => itemIndex !== index && sameName(item.name, input.name))) {
    throw new RelaySettingsError(`已存在同名配置“${input.name}”`);
  }
  const current = profiles[index]!;
  const profile: RelayProfileRecord = {
    ...cloneProfileInput(input),
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: now,
  };
  const key = withNormalizedKey(apiKey);
  if (key) profile.apiKey = key;
  const visionKey = withNormalizedKey(visionApiKey);
  if (visionKey) profile.visionApiKey = visionKey;
  const next = profiles.map(cloneProfile);
  next[index] = profile;
  return { profiles: next, profile };
}

export function deleteRelayProfile(
  profiles: readonly RelayProfileRecord[],
  id: string,
): RelayProfileRecord[] {
  const index = profiles.findIndex((item) => item.id === id);
  if (index < 0) throw new RelayProfileNotFoundError();
  return profiles.filter((item) => item.id !== id).map(cloneProfile);
}

/** 给管理员的脱敏视图：绝不包含明文 apiKey。 */
export function relayProfilePayload(record: RelayProfileRecord): RelayProfilePayload {
  const payload: RelayProfilePayload = {
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    model: record.model,
    protocol: record.protocol,
    version: record.version ?? 'auto',
    models: record.models.map((entry) => ({ ...entry })),
    visionModel: record.visionModel,
    visionProtocol: record.visionProtocol,
    visionModels: record.visionModels.map((entry) => ({ ...entry })),
    visionBaseUrl: record.visionBaseUrl,
    shapeCheck: record.shapeCheck,
    keyConfigured: Boolean(record.apiKey),
    visionKeyConfigured: Boolean(record.visionApiKey),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  const key = record.apiKey ?? '';
  if (key.length > 8) payload.keyHint = `尾号 ${key.slice(-4)}`;
  const visionKey = record.visionApiKey ?? '';
  if (visionKey.length > 8) payload.visionKeyHint = `尾号 ${visionKey.slice(-4)}`;
  return payload;
}

function parseStoredProfile(label: string, raw: unknown, index: number): RelayProfileRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RelaySettingsError(`${label} 第 ${index + 1} 套配置必须是对象`);
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== 'string' || !value.id.trim()) {
    throw new RelaySettingsError(`${label} 第 ${index + 1} 套配置缺少 id`);
  }
  if (typeof value.createdAt !== 'string' || !value.createdAt.trim()) {
    throw new RelaySettingsError(`${label} 第 ${index + 1} 套配置缺少 createdAt`);
  }
  if (typeof value.updatedAt !== 'string' || !value.updatedAt.trim()) {
    throw new RelaySettingsError(`${label} 第 ${index + 1} 套配置缺少 updatedAt`);
  }
  const input = parseRelayProfileInput(value);
  const record: RelayProfileRecord = {
    ...input,
    id: value.id.trim(),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
  if (value.apiKey !== undefined) {
    if (typeof value.apiKey !== 'string') {
      throw new RelaySettingsError(`${label} 第 ${index + 1} 套配置的 apiKey 必须是文本`);
    }
    const key = normalizeProfileApiKey(value.apiKey);
    if (key) record.apiKey = key;
  }
  if (value.visionApiKey !== undefined) {
    if (typeof value.visionApiKey !== 'string') {
      throw new RelaySettingsError(`${label} 第 ${index + 1} 套配置的 visionApiKey 必须是文本`);
    }
    const key = normalizeProfileApiKey(value.visionApiKey);
    if (key) record.visionApiKey = key;
  }
  return record;
}

export function parseRelayProfilesDocument(label: string, parsed: unknown): RelayProfileRecord[] {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RelaySettingsError(`${label} 必须是对象`);
  }
  const rawProfiles = (parsed as Record<string, unknown>).profiles;
  if (rawProfiles === undefined) return [];
  if (!Array.isArray(rawProfiles)) {
    throw new RelaySettingsError(`${label} 里的 profiles 必须是数组`);
  }
  if (rawProfiles.length > RELAY_PROFILES_MAX_COUNT) {
    throw new RelaySettingsError(`${label} 最多保存 ${RELAY_PROFILES_MAX_COUNT} 套配置`);
  }
  const records = rawProfiles.map((raw, index) => parseStoredProfile(label, raw, index));
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const record of records) {
    if (ids.has(record.id)) throw new RelaySettingsError(`${label} 里有重复的配置 id`);
    if (names.has(record.name.toLowerCase())) throw new RelaySettingsError(`${label} 里有重复的配置名称`);
    ids.add(record.id);
    names.add(record.name.toLowerCase());
  }
  return records;
}

function readJsonFile(file: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new RelaySettingsError(`${basename(file)} 不是合法 JSON`);
  }
  return parsed;
}

/** 已保存配置的读写接口。 */
export interface RelayProfileStoreLike {
  load(): RelayProfileRecord[];
  save(profiles: readonly RelayProfileRecord[]): void;
}

/** 本机配置库：独立文件，避免“恢复 .env”等设置写入操作把它连带清掉。 */
export class FileRelayProfileStore implements RelayProfileStoreLike {
  constructor(private readonly file: string = RELAY_PROFILES_FILE) {}

  load(): RelayProfileRecord[] {
    if (!existsSync(this.file)) return [];
    return parseRelayProfilesDocument(basename(this.file), readJsonFile(this.file));
  }

  save(profiles: readonly RelayProfileRecord[]): void {
    if (profiles.length > 0) {
      writeJsonAtomic(this.file, { profiles });
    } else if (existsSync(this.file)) {
      rmSync(this.file, { force: true });
    }
  }
}

/** 托管模式配置库：复用通用 app_settings 表。 */
export class DbRelayProfileStore implements RelayProfileStoreLike {
  constructor(private readonly db: Db) {}

  load(): RelayProfileRecord[] {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(RELAY_PROFILES_KEY) as
      | { value: string }
      | undefined;
    if (!row) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      throw new RelaySettingsError('数据库里的模型配置不是合法 JSON');
    }
    return parseRelayProfilesDocument('数据库里的模型配置', parsed);
  }

  save(profiles: readonly RelayProfileRecord[]): void {
    transaction(this.db, () => {
      if (profiles.length > 0) {
        this.db
          .prepare(
            `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(RELAY_PROFILES_KEY, JSON.stringify({ profiles }), new Date().toISOString());
      } else {
        this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(RELAY_PROFILES_KEY);
      }
    });
  }
}