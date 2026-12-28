const VISIBLE_ALPHA = 24;
const EDGE_ALPHA = 250;
const EDGE_RADIUS = 2;
const GREEN_ALLOWANCE = 8;

export interface DespillRawImage {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * 压回轮廓边缘的绿色溢色：只处理可见且距透明/半透明区域 2 像素内的像素，
 * 把明显高于红蓝最大值的绿色分量压到 max(r, b) + 8，不影响人物内部原色。
 */
export function despillGreenEdge(raw: DespillRawImage, isGreenKey: boolean): void {
  if (!isGreenKey) return;
  const { data, width, height } = raw;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      if (data[p + 3]! < VISIBLE_ALPHA) continue;
      if (!nearTransparentEdge(data, width, height, x, y)) continue;
      const cap = Math.max(data[p]!, data[p + 2]!) + GREEN_ALLOWANCE;
      if (data[p + 1]! > cap) data[p + 1] = cap;
    }
  }
}

function nearTransparentEdge(data: Buffer, width: number, height: number, x: number, y: number): boolean {
  const x0 = Math.max(0, x - EDGE_RADIUS);
  const x1 = Math.min(width - 1, x + EDGE_RADIUS);
  const y0 = Math.max(0, y - EDGE_RADIUS);
  const y1 = Math.min(height - 1, y + EDGE_RADIUS);
  for (let ny = y0; ny <= y1; ny += 1) {
    for (let nx = x0; nx <= x1; nx += 1) {
      if (data[(ny * width + nx) * 4 + 3]! < EDGE_ALPHA) return true;
    }
  }
  return false;
}