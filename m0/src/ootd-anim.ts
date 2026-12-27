import sharp from 'sharp';

/** 动态画册：把「一套多拍」的原图 + 多拍图合成循环播放的 WebP，纯本地合成，不计费。 */
export const ANIM_WIDTH = 540;
export const ANIM_HEIGHT = 810;
export const ANIM_HOLD_MS = 1200;
export const ANIM_FADE_MS = 300;
export const ANIM_FADE_STEPS = 3;
const ANIM_QUALITY = 72;

export interface OotdAnimSlide {
  buffer: Buffer;
  label: string;
}

export interface OotdAnimInput {
  slides: OotdAnimSlide[];
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** 与静态画册同款的深色胶囊角标，只写拉丁字符，避免镜像缺中文字体。 */
function labelSvg(label: string): Buffer {
  const text = escapeXml(label.slice(0, 14));
  const length = Math.min(label.length, 14);
  const x = 18;
  const y = 18;
  const width = length * 12 + 28;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${ANIM_WIDTH}" height="${ANIM_HEIGHT}" viewBox="0 0 ${ANIM_WIDTH} ${ANIM_HEIGHT}">`,
    `<rect x="${x}" y="${y}" width="${width}" height="34" rx="17" fill="#111111" fill-opacity="0.72"/>`,
    `<text x="${x + 14}" y="${y + 23}" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" font-size="16" font-weight="600" letter-spacing="1.2" fill="#ffffff">${text}</text>`,
    '</svg>',
  ].join('');
  return Buffer.from(svg);
}

async function renderSlide(slide: OotdAnimSlide, index: number): Promise<Buffer> {
  if (!slide.buffer || slide.buffer.length === 0) {
    throw new Error(`第 ${index + 1} 张画面为空，无法合成动态画册`);
  }
  const base = await sharp(slide.buffer)
    .rotate()
    .resize({
      width: ANIM_WIDTH,
      height: ANIM_HEIGHT,
      fit: 'contain',
      background: '#ffffff',
    })
    .png()
    .toBuffer();
  // 叠上带透明通道的 SVG 后结果会变成 RGBA，去掉 alpha 以便后面按权重叠化。
  return sharp(base)
    .composite([{ input: labelSvg(slide.label), left: 0, top: 0 }])
    .removeAlpha()
    .png()
    .toBuffer();
}

/** 线性叠化：weight 为下一张的占比，0 是当前画面、1 是下一张。 */
async function blendFrames(current: Buffer, next: Buffer, weight: number): Promise<Buffer> {
  const overlay = await sharp(next).ensureAlpha(weight).png().toBuffer();
  return sharp(current)
    .composite([{ input: overlay, blend: 'over' }])
    .removeAlpha()
    .png()
    .toBuffer();
}

/** 合成循环动态 WebP：每张停顿 ANIM_HOLD_MS，再用 ANIM_FADE_STEPS 帧淡入淡出到下一张（最后一张淡回第一张）。 */
export async function composeOotdAnimation(input: OotdAnimInput): Promise<Buffer> {
  const { slides } = input;
  if (!Array.isArray(slides) || slides.length < 2) {
    throw new Error('动态画册至少需要 2 张画面');
  }
  const prepared = await Promise.all(slides.map((slide, index) => renderSlide(slide, index)));
  const frames: Buffer[] = [];
  const delay: number[] = [];
  for (let index = 0; index < prepared.length; index += 1) {
    const current = prepared[index]!;
    const next = prepared[(index + 1) % prepared.length]!;
    frames.push(current);
    delay.push(ANIM_HOLD_MS);
    for (let step = 1; step <= ANIM_FADE_STEPS; step += 1) {
      frames.push(await blendFrames(current, next, step / (ANIM_FADE_STEPS + 1)));
      delay.push(Math.round(ANIM_FADE_MS / ANIM_FADE_STEPS));
    }
  }
  return sharp(frames, { join: { animated: true } })
    .webp({ quality: ANIM_QUALITY, delay, loop: 0 })
    .toBuffer();
}