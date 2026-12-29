import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { isBananaModel, loadConfig, ROOT, type AppConfig } from '../src/config.ts';
import { buildAtlasBasePrompt, buildAtlasBaseRequest, PET_ATLAS_KEY_COLOR } from '../src/pet/atlas/prompt.ts';
import { buildPoseStyleRequest, downloadGenerated } from '../src/pose-gen.ts';
import { runRelayRequest } from '../src/providers/relay-media.ts';
import { applyRelaySettings, RelaySettingsStore, SETTINGS_FILE } from '../src/settings.ts';

/**
 * 一次性验证脚本：不经过八格拼图，单独生成跑步姿势 A/B 的四张单帧全身图，
 * 用来确认图像模型能否在单帧里稳定画对“远侧手臂后摆”。
 * 用法：npx tsx scripts/pet-running-pose-spike.ts [--model banana-3] [--base <png>] [--out <dir>]
 */

const DEFAULT_SOURCE = join(ROOT, 'data-dev', 'users', '1', 'models', 'images', 'md-kl1eohpv', 'source.jpg');
const DEFAULT_FALLBACK_SOURCE = join(ROOT, 'fixtures', 'models', 'female-front.jpg');

const COMMON_LINES = [
  'Edit Image 1 into ONE full-body photograph of the same person wearing the same outfit, in a single running pose.',
  "Show the complete figure from head to toe, centred in the frame with clear empty space above the hair, below the feet and on both sides. The person runs toward the viewer's right in a front three-quarter view: the chest and the front of the torso are partly visible to the camera at about 30–45 degrees (not a back view, not a flat side profile), and the face and gaze point right.",
  'Keep the hairstyle, hair colour, face, body proportions, clothing, shoes and accessories exactly as in Image 1.',
  `Use a solid flat chroma background of exact colour ${PET_ATLAS_KEY_COLOR} edge to edge, evenly lit, with no gradient, no shadow cast on the background, no props and no scenery.`,
  'No text, no numbers, no labels, no borders, no frames, no motion lines, no glow, no blur, no extra limbs and no duplicated body parts.',
];

const COMMON_LINES_LEFT = [
  'Edit Image 1 into ONE full-body photograph of the same person wearing the same outfit, in a single running pose.',
  "Show the complete figure from head to toe, centred in the frame with clear empty space above the hair, below the feet and on both sides. The person runs toward the viewer's left in a front three-quarter view: the chest and the front of the torso are partly visible to the camera at about 30–45 degrees (not a back view, not a flat side profile), and the face and gaze point left.",
  'Keep the hairstyle, hair colour, face, body proportions, clothing, shoes and accessories exactly as in Image 1.',
  `Use a solid flat chroma background of exact colour ${PET_ATLAS_KEY_COLOR} edge to edge, evenly lit, with no gradient, no shadow cast on the background, no props and no scenery.`,
  'No text, no numbers, no labels, no borders, no frames, no motion lines, no glow, no blur, no extra limbs and no duplicated body parts.',
];

const POSE_LINES_LEFT = {
  A: "Pose A: the character's right leg is the leading leg — its foot is planted forward under the body on the viewer's right side of the image; the character's left leg is the trailing leg — its foot is lifted behind the body on the viewer's left side. The character's left arm is the forward arm — bent in front of the chest on the viewer's left side; the character's right arm is the trailing arm — hanging back behind the hip on the viewer's right side. The forward arm is clearly visible in front of the torso; the trailing arm stays behind the hip — partly hidden by the body is fine and it must never be brought forward. The two hands must never both be in front of the torso. Keep the step short and compact with bent knees and both feet under the hips, no extended lunge.",
};

const POSE_LINES = {
  A: "Pose A: the character's right leg is the leading leg — its foot is planted forward under the body on the viewer's left side of the image; the character's left leg is the trailing leg — its foot is lifted behind the body on the viewer's right side. The character's left arm is the forward arm — bent in front of the chest on the viewer's right side; the character's right arm is the trailing arm — hanging back behind the hip on the viewer's left side. The forward arm is clearly visible in front of the torso; the trailing arm stays behind the hip — partly hidden by the body is fine and it must never be brought forward. The two hands must never both be in front of the torso. Keep the step short and compact with bent knees and both feet under the hips, no extended lunge.",
  B: "Pose B: the character's left leg is the leading leg — its foot is planted forward under the body on the viewer's right side of the image; the character's right leg is the trailing leg — its foot is lifted behind the body on the viewer's left side. The character's right arm is the forward arm — bent in front of the chest on the viewer's left side; the character's left arm is the trailing arm — hanging back behind the hip on the viewer's right side. The forward arm is clearly visible in front of the torso; the trailing arm stays behind the hip — partly hidden by the body is fine and it must never be brought forward. The two hands must never both be in front of the torso. Keep the step short and compact with bent knees and both feet under the hips, no extended lunge.",
};

const VARIANT_2_LINE =
  'This is a slightly different phase of the same running stride: keep the same arm and leg sides, with the knees a little more bent and the feet a little closer together.';

function parseArgs(argv: readonly string[]): { model?: string; protocol?: string; base?: string; out: string; mirrorA: boolean } {
  let model: string | undefined;
  let protocol: string | undefined;
  let base: string | undefined;
  let out = join(ROOT, 'runs', 'spike-running-pose');
  let mirrorA = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const next = argv[index + 1];
    if (arg === '--model' && next) {
      model = next;
      index += 1;
    } else if (arg === '--protocol' && next) {
      protocol = next;
      index += 1;
    } else if (arg === '--base' && next) {
      base = resolve(next);
      index += 1;
    } else if (arg === '--out' && next) {
      out = resolve(next);
      index += 1;
    } else if (arg === '--mirror-a') {
      mirrorA = true;
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(protocol ? { protocol } : {}),
    ...(base ? { base } : {}),
    out,
    mirrorA,
  };
}

export function buildRunningPosePrompt(kind: 'A' | 'B', variant: 1 | 2, mirrorA = false): string {
  if (mirrorA && kind === 'A') {
    return [
      ...COMMON_LINES_LEFT,
      POSE_LINES_LEFT.A,
      ...(variant === 2 ? [VARIANT_2_LINE] : []),
    ].join('\n');
  }
  return [
    ...COMMON_LINES,
    POSE_LINES[kind],
    ...(variant === 2 ? [VARIANT_2_LINE] : []),
  ].join('\n');
}

async function runAndSave(
  config: AppConfig,
  body: Record<string, unknown>,
  dir: string,
  name: string,
  prompt: string,
  flip = false,
): Promise<Buffer> {
  writeFileSync(join(dir, `${name}.prompt.txt`), `${prompt}\n`, 'utf8');
  process.stdout.write(`生成 ${name} … `);
  const result = await runRelayRequest(config, body);
  if (result.status !== 'succeeded' || !result.resultUrl) {
    throw new Error(`${name} 生成失败：${result.error ?? `status=${result.status}`}`);
  }
  let bytes = await downloadGenerated(result.resultUrl);
  if (flip) bytes = await sharp(bytes).flop().png().toBuffer();
  writeFileSync(join(dir, `${name}.png`), bytes);
  console.log('完成');
  return bytes;
}

async function buildContactSheet(images: readonly Buffer[], target: string): Promise<void> {
  const tileWidth = 512;
  const tiles: Buffer[] = [];
  for (const image of images) {
    tiles.push(await sharp(image).resize({ width: tileWidth, withoutEnlargement: true }).png().toBuffer());
  }
  const metas = await Promise.all(tiles.map((tile) => sharp(tile).metadata()));
  const tileHeight = Math.max(...metas.map((meta) => meta.height ?? 0));
  const gap = 12;
  const width = tileWidth * 2 + gap * 3;
  const height = tileHeight * 2 + gap * 3;
  const composites = tiles.map((input, index) => ({
    input,
    left: gap + (index % 2) * (tileWidth + gap),
    top: gap + Math.floor(index / 2) * (tileHeight + gap),
  }));
  await sharp({ create: { width, height, channels: 3, background: { r: 40, g: 40, b: 40 } } })
    .composite(composites)
    .png()
    .toFile(target);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  applyRelaySettings(config, new RelaySettingsStore(SETTINGS_FILE, { ...config.relay }));
  if (args.model) {
    config.relay.model = args.model;
    if (isBananaModel(args.model)) config.relay.protocol = 'gemini';
  }
  if (args.protocol) {
    config.relay.protocol = args.protocol as AppConfig['relay']['protocol'];
  }
  if (!config.relay.apiKey) throw new Error('缺少中转 API Key，无法生成小样');
  mkdirSync(args.out, { recursive: true });
  console.log(`模型：${config.relay.model}（${config.relay.protocol}），输出：${args.out}`);

  let base: Buffer;
  if (args.base) {
    base = readFileSync(args.base);
    writeFileSync(join(args.out, 'base.png'), base);
    console.log(`使用指定底图：${args.base}`);
  } else {
    const basePath = join(args.out, 'base.png');
    if (existsSync(basePath)) {
      base = readFileSync(basePath);
      console.log(`复用已有底图：${basePath}`);
    } else {
      const sourcePath = existsSync(DEFAULT_SOURCE) ? DEFAULT_SOURCE : DEFAULT_FALLBACK_SOURCE;
      const shot = { bytes: readFileSync(sourcePath), mime: sourcePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg' };
      const prompt = buildAtlasBasePrompt();
      base = await runAndSave(config, buildAtlasBaseRequest(shot, config.relay), args.out, 'base', prompt);
    }
  }

  const slots: Array<{ name: string; kind: 'A' | 'B'; variant: 1 | 2 }> = [
    { name: 'A1', kind: 'A', variant: 1 },
    { name: 'B1', kind: 'B', variant: 1 },
    { name: 'A2', kind: 'A', variant: 2 },
    { name: 'B2', kind: 'B', variant: 2 },
  ];
  const images: Buffer[] = [];
  for (const slot of slots) {
    const prompt = buildRunningPosePrompt(slot.kind, slot.variant, args.mirrorA);
    const body = buildPoseStyleRequest(
      prompt,
      [{ image: { bytes: base, mime: 'image/png' }, label: 'source' }],
      config.relay,
      { resolution: '2K', aspectRatio: '2:3' },
    );
    images.push(await runAndSave(config, body, args.out, slot.name, prompt, args.mirrorA && slot.kind === 'A'));
  }
  await buildContactSheet(images, join(args.out, 'sheet.png'));
  console.log(`拼图已保存：${join(args.out, 'sheet.png')}`);
}

await main();
