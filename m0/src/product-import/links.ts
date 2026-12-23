import { isIP } from 'node:net';
import { ProductImportError } from './errors.ts';

export type ProductPlatform = 'taobao' | 'jd';

/** 淘宝/天猫、京东允许作为用户入口的商品页与短链主机（精确匹配）。 */
const TAOBAO_ENTRY_HOSTS = new Set([
  'item.taobao.com',
  'detail.tmall.com',
  'detail.m.tmall.com',
  'h5.m.taobao.com',
  'm.tb.cn',
  'e.tb.cn',
]);

const JD_ENTRY_HOSTS = new Set(['item.jd.com', 'item.m.jd.com', 'u.jd.com', '3.cn']);

/** 只允许出现在重定向链里，用于识别登录/风控页，不能作为用户入口。 */
export const LOGIN_REDIRECT_HOSTS = new Set([
  'login.taobao.com',
  'login.m.taobao.com',
  'passport.tmall.com',
  'passport.jd.com',
  'plogin.m.jd.com',
]);

export const ENTRY_HOSTS: ReadonlySet<string> = new Set([...TAOBAO_ENTRY_HOSTS, ...JD_ENTRY_HOSTS]);

const URL_TOKEN =
  /(?:https?:\/\/|\/\/)[^\s<>"'，。！？；：、（）【】《》]+|(?:[a-z0-9-]+\.)+(?:com|cn)(?::\d+)?(?:\/[^\s<>"'，。！？；：、（）【】《》]*)?/gi;

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function isIpLiteral(hostname: string): boolean {
  return isIP(normalizeHost(hostname)) !== 0;
}

export function platformForHost(hostname: string): ProductPlatform | undefined {
  const host = normalizeHost(hostname);
  if (TAOBAO_ENTRY_HOSTS.has(host)) return 'taobao';
  if (JD_ENTRY_HOSTS.has(host)) return 'jd';
  return undefined;
}

/**
 * 从整段分享文案里提取第一个白名单商品链接。
 * 结构非法的链接（用户信息、非默认端口、IP 字面量）不会被当成商品链接使用。
 */
export function extractProductLink(text: string): { url: URL; platform: ProductPlatform } {
  if (typeof text !== 'string' || !text.trim()) {
    throw new ProductImportError('INVALID_LINK', 400, '请粘贴淘宝、天猫或京东商品链接');
  }

  let sawInvalid = false;
  let sawUnsupported = false;
  const tokens = text.match(URL_TOKEN) ?? [];
  for (const rawToken of tokens) {
    const token = rawToken.replace(/[),.;:!?'"\]}>]+$/, '');
    if (!token) continue;
    const candidate = token.startsWith('//')
      ? `https:${token}`
      : /^https?:\/\//i.test(token)
        ? token
        : `https://${token}`;

    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      sawInvalid = true;
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      sawInvalid = true;
      continue;
    }
    const host = normalizeHost(url.hostname);
    if (url.username || url.password || url.port || isIpLiteral(host)) {
      sawInvalid = true;
      continue;
    }
    const platform = platformForHost(host);
    if (!platform) {
      sawUnsupported = true;
      continue;
    }
    return { url, platform };
  }

  if (sawInvalid) {
    throw new ProductImportError('INVALID_LINK', 400, '这个链接格式不受支持，请粘贴商品页链接');
  }
  if (sawUnsupported) {
    throw new ProductImportError('UNSUPPORTED_PLATFORM', 400, '目前只支持淘宝、天猫和京东商品链接');
  }
  throw new ProductImportError('INVALID_LINK', 400, '没有识别到商品链接，请粘贴淘宝、天猫或京东商品链接');
}

/** 统一入口 URL：升级 HTTPS；京东桌面商品页改走移动页，服务端可直接读到主图数据。 */
export function canonicalEntryUrl(url: URL, platform: ProductPlatform): URL {
  const copy = new URL(url.toString());
  if (copy.protocol === 'http:') copy.protocol = 'https:';
  if (platform === 'jd') {
    const sku = /^\/(?:product\/)?(\d+)\.html$/.exec(copy.pathname)?.[1];
    if (sku) return new URL(`https://item.m.jd.com/product/${sku}.html`);
  }
  return copy;
}

export type TaobaoShareTarget =
  | { kind: 'target'; url: URL }
  | { kind: 'expired' }
  | { kind: 'invalid' }
  | { kind: 'unsupported' };

const TBSHARE_URL =
  /(?:var|let|const)\s+url\s*=\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")\s*;/;
const TBSHARE_STATUS = /(?:var|let|const)\s+status\s*=\s*(?:'([^']*)'|"([^"]*)")/;

function unescapeJsLiteral(value: string): string {
  return value
    .replace(/\\u([0-9a-f]{4})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

/**
 * 淘宝/天猫手机分享短链（e.tb.cn / m.tb.cn）常返回 tbshare 跳转中间页，
 * 商品地址写在页面内联 JS 的 `var url = '...'` 里，而不是 HTTP 3xx。
 * 只提取并校验跳转目标，不执行页面脚本；无法安全解析时返回状态供调用方兜底。
 */
export function extractTaobaoShareTarget(
  html: string,
  pageUrl: URL,
): TaobaoShareTarget | undefined {
  const isShareLanding =
    /bizCode\s*=\s*["']tbshare["']/.test(html) ||
    (/shortName\s*=/.test(html) && /invalidUrl\s*=/.test(html));
  if (!isShareLanding) return undefined;

  const statusMatch = TBSHARE_STATUS.exec(html);
  const status = (statusMatch?.[1] ?? statusMatch?.[2] ?? '').trim();
  if (status && status !== 'true') return { kind: 'expired' };

  const urlMatch = TBSHARE_URL.exec(html);
  const raw = urlMatch?.[1] ?? urlMatch?.[2];
  if (!raw) return { kind: 'invalid' };

  let target: URL;
  try {
    target = new URL(unescapeJsLiteral(raw).trim());
  } catch {
    return { kind: 'invalid' };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { kind: 'invalid' };
  if (target.username || target.password || target.port || isIpLiteral(target.hostname)) {
    return { kind: 'invalid' };
  }
  if (target.protocol === 'http:') target.protocol = 'https:';
  // 与中间页脚本 getGoUrl() 一致：把短链上未重复的查询参数（如 tk）带到目标地址。
  for (const [key, value] of pageUrl.searchParams) {
    if (!target.searchParams.has(key)) target.searchParams.append(key, value);
  }
  const host = normalizeHost(target.hostname);
  if (!ENTRY_HOSTS.has(host) && !LOGIN_REDIRECT_HOSTS.has(host)) {
    return { kind: 'unsupported' };
  }
  return { kind: 'target', url: target };
}
