import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { ROOT } from './config.ts';
import type { AssetDefinition, AssetMap, AssetRef, TestCase } from './types.ts';

export const CASES_DIR = join(ROOT, 'cases');
export const ASSETS_FILE = join(ROOT, 'assets.json');

export function loadAssets(): AssetMap {
  if (!existsSync(ASSETS_FILE)) return {};
  return JSON.parse(readFileSync(ASSETS_FILE, 'utf8')) as AssetMap;
}

export function loadCases(): TestCase[] {
  if (!existsSync(CASES_DIR)) return [];
  const files = readdirSync(CASES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();

  return files.map((name) => {
    const parsed = JSON.parse(readFileSync(join(CASES_DIR, name), 'utf8')) as TestCase;
    if (parsed.id !== name.replace(/\.json$/, '')) {
      throw new Error(`用例文件名 ${name} 与 id "${parsed.id}" 不一致`);
    }
    return parsed;
  });
}

export function findCase(cases: TestCase[], id: string): TestCase {
  const found = cases.find((item) => item.id === id);
  if (!found) {
    throw new Error(`找不到用例 "${id}"，可用：${cases.map((item) => item.id).join(', ')}`);
  }
  return found;
}

export interface AssetSourceOptions {
  /** 额外允许的绝对路径根目录（托管模式的用户数据目录）；缺省只允许 m0 目录内的相对路径。 */
  allowedRoots?: string[];
}

export interface ResolvedAssetSource {
  kind: 'file' | 'url';
  label: string;
  filePath?: string;
  url?: string;
  note?: string;
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

export function resolveAssetSource(
  ref: AssetRef,
  assets: AssetMap,
  options: AssetSourceOptions = {},
): ResolvedAssetSource {
  let definition: AssetDefinition;
  let label: string;

  if (typeof ref === 'string') {
    const found = assets[ref];
    if (!found) throw new Error(`assets.json 中没有资源 "${ref}"`);
    definition = found;
    label = ref;
  } else {
    definition = { url: ref.url };
    label = 'inline-url';
  }

  const hasFile = Boolean(definition.file);
  const hasUrl = Boolean(definition.url);
  if (hasFile === hasUrl) {
    throw new Error(`资源 "${label}" 必须且只能配置 file 或 url 之一`);
  }

  if (definition.url) {
    let parsed: URL;
    try {
      parsed = new URL(definition.url);
    } catch {
      throw new Error(`资源 "${label}" 的 url 不合法`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`资源 "${label}" 的 url 必须是 http 或 https`);
    }
    return { kind: 'url', label, url: parsed.toString(), note: definition.note };
  }

  const relativePath = definition.file!;
  if (isAbsolute(relativePath)) {
    // 托管模式的内存资源表会带上用户目录下的绝对路径；只放行显式允许的根目录。
    const absolute = resolve(relativePath);
    const allowed = [ROOT, ...(options.allowedRoots ?? [])].some((root) => isInsideDir(root, absolute));
    if (!allowed) throw new Error(`资源 "${label}" 的 file 不能指向 m0 目录之外`);
    return { kind: 'file', label, filePath: absolute, note: definition.note };
  }
  const filePath = resolve(ROOT, relativePath);
  const rootWithSep = ROOT.endsWith('\\') || ROOT.endsWith('/') ? ROOT : ROOT + (process.platform === 'win32' ? '\\' : '/');
  if (!filePath.startsWith(rootWithSep)) {
    throw new Error(`资源 "${label}" 的 file 不能指向 m0 目录之外`);
  }

  return { kind: 'file', label, filePath, note: definition.note };
}

export function caseAssetRefs(testCase: TestCase): Array<{ ref: AssetRef; role: string }> {
  return [
    { ref: testCase.person, role: 'person' },
    ...testCase.garmentImages.map((garment, index) => ({
      ref: garment.asset,
      role: `garmentImages[${index}]${garment.label ? `(${garment.label})` : ''}`,
    })),
    ...(testCase.identityReference ? [{ ref: testCase.identityReference, role: 'identityReference' }] : []),
  ];
}

export interface AssetBytes {
  label: string;
  mime: string;
  bytes: Buffer;
}

export const RELAY_INLINE_MAX_BYTES = 10 * 1024 * 1024;

export function guessImageMime(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.bmp':
      return 'image/bmp';
    case '.heic':
      return 'image/heic';
    default:
      return 'image/jpeg';
  }
}

async function downloadAssetBytes(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载资源失败 HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > RELAY_INLINE_MAX_BYTES) {
    throw new Error('远程图片超过单张 10MB 限制');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('远程图片为空');
  if (bytes.length > RELAY_INLINE_MAX_BYTES) throw new Error('远程图片超过单张 10MB 限制');
  return bytes;
}

/** Read a local file or download a public URL for providers that inline image bytes. */
export async function loadAssetBytes(
  ref: AssetRef,
  assets: AssetMap,
  options: AssetSourceOptions = {},
): Promise<AssetBytes> {
  const source = resolveAssetSource(ref, assets, options);
  if (source.kind === 'file' && source.filePath) {
    const bytes = readFileSync(source.filePath);
    if (bytes.length === 0) throw new Error(`资源 ${source.label} 的文件为空`);
    return { label: source.label, mime: guessImageMime(source.filePath), bytes };
  }
  const bytes = await downloadAssetBytes(source.url!);
  let mime = 'image/jpeg';
  try {
    const ext = extname(new URL(source.url!).pathname);
    if (ext) mime = guessImageMime(`x${ext}`);
  } catch {
    // Keep the JPEG default.
  }
  return { label: source.label, mime, bytes };
}

export function preflightAssets(testCase: TestCase, assets: AssetMap, options: AssetSourceOptions = {}): string[] {
  const errors: string[] = [];
  for (const { ref, role } of caseAssetRefs(testCase)) {
    try {
      const source = resolveAssetSource(ref, assets, options);
      if (source.kind === 'file' && source.filePath && !existsSync(source.filePath)) {
        const shown = relative(ROOT, source.filePath).replaceAll('\\', '/');
        errors.push(`${role}: 缺少文件 ${shown}`);
      }
    } catch (error) {
      errors.push(`${role}: ${(error as Error).message}`);
    }
  }
  return errors;
}
