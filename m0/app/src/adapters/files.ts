import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import type { FileStore } from '../ports/files.ts';
import { bytesToBase64 } from '../util.ts';

/** 浏览器开发/测试用：全部数据留在内存，刷新即清空。 */
export class MemoryFileStore implements FileStore {
  private texts = new Map<string, string>();
  private blobs = new Map<string, Blob>();
  private urls = new Map<string, string>();

  async readText(path: string): Promise<string | null> {
    return this.texts.get(path) ?? null;
  }

  async writeText(path: string, text: string): Promise<void> {
    this.texts.set(path, text);
  }

  async writeBytes(path: string, bytes: Uint8Array, mime: string): Promise<void> {
    this.blobs.set(path, new Blob([bytes as BlobPart], { type: mime }));
  }

  async readBase64(path: string): Promise<string | null> {
    const blob = this.blobs.get(path);
    if (!blob) return null;
    return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
  }

  async deleteFile(path: string): Promise<void> {
    this.texts.delete(path);
    this.blobs.delete(path);
  }

  async deleteDirectory(prefix: string): Promise<void> {
    const dir = prefix.replace(/\/+$/, '');
    for (const key of [...this.texts.keys()]) if (key === dir || key.startsWith(`${dir}/`)) this.texts.delete(key);
    for (const key of [...this.blobs.keys()]) if (key === dir || key.startsWith(`${dir}/`)) this.blobs.delete(key);
  }

  async exists(path: string): Promise<boolean> {
    return this.texts.has(path) || this.blobs.has(path);
  }

  async list(prefix: string): Promise<string[]> {
    const dir = prefix.replace(/\/+$/, '');
    return [...this.texts.keys(), ...this.blobs.keys()].filter((key) => key.startsWith(`${dir}/`));
  }

  displayUrl(path: string): string {
    const blob = this.blobs.get(path);
    if (!blob) return '';
    const cached = this.urls.get(path);
    if (cached) return cached;
    const url = URL.createObjectURL(blob);
    this.urls.set(path, url);
    return url;
  }

  async fileUri(path: string): Promise<string> {
    return this.displayUrl(path);
  }

  /** 测试里直接检查图片字节。 */
  bytes(path: string): Blob | undefined {
    return this.blobs.get(path);
  }
}

/** Capacitor Filesystem，Directory.Data 对应 Android 的 App 私有 files 目录。 */
export class CapacitorFileStore implements FileStore {
  private baseUri = '';

  async init(): Promise<void> {
    const result = await Filesystem.getUri({ path: '', directory: Directory.Data });
    this.baseUri = result.uri.endsWith('/') ? result.uri : `${result.uri}/`;
  }

  private absolute(path: string): string {
    return `${this.baseUri}${path}`;
  }

  async readText(path: string): Promise<string | null> {
    try {
      const result = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 });
      return typeof result.data === 'string' ? result.data : await result.data.text();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async writeText(path: string, text: string): Promise<void> {
    const tmp = `${path}.tmp-${Math.random().toString(36).slice(2, 8)}`;
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      await Filesystem.mkdir({ path: path.slice(0, slash), directory: Directory.Data, recursive: true }).catch(() => undefined);
    }
    await Filesystem.writeFile({ path: tmp, data: text, directory: Directory.Data, encoding: Encoding.UTF8, recursive: true });
    try {
      await Filesystem.rename({ from: tmp, to: path, directory: Directory.Data, toDirectory: Directory.Data });
    } catch {
      // renameTo 在部分 Android 版本不能覆盖旧文件：删掉旧记录再替换；最后才退回直接写。
      await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => undefined);
      try {
        await Filesystem.rename({ from: tmp, to: path, directory: Directory.Data, toDirectory: Directory.Data });
      } catch {
        await Filesystem.writeFile({ path, data: text, directory: Directory.Data, encoding: Encoding.UTF8, recursive: true });
        await Filesystem.deleteFile({ path: tmp, directory: Directory.Data }).catch(() => undefined);
      }
    }
  }

  async writeBytes(path: string, bytes: Uint8Array, _mime: string): Promise<void> {
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      await Filesystem.mkdir({ path: path.slice(0, slash), directory: Directory.Data, recursive: true }).catch(() => undefined);
    }
    await Filesystem.writeFile({ path, data: bytesToBase64(bytes), directory: Directory.Data, recursive: true });
  }

  async readBase64(path: string): Promise<string | null> {
    try {
      const result = await Filesystem.readFile({ path, directory: Directory.Data });
      return typeof result.data === 'string' ? result.data : bytesToBase64(new Uint8Array(await result.data.arrayBuffer()));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async deleteFile(path: string): Promise<void> {
    await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => undefined);
  }

  async deleteDirectory(prefix: string): Promise<void> {
    await Filesystem.rmdir({ path: prefix, directory: Directory.Data, recursive: true }).catch(() => undefined);
  }

  async exists(path: string): Promise<boolean> {
    try {
      await Filesystem.stat({ path, directory: Directory.Data });
      return true;
    } catch {
      return false;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const base = prefix.replace(/\/+$/, '');
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      try {
        const entries = await Filesystem.readdir({ path: dir, directory: Directory.Data });
        for (const entry of entries.files) {
          const child = `${dir}/${entry.name}`;
          if (entry.type === 'directory') await walk(child);
          else out.push(child);
        }
      } catch {
        // 目录不存在时返回空列表。
      }
    };
    await walk(base);
    return out;
  }

  displayUrl(path: string): string {
    return Capacitor.convertFileSrc(this.absolute(path));
  }

  async fileUri(path: string): Promise<string> {
    return this.absolute(path);
  }
}

function isNotFound(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /not exist|not found|ENOENT|no such file/i.test(text);
}
