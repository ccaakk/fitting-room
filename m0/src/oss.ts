import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import OSS from 'ali-oss';
import type { OssConfig } from './config.ts';

export interface SignedAsset {
  key: string;
  url: string;
}

export class OssAssetStore {
  private readonly client: OSS;
  private readonly cache = new Map<string, Promise<SignedAsset>>();

  constructor(
    private readonly oss: OssConfig,
    private readonly ttlSeconds: number,
  ) {
    this.client = new OSS({
      region: oss.region,
      secure: true,
      bucket: oss.bucket,
      accessKeyId: oss.accessKeyId,
      accessKeySecret: oss.accessKeySecret,
      ...(oss.stsToken ? { stsToken: oss.stsToken } : {}),
    });
  }

  uploadAndSign(filePath: string): Promise<SignedAsset> {
    const cached = this.cache.get(filePath);
    if (cached) return cached;

    const pending = this.doUploadAndSign(filePath);
    this.cache.set(filePath, pending);
    return pending;
  }

  private async doUploadAndSign(filePath: string): Promise<SignedAsset> {
    const bytes = readFileSync(filePath);
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const safeName = basename(filePath).replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `${this.oss.prefix}/samples/${digest}-${safeName}`;

    await this.client.put(key, bytes);
    const url = this.client.signatureUrl(key, { expires: this.ttlSeconds });
    return { key, url };
  }
}
