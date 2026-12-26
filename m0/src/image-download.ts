import { describeError, sleep } from './http.ts';

export interface DownloadImageOptions {
  /** 错误文案里的图片称呼，如 '结果图片' / '生成图片'。 */
  label?: string;
  /** 字节上限；未传或 0 表示不限制。 */
  maxBytes?: number;
  /** 总尝试次数（含首次），默认 3。 */
  maxAttempts?: number;
  /** 等到响应头的超时，默认 30 秒。 */
  headersTimeoutMs?: number;
  /** 读响应体时两次数据之间的最大空闲时长，默认 30 秒；收到数据就重置。 */
  idleTimeoutMs?: number;
  /** 单次尝试的硬上限，默认 180 秒。 */
  totalTimeoutMs?: number;
  /** 重试前退避基数，默认 800ms，按次数线性增长并带少量抖动。 */
  retryDelayMs?: number;
  /** 测试注入；默认走全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入；默认走 http.ts 的 sleep。 */
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface DownloadedImage {
  bytes: Buffer;
  /** 响应头或 data URL 里声明的 Content-Type（未归一化）。 */
  contentType?: string;
}

/** 本模块自己判定的失败；retryable=false 的尝试不会被重试。 */
class DownloadAttemptError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'DownloadAttemptError';
  }
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 180_000;
const DEFAULT_RETRY_DELAY_MS = 800;

function describeDuration(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
}

function describeLimit(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024);
  return Number.isInteger(mb) && mb > 0 ? `${mb}MB` : `${maxBytes} 字节`;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function decodeDataUrl(url: string): DownloadedImage {
  const comma = url.indexOf(',');
  if (comma < 0) throw new Error('data URL 格式无效');
  const header = url.slice(0, comma);
  const payload = url.slice(comma + 1);
  const mediaType = header.slice(5).split(';')[0]?.trim();
  const bytes = /;base64/i.test(header)
    ? Buffer.from(payload.replace(/\s+/g, ''), 'base64')
    : Buffer.from(decodeURIComponent(payload), 'utf8');
  return { bytes, contentType: mediaType || undefined };
}

function checkSize(bytes: Buffer, label: string, maxBytes: number): void {
  if (bytes.length === 0) throw new Error(`下载${label}为空`);
  if (maxBytes > 0 && bytes.length > maxBytes) {
    throw new Error(`下载的${label}超过 ${describeLimit(maxBytes)} 限制`);
  }
}

interface AttemptConfig {
  label: string;
  maxBytes: number;
  headersTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
}

/** 单次下载尝试：流式读 body，空闲超时 + 单次总时限，超限立即中止。 */
async function attemptOnce(
  url: string,
  fetchImpl: typeof fetch,
  config: AttemptConfig,
): Promise<DownloadedImage> {
  const { label, maxBytes, headersTimeoutMs, idleTimeoutMs, totalTimeoutMs } = config;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abortWith = (message: string) => {
    if (!controller.signal.aborted) controller.abort(new Error(message));
  };
  const arm = (ms: number, message: string) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => abortWith(message), ms);
    timer.unref();
  };
  const totalTimer = setTimeout(
    () => abortWith(`下载超时（超过 ${describeDuration(totalTimeoutMs)}）`),
    totalTimeoutMs,
  );
  totalTimer.unref();
  arm(headersTimeoutMs, `等待响应超时（${describeDuration(headersTimeoutMs)}）`);

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, { signal: controller.signal });
    } catch (error) {
      // 连接被中途断开（undici 的 terminated / ECONNRESET 等）或本次尝试超时，交给外层重试。
      if (error instanceof Error) throw error;
      throw new Error(String(error));
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (!isRetryableStatus(response.status)) {
        throw new DownloadAttemptError(`下载${label}失败 HTTP ${response.status}`, false);
      }
      throw new DownloadAttemptError(`HTTP ${response.status}`, true);
    }

    const contentType = response.headers.get('content-type') ?? undefined;
    const declared = Number(response.headers.get('content-length'));
    if (maxBytes > 0 && Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new DownloadAttemptError(`下载的${label}超过 ${describeLimit(maxBytes)} 限制`, false);
    }

    const body = response.body;
    if (!body) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) throw new DownloadAttemptError(`下载${label}为空`, true);
      if (maxBytes > 0 && bytes.length > maxBytes) {
        throw new DownloadAttemptError(`下载的${label}超过 ${describeLimit(maxBytes)} 限制`, false);
      }
      return { bytes, contentType };
    }

    arm(idleTimeoutMs, `读取超时（${describeDuration(idleTimeoutMs)} 无数据）`);
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (maxBytes > 0 && total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new DownloadAttemptError(`下载的${label}超过 ${describeLimit(maxBytes)} 限制`, false);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      arm(idleTimeoutMs, `读取超时（${describeDuration(idleTimeoutMs)} 无数据）`);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length === 0) throw new DownloadAttemptError(`下载${label}为空`, true);
    return { bytes, contentType };
  } finally {
    if (timer) clearTimeout(timer);
    clearTimeout(totalTimer);
  }
}

/**
 * 下载生成结果图字节：data URL 直接解码；网络下载按瞬时错误自动重试，
 * 流式读取带空闲超时，避免"慢但在下"的大图被总时限一刀切。
 */
export async function downloadImage(
  url: string,
  options: DownloadImageOptions = {},
): Promise<DownloadedImage> {
  const label = options.label ?? '结果图片';
  const maxBytes = options.maxBytes && options.maxBytes > 0 ? options.maxBytes : 0;

  if (/^data:/i.test(url)) {
    const decoded = decodeDataUrl(url);
    checkSize(decoded.bytes, label, maxBytes);
    return decoded;
  }

  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? sleep;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const config: AttemptConfig = {
    label,
    maxBytes,
    headersTimeoutMs: options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    totalTimeoutMs: options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS,
  };

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await attemptOnce(url, fetchImpl, config);
    } catch (error) {
      if (error instanceof DownloadAttemptError && !error.retryable) {
        throw new Error(error.message);
      }
      lastError = error;
      if (attempt < maxAttempts) {
        const backoff = retryDelayMs * attempt + Math.floor(Math.random() * Math.max(1, retryDelayMs / 2));
        await sleepImpl(backoff);
      }
    }
  }

  const attemptsNote = maxAttempts > 1 ? `（已尝试 ${maxAttempts} 次）` : '';
  throw new Error(`下载${label}失败${attemptsNote}：${describeError(lastError)}`);
}

/** 只要字节的调用方用这个；需要 Content-Type 兜底的用 downloadImage。 */
export async function downloadImageBytes(url: string, options: DownloadImageOptions = {}): Promise<Buffer> {
  return (await downloadImage(url, options)).bytes;
}