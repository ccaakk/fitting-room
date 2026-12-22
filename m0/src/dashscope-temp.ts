import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { asRecord, errorSnippet, requestJson } from './http.ts';

/** OutfitAnyone-Plus input limit. */
export const BAILIAN_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface DashScopeTempConfig {
  apiKey: string;
  baseUrl: string;
}

export interface UploadPolicy {
  policy: string;
  signature: string;
  uploadDir: string;
  uploadHost: string;
  ossAccessKeyId: string;
  xOssObjectAcl: string;
  xOssForbidOverwrite: string;
  expireInSeconds: number;
  maxFileSizeMb: number;
}

export interface TempAsset {
  key: string;
  url: string;
}

const UPLOAD_POLICY_FIELDS = {
  policy: 'policy',
  signature: 'signature',
  uploadDir: 'upload_dir',
  uploadHost: 'upload_host',
  ossAccessKeyId: 'oss_access_key_id',
  xOssObjectAcl: 'x_oss_object_acl',
  xOssForbidOverwrite: 'x_oss_forbid_overwrite',
} as const;

function requireString(data: Record<string, unknown>, sourceKey: string, label: string): string {
  const value = data[sourceKey];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`百炼临时上传凭证缺少 ${label}`);
  }
  return value;
}

function requirePositiveNumber(data: Record<string, unknown>, sourceKey: string, label: string): number {
  const raw = data[sourceKey];
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`百炼临时上传凭证的 ${label} 无效`);
  }
  return value;
}

export function buildPolicyUrl(baseUrl: string, model: string): string {
  const trimmed = model.trim();
  if (!trimmed) throw new Error('百炼临时上传需要模型名');
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/uploads?action=getPolicy&model=${encodeURIComponent(trimmed)}`;
}

export function parseUploadPolicy(json: unknown): UploadPolicy {
  const data = asRecord(asRecord(json)?.data);
  if (!data) throw new Error('百炼临时上传凭证响应中没有 data');

  const strings = {} as Record<keyof typeof UPLOAD_POLICY_FIELDS, string>;
  for (const [field, sourceKey] of Object.entries(UPLOAD_POLICY_FIELDS) as Array<
    [keyof typeof UPLOAD_POLICY_FIELDS, string]
  >) {
    strings[field] = requireString(data, sourceKey, sourceKey);
  }

  let uploadHost: URL;
  try {
    uploadHost = new URL(strings.uploadHost);
  } catch {
    throw new Error('百炼临时上传凭证的 upload_host 不是合法 URL');
  }
  if (uploadHost.protocol !== 'https:') {
    throw new Error('百炼临时上传凭证的 upload_host 必须是 https');
  }

  return {
    policy: strings.policy,
    signature: strings.signature,
    uploadDir: strings.uploadDir,
    uploadHost: uploadHost.toString(),
    ossAccessKeyId: strings.ossAccessKeyId,
    xOssObjectAcl: strings.xOssObjectAcl,
    xOssForbidOverwrite: strings.xOssForbidOverwrite,
    expireInSeconds: requirePositiveNumber(data, 'expire_in_seconds', 'expire_in_seconds'),
    maxFileSizeMb: requirePositiveNumber(data, 'max_file_size_mb', 'max_file_size_mb'),
  };
}

export function safeObjectBasename(filePath: string): string {
  const raw = basename(filePath).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return raw || 'image';
}

export function buildTempObjectKey(uploadDir: string, filePath: string, bytes: Buffer): string {
  const prefix = uploadDir.trim().replace(/^\/+|\/+$/g, '');
  if (!prefix) throw new Error('百炼临时上传凭证的 upload_dir 为空');
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return `${prefix}/${digest}-${safeObjectBasename(filePath)}`;
}

export function mimeTypeForFile(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.bmp':
      return 'image/bmp';
    case '.heic':
      return 'image/heic';
    default:
      return 'application/octet-stream';
  }
}

/** Text fields in the order documented by DashScope. `file` is appended by buildUploadForm. */
export function buildUploadFields(policy: UploadPolicy, key: string): Array<[string, string]> {
  return [
    ['OSSAccessKeyId', policy.ossAccessKeyId],
    ['Signature', policy.signature],
    ['policy', policy.policy],
    ['x-oss-object-acl', policy.xOssObjectAcl],
    ['x-oss-forbid-overwrite', policy.xOssForbidOverwrite],
    ['key', key],
    ['success_action_status', '200'],
  ];
}

export function buildUploadForm(policy: UploadPolicy, key: string, bytes: Buffer, filename: string): FormData {
  const form = new FormData();
  for (const [name, value] of buildUploadFields(policy, key)) {
    form.append(name, value);
  }
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeTypeForFile(filename) }), filename);
  return form;
}

export class DashScopeTempStore {
  private readonly cache = new Map<string, Promise<TempAsset>>();

  constructor(private readonly config: DashScopeTempConfig) {}

  upload(filePath: string, model: string): Promise<TempAsset> {
    const cacheKey = `${model.trim()}\0${filePath}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const pending = this.doUpload(filePath, model.trim()).catch((error: unknown) => {
      this.cache.delete(cacheKey);
      throw error;
    });
    this.cache.set(cacheKey, pending);
    return pending;
  }

  private async doUpload(filePath: string, model: string): Promise<TempAsset> {
    const bytes = readFileSync(filePath);
    if (bytes.length === 0) throw new Error(`图片 ${safeObjectBasename(filePath)} 为空`);
    if (bytes.length > BAILIAN_MAX_IMAGE_BYTES) {
      throw new Error(`图片 ${safeObjectBasename(filePath)} 超过百炼 5MB 上限`);
    }

    const policyResponse = await requestJson(
      buildPolicyUrl(this.config.baseUrl, model),
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
      },
      30_000,
    );
    if (!policyResponse.ok) {
      throw new Error(`获取百炼临时上传凭证失败 HTTP ${policyResponse.status}: ${errorSnippet(policyResponse)}`);
    }

    const policy = parseUploadPolicy(policyResponse.json);
    if (bytes.length > policy.maxFileSizeMb * 1024 * 1024) {
      throw new Error(`图片 ${safeObjectBasename(filePath)} 超过上传凭证允许的 ${policy.maxFileSizeMb}MB`);
    }

    const key = buildTempObjectKey(policy.uploadDir, filePath, bytes);
    const form = buildUploadForm(policy, key, bytes, safeObjectBasename(filePath));

    let uploadResponse: Response;
    try {
      uploadResponse = await fetch(policy.uploadHost, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`上传到百炼临时存储失败：${message}`);
    }

    const responseText = await uploadResponse.text();
    if (!uploadResponse.ok) {
      throw new Error(
        `上传到百炼临时存储失败 HTTP ${uploadResponse.status}: ${responseText.slice(0, 300)}`,
      );
    }

    return { key, url: `oss://${key}` };
  }
}
