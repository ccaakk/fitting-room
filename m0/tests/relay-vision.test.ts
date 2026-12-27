import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { resolveVisionApiKey, type AppConfig } from '../src/config.ts';
import {
  buildChatCompletionsUrl,
  buildTextChatBody,
  buildVisionChatBody,
  extractChatContent,
  resolveVisionBaseUrl,
  runChatCompletion,
  runChatCompletionStream,
  sanitizeChatRequest,
} from '../src/providers/relay-vision.ts';

function streamConfig(baseUrl: string, visionBaseUrl?: string): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl,
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
      visionModel: 'gemini-2.5-flash',
      ...(visionBaseUrl === undefined ? {} : { visionBaseUrl }),
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  };
}

async function withServer(
  handler: (
    body: any,
    index: number,
    res: import('node:http').ServerResponse,
    url: string,
    headers: import('node:http').IncomingHttpHeaders,
  ) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  let count = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      count += 1;
      handler(raw ? JSON.parse(raw) : {}, count, res, req.url ?? '', req.headers);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function sseData(value: unknown): string {
  return `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;
}

test('buildChatCompletionsUrl joins the relay root with /v1/chat/completions', () => {
  assert.equal(buildChatCompletionsUrl('https://api.lk888.ai'), 'https://api.lk888.ai/v1/chat/completions');
  assert.equal(buildChatCompletionsUrl('https://proxy.example/fitting/'), 'https://proxy.example/fitting/v1/chat/completions');
});

test('resolveVisionBaseUrl prefers visionBaseUrl and falls back to the image relay baseUrl', () => {
  assert.equal(resolveVisionBaseUrl({ baseUrl: 'https://relay.example' }), 'https://relay.example');
  assert.equal(resolveVisionBaseUrl({ baseUrl: 'https://relay.example', visionBaseUrl: '' }), 'https://relay.example');
  assert.equal(
    resolveVisionBaseUrl({ baseUrl: 'https://relay.example', visionBaseUrl: 'https://vision.example' }),
    'https://vision.example',
  );
});

test('runChatCompletion uses visionBaseUrl when set and falls back to baseUrl when blank', async () => {
  const urls: string[] = [];
  await withServer(
    (_body, _index, res, url) => {
      urls.push(url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }));
    },
    async (baseUrl) => {
      const body = buildVisionChatBody({
        model: 'gemini-2.5-flash',
        prompt: 'p',
        imageDataUrl: 'data:image/jpeg;base64,AA',
      });

      const fallback = await runChatCompletion(streamConfig(`${baseUrl}/image`), body);
      assert.equal(fallback.status, 'succeeded');
      assert.equal(urls.at(-1), '/image/v1/chat/completions');

      const dedicated = await runChatCompletion(
        streamConfig(`${baseUrl}/image`, `${baseUrl}/vision`),
        body,
      );
      assert.equal(dedicated.status, 'succeeded');
      assert.equal(urls.at(-1), '/vision/v1/chat/completions');

      // 清除覆盖后立即回退到当前图像中转地址。
      const config = streamConfig(`${baseUrl}/image`, `${baseUrl}/vision`);
      config.relay.visionBaseUrl = undefined;
      const cleared = await runChatCompletion(config, body);
      assert.equal(cleared.status, 'succeeded');
      assert.equal(urls.at(-1), '/image/v1/chat/completions');
    },
  );
});

test('vision calls prefer the dedicated API key and fall back to the relay key', async () => {
  const seenAuth: Array<string | undefined> = [];
  const body = buildVisionChatBody({
    model: 'gemini-2.5-flash',
    prompt: 'p',
    imageDataUrl: 'data:image/jpeg;base64,AA',
  });

  await withServer(
    (requestBody, _index, res, _url, headers) => {
      seenAuth.push(headers.authorization);
      if (requestBody.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sseData({ choices: [{ delta: { content: '{"items":[]}' }, finish_reason: 'stop' }] })
            + sseData('[DONE]'),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }));
    },
    async (baseUrl) => {
      const fallback = streamConfig(baseUrl);
      assert.equal(resolveVisionApiKey(fallback.relay), 'fake-key');
      assert.equal((await runChatCompletion(fallback, body)).status, 'succeeded');
      assert.equal(seenAuth.at(-1), 'Bearer fake-key');

      const dedicated = streamConfig(baseUrl);
      dedicated.relay.visionApiKey = 'vision-key-123456';
      assert.equal((await runChatCompletion(dedicated, body)).status, 'succeeded');
      assert.equal(seenAuth.at(-1), 'Bearer vision-key-123456');

      dedicated.relay.visionApiKey = undefined;
      assert.equal((await runChatCompletion(dedicated, body)).status, 'succeeded');
      assert.equal(seenAuth.at(-1), 'Bearer fake-key');

      const visionOnly = streamConfig(baseUrl);
      visionOnly.relay.apiKey = undefined;
      visionOnly.relay.visionApiKey = 'vision-only-key';
      assert.equal((await runChatCompletion(visionOnly, body)).status, 'succeeded');
      assert.equal(seenAuth.at(-1), 'Bearer vision-only-key');

      const streamBody = buildVisionChatBody(
        { model: 'gemini-2.5-flash', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
        { stream: true },
      );
      assert.equal((await runChatCompletionStream(visionOnly, streamBody)).status, 'succeeded');
      assert.equal(seenAuth.at(-1), 'Bearer vision-only-key');

      const beforeMissing = seenAuth.length;
      const neither = streamConfig(baseUrl);
      neither.relay.apiKey = undefined;
      await assert.rejects(
        () => runChatCompletion(neither, body),
        /视觉模型 API Key 或中转 API Key/,
      );
      assert.equal(seenAuth.length, beforeMissing);
    },
  );
});

test('runChatCompletionStream uses visionBaseUrl for streams and non-stream fallback', async () => {
  const urls: string[] = [];
  await withServer(
    (body, _index, res, url) => {
      urls.push(url);
      if (url.startsWith('/reject') && body.stream) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stream is not supported by this relay' } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sseData({ choices: [{ delta: { content: '{"items":[]}' }, finish_reason: 'stop' }] })
            + sseData('[DONE]'),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }));
    },
    async (baseUrl) => {
      const body = buildVisionChatBody(
        { model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
        { stream: true, includeUsage: true },
      );

      const streamed = await runChatCompletionStream(
        streamConfig(`${baseUrl}/image`, `${baseUrl}/vision`),
        body,
      );
      assert.equal(streamed.status, 'succeeded');
      assert.deepEqual(urls, ['/vision/v1/chat/completions']);

      urls.length = 0;
      const fallback = await runChatCompletionStream(
        streamConfig(`${baseUrl}/reject-image`, `${baseUrl}/reject-vision`),
        body,
      );
      assert.equal(fallback.status, 'succeeded');
      assert.deepEqual(urls, [
        '/reject-vision/v1/chat/completions',
        '/reject-vision/v1/chat/completions',
      ]);

      urls.length = 0;
      const blank = await runChatCompletionStream(streamConfig(`${baseUrl}/image`), body);
      assert.equal(blank.status, 'succeeded');
      assert.deepEqual(urls, ['/image/v1/chat/completions']);
    },
  );
});

test('buildTextChatBody sends a text-only message without image parts', () => {
  const body = buildTextChatBody({ model: 'gemini-2.5-flash', prompt: '帮我选三套搭配' });
  assert.equal(body.model, 'gemini-2.5-flash');
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.role, 'user');
  assert.equal(messages[0]!.content, '帮我选三套搭配');

  const noJson = buildTextChatBody({ model: 'm', prompt: 'p', jsonMode: false });
  assert.equal('response_format' in noJson, false);
  const streamed = buildTextChatBody(
    { model: 'm', prompt: 'p' },
    { stream: true, includeUsage: true },
  );
  assert.equal(streamed.stream, true);
  assert.deepEqual(streamed.stream_options, { include_usage: true });
});

test('buildVisionChatBody sends prompt and image data URL as OpenAI-compatible content parts', () => {
  const body = buildVisionChatBody({
    model: 'gemini-2.5-flash',
    prompt: 'list garments',
    imageDataUrl: 'data:image/jpeg;base64,AAAA',
  });
  assert.equal(body.model, 'gemini-2.5-flash');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 3000);
  const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.role, 'user');
  assert.deepEqual(messages[0]!.content[0], { type: 'text', text: 'list garments' });
  assert.deepEqual(messages[0]!.content[1], {
    type: 'image_url',
    image_url: { url: 'data:image/jpeg;base64,AAAA' },
  });

  const noJsonMode = buildVisionChatBody({
    model: 'gemini-2.5-flash',
    prompt: 'list garments',
    imageDataUrl: 'data:image/jpeg;base64,AAAA',
    jsonMode: false,
  });
  assert.equal('response_format' in noJsonMode, false);
});

test('extractChatContent reads string content and content-part arrays', () => {
  assert.equal(
    extractChatContent({ choices: [{ message: { content: '{"items":[]}' } }] }),
    '{"items":[]}',
  );
  assert.equal(
    extractChatContent({
      choices: [{ message: { content: [{ type: 'text', text: '{"items":' }, { type: 'text', text: '[]}' }] } }],
    }),
    '{"items":[]}',
  );
  assert.equal(extractChatContent({ choices: [] }), undefined);
  assert.equal(extractChatContent({ choices: [{ message: {} }] }), undefined);
  assert.equal(extractChatContent(null), undefined);
});

test('sanitizeChatRequest replaces image data URLs with byte-size summaries', () => {
  const body = buildVisionChatBody({
    model: 'gemini-2.5-flash',
    prompt: 'p',
    imageDataUrl: `data:image/jpeg;base64,${Buffer.from('hello').toString('base64')}`,
  });
  const safe = sanitizeChatRequest(body);
  const messages = safe.messages as Array<{ content: Array<{ image_url?: { url: string } }> }>;
  assert.equal(messages[0]!.content[1]!.image_url!.url, 'data:image/jpeg;base64,<5 bytes>');
  // 原请求体不被修改。
  const original = body.messages as Array<{ content: Array<{ image_url?: { url: string } }> }>;
  assert.match(original[0]!.content[1]!.image_url!.url, /^data:image\/jpeg;base64,/);
});

test('buildVisionChatBody only adds streaming fields when requested', () => {
  const plain = buildVisionChatBody({ model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' });
  assert.equal('stream' in plain, false);
  assert.equal('stream_options' in plain, false);
  const streamed = buildVisionChatBody(
    { model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
    { stream: true, includeUsage: true },
  );
  assert.equal(streamed.stream, true);
  assert.deepEqual(streamed.stream_options, { include_usage: true });
});

test('runChatCompletionStream parses SSE split across arbitrary byte chunks', async () => {
  const content = '{"items":[{"color":"白色"}]}';
  const sse = [
    sseData({ id: 'chat-1', choices: [{ delta: { content: '{"items":[' } }] }),
    sseData({ choices: [{ delta: { content: '{"color":"白色"}]}' } }] }),
    sseData({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
    sseData({ choices: [], usage: { cost: 0.012, total_tokens: 40 } }),
    sseData('[DONE]'),
  ].join('');
  const bytes = Buffer.from(sse, 'utf8');
  let seenBody: any;

  await withServer(
    (body, _index, res) => {
      seenBody = body;
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      for (let offset = 0; offset < bytes.length; offset += 7) {
        res.write(bytes.subarray(offset, offset + 7));
      }
      res.end();
    },
    async (baseUrl) => {
      const deltas: string[] = [];
      const result = await runChatCompletionStream(
        streamConfig(baseUrl),
        buildVisionChatBody(
          { model: 'gemini-2.5-flash', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
          { stream: true, includeUsage: true },
        ),
        { onContent: (delta) => deltas.push(delta) },
      );
      assert.equal(result.status, 'succeeded');
      assert.equal(result.content, content);
      assert.equal(result.providerTaskId, 'chat-1');
      assert.deepEqual(result.usage, { cost: 0.012, total_tokens: 40 });
      assert.equal(deltas.join(''), content);
      assert.equal(seenBody.stream, true);
    },
  );
});

test('runChatCompletionStream treats a plain JSON response as a fallback', async () => {
  await withServer(
    (_body, _index, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }));
    },
    async (baseUrl) => {
      const deltas: string[] = [];
      const result = await runChatCompletionStream(
        streamConfig(baseUrl),
        buildVisionChatBody(
          { model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
          { stream: true },
        ),
        { onContent: (delta) => deltas.push(delta) },
      );
      assert.equal(result.status, 'succeeded');
      assert.equal(result.content, '{"items":[]}');
      assert.deepEqual(deltas, ['{"items":[]}']);
    },
  );
});

test('runChatCompletionStream retries without JSON mode only before content arrives', async () => {
  const bodies: any[] = [];
  await withServer(
    (body, index, res) => {
      bodies.push(body);
      if (index === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'response_format is not supported' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        sseData({ choices: [{ delta: { content: '{"items":[]}' }, finish_reason: 'stop' }] }) + sseData('[DONE]'),
      );
    },
    async (baseUrl) => {
      const result = await runChatCompletionStream(
        streamConfig(baseUrl),
        buildVisionChatBody(
          { model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
          { stream: true },
        ),
      );
      assert.equal(result.status, 'succeeded');
      assert.equal(bodies.length, 2);
      assert.ok(bodies[0].response_format);
      assert.equal('response_format' in bodies[1], false);
      assert.equal(bodies[1].stream, true);
    },
  );
});

test('runChatCompletionStream falls back to non-streaming when the relay rejects stream', async () => {
  const bodies: any[] = [];
  await withServer(
    (body, index, res) => {
      bodies.push(body);
      if (index === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stream is not supported by this relay' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }));
    },
    async (baseUrl) => {
      const result = await runChatCompletionStream(
        streamConfig(baseUrl),
        buildVisionChatBody(
          { model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
          { stream: true, includeUsage: true },
        ),
      );
      assert.equal(result.status, 'succeeded');
      assert.equal(result.content, '{"items":[]}');
      assert.equal(bodies.length, 2);
      assert.equal(bodies[1].stream, undefined);
      assert.equal(bodies[1].stream_options, undefined);
    },
  );
});

test('runChatCompletionStream does not retry after content was already delivered', async () => {
  let requests = 0;
  await withServer(
    (_body, _index, res) => {
      requests += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sseData({ choices: [{ delta: { content: '{"items":' } }] }));
      setTimeout(() => res.destroy(), 5);
    },
    async (baseUrl) => {
      const result = await runChatCompletionStream(
        streamConfig(baseUrl),
        buildVisionChatBody(
          { model: 'm', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
          { stream: true },
        ),
      );
      assert.equal(result.status, 'failed');
      assert.equal(requests, 1);
    },
  );
});
