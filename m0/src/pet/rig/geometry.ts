// 2.5D 视觉几何锚点：类型与兜底归一化（输出直接交给 rigfit worker 的 geometry 字段）。
export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function numberInRange(value: unknown, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function point(value: unknown, fallback: [number, number]): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return fallback;
  const x = Number(value[0]);
  const y = Number(value[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return fallback;
  return [clamp01(x), clamp01(y)];
}

function box(value: unknown, fallback: { left: number; top: number; right: number; bottom: number }) {
  const r = asRecord(value);
  if (!r) return fallback;
  const left = clamp01(numberInRange(r.left, fallback.left));
  const top = clamp01(numberInRange(r.top, fallback.top));
  const right = clamp01(numberInRange(r.right, fallback.right));
  const bottom = clamp01(numberInRange(r.bottom, fallback.bottom));
  if (right - left < 0.02 || bottom - top < 0.02) return fallback;
  return { left, top, right, bottom };
}

function eye(value: unknown, fallback: { x: number; y: number; r: number }) {
  const r = asRecord(value);
  if (!r) return fallback;
  return {
    x: clamp01(numberInRange(r.x, fallback.x)),
    y: clamp01(numberInRange(r.y, fallback.y)),
    r: Math.max(0.004, Math.min(0.08, numberInRange(r.r, fallback.r))),
  };
}

export type Box = { left: number; top: number; right: number; bottom: number };

export interface Geometry {
  garmentType: 'dress' | 'skirt' | 'pants' | 'shorts' | 'unknown';
  bodyBox: Box;
  headBox: Box;
  faceBox: Box;
  legsBox: Box;
  eyeLeft: { x: number; y: number; r: number };
  eyeRight: { x: number; y: number; r: number };
  neck: [number, number];
  shoulderL: [number, number];
  shoulderR: [number, number];
  elbowL: [number, number];
  elbowR: [number, number];
  wristL: [number, number];
  wristR: [number, number];
  hipL: [number, number];
  hipR: [number, number];
  waist: [number, number];
  hemL: [number, number];
  hemR: [number, number];
  _fallbacks: string[];
}

/** 补齐视觉模型漏掉/写坏的字段：能用 bodyBox/faceBox 比例兜底的就兜底，并记进 _fallbacks 供报告统计。 */
export function normalizeGeometry(raw: unknown): Geometry {
  const r = asRecord(raw);
  if (!r) throw new Error('几何输出不是 JSON 对象');
  const rawBody = asRecord(r.bodyBox);
  if (!rawBody) throw new Error('几何输出缺少 bodyBox');
  const fallbacks: string[] = [];
  const fallback = <T>(key: string, value: T): T => {
    fallbacks.push(key);
    return value;
  };
  const bodyBox = box(r.bodyBox, { left: 0.2, top: 0.03, right: 0.8, bottom: 0.97 });
  const bw = bodyBox.right - bodyBox.left;
  const bh = bodyBox.bottom - bodyBox.top;
  const cx = (bodyBox.left + bodyBox.right) / 2;
  const headFallback = {
    left: bodyBox.left + bw * 0.28,
    top: bodyBox.top,
    right: bodyBox.right - bw * 0.28,
    bottom: bodyBox.top + bh * 0.22,
  };
  const headBox = r.headBox ? box(r.headBox, headFallback) : fallback('headBox', headFallback);
  const hw = headBox.right - headBox.left;
  const hh = headBox.bottom - headBox.top;
  const faceFallback = {
    left: cx - hw * 0.32,
    top: headBox.top + hh * 0.2,
    right: cx + hw * 0.32,
    bottom: headBox.bottom - hh * 0.08,
  };
  const faceBox = r.faceBox ? box(r.faceBox, faceFallback) : fallback('faceBox', faceFallback);
  const fw = faceBox.right - faceBox.left;
  const fh = faceBox.bottom - faceBox.top;
  const fcx = (faceBox.left + faceBox.right) / 2;
  const eyeY = faceBox.top + fh * 0.38;
  const eyeFallback = { l: { x: fcx - fw * 0.2, y: eyeY, r: fw * 0.09 }, r: { x: fcx + fw * 0.2, y: eyeY, r: fw * 0.09 } };
  const eyeLeft = r.eyeLeft ? eye(r.eyeLeft, eyeFallback.l) : fallback('eyeLeft', eyeFallback.l);
  const eyeRight = r.eyeRight ? eye(r.eyeRight, eyeFallback.r) : fallback('eyeRight', eyeFallback.r);
  const legsFallback = {
    left: cx - bw * 0.25,
    top: bodyBox.top + bh * 0.7,
    right: cx + bw * 0.25,
    bottom: bodyBox.bottom,
  };
  const legsBox = r.legsBox ? box(r.legsBox, legsFallback) : fallback('legsBox', legsFallback);
  const shoulderY = bodyBox.top + bh * 0.24;
  const elbowY = bodyBox.top + bh * 0.38;
  const wristY = bodyBox.top + bh * 0.52;
  const armLx = bodyBox.left + bw * 0.08;
  const armRx = bodyBox.right - bw * 0.08;
  const anchor = (key: string, value: unknown, fb: [number, number]): [number, number] => {
    if (Array.isArray(value) && value.length >= 2) {
      const pt = point(value, fb);
      if (Math.abs(pt[0] - fb[0]) < 0.005 && Math.abs(pt[1] - fb[1]) < 0.005 && value[0] === undefined) {
        return fallback(key, fb);
      }
      return pt;
    }
    return fallback(key, fb);
  };
  const rawGarment = typeof r.garmentType === 'string' ? r.garmentType.toLowerCase() : '';
  const garmentType = (['dress', 'skirt', 'pants', 'shorts'].includes(rawGarment) ? rawGarment : 'unknown') as Geometry['garmentType'];
  if (garmentType === 'unknown') fallbacks.push('garmentType');
  return {
    garmentType,
    bodyBox,
    headBox,
    faceBox,
    legsBox,
    eyeLeft,
    eyeRight,
    neck: anchor('neck', r.neck, [fcx, faceBox.bottom + (headBox.bottom - faceBox.bottom) * 0.7]),
    shoulderL: anchor('shoulderL', r.shoulderL, [bodyBox.left + bw * 0.24, shoulderY]),
    shoulderR: anchor('shoulderR', r.shoulderR, [bodyBox.right - bw * 0.24, shoulderY]),
    elbowL: anchor('elbowL', r.elbowL, [armLx, elbowY]),
    elbowR: anchor('elbowR', r.elbowR, [armRx, elbowY]),
    wristL: anchor('wristL', r.wristL, [armLx, wristY]),
    wristR: anchor('wristR', r.wristR, [armRx, wristY]),
    hipL: anchor('hipL', r.hipL, [cx - bw * 0.17, bodyBox.top + bh * 0.55]),
    hipR: anchor('hipR', r.hipR, [cx + bw * 0.17, bodyBox.top + bh * 0.55]),
    waist: anchor('waist', r.waist, [cx, bodyBox.top + bh * 0.36]),
    hemL: anchor('hemL', r.hemL, [bodyBox.left + bw * 0.1, bodyBox.top + bh * 0.68]),
    hemR: anchor('hemR', r.hemR, [bodyBox.right - bw * 0.1, bodyBox.top + bh * 0.68]),
    _fallbacks: fallbacks,
  };
}
