import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { OotdSpriteRunRecord, PoseRunRecord, RunKind, RunRecord, ShapeRunRecord, ShotRunRecord, StoredRunRecord, StoredRunStatus, WardrobeRunRecord } from './types.ts';

type SettledRunRecord =
  | RunRecord
  | PoseRunRecord
  | WardrobeRunRecord
  | ShotRunRecord
  | OotdSpriteRunRecord
  | ShapeRunRecord;

/** 超过月度额度时抛出；status 映射为 HTTP 403。 */
export class QuotaExceededError extends Error {
  readonly status = 403;

  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

/** 一次付费调用开始前要预留的内容（不含用户和额度，由 recorder 绑定）。 */
export interface RunReservation {
  runId: string;
  kind: RunKind;
  provider: string;
  model?: string;
  version?: string;
  unitCostCny: number;
  estimatedCostCny: number;
  startedAt: string;
}

export interface ReserveRunInput extends RunReservation {
  userId: number;
  monthlyCapCny: number | null;
}

/**
 * 付费调用的记账钩子：调用厂商前 reserve（含配额检查），结束后 settle。
 * 本地模式不设置；托管模式用 dbRunRecorder 落到 runs 表。
 */
export interface RunRecorder {
  reserve(input: RunReservation): void;
  settle(record: SettledRunRecord): void;
}

/** 当前 UTC 自然月的 ISO 起止；started_at 都是 ISO 字符串，可直接按字典序比较。 */
export function monthRangeIso(now: Date): { start: string; end: string } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
  };
}

/**
 * 某用户某月的花费合计：有实际费用的记录用 actual_cost_cny，没有的（失败无响应、gemini 协议、历史记录）
 * 回退 estimated_cost_cny。含失败、预留、中断的尝试，保守记账。
 */
export function monthlySpendCny(db: Db, userId: number, now: Date = new Date()): number {
  const { start, end } = monthRangeIso(now);
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(actual_cost_cny, estimated_cost_cny)), 0) AS total FROM runs
       WHERE user_id = ? AND started_at >= ? AND started_at < ?`,
    )
    .get(userId, start, end) as { total: number };
  return row.total;
}

/**
 * 月度额度检查：已用 + 本次预估超过上限时抛 QuotaExceededError（403）。
 * reserveRun 和后台任务入队前的预检共用，保证提示文案与判断规则一致。
 */
export function assertQuotaAvailable(
  spentCny: number,
  estimatedCostCny: number,
  monthlyCapCny: number | null,
): void {
  if (monthlyCapCny === null) return;
  if (spentCny + estimatedCostCny > monthlyCapCny + 1e-9) {
    throw new QuotaExceededError(
      `本月额度不足：上限 ¥${monthlyCapCny.toFixed(2)}，已用 ¥${spentCny.toFixed(2)}，本次预估 ¥${estimatedCostCny.toFixed(2)}`,
    );
  }
}

/**
 * 预留一次调用：先开事务检查月度额度，超限直接抛 QuotaExceededError 且不落行；
 * 未超则插入 status='reserved' 的 runs 行。并发请求靠 BEGIN IMMEDIATE 串行化。
 */
export function reserveRun(db: Db, input: ReserveRunInput): void {
  transaction(db, () => {
    if (input.monthlyCapCny !== null) {
      assertQuotaAvailable(
        monthlySpendCny(db, input.userId, new Date(input.startedAt)),
        input.estimatedCostCny,
        input.monthlyCapCny,
      );
    }
    db.prepare(
      `INSERT INTO runs (run_id, user_id, kind, provider, model, version, status, unit_cost_cny, estimated_cost_cny, started_at)
       VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
    ).run(
      input.runId,
      input.userId,
      input.kind,
      input.provider,
      input.model ?? null,
      input.version ?? null,
      input.unitCostCny,
      input.estimatedCostCny,
      input.startedAt,
    );
  });
}

/** 结算一次调用：把完整记录写进 summary_json，并把状态/结果文件等列更新到位。 */
export function settleRun(db: Db, record: SettledRunRecord): void {
  db.prepare(
    `UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, result_file = ?, error = ?,
       estimated_cost_cny = ?, actual_cost_cny = ?, summary_json = ?
     WHERE run_id = ?`,
  ).run(
    record.status,
    record.finishedAt,
    record.durationMs,
    ('resultFile' in record ? record.resultFile : undefined) ?? null,
    record.error ?? null,
    record.estimatedCostCny,
    record.actualCostCny ?? null,
    JSON.stringify(record),
    record.runId,
  );
}

/**
 * 进程启动时调用：把超过 olderThanMs 仍停在 reserved 的记录标成 interrupted。
 * 它们多半是进程崩溃/重启留下的，仍计入花费。
 */
export function markInterruptedRuns(
  db: Db,
  now: Date = new Date(),
  olderThanMs: number = 10 * 60 * 1000,
): number {
  const cutoff = new Date(now.getTime() - olderThanMs).toISOString();
  const result = db
    .prepare(
      `UPDATE runs SET status = 'interrupted', error = COALESCE(error, '服务中断，本次调用没有完成'),
         finished_at = COALESCE(finished_at, ?)
       WHERE status = 'reserved' AND started_at < ?`,
    )
    .run(now.toISOString(), cutoff);
  return Number(result.changes);
}

interface RunRow {
  run_id: string;
  kind: string;
  provider: string | null;
  model: string | null;
  version: string | null;
  status: string;
  estimated_cost_cny: number;
  actual_cost_cny: number | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  result_file: string | null;
  error: string | null;
  summary_json: string | null;
}

function rowStatus(status: string): StoredRunStatus {
  if (status === 'reserved' || status === 'succeeded') return status;
  if (status === 'failed' || status === 'interrupted') return 'failed';
  return 'failed';
}

/** keyset 分页游标：上一页最后一行的 (started_at, run_id)。 */
export interface KeysetCursor {
  startedAt: string;
  runId: string;
}

/** runs 表的 kind 列 → 已知调用类型；未知值按试衣处理（兼容旧记录）。 */
function rowKind(kind: string): RunKind {
  if (kind === 'pose' || kind === 'vision' || kind === 'garment' || kind === 'shot' || kind === 'sprite' || kind === 'shape') {
    return kind;
  }
  return 'tryon';
}

/** runs 表一行 → 展示记录；summary_json 损坏或缺失时回退到列字段。 */
function mapRunRow(row: RunRow): StoredRunRecord {
  if (row.summary_json) {
    try {
      const record = JSON.parse(row.summary_json) as StoredRunRecord;
      return {
        ...record,
        status: rowStatus(row.status),
        resultFile: row.result_file ?? undefined,
        error: row.error ?? undefined,
        finishedAt: row.finished_at ?? record.finishedAt,
        durationMs: row.duration_ms ?? record.durationMs,
        estimatedCostCny: row.estimated_cost_cny,
        actualCostCny: row.actual_cost_cny ?? record.actualCostCny ?? undefined,
      };
    } catch {
      // summary_json 损坏时回退到列字段，避免整页查询失败。
    }
  }
  return {
    kind: rowKind(row.kind),
    runId: row.run_id,
    caseId: '',
    provider: (row.provider ?? 'relay') as RunRecord['provider'],
    mode: 'single',
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? row.started_at,
    durationMs: row.duration_ms ?? 0,
    status: rowStatus(row.status),
    estimatedCostCny: row.estimated_cost_cny,
    actualCostCny: row.actual_cost_cny ?? undefined,
    estimatedSummary: '',
    error: row.error ?? undefined,
  };
}

const RUN_COLUMNS = `run_id, kind, provider, model, version, status, estimated_cost_cny, actual_cost_cny,
  started_at, finished_at, duration_ms, result_file, error, summary_json`;

/**
 * 模特关键词条件：summary_json 里的 personName/personId 做 LIKE 模糊匹配。
 * JSON 坏掉或没有模特字段的旧记录不会命中；匹配到的 ? 参数追加进 params。
 */
function personWhere(keyword: string, params: Array<string | number>): string[] {
  const pattern = `%${escapeLikePattern(keyword)}%`;
  params.push(pattern, pattern);
  return [
    `(summary_json IS NOT NULL AND json_valid(summary_json) AND (`
      + `CAST(json_extract(summary_json, '$.personName') AS TEXT) LIKE ? ESCAPE '\\'`
      + ` OR CAST(json_extract(summary_json, '$.personId') AS TEXT) LIKE ? ESCAPE '\\'))`,
  ];
}

/** 运行记录的查询条件；历史结果与通用列表共用。 */
export interface ListRunsOptions {
  kind?: RunKind;
  limit?: number;
  before?: KeysetCursor;
  /** 模特关键词：在 summary_json 的 personName/personId 上做模糊匹配。 */
  person?: string;
  /** started_at 的 ISO 下限/上限（含）。 */
  from?: string;
  to?: string;
  /** 只看成功或失败（失败含 interrupted 等非 succeeded/reserved）。 */
  status?: 'succeeded' | 'failed';
  /** 历史结果不展示 reserved（进行中）记录。 */
  excludeReserved?: boolean;
}

/** 运行记录共用筛选条件：用户 + kind / 可见性 / 模特 / 时间 / 状态。 */
function runFilterWhere(
  userId: number,
  options: Omit<ListRunsOptions, 'limit' | 'before'>,
): { where: string[]; params: Array<string | number> } {
  const where = ['user_id = ?'];
  const params: Array<string | number> = [userId];
  if (options.kind) {
    where.push('kind = ?');
    params.push(options.kind);
  }
  if (options.excludeReserved) {
    where.push("status != 'reserved'");
  }
  if (options.status === 'succeeded') {
    where.push("status = 'succeeded'");
  } else if (options.status === 'failed') {
    where.push("status NOT IN ('succeeded', 'reserved')");
  }
  if (options.person) where.push(...personWhere(options.person, params));
  if (options.from) {
    where.push('started_at >= ?');
    params.push(options.from);
  }
  if (options.to) {
    where.push('started_at <= ?');
    params.push(options.to);
  }
  return { where, params };
}

/** 某用户的运行记录，按开始时间倒序；可选按 kind/模特/时间/状态过滤与 keyset 游标分页。 */
export function listRuns(db: Db, userId: number, options: ListRunsOptions = {}): StoredRunRecord[] {
  const { where, params } = runFilterWhere(userId, options);
  if (options.before) {
    where.push('(started_at < ? OR (started_at = ? AND run_id < ?))');
    params.push(options.before.startedAt, options.before.startedAt, options.before.runId);
  }
  const limit = options.limit ?? 60;
  const rows = db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC, run_id DESC LIMIT ?`,
    )
    .all(...params, limit) as unknown as RunRow[];

  return rows.map(mapRunRow);
}

/** 删除条件的复用：ListRunsOptions 去掉分页，另可限定只删这些 runId。 */
export interface DeleteRunsOptions extends Omit<ListRunsOptions, 'limit' | 'before'> {
  /** 只删这些 runId（单条删除）；与其它条件取交集。 */
  runIds?: string[];
}

/**
 * 在事务里删除某用户匹配条件的 runs 行，返回被删的 runId（磁盘目录由调用方清理）。
 * 只动 runs 表，不删文件；kind/状态等可见性由调用方限定。
 */
export function deleteMatchingRuns(db: Db, userId: number, options: DeleteRunsOptions = {}): string[] {
  if (options.runIds && options.runIds.length === 0) return [];
  const { where, params } = runFilterWhere(userId, options);
  if (options.runIds) {
    where.push(`run_id IN (${options.runIds.map(() => '?').join(', ')})`);
    params.push(...options.runIds);
  }
  return transaction(db, () => {
    const rows = db
      .prepare(`SELECT run_id FROM runs WHERE ${where.join(' AND ')}`)
      .all(...params) as unknown as Array<{ run_id: string }>;
    const del = db.prepare('DELETE FROM runs WHERE run_id = ? AND user_id = ?');
    const deleted: string[] = [];
    for (const row of rows) {
      if (Number(del.run(row.run_id, userId).changes) > 0) deleted.push(row.run_id);
    }
    return deleted;
  });
}

/** 历史结果总数统计条件：模特与时间范围，不含状态（成功/失败分别计数）。 */
export interface CountRunsOptions {
  kind?: RunKind;
  person?: string;
  from?: string;
  to?: string;
}

/**
 * 历史结果的总数统计：排除进行中的 reserved，按 succeeded 细分成功/失败。
 * 独立于分页与状态筛选，供「全部/成功/失败」计数使用。
 */
export function countRuns(
  db: Db,
  userId: number,
  options: CountRunsOptions = {},
): { total: number; succeeded: number; failed: number } {
  const where = ['user_id = ?', "status != 'reserved'"];
  const params: Array<string | number> = [userId];
  if (options.kind) {
    where.push('kind = ?');
    params.push(options.kind);
  }
  if (options.person) where.push(...personWhere(options.person, params));
  if (options.from) {
    where.push('started_at >= ?');
    params.push(options.from);
  }
  if (options.to) {
    where.push('started_at <= ?');
    params.push(options.to);
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded
       FROM runs WHERE ${where.join(' AND ')}`,
    )
    .get(...params) as { total: number; succeeded: number };
  const total = Number(row.total) || 0;
  const succeeded = Number(row.succeeded) || 0;
  return { total, succeeded, failed: Math.max(0, total - succeeded) };
}

/** 按 runId 直查某用户的一条记录；用于取结果图，避免受列表分页限制。 */
export function getRunById(db: Db, userId: number, runId: string): StoredRunRecord | undefined {
  const row = db
    .prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE run_id = ? AND user_id = ?`)
    .get(runId, userId) as unknown as RunRow | undefined;
  return row ? mapRunRow(row) : undefined;
}

/** 只更新某用户一条记录的 summary_json（手动版型修正后回写源记录，不改费用与状态列）。 */
export function updateRunSummary(db: Db, userId: number, record: StoredRunRecord): boolean {
  const result = db
    .prepare('UPDATE runs SET summary_json = ? WHERE run_id = ? AND user_id = ?')
    .run(JSON.stringify(record), record.runId, userId);
  return Number(result.changes) > 0;
}

/** 派生费用查询每批 IN 的源 runId 上限，远低于 SQLite 变量数上限。 */
const SHOT_SOURCE_BATCH_SIZE = 50;

/**
 * 按源试衣 runId 查某用户的所有多拍（shot）尝试：含失败与历次重试，按开始时间升序。
 * 只认 summary_json 里带 sourceRunId 的已结算行；进行中的 reserved 行没有 summary_json，不返回。
 */
export function listShotRunsBySourceRunIds(db: Db, userId: number, sourceRunIds: string[]): ShotRunRecord[] {
  return listRunsBySourceRunIds<ShotRunRecord>(db, userId, sourceRunIds, 'shot');
}

/**
 * 按源试衣 runId 查某用户的精灵动图（sprite）尝试：含失败与历次重生成，按开始时间升序。
 * 与多拍查询一样只认已结算行（带 sourceRunId 的 summary_json）。
 */
export function listSpriteRunsBySourceRunIds(db: Db, userId: number, sourceRunIds: string[]): OotdSpriteRunRecord[] {
  return listRunsBySourceRunIds<OotdSpriteRunRecord>(db, userId, sourceRunIds, 'sprite');
}

function listRunsBySourceRunIds<T>(db: Db, userId: number, sourceRunIds: string[], kind: 'shot' | 'sprite'): T[] {
  const ids = [...new Set(sourceRunIds)];
  if (ids.length === 0) return [];
  const records: T[] = [];
  for (let offset = 0; offset < ids.length; offset += SHOT_SOURCE_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + SHOT_SOURCE_BATCH_SIZE);
    const rows = db
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM runs
         WHERE user_id = ? AND kind = ?
           AND summary_json IS NOT NULL AND json_valid(summary_json)
           AND json_extract(summary_json, '$.sourceRunId') IN (${batch.map(() => '?').join(', ')})
         ORDER BY started_at ASC, run_id ASC`,
      )
      .all(userId, kind, ...batch) as unknown as RunRow[];
    for (const row of rows) records.push(mapRunRow(row) as unknown as T);
  }
  return records.sort(
    (a, b) =>
      (a as { startedAt: string }).startedAt.localeCompare((b as { startedAt: string }).startedAt) ||
      (a as { runId: string }).runId.localeCompare((b as { runId: string }).runId),
  );
}

/** 绑定到某个用户的记账器：写入 runs 表并在预留时检查月度额度。 */
export function dbRunRecorder(db: Db, userId: number, monthlyCapCny: number | null): RunRecorder {
  return {
    reserve(input: RunReservation): void {
      reserveRun(db, { ...input, userId, monthlyCapCny });
    },
    settle(record: SettledRunRecord): void {
      settleRun(db, record);
    },
  };
}

/** 管理员查看全部用户生图记录的筛选与分页条件。 */
export interface AdminRunFilter {
  /** 关键词：用户名、run_id、模型、渠道、错误信息或 summary_json 里的字段。 */
  q?: string;
  kind?: RunKind;
  status?: StoredRunStatus;
  limit?: number;
  /** keyset 分页：上一页最后一行的 (started_at, run_id)。 */
  before?: { startedAt: string; runId: string };
}

/** 管理员列表里的一条生图记录；不返回结果文件路径与完整 summary_json。 */
export interface AdminRunRow {
  runId: string;
  userId: number;
  username: string;
  kind: RunKind;
  provider: string;
  model?: string;
  version?: string;
  status: StoredRunStatus;
  estimatedCostCny: number;
  actualCostCny?: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  summary: string;
  caseId?: string;
  hasResult: boolean;
}

export interface AdminRunPage {
  rows: AdminRunRow[];
  /** 当前筛选条件下匹配的总条数（不受 limit/before 影响）。 */
  matched: number;
  spendCny: number;
}

interface AdminRunDbRow extends RunRow {
  user_id: number;
  username: string | null;
}

/** LIKE 通配符转义：先转义反斜杠，配合 ESCAPE '\' 使用。 */
function escapeLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/** 管理员视角：跨用户按开始时间倒序查询生图记录，带搜索、类型/状态筛选与 keyset 分页。 */
export function listAdminRuns(db: Db, filter: AdminRunFilter = {}): AdminRunPage {
  const where: string[] = [];
  const params: Array<string | number> = [];

  const q = (filter.q ?? '').trim();
  if (q) {
    const pattern = `%${escapeLikePattern(q)}%`;
    where.push(
      `(u.username LIKE ? ESCAPE '\\' OR r.run_id LIKE ? ESCAPE '\\' OR r.model LIKE ? ESCAPE '\\'
        OR r.provider LIKE ? ESCAPE '\\' OR r.error LIKE ? ESCAPE '\\'
        OR (r.summary_json IS NOT NULL AND json_valid(r.summary_json) AND (
          CAST(json_extract(r.summary_json, '$.estimatedSummary') AS TEXT) LIKE ? ESCAPE '\\'
          OR CAST(json_extract(r.summary_json, '$.caseId') AS TEXT) LIKE ? ESCAPE '\\'
          OR CAST(json_extract(r.summary_json, '$.modelId') AS TEXT) LIKE ? ESCAPE '\\'
          OR CAST(json_extract(r.summary_json, '$.presetId') AS TEXT) LIKE ? ESCAPE '\\'
          OR CAST(json_extract(r.summary_json, '$.notes') AS TEXT) LIKE ? ESCAPE '\\'
        )))`,
    );
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
  }
  if (filter.kind) {
    where.push('r.kind = ?');
    params.push(filter.kind);
  }
  if (filter.status === 'failed') {
    // 与 rowStatus 的映射一致：除 succeeded/reserved 之外都视为失败（含 interrupted）。
    where.push("r.status NOT IN ('succeeded', 'reserved')");
  } else if (filter.status) {
    where.push('r.status = ?');
    params.push(filter.status);
  }

  const baseWhere = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS matched, COALESCE(SUM(COALESCE(r.actual_cost_cny, r.estimated_cost_cny)), 0) AS spendCny
       FROM runs r LEFT JOIN users u ON u.id = r.user_id ${baseWhere}`,
    )
    .get(...params) as { matched: number; spendCny: number };

  const pageWhere = [...where];
  const pageParams = [...params];
  if (filter.before) {
    pageWhere.push('(r.started_at < ? OR (r.started_at = ? AND r.run_id < ?))');
    pageParams.push(filter.before.startedAt, filter.before.startedAt, filter.before.runId);
  }
  const pageWhereSql = pageWhere.length > 0 ? `WHERE ${pageWhere.join(' AND ')}` : '';
  const limit = filter.limit ?? 100;
  const rows = db
    .prepare(
      `SELECT r.run_id, r.user_id, r.kind, r.provider, r.model, r.version, r.status,
         r.estimated_cost_cny, r.actual_cost_cny, r.started_at, r.finished_at, r.duration_ms, r.result_file, r.error,
         r.summary_json, u.username
       FROM runs r LEFT JOIN users u ON u.id = r.user_id
       ${pageWhereSql}
       ORDER BY r.started_at DESC, r.run_id DESC LIMIT ?`,
    )
    .all(...pageParams, limit) as unknown as AdminRunDbRow[];

  const mapped: AdminRunRow[] = rows.map((row) => {
    let summary = '';
    let caseId: string | undefined;
    if (row.summary_json) {
      try {
        const record = JSON.parse(row.summary_json) as { estimatedSummary?: unknown; caseId?: unknown };
        if (typeof record.estimatedSummary === 'string') summary = record.estimatedSummary;
        if (typeof record.caseId === 'string' && record.caseId) caseId = record.caseId;
      } catch {
        // 坏掉的 summary_json 只展示列字段，不影响整页。
      }
    }
    return {
      runId: row.run_id,
      userId: row.user_id,
      username: row.username ?? `用户#${row.user_id}`,
      kind: rowKind(row.kind),
      provider: row.provider ?? 'relay',
      model: row.model ?? undefined,
      version: row.version ?? undefined,
      status: rowStatus(row.status),
      estimatedCostCny: row.estimated_cost_cny,
      actualCostCny: row.actual_cost_cny ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      durationMs: row.duration_ms ?? undefined,
      error: row.error ?? undefined,
      summary,
      caseId,
      hasResult: Boolean(row.result_file),
    };
  });

  return { rows: mapped, matched: Number(aggregate.matched) || 0, spendCny: aggregate.spendCny ?? 0 };
}
