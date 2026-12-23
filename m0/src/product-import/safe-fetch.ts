import * as http from 'node:http';
import * as https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { ProductImportError } from './errors.ts';

export const DEFAULT_BROWSER_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Accept-Encoding': 'identity',
};

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type SafeLookup = (
  hostname: string,
  options: unknown,
  callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void,
) => void;

export interface RawHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface SendRequestOptions {
  headers: Record<string, string>;
  lookup: SafeLookup;
  timeoutMs: number;
  maxBytes: number;
}

export type SendRequest = (url: URL, options: SendRequestOptions) => Promise<RawHttpResponse>;

export interface SafeFetcherOptions {
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  send?: SendRequest;
  maxRedirects?: number;
}

export interface SafeFetchOptions {
  allowedHosts: readonly string[];
  maxBytes: number;
  timeoutMs: number;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  finalUrl: URL;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function parseIpv4(address: string): number[] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) return undefined;
  return nums;
}

function isPublicIpv4(nums: number[]): boolean {
  if (nums.length !== 4) return false;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64/10 CGNAT
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast + reserved + broadcast
  return true;
}

function parseIpv6(address: string): number[] | undefined {
  let text = address.toLowerCase();
  if (text.includes('%')) return undefined;
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(text.slice(lastColon + 1));
    if (!v4) return undefined;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parsePart = (part: string | undefined): string[] => (part ? part.split(':') : []);
  const toNum = (token: string): number | undefined =>
    /^[0-9a-f]{1,4}$/.test(token) ? Number.parseInt(token, 16) : undefined;
  const head = parsePart(halves[0]).map(toNum);
  const tail = halves.length === 2 ? parsePart(halves[1]).map(toNum) : [];
  if (head.some((num) => num === undefined) || tail.some((num) => num === undefined)) return undefined;
  const h = head as number[];
  const t = tail as number[];
  if (halves.length === 1) return h.length === 8 ? h : undefined;
  const missing = 8 - h.length - t.length;
  if (missing < 1) return undefined;
  return [...h, ...Array<number>(missing).fill(0), ...t];
}

function isPublicIpv6(address: string): boolean {
  const groups = parseIpv6(address);
  if (!groups) return false;
  const [g0, g1, , , , , g6, g7] = groups as [number, number, number, number, number, number, number, number];

  const isZeroPrefix = groups.slice(0, 5).every((num) => num === 0);
  if (isZeroPrefix && groups[5] === 0 && g6 === 0 && g7 === 0) return false; // ::
  if (isZeroPrefix && groups[5] === 0 && g6 === 0 && g7 === 1) return false; // ::1
  if (isZeroPrefix && groups[5] === 0xffff) {
    const embedded = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
    return isPublicIpv4(embedded);
  }
  if (g0 === 0x64 && g1 === 0xff9b && groups.slice(2, 6).every((num) => num === 0)) {
    const embedded = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
    return isPublicIpv4(embedded);
  }
  if ((g0 & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return false; // multicast
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (g0 === 0x2001 && g1 === 0x0000) return false; // Teredo
  if (g0 === 0x2002) return false; // 6to4
  if (g0 === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return false; // discard
  if ((g0 & 0xffc0) === 0xfec0) return false; // deprecated site-local
  return true;
}

/** 判断一个 IP 字面量是否属于公网可路由地址；任何保留/内网地址都返回 false。 */
export function isPublicAddress(address: string): boolean {
  const bare = address.trim().replace(/^\[|\]$/g, '');
  const kind = isIP(bare);
  if (kind === 4) {
    const nums = parseIpv4(bare);
    return nums ? isPublicIpv4(nums) : false;
  }
  if (kind === 6) return isPublicIpv6(bare);
  return false;
}

/** 主机白名单匹配：以点开头的项按子域后缀匹配，其余必须完全相等。 */
export function hostAllowed(hostname: string, allowed: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  for (const entryRaw of allowed) {
    const entry = entryRaw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith('.')) {
      if (host.endsWith(entry) && host.length > entry.length) return true;
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(',') : (value ?? '');
}

async function defaultResolve(hostname: string): Promise<ResolvedAddress[]> {
  const rows = await dnsLookup(hostname, { all: true, verbatim: true });
  return rows.map((row) => ({ address: row.address, family: row.family === 6 ? 6 : 4 }));
}

function pinnedLookupFor(address: ResolvedAddress): SafeLookup {
  return (_hostname, options, callback) => {
    const opts = (options && typeof options === 'object' ? options : {}) as { all?: boolean };
    if (opts.all) {
      const cb = callback as unknown as (error: null, addresses: ResolvedAddress[]) => void;
      cb(null, [address]);
      return;
    }
    callback(null, address.address, address.family);
  };
}

const defaultSend: SendRequest = (url, options) =>
  new Promise<RawHttpResponse>((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, {
      method: 'GET',
      headers: options.headers,
      agent: false,
      lookup: options.lookup as unknown as LookupFunction,
    });

    let settled = false;
    const timer = setTimeout(() => {
      fail(new ProductImportError('FETCH_TIMEOUT', 504, '读取商品页超时，请稍后重试或手动上传图片'));
    }, options.timeoutMs);

    function fail(error: ProductImportError): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      reject(error);
    }

    request.on('response', (response) => {
      if (settled) {
        response.resume();
        return;
      }
      const encoding = headerText(response.headers['content-encoding']).trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        response.resume();
        fail(new ProductImportError('PARSE_FAILED', 422, '商品页返回了不支持的压缩内容，请手动上传图片'));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > options.maxBytes) {
          response.destroy();
          fail(new ProductImportError('PARSE_FAILED', 422, '商品页返回内容过大，请手动上传图片'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          statusCode: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        });
      });
      response.on('error', () => {
        fail(new ProductImportError('UPSTREAM_BLOCKED', 502, '暂时无法读取商品页，请稍后重试或手动上传图片'));
      });
    });

    request.on('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (/timeout/i.test(message) || (error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
        fail(new ProductImportError('FETCH_TIMEOUT', 504, '读取商品页超时，请稍后重试或手动上传图片'));
      } else {
        fail(new ProductImportError('UPSTREAM_BLOCKED', 502, '暂时无法读取商品页，请稍后重试或手动上传图片'));
      }
    });

    request.end();
  });

/**
 * 受限下载器：域名白名单 + 逐跳 DNS/IP 校验 + 手动重定向 + 大小/超时/压缩限制。
 * 校验通过的 IP 会固定用于连接，避免 DNS rebinding。
 */
export class SafeFetcher {
  private readonly resolve: (hostname: string) => Promise<ResolvedAddress[]>;
  private readonly send: SendRequest;
  private readonly maxRedirects: number;

  constructor(options: SafeFetcherOptions = {}) {
    this.resolve = options.resolve ?? defaultResolve;
    this.send = options.send ?? defaultSend;
    this.maxRedirects = options.maxRedirects ?? 5;
  }

  private async resolvePublic(url: URL, allowedHosts: readonly string[]): Promise<ResolvedAddress> {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ProductImportError('INVALID_LINK', 400, '这个链接不受支持');
    }
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (url.port || isIP(host) !== 0 || !hostAllowed(host, allowedHosts)) {
      throw new ProductImportError('INVALID_LINK', 400, '这个链接不受支持');
    }

    let addresses: ResolvedAddress[];
    try {
      addresses = await this.resolve(host);
    } catch {
      throw new ProductImportError('UPSTREAM_BLOCKED', 502, '暂时无法读取商品页，请稍后重试或手动上传图片');
    }
    if (addresses.length === 0 || addresses.some((item) => !isPublicAddress(item.address))) {
      throw new ProductImportError('INVALID_LINK', 400, '这个链接不受支持');
    }
    return addresses[0]!;
  }

  async fetch(url: URL, options: SafeFetchOptions): Promise<SafeFetchResult> {
    let current = new URL(url.toString());
    let redirects = 0;
    const headers = { ...DEFAULT_BROWSER_HEADERS, ...(options.headers ?? {}) };

    for (;;) {
      const pinned = await this.resolvePublic(current, options.allowedHosts);
      let response: RawHttpResponse;
      try {
        response = await this.send(current, {
          headers,
          lookup: pinnedLookupFor(pinned),
          timeoutMs: options.timeoutMs,
          maxBytes: options.maxBytes,
        });
      } catch (error) {
        if (error instanceof ProductImportError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (/timeout/i.test(message)) {
          throw new ProductImportError('FETCH_TIMEOUT', 504, '读取商品页超时，请稍后重试或手动上传图片');
        }
        throw new ProductImportError('UPSTREAM_BLOCKED', 502, '暂时无法读取商品页，请稍后重试或手动上传图片');
      }

      const encoding = headerText(response.headers['content-encoding']).trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        throw new ProductImportError('PARSE_FAILED', 422, '商品页返回了不支持的压缩内容，请手动上传图片');
      }
      if (response.body.length > options.maxBytes) {
        throw new ProductImportError('PARSE_FAILED', 422, '商品页返回内容过大，请手动上传图片');
      }

      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = headerText(response.headers.location).trim();
        if (!location) return { finalUrl: current, status: response.statusCode, headers: response.headers, body: response.body };
        if (redirects >= this.maxRedirects) {
          throw new ProductImportError('INVALID_LINK', 400, '这个链接重定向次数过多');
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new ProductImportError('INVALID_LINK', 400, '这个链接不受支持');
        }
        if (current.protocol === 'https:' && next.protocol === 'http:') {
          throw new ProductImportError('INVALID_LINK', 400, '这个链接不受支持');
        }
        redirects += 1;
        current = next;
        continue;
      }

      return { finalUrl: current, status: response.statusCode, headers: response.headers, body: response.body };
    }
  }
}
