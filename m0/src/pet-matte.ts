import { RunBlockedError } from './run-service.ts';

/** 内部抠图服务地址（deploy/matte，rembg 本地推理）；不调用任何外部 AI 接口。 */
export function petMatteUrl(): string | undefined {
  const raw = process.env.MATTE_URL?.trim();
  return raw ? raw.replace(/\/+$/, '') : undefined;
}

export function assertPetMatteReady(): void {
  if (!petMatteUrl()) {
    throw new RunBlockedError('生成桌宠皮肤需要抠图服务：请部署 matte 服务并配置 MATTE_URL');
  }
}

/** 把一张人物图 POST 给内部 matte 服务，拿回同尺寸 RGBA PNG。 */
export async function mattePetPng(png: Buffer, options: { timeoutMs?: number } = {}): Promise<Buffer> {
  const base = petMatteUrl();
  if (!base) throw new RunBlockedError('生成桌宠皮肤需要抠图服务：请部署 matte 服务并配置 MATTE_URL');
  const timeoutMs = options.timeoutMs ?? 180_000;
  let response: Response;
  try {
    response = await fetch(`${base}/matte`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: new Uint8Array(png),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`抠图服务调用失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`抠图服务返回 ${response.status}${detail ? `：${detail}` : ''}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('抠图服务返回了空图片');
  return bytes;
}
