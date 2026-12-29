import type { Db } from './db.ts';
import { adminUserPayload } from './user-payload.ts';
import {
  createUserWithTempPassword,
  deleteUser,
  getUserById,
  listUsers,
  resetUserPassword,
  setUserDisabled,
  setUserMonthlyCap,
  setUserPetAccess,
  UserError,
} from './users.ts';

/** 管理员用户管理路由的传输端口：由 web.ts 绑定真实请求/响应 helper。 */
export interface AdminUsersContext {
  method: string;
  path: string;
  readJsonObject(): Promise<Record<string, unknown>>;
  sendJson(status: number, body: unknown): void;
}

/** 管理员用户管理路由的服务端口：数据库、当前操作者，以及删除用户时的运行时清理钩子。 */
export interface AdminUsersPort {
  db: Db;
  operatorId: number;
  /** 删除前调用：用户还有进行中的任务时抛 UserError(409)。 */
  assertUserDeletable(userId: number): void;
  /** 数据库删除成功后调用：清缓存并尽力删除 DATA_DIR/users/<id>。 */
  removeUserFiles(userId: number): void;
}

/** 处理 /api/admin/users* 路由；命中并已响应时返回 true，交给调用方继续匹配其他管理员接口。 */
export async function routeAdminUsers(ctx: AdminUsersContext, port: AdminUsersPort): Promise<boolean> {
  const method = ctx.method;
  const path = ctx.path;
  const db = port.db;

  if (method === 'GET' && path === '/api/admin/users') {
    ctx.sendJson(200, { users: listUsers(db).map((user) => adminUserPayload(db, user)) });
    return true;
  }
  if (method === 'POST' && path === '/api/admin/users') {
    const body = await ctx.readJsonObject();
    if (body.isAdmin !== undefined && typeof body.isAdmin !== 'boolean') {
      throw new UserError('isAdmin 必须是布尔值');
    }
    const { user, tempPassword } = await createUserWithTempPassword(db, {
      username: body.username,
      isAdmin: body.isAdmin === true,
    });
    ctx.sendJson(200, { user: adminUserPayload(db, user), tempPassword });
    return true;
  }
  const resetMatch = /^\/api\/admin\/users\/(\d+)\/reset-password$/.exec(path);
  if (method === 'POST' && resetMatch) {
    const userId = Number(resetMatch[1]);
    const { tempPassword } = await resetUserPassword(db, userId);
    ctx.sendJson(200, { user: adminUserPayload(db, getUserById(db, userId)!), tempPassword });
    return true;
  }
  const userMatch = /^\/api\/admin\/users\/(\d+)$/.exec(path);
  if (method === 'PATCH' && userMatch) {
    const userId = Number(userMatch[1]);
    const body = await ctx.readJsonObject();
    if (body.disabled !== undefined && typeof body.disabled !== 'boolean') {
      throw new UserError('disabled 必须是布尔值');
    }
    if (body.canUsePet !== undefined && typeof body.canUsePet !== 'boolean') {
      throw new UserError('canUsePet 必须是布尔值');
    }
    if (userId === port.operatorId && body.disabled === true) {
      throw new UserError('不能禁用当前登录的管理员账号');
    }
    if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
    if (body.disabled !== undefined) {
      setUserDisabled(db, userId, body.disabled);
    }
    if (body.monthlyCapCny !== undefined) {
      setUserMonthlyCap(db, userId, body.monthlyCapCny === null ? null : Number(body.monthlyCapCny));
    }
    if (body.canUsePet !== undefined) {
      setUserPetAccess(db, userId, body.canUsePet);
    }
    ctx.sendJson(200, { user: adminUserPayload(db, getUserById(db, userId)!) });
    return true;
  }
  if (method === 'DELETE' && userMatch) {
    const userId = Number(userMatch[1]);
    if (userId === port.operatorId) throw new UserError('不能删除当前登录的管理员账号');
    if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
    port.assertUserDeletable(userId);
    deleteUser(db, userId);
    port.removeUserFiles(userId);
    ctx.sendJson(200, { ok: true });
    return true;
  }
  return false;
}
