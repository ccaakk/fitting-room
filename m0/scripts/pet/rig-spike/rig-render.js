// 原型渲染与表情贴图：骨骼世界变换、部件绘制、每皮肤面部参数和表情覆盖。
// app.js 只保留接线（renderPet / setExpression / cycleExpression）。

const DEG = Math.PI / 180;
export const CANVAS = { w: 480, h: 640 };
export const DEFAULT_BONE_POSE = { rot: 0, x: 0, y: 0, sx: 1, sy: 1 };

/** 2D 仿射矩阵 [a,b,c,d,e,f]，列向量约定：x' = a*x + c*y + e，y' = b*x + d*y + f。 */
function mul(a, b) {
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
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;
  return [
    a, b, c, d,
    pivot[0] + tx - (a * pivot[0] + c * pivot[1]),
    pivot[1] + ty - (b * pivot[0] + d * pivot[1]),
  ];
}

function faceSpecs(state) {
  return state.face ?? state.template.face;
}

function eyeCenter(eyeSpec) {
  return [eyeSpec.center[0] * CANVAS.w, eyeSpec.center[1] * CANVAS.h];
}

/** 当前表情有对应贴图（head / eye_l / eye_r）时优先用它，否则回到皮肤默认贴图。 */
function partImage(state, partId) {
  if (state.expression !== 'neutral') {
    const override = state.expressionImages.get(state.expression)?.get(partId);
    if (override) return override;
  }
  return state.images.get(partId);
}

function worldTransforms(state, pose) {
  const world = new Map();
  for (const bone of state.bones.values()) {
    const pivot = bone.pivot;
    const bp = pose[bone.id] || DEFAULT_BONE_POSE;
    const local = around(pivot, bp.rot * DEG, bp.x, bp.y, bp.sx, bp.sy);
    world.set(bone.id, bone.parent ? mul(world.get(bone.parent), local) : local);
  }
  return world;
}

function drawShadow(ctx, pose) {
  const rootX = (pose.root.x || 0) + 0;
  const lift = Math.max(0, -(pose.root.y || 0));
  const rx = Math.max(26, 58 - lift * 0.9);
  const ry = Math.max(5, 11 - lift * 0.12);
  const alpha = Math.max(0.06, 0.2 - lift * 0.005);
  const cx = CANVAS.w / 2 + rootX;
  const cy = 612 + (pose.root.y || 0) * 0.12;
  const gradient = ctx.createRadialGradient(cx, cy, 2, cx, cy, rx);
  gradient.addColorStop(0, `rgba(10, 18, 30, ${alpha})`);
  gradient.addColorStop(1, 'rgba(10, 18, 30, 0)');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  ctx.translate(-cx, -cy);
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(cx, cy, rx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function renderPet(ctx, state, pose) {
  const world = worldTransforms(state, pose);
  const specs = faceSpecs(state);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, CANVAS.w, CANVAS.h);
  drawShadow(ctx, pose);

  for (const part of state.parts) {
    const image = partImage(state, part.id);
    if (!image) continue;
    let matrix = world.get(part.bone);
    if (part.eye) {
      const spec = part.eye === 'left' ? specs.eye_left : specs.eye_right;
      const center = eyeCenter(spec);
      const gx = spec.gaze_max[0] * state.gaze.x;
      const gy = spec.gaze_max[1] * state.gaze.y;
      const blinkScale = 1 - (1 - spec.blink_scale) * state.blink.amount;
      matrix = mul(matrix, around(center, 0, gx, gy, 1, blinkScale));
    }
    ctx.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5]);
    ctx.drawImage(image, 0, 0);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

export async function loadExpressionTextures(state, rig, rigUrl, loadImage) {
  state.expressionImages = new Map();
  for (const [name, spec] of Object.entries(rig.expressions ?? {})) {
    const entries = Object.entries(spec?.textures ?? {});
    const loaded = await Promise.all(entries.map(async ([partId, file]) => [partId, await loadImage(new URL(file, rigUrl))]));
    state.expressionImages.set(name, new Map(loaded));
  }
  return state.expressionImages;
}

export function setExpression(state, name) {
  const next = name === 'neutral' || state.availableExpressions.includes(name) ? name : 'neutral';
  state.expression = next;
  const el = document.getElementById('stat-expression');
  if (el) el.textContent = next;
  const btn = document.getElementById('btn-expression');
  if (btn) btn.textContent = `表情：${next}`;
  return state.expression === name;
}

export function cycleExpression(state) {
  const list = ['neutral', ...state.availableExpressions];
  const index = list.indexOf(state.expression);
  setExpression(state, list[(index + 1) % list.length]);
}

export function bindExpressionButton(state) {
  const button = document.getElementById('btn-expression');
  if (!button) return;
  if (state.availableExpressions.length > 0) {
    button.hidden = false;
    button.addEventListener('click', () => cycleExpression(state));
  } else {
    button.hidden = true;
  }
}

/** 只给截图/验收用的 URL 参数，正常打开不受影响。 */
export function applyDebugParams(state, now) {
  const q = new URLSearchParams(location.search);
  const stage = document.getElementById('stage');
  if (q.get('dark') === '1') stage.classList.add('dark');
  if (q.has('gaze')) {
    const [x, y] = (q.get('gaze') || '0,0').split(',').map(Number);
    state.gaze.tx = state.gaze.x = Math.max(-1, Math.min(1, Number.isFinite(x) ? x : 0));
    state.gaze.ty = state.gaze.y = Math.max(-1, Math.min(1, Number.isFinite(y) ? y : 0));
    state.debug.lockGaze = true;
  }
  if (q.has('blink')) state.debug.lockBlink = Math.max(0, Math.min(1, Number(q.get('blink'))));
  if (q.has('tilt')) {
    state.tilt.x = Number(q.get('tilt')) || 0;
    state.tilt.v = 0;
    state.debug.lockTilt = true;
  }
  if (q.has('root')) {
    const [x, y] = (q.get('root') || '0,0').split(',').map(Number);
    state.root.x = state.root.tx = Number.isFinite(x) ? x : 0;
    state.root.y = state.root.ty = Number.isFinite(y) ? y : 0;
  }
  if (q.has('clipAt')) state.debug.clipAt = Number(q.get('clipAt')) || 0;
  if (q.has('expression')) setExpression(state, q.get('expression') || 'neutral');
  if (q.has('action')) {
    const requested = q.get('action') || 'idle';
    const name = state.template.actions[requested] ? requested : 'idle';
    state.current = {
      name,
      start: now,
      once: !state.template.actions[name].loop || q.get('once') === '1',
    };
  }
}