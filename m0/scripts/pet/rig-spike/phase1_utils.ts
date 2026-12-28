// Phase 1 生图脚本的通用小工具：参数解析、落盘、图片规范化与 JSON 提取。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import sharp from 'sharp';
import { ROOT } from '../../../src/config.ts';
import { redactUrlsDeep } from '../../../src/http.ts';

const DEFAULT_SOURCE = 'runs/web-kp0ewj-20261226T183928-152/result.png';
const DEFAULT_CANDIDATES = 3;
const DEFAULT_EXPRESSIONS = 'smile,surprised';
const DEFAULT_BUDGET_CNY = 5;

export interface Options {
  source: string;
  candidates: number;
  expressions: string[];
  outDir?: string;
  budgetCny: number;
  protocol?: string;
}

export function parseArgs(argv: string[]): Options {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) throw new Error(`无法识别的参数：${arg}`);
    const name = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 --${name} 缺少值`);
    flags.set(name, value);
    i += 1;
  }
  const candidates = Number(flags.get('candidates') ?? DEFAULT_CANDIDATES);
  if (!Number.isInteger(candidates) || candidates < 1 || candidates > 6) {
    throw new Error('--candidates 必须是 1 到 6 的整数');
  }
  const expressions = (flags.get('expressions') ?? DEFAULT_EXPRESSIONS)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const budgetCny = Number(flags.get('budget') ?? process.env.PET_PHASE1_BUDGET_CNY ?? DEFAULT_BUDGET_CNY);
  if (!Number.isFinite(budgetCny) || budgetCny <= 0) throw new Error('预算必须是正数');
  return {
    source: flags.get('source') ?? DEFAULT_SOURCE,
    candidates,
    expressions,
    outDir: flags.get('out'),
    budgetCny,
    protocol: flags.get('protocol'),
  };
}

export function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(redactUrlsDeep(value), null, 2)}\n`, 'utf8');
}

export function mimeFromPath(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

export function resolveFromRoot(raw: string): string {
  return isAbsolute(raw) ? raw : resolve(ROOT, raw);
}

export function relToRoot(path: string): string {
  return relative(ROOT, path).replaceAll('\\', '/');
}

export async function normalizeGenerated(input: Buffer): Promise<{ png: Buffer; width: number; height: number }> {
  const decoded = await sharp(input, { animated: false }).rotate().png().toBuffer({ resolveWithObject: true });
  return { png: decoded.data, width: decoded.info.width, height: decoded.info.height };
}

export async function visionDataUrl(png: Buffer): Promise<string> {
  const small = await sharp(png).resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  return `data:image/jpeg;base64,${small.toString('base64')}`;
}

export function extractJsonObject(text: string): unknown {
  let cleaned = text.trim();
  const fenced = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) cleaned = fenced[1]!.trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // 某些模型会在 JSON 前后加说明文字，截取最外层大括号再试一次。
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }
  throw new Error('输出不是 JSON');
}
