import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { assessAtlasCell } from './chroma.ts';
import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_FRAMES } from './layout.ts';

/**
 * 图集生成中间进度（底图、已完成动作行抠图帧、失败原因）持久化在 `<skin>/work/`。
 * 生成失败时保留，供后续重试只补跑缺失底图/动作行；成功后由路由清理。
 */
const BASE_FILE = 'base.png';
const ROWS_DIR = 'rows';
const FAILED_FILE = 'failed.json';
const PREVIEWS_DIR = 'previews';
const PREVIEW_HEIGHT = 256;

function previewKeyValid(key: string): boolean {
  return key === 'base' || ATLAS_GENERATED_ACTIONS.includes(key);
}

function previewPath(workDir: string, key: string): string {
  return join(workDir, PREVIEWS_DIR, `${key}.png`);
}

/** 缩略图来源：底图原图或动作行首帧；不存在返回 undefined。 */
export function atlasPreviewSourcePath(workDir: string, key: string): string | undefined {
  if (!previewKeyValid(key)) return undefined;
  const source = key === 'base' ? join(workDir, BASE_FILE) : framePath(workDir, key, 0);
  try {
    return existsSync(source) && statSync(source).isFile() ? source : undefined;
  } catch {
    return undefined;
  }
}

/** 缩略图 URL 的版本参数：取产物源文件的 mtime，重试覆盖后自动变化。 */
export function atlasPreviewVersion(workDir: string, key: string): number | undefined {
  const source = atlasPreviewSourcePath(workDir, key);
  if (!source) return undefined;
  try {
    return Math.round(statSync(source).mtimeMs);
  } catch {
    return undefined;
  }
}

/** 按需把底图/动作行首帧缩成小图缓存到 work/previews；key 必须在白名单内。 */
export async function ensureAtlasPreview(workDir: string, key: string): Promise<string | undefined> {
  const source = atlasPreviewSourcePath(workDir, key);
  if (!source) return undefined;
  const target = previewPath(workDir, key);
  try {
    if (existsSync(target) && statSync(target).mtimeMs >= statSync(source).mtimeMs && statSync(target).size > 0) {
      return target;
    }
    const bytes = await sharp(source).resize({ height: PREVIEW_HEIGHT, withoutEnlargement: true }).png().toBuffer();
    mkdirSync(join(workDir, PREVIEWS_DIR), { recursive: true });
    writeFileSync(target, bytes);
    return target;
  } catch {
    return undefined;
  }
}

export function removeAtlasPreview(workDir: string, key: string): void {
  if (!previewKeyValid(key)) return;
  rmSync(previewPath(workDir, key), { force: true });
}

function rowDir(workDir: string, action: string): string {
  return join(workDir, ROWS_DIR, action);
}

function framePath(workDir: string, action: string, index: number): string {
  return join(rowDir(workDir, action), `${index}.png`);
}

function failedPath(workDir: string): string {
  return join(workDir, FAILED_FILE);
}

function readProblems(workDir: string): Record<string, string[]> {
  const path = failedPath(workDir);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const result: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) result[key] = value.filter((item): item is string => typeof item === 'string');
    }
    return result;
  } catch {
    return {};
  }
}

function writeProblems(workDir: string, problems: Record<string, string[]>): void {
  mkdirSync(workDir, { recursive: true });
  writeFileSync(failedPath(workDir), `${JSON.stringify(problems, null, 2)}\n`, 'utf8');
}

export function ensureAtlasWork(workDir: string): void {
  mkdirSync(workDir, { recursive: true });
}

export function hasAtlasWork(workDir: string): boolean {
  try {
    return existsSync(workDir) && statSync(workDir).isDirectory();
  } catch {
    return false;
  }
}

export function saveAtlasBase(workDir: string, bytes: Buffer): void {
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, BASE_FILE), bytes);
}

export function loadAtlasBase(workDir: string): Buffer | undefined {
  const path = join(workDir, BASE_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const bytes = readFileSync(path);
    return bytes.length > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

export function saveAtlasRow(workDir: string, action: string, frames: readonly Buffer[]): void {
  if (!ATLAS_GENERATED_ACTIONS.includes(action)) return;
  if (frames.length !== PET_ATLAS_FRAMES) return;
  const dir = rowDir(workDir, action);
  mkdirSync(dir, { recursive: true });
  for (let index = 0; index < PET_ATLAS_FRAMES; index += 1) {
    writeFileSync(framePath(workDir, action, index), frames[index]!);
  }
}

/** 读取某动作行的 8 帧抠图结果；缺帧、损坏或质检不过都视为无缓存。 */
export async function loadAtlasRow(workDir: string, action: string): Promise<Buffer[] | undefined> {
  if (!ATLAS_GENERATED_ACTIONS.includes(action)) return undefined;
  const frames: Buffer[] = [];
  for (let index = 0; index < PET_ATLAS_FRAMES; index += 1) {
    const path = framePath(workDir, action, index);
    if (!existsSync(path)) return undefined;
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch {
      return undefined;
    }
    try {
      const assessment = await assessAtlasCell(bytes);
      if (!assessment.ok) return undefined;
    } catch {
      return undefined;
    }
    frames.push(bytes);
  }
  return frames;
}

export function removeAtlasRow(workDir: string, action: string): void {
  if (!ATLAS_GENERATED_ACTIONS.includes(action)) return;
  rmSync(rowDir(workDir, action), { recursive: true, force: true });
  removeAtlasPreview(workDir, action);
}

export interface AtlasWorkState {
  base?: Buffer;
  rows: Map<string, Buffer[]>;
}

/** 读取已保存的底图与通过校验的动作行帧，用于续跑时跳过已完成的生图。 */
export async function loadAtlasWork(workDir: string): Promise<AtlasWorkState> {
  ensureAtlasWork(workDir);
  const base = loadAtlasBase(workDir);
  const rows = new Map<string, Buffer[]>();
  for (const action of ATLAS_GENERATED_ACTIONS) {
    const frames = await loadAtlasRow(workDir, action);
    if (frames) rows.set(action, frames);
  }
  return { ...(base ? { base } : {}), rows };
}

/** 视觉 QA 点名要重做的动作行：移除旧帧并记录问题，失败后重试会重新生成这些行。 */
export function invalidateAtlasRows(
  workDir: string,
  actions: readonly string[],
  problems: readonly string[],
): void {
  for (const action of actions) {
    removeAtlasRow(workDir, action);
    saveAtlasRowProblems(workDir, action, problems);
  }
}

export function saveAtlasRowProblems(workDir: string, action: string, problems: readonly string[]): void {
  const map = readProblems(workDir);
  if (problems.length === 0) delete map[action];
  else map[action] = [...problems];
  writeProblems(workDir, map);
}

export function loadAtlasRowProblems(workDir: string, action: string): string[] | undefined {
  const problems = readProblems(workDir)[action];
  return problems && problems.length > 0 ? problems : undefined;
}

/** 已经完成并通过质检、可直接复用的动作行（用于计算续跑需要生成哪些行）。 */
export function readyAtlasActions(workDir: string): string[] {
  const rowsDir = join(workDir, ROWS_DIR);
  if (!existsSync(rowsDir)) return [];
  const present = new Set(readdirSync(rowsDir));
  return ATLAS_GENERATED_ACTIONS.filter((action) => {
    if (!present.has(action)) return false;
    for (let index = 0; index < PET_ATLAS_FRAMES; index += 1) {
      if (!existsSync(framePath(workDir, action, index))) return false;
    }
    return true;
  });
}

export function removeAtlasWork(workDir: string): void {
  rmSync(workDir, { recursive: true, force: true });
}
