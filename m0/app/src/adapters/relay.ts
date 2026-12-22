import { registerPlugin } from '@capacitor/core';
import type { RelayParamsSpec } from '../../../src/core/relay.ts';
import type {
  KeyStatus,
  RelayDownloadResult,
  RelayHttpResult,
  RelayImageRef,
  RelayTransport,
} from '../ports/relay.ts';
import type { FileStore } from '../ports/files.ts';
import { bytesFromDataUrl, newId } from '../util.ts';

interface RelayBridgePlugin {
  getKeyStatus(): Promise<KeyStatus>;
  setKey(options: { key: string }): Promise<KeyStatus>;
  clearKey(): Promise<void>;
  submit(options: {
    baseUrl: string;
    model: string;
    prompt: string;
    banana: boolean;
    versionParam?: string;
    aspectRatio: string;
    resolution: string;
    quality: string;
    images: RelayImageRef[];
    timeoutMs: number;
  }): Promise<RelayHttpResult>;
  status(options: { baseUrl: string; taskId: string; timeoutMs: number }): Promise<RelayHttpResult>;
  download(options: { url: string; dest: string; timeoutMs: number }): Promise<RelayDownloadResult>;
}

const RelayBridge = registerPlugin<RelayBridgePlugin>('RelayBridge');

/** Android 原生插件：Key 只存在 Keystore 保护的本机存储里，图片由原生层读取。 */
export class NativeRelayTransport implements RelayTransport {
  keyStatus(): Promise<KeyStatus> {
    return RelayBridge.getKeyStatus();
  }

  setKey(key: string): Promise<KeyStatus> {
    return RelayBridge.setKey({ key });
  }

  clearKey(): Promise<void> {
    return RelayBridge.clearKey();
  }

  submit(input: { baseUrl: string; spec: RelayParamsSpec; images: RelayImageRef[]; timeoutMs: number }): Promise<RelayHttpResult> {
    return RelayBridge.submit({
      baseUrl: input.baseUrl,
      model: input.spec.model,
      prompt: input.spec.prompt,
      banana: input.spec.banana,
      versionParam: input.spec.versionParam,
      aspectRatio: input.spec.aspectRatio,
      resolution: input.spec.resolution,
      quality: input.spec.quality,
      images: input.images,
      timeoutMs: input.timeoutMs,
    });
  }

  status(input: { baseUrl: string; taskId: string; timeoutMs: number }): Promise<RelayHttpResult> {
    return RelayBridge.status(input);
  }

  download(input: { url: string; dest: string; timeoutMs: number }): Promise<RelayDownloadResult> {
    return RelayBridge.download(input);
  }
}

interface FakeTask {
  polls: number;
  success: boolean;
}

/**
 * 浏览器开发/测试用的假中转：不联网、不花钱，第一次查询就完成并返回一张演示图。
 * 它只用来检查界面与服务流程，不能代表真实中转行为。
 */
export class FakeRelayTransport implements RelayTransport {
  private key = '';
  private tasks = new Map<string, FakeTask>();
  private downloads = new Map<string, RelayDownloadResult>();

  constructor(private readonly files: FileStore) {}

  async keyStatus(): Promise<KeyStatus> {
    return {
      keyConfigured: Boolean(this.key),
      keyHint: this.key.length > 4 ? `尾号 ${this.key.slice(-4)}` : undefined,
    };
  }

  async setKey(key: string): Promise<KeyStatus> {
    this.key = key.trim();
    return this.keyStatus();
  }

  async clearKey(): Promise<void> {
    this.key = '';
  }

  async submit(input: { baseUrl: string; spec: RelayParamsSpec; images: RelayImageRef[]; timeoutMs: number }): Promise<RelayHttpResult> {
    if (!this.key) return { ok: false, status: 401, bodyText: JSON.stringify({ error: '请先填写中转 API Key' }) };
    const taskId = newId('fake-task');
    this.tasks.set(taskId, { polls: 0, success: true });
    return { ok: true, status: 200, bodyText: JSON.stringify({ code: 200, data: { task_id: taskId } }) };
  }

  async status(input: { baseUrl: string; taskId: string; timeoutMs: number }): Promise<RelayHttpResult> {
    const task = this.tasks.get(input.taskId);
    if (!task) return { ok: false, status: 404, bodyText: JSON.stringify({ error: '任务不存在' }) };
    task.polls += 1;
    const done = task.polls >= 1;
    return {
      ok: true,
      status: 200,
      bodyText: JSON.stringify({
        code: 200,
        data: done
          ? {
              state: task.success ? 'success' : 'failed',
              is_final: true,
              result_url: `https://fake.invalid/result/${input.taskId}.jpg`,
              cost: 0.05,
              duration_seconds: 1,
            }
          : { state: 'running', is_final: false },
      }),
    };
  }

  async download(input: { url: string; dest: string; timeoutMs: number }): Promise<RelayDownloadResult> {
    if (this.downloads.has(input.url)) return this.downloads.get(input.url)!;
    const dataUrl = makePlaceholder();
    const { bytes } = bytesFromDataUrl(dataUrl);
    await this.files.writeBytes(input.dest, bytes, 'image/jpeg');
    const result: RelayDownloadResult = { ok: true, status: 200, path: input.dest, contentType: 'image/jpeg', bytes: bytes.length };
    this.downloads.set(input.url, result);
    return result;
  }
}

function makePlaceholder(): string {
  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 900;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('当前浏览器无法生成演示图');
  const gradient = ctx.createLinearGradient(0, 0, 600, 900);
  gradient.addColorStop(0, '#1d2942');
  gradient.addColorStop(1, '#402438');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 600, 900);
  ctx.fillStyle = '#e8eaf0';
  ctx.font = 'bold 40px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('演示结果', 300, 430);
  ctx.font = '24px system-ui, sans-serif';
  ctx.fillStyle = '#9fb0d0';
  ctx.fillText('浏览器假中转 · 未产生费用', 300, 480);
  return canvas.toDataURL('image/jpeg', 0.85);
}
