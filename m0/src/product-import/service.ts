import type { IncomingHttpHeaders } from 'node:http';
import { parsePlatformPage, type AdapterResult } from './adapters/index.ts';
import { ProductImportError } from './errors.ts';
import { processProductImage, type ProcessedProductImage } from './images.ts';
import {
  canonicalEntryUrl,
  ENTRY_HOSTS,
  extractProductLink,
  extractTaobaoShareTarget,
  LOGIN_REDIRECT_HOSTS,
  platformForHost,
  type ProductPlatform,
} from './links.ts';
import { SafeFetcher } from './safe-fetch.ts';
import type { ProductImportStore } from './store.ts';

const PAGE_ALLOWED_HOSTS: readonly string[] = [...ENTRY_HOSTS, ...LOGIN_REDIRECT_HOSTS];
const IMAGE_ALLOWED_HOSTS: readonly string[] = ['.360buyimg.com', '.alicdn.com', '.taobaocdn.com'];

const MANUAL_BLOCKED_MESSAGE =
  '这个商品页需要验证或登录，暂时无法自动读取主图。请保存主图后手动上传图片。';
const MANUAL_PARSE_MESSAGE = '没有从商品页找到可用的主图，请保存主图后手动上传图片。';
const MANUAL_IMAGE_MESSAGE = '商品页的主图暂时无法读取，请保存主图后手动上传图片。';

export interface ProductImportCandidate {
  id: string;
  imageUrl: string;
  thumbUrl: string;
  width: number;
  height: number;
}

export interface ProductImportResponse {
  id: string;
  platform: ProductPlatform;
  title: string;
  expiresAt: string;
  candidates: ProductImportCandidate[];
}

export interface ProductImportServiceLike {
  importText(owner: string, text: string): Promise<ProductImportResponse>;
  getImage(owner: string, importId: string, imageId: string, size?: string): Buffer;
  resolveForTryon(owner: string, assetId: string): Buffer;
}

export interface FetchedPage {
  finalUrl: URL;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface FetchedImage {
  contentType?: string;
  body: Buffer;
}

export type PageFetcher = (url: URL) => Promise<FetchedPage>;
export type ImageFetcher = (url: URL, pageUrl: URL) => Promise<FetchedImage>;
export type AdapterFn = (html: string, pageUrl: URL) => AdapterResult;

export interface ProductImportServiceOptions {
  store: ProductImportStore;
  pageFetcher?: PageFetcher;
  imageFetcher?: ImageFetcher;
  adapters?: Partial<Record<ProductPlatform, AdapterFn>>;
  now?: () => number;
  maxPerWindow?: number;
  windowMs?: number;
  maxConcurrent?: number;
  candidateLimit?: number;
  pageMaxBytes?: number;
  pageTimeoutMs?: number;
  imageMaxBytes?: number;
  imageTimeoutMs?: number;
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(',') : (value ?? '');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ProductImportService implements ProductImportServiceLike {
  private readonly store: ProductImportStore;
  private readonly pageFetcher: PageFetcher;
  private readonly imageFetcher: ImageFetcher;
  private readonly adapters: Partial<Record<ProductPlatform, AdapterFn>>;
  private readonly now: () => number;
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly maxConcurrent: number;
  private readonly candidateLimit: number;
  private readonly hits = new Map<string, number[]>();
  private readonly inFlight = new Map<string, Promise<ProductImportResponse>>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(options: ProductImportServiceOptions) {
    this.store = options.store;
    this.adapters = options.adapters ?? {};
    this.now = options.now ?? Date.now;
    this.maxPerWindow = options.maxPerWindow ?? 6;
    this.windowMs = options.windowMs ?? 5 * 60_000;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.candidateLimit = Math.max(1, options.candidateLimit ?? 8);

    const pageFetcher = options.pageFetcher;
    const imageFetcher = options.imageFetcher;
    if (pageFetcher && imageFetcher) {
      this.pageFetcher = pageFetcher;
      this.imageFetcher = imageFetcher;
      return;
    }

    const safeFetcher = new SafeFetcher();
    this.pageFetcher =
      pageFetcher ??
      (async (url) => {
        const result = await safeFetcher.fetch(url, {
          allowedHosts: PAGE_ALLOWED_HOSTS,
          maxBytes: options.pageMaxBytes ?? 2 * 1024 * 1024,
          timeoutMs: options.pageTimeoutMs ?? 15_000,
        });
        return {
          finalUrl: result.finalUrl,
          status: result.status,
          headers: result.headers,
          body: result.body,
        };
      });
    this.imageFetcher =
      imageFetcher ??
      (async (url, pageUrl) => {
        const result = await safeFetcher.fetch(url, {
          allowedHosts: IMAGE_ALLOWED_HOSTS,
          maxBytes: options.imageMaxBytes ?? 15 * 1024 * 1024,
          timeoutMs: options.imageTimeoutMs ?? 15_000,
          headers: { Referer: pageUrl.toString() },
        });
        const contentType = headerText(result.headers['content-type']).toLowerCase();
        if (contentType && !contentType.startsWith('image/')) {
          throw new ProductImportError('IMAGE_UNUSABLE', 422, MANUAL_IMAGE_MESSAGE, { fallback: 'manual' });
        }
        return { contentType, body: result.body };
      });
  }

  cleanup(): void {
    this.store.cleanup();
  }

  getImage(owner: string, importId: string, imageId: string, size?: string): Buffer {
    return this.store.readImage(owner, importId, imageId, size === 'thumb' ? 'thumb' : 'full');
  }

  resolveForTryon(owner: string, assetId: string): Buffer {
    return this.store.resolveForTryon(owner, assetId);
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private checkRate(owner: string): void {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(owner) ?? []).filter((time) => time > cutoff);
    if (recent.length >= this.maxPerWindow) {
      const retryMs = Math.max(1000, recent[0]! + this.windowMs - now);
      this.hits.set(owner, recent);
      throw new ProductImportError('RATE_LIMITED', 429, '解析太频繁，请稍后再试，也可以手动上传图片。', {
        retryAfter: Math.ceil(retryMs / 1000),
        fallback: 'manual',
      });
    }
    recent.push(now);
    this.hits.set(owner, recent);
  }

  async importText(owner: string, text: string): Promise<ProductImportResponse> {
    this.checkRate(owner);
    if (typeof text !== 'string' || !text.trim()) {
      throw new ProductImportError('INVALID_LINK', 400, '请粘贴淘宝、天猫或京东商品链接');
    }
    if (text.length > 4000) {
      throw new ProductImportError('INVALID_LINK', 400, '粘贴的内容过长，请只保留商品链接或分享文案');
    }
    const link = extractProductLink(text);
    const entryUrl = canonicalEntryUrl(link.url, link.platform);
    const key = `${owner}|${entryUrl.toString()}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const task = this.withSlot(() => this.performImport(owner, link.platform, entryUrl)).finally(() => {
      if (this.inFlight.get(key) === task) this.inFlight.delete(key);
    });
    this.inFlight.set(key, task);
    return task;
  }

  private async fetchPage(url: URL): Promise<FetchedPage> {
    try {
      return await this.pageFetcher(url);
    } catch (error) {
      if (error instanceof ProductImportError) throw error;
      if (/timeout/i.test(errorMessage(error))) {
        throw new ProductImportError('FETCH_TIMEOUT', 504, '读取商品页超时，请稍后重试或手动上传图片。', {
          fallback: 'manual',
        });
      }
      throw new ProductImportError('UPSTREAM_BLOCKED', 502, '暂时无法读取商品页，请稍后重试或手动上传图片。', {
        fallback: 'manual',
      });
    }
  }

  private statusError(status: number): void {
    if (status === 404 || status === 410) {
      throw new ProductImportError('PRODUCT_NOT_FOUND', 404, '这个商品可能已下架或不存在，请手动上传主图。');
    }
    if (status === 403 || status === 429) {
      throw new ProductImportError('UPSTREAM_BLOCKED', 502, MANUAL_BLOCKED_MESSAGE, { fallback: 'manual' });
    }
    if (status < 200 || status >= 300) {
      throw new ProductImportError('UPSTREAM_BLOCKED', 502, '暂时无法读取商品页，请稍后重试或手动上传图片。', {
        fallback: 'manual',
      });
    }
  }

  private async performImport(
    owner: string,
    initialPlatform: ProductPlatform,
    entryUrl: URL,
  ): Promise<ProductImportResponse> {
    let page = await this.fetchPage(entryUrl);
    this.statusError(page.status);

    let platform = platformForHost(page.finalUrl.hostname) ?? initialPlatform;
    let shareUnwraps = 0;
    while (platform === 'taobao') {
      const share = extractTaobaoShareTarget(page.body.toString('utf8'), page.finalUrl);
      if (!share) break;
      if (share.kind === 'expired') {
        throw new ProductImportError(
          'PRODUCT_NOT_FOUND',
          404,
          '这个商品链接已失效，请重新复制商品链接或手动上传主图。',
        );
      }
      if (share.kind === 'invalid') {
        throw new ProductImportError(
          'PARSE_FAILED',
          422,
          '商品链接跳转信息异常，请重新复制商品链接或手动上传主图。',
          { fallback: 'manual' },
        );
      }
      if (share.kind === 'unsupported') {
        throw new ProductImportError(
          'PARSE_FAILED',
          422,
          '这个商品链接指向的页面不受支持，请重新复制商品链接或手动上传主图。',
          { fallback: 'manual' },
        );
      }
      if (shareUnwraps >= 2) {
        throw new ProductImportError(
          'PARSE_FAILED',
          422,
          '商品链接跳转次数过多，请重新复制商品链接或手动上传主图。',
          { fallback: 'manual' },
        );
      }
      shareUnwraps += 1;
      const targetPlatform = platformForHost(share.url.hostname) ?? 'taobao';
      page = await this.fetchPage(canonicalEntryUrl(share.url, targetPlatform));
      this.statusError(page.status);
      platform = platformForHost(page.finalUrl.hostname) ?? platform;
    }

    if (platform === 'jd' && page.finalUrl.hostname === 'item.jd.com') {
      const mobileUrl = canonicalEntryUrl(page.finalUrl, 'jd');
      if (mobileUrl.toString() !== page.finalUrl.toString()) {
        const mobilePage = await this.fetchPage(mobileUrl);
        if (mobilePage.status >= 200 && mobilePage.status < 300) {
          page = mobilePage;
          platform = 'jd';
        }
      }
    }

    const contentType = headerText(page.headers['content-type']).toLowerCase();
    if (contentType && !/text\/html|application\/xhtml\+xml/.test(contentType)) {
      throw new ProductImportError('PARSE_FAILED', 422, '商品页返回的内容不是网页，请手动上传主图。', {
        fallback: 'manual',
      });
    }

    const adapter = this.adapters[platform] ?? ((html: string, url: URL) => parsePlatformPage(platform, html, url));
    let parsed: AdapterResult;
    try {
      parsed = adapter(page.body.toString('utf8'), page.finalUrl);
    } catch {
      throw new ProductImportError('PARSE_FAILED', 422, MANUAL_PARSE_MESSAGE, { fallback: 'manual' });
    }

    if (parsed.status === 'blocked') {
      throw new ProductImportError('UPSTREAM_BLOCKED', 502, MANUAL_BLOCKED_MESSAGE, { fallback: 'manual' });
    }
    if (parsed.status === 'not_found') {
      throw new ProductImportError('PRODUCT_NOT_FOUND', 404, '这个商品可能已下架或不存在，请手动上传主图。');
    }
    if (parsed.status !== 'ok' || parsed.images.length === 0) {
      throw new ProductImportError('PARSE_FAILED', 422, MANUAL_PARSE_MESSAGE, { fallback: 'manual' });
    }

    const processed: ProcessedProductImage[] = [];
    const hashes = new Set<string>();
    for (const candidateUrl of parsed.images.slice(0, this.candidateLimit)) {
      if (processed.length >= this.candidateLimit) break;
      let candidate: URL;
      try {
        candidate = new URL(candidateUrl);
      } catch {
        continue;
      }
      let fetched: FetchedImage;
      try {
        fetched = await this.imageFetcher(candidate, page.finalUrl);
      } catch {
        continue;
      }
      if (fetched.contentType && !fetched.contentType.toLowerCase().startsWith('image/')) continue;
      try {
        const image = await processProductImage(fetched.body);
        if (hashes.has(image.hash)) continue;
        hashes.add(image.hash);
        processed.push(image);
      } catch {
        // 单张图片损坏或格式不支持时跳过，继续尝试后续候选图。
      }
    }

    if (processed.length === 0) {
      throw new ProductImportError('IMAGE_UNUSABLE', 422, MANUAL_IMAGE_MESSAGE, { fallback: 'manual' });
    }

    this.store.cleanup();
    const stored = this.store.create(owner, platform, parsed.title || '商品主图', processed);
    return {
      id: stored.id,
      platform: stored.platform,
      title: stored.title,
      expiresAt: new Date(stored.expiresAt).toISOString(),
      candidates: stored.images.map((image) => ({
        id: image.id,
        imageUrl: `/api/product-imports/${stored.id}/images/${image.id}`,
        thumbUrl: `/api/product-imports/${stored.id}/images/${image.id}?size=thumb`,
        width: image.width,
        height: image.height,
      })),
    };
  }
}
