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
