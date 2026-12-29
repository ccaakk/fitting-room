/** 桌宠权限判定：管理员始终可用；普通用户按账号开通（users.can_use_pet）。 */
export interface PetAccessSubject {
  isAdmin: boolean;
  canUsePet: boolean;
}

export function canUsePet(user: PetAccessSubject): boolean {
  return user.isAdmin || user.canUsePet;
}

/** 托管模式下需要桌宠权限的接口路径：网页令牌、桌宠接口与桌宠媒体。 */
export function isPetPath(path: string): boolean {
  return (
    path === '/api/pet' ||
    path.startsWith('/api/pet/') ||
    path === '/api/pet-tokens' ||
    path.startsWith('/api/pet-tokens/') ||
    path.startsWith('/media/pet/')
  );
}
