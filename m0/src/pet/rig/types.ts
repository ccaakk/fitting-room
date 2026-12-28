/** 2.5D 骨骼皮肤（rig）和 动作表皮肤共用同一份 bundle/pet.json 外形，靠 render 字段区分。 */

export const PET_RIG_CANVAS = { w: 480, h: 640, baseline_y: 600 } as const;
export const PET_RIG_WINDOW = { w: 240, h: 320 } as const;
export const PET_RIG_IDLE_STEP_MS = 200;
export const PET_RIG_ACTION_ORDER = ['idle', 'waving', 'jumping', 'click', 'run_left', 'run_right'] as const;
export const PET_RIG_ACTION_STEPS_MS: Record<string, number> = {
  waving: 140,
  jumping: 110,
  click: 110,
  run_left: 140,
  run_right: 140,
};

/** 写进 pet.json 的 render 描述：客户端据此分派 2.5D 骨骼渲染。 */
export interface PetRigRenderDescriptor {
  kind: 'rig';
  version: 1;
  rig: string;
  template: string;
  files: string[];
  expressions: string[];
  actions: string[];
  idle_step_ms: number;
  action_steps_ms: Record<string, number>;
}

/** 服务端 → 内部 rigfit worker 的拆层请求。 */
export interface PetRigWorkerRequest {
  v: 1;
  skin: { id: string; name: string };
  canvas: { w: number; h: number; baseline_y: number };
  window: { w: number; h: number };
  rigPlatePngBase64: string;
  geometry: Record<string, unknown>;
  expressions: Array<{ name: string; pngBase64: string }>;
}

/** 内部 rigfit worker → 服务端的拆层结果（files 为扁平文件名 → base64 PNG）。 */
export interface PetRigWorkerResponse {
  v: 1;
  rig: {
    textures: Record<string, string>;
    pivots: Record<string, number[]>;
    face: Record<string, unknown>;
    expressions?: Record<string, { textures: Record<string, string> }>;
  };
  template: Record<string, unknown>;
  files: Record<string, string>;
  layout: { head_box: [number, number, number, number]; mouth_point: [number, number] };
  report: Record<string, unknown>;
}
