import type { Db } from './db.ts';
import type { WardrobeStore } from './wardrobe.ts';

/**
 * 每个服务器实例一份的用户衣柜 Store 注册表。
 * 衣柜保存是整表替换，Web 请求和到期清理必须拿到同一份内存快照，否则旧请求会把已删单品写回来。
 */
export class WardrobeStoreRegistry {
  private readonly stores = new Map<number, WardrobeStore>();

  constructor(readonly createStore: (userId: number) => WardrobeStore) {}

  get(userId: number): WardrobeStore {
    let store = this.stores.get(userId);
    if (!store) {
      store = this.createStore(userId);
      this.stores.set(userId, store);
    }
    return store;
  }

  peek(userId: number): WardrobeStore | undefined {
    return this.stores.get(userId);
  }

  /** 删除用户后丢弃缓存，避免已删用户的 Store 被复用。 */
  evict(userId: number): void {
    this.stores.delete(userId);
  }
}

export interface WardrobeCleanupOptions {
  now?: Date;
  log?: (line: string) => void;
}

export interface WardrobeCleanupResult {
  usersChecked: number;
  itemsDeleted: number;
  errors: number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 先只读查出有到期记录的用户，再经由其 Store 删除，避免绕过内存快照。 */
export function pruneExpiredTemporaryWardrobe(
  db: Db,
  registry: WardrobeStoreRegistry,
  options: WardrobeCleanupOptions = {},
): WardrobeCleanupResult {
  const now = options.now ?? new Date();
  const log = options.log ?? (() => {});
  const result: WardrobeCleanupResult = { usersChecked: 0, itemsDeleted: 0, errors: 0 };

  let users: Array<{ user_id: number }>;
  try {
    users = db
      .prepare(
        `SELECT DISTINCT user_id FROM wardrobe_items
         WHERE expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY user_id`,
      )
      .all(now.toISOString()) as unknown as Array<{ user_id: number }>;
  } catch (error) {
    result.errors += 1;
    log(`[wardrobe-retention] 读取到期单品失败：${describeError(error)}`);
    return result;
  }

  // 整个循环保持同步：判断缓存与创建 Store 之间不会插入 Web 请求。
  for (const row of users) {
    result.usersChecked += 1;
    try {
      const store = registry.peek(row.user_id) ?? registry.createStore(row.user_id);
      const { deleted } = store.pruneExpired(now);
      result.itemsDeleted += deleted.length;
    } catch (error) {
      result.errors += 1;
      log(`[wardrobe-retention] 用户 ${row.user_id} 清理失败：${describeError(error)}`);
    }
  }
  return result;
}
