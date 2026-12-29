import { strToU8, zipSync } from 'fflate';
import type { PetActionSkinManifest } from './manifest.ts';

const PNG_NAME = /^[a-z0-9_]+\.png$/;
/** 帧文件：480 母版用 PNG，960 高分母版用 WebP（控制客户端解压体积上限）。 */
const FRAME_NAME = /^[a-z0-9_]+\.(png|webp)$/;
const ATLAS_NAME = /^[a-z0-9_]+\.(png|webp|json)$/;

/**
 * bundle.zip 的预期成员：pet.json + 帧（PNG/WebP）+ mini + 图集皮肤的 render.files（atlas.json / spritesheet.webp）。
 * 只接受单段扁平文件名，防止 zip-slip 和未声明文件混进皮肤包。
 */
export function expectedBundleFiles(manifest: PetActionSkinManifest): string[] {
  const names: string[] = ['pet.json'];
  for (const name of Object.values(manifest.frames)) {
    if (typeof name !== 'string' || !FRAME_NAME.test(name)) {
      throw new Error(`皮肤帧文件名不合法：${String(name)}`);
    }
    names.push(name);
  }
  if (typeof manifest.mini !== 'string' || !PNG_NAME.test(manifest.mini)) {
    throw new Error('皮肤 mini 文件名不合法');
  }
  names.push(manifest.mini);
  if (manifest.render) {
    const render = manifest.render;
    if (render.kind !== 'atlas' || render.version !== 1) throw new Error('皮肤渲染描述不合法');
    if (!ATLAS_NAME.test(render.manifest) || !render.manifest.endsWith('.json')) {
      throw new Error('图集清单文件名不合法');
    }
    if (!ATLAS_NAME.test(render.atlas) || !/\.(webp|png)$/.test(render.atlas)) {
      throw new Error('图集图片文件名不合法');
    }
    for (const name of render.files) {
      if (typeof name !== 'string' || !ATLAS_NAME.test(name) || name === 'pet.json') {
        throw new Error(`图集皮肤文件名不合法：${String(name)}`);
      }
      names.push(name);
    }
    for (const required of [render.manifest, render.atlas]) {
      if (!render.files.includes(required)) throw new Error(`图集皮肤缺少文件声明：${required}`);
    }
  }
  return [...new Set(names)];
}

function toZipBytes(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

/** 按 expectedBundleFiles 的精确成员集合打包（存储不压缩），缺任何文件都直接报错。 */
export function buildSkinBundleZip(manifest: PetActionSkinManifest, files: Map<string, Buffer>): Buffer {
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const entries: Record<string, Uint8Array> = { 'pet.json': strToU8(manifestJson) };
  for (const name of expectedBundleFiles(manifest)) {
    if (name === 'pet.json') continue;
    const bytes = files.get(name);
    if (!bytes) throw new Error(`缺少皮肤文件：${name}`);
    entries[name] = toZipBytes(bytes);
  }
  return Buffer.from(zipSync(entries, { level: 0, mtime: new Date() }));
}
