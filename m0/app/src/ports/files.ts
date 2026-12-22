export interface FileStore {
  readText(path: string): Promise<string | null>;
  /** 原子替换；失败时不应留下损坏的旧记录。 */
  writeText(path: string, text: string): Promise<void>;
  /** 固定路径的图片写入，写入后不再原地覆盖同名图片。 */
  writeBytes(path: string, bytes: Uint8Array, mime: string): Promise<void>;
  readBase64(path: string): Promise<string | null>;
  deleteFile(path: string): Promise<void>;
  deleteDirectory(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  /** WebView 可直接加载的地址；原生端使用 convertFileSrc，浏览器端使用 blob URL。 */
  displayUrl(path: string): string;
  /** 导出/分享用的原始 file URI。 */
  fileUri(path: string): Promise<string>;
}
