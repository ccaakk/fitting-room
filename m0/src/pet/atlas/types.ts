import type { PetAtlasTrack } from './layout.ts';

/** 精灵图集皮肤写进 pet.json 的 render 描述：网页端据此分派帧图集渲染。 */
export interface PetAtlasRenderDescriptor {
  kind: 'atlas';
  version: 1;
  /** 图集清单文件名（皮肤目录内扁平文件），如 atlas.json。 */
  manifest: string;
  /** 图集图片文件名，如 spritesheet.webp。 */
  atlas: string;
  /** 随皮肤打包的图集相关文件清单（供媒体白名单与 bundle 校验）。 */
  files: string[];
  /** 9 个动作行名，按图集行序。 */
  actions: string[];
  tracks: Record<string, PetAtlasTrack>;
}

/** atlas.json：对齐 Codex / dsh-pet 的图集清单，额外带 tracks 描述每行帧数与步进。 */
export interface PetAtlasManifest {
  id: string;
  displayName: string;
  description?: string;
  spritesheetPath: string;
  spriteVersionNumber: 1;
  tracks: Record<string, PetAtlasTrack>;
}
