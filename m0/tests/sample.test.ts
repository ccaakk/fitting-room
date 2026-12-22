import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { expandEnvReferences } from '../src/config.ts';
import { normalizeSampleImage } from '../src/image-prep.ts';
import { buildImagesEndpoint, extractImageReference } from '../src/providers/openai-images.ts';
import { SAMPLE_UNITS } from '../src/sample-prompts.ts';

test('sample units cover the 6 required assets and 8 candidates', () => {
  assert.equal(SAMPLE_UNITS.length, 6);
  assert.equal(new Set(SAMPLE_UNITS.map((unit) => unit.id)).size, 6);
  assert.equal(SAMPLE_UNITS.reduce((sum, unit) => sum + unit.candidates, 0), 8);

  assert.deepEqual(
    [...SAMPLE_UNITS.map((unit) => unit.outputFile)].sort(),
    [
      'fixtures/garments/bottom-jeans.jpg',
      'fixtures/garments/dress.jpg',
      'fixtures/garments/outfit-top-bottom-shoes.jpg',
      'fixtures/garments/top-tee.jpg',
      'fixtures/models/female-front.jpg',
      'fixtures/models/male-front.jpg',
    ],
  );

  for (const unit of SAMPLE_UNITS) {
    assert.ok(unit.prompt.length > 80, `${unit.id} prompt too short`);
    assert.equal(`${unit.width}x${unit.height}`, unit.size);
    assert.ok(unit.checks.length > 0);
    assert.match(unit.prompt, /no text/i);
  }
});

test('env values expand ${VAR} references', () => {
  const values: Record<string, string> = { BAILIAN_UNIT_COST_CNY: '0.50' };
  const lookup = (name: string): string | undefined => values[name];

  assert.equal(expandEnvReferences('${BAILIAN_UNIT_COST_CNY}', lookup), '0.50');
  assert.equal(expandEnvReferences('${MISSING_VAR}', lookup), '');
  assert.equal(expandEnvReferences('plain', lookup), 'plain');
});

test('images endpoint accepts a v1 base URL', () => {
  assert.equal(
    buildImagesEndpoint('https://relay.example.com/v1'),
    'https://relay.example.com/v1/images/generations',
  );
  assert.equal(
    buildImagesEndpoint('https://relay.example.com/v1/'),
    'https://relay.example.com/v1/images/generations',
  );
});

test('images endpoint adds /v1 for a host-only relay URL', () => {
  assert.equal(
    buildImagesEndpoint('https://relay.example.com'),
    'https://relay.example.com/v1/images/generations',
  );
  assert.equal(
    buildImagesEndpoint('https://relay.example.com/'),
    'https://relay.example.com/v1/images/generations',
  );
});

test('images endpoint keeps an already complete endpoint', () => {
  assert.equal(
    buildImagesEndpoint('https://relay.example.com/v1/images/generations'),
    'https://relay.example.com/v1/images/generations',
  );
  assert.equal(
    buildImagesEndpoint('https://relay.example.com/v1/images/generations/'),
    'https://relay.example.com/v1/images/generations',
  );
});

test('images endpoint rejects non-http URLs', () => {
  assert.throws(() => buildImagesEndpoint('ftp://relay.example.com/v1'), /必须是 http 或 https/);
  assert.throws(() => buildImagesEndpoint('not a url'), /不是合法 URL/);
});

test('image response parser supports b64_json and url', () => {
  assert.deepEqual(extractImageReference({ data: [{ b64_json: 'abc' }] }), { b64Json: 'abc' });
  assert.deepEqual(
    extractImageReference({ data: [{ url: 'https://cdn.example.com/a.png' }] }),
    { url: 'https://cdn.example.com/a.png' },
  );
  assert.equal(extractImageReference({ data: [] }), undefined);
  assert.equal(extractImageReference({ data: [{ revised_prompt: 'x' }] }), undefined);
});

test('normalizes an arbitrary image to the requested JPEG size', async () => {
  const source = await sharp({
    create: { width: 30, height: 50, channels: 3, background: { r: 200, g: 30, b: 30 } },
  })
    .png()
    .toBuffer();

  const output = await normalizeSampleImage(source, 128, 192, '#f2f2f2');
  const meta = await sharp(output).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 128);
  assert.equal(meta.height, 192);
  assert.ok(output.length < 5 * 1024 * 1024);
});
