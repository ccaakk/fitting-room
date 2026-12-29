import type { Db } from './db.ts';
import { monthlySpendCny } from './run-store.ts';
import type { UserRecord } from './users.ts';

export function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function totalSpendCny(db: Db, userId: number): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(COALESCE(actual_cost_cny, estimated_cost_cny)), 0) AS total FROM runs WHERE user_id = ?')
    .get(userId) as { total: number };
  return row.total;
}

export interface UserPayloadSubject {
  id: number;
  username: string;
  isAdmin: boolean;
  mustChangePassword: boolean;
  monthlyCapCny: number | null;
  canUsePet: boolean;
}

/** /api/me、登录、bootstrap 共用的身份对象；canUsePet 是生效值（管理员恒为 true）。 */
export function userPayload(db: Db, user: UserPayloadSubject): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    isAdmin: user.isAdmin,
    mustChangePassword: user.mustChangePassword,
    canUsePet: user.isAdmin || user.canUsePet,
    monthlyCapCny: user.monthlyCapCny,
    monthlySpendCny: round4(monthlySpendCny(db, user.id)),
  };
}

/** 管理员用户列表里的展示对象：含禁用状态、原始桌宠开通标记与本月/累计花费。 */
export function adminUserPayload(db: Db, user: UserRecord): Record<string, unknown> {
  return {
    ...userPayload(db, user),
    petAccessGranted: user.canUsePet,
    disabled: Boolean(user.disabledAt),
    createdAt: user.createdAt,
    totalSpendCny: round4(totalSpendCny(db, user.id)),
  };
}
