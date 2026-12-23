import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductImportError } from '../src/product-import/errors.ts';
import { SafeFetcher, hostAllowed, isPublicAddress } from '../src/product-import/safe-fetch.ts';

function raw(statusCode: number, body = 'ok', headers: Record<string, string> = {}) {
  return { statusCode, headers, body: Buffer.from(body) };
}

function options(overrides: Record<string, unknown> = {}) {
  return { allowedHosts: ['m.tb.cn', 'item.jd.com', 'item.m.jd.com', '.360buyimg.com'], maxBytes: 1024, timeoutMs: 1000, ...overrides };
}

function expectError(fn: () => Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ProductImportError);
    assert.equal(error.code, code);
    return true;
  });
}

test('isPublicAddress rejects private, loopback, link-local and mapped addresses', () => {
  for (const address of [
    '93.184.216.34',
    '2606:2800:220:1:248:1893:25c8:1946',
    '8.8.8.8',
  ]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '192.0.2.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    'not-an-ip',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('hostAllowed only matches exact hosts or explicit dot suffixes', () => {
  assert.equal(hostAllowed('item.jd.com', ['item.jd.com']), true);
  assert.equal(hostAllowed('item.jd.com', ['.jd.com']), true);
  assert.equal(hostAllowed('img13.360buyimg.com', ['.360buyimg.com']), true);
  assert.equal(hostAllowed('evil-jd.com', ['.jd.com']), false);
  assert.equal(hostAllowed('jd.com.evil.test', ['.jd.com']), false);
  assert.equal(hostAllowed('item.jd.com', ['.item.jd.com']), false);
});

test('SafeFetcher rejects a private resolved address before sending anything', async () => {
  let sends = 0;
  const fetcher = new SafeFetcher({
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    send: async () => {
      sends += 1;
      return raw(200);
    },
  });

  await expectError(
    () => fetcher.fetch(new URL('https://item.jd.com/1.html'), options()),
    'INVALID_LINK',
  );
  assert.equal(sends, 0);
});

test('SafeFetcher rejects mixed public and private DNS results', async () => {
  let sends = 0;
  const fetcher = new SafeFetcher({
    resolve: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.8', family: 4 },
    ],
    send: async () => {
      sends += 1;
      return raw(200);
    },
  });

  await expectError(
    () => fetcher.fetch(new URL('https://item.jd.com/1.html'), options()),
    'INVALID_LINK',
  );
  assert.equal(sends, 0);
});

test('SafeFetcher passes a pinned lookup for the validated public address', async () => {
  let pinned: { address?: string; family?: number } = {};
  const fetcher = new SafeFetcher({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async (url, opts) => {
      pinned = await new Promise((resolve) => {
        opts.lookup(url.hostname, {}, (error, address, family) => {
          resolve({ address: error ? undefined : address, family: error ? undefined : family });
        });
      });
      return raw(200, 'hello');
    },
  });

  const result = await fetcher.fetch(new URL('https://item.jd.com/1.html'), options());
  assert.equal(result.body.toString(), 'hello');
  assert.equal(result.finalUrl.toString(), 'https://item.jd.com/1.html');
  assert.equal(pinned.address, '93.184.216.34');
  assert.equal(pinned.family, 4);
});

test('SafeFetcher follows allowed redirects and validates every hop', async () => {
  const calls: string[] = [];
  const fetcher = new SafeFetcher({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async (url) => {
      calls.push(url.toString());
      if (calls.length === 1) return raw(302, '', { location: 'https://item.jd.com/123.html' });
      return raw(200, 'product');
    },
  });

  const result = await fetcher.fetch(new URL('https://m.tb.cn/h.abc'), options());
  assert.equal(result.body.toString(), 'product');
  assert.equal(result.finalUrl.toString(), 'https://item.jd.com/123.html');
  assert.deepEqual(calls, ['https://m.tb.cn/h.abc', 'https://item.jd.com/123.html']);
});

test('SafeFetcher refuses cross-host, private, downgrade and too-many redirects without a second call', async () => {
  let sends = 0;
  const redirecting = (location: string) =>
    new SafeFetcher({
      resolve: async (host) =>
        host === 'evil.test'
          ? [{ address: '10.0.0.5', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }],
      send: async () => {
        sends += 1;
        return raw(302, '', { location });
      },
    });

  await expectError(
    () => redirecting('https://evil.test/x').fetch(new URL('https://m.tb.cn/h.abc'), options()),
    'INVALID_LINK',
  );
  assert.equal(sends, 1);

  sends = 0;
  await expectError(
    () =>
      redirecting('https://evil.test/x').fetch(
        new URL('https://m.tb.cn/h.abc'),
        options({ allowedHosts: ['m.tb.cn', 'evil.test'] }),
      ),
    'INVALID_LINK',
  );
  assert.equal(sends, 1);

  sends = 0;
  await expectError(
    () => redirecting('http://m.tb.cn/h.abc').fetch(new URL('https://m.tb.cn/h.abc'), options()),
    'INVALID_LINK',
  );
  assert.equal(sends, 1);

  sends = 0;
  const looping = new SafeFetcher({
    maxRedirects: 2,
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async () => {
      sends += 1;
      return raw(302, '', { location: 'https://m.tb.cn/h.abc' });
    },
  });
  await expectError(
    () => looping.fetch(new URL('https://m.tb.cn/h.abc'), options()),
    'INVALID_LINK',
  );
  assert.equal(sends, 3);
});

test('SafeFetcher rejects oversized bodies and compressed responses', async () => {
  const big = new SafeFetcher({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async () => raw(200, 'x'.repeat(2048)),
  });
  await expectError(
    () => big.fetch(new URL('https://item.jd.com/1.html'), options()),
    'PARSE_FAILED',
  );

  const compressed = new SafeFetcher({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async () => raw(200, 'ok', { 'content-encoding': 'gzip' }),
  });
  await expectError(
    () => compressed.fetch(new URL('https://item.jd.com/1.html'), options()),
    'PARSE_FAILED',
  );
});

test('SafeFetcher maps send timeouts and network failures to stable errors', async () => {
  const timeout = new SafeFetcher({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async () => {
      throw new Error('request timeout');
    },
  });
  await expectError(
    () => timeout.fetch(new URL('https://item.jd.com/1.html'), options()),
    'FETCH_TIMEOUT',
  );

  const failed = new SafeFetcher({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async () => {
      throw new Error('ECONNRESET');
    },
  });
  await expectError(
    () => failed.fetch(new URL('https://item.jd.com/1.html'), options()),
    'UPSTREAM_BLOCKED',
  );
});
