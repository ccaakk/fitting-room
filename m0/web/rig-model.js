/*
 * 2.5D 桌宠骨骼纯逻辑：骨骼世界变换、动作 clip 采样/混合、表情贴图映射。
 * 经典脚本命名空间（同 layer-plan.js），不访问 DOM，浏览器与 Node 测试共用。
 */
(function attachRigModel(root) {
  'use strict';

  var CANVAS = { w: 480, h: 640 };
  var DEG = Math.PI / 180;
  var DEFAULT_BONE_POSE = { rot: 0, x: 0, y: 0, sx: 1, sy: 1 };

  function clamp(value, lo, hi) {
    return Math.max(lo, Math.min(hi, value));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function smooth(t) {
    return t * t * (3 - 2 * t);
  }

  function isRigSkin(skin) {
    return Boolean(skin && skin.render && skin.render.kind === 'rig');
  }

  /** 2D 仿射矩阵 [a,b,c,d,e,f]，列向量约定：x' = a*x + c*y + e，y' = b*x + d*y + f。 */
  function matMul(a, b) {
    return [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5],
    ];
  }

  /** 绕静止坐标里的 pivot 旋转/缩放，再平移 (tx,ty)。 */
  function around(pivot, rot, tx, ty, sx, sy) {
    var cos = Math.cos(rot);
    var sin = Math.sin(rot);
    var a = cos * sx;
    var b = sin * sx;
    var c = -sin * sy;
    var d = cos * sy;
    return [
      a, b, c, d,
      pivot[0] + tx - (a * pivot[0] + c * pivot[1]),
      pivot[1] + ty - (b * pivot[0] + d * pivot[1]),
    ];
  }

  /** 模板骨骼 + rig 关节坐标 → Map<boneId, { id, parent, pivot }>。 */
  function buildBones(template, rig) {
    var bones = new Map();
    var canvas = (template && template.canvas) || CANVAS;
    var list = (template && template.bones) || [];
    for (var i = 0; i < list.length; i += 1) {
      var bone = list[i];
      var pivot = (rig && rig.pivots && rig.pivots[bone.id]) || [bone.at[0] * canvas.w, bone.at[1] * canvas.h];
      bones.set(bone.id, { id: bone.id, parent: bone.parent || null, pivot: pivot });
    }
    return bones;
  }

  function sortParts(template) {
    return ((template && template.parts) || []).slice().sort(function (a, b) {
      return a.z - b.z;
    });
  }

  function emptyPose(bones) {
    var pose = {};
    bones.forEach(function (_bone, id) {
      pose[id] = { rot: DEFAULT_BONE_POSE.rot, x: DEFAULT_BONE_POSE.x, y: DEFAULT_BONE_POSE.y, sx: DEFAULT_BONE_POSE.sx, sy: DEFAULT_BONE_POSE.sy };
    });
    return pose;
  }

  function sampleKeys(keys, t, loop, duration) {
    if (!keys || keys.length === 0) return 0;
    if (loop) t = ((t % duration) + duration) % duration;
    else t = clamp(t, 0, duration);
    if (t <= keys[0][0]) return keys[0][1];
    var last = keys[keys.length - 1];
    if (t >= last[0]) return last[1];
    for (var i = 0; i < keys.length - 1; i += 1) {
      var t0 = keys[i][0];
      var v0 = keys[i][1];
      var t1 = keys[i + 1][0];
      var v1 = keys[i + 1][1];
      if (t >= t0 && t <= t1) {
        if (t1 === t0) return v1;
        return v0 + (v1 - v0) * smooth((t - t0) / (t1 - t0));
      }
    }
    return last[1];
  }

  function sampleClip(template, bones, name, t) {
    var pose = emptyPose(bones);
    var clip = template && template.actions && template.actions[name];
    if (!clip) return pose;
    var tracks = clip.tracks || {};
    for (var boneId in tracks) {
      if (!Object.prototype.hasOwnProperty.call(tracks, boneId)) continue;
      var target = pose[boneId];
      if (!target) continue;
      var boneTracks = tracks[boneId] || {};
      for (var prop in boneTracks) {
        if (!Object.prototype.hasOwnProperty.call(boneTracks, prop)) continue;
        if (prop in target) target[prop] = sampleKeys(boneTracks[prop], t, clip.loop, clip.duration);
      }
    }
    return pose;
  }

  function blendPoses(bones, a, b, w) {
    var pose = {};
    bones.forEach(function (_bone, id) {
      var pa = (a && a[id]) || DEFAULT_BONE_POSE;
      var pb = (b && b[id]) || DEFAULT_BONE_POSE;
      pose[id] = {
        rot: lerp(pa.rot, pb.rot, w),
        x: lerp(pa.x, pb.x, w),
        y: lerp(pa.y, pb.y, w),
        sx: lerp(pa.sx, pb.sx, w),
        sy: lerp(pa.sy, pb.sy, w),
      };
    });
    return pose;
  }

  function worldTransforms(bones, pose) {
    var world = new Map();
    bones.forEach(function (bone, id) {
      var pivot = bone.pivot;
      var bp = (pose && pose[id]) || DEFAULT_BONE_POSE;
      var local = around(pivot, bp.rot * DEG, bp.x, bp.y, bp.sx, bp.sy);
      world.set(id, bone.parent && world.has(bone.parent) ? matMul(world.get(bone.parent), local) : local);
    });
    return world;
  }

  function faceSpecs(rig, template) {
    return (rig && rig.face) || (template && template.face) || {};
  }

  function eyeSpec(rig, template, eye) {
    var specs = faceSpecs(rig, template);
    return eye === 'left' ? specs.eye_left : specs.eye_right;
  }

  /** 眼睛贴图的视线位移与眨眼纵向缩放；spec 来自 rig.face / template.face。 */
  function eyeTransform(spec, gaze, blinkAmount) {
    if (!spec || !spec.center) return { center: [CANVAS.w / 2, CANVAS.h / 2], dx: 0, dy: 0, scaleY: 1 };
    var gazeMax = spec.gaze_max || [0, 0];
    var gx = gaze ? clamp(gaze.x || 0, -1, 1) : 0;
    var gy = gaze ? clamp(gaze.y || 0, -1, 1) : 0;
    var blink = clamp(blinkAmount || 0, 0, 1);
    return {
      center: [spec.center[0] * CANVAS.w, spec.center[1] * CANVAS.h],
      dx: gazeMax[0] * gx,
      dy: gazeMax[1] * gy,
      scaleY: 1 - (1 - (spec.blink_scale == null ? 0.1 : spec.blink_scale)) * blink,
    };
  }

  function expressionNames(rig) {
    return Object.keys((rig && rig.expressions) || {});
  }

  function normalizeExpression(rig, name) {
    return name === 'neutral' || expressionNames(rig).indexOf(name) >= 0 ? name : 'neutral';
  }

  /** 当前表情下有覆盖贴图就用覆盖贴图，否则回到 rig.textures 的默认部件。 */
  function textureFile(rig, expression, partId) {
    if (expression && expression !== 'neutral' && rig && rig.expressions && rig.expressions[expression]) {
      var override = rig.expressions[expression].textures || {};
      if (override[partId]) return override[partId];
    }
    return rig && rig.textures ? rig.textures[partId] : undefined;
  }

  /** 呼吸叠加：所有动作上都加一点轻微起伏。 */
  function applyBreathing(pose, nowMs) {
    var breath = Math.sin((nowMs / 1000) * (Math.PI * 2) / 3.6);
    if (pose.root) pose.root.y -= 0.75 * breath;
    if (pose.torso) pose.torso.rot += 0.24 * breath;
    if (pose.head) pose.head.y -= 0.35 * breath;
  }

  root.FittingRoomRigModel = {
    CANVAS: CANVAS,
    DEFAULT_BONE_POSE: DEFAULT_BONE_POSE,
    DEG: DEG,
    clamp: clamp,
    lerp: lerp,
    smooth: smooth,
    isRigSkin: isRigSkin,
    matMul: matMul,
    around: around,
    buildBones: buildBones,
    sortParts: sortParts,
    emptyPose: emptyPose,
    sampleKeys: sampleKeys,
    sampleClip: sampleClip,
    blendPoses: blendPoses,
    worldTransforms: worldTransforms,
    faceSpecs: faceSpecs,
    eyeSpec: eyeSpec,
    eyeTransform: eyeTransform,
    expressionNames: expressionNames,
    normalizeExpression: normalizeExpression,
    textureFile: textureFile,
    applyBreathing: applyBreathing,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
