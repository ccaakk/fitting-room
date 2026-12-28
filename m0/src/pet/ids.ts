import { randomBytes } from 'node:crypto';

const SKIN_ID_RE = /^pet-[a-z0-9]{1,20}-[a-z0-9]{1,16}$/;

/** momoyu 皮肤目录名只接受 ASCII，且不允许 Windows 保留名。 */
export function validatePetSkinSlug(raw: string): string | null {
  const slug = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(slug)) return null;
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  if (reserved.test(slug.split('.')[0] ?? '')) return null;
  return slug;
}

/** 校验皮肤 ID：只允许服务端生成的 ASCII 形式，不能含路径分隔符或 `..`。 */
export function isPetSkinId(value: string): value is string {
  if (!SKIN_ID_RE.test(value)) return false;
  return validatePetSkinSlug(value) === value;
}

export function newPetSkinId(now: number = Date.now()): string {
  const stamp = Math.floor(now).toString(36);
  const suffix = randomBytes(3).toString('hex');
  return `pet-${stamp}-${suffix}`;
}