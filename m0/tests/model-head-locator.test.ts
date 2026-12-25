import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import type { ChatCompletionResult } from '../src/providers/relay-vision.ts';
import { locateModelHead } from '../src/model-head-locator.ts';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
      visionModel: 'vision-model',
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
    ...overrides,
  };
}

async function sampleImage(): Promise<Buffer> {
  return sharp({ create: { width: 120, height: 240, channels: 3, background: '#445566' } }).jpeg().toBuffer();
}

function ok(content: string): ChatCompletionResult {
  return { status: 'succeeded', totalLatencyMs: 1, content, usage: undefined };
}

function failed(error: string): ChatCompletionResult {
  return { status: 'failed', totalLatencyMs: 1, error };
}

test('model head locator asks only for a normalized head box and sends a normalized JPEG', async () => {
  let seen: Record<string, unknown> | undefined;
  const box = await locateModelHead({
    image: await sampleImage(),
    config: makeConfig(),
    execute: async (_config, body) => {
      seen = body;
      return ok(JSON.stringify({ headBox: [600, 280, 740, 460] }));
    },
  });
  assert.deepEqual(box, [600, 280, 740, 460]);
  assert.ok(seen);
  const messages = seen.messages as Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
  const prompt = messages[0]!.content[0]!.text ?? '';
  assert.match(prompt, /headBox/);
  assert.match(prompt, /entire head/i);
  assert.match(prompt, /do not include (the )?torso|not (the )?torso|exclude.*torso/i);
  assert.match(prompt, /return null/i);
  assert.match(prompt, /0-1000/);
  const imageUrl = messages[0]!.content[1]!.image_url!.url;
  assert.match(imageUrl, /^data:image\/jpeg;base64,/);
  assert.deepEqual(seen.response_format, { type: 'json_object' });
});

test('model head locator rejects missing, malformed and out-of-bounds boxes', async () => {
  const image = await sampleImage();
  for (const content of [
    'not json',
    '{"headBox":null}',
    '{"headBox":[100,200,100,300]}',
    '{"headBox":[-1,10,100,200]}',
    '{"headBox":[100,200,1001,300]}',
    '{"headBox":[100,200,101,201]}',
    '{"headBox":["100",200,300,400]}',
    '{}',
  ]) {
    const box = await locateModelHead({
      image,
      config: makeConfig(),
      execute: async () => ok(content),
    });
    assert.equal(box, undefined, content);
  }
});

test('model head locator skips the request when the vision model is not configured', async () => {
  let called = false;
  const result = await locateModelHead({
    image: await sampleImage(),
    config: makeConfig({
      relay: {
        ...makeConfig().relay,
        visionModel: undefined,
      },
    }),
    execute: async () => {
      called = true;
      return ok('{"headBox":[100,200,300,400]}');
    },
  });
  assert.equal(result, undefined);
  assert.equal(called, false);
});

test('model head locator retries once without JSON mode when the relay rejects response_format', async () => {
  const bodies: Record<string, unknown>[] = [];
  const result = await locateModelHead({
    image: await sampleImage(),
    config: makeConfig(),
    execute: async (_config, body) => {
      bodies.push(body);
      if (bodies.length === 1) return failed('视觉模型请求失败 HTTP 400: response_format is not supported');
      return ok(JSON.stringify({ headBox: [100, 200, 300, 400] }));
    },
  });
  assert.deepEqual(result, [100, 200, 300, 400]);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0]!.response_format, { type: 'json_object' });
  assert.equal(bodies[1]!.response_format, undefined);
});

test('model head locator returns undefined instead of throwing on request failure', async () => {
  const result = await locateModelHead({
    image: await sampleImage(),
    config: makeConfig(),
    execute: async () => failed('视觉模型请求失败 HTTP 502'),
  });
  assert.equal(result, undefined);
});