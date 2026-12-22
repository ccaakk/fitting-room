import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { openDb } from '../src/db.ts';
import type { ModelPose, ModelProfile } from '../src/models.ts';
import type { PoseRunRecord, RunRecord } from '../src/types.ts';
import { dbModelPersistence, dbWardrobePersistence, userPaths } from '../src/user-data.ts';
import { getUserByUsername } from '../src/users.ts';
import type { WardrobeItem, WardrobeSlot } from '../src/wardrobe.ts';

export interface ImportOptions {
  db: Db;
  dataDir: string;
  /** 旧 M0 本地数据目录（含 models/、wardrobe/、runs/），默认就是 m0 目录。 */
  legacyDir: string;
  userId: number;
}

export interface ImportSummary {
  models: number;
  poses: number;
  wardrobe: number;
  runs: number;
}

function readJsonArray(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${file} 必须是数组`);
  return parsed;
}

/** 旧记录里的路径相对 m0 目录；也兼容绝对路径。 */
function resolveLegacyFile(legacyDir: string, stored: string): string {
  return isAbsolute(stored) ? stored : resolve(legacyDir, stored);
}

function copyInto(source: string, target: string): boolean {
  if (!existsSync(source)) return false;
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  return true;
}

type LegacyRunRecord = (RunRecord | PoseRunRecord | { kind: 'sample'; runId: string; [key: string]: unknown });

function readLegacyLedger(legacyDir: string): LegacyRunRecord[] {
  const file = join(legacyDir, 'runs', 'ledger.jsonl');
  if (!existsSync(file)) return [];
  const records: LegacyRunRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as LegacyRunRecord;
      if (parsed && typeof parsed.runId === 'string') records.push(parsed);
    } catch {
      // 坏行跳过，不影响其余导入。
    }
  }
  return records;
}

/**
 * 把旧本地 M0 数据（models/library.json、wardrobe/items.json、runs/ledger.jsonl + 运行结果）
 * 一次性导入到指定用户名下。保留原 ID，按 ID / run_id 去重，可重复执行；旧目录不做修改。
 */
export async function importLegacy(options: ImportOptions): Promise<ImportSummary> {
  const { db, dataDir, legacyDir, userId } = options;
  const paths = userPaths(dataDir, userId);
  const summary: ImportSummary = { models: 0, poses: 0, wardrobe: 0, runs: 0 };

  // ---- 模特 ----
  const legacyModels = readJsonArray(join(legacyDir, 'models', 'library.json')) as ModelProfile[];
  const modelPersistence = dbModelPersistence(db, userId);
  const existingModels = modelPersistence.loadCustom();
  const knownModels = new Set(existingModels.map((model) => model.id));
  for (const raw of legacyModels) {
    if (!raw || typeof raw.id !== 'string' || knownModels.has(raw.id)) continue;
    const modelDir = join(paths.modelsDir, 'images', raw.id);
    const poses: ModelPose[] = [];
    for (const pose of Array.isArray(raw.poses) ? raw.poses : []) {
      if (!pose || typeof pose.file !== 'string') continue;
      const source = resolveLegacyFile(legacyDir, pose.file);
      const target = join(modelDir, basename(pose.file));
      if (!copyInto(source, target)) continue;
      poses.push({ ...pose, file: target });
      summary.poses += 1;
    }
    let referenceFile = '';
    if (typeof raw.referenceFile === 'string' && raw.referenceFile) {
      const source = resolveLegacyFile(legacyDir, raw.referenceFile);
      const target = join(modelDir, basename(raw.referenceFile));
      if (copyInto(source, target)) referenceFile = target;
    }
    if (!referenceFile && poses[0]) referenceFile = poses[0].file;
    if (!referenceFile) continue; // 没有任何可用图片的模特跳过。
    existingModels.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
      builtin: false,
      style: raw.style === 'studio' ? 'studio' : 'original',
      createdAt: raw.createdAt,
      referenceFile,
      sourcePoseId: typeof raw.sourcePoseId === 'string' ? raw.sourcePoseId : '',
      preservePrompt: typeof raw.preservePrompt === 'string' ? raw.preservePrompt : '',
      poses,
    });
    knownModels.add(raw.id);
    summary.models += 1;
  }
  if (summary.models > 0) modelPersistence.saveCustom(existingModels);

  // ---- 衣柜 ----
  const legacyItems = readJsonArray(join(legacyDir, 'wardrobe', 'items.json')) as WardrobeItem[];
  const wardrobePersistence = dbWardrobePersistence(db, userId);
  const existingItems = wardrobePersistence.load();
  const knownItems = new Set(existingItems.map((item) => item.id));
  for (const raw of legacyItems) {
    if (!raw || typeof raw.id !== 'string' || knownItems.has(raw.id)) continue;
    const itemDir = join(paths.wardrobeDir, 'images', raw.id);
    const images: Partial<Record<WardrobeSlot, string>> = {};
    for (const [slot, stored] of Object.entries(raw.images ?? {})) {
      if (typeof stored !== 'string') continue;
      const source = resolveLegacyFile(legacyDir, stored);
      const target = join(itemDir, basename(stored));
      if (copyInto(source, target)) images[slot as WardrobeSlot] = target;
    }
    if (!images.front) continue; // 正面图必有的旧约束；缺图条目跳过。
    existingItems.push({ ...raw, images });
    knownItems.add(raw.id);
    summary.wardrobe += 1;
  }
  if (summary.wardrobe > 0) wardrobePersistence.save(existingItems);

  // ---- 运行记录（同时是账本）----
  const insertRun = db.prepare(
    `INSERT OR IGNORE INTO runs (run_id, user_id, kind, provider, model, version, status, unit_cost_cny,
       estimated_cost_cny, started_at, finished_at, duration_ms, result_file, error, summary_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const record of readLegacyLedger(legacyDir)) {
    const runId = record.runId;
    const startedAt = typeof (record as { startedAt?: unknown }).startedAt === 'string'
      ? (record as { startedAt: string }).startedAt
      : new Date().toISOString();
    const kind = record.kind === 'pose' ? 'pose' : record.kind === 'sample' ? 'sample' : 'tryon';
    const estimatedCostCny = Number((record as { estimatedCostCny?: unknown }).estimatedCostCny);
    const cost = Number.isFinite(estimatedCostCny) ? estimatedCostCny : 0;

    // 运行结果图：旧路径可能指向 runs/<runId>/result.*，复制到该用户的 runs 目录。
    let resultFile: string | undefined;
    const legacyResult = (record as { resultFile?: unknown }).resultFile;
    if (typeof legacyResult === 'string' && legacyResult) {
      const source = resolveLegacyFile(legacyDir, legacyResult);
      const target = join(paths.runsDir, runId, basename(legacyResult));
      if (copyInto(source, target)) resultFile = target;
    }
    const stored = { ...record, resultFile };
    const result = insertRun.run(
      runId,
      userId,
      kind,
      typeof (record as { provider?: unknown }).provider === 'string' ? (record as { provider: string }).provider : 'relay',
      null,
      null,
      typeof (record as { status?: unknown }).status === 'string' ? (record as { status: string }).status : 'failed',
      cost,
      cost,
      startedAt,
      typeof (record as { finishedAt?: unknown }).finishedAt === 'string'
        ? (record as { finishedAt: string }).finishedAt
        : startedAt,
      Number.isFinite(Number((record as { durationMs?: unknown }).durationMs))
        ? Number((record as { durationMs: number }).durationMs)
        : null,
      resultFile ?? null,
      typeof (record as { error?: unknown }).error === 'string' ? (record as { error: string }).error : null,
      JSON.stringify(stored),
    );
    if (Number(result.changes) > 0) summary.runs += 1;
  }

  return summary;
}

async function main(): Promise<void> {
  const [username, ...rest] = process.argv.slice(2);
  if (!username) {
    console.error('用法：npm run import-legacy -- <用户名> [--legacy-dir <旧 m0 目录>]');
    process.exitCode = 1;
    return;
  }
  let legacyDir = ROOT;
  const dirIndex = rest.indexOf('--legacy-dir');
  if (dirIndex >= 0 && rest[dirIndex + 1]) legacyDir = resolve(rest[dirIndex + 1]!);
  const dataDir = resolve(process.env.DATA_DIR?.trim() || join(ROOT, 'data'));
  const db = openDb(join(dataDir, 'fr.sqlite'));
  try {
    const user = getUserByUsername(db, username);
    if (!user) {
      console.error(`用户不存在：${username}。请先运行 npm run create-admin -- ${username}`);
      process.exitCode = 1;
      return;
    }
    const summary = await importLegacy({ db, dataDir, legacyDir, userId: user.id });
    console.log(
      `导入完成：模特 ${summary.models}（姿势 ${summary.poses}）、衣柜 ${summary.wardrobe}、运行记录 ${summary.runs}`,
    );
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    console.error(`导入失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
