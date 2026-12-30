import { PetHttpError } from './http-error.ts';

/** 桌宠皮肤列表分页：默认每页 10 条，单页最多 100 条（与来源列表 /api/pet/sources 口径一致）。 */
export const PET_SKIN_PAGE_SIZE = 10;
export const PET_SKIN_MAX_LIMIT = 100;

export interface PetSkinsQuery {
  limit: number;
  offset: number;
}

export function parsePetSkinsQuery(url: URL): PetSkinsQuery {
  const params = url.searchParams;
  let limit = PET_SKIN_PAGE_SIZE;
  const limitRaw = (params.get('limit') ?? '').trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) throw new PetHttpError(`limit 必须是 1-${PET_SKIN_MAX_LIMIT} 的整数`);
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > PET_SKIN_MAX_LIMIT) {
      throw new PetHttpError(`limit 必须是 1-${PET_SKIN_MAX_LIMIT} 的整数`);
    }
  }
  let offset = 0;
  const offsetRaw = (params.get('offset') ?? '').trim();
  if (offsetRaw) {
    if (!/^\d+$/.test(offsetRaw)) throw new PetHttpError('offset 必须是非负整数');
    offset = Number(offsetRaw);
    if (!Number.isSafeInteger(offset)) throw new PetHttpError('offset 必须是非负整数');
  }
  return { limit, offset };
}

/**
 * 皮肤按 createdAt DESC, id DESC 排好序后切片；total/hasMore 按分页前全量计算。
 * 越界 offset 返回空页与 hasMore=false。
 */
export function petSkinsPage<T>(
  records: readonly T[],
  query: PetSkinsQuery,
): { records: T[]; total: number; hasMore: boolean; offset: number } {
  const visible = records.slice(query.offset, query.offset + query.limit);
  return {
    records: visible,
    total: records.length,
    hasMore: query.offset + visible.length < records.length,
    offset: query.offset,
  };
}