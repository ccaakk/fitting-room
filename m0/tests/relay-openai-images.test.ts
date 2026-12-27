import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import test from 'node:test';
import type { AppConfig, RelayConfig } from '../src/config.ts';
import { actualRelayCost, buildRelayRequest, runRelayRequest } from '../src/providers/relay-media.ts';
import {
  collectOpenAiImagesUsage,
  extractOpenAiImagesResult,
  extractOpenAiImagesTaskId,
  openAiImagesConcreteSize,
  openAiImagesSize,
  parseOpenAiImagesTaskStatus,
  sanitizeOpenAiImagesResponse,
} from '../src/providers/relay-openai-images.ts';
import type { TestCase } from '../src/types.ts';

const RELAY: RelayConfig = {
  apiKey: 'test-key-123456',
  baseUrl: 'https://relay.example/api',
  model: 'gpt-image-2.6-flare',
  version: 'flare',
  protocol: 'openai-images',
  unitCostCny: 0.3,
};

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const IMAGES = [
  { label: 'person', mime: 'image/jpeg', bytes: Buffer.concat([JPEG_BYTES, Buffer.from('person')]) },
  { label: 'top', mime: 'image/jpeg', bytes: Buffer.concat([JPEG_BYTES, Buffer.from('top-garment')]) },
];

function makeCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    id: 'relay-openai-test',
    provider: 'relay',
    mode: 'single',
    person: { url: 'https://example.com/person.jpg' },
    garmentImages: [
      { asset: { url: 'https://example.com/top.jpg' }, categories: ['tops'], label: '上装' },
    ],
    ...overrides,
  };
}

function makeAppConfig(relay: Partial<RelayConfig> = {}, extra: Partial<AppConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: { ...RELAY, ...relay },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
    ...extra,
  };
}

test('openAiImagesSize maps aspect ratios to standard gpt-image sizes', () => {
  assert.equal(openAiImagesSize('1:1'), '1024x1024');
  assert.equal(openAiImagesSize('2:3'), '1024x1536');
  assert.equal(openAiImagesSize('3:4'), '1024x1536');
  assert.equal(openAiImagesSize('16:9'), '1536x1024');
  assert.equal(openAiImagesSize('4:3'), '1536x1024');
  assert.equal(openAiImagesSize(''), 'auto');
  assert.equal(openAiImagesSize('wide'), 'auto');
});

test('openAiImagesConcreteSize maps resolution and aspect ratio to concrete pixel sizes', () => {
  assert.equal(openAiImagesConcreteSize('4K', '16:9'), '3840x2160');
  assert.equal(openAiImagesConcreteSize('4K', '9:16'), '2160x3840');
  // 4K 方形受总像素上限 8294400 约束，落到 2880x2880（与必安网页端一致）。
  assert.equal(openAiImagesConcreteSize('4K', '1:1'), '2880x2880');
  assert.equal(openAiImagesConcreteSize('2K', '16:9'), '2048x1152');
  assert.equal(openAiImagesConcreteSize('2K', '2:3'), '1360x2048');
  assert.equal(openAiImagesConcreteSize('1K', '9:16'), '720x1280');
  assert.equal(openAiImagesConcreteSize('1K', '1:1'), '1280x1280');
  assert.equal(openAiImagesConcreteSize('4K', '21:9'), '3840x1648');
  assert.equal(openAiImagesConcreteSize(undefined, '16:9'), undefined);
  assert.equal(openAiImagesConcreteSize('4K', 'wide'), undefined);
});

test('extractOpenAiImagesTaskId reads task_id / taskId / id from root or data', () => {
  assert.equal(extractOpenAiImagesTaskId({ task_id: 't-1' }), 't-1');
  assert.equal(extractOpenAiImagesTaskId({ taskId: 't-2' }), 't-2');
  assert.equal(extractOpenAiImagesTaskId({ data: { task_id: 't-3' } }), 't-3');
  assert.equal(extractOpenAiImagesTaskId({ data: { id: 42 } }), '42');
  assert.equal(extractOpenAiImagesTaskId({ id: 'id-1' }), 'id-1');
  assert.equal(extractOpenAiImagesTaskId({ error: 'nope' }), undefined);
});

test('extractOpenAiImagesResult reads url / data url / b64_json and skips unrelated urls', () => {
  assert.equal(extractOpenAiImagesResult({ data: { result_url: 'https://cdn.example/a.png' } }), 'https://cdn.example/a.png');
  assert.equal(extractOpenAiImagesResult({ result_urls: ['https://cdn.example/b.jpg'] }), 'https://cdn.example/b.jpg');
  assert.equal(extractOpenAiImagesResult({ data: [{ url: 'https://cdn.example/c.webp' }] }), 'https://cdn.example/c.webp');
  assert.equal(extractOpenAiImagesResult({ data: [{ b64_json: JPEG_BYTES.toString('base64') }] }), `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
  assert.equal(extractOpenAiImagesResult({ data: { state: 'running' } }), undefined);
  // usage 等无关字段里的 url 不作为结果图。
  assert.equal(extractOpenAiImagesResult({ data: { state: 'pending', usage: { url: 'https://cdn.example/not-result.png' } } }), undefined);
});

test('parseOpenAiImagesTaskStatus classifies running, success and failure states', () => {
  const running = parseOpenAiImagesTaskStatus({ state: 'running' });
  assert.equal(running.state, 'running');
  assert.equal(running.isFinal, false);

  const success = parseOpenAiImagesTaskStatus({
    data: { state: 'succeeded', result_url: 'https://cdn.example/out.png', cost: 0.3, channel_group: '生图专用' },
  });
  assert.equal(success.state, 'success');
  assert.equal(success.isFinal, true);
  assert.equal(success.resultUrl, 'https://cdn.example/out.png');
  assert.equal(actualRelayCost(success.usage), 0.3);
  assert.equal(collectOpenAiImagesUsage({ cost: 0.3, channel_group: 'g' })?.channelGroup, 'g');

  const failed = parseOpenAiImagesTaskStatus({ status: 'failed', error: { message: 'content policy' } });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.isFinal, true);
  assert.match(failed.error ?? '', /content policy/);

  const successWithoutImage = parseOpenAiImagesTaskStatus({ state: 'completed' });
  assert.equal(successWithoutImage.isFinal, false);
  assert.equal(successWithoutImage.state, 'running');

  const flagged = parseOpenAiImagesTaskStatus({ is_final: true, result_url: 'https://cdn.example/out.png' });
  assert.equal(flagged.state, 'success');
  assert.equal(flagged.isFinal, true);

  // 无 state 但已返回图片，视为完成。
  const implicit = parseOpenAiImagesTaskStatus({ data: { url: 'https://cdn.example/out.png' } });
  assert.equal(implicit.state, 'success');
  assert.equal(implicit.isFinal, true);
});

test('sanitizeOpenAiImagesResponse masks base64 and strips query strings', () => {
  const longBase64 = Buffer.alloc(400, 1).toString('base64');
  const safe = sanitizeOpenAiImagesResponse({
    data: {
      b64_json: longBase64,
      url: 'https://cdn.example/out.png?sign=secret',
      nested: { image_base64: JPEG_BYTES.toString('base64') },
      data_url: `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
    },
  }) as any;
  const text = JSON.stringify(safe);
  assert.equal(text.includes(longBase64), false);
  assert.equal(text.includes(JPEG_BYTES.toString('base64')), false);
  assert.equal(safe.data.b64_json, '<base64 400 bytes>');
  assert.equal(safe.data.nested.image_base64, `<base64 ${JPEG_BYTES.length} bytes>`);
  assert.equal(safe.data.url, 'https://cdn.example/out.png');
  assert.match(safe.data.data_url, /^data:image\/jpeg;base64,<\d+ bytes>$/);
});

test('runOpenAiImages posts edits multipart, polls tasks and reports actual cost', async () => {
  const requests: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
  let polls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/edits/async') {
        if (req.headers.authorization !== `Bearer ${RELAY.apiKey}`) {
          res.writeHead(401);
          res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ task_id: 'task-1', state: 'queued' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/images/tasks/task-1') {
        polls += 1;
        res.writeHead(200);
        if (polls === 1) {
          res.end(JSON.stringify({ state: 'running' }));
        } else {
          res.end(JSON.stringify({
            data: {
              state: 'success',
              result_url: 'https://cdn.example/result.png?token=secret',
              cost: 0.42,
              refunded: false,
              channel_group: '生图专用',
            },
          }));
        }
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({ baseUrl: `http://127.0.0.1:${port}/api` });
    const body = buildRelayRequest(makeCase(), { ...config.relay }, IMAGES);
    const result = await runRelayRequest(config, body, config.relay.model);

    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(result.providerTaskId, 'task-1');
    // URL 保留给 runner 下载；快照 rawFinal 里去掉签名查询串。
    assert.equal(result.resultUrl, 'https://cdn.example/result.png?token=secret');
    assert.equal(JSON.stringify(result.rawFinal).includes('token=secret'), false);
    assert.equal(actualRelayCost(result.usage), 0.42);

    // 提交：只发 edits/async multipart，不碰 /v1/media/generate。
    const submits = requests.filter((request) => request.method === 'POST');
    assert.equal(submits.length, 1);
    assert.equal(submits[0]!.url, '/api/v1/images/edits/async');
    assert.match(String(submits[0]!.headers['content-type']), /^multipart\/form-data; boundary=/);
    assert.equal(submits[0]!.headers.authorization, `Bearer ${RELAY.apiKey}`);
    const multipart = submits[0]!.body;
    assert.ok(multipart.includes(Buffer.from('name="model"')));
    assert.ok(multipart.includes(Buffer.from('gpt-image-2.6-flare')));
    assert.ok(multipart.includes(Buffer.from('name="size"')));
    assert.ok(multipart.includes(Buffer.from('1024x1536')));
    assert.ok(multipart.includes(Buffer.from('name="image[]"')));
    assert.ok(multipart.includes(Buffer.from('filename="image-1.jpg"')));
    assert.ok(multipart.includes(Buffer.from('filename="image-2.jpg"')));
    assert.ok(multipart.includes(IMAGES[0]!.bytes));
    assert.ok(multipart.includes(IMAGES[1]!.bytes));
    // 顺序：人物图在前、单品在后。
    assert.ok(multipart.indexOf(IMAGES[0]!.bytes) < multipart.indexOf(IMAGES[1]!.bytes));
    assert.equal(requests.some((request) => /\/v1\/media\//.test(String(request.url))), false);
    assert.equal(requests.at(-1)!.url, '/api/v1/images/tasks/task-1');
    assert.equal(requests.at(-1)!.headers.authorization, `Bearer ${RELAY.apiKey}`);

    // 提交响应里的 base64 摘要不会落原文。
    assert.equal(JSON.stringify(result.rawSubmit).includes('test-key-123456'), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImages returns b64 results and does not retry a rejected submit', async () => {
  const requests: Array<{ method?: string; url?: string; contentType: string; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, contentType: String(req.headers['content-type'] ?? ''), body });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/edits/async') {
        if (body.includes(Buffer.from('model-bad'))) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'no such route' }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ id: 'task-b64', status: 'queued' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/images/tasks/task-b64') {
        res.writeHead(200);
        res.end(JSON.stringify({
          id: 'task-b64',
          status: 'succeeded',
          images: [{ b64_json: JPEG_BYTES.toString('base64'), media_type: 'image/jpeg' }],
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({ baseUrl: `http://127.0.0.1:${port}/api` });
    const body = buildRelayRequest(makeCase(), { ...config.relay }, IMAGES);
    const result = await runRelayRequest(config, body, config.relay.model);

    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(result.providerTaskId, 'task-b64');
    assert.equal(result.resultUrl, `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
    // rawFinal 里的 b64 只保留字节数。
    assert.equal(JSON.stringify(result.rawFinal).includes(JPEG_BYTES.toString('base64')), false);
    assert.match(JSON.stringify(result.rawFinal), /<base64 \d+ bytes>/);
    assert.equal(requests.filter((request) => request.method === 'POST').length, 1);

    // 提交被拒（404）只返回失败，不做猜测性重试。
    const badConfig = makeAppConfig({ baseUrl: `http://127.0.0.1:${port}/api`, model: 'model-bad' });
    const badBody = buildRelayRequest(makeCase(), { ...badConfig.relay }, IMAGES);
    const bad = await runRelayRequest(badConfig, badBody, 'model-bad');
    assert.equal(bad.status, 'failed');
    assert.match(bad.error ?? '', /提交失败 HTTP 404/);
    assert.equal(requests.filter((request) => request.method === 'POST').length, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImages sends text-only requests to generations/async as JSON', async () => {
  const requests: Array<{ url?: string; contentType: string; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ url: req.url, contentType: String(req.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/generations/async') {
        res.writeHead(200);
        res.end(JSON.stringify({ id: 'task-text', status: 'queued' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({ baseUrl: `http://127.0.0.1:${port}/api` }, { pollTimeoutMs: 1 });
    const result = await runRelayRequest(config, {
      model: 'gpt-image-2.6-flare',
      prompt: 'a red square',
      params: { images: [], aspect_ratio: '1:1', resolution: '1K', quality: 'auto' },
    }, 'gpt-image-2.6-flare');
    assert.equal(result.status, 'failed');
    assert.match(result.error ?? '', /轮询超时/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, '/api/v1/images/generations/async');
    assert.match(requests[0]!.contentType, /^application\/json/);
    const json = JSON.parse(requests[0]!.body);
    assert.deepEqual(json, { model: 'gpt-image-2.6-flare', prompt: 'a red square', size: '1024x1024', n: 1 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImages stops on auth failure and reports failed task and timeout', async () => {
  let posts = 0;
  let mode: 'auth' | 'failed' = 'auth';
  let lastPostBody = Buffer.alloc(0);
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST') {
        posts += 1;
        lastPostBody = rawBody;
        if (mode === 'auth') {
          res.writeHead(401);
          res.end(JSON.stringify({ error: { message: '客户端认证失败' } }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ task_id: 'task-fail' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/v1/images/tasks/task-fail') {
        res.writeHead(200);
        res.end(JSON.stringify({ state: 'failed', error: 'generation rejected upstream' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({ baseUrl: `http://127.0.0.1:${port}/api` });
    const body = buildRelayRequest(makeCase(), { ...config.relay }, IMAGES);
    const authFailed = await runRelayRequest(config, body, config.relay.model);
    assert.equal(authFailed.status, 'failed');
    assert.match(authFailed.error ?? '', /提交失败 HTTP 401/);
    assert.match(authFailed.error ?? '', /客户端认证失败/);
    // 401 不触发格式回退，只提交一次；多张参考图用 image[] 字段。
    assert.equal(posts, 1);
    assert.ok(lastPostBody.includes(Buffer.from('name="image[]"')));

    // 单张参考图用 multipart 的 image 字段。
    const singleBody = {
      model: 'gpt-image-2.6-flare',
      prompt: 'make it blue',
      params: {
        images: [`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64')}`],
        aspect_ratio: '1:1',
        resolution: '1K',
        quality: 'auto',
      },
    };
    const singleAuth = await runRelayRequest(config, singleBody, 'gpt-image-2.6-flare');
    assert.equal(singleAuth.status, 'failed');
    assert.ok(lastPostBody.includes(Buffer.from('name="image"')));
    assert.ok(!lastPostBody.includes(Buffer.from('name="image[]"')));

    mode = 'failed';
    const taskFailed = await runRelayRequest(config, body, config.relay.model);
    assert.equal(taskFailed.status, 'failed');
    assert.equal(taskFailed.providerTaskId, 'task-fail');
    assert.match(taskFailed.error ?? '', /generation rejected upstream/);

    // 超时：轮询窗口已过，不等待即可返回 task id 供人工核对。
    const timedOutConfig = makeAppConfig({ baseUrl: `http://127.0.0.1:${port}/api` }, { pollTimeoutMs: 1 });
    const timedOut = await runRelayRequest(timedOutConfig, singleBody, 'gpt-image-2.6-flare');
    assert.equal(timedOut.status, 'failed');
    assert.equal(timedOut.providerTaskId, 'task-fail');
    assert.match(timedOut.error ?? '', /轮询超时/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImagesSync posts edits multipart directly and returns b64 result without polling', async () => {
  const requests: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/edits') {
        if (req.headers.authorization !== `Bearer ${RELAY.apiKey}`) {
          res.writeHead(401);
          res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({
          id: 'img_sync_1',
          created: 1,
          data: [{ b64_json: JPEG_BYTES.toString('base64') }],
          cost: 0.66,
          channel_group: '生图专用',
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({
      baseUrl: `http://127.0.0.1:${port}/api`,
      model: 'gpt-image-2.6-sunburst',
      protocol: 'openai-images-sync',
    });
    const body = buildRelayRequest(
      makeCase({ options: { relayAspectRatio: '2:3', relayResolution: '2K' } }),
      { ...config.relay },
      IMAGES,
    );
    const result = await runRelayRequest(config, body, config.relay.model);

    assert.equal(result.status, 'succeeded', result.error);
    // 同步响应即使带顶层 id 也不当作 task 去轮询。
    assert.equal(result.providerTaskId, undefined);
    assert.equal(result.resultUrl, `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
    assert.deepEqual(result.rawSubmit, result.rawFinal);
    assert.equal(JSON.stringify(result.rawFinal).includes(JPEG_BYTES.toString('base64')), false);
    assert.match(JSON.stringify(result.rawFinal), /<base64 \d+ bytes>/);
    assert.equal(actualRelayCost(result.usage), 0.66);

    assert.equal(requests.length, 1);
    const submit = requests[0]!;
    assert.equal(submit.method, 'POST');
    assert.equal(submit.url, '/api/v1/images/edits');
    assert.equal(submit.headers.authorization, `Bearer ${RELAY.apiKey}`);
    assert.match(String(submit.headers['content-type']), /^multipart\/form-data; boundary=/);
    assert.ok(submit.body.includes(Buffer.from('name="model"')));
    assert.ok(submit.body.includes(Buffer.from('gpt-image-2.6-sunburst')));
    assert.ok(submit.body.includes(Buffer.from('name="prompt"')));
    assert.ok(submit.body.includes(Buffer.from('name="size"')));
    assert.ok(submit.body.includes(Buffer.from('1360x2048')));
    assert.ok(submit.body.includes(Buffer.from('name="image_resolution"')));
    assert.ok(submit.body.includes(Buffer.from('2k')));
    assert.equal(submit.body.includes(Buffer.from('name="n"')), false);
    assert.ok(submit.body.includes(Buffer.from('name="image[]"')));
    assert.ok(submit.body.includes(Buffer.from('filename="image-1.jpg"')));
    assert.ok(submit.body.includes(Buffer.from('filename="image-2.jpg"')));
    assert.ok(submit.body.includes(IMAGES[0]!.bytes));
    assert.ok(submit.body.includes(IMAGES[1]!.bytes));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImagesSync sends concrete 4K size and image_resolution for 16:9 cases', async () => {
  const requests: Array<{ url?: string; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ url: req.url, body: Buffer.concat(chunks) });
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify({ data: [{ b64_json: JPEG_BYTES.toString('base64') }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({
      baseUrl: `http://127.0.0.1:${port}/api`,
      model: 'gpt-image-2.6-sunburst',
      protocol: 'openai-images-sync',
    });
    const body = buildRelayRequest(
      makeCase({ options: { relayAspectRatio: '16:9', relayResolution: '4K' } }),
      { ...config.relay },
      IMAGES,
    );
    const result = await runRelayRequest(config, body, config.relay.model);
    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(requests.length, 1);
    const multipart = requests[0]!.body;
    assert.ok(multipart.includes(Buffer.from('name="size"')));
    assert.ok(multipart.includes(Buffer.from('3840x2160')));
    assert.ok(multipart.includes(Buffer.from('name="image_resolution"')));
    assert.ok(multipart.includes(Buffer.from('4k')));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImagesSync uses single image field and url result for one reference image', async () => {
  const requests: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/edits') {
        res.writeHead(200);
        res.end(JSON.stringify({ data: [{ url: 'https://cdn.example/sync-out.png?sign=secret' }] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({
      baseUrl: `http://127.0.0.1:${port}/api`,
      model: 'gpt-image-2.6-sunburst',
      protocol: 'openai-images-sync',
    });
    const singleBody = {
      model: 'gpt-image-2.6-sunburst',
      prompt: 'make it blue',
      params: {
        images: [`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64')}`],
        aspect_ratio: '1:1',
        resolution: '1K',
        quality: 'auto',
      },
    };
    const result = await runRelayRequest(config, singleBody, 'gpt-image-2.6-sunburst');

    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(result.resultUrl, 'https://cdn.example/sync-out.png?sign=secret');
    assert.equal(JSON.stringify(result.rawFinal).includes('sign=secret'), false);
    assert.equal(requests.length, 1);
    const submit = requests[0]!;
    assert.equal(submit.url, '/api/v1/images/edits');
    assert.ok(submit.body.includes(Buffer.from('name="image"')));
    assert.equal(submit.body.includes(Buffer.from('name="image[]"')), false);
    assert.ok(submit.body.includes(Buffer.from('1280x1280')));
    assert.ok(submit.body.includes(Buffer.from('name="image_resolution"')));
    assert.ok(submit.body.includes(Buffer.from('1k')));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImagesSync sends text-only generations JSON without n and parses direct result', async () => {
  const requests: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/generations') {
        res.writeHead(200);
        res.end(JSON.stringify({ created: 1, data: [{ b64_json: JPEG_BYTES.toString('base64') }] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({
      baseUrl: `http://127.0.0.1:${port}/api`,
      model: 'gpt-image-2.6-sunburst',
      protocol: 'openai-images-sync',
    });
    const result = await runRelayRequest(config, {
      model: 'gpt-image-2.6-sunburst',
      prompt: '一只在窗边晒太阳的猫',
      params: { images: [], aspect_ratio: '1:1', resolution: '1K', quality: 'auto' },
    }, 'gpt-image-2.6-sunburst');

    assert.equal(result.status, 'succeeded', result.error);
    assert.equal(result.resultUrl, `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, '/api/v1/images/generations');
    assert.equal(requests[0]!.headers.authorization, `Bearer ${RELAY.apiKey}`);
    assert.match(String(requests[0]!.headers['content-type']), /^application\/json/);
    assert.deepEqual(JSON.parse(requests[0]!.body), {
      model: 'gpt-image-2.6-sunburst',
      prompt: '一只在窗边晒太阳的猫',
      size: '1280x1280',
      image_resolution: '1k',
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('runOpenAiImagesSync reports http errors and missing images without retrying', async () => {
  let posts = 0;
  let mode: 'auth' | 'no-image' = 'auth';
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/v1/images/edits') {
        posts += 1;
        if (mode === 'auth') {
          res.writeHead(401);
          res.end(JSON.stringify({ error: { message: '客户端认证失败' } }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify({ data: [], error: { message: 'content policy' } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const config = makeAppConfig({
      baseUrl: `http://127.0.0.1:${port}/api`,
      model: 'gpt-image-2.6-sunburst',
      protocol: 'openai-images-sync',
    });
    const body = buildRelayRequest(makeCase(), { ...config.relay }, IMAGES);
    const authFailed = await runRelayRequest(config, body, config.relay.model);
    assert.equal(authFailed.status, 'failed');
    assert.match(authFailed.error ?? '', /同步生成失败 HTTP 401/);
    assert.match(authFailed.error ?? '', /客户端认证失败/);
    assert.equal(posts, 1);

    mode = 'no-image';
    const noImage = await runRelayRequest(config, body, config.relay.model);
    assert.equal(noImage.status, 'failed');
    assert.match(noImage.error ?? '', /同步响应中没有图片/);
    assert.match(noImage.error ?? '', /content policy/);
    assert.deepEqual(noImage.rawSubmit, noImage.rawFinal);
    // 两次各只发一次 POST，不做重试/回退。
    assert.equal(posts, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});