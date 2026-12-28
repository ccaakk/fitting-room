import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  composePetSkin,
  pickPetSkinCells,
  PET_SKIN_FRAME_SOURCES,
  slicePetSkinSheet,
  type MattedPetFrame,
} from '../../src/pet/offline-export.ts';
import { validatePetSkinSlug } from '../../src/pet/ids.ts';

const USAGE = `用法：
  npm run pet-skin -- <精灵图.png> --slug <皮肤目录名> --out <输出目录> [选项]

选项：
  --name <显示名>      桌宠显示名，默认同 --slug
  --python <路径>      运行抠图脚本的 Python，默认 python（也可用 PET_SKIN_PYTHON）
  --model <模型名>      rembg 模型，默认 u2net_human_seg（也可用 PET_SKIN_MATTE_MODEL）
  --force               输出目录已有文件时仍然写入

示例：
  npm run pet-skin -- runs/ootd-sprite.png --slug my-look --name "今日造型" --out ./pet-skins/my-look
`;

interface CliOptions {
  sheet: string;
  slug: string;
  name: string;
  out: string;
  python: string;
  model: string;
  force: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  let force = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === '--force') {
      force = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`选项 ${arg} 缺少值`);
      flags.set(arg, value);
      i += 1;
      continue;
    }
    positional.push(arg);
  }
  for (const key of flags.keys()) {
    if (!['--slug', '--name', '--out', '--python', '--model'].includes(key)) {
      throw new Error(`未知选项 ${key}`);
    }
  }
  const sheet = positional[0] ?? flags.get('--sheet');
  if (!sheet) throw new Error('缺少精灵图路径');
  const rawSlug = flags.get('--slug');
  if (!rawSlug) throw new Error('缺少 --slug');
  const slug = validatePetSkinSlug(rawSlug);
  if (!slug) throw new Error('--slug 只能使用字母、数字、点、下划线和短横线（1–80 字符，且不能是保留名）');
  const out = flags.get('--out');
  if (!out) throw new Error('缺少 --out');
  return {
    sheet: resolve(sheet),
    slug,
    name: flags.get('--name')?.trim() || slug,
    out: resolve(out),
    python: flags.get('--python')?.trim() || process.env.PET_SKIN_PYTHON?.trim() || 'python',
    model: flags.get('--model')?.trim() || process.env.PET_SKIN_MATTE_MODEL?.trim() || 'u2net_human_seg',
    force,
  };
}

function runMatting(options: CliOptions, inputDir: string, outputDir: string): void {
  const helper = fileURLToPath(new URL('./matte_pet_frames.py', import.meta.url));
  const result = spawnSync(
    options.python,
    [helper, '--input-dir', inputDir, '--output-dir', outputDir, '--model', options.model],
    {
      stdio: 'inherit',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    },
  );
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`找不到 Python 解释器 ${options.python}，请用 --python 指定，或设置 PET_SKIN_PYTHON`);
    }
    throw new Error(`无法启动抠图脚本：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`抠图脚本失败（退出码 ${result.status ?? '未知'}）；确认已执行 python -m pip install "rembg[cpu]"`);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.sheet)) throw new Error(`找不到精灵图：${options.sheet}`);
  if (existsSync(options.out) && readdirSync(options.out).length > 0 && !options.force) {
    throw new Error(`输出目录非空：${options.out}（确认覆盖请加 --force）`);
  }

  const work = mkdtempSync(join(tmpdir(), 'fitting-room-pet-skin-'));
  const inputDir = join(work, 'in');
  const mattedDir = join(work, 'matted');
  try {
    mkdirSync(inputDir, { recursive: true });
    const cells = await slicePetSkinSheet(readFileSync(options.sheet));
    const selected = pickPetSkinCells(cells);
    for (const frame of selected) {
      writeFileSync(join(inputDir, `${frame.key}.png`), frame.png);
    }

    runMatting(options, inputDir, mattedDir);

    const matted: MattedPetFrame[] = [];
    for (const frame of selected) {
      const path = join(mattedDir, `${frame.key}.png`);
      if (!existsSync(path)) throw new Error(`抠图结果缺少 ${frame.key}.png`);
      matted.push({ key: frame.key, png: readFileSync(path) });
    }

    const skin = await composePetSkin({
      frames: matted,
      slug: options.slug,
      displayName: options.name,
      sourceSlug: options.slug,
    });

    mkdirSync(options.out, { recursive: true });
    for (const [name, bytes] of skin.files) writeFileSync(join(options.out, name), bytes);
    writeFileSync(join(options.out, 'pet.json'), `${JSON.stringify(skin.manifest, null, 2)}\n`, 'utf8');

    console.log(`已导出 momoyu 皮肤：${options.out}`);
    console.log(`帧：${PET_SKIN_FRAME_SOURCES.map((frame) => frame.key).join('、')}；未调用生图/视觉接口。`);
    console.log(`安装：把整个目录复制到 momoyu 的 assets/pets/${options.slug}/，再在桌宠设置里选择「${options.name}」。`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(`导出失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
