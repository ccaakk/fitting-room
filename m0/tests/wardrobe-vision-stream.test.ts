import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import type { ChatCompletionResult } from '../src/providers/relay-vision.ts';
import type { WardrobeRunRecord } from '../src/types.ts';
import {
  streamWardrobeVisionParse,
  type VisionStreamEvent,
} from '../src/wardrobe-vision-stream.ts';

function makeConfig(): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.05,
      visionModel: 'gemini-2.5-flash',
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

async function flatJpeg(width = 1000, height = 1000): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#556677' } }).jpeg().toBuffer();
}

function success(content: string): ChatCompletionResult {
  return { status: 'succeeded', totalLatencyMs: 10, content, usage: { cost: 0.01 } };
}

type Gate = { promise: Promise<void>; release: () => void };

function makeGate(): Gate {
  let release = (): void => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function startRun(
  streaming: (onContent: (delta: string) => void, gate: Gate) => Promise<ChatCompletionResult>,
  options: { image?: Buffer; ledger?: WardrobeRunRecord[]; runsDir: string },
) {
  const gate = makeGate();
  return {
    gate,
    events: streamWardrobeVisionParse({
      image: options.image ?? (await flatJpeg()),
      config: makeConfig(),
      runsDir: options.runsDir,
      recordLedger: (record) => options.ledger?.push(record),
      executeStream: async (_config, _body, streamOptions) =>
        streaming((delta) => streamOptions.onContent?.(delta), gate),
    }),
  };
}

async function next<T>(iterator: AsyncGenerator<T>): Promise<T> {
  const result = await iterator.next();
  assert.equal(result.done, false);
  return result.value;
}

test('streaming parse yields candidates before the model finishes and emits warnings/action in done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-stream-'));
  const ledger: WardrobeRunRecord[] = [];
  try {
    const prefix = '{"subject":{"type":"person","bbox":[0,0,1000,1000]},"legwearCheck":{"legsVisible":false},"items":['
      + '{"subcategory":"tshirt","color":"白色","bbox":[100,100,400,400]},'
      + '{"subcategory":"jeans","color":"蓝色","bbox":[100,450,500,900]},';
    const tail = '{"subcategory":"cap","color":"黑色","bbox":[600,50,800,200]}],'
      + '"action":{"label":"叉腰","prompt":"Stand with a hand on your hip."}}';
    let modelFinished = false;
    const { gate, events } = await startRun(async (onContent, streamGate) => {
      onContent(prefix);
      await streamGate.promise;
      onContent(tail);
      modelFinished = true;
      return success(prefix + tail);
    }, { runsDir: dir, ledger });

    const iterator = events;
    const start = await next(iterator);
    assert.equal(start.type, 'start');
    assert.equal(start.model, 'gemini-2.5-flash');

    const first = await next(iterator);
    assert.equal(first.type, 'candidate');
    assert.equal(modelFinished, false);
    assert.equal(first.index, 0);
    assert.equal(first.candidate.subcategory, 'tshirt');
    assert.equal(first.candidate.image.subarray(0, 2).toString('hex'), 'ffd8');

    const second = await next(iterator);
    assert.equal(second.type, 'candidate');
    assert.equal(second.index, 1);
    assert.equal(second.candidate.subcategory, 'jeans');
    assert.equal(modelFinished, false);

    gate.release();
    const third = await next(iterator);
    assert.equal(third.type, 'candidate');
    assert.equal(third.index, 2);
    assert.equal(third.candidate.subcategory, 'cap');
    const done = await next(iterator);
    assert.equal(done.type, 'done');
    assert.equal(done.record.status, 'succeeded');
    assert.equal(done.record.itemCount, 3);
    assert.equal(done.action?.label, '叉腰');
    assert.deepEqual(done.action?.props, []);
    assert.ok(done.poseReference && done.poseReference.length > 0);
    assert.equal(ledger.length, 1);
    assert.equal((await iterator.next()).done, true);
    assert.equal(existsSync(join(dir, done.record.runId, 'summary.json')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streaming parse widens the pose reference to include action props', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-stream-prop-'));
  try {
    const content = JSON.stringify({
      subject: { type: 'person', bbox: [400, 100, 700, 1000] },
      items: [],
      action: {
        label: '坐椅比耶',
        prompt: 'Sit on a wooden chair and raise her left hand in a V sign.',
        props: [{ label: '木椅', description: 'a wooden chair', bbox: [100, 500, 900, 980] }],
      },
    });
    const { events } = await startRun(
      async () => success(content),
      { runsDir: dir, image: await flatJpeg(1200, 1600) },
    );
    const iterator = events;
    await next(iterator);
    const done = await next(iterator);
    assert.equal(done.type, 'done');
    assert.equal(done.action?.label, '坐椅比耶');
    assert.deepEqual(done.action?.props, [
      { label: '木椅', description: 'a wooden chair', bbox: [100, 500, 900, 980] },
    ]);
    assert.ok(done.poseReference);
    const meta = await sharp(done.poseReference).metadata();
    // 只裁主体框会窄得多；并上椅子后参考图明显更宽。
    assert.ok((meta.width ?? 0) > 600, `expected prop-aware width > 600, got ${meta.width}`);
    assert.ok((meta.height ?? 0) <= 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streaming parse emits a single-item photo as soon as items closes, before action arrives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-stream-'));
  try {
    const prefix = '{"subject":{"type":"person","bbox":[100,100,900,900]},"items":[{"subcategory":"dress","color":"黑色","bbox":[200,200,800,900]}]';
    const tail = ',"action":{"label":"站立","prompt":"Stand straight."}}';
    const { gate, events } = await startRun(async (onContent, streamGate) => {
      onContent(prefix);
      await streamGate.promise;
      onContent(tail);
      return success(prefix + tail);
    }, { runsDir: dir });

    const iterator = events;
    await next(iterator);
    const candidate = await next(iterator);
    assert.equal(candidate.type, 'candidate');
    assert.equal(candidate.candidate.cropped, false);
    gate.release();
    const done = await next(iterator);
    assert.equal(done.type, 'done');
    assert.equal(done.record.itemCount, 1);
    assert.equal(done.action?.label, '站立');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streaming parse keeps delivered candidates and settles once when the stream later fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-stream-'));
  const ledger: WardrobeRunRecord[] = [];
  try {
    const prefix = '{"subject":{"type":"person","bbox":[0,0,1000,1000]},"items":['
      + '{"subcategory":"tshirt","color":"白色","bbox":[100,100,400,400]},'
      + '{"subcategory":"jeans","color":"蓝色","bbox":[100,450,500,900]}';
    const { gate, events } = await startRun(async (onContent, streamGate) => {
      onContent(prefix);
      await streamGate.promise;
      return { status: 'failed', totalLatencyMs: 20, error: '视觉模型请求失败 HTTP 500' };
    }, { runsDir: dir, ledger });

    const iterator = events;
    await next(iterator);
    assert.equal((await next(iterator)).type, 'candidate');
    assert.equal((await next(iterator)).type, 'candidate');
    gate.release();
    const failed = await next(iterator);
    assert.equal(failed.type, 'error');
    assert.match(failed.error, /HTTP 500/);
    assert.equal(failed.record.status, 'failed');
    assert.equal(failed.record.itemCount, 2);
    assert.equal(ledger.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('abandoning the stream early aborts the run and settles exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-stream-'));
  const ledger: WardrobeRunRecord[] = [];
  try {
    const prefix = '{"subject":{"type":"person","bbox":[0,0,1000,1000]},"items":['
      + '{"subcategory":"tshirt","color":"白色","bbox":[100,100,400,400]},'
      + '{"subcategory":"jeans","color":"蓝色","bbox":[100,450,500,900]}';
    const { gate, events } = await startRun(async (onContent, streamGate) => {
      onContent(prefix);
      await streamGate.promise;
      return success(prefix + ']}');
    }, { runsDir: dir, ledger });

    await next(events);
    const candidate = await next(events);
    assert.equal(candidate.type, 'candidate');
    await events.return(undefined as never);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.status, 'failed');
    assert.match(ledger[0]!.error ?? '', /取消/);
    gate.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('streaming parse carries the costume bare-legs verdict on the costume candidate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-stream-costume-'));
  try {
    const content = JSON.stringify({
      subject: { type: 'person', bbox: [0, 0, 1000, 1000] },
      legwearCheck: { legsVisible: true, hosiery: 'none', evidence: 'bare legs' },
      items: [
        { subcategory: 'costume', color: '白色', bbox: [70, 30, 930, 980] },
        { subcategory: 'wig', color: '银色', bbox: [300, 30, 700, 260] },
      ],
      action: { label: '正面站立', prompt: 'Stand facing the viewer with feet together.', props: [] },
    });
    const { events } = await startRun(async (onContent) => {
      onContent(content);
      return success(content);
    }, { runsDir: dir });

    const candidates: Array<Extract<VisionStreamEvent, { type: 'candidate' }>['candidate']> = [];
    for await (const event of events) {
      if (event.type === 'candidate') candidates.push(event.candidate);
    }
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0]!.subcategory, 'costume');
    assert.equal(candidates[0]!.legsBare, true);
    assert.equal(candidates[1]!.subcategory, 'wig');
    assert.equal('legsBare' in candidates[1]!, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
