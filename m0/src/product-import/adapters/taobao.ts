import {
  classifyPage,
  cleanTitle,
  dedupeAndLimit,
  extractJsonLdProduct,
  extractJsonStringArray,
  extractTitle,
  MAX_CANDIDATES,
  normalizeImageUrl,
  type AdapterResult,
  unescapeJsString,
} from './common.ts';

const TAOBAO_CDNS = ['.alicdn.com', '.taobaocdn.com'] as const;

/** 排除脚本库、埋点、统计图和入口页占位图，只保留商品图 CDN 路径。 */
function isTaobaoProductImageUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  if (!host.endsWith('.alicdn.com') && !host.endsWith('.taobaocdn.com')) return false;
  if (
    host.startsWith('g.') ||
    host.startsWith('gm.') ||
    host.startsWith('gtms') ||
    host.startsWith('log.') ||
    host.startsWith('at.')
  ) {
    return false;
  }
  if (!/\.(?:jpe?g|png|webp)(?:_[^/]*)?$/i.test(url.pathname)) return false;
  return (
    url.pathname.includes('/imgextra/') ||
    url.pathname.includes('/img/ibank/') ||
    url.pathname.includes('/bao/uploaded/') ||
    url.pathname.includes('/kf/')
  );
}

function normalizeTaobaoImageUrl(raw: string, pageUrl: URL): string | undefined {
  const normalized = normalizeImageUrl(raw, pageUrl, TAOBAO_CDNS);
  if (!normalized) return undefined;
  try {
    return isTaobaoProductImageUrl(new URL(normalized)) ? normalized : undefined;
  } catch {
    return undefined;
  }
}

export function parseTaobaoPage(html: string, pageUrl: URL): AdapterResult {
  const pageTitle = extractTitle(html, 'taobao');
  const state = classifyPage(html);
  if (state === 'blocked' || state === 'not_found') return { status: state, title: pageTitle, images: [] };

  const jsonLd = extractJsonLdProduct(html);
  const jsonLdImages = dedupeAndLimit(
    jsonLd.images
      .map((image) => normalizeTaobaoImageUrl(image, pageUrl))
      .filter((image): image is string => Boolean(image)),
    MAX_CANDIDATES,
  );
  if (jsonLdImages.length > 0) {
    return {
      status: 'ok',
      title: jsonLd.title ? cleanTitle(jsonLd.title, 'taobao') : pageTitle,
      images: jsonLdImages,
    };
  }

  const found: string[] = [];
  const fieldPattern =
    /"(imageUrl|images|imageList|picUrl|mainPic|image)"\s*:\s*(?:\[([^\]]*)\]|"((?:\\.|[^"\\])*)")/g;
  for (const match of html.matchAll(fieldPattern)) {
    const candidates = match[2] !== undefined ? extractJsonStringArray(match[2]) : [unescapeJsString(match[3] ?? '')];
    for (const candidate of candidates) {
      const normalized = normalizeTaobaoImageUrl(candidate, pageUrl);
      if (normalized) found.push(normalized);
    }
  }
  const fromFields = dedupeAndLimit(found, MAX_CANDIDATES);
  if (fromFields.length > 0) return { status: 'ok', title: pageTitle, images: fromFields };

  const tagImages: string[] = [];
  for (const tag of html.matchAll(/<img\b[^>]*>/gi)) {
    const attrs = tag[0];
    for (const attr of attrs.matchAll(/\b(?:data-src|data-origin|data-lazyload|src)=["']([^"']+)["']/gi)) {
      const normalized = normalizeTaobaoImageUrl(attr[1] ?? '', pageUrl);
      if (normalized) tagImages.push(normalized);
    }
  }
  const fromTags = dedupeAndLimit(tagImages, MAX_CANDIDATES);
  if (fromTags.length > 0) return { status: 'ok', title: pageTitle, images: fromTags };

  const textImages: string[] = [];
  for (const match of html.matchAll(/(?:https?:)?\/\/[a-z0-9.-]*(?:alicdn|taobaocdn)\.com\/[^\s"'<>\\]+/gi)) {
    const normalized = normalizeTaobaoImageUrl(match[0], pageUrl);
    if (normalized) textImages.push(normalized);
  }
  const fromText = dedupeAndLimit(textImages, MAX_CANDIDATES);
  if (fromText.length > 0) return { status: 'ok', title: pageTitle, images: fromText };

  return { status: 'empty', title: pageTitle, images: [] };
}
