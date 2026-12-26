import sharp from 'sharp';
import type { OotdSceneId } from './looksets.ts';

export interface OotdCardCell {
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
}

const CELL_WIDTH = 720;
const CELL_HEIGHT = 1080;
const MARGIN = 24;
const HEADER = 64;
const GAP = 16;

/** 固定 2×2 版式：原图 + 街头 + 咖啡馆 + 棚拍。画册标签只用拉丁字符，避免镜像缺中文字体。 */
export const OOTD_CARD_PANELS = {
  width: MARGIN + CELL_WIDTH + GAP + CELL_WIDTH + MARGIN,
  height: MARGIN + HEADER + CELL_HEIGHT + GAP + CELL_HEIGHT + MARGIN,
  margin: MARGIN,
  header: HEADER,
  gap: GAP,
  cells: [
    { left: MARGIN, top: MARGIN + HEADER, width: CELL_WIDTH, height: CELL_HEIGHT, label: 'ORIGINAL' },
    {
      left: MARGIN + CELL_WIDTH + GAP,
      top: MARGIN + HEADER,
      width: CELL_WIDTH,
      height: CELL_HEIGHT,
      label: 'STREET',
    },
    {
      left: MARGIN,
      top: MARGIN + HEADER + CELL_HEIGHT + GAP,
      width: CELL_WIDTH,
      height: CELL_HEIGHT,
      label: 'CAFE',
    },
    {
      left: MARGIN + CELL_WIDTH + GAP,
      top: MARGIN + HEADER + CELL_HEIGHT + GAP,
      width: CELL_WIDTH,
      height: CELL_HEIGHT,
      label: 'STUDIO',
    },
  ] satisfies OotdCardCell[],
} as const;

export interface OotdCardInput {
  source: Buffer;
  shots: Record<OotdSceneId, Buffer>;
}

function labelSvg(label: string, cell: OotdCardCell): string {
  const x = cell.left + 18;
  const y = cell.top + 18;
  const width = label.length * 12 + 28;
  return [
    `<rect x="${x}" y="${y}" width="${width}" height="34" rx="17" fill="#111111" fill-opacity="0.72"/>`,
    `<text x="${x + 14}" y="${y + 23}" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="16" font-weight="600" letter-spacing="1.2" fill="#ffffff">${label}</text>`,
  ].join('');
}

function buildOverlaySvg(): string {
  const { width, height, margin, header, cells } = OOTD_CARD_PANELS;
  const titleY = margin + Math.round(header * 0.68);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<text x="${margin}" y="${titleY}" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="30" font-weight="700" letter-spacing="4" fill="#1b1a18">MUSE · OOTD</text>`,
    `<text x="${width - margin}" y="${titleY}" text-anchor="end" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="15" letter-spacing="2" fill="#7a756c">ONE LOOK · FOUR SHOTS</text>`,
    ...cells.map((cell) => labelSvg(cell.label, cell)),
    '</svg>',
  ].join('');
}

function requireImage(buffer: Buffer | undefined, label: string): Buffer {
  if (!buffer || buffer.length === 0) throw new Error(`缺少${label}图片，无法合成画册`);
  return buffer;
}

/** 合成 2×2 画册 PNG；任何一张缺失都直接拒绝，不输出残缺画册。 */
export async function composeOotdCard(input: OotdCardInput): Promise<Buffer> {
  const { width, height, cells } = OOTD_CARD_PANELS;
  const images = [
    { buffer: requireImage(input.source, '原图'), cell: cells[0]! },
    { buffer: requireImage(input.shots.street, '街头'), cell: cells[1]! },
    { buffer: requireImage(input.shots.cafe, '咖啡馆'), cell: cells[2]! },
    { buffer: requireImage(input.shots.studio, '棚拍'), cell: cells[3]! },
  ];

  const prepared = await Promise.all(
    images.map(async ({ buffer, cell }) => ({
      input: await sharp(buffer)
        .rotate()
        .resize({
          width: cell.width,
          height: cell.height,
          fit: 'contain',
          background: '#ffffff',
        })
        .jpeg({ quality: 92 })
        .toBuffer(),
      left: cell.left,
      top: cell.top,
    })),
  );

  return sharp({
    create: { width, height, channels: 3, background: '#f4f0e8' },
  })
    .composite([...prepared, { input: Buffer.from(buildOverlaySvg()), left: 0, top: 0 }])
    .png()
    .toBuffer();
}

export interface OotdPlanCardCell extends OotdCardCell {
  index: number;
}

export interface OotdPlanCardLayout {
  width: number;
  height: number;
  margin: number;
  header: number;
  gap: number;
  cells: OotdPlanCardCell[];
  titleRight: string;
}

const PLAN_SHOT_WORDS: Record<number, string> = { 2: 'TWO', 3: 'THREE', 4: 'FOUR' };

/** 新画册布局：2 张单行三格，3 张 2×2，4 张上排三格、下排两张居中。 */
export function buildOotdPlanCardLayout(shotLabels: string[]): OotdPlanCardLayout {
  const shotCount = shotLabels.length;
  if (!Number.isInteger(shotCount) || shotCount < 2 || shotCount > 4) {
    throw new Error(`多拍画册需要 2–4 张生成图，收到 ${shotCount} 张`);
  }
  const labels = ['ORIGINAL', ...shotLabels];
  const total = labels.length;
  const columns = total === 4 ? 2 : 3;
  const rows = total <= 3 ? 1 : 2;
  const width = MARGIN * 2 + columns * CELL_WIDTH + (columns - 1) * GAP;
  const height = MARGIN * 2 + HEADER + rows * CELL_HEIGHT + (rows - 1) * GAP;

  let cells: OotdPlanCardCell[];
  if (shotCount === 4) {
    const row1 = labels.slice(0, 3).map((label, col) => ({
      left: MARGIN + col * (CELL_WIDTH + GAP),
      top: MARGIN + HEADER,
      width: CELL_WIDTH,
      height: CELL_HEIGHT,
      label,
      index: col,
    }));
    const row2Width = 2 * CELL_WIDTH + GAP;
    const row2Left = Math.round((width - row2Width) / 2);
    const row2 = labels.slice(3).map((label, col) => ({
      left: row2Left + col * (CELL_WIDTH + GAP),
      top: MARGIN + HEADER + CELL_HEIGHT + GAP,
      width: CELL_WIDTH,
      height: CELL_HEIGHT,
      label,
      index: col + 3,
    }));
    cells = [...row1, ...row2];
  } else {
    cells = labels.map((label, index) => ({
      left: MARGIN + (index % columns) * (CELL_WIDTH + GAP),
      top: MARGIN + HEADER + Math.floor(index / columns) * (CELL_HEIGHT + GAP),
      width: CELL_WIDTH,
      height: CELL_HEIGHT,
      label,
      index,
    }));
  }

  return {
    width,
    height,
    margin: MARGIN,
    header: HEADER,
    gap: GAP,
    cells,
    titleRight: `ONE LOOK · ${PLAN_SHOT_WORDS[shotCount]} SHOTS`,
  };
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function planLabelSvg(label: string, cell: OotdPlanCardCell): string {
  const safe = escapeXml(label.slice(0, 14));
  const x = cell.left + 18;
  const y = cell.top + 18;
  const width = Math.min(label.length, 14) * 12 + 28;
  return [
    `<rect x="${x}" y="${y}" width="${width}" height="34" rx="17" fill="#111111" fill-opacity="0.72"/>`,
    `<text x="${x + 14}" y="${y + 23}" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="16" font-weight="600" letter-spacing="1.2" fill="#ffffff">${safe}</text>`,
  ].join('');
}

function buildPlanOverlaySvg(layout: OotdPlanCardLayout): string {
  const titleY = layout.margin + Math.round(layout.header * 0.68);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">`,
    `<text x="${layout.margin}" y="${titleY}" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="30" font-weight="700" letter-spacing="4" fill="#1b1a18">MUSE · OOTD</text>`,
    `<text x="${layout.width - layout.margin}" y="${titleY}" text-anchor="end" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="15" letter-spacing="2" fill="#7a756c">${escapeXml(layout.titleRight)}</text>`,
    ...layout.cells.map((cell) => planLabelSvg(cell.label, cell)),
    '</svg>',
  ].join('');
}

export interface OotdPlanCardShot {
  buffer: Buffer;
  label: string;
}

export interface OotdPlanCardInput {
  source: Buffer;
  shots: OotdPlanCardShot[];
}

/** 合成新方案画册 PNG：原图 + 用户选中的 2–4 张，标签来自 AI 方案。 */
export async function composeOotdPlanCard(input: OotdPlanCardInput): Promise<Buffer> {
  const layout = buildOotdPlanCardLayout(input.shots.map((shot) => shot.label));
  const images = [
    { buffer: requireImage(input.source, '原图'), cell: layout.cells[0]! },
    ...input.shots.map((shot, index) => ({
      buffer: requireImage(shot.buffer, shot.label || `第 ${index + 1} 张`),
      cell: layout.cells[index + 1]!,
    })),
  ];

  const prepared = await Promise.all(
    images.map(async ({ buffer, cell }) => ({
      input: await sharp(buffer)
        .rotate()
        .resize({
          width: cell.width,
          height: cell.height,
          fit: 'contain',
          background: '#ffffff',
        })
        .jpeg({ quality: 92 })
        .toBuffer(),
      left: cell.left,
      top: cell.top,
    })),
  );

  return sharp({
    create: { width: layout.width, height: layout.height, channels: 3, background: '#f4f0e8' },
  })
    .composite([...prepared, { input: Buffer.from(buildPlanOverlaySvg(layout)), left: 0, top: 0 }])
    .png()
    .toBuffer();
}
