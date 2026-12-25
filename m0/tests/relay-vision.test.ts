import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildChatCompletionsUrl,
  buildVisionChatBody,
  extractChatContent,
  sanitizeChatRequest,
} from '../src/providers/relay-vision.ts';

test('buildChatCompletionsUrl joins the relay root with /v1/chat/completions', () => {
  assert.equal(buildChatCompletionsUrl('https://api.lk888.ai'), 'https://api.lk888.ai/v1/chat/completions');
  assert.equal(buildChatCompletionsUrl('https://proxy.example/fitting/'), 'https://proxy.example/fitting/v1/chat/completions');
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
