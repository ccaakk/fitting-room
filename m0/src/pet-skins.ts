import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import type { PetActionSkinManifest } from './pet-action-sheet.ts';
import { validatePetSkinSlug } from './pet-skin-export.ts';

/** 桌宠皮肤在 DATA_DIR/users/<uid>/pets/<skinId>/ 下的持久化元数据。 */
export type PetSkinStatus = 'running' | 'succeeded' | 'failed';

/** 桌宠来源图：试衣历史结果，或一套多拍的某张已完成造型图。 */
export type PetSkinSourceKind = 'history' | 'lookset-shot';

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
  /** 40 帧的键，按行优先（行内按动作块顺序）。 */
  frameKeys: string[];
  idleCycle: string[];
  /** 不含 idle 的动作组：waving / jumping / run_left / run_right / running / waiting / review / failed。 */
  actions: Record<string, string[]>;
  actionStepsMs: Record<string, number>;
  estimatedCostCny?: number;
  actualCostCny?: number;
  bundleBytes?: number;
}

const SKIN_ID_RE = /^pet-[a-z0-9]{1,20}-[a-z0-9]{1,16}$/;
const SHORT_ID_MAX = 60;

/** 校验皮肤 ID：只允许服务端生成的 ASCII 形式，不能含路径分隔符或 `..`。 */
export function isPetSkinId(value: string): value is string {
  if (!SKIN_ID_RE.test(value)) return false;
  return validatePetSkinSlug(value) === value;
}

export function newPetSkinId(now: number = Date.now()): string {
  const stamp = Math.floor(now).toString(36);
  const suffix = randomBytes(3).toString('hex');
  return `pet-${stamp}-${suffix}`;
}

export function normalizePetSkinDisplayName(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
  const value = text || fallback.trim() || '桌宠';
  return value.slice(0, SHORT_ID_MAX);
}

export function petSkinDir(petsDir: string, id: string): string {
  return join(petsDir, id);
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
      updatePetSkinRecord(petsDir, id, (current) => ({
        ...current,
        status: 'failed',
        error: '生成被中断（服务重启或任务丢失），请重新生成',
        updatedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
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
    status: 'running',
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
  };
  writeJsonAtomic(skinJsonPath(petsDir, input.id), record);
  return record;
}

export function failPetSkin(petsDir: string, id: string, error: string): PetSkinRecord | undefined {
  return updatePetSkinRecord(petsDir, id, (current) => {
    if (current.status !== 'running') return current;
    const now = new Date().toISOString();
    return { ...current, status: 'failed', error, updatedAt: now, finishedAt: now };
  });
}

function toZipBytes(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

function expectedBundleFiles(manifest: PetActionSkinManifest): string[] {
  const names: string[] = ['pet.json'];
  for (const name of Object.values(manifest.frames)) {
    if (typeof name !== 'string' || !/^[a-z0-9_]+\.png$/.test(name)) {
      throw new Error(`皮肤帧文件名不合法：${String(name)}`);
    }
    names.push(name);
  }
  if (typeof manifest.mini !== 'string' || !/^[a-z0-9_]+\.png$/.test(manifest.mini)) {
    throw new Error('皮肤 mini 文件名不合法');
  }
  names.push(manifest.mini);
  return [...new Set(names)];
}

export interface CompletePetSkinInput {
  manifest: PetActionSkinManifest;
  files: Map<string, Buffer>;
  sourceSheetPng?: Buffer;
  runId?: string;
  estimatedCostCny?: number;
  actualCostCny?: number;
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
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  writeJsonAtomic(join(dir, 'pet.json'), manifest);
  if (input.sourceSheetPng) writeFileSync(join(dir, 'source.png'), input.sourceSheetPng);

  const zipEntries: Record<string, Uint8Array> = { 'pet.json': strToU8(manifestJson) };
  for (const name of names) {
    if (name === 'pet.json') continue;
    zipEntries[name] = toZipBytes(files.get(name)!);
  }
  const bundle = Buffer.from(zipSync(zipEntries, { level: 0, mtime: new Date() }));
  writeFileSync(join(dir, 'bundle.zip'), bundle);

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
      ...(input.runId ? { runId: input.runId } : {}),
      frameKeys,
      idleCycle: [...manifest.idle_cycle],
      actions: Object.fromEntries(Object.entries(manifest.actions).map(([name, keys]) => [name, [...keys]])),
      actionStepsMs: { ...manifest.action_steps_ms },
      ...(input.estimatedCostCny !== undefined ? { estimatedCostCny: input.estimatedCostCny } : {}),
      ...(input.actualCostCny !== undefined ? { actualCostCny: input.actualCostCny } : {}),
      bundleBytes: bundle.length,
    };
    return updated;
  });
  return updated!;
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

/**
 * 按帧键 / mini / source 解析皮肤文件路径；只认 pet.json 里声明的文件，拒绝任意文件名。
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
  else file = manifest.frames?.[key];
  if (typeof file !== 'string' || !/^[a-z0-9_]+\.png$/.test(file)) return undefined;
  const resolved = join(dir, file);
  if (!resolved.startsWith(dir)) return undefined;
  return existsSync(resolved) && statSync(resolved).isFile() ? resolved : undefined;
}