import { THUMB_CACHE_CONTROL, ensureThumb, parseThumbWidth } from '../thumbs.ts';
import { PetHttpError } from './http-error.ts';
import type { PetHttpContext } from './routes.ts';
import { petSkinMediaPath } from './skins.ts';

/**
 * 成品皮肤列表缩略图：默认返回待机首帧 idle_0 全身图（momoyu 选皮肤用）；
 * 带 ?w= 时走现有缩略图管线（src/thumbs.ts）现场生成小 JPEG 旁路文件并长缓存。
 */
export async function sendPetSkinPreview(ctx: PetHttpContext, petsDir: string, id: string): Promise<void> {
  const filePath = petSkinMediaPath(petsDir, id, 'idle_0');
  if (!filePath) throw new PetHttpError('桌宠皮肤不存在或没有预览图', 404);
  let width: number | undefined;
  try {
    width = parseThumbWidth(ctx.url.searchParams.get('w'));
  } catch (error) {
    throw new PetHttpError(error instanceof Error ? error.message : '缩略图宽度不合法', 400);
  }
  if (width !== undefined) {
    const thumbPath = await ensureThumb(filePath, width);
    if (thumbPath) {
      ctx.sendFile(thumbPath, { cacheControl: THUMB_CACHE_CONTROL });
      return;
    }
  }
  ctx.sendFile(filePath, { noStore: true });
}