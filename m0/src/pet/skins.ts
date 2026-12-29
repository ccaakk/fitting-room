import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSkinBundleZip, expectedBundleFiles } from './bundle.ts';
import type { PetAtlasRenderDescriptor } from './atlas/types.ts';
import type { StoredAtlasFrameLayout } from './frame-layout.ts';
import { isPetSkinId } from './ids.ts';
import type { PetActionSkinManifest } from './manifest.ts';

/** 桌宠皮肤在 DATA_DIR/users/<uid>/pets/<skinId>/ 下的持久化元数据。 */
export type PetSkinStatus = 'preparing' | 'running' | 'succeeded' | 'failed';

/** 桌宠来源图：试衣历史结果，或一套多拍的某张已完成造型图。 */
export type PetSkinSourceKind = 'history' | 'lookset-shot';

/** 桌宠皮肤渲染类型：动作表帧序列（含图集皮肤）或旧 2.5D 骨骼皮肤。 */
export type PetSkinRenderKind = 'action-sheet' | 'atlas' | 'rig';

const SKIN_FILE_NAME = /^[a-z0-9_]+\.(png|webp|json)$/;

export interface PetSkinRecord {
  id: string;
  displayName: string;
  status: PetSkinStatus;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  setId?: string;
  slot?: string;
  slotLabel?: string;
  /** 旧记录没有该字段，按 lookset-shot 处理。 */
  sourceKind?: PetSkinSourceKind;
  sourceLabel?: string;
  sourceRunId: string;
  runId?: string;
  /** 帧键：图集皮肤 72 帧，旧动作表皮肤 40 帧。 */
  frameKeys: string[];
  idleCycle: string[];
  /** 不含 idle 的动作组：waving / jumping / run_left / run_right / running / waiting / review / failed。 */
  actions: Record<string, string[]>;
  actionStepsMs: Record<string, number>;
  /** 旧记录没有该字段；图集皮肤成功时写入 'atlas'，旧 rig 皮肤保留 'rig'。 */
  renderKind?: PetSkinRenderKind;
  /** 图集皮肤成功后的渲染描述（清单/图集文件与轨道表），用于媒体解析和接口输出。 */
  render?: PetAtlasRenderDescriptor;
  /** 生成失败时缺失的动作行（用于网页端提示重试范围）。 */
  failedActions?: string[];
  /** 失败后保留 work 进度，可调用重试接口只补跑缺失动作行。 */
  retryable?: boolean;
  estimatedCostCny?: number;
  actualCostCny?: number;
  bundleBytes?: number;
  /** bundle.zip 的 sha256（十六进制），供客户端下载校验。 */
  bundleSha256?: string;
  /** 合成时的裁剪框/缩放/脚底基线/单格尺寸与母版画布；追加动作时复用。 */
  frameLayout?: StoredAtlasFrameLayout;
}

const SHORT_ID_MAX = 60;

export function normalizePetSkinDisplayName(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
  const value = text || fallback.trim() || '桌宠';
  return value.slice(0, SHORT_ID_MAX);
}

export function petSkinDir(petsDir: string, id: string): string {
  return join(petsDir, id);
}

/** 图集草稿中间目录：底图、已完成动作行与失败原因。 */
export function petSkinWorkDir(petsDir: string, id: string): string {
  return join(petSkinDir(petsDir, id), 'work');
}

function skinJsonPath(petsDir: string, id: string): string {
  return join(petSkinDir(petsDir, id), 'skin.json');
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temp = `${path}.tmp-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

/** 每个 petsDir 只在首次访问时把上一次进程残留的 running 标成失败，避免误伤当前进程的任务。 */
const initializedDirs = new Set<string>();

function initPetSkins(petsDir: string): void {
  const key = `${petsDir}`;
  if (initializedDirs.has(key)) return;
  initializedDirs.add(key);
  if (!existsSync(petsDir)) return;
  for (const id of readdirSync(petsDir)) {
    if (!isPetSkinId(id)) continue;
    const record = readPetSkinRecord(petsDir, id);
    if (record?.status === 'running') {
      const retryable = existsSync(join(petSkinDir(petsDir, id), 'work'));
      updatePetSkinRecord(petsDir, id, (current) => ({
        ...current,
        status: 'failed',
        error: '生成被中断（服务重启或任务丢失），请重新生成或重试',
        updatedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        ...(retryable ? { retryable: true } : {}),
      }));
    }
  }
}

function readPetSkinRecord(petsDir: string, id: string): PetSkinRecord | undefined {
  const path = skinJsonPath(petsDir, id);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as PetSkinRecord;
    if (!parsed || typeof parsed !== 'object' || parsed.id !== id) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function updatePetSkinRecord(
  petsDir: string,
  id: string,
  patch: (current: PetSkinRecord) => PetSkinRecord,
): PetSkinRecord | undefined {
  const current = readPetSkinRecord(petsDir, id);
  if (!current) return undefined;
  const next = patch(current);
  writeJsonAtomic(skinJsonPath(petsDir, id), next);
  return next;
}

export function listPetSkins(petsDir: string): PetSkinRecord[] {
  initPetSkins(petsDir);
  if (!existsSync(petsDir)) return [];
  const records: PetSkinRecord[] = [];
  for (const entry of readdirSync(petsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isPetSkinId(entry.name)) continue;
    const record = readPetSkinRecord(petsDir, entry.name);
    if (record) records.push(record);
  }
  records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return records;
}

export function getPetSkin(petsDir: string, id: string): PetSkinRecord | undefined {
  initPetSkins(petsDir);
  if (!isPetSkinId(id)) return undefined;
  return readPetSkinRecord(petsDir, id);
}

export interface CreatePetSkinInput {
  id: string;
  displayName: string;
  /** 新流程默认 preparing 草稿；旧测试/调用可显式传 status。 */
  status?: PetSkinStatus;
  estimatedCostCny?: number;
  /** 历史结果来源时是历史 runId；一套多拍来源时是搭配集的原始试衣 runId。 */
  sourceRunId: string;
  sourceKind?: PetSkinSourceKind;
  /** 来源展示名：历史结果用「试衣结果」，一套多拍用造型图标题。 */
  sourceLabel?: string;
  setId?: string;
  slot?: string;
  slotLabel?: string;
}

export function createPetSkin(petsDir: string, input: CreatePetSkinInput): PetSkinRecord {
  initPetSkins(petsDir);
  if (!isPetSkinId(input.id)) throw new Error('桌宠皮肤 ID 不合法');
  const dir = petSkinDir(petsDir, input.id);
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const sourceLabel = input.sourceLabel ?? input.slotLabel ?? input.slot ?? '桌宠';
  const record: PetSkinRecord = {
    id: input.id,
    displayName: input.displayName,
    status: input.status ?? 'preparing',
    createdAt: now,
    updatedAt: now,
    ...(input.setId ? { setId: input.setId } : {}),
    ...(input.slot ? { slot: input.slot } : {}),
    ...(input.slotLabel ? { slotLabel: input.slotLabel } : {}),
    sourceKind: input.sourceKind ?? 'lookset-shot',
    sourceLabel,
    sourceRunId: input.sourceRunId,
    frameKeys: [],
    idleCycle: [],
    actions: {},
    actionStepsMs: {},
    ...(input.estimatedCostCny !== undefined ? { estimatedCostCny: input.estimatedCostCny } : {}),
  };
  writeJsonAtomic(skinJsonPath(petsDir, input.id), record);
  return record;
}

export interface FailPetSkinOptions {
  failedActions?: string[];
  retryable?: boolean;
}

export function failPetSkin(
  petsDir: string,
  id: string,
  error: string,
  options: FailPetSkinOptions = {},
): PetSkinRecord | undefined {
  return updatePetSkinRecord(petsDir, id, (current) => {
    if (current.status !== 'running') return current;
    const now = new Date().toISOString();
    return {
      ...current,
      status: 'failed',
      error,
      updatedAt: now,
      finishedAt: now,
      ...(options.failedActions !== undefined ? { failedActions: options.failedActions } : {}),
      ...(options.retryable !== undefined ? { retryable: options.retryable } : {}),
    };
  });
}

/** 重试失败皮肤前把状态切回 running 并清掉上一次失败信息。 */
export function markPetSkinRunning(petsDir: string, id: string): PetSkinRecord | undefined {
  return updatePetSkinRecord(petsDir, id, (current) => ({
    ...current,
    status: 'running',
    updatedAt: new Date().toISOString(),
    finishedAt: undefined,
    error: undefined,
    failedActions: undefined,
    retryable: undefined,
  }));
}

/** 草稿/finalize 复核退回 preparing，清掉上一次整体失败信息但保留 work 进度。 */
export function markPetSkinPreparing(petsDir: string, id: string): PetSkinRecord | undefined {
  return updatePetSkinRecord(petsDir, id, (current) => ({
    ...current,
    status: 'preparing',
    updatedAt: new Date().toISOString(),
    finishedAt: undefined,
    error: undefined,
    failedActions: undefined,
    retryable: undefined,
  }));
}

/** 把单项或 finalize 实际花费累加到皮肤记录的 actualCostCny。 */
export function accumulatePetSkinCost(petsDir: string, id: string, costCny: number | undefined): PetSkinRecord | undefined {
  if (costCny === undefined || !Number.isFinite(costCny)) return getPetSkin(petsDir, id);
  return updatePetSkinRecord(petsDir, id, (current) => ({
    ...current,
    actualCostCny: Math.round(((current.actualCostCny ?? 0) + costCny) * 10000) / 10000,
  }));
}

export interface CompletePetSkinInput {
  manifest: PetActionSkinManifest;
  files: Map<string, Buffer>;
  sourceSheetPng?: Buffer;
  runId?: string;
  estimatedCostCny?: number;
  actualCostCny?: number;
  /** 合成布局（追加动作时复用）；不传时保留记录里原有布局。 */
  frameLayout?: StoredAtlasFrameLayout;
}

/**
 * 写入成品皮肤：帧 PNG、pet.json、预览用的原始整表 source.png，以及只含预期文件的 bundle.zip。
 * 先写文件再原子更新 skin.json，最后才把状态标成 succeeded。
 */
export function completePetSkin(petsDir: string, id: string, input: CompletePetSkinInput): PetSkinRecord {
  const current = getPetSkin(petsDir, id);
  if (!current) throw new Error('桌宠皮肤不存在');
  const dir = petSkinDir(petsDir, id);
  mkdirSync(dir, { recursive: true });
  const { manifest, files } = input;
  const names = expectedBundleFiles(manifest);
  for (const name of names) {
    if (name === 'pet.json') continue;
    if (!files.has(name)) throw new Error(`缺少皮肤文件：${name}`);
  }
  for (const [name, bytes] of files) {
    if (!names.includes(name)) continue;
    writeFileSync(join(dir, name), bytes);
  }
  writeJsonAtomic(join(dir, 'pet.json'), manifest);
  if (input.sourceSheetPng) writeFileSync(join(dir, 'source.png'), input.sourceSheetPng);

  const bundle = buildSkinBundleZip(manifest, files);
  writeFileSync(join(dir, 'bundle.zip'), bundle);
  const bundleSha256 = createHash('sha256').update(bundle).digest('hex');

  const frameKeys = Object.keys(manifest.frames);
  const now = new Date().toISOString();
  let updated: PetSkinRecord | undefined;
  updatePetSkinRecord(petsDir, id, (record) => {
    updated = {
      ...record,
      status: 'succeeded',
      updatedAt: now,
      finishedAt: now,
      error: undefined,
      failedActions: undefined,
      retryable: undefined,
      ...(input.runId ? { runId: input.runId } : {}),
      frameKeys,
      idleCycle: [...manifest.idle_cycle],
      actions: Object.fromEntries(Object.entries(manifest.actions).map(([name, keys]) => [name, [...keys]])),
      actionStepsMs: { ...manifest.action_steps_ms },
      ...(manifest.render?.kind === 'atlas' ? { renderKind: 'atlas' as const, render: manifest.render } : {}),
      ...(input.frameLayout ? { frameLayout: input.frameLayout } : {}),
      ...(input.estimatedCostCny !== undefined ? { estimatedCostCny: input.estimatedCostCny } : {}),
      ...(input.actualCostCny !== undefined ? { actualCostCny: input.actualCostCny } : {}),
      bundleBytes: bundle.length,
      bundleSha256,
    };
    return updated;
  });
  return updated!;
}

/** 成品目录里保留的标准底图 base.png（不进 bundle），供追加动作生图使用。 */
export function petSkinBasePath(petsDir: string, id: string): string | undefined {
  if (!isPetSkinId(id)) return undefined;
  const path = join(petSkinDir(petsDir, id), 'base.png');
  return existsSync(path) && statSync(path).isFile() ? path : undefined;
}

export function deletePetSkin(petsDir: string, id: string): boolean {
  if (!isPetSkinId(id)) return false;
  const dir = petSkinDir(petsDir, id);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

export function petSkinBundlePath(petsDir: string, id: string): string | undefined {
  if (!isPetSkinId(id)) return undefined;
  const path = join(petSkinDir(petsDir, id), 'bundle.zip');
  return existsSync(path) && statSync(path).isFile() ? path : undefined;
}

function atlasRenderFile(manifest: PetActionSkinManifest, key: string): string | undefined {
  const render = manifest.render;
  if (!render || render.kind !== 'atlas') return undefined;
  return render.files.includes(key) ? key : undefined;
}

/**
 * 按帧键 / mini / source / 图集文件（atlas.json、spritesheet.webp）解析皮肤文件路径；
 * 只认 pet.json 里声明的文件，拒绝任意文件名。
 */
export function petSkinMediaPath(petsDir: string, id: string, key: string): string | undefined {
  if (!isPetSkinId(id)) return undefined;
  const dir = petSkinDir(petsDir, id);
  const manifestPath = join(dir, 'pet.json');
  if (!existsSync(manifestPath)) return undefined;
  let manifest: PetActionSkinManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PetActionSkinManifest;
  } catch {
    return undefined;
  }
  let file: string | undefined;
  if (key === 'source') file = 'source.png';
  else if (key === 'mini') file = manifest.mini;
  else file = manifest.frames?.[key] ?? atlasRenderFile(manifest, key);
  if (typeof file !== 'string' || !SKIN_FILE_NAME.test(file)) return undefined;
  const resolved = join(dir, file);
  if (!resolved.startsWith(dir)) return undefined;
  return existsSync(resolved) && statSync(resolved).isFile() ? resolved : undefined;
}