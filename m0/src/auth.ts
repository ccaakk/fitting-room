import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.ts';

interface ScryptParams {
  N: number;
  r: number;
  p: number;
  maxmem: number;
}

/** promisify 的类型丢掉了 scrypt 的 options 重载，这里手写一层。 */
function scrypt(password: string, salt: Buffer, keylen: number, options: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

export const SESSION_COOKIE = 'fr_session';
export const SESSION_TTL_DAYS = 30;
export const SESSION_TTL_SECONDS = SESSION_TTL_DAYS * 24 * 3600;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 200;

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** 密码要求：最短 8 位。返回中文错误文案，合格时返回 undefined。 */
export function passwordPolicyError(password: string): string | undefined {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `密码至少 ${PASSWORD_MIN_LENGTH} 位`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) return `密码不能超过 ${PASSWORD_MAX_LENGTH} 位`;
  return undefined;
}

/** 生成 `scrypt$N$r$p$盐$哈希` 形式的口令哈希。 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), derived.toString('base64')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nRaw, rRaw, pRaw, saltB64, hashB64] = parts;
  const N = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (![N, r, p].every((value) => Number.isInteger(value) && value > 0)) return false;
  let expected: Buffer;
  let salt: Buffer;
  try {
    expected = Buffer.from(hashB64!, 'base64');
    salt = Buffer.from(saltB64!, 'base64');
  } catch {
    return false;
  }
  if (expected.length === 0) return false;
  const derived = await scrypt(password, salt, expected.length, {
    N,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** 会话 token：32 字节随机数，只在 Cookie 里出现，数据库只存它的 SHA-256。 */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface SessionUser {
  id: number;
  username: string;
  isAdmin: boolean;
  mustChangePassword: boolean;
  monthlyCapCny: number | null;
  /** 普通用户选择的 AI 模型名；null 表示跟随管理员全局默认。 */
  preferredModel: string | null;
  /** 普通用户是否开通桌宠；管理员始终可用，不依赖此标记。 */
  canUsePet: boolean;
}

interface SessionRow {
  id: number;
  username: string;
  is_admin: number;
  must_change_password: number;
  disabled_at: string | null;
  monthly_cap_cny: number | null;
  preferred_model: string | null;
  can_use_pet: number;
  expires_at: string;
}

export function createSession(db: Db, userId: number, now: Date = new Date()): { token: string; expiresAt: string } {
  const token = newSessionToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(hashSessionToken(token), userId, now.toISOString(), expiresAt, now.toISOString());
  return { token, expiresAt };
}

/** 解析 Cookie 里的会话；过期、账号被禁用都按未登录处理。 */
export function getSessionUser(db: Db, token: string, now: Date = new Date()): SessionUser | undefined {
  if (!token) return undefined;
  const tokenHash = hashSessionToken(token);
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.is_admin, u.must_change_password, u.disabled_at, u.monthly_cap_cny, u.preferred_model, u.can_use_pet, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as SessionRow | undefined;
  if (!row) return undefined;
  if (row.disabled_at) return undefined;
  if (Date.parse(row.expires_at) <= now.getTime()) return undefined;
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now.toISOString(), tokenHash);
  return {
    id: row.id,
    username: row.username,
    isAdmin: Boolean(row.is_admin),
    mustChangePassword: Boolean(row.must_change_password),
    monthlyCapCny: row.monthly_cap_cny,
    preferredModel: row.preferred_model ?? null,
    canUsePet: Boolean(row.can_use_pet),
  };
}

export function revokeSession(db: Db, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashSessionToken(token));
}

export function revokeUserSessions(db: Db, userId: number): void {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function cleanupExpiredSessions(db: Db, now: Date = new Date()): void {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString());
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      cookies[name] = decodeURIComponent(raw);
    } catch {
      cookies[name] = raw;
    }
  }
  return cookies;
}

export function sessionCookie(token: string, options: { secure: boolean }): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(options: { secure: boolean }): string {
  const parts = [`${SESSION_COOKIE}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/** 登录失败限速：同一个 key（用户名 + 来源 IP）在窗口内失败次数到上限就拒绝再试。 */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly options: { maxFailures?: number; windowMs?: number; maxKeys?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private windowMs(): number {
    return this.options.windowMs ?? 15 * 60 * 1000;
  }

  private maxFailures(): number {
    return this.options.maxFailures ?? 5;
  }

  private maxKeys(): number {
    return this.options.maxKeys ?? 1000;
  }

  private recent(key: string): number[] {
    const cutoff = this.now() - this.windowMs();
    const list = (this.failures.get(key) ?? []).filter((at) => at > cutoff);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }

  /** 清掉窗口内已无失败记录的 key；仍超过 maxKeys 时按插入顺序淘汰最旧的，防止内存无限增长。 */
  private prune(): void {
    const cutoff = this.now() - this.windowMs();
    for (const [key, list] of this.failures) {
      if (!list.some((at) => at > cutoff)) this.failures.delete(key);
    }
    for (const key of this.failures.keys()) {
      if (this.failures.size <= this.maxKeys()) break;
      this.failures.delete(key);
    }
  }

  isBlocked(key: string, maxFailures: number = this.maxFailures()): boolean {
    return this.recent(key).length >= maxFailures;
  }

  recordFailure(key: string): void {
    const list = this.recent(key);
    list.push(this.now());
    this.failures.set(key, list);
    if (this.failures.size > this.maxKeys()) this.prune();
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}

/**
 * 非 GET 请求的跨站防护：必须带自定义头 X-FR-Client，且（配置了 APP_ORIGIN 时）
 * Origin 必须与站点源一致。同源页面 fetch 天然满足，跨站页面两点都做不到。
 */
export function checkMutationGuards(
  headers: { origin?: string | string[]; 'x-fr-client'?: string | string[] },
  appOrigin: string | undefined,
): boolean {
  const client = headers['x-fr-client'];
  if (typeof client !== 'string' || !client.trim()) return false;
  if (!appOrigin) return true;
  return headers.origin === appOrigin;
}
