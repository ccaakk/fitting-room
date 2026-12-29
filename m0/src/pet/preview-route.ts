import { PetHttpError } from './http-error.ts';
import type { PetHttpContext } from './routes.ts';
import { petSkinMediaPath } from './skins.ts';

/** 成品皮肤的列表缩略图：返回待机首帧 idle_0.png，供 momoyu 选皮肤时参考。 */
export function sendPetSkinPreview(ctx: PetHttpContext, petsDir: string, id: string): void {
  const filePath = petSkinMediaPath(petsDir, id, 'idle_0');
  if (!filePath) throw new PetHttpError('桌宠皮肤不存在或没有预览图', 404);
  ctx.sendFile(filePath, { noStore: true });
}