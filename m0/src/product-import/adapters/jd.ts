import {
  classifyPage,
  cleanTitle,
  dedupeAndLimit,
  extractJsonStringArray,
  extractTitle,
  MAX_CANDIDATES,
  normalizeImageUrl,
  type AdapterResult,
  unescapeJsString,
} from './common.ts';

const JD_CDNS = ['.360buyimg.com'] as const;

/** JD 的 jfs 路径统一换成可直接下载的图片 CDN；mobilecms 的展示包装也还原成 jfs。 */
function normalizeJdImage(raw: string, pageUrl: URL): string | undefined {
  const value = unescapeJsString(raw).trim();
  if (!value || /jdphoto/i.test(value)) return undefined;

  const jfs = /(?:^|\/)(?:mobilecms\/)?(?:s\d+x\d+_)?(jfs\/[^"'?#\s]+?\.(?:jpe?g|png|webp))(?:[!?][^"'\s]*)?$/i.exec(
    value,
  );
  if (jfs?.[1]) return `https://img13.360buyimg.com/n1/${jfs[1]}`;

  const normalized = normalizeImageUrl(value, pageUrl, JD_CDNS);
  if (normalized && /\/jdphoto\//i.test(normalized)) return undefined;
  return normalized;
}

export function parseJdPage(html: string, pageUrl: URL): AdapterResult {
  const skuName = /"skuName"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(html)?.[1];
  const title = cleanTitle(skuName ? unescapeJsString(skuName) : extractTitle(html, 'jd'), 'jd');
  const state = classifyPage(html);
  if (state === 'blocked' || state === 'not_found') return { status: state, title, images: [] };

  const found: string[] = [];
  const add = (raw: string): void => {
    const normalized = normalizeJdImage(raw, pageUrl);
    if (normalized) found.push(normalized);
  };

  const itemBlock = /"item"\s*:\s*\{[\s\S]{0,2000}?"image"\s*:\s*\[([^\]]*)\]/.exec(html)?.[1];
  if (itemBlock) {
    for (const image of extractJsonStringArray(itemBlock)) add(image);
  }

  const productImage = /"product"\s*:\s*\{[\s\S]{0,2000}?"imageurl"\s*:\s*"((?:\\.|[^"\\])*)"/i.exec(html)?.[1];
  if (productImage) add(productImage);

  const explicit = dedupeAndLimit(found, MAX_CANDIDATES);
  if (explicit.length > 0) return { status: 'ok', title, images: explicit };

  const fallback: string[] = [];
  for (const tag of html.matchAll(/<img\b[^>]*>/gi)) {
    for (const attr of tag[0].matchAll(/\b(?:data-src|data-origin|data-lazyload|src)=["']([^"']+)["']/gi)) {
      const raw = attr[1] ?? '';
      if (!/jfs\//i.test(raw)) continue;
      const normalized = normalizeJdImage(raw, pageUrl);
      if (normalized) fallback.push(normalized);
    }
  }
  for (const match of html.matchAll(/jfs\/[^"'\s<>\\]+?\.(?:jpe?g|png|webp)/gi)) {
    const normalized = normalizeJdImage(match[0], pageUrl);
    if (normalized) fallback.push(normalized);
  }
  const fromFallback = dedupeAndLimit(fallback, MAX_CANDIDATES);
  if (fromFallback.length > 0) return { status: 'ok', title, images: fromFallback };

  return { status: 'empty', title, images: [] };
}
