import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.ts';
import type { OotdSpriteRunRecord, PoseRunRecord, RunRecord, RunStatus, ShapeRunRecord, ShotRunRecord, WardrobeRunRecord } from './types.ts';

export const RUNS_DIR = join(ROOT, 'runs');
const LEDGER_FILE = join(RUNS_DIR, 'ledger.jsonl');

export interface SampleLedgerRecord {
  kind: 'sample';
  runId: string;
  unitId: string;
  candidateIndex: number;
  model: string;
  size: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  estimatedCostCny: number;
  sourceFile?: string;
  error?: string;
}

export type LedgerRecord = RunRecord | SampleLedgerRecord | PoseRunRecord | WardrobeRunRecord | ShotRunRecord | OotdSpriteRunRecord | ShapeRunRecord;

export function ensureRunsDir(): void {
  mkdirSync(RUNS_DIR, { recursive: true });
}

export function appendLedger(record: LedgerRecord): void {
  ensureRunsDir();
  appendFileSync(LEDGER_FILE, `${JSON.stringify(record)}\n`, 'utf8');
}

export function readLedger(): LedgerRecord[] {
  if (!existsSync(LEDGER_FILE)) return [];
  return readFileSync(LEDGER_FILE, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LedgerRecord);
}

/** 有实际扣费就用实际值，没有（失败无响应、gemini 协议、旧记录）回退预估。 */
function ledgerCost(record: LedgerRecord): number {
  const actual = 'actualCostCny' in record ? record.actualCostCny : undefined;
  if (typeof actual === 'number' && Number.isFinite(actual)) return actual;
  return Number.isFinite(record.estimatedCostCny) ? record.estimatedCostCny : 0;
}

/** Sum of cost for every attempted run: actual when known, otherwise the estimate (failed calls included conservatively). */
export function reservedSpendCny(): number {
  return readLedger().reduce((sum, record) => sum + ledgerCost(record), 0);
}
