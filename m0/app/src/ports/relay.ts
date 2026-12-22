import type { RelayParamsSpec, RelayVersion } from '../../../src/core/relay.ts';

export type RelayImageRef =
  | { kind: 'file'; path: string }
  | { kind: 'asset'; path: string };

export interface RelayHttpResult {
  ok: boolean;
  status: number;
  bodyText: string;
}

export interface RelayDownloadResult {
  ok: boolean;
  status: number;
  path?: string;
  contentType?: string;
  bytes?: number;
  error?: string;
}

export interface KeyStatus {
  keyConfigured: boolean;
  keyHint?: string;
}

/** 原生层实现：Key 不进页面，图片从 App 文件/内置资源读取并注入请求。 */
export interface RelayTransport {
  keyStatus(): Promise<KeyStatus>;
  setKey(key: string): Promise<KeyStatus>;
  clearKey(): Promise<void>;
  submit(input: {
    baseUrl: string;
    spec: RelayParamsSpec;
    images: RelayImageRef[];
    timeoutMs: number;
  }): Promise<RelayHttpResult>;
  status(input: { baseUrl: string; taskId: string; timeoutMs: number }): Promise<RelayHttpResult>;
  /** 下载结果图到 App 私有文件，不携带中转鉴权。 */
  download(input: { url: string; dest: string; timeoutMs: number }): Promise<RelayDownloadResult>;
}

export interface RelaySettingsValues {
  baseUrl?: string;
  model?: string;
  version?: RelayVersion;
}

export interface RelaySettingsPatch {
  apiKey?: string;
  clearApiKey?: boolean;
  baseUrl?: string;
  model?: string;
  version?: RelayVersion | '';
}
