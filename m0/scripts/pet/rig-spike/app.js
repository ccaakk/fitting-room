import {
  CANVAS,
  DEFAULT_BONE_POSE,
  renderPet,
  loadExpressionTextures,
  setExpression,
  cycleExpression,
  bindExpressionButton,
  applyDebugParams,
} from './rig-render.js';

const STAGE = document.getElementById('stage');
const CANVAS_EL = document.getElementById('pet');
const ctx = CANVAS_EL.getContext('2d');
ctx.imageSmoothingEnabled = true;
ctx.imageSmoothingQuality = 'high';

const hudEl = document.getElementById('hud');
const statAction = document.getElementById('stat-action');
const statGaze = document.getElementById('stat-gaze');
const statDrag = document.getElementById('stat-drag');
const statFps = document.getElementById('stat-fps');
const statSkin = document.getElementById('stat-skin');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => t * t * (3 - 2 * t);

const state = {
  template: null,
  rig: null,
  face: null,
  expression: 'neutral',
  availableExpressions: [],
  expressionImages: new Map(),
  bones: new Map(),
  parts: [],
  images: new Map(),
  current: null,
  blend: null,
  gaze: { x: 0, y: 0, tx: 0, ty: 0 },
  blink: { next: 0, start: -1, isSecond: false, willDouble: false, secondArmedAt: 0, amount: 0 },
  tilt: { x: 0, v: 0 },
  springs: {
    head: { x: 0, v: 0 },
    armL: { x: 0, v: 0 },
    armR: { x: 0, v: 0 },
    skirt: { x: 0, v: 0 },
    skirtHem: { x: 0, v: 0 },
  },
  root: { x: 0, y: 0, tx: 0, ty: 0 },
  drag: { active: false, moved: false, pointerId: null, startX: 0, startY: 0, lastX: 0, lastY: 0, lastT: 0, vx: 0, rootX0: 0, rootY0: 0 },
  land: { start: -1 },
  fps: 60,
  lastHudUpdate: 0,
  debug: { lockBlink: null, lockGaze: false, lockTilt: false, clipAt: null },
};

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`读取 ${url} 失败：${response.status}`);
  return response.json();
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`图片加载失败：${url}`));
    image.src = url;
  });
}

function emptyPose() {
  const pose = {};
  for (const id of state.bones.keys()) pose[id] = { ...DEFAULT_BONE_POSE };
  return pose;
}

function sampleKeys(keys, t, loop, duration) {
  if (!keys || keys.length === 0) return 0;
  if (loop) t = ((t % duration) + duration) % duration;
  else t = clamp(t, 0, duration);
  if (t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];
  for (let i = 0; i < keys.length - 1; i += 1) {
    const [t0, v0] = keys[i];
    const [t1, v1] = keys[i + 1];
    if (t >= t0 && t <= t1) {
      if (t1 === t0) return v1;
      return v0 + (v1 - v0) * smooth((t - t0) / (t1 - t0));
    }
  }
  return last[1];
}

function sampleClip(name, t) {
  const clip = state.template.actions[name];
  const pose = emptyPose();
  if (!clip) return pose;
  for (const [boneId, tracks] of Object.entries(clip.tracks || {})) {
    const target = pose[boneId];
    if (!target) continue;
    for (const [prop, keys] of Object.entries(tracks)) {
      if (prop in target) target[prop] = sampleKeys(keys, t, clip.loop, clip.duration);
    }
  }
  return pose;
}

function blendPoses(a, b, w) {
  const pose = {};
  for (const id of state.bones.keys()) {
    const pa = a[id] || DEFAULT_BONE_POSE;
    const pb = b[id] || DEFAULT_BONE_POSE;
    pose[id] = {
      rot: lerp(pa.rot, pb.rot, w),
      x: lerp(pa.x, pb.x, w),
      y: lerp(pa.y, pb.y, w),
      sx: lerp(pa.sx, pb.sx, w),
      sy: lerp(pa.sy, pb.sy, w),
    };
  }
  return pose;
}

function playClip(name, options = {}) {
  const actionName = state.template.actions[name] ? name : 'idle';
  const now = performance.now();
  if (state.current) {
    state.blend = {
      fromName: state.current.name,
      fromStart: state.current.start,
      start: now,
      duration: options.blend ?? 240,
    };
  }
  state.current = { name: actionName, start: now, once: !state.template.actions[actionName].loop || !!options.once };
  if (hudEl) hudEl.textContent = `动作 ${actionName}`;
}

function currentPose(now) {
  const cur = state.current;
  const local = state.debug.clipAt != null ? state.debug.clipAt : now - cur.start;
  const target = sampleClip(cur.name, local);
  if (!state.blend) return target;
  const b = state.blend;
  const u = clamp((now - b.start) / b.duration, 0, 1);
  if (u >= 1) {
    state.blend = null;
    return target;
  }
  const from = sampleClip(b.fromName, now - b.fromStart);
  return blendPoses(from, target, smooth(u));
}

function setGazeTargetFromClient(clientX, clientY) {
  const rect = CANVAS_EL.getBoundingClientRect();
  const x = (clientX - rect.left) * (CANVAS.w / rect.width);
  const y = (clientY - rect.top) * (CANVAS.h / rect.height);
  state.gaze.tx = clamp((x - CANVAS.w / 2) / 180, -1, 1);
  state.gaze.ty = clamp((y - 130) / 220, -1, 1);
}

function toCanvasPoint(event) {
  const rect = CANVAS_EL.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * (CANVAS.w / rect.width),
    y: (event.clientY - rect.top) * (CANVAS.h / rect.height),
  };
}

function updateBlink(now) {
  const b = state.blink;
  if (b.start < 0) {
    if (b.secondArmedAt && now >= b.secondArmedAt) {
      b.secondArmedAt = 0;
      b.start = now;
      b.isSecond = true;
    } else if (now >= b.next) {
      b.start = now;
      b.isSecond = false;
      b.willDouble = Math.random() < 0.2;
    } else {
      b.amount = 0;
      return;
    }
  }
  const t = now - b.start;
  if (t < 55) b.amount = smooth(t / 55);
  else if (t < 85) b.amount = 1;
  else if (t < 175) b.amount = 1 - smooth((t - 85) / 90);
  else {
    b.amount = 0;
    b.start = -1;
    if (b.willDouble && !b.isSecond) {
      b.secondArmedAt = now + 90 + Math.random() * 60;
      b.willDouble = false;
    } else {
      b.next = now + 2500 + Math.random() * 4000;
    }
  }
}

function updateTilt(dt) {
  const dragging = state.drag.active && state.drag.moved;
  const target = dragging ? clamp(-state.drag.vx * 0.032, -12, 12) : 0;
  const stiffness = dragging ? 60 : 70;
  const damping = dragging ? 8 : 7;
  state.tilt.v += (target - state.tilt.x) * stiffness * dt;
  state.tilt.v *= Math.exp(-damping * dt);
  state.tilt.x += state.tilt.v * dt;
  state.tilt.x = clamp(state.tilt.x, -16, 16);
}

function springTo(spring, target, stiffness, damping, dt) {
  spring.v += (target - spring.x) * stiffness * dt;
  spring.v *= Math.exp(-damping * dt);
  spring.x += spring.v * dt;
  spring.x = clamp(spring.x, -22, 22);
}

function updateSprings(dt) {
  const tilt = state.tilt.x;
  const vx = state.drag.active ? state.drag.vx : 0;
  springTo(state.springs.head, clamp(-tilt * 0.55, -7, 7), 90, 11, dt);
  const armTarget = clamp(tilt * 0.95 + vx * 0.02, -18, 18);
  springTo(state.springs.armL, armTarget, 55, 6.5, dt);
  springTo(state.springs.armR, armTarget, 55, 6.5, dt);
  if (hasSkirt()) {
    // 裙摆比手臂更软：拖拽时摆向滞后方向，松手后自己荡两下回正。
    const skirtTarget = clamp(-tilt * 1.2 + vx * 0.03, -16, 16);
    springTo(state.springs.skirt, skirtTarget, 34, 4.6, dt);
    if (hasSkirtHem()) {
      // 下摆比裙身更软、更晚回正，整片裙摆动起来有轻微甩尾。
      const hemTarget = clamp(-tilt * 1.55 + vx * 0.04, -8, 8);
      springTo(state.springs.skirtHem, hemTarget, 22, 3.2, dt);
    }
  }
}

function hasSkirt() {
  return state.parts.some((part) => part.id === 'skirt') && state.images.has('skirt');
}

function hasSkirtHem() {
  return hasSkirt() && state.parts.some((part) => part.id === 'skirt_hem') && state.images.has('skirt_hem');
}

function updateRoot(dt) {
  const k = 1 - Math.exp(-dt * 18);
  state.root.x += (state.root.tx - state.root.x) * k;
  state.root.y += (state.root.ty - state.root.y) * k;
}

function applyOverlays(pose, now, dt) {
  // 呼吸：所有动作上都叠加，不跟动作二选一。
  const breath = Math.sin((now / 1000) * (Math.PI * 2) / 3.6);
  pose.root.y -= 0.75 * breath;
  pose.torso.rot += 0.24 * breath;
  pose.head.y -= 0.35 * breath;

  // 视线：眼睛+头+身体一起轻微跟随鼠标。
  const gx = state.gaze.x;
  const gy = state.gaze.y;
  pose.head.rot += gx * 2.6 + gy * 0.8;
  pose.torso.rot += gx * 0.7;
  pose.head.x += gx * 1.0;
  pose.head.y += gy * 0.6;

  // 物理滞后与拖拽惯性。
  pose.head.rot += state.springs.head.x;
  pose.root.rot += state.tilt.x;
  pose.root.x += state.root.x;
  pose.root.y += state.root.y;
  pose.arm_l_upper.rot += state.springs.armL.x;
  pose.arm_r_upper.rot += state.springs.armR.x;
  if (hasSkirt()) pose.skirt.rot += state.springs.skirt.x;
  if (hasSkirtHem()) pose.skirt_hem.rot += state.springs.skirtHem.x;

  // 松手落地的小回弹/压扁。
  if (state.land.start > 0) {
    const u = (now - state.land.start) / 520;
    if (u >= 1) {
      state.land.start = -1;
    } else {
      const squash = Math.sin(u * Math.PI) * (1 - u * 0.4);
      pose.root.sy *= 1 - 0.075 * squash;
      pose.root.sx *= 1 + 0.05 * squash;
      pose.root.y += 3 * squash;
    }
  }
}

function updateHud(now) {
  if (now - state.lastHudUpdate < 160) return;
  state.lastHudUpdate = now;
  const action = state.current?.name ?? '-';
  const gx = state.gaze.x;
  const gy = state.gaze.y;
  const gazeLabel = Math.abs(gx) < 0.06
    ? `居中${gy > 0.4 ? '·下' : gy < -0.4 ? '·上' : ''}`
    : `${gx > 0 ? '右' : '左'}${Math.abs(gx) > 0.15 ? Math.round(Math.abs(gx) * 100) : ''}${gy > 0.4 ? '·下' : gy < -0.4 ? '·上' : ''}`;
  statAction.textContent = action;
  statGaze.textContent = gazeLabel;
  statDrag.textContent = state.drag.active ? (state.drag.moved ? '拖拽中' : '按住') : '否';
  statFps.textContent = `${Math.round(state.fps)} fps`;
  hudEl.textContent = `${state.skinEntry?.id ?? ''} · ${action}${state.drag.active && state.drag.moved ? ' · 拖拽' : ''}`;
}

let lastFrame = performance.now();
function frame(now) {
  const dtRaw = now - lastFrame;
  const dt = Math.min(0.05, Math.max(0.001, dtRaw / 1000));
  lastFrame = now;
  state.fps = state.fps * 0.9 + (1000 / Math.max(1, dtRaw)) * 0.1;

  const cur = state.current;
  if (!cur) {
    requestAnimationFrame(frame);
    return;
  }
  if (state.debug.clipAt == null && cur.once && now - cur.start >= state.template.actions[cur.name].duration + 40 && cur.name !== 'idle') {
    playClip('idle', { blend: 280 });
  }

  if (!state.debug.lockGaze) {
    const gazeK = 1 - Math.exp(-dt * 8);
    state.gaze.x += (state.gaze.tx - state.gaze.x) * gazeK;
    state.gaze.y += (state.gaze.ty - state.gaze.y) * gazeK;
  }

  if (state.debug.lockBlink != null) state.blink.amount = state.debug.lockBlink;
  else updateBlink(now);
  if (state.drag.active && state.drag.moved) state.drag.vx *= Math.exp(-dt * 9);
  if (!state.debug.lockTilt) {
    updateTilt(dt);
    updateSprings(dt);
    updateRoot(dt);
  }

  const pose = currentPose(now);
  applyOverlays(pose, now, dt);
  renderPet(ctx, state, pose);
  updateHud(now);
  requestAnimationFrame(frame);
}

function onPointerDown(event) {
  if (event.button !== 0) return;
  const p = toCanvasPoint(event);
  state.drag.active = true;
  state.drag.moved = false;
  state.drag.pointerId = event.pointerId;
  state.drag.startX = p.x;
  state.drag.startY = p.y;
  state.drag.lastX = p.x;
  state.drag.lastY = p.y;
  state.drag.lastT = performance.now();
  state.drag.vx = 0;
  state.drag.rootX0 = state.root.tx;
  state.drag.rootY0 = state.root.ty;
  CANVAS_EL.setPointerCapture?.(event.pointerId);
}

function onPointerMove(event) {
  setGazeTargetFromClient(event.clientX, event.clientY);
  if (!state.drag.active || event.pointerId !== state.drag.pointerId) return;
  const p = toCanvasPoint(event);
  const dx = p.x - state.drag.startX;
  const dy = p.y - state.drag.startY;
  if (!state.drag.moved && Math.hypot(dx, dy) > 7) {
    state.drag.moved = true;
    STAGE.classList.add('dragging');
  }
  if (!state.drag.moved) return;
  const now = performance.now();
  const dt = Math.max(1, now - state.drag.lastT);
  const vx = ((p.x - state.drag.lastX) / dt) * 1000;
  state.drag.vx = state.drag.vx * 0.45 + vx * 0.55;
  state.drag.lastX = p.x;
  state.drag.lastY = p.y;
  state.drag.lastT = now;
  state.root.tx = clamp(state.drag.rootX0 + dx, -70, 70);
  state.root.ty = clamp(state.drag.rootY0 + dy, -32, 24);
}

function onPointerUp(event) {
  if (!state.drag.active || event.pointerId !== state.drag.pointerId) return;
  const wasDrag = state.drag.moved;
  const vx = state.drag.vx;
  const p = toCanvasPoint(event);
  state.drag.active = false;
  state.drag.moved = false;
  state.drag.pointerId = null;
  STAGE.classList.remove('dragging');

  if (wasDrag) {
    state.land.start = performance.now();
    const impulse = clamp(vx * 0.045, -220, 220);
    state.springs.armL.v += impulse;
    state.springs.armR.v += impulse;
    state.springs.head.v += impulse * 0.35;
    if (hasSkirt()) {
      state.springs.skirt.v += impulse * 0.35;
      if (hasSkirtHem()) state.springs.skirtHem.v += impulse * 0.5;
    }
  } else {
    // 点头顶部位挥手，点别处做一次点头反应。
    const onHead = p.x > 145 && p.x < 335 && p.y > 20 && p.y < 205;
    playClip(onHead ? 'waving' : 'click');
  }
}

function onPointerCancel() {
  if (!state.drag.active) return;
  state.drag.active = false;
  state.drag.moved = false;
  state.drag.pointerId = null;
  STAGE.classList.remove('dragging');
}

function resetPet() {
  state.root.tx = 0;
  state.root.ty = 0;
  state.root.x = 0;
  state.root.y = 0;
  state.tilt.x = 0;
  state.tilt.v = 0;
  for (const spring of Object.values(state.springs)) {
    spring.x = 0;
    spring.v = 0;
  }
  state.land.start = -1;
  state.drag.active = false;
  state.drag.moved = false;
  STAGE.classList.remove('dragging');
  playClip('idle', { blend: 220 });
}

function bindUi() {
  document.getElementById('btn-idle').addEventListener('click', () => playClip('idle', { blend: 220 }));
  document.getElementById('btn-wave').addEventListener('click', () => playClip('waving'));
  document.getElementById('btn-jump').addEventListener('click', () => playClip('jumping'));
  document.getElementById('btn-light').addEventListener('click', () => STAGE.classList.remove('dark'));
  document.getElementById('btn-dark').addEventListener('click', () => STAGE.classList.add('dark'));
  document.getElementById('btn-reset').addEventListener('click', resetPet);
  bindExpressionButton(state);
  CANVAS_EL.addEventListener('pointerdown', onPointerDown);
  CANVAS_EL.addEventListener('pointermove', onPointerMove);
  CANVAS_EL.addEventListener('pointerup', onPointerUp);
  CANVAS_EL.addEventListener('pointercancel', onPointerCancel);
  document.documentElement.addEventListener('mouseleave', () => {
    state.gaze.tx = 0;
    state.gaze.ty = 0;
  });
}

async function boot() {
  try {
    const skins = await fetchJson(new URL('./assets/skins.json', location.href));
    const requested = new URLSearchParams(location.search).get('skin');
    const entry = skins.skins.find((item) => item.id === requested)
      ?? skins.skins.find((item) => item.id === skins.default)
      ?? skins.skins[0];
    if (!entry) throw new Error('skins.json 里没有可用皮肤');
    const rigUrl = new URL(`./assets/${entry.rig}`, location.href);
    const rig = await fetchJson(rigUrl);
    const template = await fetchJson(new URL(rig.template, location.href));
    state.rig = rig;
    state.template = template;
    state.face = rig.face ?? template.face;
    state.skinEntry = entry;
    state.expression = 'neutral';
    state.availableExpressions = Object.keys(rig.expressions ?? {});

    for (const bone of template.bones) {
      const pivot = rig.pivots?.[bone.id] ?? [bone.at[0] * template.canvas.w, bone.at[1] * template.canvas.h];
      state.bones.set(bone.id, { ...bone, pivot });
    }

    const images = await Promise.all(
      Object.entries(rig.textures).map(async ([id, file]) => [
        id,
        await loadImage(new URL(file, rigUrl)),
      ]),
    );
    state.images = new Map(images);
    await loadExpressionTextures(state, rig, rigUrl, loadImage);
    state.parts = [...template.parts].sort((a, b) => a.z - b.z);
    statSkin.textContent = entry.name;
    document.title = `${entry.name} · 桌宠 2.5D 原型`;

    bindUi();
    const now = performance.now();
    state.blink.next = now + 2400 + Math.random() * 1400;
    state.current = { name: 'idle', start: now, once: false };
    applyDebugParams(state, now);
    hudEl.textContent = state.current.name;
    requestAnimationFrame(frame);
  } catch (error) {
    hudEl.textContent = '加载失败';
    console.error(error);
    document.getElementById('stat-action').textContent = String(error?.message || error);
  }
}

window.petSpike = {
  getState: () => ({
    action: state.current?.name,
    gaze: { ...state.gaze },
    tilt: state.tilt.x,
    root: { ...state.root },
    drag: { active: state.drag.active, moved: state.drag.moved, vx: state.drag.vx },
    blink: state.blink.amount,
    springs: {
      head: state.springs.head.x,
      armL: state.springs.armL.x,
      armR: state.springs.armR.x,
      skirt: state.springs.skirt.x,
      skirtHem: state.springs.skirtHem.x,
    },
    skin: state.skinEntry?.id,
    expression: state.expression,
    availableExpressions: [...state.availableExpressions],
    ready: Boolean(state.current),
    hasSkirt: hasSkirt(),
    hasSkirtHem: hasSkirtHem(),
    fps: state.fps,
  }),
  playClip,
  resetPet,
  setExpression: (name) => setExpression(state, name),
  cycleExpression: () => cycleExpression(state),
  setGaze(x, y) {
    state.gaze.tx = state.gaze.x = clamp(x, -1, 1);
    state.gaze.ty = state.gaze.y = clamp(y, -1, 1);
  },
  blinkNow() {
    state.blink.start = performance.now();
    state.blink.isSecond = false;
    state.blink.willDouble = false;
  },
};

boot();