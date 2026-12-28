import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';

type RigModel = {
  CANVAS: { w: number; h: number };
  DEG: number;
  clamp: (v: number, lo: number, hi: number) => number;
  smooth: (t: number) => number;
  isRigSkin: (skin: unknown) => boolean;
  matMul: (a: number[], b: number[]) => number[];
  around: (pivot: number[], rot: number, tx: number, ty: number, sx: number, sy: number) => number[];
  buildBones: (template: any, rig: any) => Map<string, { id: string; parent: string | null; pivot: number[] }>;
  sortParts: (template: any) => Array<{ id: string; z: number }>;
  emptyPose: (bones: Map<string, unknown>) => Record<string, any>;
  sampleKeys: (keys: number[][], t: number, loop: boolean, duration: number) => number;
  sampleClip: (template: any, bones: Map<string, unknown>, name: string, t: number) => Record<string, any>;
  blendPoses: (bones: Map<string, unknown>, a: Record<string, any>, b: Record<string, any>, w: number) => Record<string, any>;
  worldTransforms: (bones: Map<string, unknown>, pose: Record<string, any>) => Map<string, number[]>;
  eyeSpec: (rig: any, template: any, eye: string) => any;
  eyeTransform: (spec: any, gaze: { x: number; y: number }, blinkAmount: number) => { center: number[]; dx: number; dy: number; scaleY: number };
  expressionNames: (rig: any) => string[];
  normalizeExpression: (rig: any, name: string) => string;
  textureFile: (rig: any, expression: string, partId: string) => string | undefined;
  applyBreathing: (pose: Record<string, any>, nowMs: number) => void;
};

function loadModel(): RigModel {
  const source = readFileSync(join(ROOT, 'web', 'rig-model.js'), 'utf8');
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(source, sandbox, { filename: 'web/rig-model.js' });
  assert.ok(sandbox.FittingRoomRigModel, 'rig-model.js 应暴露 FittingRoomRigModel');
  return sandbox.FittingRoomRigModel as RigModel;
}

const model = loadModel();
const template = JSON.parse(readFileSync(join(ROOT, 'deploy', 'rigfit', 'rigfit', 'template.json'), 'utf8'));

function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function apply(matrix: number[], point: number[]): number[] {
  return [
    matrix[0]! * point[0]! + matrix[2]! * point[1]! + matrix[4]!,
    matrix[1]! * point[0]! + matrix[3]! * point[1]! + matrix[5]!,
  ];
}

test('rig model 判定皮肤类型并整理骨骼/部件顺序', () => {
  assert.equal(model.isRigSkin({ render: { kind: 'rig' } }), true);
  assert.equal(model.isRigSkin({ render: { kind: 'action-sheet' } }), false);
  assert.equal(model.isRigSkin({}), false);
  assert.equal(model.isRigSkin(null), false);

  const bones = model.buildBones(template, {
    pivots: { root: [240, 600], head: [238, 120] },
  });
  assert.deepEqual(plain(bones.get('root')), { id: 'root', parent: null, pivot: [240, 600] });
  assert.deepEqual(plain(bones.get('head')), { id: 'head', parent: 'torso', pivot: [238, 120] });
  // 没有 rig 关节坐标时回落到模板归一化坐标 * 画布尺寸。
  assert.deepEqual(plain(bones.get('torso')?.pivot), [240, 288]);

  const sorted = model.sortParts(template);
  const zs = sorted.map((part) => part.z);
  assert.deepEqual(zs, [...zs].sort((a, b) => a - b));
  assert.ok(sorted.some((part) => part.id === 'body'));
});

test('rig model 世界变换沿父子链累积', () => {
  const bones = model.buildBones(template, { pivots: { root: [240, 600], torso: [240, 288] } });
  const pose = model.emptyPose(bones);
  pose.root.x = 10;
  pose.root.y = -5;
  pose.torso.rot = 90;
  const world = model.worldTransforms(bones, pose);
  const root = world.get('root')!;
  assert.ok(root);
  assert.deepEqual(apply(root, [240, 600]).map((v) => Math.round(v * 1000) / 1000), [250, 595]);
  const torso = world.get('torso')!;
  assert.ok(torso);
  // 躯干绕自身 pivot 旋转 90°（顺时针，y 向下坐标系），pivot 本身保持不动。
  // 局部旋转后再叠加 root 的平移 (10,-5)。
  const moved = apply(torso, [240, 300]);
  assert.ok(Math.abs(moved[0]! - 238) < 1e-6, `x=${moved[0]}`);
  assert.ok(Math.abs(moved[1]! - 283) < 1e-6, `y=${moved[1]}`);
  // 子骨骼 skull/head 也继承 root+torso 的变换。
  const head = world.get('head')!;
  assert.ok(head);
  const headOrigin = apply(head, bones.get('head')!.pivot);
  assert.ok(Math.abs(headOrigin[0]! - 403.6) < 1e-6, `x=${headOrigin[0]}`);
  assert.ok(Math.abs(headOrigin[1]! - 283) < 1e-6, `y=${headOrigin[1]}`);
});

test('rig model clip 采样：平滑插值、循环取模、单次在结尾夹紧', () => {
  const keys = [[0, 0], [100, 10]];
  assert.equal(model.sampleKeys(keys, 0, true, 100), 0);
  assert.equal(model.sampleKeys(keys, 100, true, 100), 0, '循环 clip 在周期末尾回到起点');
  assert.equal(model.sampleKeys(keys, 50, true, 100), 5, 'smoothstep 中点仍是线性中点');
  assert.equal(model.sampleKeys(keys, 25, true, 100), model.smooth(0.25) * 10);
  assert.equal(model.sampleKeys(keys, 50, false, 100), 5);
  assert.equal(model.sampleKeys(keys, 260, false, 100), 10, '单次 clip 超过时长夹到末值');
  assert.equal(model.sampleKeys(keys, -40, false, 100), 0);
  assert.equal(model.sampleKeys([], 10, false, 100), 0);

  const bones = model.buildBones(template, {});
  const start = model.sampleClip(template, bones, 'idle', 0);
  const wrapped = model.sampleClip(template, bones, 'idle', template.actions.idle.duration);
  assert.deepEqual(plain(wrapped), plain(start));
  const jumpPeak = model.sampleClip(template, bones, 'jumping', 420);
  assert.equal(jumpPeak.root.y, -18);
  const jumpEnd = model.sampleClip(template, bones, 'jumping', 9999);
  assert.equal(jumpEnd.root.y, 0);
  assert.equal(Object.keys(jumpEnd).length, bones.size);
  assert.deepEqual(plain(model.sampleClip(template, bones, 'missing', 10)), plain(model.emptyPose(bones)));

  const blended = model.blendPoses(
    bones,
    { ...model.emptyPose(bones), root: { rot: 0, x: 0, y: 0, sx: 1, sy: 1 } },
    { ...model.emptyPose(bones), root: { rot: 10, x: 20, y: -4, sx: 2, sy: 0.5 } },
    0.25,
  );
  assert.deepEqual(plain(blended.root), { rot: 2.5, x: 5, y: -1, sx: 1.25, sy: 0.875 });
});

test('rig model 表情贴图覆盖与眼睛视线/眨眼', () => {
  const rig = {
    textures: { head: 'head.png', eye_l: 'eye_l.png', eye_r: 'eye_r.png' },
    face: template.face,
    expressions: {
      smile: { textures: { head: 'expr_smile_head.png' } },
      surprised: { textures: { eye_l: 'expr_surprised_eye_l.png', eye_r: 'expr_surprised_eye_r.png' } },
    },
  };
  assert.deepEqual(plain(model.expressionNames(rig)), ['smile', 'surprised']);
  assert.equal(model.normalizeExpression(rig, 'smile'), 'smile');
  assert.equal(model.normalizeExpression(rig, 'neutral'), 'neutral');
  assert.equal(model.normalizeExpression(rig, 'unknown'), 'neutral');
  assert.equal(model.textureFile(rig, 'neutral', 'head'), 'head.png');
  assert.equal(model.textureFile(rig, 'smile', 'head'), 'expr_smile_head.png');
  assert.equal(model.textureFile(rig, 'smile', 'eye_l'), 'eye_l.png', '未覆盖的部件回落到默认贴图');
  assert.equal(model.textureFile(rig, 'surprised', 'eye_r'), 'expr_surprised_eye_r.png');

  const spec = model.eyeSpec(rig, template, 'left');
  assert.deepEqual(spec, template.face.eye_left);
  const center = model.eyeTransform(spec, { x: 0, y: 0 }, 0);
  assert.deepEqual(plain(center), {
    center: [spec.center[0] * model.CANVAS.w, spec.center[1] * model.CANVAS.h],
    dx: 0,
    dy: 0,
    scaleY: 1,
  });
  const looking = model.eyeTransform(spec, { x: 5, y: -5 }, 0.5);
  assert.equal(looking.dx, spec.gaze_max[0], '视线位移夹紧到 [-1,1]');
  assert.equal(looking.dy, -spec.gaze_max[1]);
  assert.ok(Math.abs(looking.scaleY - (1 - (1 - spec.blink_scale) * 0.5)) < 1e-9);
  assert.equal(model.eyeTransform(undefined, { x: 1, y: 1 }, 1).scaleY, 1);
});

test('rig model 呼吸叠加随时间轻微起伏', () => {
  const bones = model.buildBones(template, {});
  const pose = model.sampleClip(template, bones, 'idle', 0);
  const before = JSON.parse(JSON.stringify(pose));
  model.applyBreathing(pose, 0);
  assert.deepEqual(plain(pose), plain(before), 't=0 时呼吸量为 0');
  model.applyBreathing(pose, 900);
  assert.ok(Math.abs((before.root.y - pose.root.y) - 0.75) < 1e-6);
  assert.ok(Math.abs((pose.torso.rot - before.torso.rot) - 0.24) < 1e-6);
  assert.ok(Math.abs((before.head.y - pose.head.y) - 0.35) < 1e-6);
});
