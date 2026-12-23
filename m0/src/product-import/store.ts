import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ProductImportError } from './errors.ts';
import type { ProductPlatform } from './links.ts';
import type { ProcessedProductImage } from './images.ts';

const IMPORT_ID_PATTERN = /^pi_[0-9a-f]{16}$/;
const IMAGE_ID_PATTERN = /^im_[1-9]\d*$/;
const DEFAULT_TTL_MS = 30 * 60_000;

export interface StoredImageMeta {
  id: string;
  width: number;
  height: number;
}

export interface StoredImport {
  id: string;
  owner: string;
  platform: ProductPlatform;
  title: string;
  createdAt: number;
  expiresAt: number;
  images: StoredImageMeta[];
}

export interface ProductImportStoreOptions {
  ttlMs?: number;
  now?: () => number;
}

function parseManifest(raw: unknown): StoredImport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || !IMPORT_ID_PATTERN.test(record.id)) return undefined;
  if (typeof record.owner !== 'string') return undefined;
  if (record.platform !== 'taobao' && record.platform !== 'jd') return undefined;
  if (typeof record.title !== 'string') return undefined;
  if (typeof record.createdAt !== 'number' || typeof record.expiresAt !== 'number') return undefined;
  if (!Array.isArray(record.images)) return undefined;
  const images: StoredImageMeta[] = [];
  for (const item of record.images) {
    if (!item || typeof item !== 'object') return undefined;
    const image = item as Record<string, unknown>;
    if (typeof image.id !== 'string' || !IMAGE_ID_PATTERN.test(image.id)) return undefined;
    if (typeof image.width !== 'number' || typeof image.height !== 'number') return undefined;
    images.push({ id: image.id, width: image.width, height: image.height });
  }
  if (images.length === 0) return undefined;
  return {
    id: record.id,
    owner: record.owner,
    platform: record.platform,
    title: record.title,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    images,
  };
}

/**
 * 商品主图临时资产：每个导入一个目录，含 manifest、主图和缩略图。
 * 按 owner 隔离，默认 30 分钟过期；只保存规范化后的 JPEG，不保存商品页和原始外链。
 */
export class ProductImportStore {
  readonly rootDir: string;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(rootDir: string, options: ProductImportStoreOptions = {}) {
    this.rootDir = resolve(rootDir);
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  create(owner: string, platform: ProductPlatform, title: string, images: ProcessedProductImage[]): StoredImport {
    if (images.length === 0) throw new Error('没有可保存的图片');
    const id = `pi_${randomBytes(8).toString('hex')}`;
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlMs;
    const dir = join(this.rootDir, id);
    mkdirSync(dir, { recursive: true });

    const metas: StoredImageMeta[] = images.map((image, index) => {
      const imageId = `im_${index + 1}`;
      writeFileSync(join(dir, `${imageId}.jpg`), image.full);
      writeFileSync(join(dir, `${imageId}.thumb.jpg`), image.thumb);
      return { id: imageId, width: image.width, height: image.height };
    });

    const meta: StoredImport = {
      id,
      owner,
      platform,
      title: title.slice(0, 120),
      createdAt,
      expiresAt,
      images: metas,
    };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(meta));
    return meta;
  }

  lookup(owner: string, importId: string): { meta: StoredImport; expired: boolean } | undefined {
    if (!IMPORT_ID_PATTERN.test(importId)) return undefined;
    const manifestPath = join(this.rootDir, importId, 'manifest.json');
    if (!existsSync(manifestPath)) return undefined;
    let meta: StoredImport | undefined;
    try {
      meta = parseManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    } catch {
      return undefined;
    }
    if (!meta || meta.id !== importId || meta.owner !== owner) return undefined;
    return { meta, expired: this.now() >= meta.expiresAt };
  }

  private requireLive(owner: string, importId: string): StoredImport {
    const found = this.lookup(owner, importId);
    if (!found) {
      throw new ProductImportError('IMPORT_NOT_FOUND', 404, '解析结果不存在，请重新解析商品链接');
    }
    if (found.expired) {
      throw new ProductImportError(
        'IMPORT_EXPIRED',
        410,
        '解析结果已过期，请重新解析或手动上传图片',
        { fallback: 'manual' },
      );
    }
    return found.meta;
  }

  readImage(owner: string, importId: string, imageId: string, size: 'full' | 'thumb'): Buffer {
    const meta = this.requireLive(owner, importId);
    if (!IMAGE_ID_PATTERN.test(imageId) || !meta.images.some((image) => image.id === imageId)) {
      throw new ProductImportError('IMPORT_NOT_FOUND', 404, '这张主图不存在，请重新解析商品链接');
    }
    const filename = size === 'thumb' ? `${imageId}.thumb.jpg` : `${imageId}.jpg`;
    const filePath = join(this.rootDir, importId, filename);
    if (!existsSync(filePath)) {
      throw new ProductImportError('IMPORT_NOT_FOUND', 404, '这张主图不存在，请重新解析商品链接');
    }
    return readFileSync(filePath);
  }

  /** 解析 <importId>:<imageId>，供试衣接口在名额校验通过后读取完整主图。 */
  resolveForTryon(owner: string, assetId: string): Buffer {
    const parts = assetId.split(':');
    if (parts.length !== 2) {
      throw new ProductImportError('IMPORT_NOT_FOUND', 404, '解析结果不存在，请重新解析商品链接');
    }
    return this.readImage(owner, parts[0]!, parts[1]!, 'full');
  }

  /** 删除过期或清单损坏的临时目录；只处理符合 importId 格式的子目录。 */
  cleanup(): number {
    if (!existsSync(this.rootDir)) return 0;
    let removed = 0;
    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !IMPORT_ID_PATTERN.test(entry.name)) continue;
      const dir = join(this.rootDir, entry.name);
      let shouldRemove = true;
      try {
        const meta = parseManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
        shouldRemove = !meta || this.now() >= meta.expiresAt;
      } catch {
        shouldRemove = true;
      }
      if (shouldRemove) {
        rmSync(dir, { recursive: true, force: true });
        removed += 1;
      }
    }
    return removed;
  }
}
