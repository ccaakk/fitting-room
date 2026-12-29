import { randomInt } from 'node:crypto';
import {
  hashPassword,
  passwordPolicyError,
  revokeUserSessions,
  verifyPassword,
} from './auth.ts';
import type { Db } from './db.ts';

export class UserError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'UserError';
    this.status = status;
  }
}

export interface UserRecord {
  id: number;
  username: string;
  isAdmin: boolean;
  mustChangePassword: boolean;
  disabledAt: string | null;
  monthlyCapCny: number | null;
  /** 普通用户选择的 AI 模型名；null 表示跟随管理员全局默认。 */
  preferredModel: string | null;
  /** 普通用户是否开通桌宠；管理员始终可用，不依赖此标记。 */
  canUsePet: boolean;
  createdAt: string;
}

interface UserRow {
  id: number;
  username: string;
  is_admin: number;
  must_change_password: number;
  disabled_at: string | null;
  monthly_cap_cny: number | null;
  preferred_model: string | null;
  can_use_pet: number;
  created_at: string;
}

function toRecord(row: UserRow): UserRecord {
  return {
    id: row.id,
    username: row.username,
    isAdmin: Boolean(row.is_admin),
    mustChangePassword: Boolean(row.must_change_password),
    disabledAt: row.disabled_at,
    monthlyCapCny: row.monthly_cap_cny,
    preferredModel: row.preferred_model ?? null,
    canUsePet: Boolean(row.can_use_pet),
    createdAt: row.created_at,
  };
}

const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,31}$/;

/** 用户名 2-32 位，只允许字母、数字、下划线、点和连字符。 */
export function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw new UserError('用户名必须是文本');
  const username = raw.trim();
  if (!USERNAME_PATTERN.test(username)) {
    throw new UserError('用户名需为 2-32 位字母、数字、下划线、点或连字符，且以字母或数字开头');
  }
  return username;
}

const TEMP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** 一次性临时密码：14 位无易混淆字符，强度满足口令策略。 */
export function generateTempPassword(): string {
  let password = '';
  for (let i = 0; i < 14; i += 1) password += TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)];
  return password;
}

function requirePassword(password: unknown): string {
  if (typeof password !== 'string') throw new UserError('密码必须是文本');
  const problem = passwordPolicyError(password);
  if (problem) throw new UserError(problem);
  return password;
}

function selectUser(db: Db, where: string, value: string | number): UserRecord | undefined {
  const row = db
    .prepare(
      `SELECT id, username, is_admin, must_change_password, disabled_at, monthly_cap_cny, preferred_model, can_use_pet, created_at
       FROM users WHERE ${where} = ?`,
    )
    .get(value) as UserRow | undefined;
  return row ? toRecord(row) : undefined;
}

export function getUserById(db: Db, id: number): UserRecord | undefined {
  return selectUser(db, 'id', id);
}

export function getUserByUsername(db: Db, username: string): UserRecord | undefined {
  return selectUser(db, 'username', username.trim());
}

export function listUsers(db: Db): UserRecord[] {
  const rows = db
    .prepare(
      `SELECT id, username, is_admin, must_change_password, disabled_at, monthly_cap_cny, preferred_model, can_use_pet, created_at
       FROM users ORDER BY id`,
    )
    .all() as unknown as UserRow[];
  return rows.map(toRecord);
}

export function countUsers(db: Db): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
  return row.n;
}

function insertUser(
  db: Db,
  username: string,
  passwordHash: string,
  options: { isAdmin?: boolean; mustChangePassword?: boolean },
): UserRecord {
  try {
    const result = db
      .prepare(
        `INSERT INTO users (username, password_hash, is_admin, must_change_password, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        username,
        passwordHash,
        options.isAdmin ? 1 : 0,
        options.mustChangePassword ? 1 : 0,
        new Date().toISOString(),
      );
    return getUserById(db, Number(result.lastInsertRowid))!;
  } catch (error) {
    if (/UNIQUE/i.test((error as Error).message)) {
      throw new UserError('用户名已存在', 409);
    }
    throw error;
  }
}

export async function createUserWithPassword(
  db: Db,
  input: { username: unknown; password: unknown; isAdmin?: boolean; mustChangePassword?: boolean },
): Promise<UserRecord> {
  const username = normalizeUsername(input.username);
  const password = requirePassword(input.password);
  const hash = await hashPassword(password);
  return insertUser(db, username, hash, input);
}

/** 管理员建号：生成一次性临时密码，首次登录强制改密。 */
export async function createUserWithTempPassword(
  db: Db,
  input: { username: unknown; isAdmin?: boolean },
): Promise<{ user: UserRecord; tempPassword: string }> {
  const username = normalizeUsername(input.username);
  const tempPassword = generateTempPassword();
  const hash = await hashPassword(tempPassword);
  const user = insertUser(db, username, hash, { isAdmin: input.isAdmin, mustChangePassword: true });
  return { user, tempPassword };
}

/** 校验用户名密码；密码错误、账号不存在、账号被禁用都返回 undefined。 */
export async function authenticate(db: Db, username: string, password: string): Promise<UserRecord | undefined> {
  const user = getUserByUsername(db, username);
  if (!user || user.disabledAt) return undefined;
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id) as
    | { password_hash: string }
    | undefined;
  if (!row) return undefined;
  const ok = await verifyPassword(password, row.password_hash);
  return ok ? user : undefined;
}

/** 改密：校验策略，写入新哈希，清除强制改密标记并注销该用户全部会话。 */
export async function changePassword(db: Db, userId: number, newPassword: unknown): Promise<void> {
  const password = requirePassword(newPassword);
  const hash = await hashPassword(password);
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(hash, userId);
  revokeUserSessions(db, userId);
}

/** 管理员重置：生成新的一次性临时密码，并要求下次登录改密；注销所有会话。 */
export async function resetUserPassword(db: Db, userId: number): Promise<{ tempPassword: string }> {
  if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
  const tempPassword = generateTempPassword();
  const hash = await hashPassword(tempPassword);
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(hash, userId);
  revokeUserSessions(db, userId);
  return { tempPassword };
}

export function setUserDisabled(db: Db, userId: number, disabled: boolean): void {
  if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
  db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? new Date().toISOString() : null, userId);
  if (disabled) revokeUserSessions(db, userId);
}

/** 月度花费上限（元）；null 表示不限。 */
export function setUserMonthlyCap(db: Db, userId: number, cap: number | null): void {
  if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
  if (cap !== null) {
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0) {
      throw new UserError('月度上限必须是不小于 0 的数字，或留空表示不限');
    }
  }
  db.prepare('UPDATE users SET monthly_cap_cny = ? WHERE id = ?').run(cap, userId);
}

/** 普通用户选择的 AI 模型名；null 表示清除偏好、跟随管理员全局默认。调用方负责校验模型是否在管理员目录里。 */
export function setUserPreferredModel(db: Db, userId: number, model: string | null): void {
  if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
  db.prepare('UPDATE users SET preferred_model = ? WHERE id = ?').run(model, userId);
}

/** 是否允许普通用户使用桌宠；管理员始终可用，不受此标记影响。 */
export function setUserPetAccess(db: Db, userId: number, enabled: boolean): void {
  if (!getUserById(db, userId)) throw new UserError('用户不存在', 404);
  db.prepare('UPDATE users SET can_use_pet = ? WHERE id = ?').run(enabled ? 1 : 0, userId);
}

/** 删除账号；会话、模特、衣柜、运行记录、桌宠令牌由外键级联删除。 */
export function deleteUser(db: Db, userId: number): void {
  const result = db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  if (Number(result.changes) === 0) throw new UserError('用户不存在', 404);
}
