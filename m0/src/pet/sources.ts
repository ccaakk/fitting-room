import { statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { ROOT } from '../config.ts';
import { RUNS_DIR } from '../ledger.ts';
import type { KeysetCursor, ListRunsOptions } from '../run-store.ts';
import type { StoredRunRecord } from '../types.ts';
import { PetHttpError } from './http-error.ts';

/** 桌宠来源列表的托管分页大小；默认 60 条的运行记录列表不够覆盖「所有历史结果」。 */
const PET_SOURCE_HISTORY_PAGE = 200;
const PET_SOURCE_HISTORY_MAX_PAGES = 1000;
/** 桌宠来源接口的分页与搜索参数限制。 */
const PET_SOURCE_PAGE_SIZE = 10;
const PET_SOURCE_MAX_LIMIT = 100;
const PET_SOURCE_QUERY_MAX_LENGTH = 100;

export interface PetSourcesQuery {
  q: string;
  limit: number;
  offset: number;
}

export function parsePetSourcesQuery(url: URL): PetSourcesQuery {
  const params = url.searchParams;
  const q = (params.get('q') ?? '').trim();
  if (q.length > PET_SOURCE_QUERY_MAX_LENGTH) {
    throw new PetHttpError(`搜索关键词不能超过 ${PET_SOURCE_QUERY_MAX_LENGTH} 个字符`);
  }
  let limit = PET_SOURCE_PAGE_SIZE;
  const limitRaw = (params.get('limit') ?? '').trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) throw new PetHttpError(`limit 必须是 1-${PET_SOURCE_MAX_LIMIT} 的整数`);
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > PET_SOURCE_MAX_LIMIT) {
      throw new PetHttpError(`limit 必须是 1-${PET_SOURCE_MAX_LIMIT} 的整数`);
    }
  }
  let offset = 0;
  const offsetRaw = (params.get('offset') ?? '').trim();
  if (offsetRaw) {
    if (!/^\d+$/.test(offsetRaw)) throw new PetHttpError('offset 必须是非负整数');
    offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset)) throw new PetHttpError('offset 必须是非负整数');
  }
  return { q, limit, offset };
}

export function petHistoryLabel(record: StoredRunRecord): string {
  const person = record.personName?.trim();
  return person ? `${person} · 试衣结果` : '试衣结果';
}

/** 历史结果图的实际文件路径；记录类型不是试衣、文件缺失或越界都返回 undefined。 */
export function petHistoryResultFile(
  port: Pick<PetSourcesPort, 'runsDir' | 'safeRunFile'>,
  record: StoredRunRecord,
): string | undefined {
  if (record.kind !== 'tryon' || record.status !== 'succeeded' || !record.resultFile) return undefined;
  const filePath = port.safeRunFile(resolve(ROOT, record.resultFile), port.runsDir ?? RUNS_DIR);
  if (!filePath) return undefined;
  try {
    if (!statSync(filePath).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return filePath;
}

export function petResultMime(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

export interface PetLooksetShotSource {
  setId: string;
  slot: string;
  slotLabel: string;
  sourceRunId: string;
  createdAt: string;
  personName?: string;
  personId?: string;
}

export interface PetSourcesPort {
  runsDir?: string;
  /** 托管模式按 keyset 翻页列出成功的历史记录。 */
  listRuns?: (query?: ListRunsOptions) => StoredRunRecord[];
  /** 本地模式读取全部 run 记录。 */
  loadLocalRecords: () => StoredRunRecord[];
  /** 宿主提供的路径越界校验（web.ts 的 safeRunFile）。 */
  safeRunFile: (filePath: string, runsRoot?: string) => string | undefined;
  /** 宿主提供已完成的一套多拍造型图；只在需要时调用。 */
  listLooksetShots: () => PetLooksetShotSource[];
}

/**
 * 取当前用户全部成功且有文件的历史结果记录。
 * 托管模式的 listRuns 默认只返回 60 条，必须用 keyset 游标翻到底；
 * 本地 loadRunRecords 忽略 before，只能调用一次。
 */
export function listAllPetHistoryRecords(port: PetSourcesPort): StoredRunRecord[] {
  if (!port.listRuns) return port.loadLocalRecords().filter((record) => record.kind === 'tryon');
  const seen = new Set<string>();
  const records: StoredRunRecord[] = [];
  let before: KeysetCursor | undefined;
  for (let page = 0; page < PET_SOURCE_HISTORY_MAX_PAGES; page += 1) {
    const rows = port.listRuns({
      limit: PET_SOURCE_HISTORY_PAGE,
      status: 'succeeded',
      excludeReserved: true,
      ...(before ? { before } : {}),
    });
    let last: StoredRunRecord | undefined;
    let added = 0;
    for (const row of rows) {
      last = row;
      if (seen.has(row.runId)) continue;
      seen.add(row.runId);
      records.push(row);
      added += 1;
    }
    if (rows.length < PET_SOURCE_HISTORY_PAGE || added === 0 || !last) break;
    const next: KeysetCursor = { startedAt: last.startedAt, runId: last.runId };
    if (before && before.startedAt === next.startedAt && before.runId === next.runId) break;
    before = next;
  }
  return records;
}

export interface PetSourceEntry {
  kind: string;
  key: string;
  createdAt: string;
  payload: Record<string, unknown>;
  /** 小写后的搜索文本：模特名、标题、来源标签、案例等。 */
  searchText: string;
}

/** 桌宠可选的来源图：所有成功的历史结果 + 所有已完成的一套多拍造型图，按时间倒序。 */
export function listPetSources(port: PetSourcesPort): PetSourceEntry[] {
  const items: PetSourceEntry[] = [];
  for (const record of listAllPetHistoryRecords(port)) {
    if (!petHistoryResultFile(port, record)) continue;
    const title = petHistoryLabel(record);
    const key = `history:${record.runId}`;
    items.push({
      kind: 'history',
      key,
      createdAt: record.startedAt,
      payload: {
        kind: 'history',
        key,
        runId: record.runId,
        url: `/media/run/${encodeURIComponent(record.runId)}/result`,
        title,
        ...(record.personName ? { personName: record.personName } : {}),
        createdAt: record.startedAt,
      },
      searchText: [title, '历史结果', record.personName, record.personId, record.caseId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase(),
    });
  }
  for (const shot of port.listLooksetShots()) {
    const person = shot.personName?.trim();
    const key = `lookset:${shot.setId}:${shot.slot}`;
    const title = person ? `${person} · ${shot.slotLabel}` : shot.slotLabel;
    items.push({
      kind: 'lookset-shot',
      key,
      createdAt: shot.createdAt,
      payload: {
        kind: 'lookset-shot',
        key,
        setId: shot.setId,
        slot: shot.slot,
        slotLabel: shot.slotLabel,
        sourceRunId: shot.sourceRunId,
        url: `/media/lookset/${shot.setId}/${shot.slot}`,
        title,
        ...(person ? { personName: person } : {}),
        createdAt: shot.createdAt,
      },
      searchText: [title, '一套多拍', person, shot.personId, shot.slotLabel, shot.slot]
        .filter(Boolean)
        .join(' ')
        .toLowerCase(),
    });
  }
  items.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      a.kind.localeCompare(b.kind) ||
      a.key.localeCompare(b.key),
  );
  return items;
}

/** 搜索后分页：total/hasMore 都按过滤后的集合计算。 */
export function petSourcesPage(
  port: PetSourcesPort,
  query: PetSourcesQuery,
): { sources: Record<string, unknown>[]; total: number; hasMore: boolean; offset: number } {
  const all = listPetSources(port);
  const needle = query.q.trim().toLowerCase();
  const matched = needle ? all.filter((item) => item.searchText.includes(needle)) : all;
  const visible = matched.slice(query.offset, query.offset + query.limit);
  return {
    sources: visible.map((item) => item.payload),
    total: matched.length,
    hasMore: query.offset + visible.length < matched.length,
    offset: query.offset,
  };
}