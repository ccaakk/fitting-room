import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.ts';
import type { SessionUser } from '../auth.ts';

/** 桌宠个人令牌：明文只在创建时返回一次，数据库只存 SHA-256。 */
export interface PetTokenSummary {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface PetTokenRow {
  id: string;
  name: string;
  token_prefix: string;
  created_at: string;
  last_used_at: string | null;
}

interface PetTokenUserRow {
  id: number;
  username: string;
  is_admin: number;
  must_change_password: number;
  disabled_at: string | null;
  monthly_cap_cny: number | null;
  preferred_model: string | null;
  can_use_pet: number;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newTokenId(): string {
  return `pt-${randomBytes(8).toString('hex')}`;
}

export function listPetTokens(db: Db, userId: number): PetTokenSummary[] {
  const rows = db
    .prepare(
      `SELECT id, name, token_prefix, created_at, last_used_at
       FROM pet_tokens WHERE user_id = ? AND revoked_at IS NULL
       ORDER BY created_at DESC, id DESC`,
    )
    .all(userId) as unknown as PetTokenRow[];
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    prefix: row.token_prefix,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

/** 创建个人令牌；返回的 token 是唯一一次明文。 */
export function createPetToken(
  db: Db,
  userId: number,
  rawName: unknown,
  now: Date = new Date(),
): { token: string; summary: PetTokenSummary } {
  const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 60) : '桌宠';
  const token = `frp_${randomBytes(32).toString('base64url')}`;
  const record: PetTokenSummary = {
    id: newTokenId(),
    name,
    prefix: token.slice(0, 12),
    createdAt: now.toISOString(),
    lastUsedAt: null,
  };
  db.prepare(
    `INSERT INTO pet_tokens (id, user_id, name, token_hash, token_prefix, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(record.id, userId, record.name, hashToken(token), record.prefix, record.createdAt);
  return { token, summary: record };
}

export function revokePetToken(db: Db, userId: number, id: string, now: Date = new Date()): boolean {
  const result = db
    .prepare('UPDATE pet_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .run(now.toISOString(), id, userId);
  return Number(result.changes) > 0;
}

/** 解析 Authorization: Bearer；有效、未撤销、账号可用时返回用户，并刷新最后使用时间。 */
export function getPetTokenUser(db: Db, authorization: string | undefined, now: Date = new Date()): SessionUser | undefined {
  const match = /^Bearer\s+(.+)$/i.exec((authorization ?? '').trim());
  if (!match) return undefined;
  const token = match[1]!.trim();
  if (!token) return undefined;
  const tokenHash = hashToken(token);
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.is_admin, u.must_change_password, u.disabled_at,
              u.monthly_cap_cny, u.preferred_model, u.can_use_pet
       FROM pet_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL`,
    )
    .get(tokenHash) as PetTokenUserRow | undefined;
  if (!row || row.disabled_at || row.must_change_password) return undefined;
  db.prepare('UPDATE pet_tokens SET last_used_at = ? WHERE token_hash = ?').run(now.toISOString(), tokenHash);
  return {
    id: row.id,
    username: row.username,
    isAdmin: Boolean(row.is_admin),
    mustChangePassword: false,
    monthlyCapCny: row.monthly_cap_cny,
    preferredModel: row.preferred_model ?? null,
    canUsePet: Boolean(row.can_use_pet),
  };
}