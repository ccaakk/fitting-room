import { hostAllowed } from '../safe-fetch.ts';

export type AdapterStatus = 'ok' | 'blocked' | 'not_found' | 'empty';

export interface AdapterResult {
  status: AdapterStatus;
  title?: string;
  images: string[];
}

const MAX_CANDIDATES = 8;

const BLOCKED_PATTERNS: readonly RegExp[] = [
  /login\.m?taobao\.com/i,
  /x5secdata/i,
  /_____tmd_____/i,
  /passport\.jd\.com/i,
  /plogin\.m\.jd\.com/i,
  /安全验证/,
  /请完成验证/,
  /访问受限/,
  /滑动验证/,
  /请输入验证码/,
];

const NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /商品已下架/,
  /该商品已下架/,
  /已下架/,
  /商品不存在/,
  /宝贝不存在/,
  /找不到该商品/,
  /页面不存在/,
];

export function classifyPage(html: string): 'blocked' | 'not_found' | undefined {
  if (BLOCKED_PATTERNS.some((pattern) => pattern.test(html))) return 'blocked';
  if (NOT_FOUND_PATTERNS.some((pattern) => pattern.test(html))) return 'not_found';
  return undefined;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
};

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    })
    .replace(/&#(\d+);/g, (match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

export function unescapeJsString(value: string): string {
  let output = value
    .replace(/\\u([0-9a-f]{4})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
  output = decodeHtmlEntities(output);
  return output;
}

export function stripTags(value: string): string {
  return value.replace(/<[^>]*>/g, ' ');
}

export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** 清理商品标题：去 HTML、去“【图片 价格…”与平台后缀，限制长度。 */
export function cleanTitle(raw: string, _platform?: 'taobao' | 'jd'): string {
  let text = collapseWhitespace(decodeHtmlEntities(stripTags(raw)));
  text = text.replace(/[【\[]图片[^】\]]*[】\]].*$/, '').trim();
  text = text.replace(/\s*[-_|–—]\s*(?:京东|淘宝网|天猫.*|Tmall.*)$/i, '').trim();
  return text.slice(0, 120);
}

export function extractTitle(html: string, platform?: 'taobao' | 'jd'): string {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (titleMatch?.[1]) return cleanTitle(titleMatch[1], platform);
  const ogTag = /<meta\b[^>]*(?:property|name)=["']og:title["'][^>]*>/i.exec(html)?.[0] ?? '';
  const ogContent = /\bcontent=["']([^"']*)["']/i.exec(ogTag)?.[1] ?? '';
  return ogContent ? cleanTitle(ogContent, platform) : '';
}

interface JsonLdProduct {
  title?: string;
  images: string[];
}

function collectJsonLdImages(value: unknown, output: string[]): void {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonLdImages(item, output);
    return;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.url === 'string') output.push(record.url);
    if (typeof record.contentUrl === 'string') output.push(record.contentUrl);
  }
}

function visitJsonLd(node: unknown, output: JsonLdProduct): void {
  if (Array.isArray(node)) {
    for (const item of node) visitJsonLd(item, output);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  const types = Array.isArray(record['@type']) ? record['@type'] : [record['@type']];
  const isProduct = types.some((type) => typeof type === 'string' && type.toLowerCase().includes('product'));
  if (isProduct || (typeof record.name === 'string' && record.image !== undefined)) {
    if (!output.title && typeof record.name === 'string') output.title = record.name;
    collectJsonLdImages(record.image, output.images);
  }
  if (record['@graph'] !== undefined) visitJsonLd(record['@graph'], output);
}

export function extractJsonLdProduct(html: string): JsonLdProduct {
  const output: JsonLdProduct = { images: [] };
  const scriptPattern = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const text = match[1]?.trim();
    if (!text) continue;
    try {
      visitJsonLd(JSON.parse(text), output);
    } catch {
      // 忽略损坏的 JSON-LD 块，继续解析后面的数据。
    }
  }
  return output;
}

export function extractJsonStringArray(content: string): string[] {
  const values: string[] = [];
  for (const match of content.matchAll(/"((?:\\.|[^"\\])*)"/g)) {
    if (match[1] !== undefined) values.push(unescapeJsString(match[1]));
  }
  return values;
}

/** 规范化单个候选图片地址：转 HTTPS、解码转义、只保留白名单 CDN。 */
export function normalizeImageUrl(
  raw: string,
  pageUrl: URL,
  allowedCdns: readonly string[],
): string | undefined {
  let value = unescapeJsString(raw).trim();
  value = value.replace(/["),.;，。；]+$/, '');
  if (!value) return undefined;

  if (/^jfs\//i.test(value)) return undefined;
  if (value.startsWith('//')) value = `https:${value}`;
  else if (/^http:\/\//i.test(value)) value = `https://${value.slice('http://'.length)}`;
  else if (value.startsWith('/')) {
    try {
      value = new URL(value, pageUrl).toString();
    } catch {
      return undefined;
    }
    if (value.startsWith('http://')) value = `https://${value.slice('http://'.length)}`;
  } else if (!/^https?:\/\//i.test(value)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (!hostAllowed(parsed.hostname, allowedCdns)) return undefined;
  return parsed.toString();
}

export function dedupeAndLimit(images: readonly string[], limit = MAX_CANDIDATES): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const image of images) {
    if (seen.has(image)) continue;
    seen.add(image);
    kept.push(image);
    if (kept.length >= limit) break;
  }
  return kept;
}

export { MAX_CANDIDATES };
