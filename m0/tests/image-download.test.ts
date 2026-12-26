import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { downloadImage, downloadImageBytes } from '../src/image-download.ts';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const NO_WAIT = async () => {};

test('data URL decodes directly without calling fetch', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    throw new Error('data URL 不应走 fetch');
  }) as unknown as typeof fetch;

  const downloaded = await downloadImage(`data:image/png;base64,${PNG_BYTES.toString('base64')}`, { fetchImpl });
  assert.deepEqual(downloaded.bytes, PNG_BYTES);
  assert.equal(downloaded.contentType, 'image/png');
  assert.equal(calls, 0);
});

test('retries when the connection is terminated and succeeds on a fresh connection', async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    if (requests === 1) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG_BYTES.length) });
    res.end(PNG_BYTES);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const downloaded = await downloadImage(`http://127.0.0.1:${port}/result.png`, {
      retryDelayMs: 1,
      sleepImpl: NO_WAIT,
    });
    assert.deepEqual(downloaded.bytes, PNG_BYTES);
    assert.equal(downloaded.contentType, 'image/png');
    assert.equal(requests, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('stalled response body triggers idle timeout and retries', async () => {
  let calls = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    if (calls === 1) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener(
            'abort',
            () => controller.error(init.signal?.reason ?? new Error('aborted')),
            { once: true },
          );
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return new Response(new Uint8Array(PNG_BYTES), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  }) as unknown as typeof fetch;

  const bytes = await downloadImageBytes('https://cdn.invalid/slow.png', {
    fetchImpl,
    idleTimeoutMs: 20,
    retryDelayMs: 1,
    sleepImpl: NO_WAIT,
  });
  assert.deepEqual(bytes, PNG_BYTES);
  assert.equal(calls, 2);
});

test('does not retry on HTTP 404', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  await assert.rejects(
    downloadImageBytes('https://cdn.invalid/missing.png', { fetchImpl, retryDelayMs: 1, sleepImpl: NO_WAIT }),
    /下载结果图片失败 HTTP 404/,
  );
  assert.equal(calls, 1);
});

test('oversized content-length is rejected without retry', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response('x'.repeat(20), { status: 200, headers: { 'content-length': '20' } });
  }) as unknown as typeof fetch;

  await assert.rejects(
    downloadImageBytes('https://cdn.invalid/big.png', {
      fetchImpl,
      maxBytes: 16,
      retryDelayMs: 1,
      sleepImpl: NO_WAIT,
    }),
    /下载的结果图片超过 16 字节 限制/,
  );
  assert.equal(calls, 1);
});

test('oversized streamed body without content-length is rejected without retry', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
  }) as unknown as typeof fetch;

  await assert.rejects(
    downloadImageBytes('https://cdn.invalid/big-stream.png', {
      fetchImpl,
      maxBytes: 16,
      retryDelayMs: 1,
      sleepImpl: NO_WAIT,
    }),
    /下载的结果图片超过 16 字节 限制/,
  );
  assert.equal(calls, 1);
});

test('retries exhausted keep the matching label and report the attempt count', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    throw new TypeError('terminated');
  }) as unknown as typeof fetch;

  await assert.rejects(
    downloadImageBytes('https://cdn.invalid/result.png', {
      fetchImpl,
      label: '生成图片',
      maxAttempts: 3,
      retryDelayMs: 1,
      sleepImpl: NO_WAIT,
    }),
    /下载生成图片失败（已尝试 3 次）：terminated/,
  );
  assert.equal(calls, 3);
});

test('retryable HTTP status recovers on the next attempt', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) return new Response('busy', { status: 503 });
    return new Response(new Uint8Array(PNG_BYTES), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  }) as unknown as typeof fetch;

  const bytes = await downloadImageBytes('https://cdn.invalid/retry.png', {
    fetchImpl,
    retryDelayMs: 1,
    sleepImpl: NO_WAIT,
  });
  assert.deepEqual(bytes, PNG_BYTES);
  assert.equal(calls, 2);
});