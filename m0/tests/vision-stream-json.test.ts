import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VisionJsonStreamParser,
  type VisionJsonStreamEvent,
} from '../src/vision-stream-json.ts';

function feedByChar(parser: VisionJsonStreamParser, text: string): VisionJsonStreamEvent[] {
  const events: VisionJsonStreamEvent[] = [];
  for (const char of text) events.push(...parser.push(char));
  return events;
}

test('extracts complete top-level fields and items even when split one character at a time', () => {
  const text = [
    '```json\n',
    '{"subject":{"type":"person","description":"woman with {braces} and \\"quote\\"","bbox":[0,0,1000,1000]},',
    '"action":{"label":"叉腰","prompt":"Stand with a smile."},',
    '"legwearCheck":{"legsVisible":true,"hosiery":"none","evidence":"bare skin"},',
    '"items":[',
    '{"subcategory":"shirt","color":"白色","bbox":[1,2,3,4],"garmentAttributes":{"visibleParts":["collar","cuff"]}},',
    '{"subcategory":"bottoms","color":"黑{色}","notes":"a } inside a string"}',
    ']}\n```',
  ].join('');
  const parser = new VisionJsonStreamParser();
  const events = feedByChar(parser, text);

  const fields = events.filter((event) => event.type === 'field');
  assert.deepEqual(fields.map((event) => event.key), ['subject', 'action', 'legwearCheck']);
  assert.deepEqual(fields[0]!.value, {
    type: 'person',
    description: 'woman with {braces} and "quote"',
    bbox: [0, 0, 1000, 1000],
  });
  assert.deepEqual(fields[1]!.value, { label: '叉腰', prompt: 'Stand with a smile.' });
  assert.deepEqual(fields[2]!.value, { legsVisible: true, hosiery: 'none', evidence: 'bare skin' });

  const items = events.filter((event) => event.type === 'item');
  assert.deepEqual(items.map((event) => event.index), [0, 1]);
  assert.deepEqual(items[0]!.value, {
    subcategory: 'shirt',
    color: '白色',
    bbox: [1, 2, 3, 4],
    garmentAttributes: { visibleParts: ['collar', 'cuff'] },
  });
  assert.deepEqual(items[1]!.value, {
    subcategory: 'bottoms',
    color: '黑{色}',
    notes: 'a } inside a string',
  });
  assert.equal(events.filter((event) => event.type === 'itemsClosed').length, 1);
  assert.equal(events.filter((event) => event.type === 'rootClosed').length, 1);
  assert.equal(events.some((event) => event.type === 'error'), false);
});

test('emits items before subject when the model returns fields out of order', () => {
  const parser = new VisionJsonStreamParser();
  const events = feedByChar(
    parser,
    '{"items":[{"subcategory":"hat"}],"subject":{"type":"garment","bbox":[10,10,900,900]}}',
  );
  assert.deepEqual(events.map((event) => `${event.type}:${'key' in event ? event.key : 'index' in event ? event.index : ''}`), [
    'item:0',
    'itemsClosed:',
    'field:subject',
    'rootClosed:',
  ]);
});

test('accepts whitespace, CRLF and nested containers inside an item', () => {
  const parser = new VisionJsonStreamParser();
  const events = feedByChar(
    parser,
    '{\r\n\t"items": [\r\n\t{ "bbox": [1, 2, 3, 4], "nested": {"a": [true, null, -1.5]} }\r\n],\r\n\t"subject": {"type":"garment"}\r\n}',
  );
  const items = events.filter((event) => event.type === 'item');
  assert.equal(items.length, 1);
  assert.deepEqual(items[0]!.value, {
    bbox: [1, 2, 3, 4],
    nested: { a: [true, null, -1.5] },
  });
  assert.equal(events.some((event) => event.type === 'error'), false);
});

test('a second push continues from where the first stopped', () => {
  const parser = new VisionJsonStreamParser();
  const first = parser.push('{"items":[{"subcategory":"shirt"},');
  assert.deepEqual(first.filter((event) => event.type === 'item').map((event) => event.index), [0]);
  const second = parser.push('{"subcategory":"pants"}],"subject":{"type":"person"}}');
  assert.deepEqual(second.filter((event) => event.type === 'item').map((event) => event.index), [1]);
  assert.equal(second.some((event) => event.type === 'itemsClosed'), true);
});