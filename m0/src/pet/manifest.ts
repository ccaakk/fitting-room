import type { PetRigRenderDescriptor } from './rig/types.ts';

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
  mini: string;
  source: { provider: string; slug: string; kind: string };
  /** 2.5D 骨骼皮肤才有：客户端按 kind === 'rig' 分派骨骼渲染；动作表皮肤没有该字段。 */
  render?: PetRigRenderDescriptor;
}