import { buildMotion } from '../frame.ts';
import type { PetActionSkinManifest } from '../manifest.ts';
import {
  PET_RIG_ACTION_ORDER,
  PET_RIG_ACTION_STEPS_MS,
  PET_RIG_CANVAS,
  PET_RIG_IDLE_STEP_MS,
  PET_RIG_WINDOW,
  type PetRigRenderDescriptor,
  type PetRigWorkerResponse,
} from './types.ts';

const PNG_NAME = /^[a-z0-9_]+\.png$/;
const EXPR_NAME = /^[a-z0-9_-]{1,24}$/;

export interface PackageRigSkinInput {
  worker: PetRigWorkerResponse;
  skinId: string;
  displayName: string;
}

export interface PackagedRigSkin {
  manifest: PetActionSkinManifest;
  files: Map<string, Buffer>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bytesFromBase64(raw: unknown, name: string): Buffer {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error(`皮肤部件内容为空：${name}`);
  const buffer = Buffer.from(raw, 'base64');
  if (buffer.length === 0) throw new Error(`皮肤部件内容为空：${name}`);
  return buffer;
}

function decodeWorkerFiles(raw: unknown): Map<string, Buffer> {
  if (!isRecord(raw)) throw new Error('拆层结果缺少 files');
  const files = new Map<string, Buffer>();
  for (const [name, value] of Object.entries(raw)) {
    if (!PNG_NAME.test(name)) throw new Error(`皮肤部件文件名不合法：${name}`);
    if (files.has(name)) throw new Error(`皮肤部件重复：${name}`);
    files.set(name, bytesFromBase64(value, name));
  }
  for (const required of ['idle_0.png', 'mini.png']) {
    if (!files.has(required)) throw new Error(`缺少皮肤文件：${required}`);
  }
  return files;
}

function validateTextureMap(raw: unknown, files: Map<string, Buffer>, what: string): Record<string, string> {
  if (!isRecord(raw) || Object.keys(raw).length === 0) throw new Error(`${what}贴图清单为空`);
  const out: Record<string, string> = {};
  for (const [part, file] of Object.entries(raw)) {
    if (typeof file !== 'string' || !PNG_NAME.test(file)) throw new Error(`${what}贴图文件名不合法：${String(file)}`);
    if (!files.has(file)) throw new Error(`${what}缺少贴图文件：${file}`);
    out[part] = file;
  }
  return out;
}

function validateExpressions(raw: unknown, files: Map<string, Buffer>): Record<string, { textures: Record<string, string> }> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new Error('表情清单不合法');
  const out: Record<string, { textures: Record<string, string> }> = {};
  for (const [name, spec] of Object.entries(raw)) {
    if (!EXPR_NAME.test(name)) throw new Error(`表情名称不合法：${name}`);
    if (!isRecord(spec) || !isRecord(spec.textures)) throw new Error(`表情贴图清单为空：${name}`);
    const textures: Record<string, string> = {};
    for (const [part, file] of Object.entries(spec.textures)) {
      if (typeof file !== 'string' || !PNG_NAME.test(file)) throw new Error(`表情贴图文件名不合法：${String(file)}`);
      if (!files.has(file)) throw new Error(`表情缺少贴图文件：${file}`);
      textures[part] = file;
    }
    for (const part of ['head', 'eye_l', 'eye_r']) {
      if (!textures[part]) throw new Error(`表情 ${name} 缺少 ${part} 贴图`);
    }
    out[name] = { textures };
  }
  return out;
}

function validateTemplate(raw: unknown): { template: Record<string, unknown>; actions: string[] } {
  if (!isRecord(raw)) throw new Error('骨骼模板不合法');
  const canvas = raw.canvas;
  if (!isRecord(canvas) || canvas.w !== PET_RIG_CANVAS.w || canvas.h !== PET_RIG_CANVAS.h || canvas.baseline_y !== PET_RIG_CANVAS.baseline_y) {
    throw new Error('骨骼模板画布尺寸不匹配');
  }
  if (!Array.isArray(raw.bones) || raw.bones.length === 0) throw new Error('骨骼模板缺少 bones');
  if (!Array.isArray(raw.parts) || raw.parts.length === 0) throw new Error('骨骼模板缺少 parts');
  if (!isRecord(raw.actions)) throw new Error('骨骼模板缺少 actions');
  const actions = PET_RIG_ACTION_ORDER.filter((name) => name in (raw.actions as Record<string, unknown>));
  if (!actions.includes('idle')) throw new Error('骨骼模板缺少 idle 动作');
  return { template: raw, actions };
}

function validateLayout(raw: unknown): { head_box: [number, number, number, number]; mouth_point: [number, number] } {
  if (!isRecord(raw)) throw new Error('拆层结果缺少 layout');
  const head = raw.head_box;
  const mouth = raw.mouth_point;
  const validBox = Array.isArray(head) && head.length === 4 && head.every((v) => typeof v === 'number' && Number.isFinite(v)) && head[2] > head[0] && head[3] > head[1];
  const validPoint = Array.isArray(mouth) && mouth.length === 2 && mouth.every((v) => typeof v === 'number' && Number.isFinite(v));
  if (!validBox || !validPoint) throw new Error('拆层结果的布局不合法');
  return { head_box: [...head] as [number, number, number, number], mouth_point: [...mouth] as [number, number] };
}

/**
 * 校验 rigfit worker 出参并把部件贴图 + rig.json + template.json 组装成可写入的皮肤清单。
 * 纯函数：不读写磁盘，所有校验失败都抛 Error，由调用方把皮肤标失败。
 */
export function packageRigSkin(input: PackageRigSkinInput): PackagedRigSkin {
  const { worker, skinId, displayName } = input;
  if (!isRecord(worker) || worker.v !== 1) throw new Error('拆层服务响应版本不支持');
  if (!isRecord(worker.rig)) throw new Error('拆层结果缺少 rig');
  const files = decodeWorkerFiles(worker.files);
  const textures = validateTextureMap(worker.rig.textures, files, '部件');
  const expressions = validateExpressions(worker.rig.expressions, files);
  const layout = validateLayout(worker.layout);
  const { template, actions } = validateTemplate(worker.template);
  const pivots = isRecord(worker.rig.pivots) ? worker.rig.pivots : {};
  const face = isRecord(worker.rig.face) ? worker.rig.face : {};

  const rigJson = {
    id: skinId,
    display_name: displayName,
    template: 'template.json',
    textures,
    pivots,
    face,
    ...(Object.keys(expressions).length > 0 ? { expressions } : {}),
    source: { provider: 'fitting-room', kind: 'auto-parts' },
  };
  files.set('rig.json', Buffer.from(`${JSON.stringify(rigJson, null, 2)}\n`, 'utf8'));
  files.set('template.json', Buffer.from(`${JSON.stringify(template, null, 2)}\n`, 'utf8'));

  const partPngs = [...files.keys()]
    .filter((name) => PNG_NAME.test(name) && name !== 'idle_0.png' && name !== 'mini.png')
    .sort();
  const render: PetRigRenderDescriptor = {
    kind: 'rig',
    version: 1,
    rig: 'rig.json',
    template: 'template.json',
    files: ['rig.json', 'template.json', ...partPngs],
    expressions: Object.keys(expressions).sort(),
    actions,
    idle_step_ms: PET_RIG_IDLE_STEP_MS,
    action_steps_ms: Object.fromEntries(
      actions.filter((name) => name !== 'idle').map((name) => [name, PET_RIG_ACTION_STEPS_MS[name] ?? 140]),
    ),
  };

  const manifest: PetActionSkinManifest = {
    schema: 1,
    id: skinId,
    display_name: displayName,
    window: { ...PET_RIG_WINDOW },
    canvas: { ...PET_RIG_CANVAS, center_x: PET_RIG_CANVAS.w / 2, align: 'canvas' },
    scale: 1.0,
    anchor: { bottom_y: 300 },
    head_box: layout.head_box,
    mouth_point: layout.mouth_point,
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion: { ...buildMotion(), idle_step_ms: PET_RIG_IDLE_STEP_MS, action_step_ms: 110 },
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3', '#FFD1DC', '#B9E6FF'] },
    frames: { idle_0: 'idle_0.png' },
    idle_cycle: ['idle_0'],
    actions: {},
    action_steps_ms: {},
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: skinId, kind: 'pet-rig' },
    render,
  };
  return { manifest, files };
}
