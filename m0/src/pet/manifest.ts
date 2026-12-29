import type { PetAtlasRenderDescriptor } from './atlas/types.ts';

/** 皮肤 manifest 的持久化契约：离线 3×2 导出与在线 8×5 动作表共用基础字段。 */
export interface PetSkinManifest {
  schema: 1;
  id: string;
  display_name: string;
  window: { w: number; h: number };
  canvas: { w: number; h: number; baseline_y: number; center_x: number; align: string };
  scale: number;
  anchor: { bottom_y: number };
  head_box: [number, number, number, number];
  mouth_point: [number, number];
  bubble: { top: number; pad: number; max_width: number };
  safe_margin: { top: number; bottom: number; left: number; right: number };
  motion: Record<string, unknown>;
  outline: { color: string; threshold: number; grow: number };
  fx: { kind: string; count: [number, number]; colors: string[] };
  frames: Record<string, string>;
  idle_cycle: string[];
  mini: string;
  source: { provider: string; slug: string; kind: string };
}

/** 在线 8×5 动作表生成的 manifest：多出动作组与每动作步进时长。 */
export interface PetActionSkinManifest {
  schema: 1;
  id: string;
  display_name: string;
  window: { w: number; h: number };
  canvas: { w: number; h: number; baseline_y: number; center_x: number; align: string };
  scale: number;
  anchor: { bottom_y: number };
  head_box: [number, number, number, number];
  mouth_point: [number, number];
  bubble: { top: number; pad: number; max_width: number };
  safe_margin: { top: number; bottom: number; left: number; right: number };
  motion: Record<string, unknown>;
  outline: { color: string; threshold: number; grow: number };
  fx: { kind: string; count: [number, number]; colors: string[] };
  frames: Record<string, string>;
  idle_cycle: string[];
  actions: Record<string, string[]>;
  action_steps_ms: Record<string, number>;
  /** 追加动作（dance/eat/sleep）的中文展示名；客户端右键菜单/动作提示优先读取。 */
  action_labels?: Record<string, string>;
  mini: string;
  source: { provider: string; slug: string; kind: string };
  /** 图集皮肤才有：客户端按 render.kind 分派渲染；普通动作表皮肤没有该字段。 */
  render?: PetAtlasRenderDescriptor;
}