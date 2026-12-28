import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PetActionSkinManifest } from '../manifest.ts';

const RIG_MEDIA_NAME = /^[a-z0-9_]+\.(png|json)$/;

/**
 * 解析 rig 皮肤的媒体请求键：rig → rig.json、template → template.json、其余只认 render.files 里声明的部件/表情贴图。
 * 返回皮肤目录内真实存在的文件路径，其余一律 undefined。
 */
export function petRigMediaPath(manifest: PetActionSkinManifest, dir: string, key: string): string | undefined {
  const render = manifest.render;
  if (!render || render.kind !== 'rig') return undefined;
  let file: string | undefined;
  if (key === 'rig') file = render.rig;
  else if (key === 'template') file = render.template;
  else if (render.files.includes(key)) file = key;
  if (!file || !RIG_MEDIA_NAME.test(file)) return undefined;
  const resolved = join(dir, file);
  if (!resolved.startsWith(dir)) return undefined;
  return existsSync(resolved) && statSync(resolved).isFile() ? resolved : undefined;
}
