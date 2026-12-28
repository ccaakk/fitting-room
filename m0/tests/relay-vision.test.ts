import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { resolveVisionApiKey, type AppConfig } from '../src/config.ts';
import {
  buildChatCompletionsUrl,
  buildGeminiChatBody,
  buildGeminiVisionUrl,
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

test('resolveVisionBaseUrl refuses when neither vision nor relay address is configured', () => {
  assert.throws(() => resolveVisionBaseUrl({ baseUrl: '' }), /未配置视觉模型地址或中转地址/);
  assert.throws(() => resolveVisionBaseUrl({ baseUrl: '   ', visionBaseUrl: '' }), /未配置视觉模型地址或中转地址/);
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

function geminiConfig(baseUrl: string, visionBaseUrl?: string): AppConfig {
  const config = streamConfig(baseUrl, visionBaseUrl);
  config.relay.visionProtocol = 'gemini';
  return config;
}

function geminiResult(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    ...extra,
  };
}

function geminiChunk(text: string, candidateExtra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidates: [{ content: { parts: [{ text }] }, ...candidateExtra }],
  };
}

test('buildGeminiVisionUrl strips models/ from the URL segment and encodes it', () => {
  assert.equal(
    buildGeminiVisionUrl('https://vision.example/', 'gemini-2.5-flash'),
    'https://vision.example/v1beta/models/gemini-2.5-flash:generateContent',
  );
  assert.equal(
    buildGeminiVisionUrl('https://vision.example', 'models/gemini-2.5-flash', true),
    'https://vision.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  );
  assert.equal(
    buildGeminiVisionUrl('https://vision.example', 'publishers/acme/models/gemini'),
    'https://vision.example/v1beta/models/publishers%2Facme%2Fmodels%2Fgemini:generateContent',
  );
  assert.throws(() => buildGeminiVisionUrl('https://vision.example', '   '), /不能为空/);
});

test('buildGeminiChatBody maps OpenAI-style vision bodies to generateContent requests', () => {
  const body = buildVisionChatBody({
    model: 'models/gemini-2.5-flash',
    prompt: 'list garments',
    imageDataUrl: 'data:image/jpeg;base64, AAAA\nBBBB',
  });
  body.messages = [
    { role: 'system', content: 'system rules' },
    { role: 'developer', content: [{ type: 'text', text: 'developer note' }] },
    ...(body.messages as Array<Record<string, unknown>>),
    { role: 'assistant', content: [{ type: 'text', text: 'previous answer' }] },
  ];
  body.top_p = 0.9;
  body.stop = ['END'];
  body.stream = true;
  body.stream_options = { include_usage: true };

  const built = buildGeminiChatBody(body);
  assert.equal(built.jsonMode, true);
  const request = built.request as {
    contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    systemInstruction: { parts: Array<{ text: string }> };
    generationConfig: Record<string, unknown>;
  };
  assert.deepEqual(request.systemInstruction, {
    parts: [{ text: 'system rules\n\ndeveloper note' }],
  });
  assert.deepEqual(request.contents, [
    {
      role: 'user',
      parts: [
        { text: 'list garments' },
        { inlineData: { mimeType: 'image/jpeg', data: 'AAAABBBB' } },
      ],
    },
    { role: 'model', parts: [{ text: 'previous answer' }] },
  ]);
  assert.deepEqual(request.generationConfig, {
    temperature: 0,
    topP: 0.9,
    maxOutputTokens: 3000,
    stopSequences: ['END'],
    responseMimeType: 'application/json',
  });
  assert.equal('stream' in request, false);
  assert.equal('stream_options' in request, false);
  assert.equal('response_format' in request, false);
  assert.equal('model' in request, false);

  const withoutJson = buildGeminiChatBody(body, { jsonMode: false });
  assert.equal(withoutJson.jsonMode, false);
  assert.equal('responseMimeType' in (withoutJson.request.generationConfig as Record<string, unknown>), false);

  // max_completion_tokens 兼容、stop 字符串、无参数时不创建 generationConfig。
  const singleStop = buildGeminiChatBody({
    messages: [{ role: 'user', content: 'hi' }],
    max_completion_tokens: 128,
    stop: 'END',
  });
  assert.deepEqual(singleStop.request, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { maxOutputTokens: 128, stopSequences: ['END'] },
  });
  assert.equal('systemInstruction' in singleStop.request, false);
  const bare = buildGeminiChatBody({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal('generationConfig' in bare.request, false);

  // 非 base64 的 data URL 按字节还原后转 base64。
  const percent = buildGeminiChatBody({
    messages: [{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png,%89PNG' } }],
    }],
  });
  const parts = (percent.request.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.deepEqual(parts[0], {
    inlineData: {
      mimeType: 'image/png',
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
    },
  });
});

test('buildGeminiChatBody rejects invalid image data URLs', () => {
  const send = (url: string) => () => buildGeminiChatBody({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }],
  });
  assert.throws(send('https://example.com/a.jpg'), /data URL/);
  assert.throws(send('data:image/jpeg;base64'), /缺少逗号/);
  assert.throws(send('data:text/plain;base64,AAAA'), /不是图片/);
  assert.throws(send('data:image/jpeg;base64,'), /内容为空/);
  assert.throws(send('data:image/jpeg;base64,   '), /内容为空/);
  assert.throws(
    () => buildGeminiChatBody({ messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }),
    /image_url\.url/,
  );
});

test('runChatCompletion dispatches to Gemini generateContent with x-goog-api-key and JSON-mode retry', async () => {
  const seen: Array<{ url: string; key?: string; auth?: string; body: any }> = [];
  await withServer(
    (body, index, res, url, headers) => {
      seen.push({ url, key: headers['x-goog-api-key'] as string | undefined, auth: headers.authorization, body });
      if (index === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 400, message: 'responseMimeType not supported', status: 'INVALID_ARGUMENT' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { text: 'thinking...', thought: true },
              { text: '{"items":[' },
              { inlineData: { mimeType: 'image/jpeg', data: 'AA' } },
              { text: ']}' },
            ],
          },
          finishReason: 'STOP',
        }],
        responseId: 'resp-123',
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }));
    },
    async (baseUrl) => {
      const body = buildVisionChatBody({
        model: 'models/gemini-2.5-flash',
        prompt: 'p',
        imageDataUrl: 'data:image/jpeg;base64,AA',
      });
      (body.messages as Array<Record<string, unknown>>).unshift({ role: 'system', content: 'sys' });
      const config = geminiConfig(`${baseUrl}/image-relay`, `${baseUrl}/vision-relay`);
      config.relay.visionApiKey = 'vision-key-123456';

      const result = await runChatCompletion(config, body);
      assert.equal(result.status, 'succeeded', result.error);
      assert.equal(result.content, '{"items":[]}');
      assert.equal(result.providerTaskId, 'resp-123');
      assert.deepEqual(result.usage, { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });
      assert.equal(seen.length, 2);
      assert.equal(seen[0]!.url, '/vision-relay/v1beta/models/gemini-2.5-flash:generateContent');
      assert.equal(seen[0]!.key, 'vision-key-123456');
      assert.equal(seen[0]!.auth, undefined);
      assert.equal(seen[0]!.body.generationConfig.responseMimeType, 'application/json');
      assert.deepEqual(seen[1]!.body.generationConfig, { temperature: 0, maxOutputTokens: 3000 });
      assert.equal(seen[1]!.body.systemInstruction.parts[0].text, 'sys');
      assert.equal(JSON.stringify(seen[1]!.body).includes('response_format'), false);
      assert.equal(JSON.stringify(seen[1]!.body).includes('stream'), false);

      // 缺少 Key 时按既有失败形态抛错，不发请求。
      const beforeMissing = seen.length;
      const keyless = geminiConfig(baseUrl);
      keyless.relay.apiKey = undefined;
      keyless.relay.visionApiKey = undefined;
      await assert.rejects(() => runChatCompletion(keyless, body), /视觉模型 API Key 或中转 API Key/);
      assert.equal(seen.length, beforeMissing);
    },
  );
});

test('runChatCompletion reports Gemini finish/block/error/HTTP failures', async () => {
  await withServer(
    (body, _index, res) => {
      if (body.contents?.[0]?.parts?.[0]?.text === 'http-500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: 'upstream exploded' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (body.contents?.[0]?.parts?.[0]?.text === 'safety') {
        res.end(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'SAFETY' }],
        }));
        return;
      }
      if (body.contents?.[0]?.parts?.[0]?.text === 'blocked') {
        res.end(JSON.stringify({ promptFeedback: { blockReason: 'OTHER' } }));
        return;
      }
      if (body.contents?.[0]?.parts?.[0]?.text === 'root-error') {
        res.end(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', code: 400, message: 'bad input' } }));
        return;
      }
      res.end('not json');
    },
    async (baseUrl) => {
      const make = (text: string) => ({
        model: 'gemini-2.5-flash',
        messages: [{ role: 'user', content: text }],
        response_format: { type: 'json_object' },
      });
      const config = geminiConfig(baseUrl);

      const httpError = await runChatCompletion(config, make('http-500'));
      assert.equal(httpError.status, 'failed');
      assert.match(httpError.error ?? '', /HTTP 500/);

      const safety = await runChatCompletion(config, make('safety'));
      assert.equal(safety.status, 'failed');
      assert.match(safety.error ?? '', /未正常完成（finishReason=SAFETY）/);

      const blocked = await runChatCompletion(config, make('blocked'));
      assert.equal(blocked.status, 'failed');
      assert.match(blocked.error ?? '', /没有返回文本内容（blockReason=OTHER）/);

      const rootError = await runChatCompletion(config, make('root-error'));
      assert.equal(rootError.status, 'failed');
      assert.match(rootError.error ?? '', /INVALID_ARGUMENT \(400\): bad input/);

      const invalid = await runChatCompletion(config, make('invalid-json'));
      assert.equal(invalid.status, 'failed');
      assert.match(invalid.error ?? '', /不是合法 JSON/);
    },
  );
});

test('runChatCompletion dispatches invalid Gemini image data URL as a failed result', async () => {
  let requests = 0;
  await withServer(
    (_body, _index, res) => {
      requests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(geminiResult('[]')));
    },
    async (baseUrl) => {
      const body = buildVisionChatBody({
        model: 'gemini-2.5-flash',
        prompt: 'p',
        imageDataUrl: 'https://example.com/remote.jpg',
      });
      const result = await runChatCompletion(geminiConfig(baseUrl), body);
      assert.equal(result.status, 'failed');
      assert.match(result.error ?? '', /视觉模型请求无效.*data URL/);
      assert.equal(requests, 0);
    },
  );
});

test('runChatCompletionStream parses Gemini SSE split across UTF-8 chunks, skips thought and needs no [DONE]', async () => {
  const sse = [
    sseData({ responseId: 'resp-stream', candidates: [{ content: { parts: [{ text: 'reasoning', thought: true }] } }] }),
    sseData(geminiChunk('{"items":[')),
    sseData({
      ...geminiChunk('{"color":"白色"}]}'),
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4 },
    }),
    sseData({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }),
  ].join('');
  const bytes = Buffer.from(sse, 'utf8');
  const seen: Array<{ url: string; body: any; key?: string }> = [];
  await withServer(
    (body, _index, res, url, headers) => {
      seen.push({ url, body, key: headers['x-goog-api-key'] as string | undefined });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      for (let offset = 0; offset < bytes.length; offset += 5) {
        res.write(bytes.subarray(offset, offset + 5));
      }
      res.end();
    },
    async (baseUrl) => {
      const deltas: string[] = [];
      const body = buildVisionChatBody(
        { model: 'gemini-2.5-flash', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
        { stream: true, includeUsage: true },
      );
      const result = await runChatCompletionStream(
        geminiConfig(baseUrl),
        body,
        { onContent: (delta) => deltas.push(delta) },
      );
      assert.equal(result.status, 'succeeded', result.error);
      assert.equal(result.content, '{"items":[{"color":"白色"}]}');
      assert.equal(result.providerTaskId, 'resp-stream');
      assert.deepEqual(result.usage, { promptTokenCount: 8, candidatesTokenCount: 4 });
      assert.equal(deltas.join(''), result.content);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.url, '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
      assert.equal(seen[0]!.key, 'fake-key');
      assert.equal(seen[0]!.body.generationConfig.responseMimeType, 'application/json');
      assert.equal('stream' in seen[0]!.body, false);
      assert.equal('stream_options' in seen[0]!.body, false);
    },
  );
});

test('runChatCompletionStream accepts Gemini non-SSE JSON responses as a fallback', async () => {
  let mode: 'object' | 'array' = 'object';
  await withServer(
    (_body, _index, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'object') {
        res.end(JSON.stringify(geminiResult('{"items":[]}')));
        return;
      }
      res.end(JSON.stringify([
        geminiChunk('{"items":'),
        geminiChunk('[]}', { finishReason: 'STOP' }),
      ]));
    },
    async (baseUrl) => {
      const body = buildVisionChatBody(
        { model: 'gemini-2.5-flash', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
        { stream: true },
      );
      const deltas: string[] = [];
      const objectResult = await runChatCompletionStream(geminiConfig(baseUrl), body, {
        onContent: (delta) => deltas.push(delta),
      });
      assert.equal(objectResult.status, 'succeeded');
      assert.equal(objectResult.content, '{"items":[]}');
      assert.deepEqual(deltas, ['{"items":[]}']);

      mode = 'array';
      deltas.length = 0;
      const arrayResult = await runChatCompletionStream(geminiConfig(baseUrl), body, {
        onContent: (delta) => deltas.push(delta),
      });
      assert.equal(arrayResult.status, 'succeeded');
      assert.equal(arrayResult.content, '{"items":[]}');
      assert.deepEqual(deltas, ['{"items":', '[]}']);
    },
  );
});

test('runChatCompletionStream retries Gemini without responseMimeType only before content arrives', async () => {
  const bodies: any[] = [];
  const urls: string[] = [];
  await withServer(
    (body, index, res, url) => {
      bodies.push(body);
      urls.push(url);
      if (index === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'responseMimeType is not supported' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseData(geminiResult('{"items":[]}')));
    },
    async (baseUrl) => {
      const result = await runChatCompletionStream(
        geminiConfig(baseUrl),
        buildVisionChatBody(
          { model: 'gemini-2.5-flash', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA' },
          { stream: true },
        ),
      );
      assert.equal(result.status, 'succeeded', result.error);
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0].generationConfig.responseMimeType, 'application/json');
      assert.equal('responseMimeType' in bodies[1].generationConfig, false);
      assert.equal(bodies[1].generationConfig.temperature, 0);
      assert.deepEqual(urls, [
        '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
        '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      ]);
    },
  );
});

test('runChatCompletionStream falls back to Gemini non-streaming for 400/404/405/501 before content', async () => {
  for (const status of [400, 404, 405, 501]) {
    const urls: string[] = [];
    let requests = 0;
    await withServer(
      (_body, _index, res, url) => {
        requests += 1;
        urls.push(url);
        if (url.includes('streamGenerateContent')) {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'streaming unavailable' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(geminiResult('{"items":[]}', { responseId: 'resp-fallback' })));
      },
      async (baseUrl) => {
        const deltas: string[] = [];
        const body = buildVisionChatBody(
          { model: 'gemini-2.5-flash', prompt: 'p', imageDataUrl: 'data:image/jpeg;base64,AA', jsonMode: false },
          { stream: true },
        );
        const result = await runChatCompletionStream(geminiConfig(baseUrl), body, {
          onContent: (delta) => deltas.push(delta),
        });
        assert.equal(result.status, 'succeeded', `${status}: ${result.error}`);
        assert.equal(result.content, '{"items":[]}');
        assert.equal(result.providerTaskId, 'resp-fallback');
        assert.deepEqual(deltas, ['{"items":[]}']);
        assert.equal(requests, 2);
        assert.equal(urls[0], '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
        assert.equal(urls[1], '/v1beta/models/gemini-2.5-flash:generateContent');
        assert.equal(deltas.filter((delta) => delta).length, 1);
      },
    );
  }
});

test('runChatCompletionStream never retries Gemini 401/403/429/5xx, event errors or delivered content', async () => {
  let requests = 0;
  await withServer(
    (body, _index, res) => {
      requests += 1;
      const prompt = body.contents?.[0]?.parts?.[0]?.text;
      if (prompt === 'unauthorized') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad key' } }));
        return;
      }
      if (prompt === 'overloaded') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'server error' } }));
        return;
      }
      if (prompt === 'event-error') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseData({ error: { status: 'PERMISSION_DENIED', message: 'blocked by policy' } }));
        return;
      }
      if (prompt === 'abnormal-finish') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sseData({ candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'MAX_TOKENS' }] }),
        );
        return;
      }
      if (prompt === 'empty') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseData({ candidates: [{ content: { parts: [{ text: 'hidden', thought: true }] } }] }));
        return;
      }
      // interrupted
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sseData({ candidates: [{ content: { parts: [{ text: '{"items":' }] } }] }));
      setTimeout(() => res.destroy(), 5);
    },
    async (baseUrl) => {
      const config = geminiConfig(baseUrl);
      const stream = (prompt: string, options: { signal?: AbortSignal } = {}) =>
        runChatCompletionStream(config, {
          model: 'gemini-2.5-flash',
          messages: [{ role: 'user', content: prompt }],
          stream: true,
        }, options);

      const unauthorized = await stream('unauthorized');
      assert.equal(unauthorized.status, 'failed');
      assert.match(unauthorized.error ?? '', /HTTP 401/);
      assert.equal(requests, 1);

      requests = 0;
      const overloaded = await stream('overloaded');
      assert.equal(overloaded.status, 'failed');
      assert.match(overloaded.error ?? '', /HTTP 500/);
      assert.equal(requests, 1);

      requests = 0;
      const eventError = await stream('event-error');
      assert.equal(eventError.status, 'failed');
      assert.match(eventError.error ?? '', /PERMISSION_DENIED: blocked by policy/);
      assert.equal(requests, 1);

      requests = 0;
      const abnormal = await stream('abnormal-finish');
      assert.equal(abnormal.status, 'failed');
      assert.match(abnormal.error ?? '', /未正常完成（finishReason=MAX_TOKENS）/);
      assert.equal(abnormal.content, undefined);
      assert.equal(requests, 1);

      requests = 0;
      const empty = await stream('empty');
      assert.equal(empty.status, 'failed');
      assert.match(empty.error ?? '', /没有返回文本内容/);
      assert.equal(requests, 1);

      requests = 0;
      const interrupted = await stream('interrupted');
      assert.equal(interrupted.status, 'failed');
      assert.equal(requests, 1);

      // 已取消的 signal 直接失败，不发请求。
      requests = 0;
      const controller = new AbortController();
      controller.abort();
      const aborted = await stream('anything', { signal: controller.signal });
      assert.equal(aborted.status, 'failed');
      assert.match(aborted.error ?? '', /视觉模型请求已取消/);
      assert.equal(requests, 0);
    },
  );
});
