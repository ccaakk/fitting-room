import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

let sqliteModule: typeof import('node:sqlite') | undefined;

/**
 * 加载 Node 内置的 node:sqlite。它在首次加载时会打印一条 ExperimentalWarning；
 * 这里只过滤掉这一条，其余 warning 照常转发。整个项目只有这里加载 sqlite。
 */
function loadSqlite(): typeof import('node:sqlite') {
  if (sqliteModule) return sqliteModule;
  const listeners = process.listeners('warning');
  process.removeAllListeners('warning');
  process.on('warning', (warning: Error) => {
    if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(warning.message)) return;
    if (listeners.length === 0) {
      console.warn(`${warning.name}: ${warning.message}`);
      return;
    }
    for (const listener of listeners) listener(warning);
  });
  const require = createRequire(import.meta.url);
  sqliteModule = require('node:sqlite') as typeof import('node:sqlite');
  return sqliteModule;
}

/** 按文件名顺序读取 migrations/*.sql；文件名前缀 001、002… 与 user_version 对应。 */
function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  const current = row?.user_version ?? 0;
  const files = migrationFiles();
  for (let index = current; index < files.length; index += 1) {
    const sql = readFileSync(join(MIGRATIONS_DIR, files[index]!), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      // user_version 不支持参数绑定；值来自迁移文件序号，不是外部输入。
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

/** 打开（必要时创建）SQLite 文件并跑完迁移。`:memory:` 只用于测试。 */
export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const { DatabaseSync: Database } = loadSqlite();
  const db = new Database(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  migrate(db);
  return db;
}

/** BEGIN IMMEDIATE 事务：fn 抛错时回滚并把错误继续抛出。不支持嵌套调用。 */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始错误。
    }
    throw error;
  }
}
