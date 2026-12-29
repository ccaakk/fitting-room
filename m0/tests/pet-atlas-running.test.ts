import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { analyzeAlpha } from '../src/pet/frame.ts';
import { PET_ATLAS_ROW_CELL_H, PET_ATLAS_ROW_CELL_W } from '../src/pet/atlas/layout.ts';
import {
  assembleRunningRow,
  buildRunningPosePrompt,
  buildRunningPoseRequest,
  generateRunningAtlasRow,
  generateRunningSlot,
  normalizeRunningFrames,
} from '../src/pet/atlas/running-row.ts';
import { RUNNING_SLOT_NAMES } from '../src/pet/atlas/running-slots.ts';
import { loadAtlasRow, saveAtlasRow, saveRunningSlot } from '../src/pet/atlas/work.ts';

const KEY = '#00B140';

function makeConfig(): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.6',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.3,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
  } as AppConfig;
}

async function singleFramePng(kind: 'A' | 'B'): Promise<Buffer> {
  const height = kind === 'A' ? 1000 : 900;
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536"><rect width="1024" height="1536" fill="${KEY}"/><rect x="${kind === 'A' ? 360 : 420}" y="260" width="240" height="${height}" rx="20" fill="#c0504d"/></svg>`,
  )).png().toBuffer();
}

function dataUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString('base64')}`;
}

function silentCosts() {
  return { add() {}, total: () => undefined };
}

test('跑步单帧提示词只描述一张图，明确 A/B 手脚方向且不出现八格或格子编号', () => {
  const a = buildRunningPosePrompt({ kind: 'A', variant: 1 });
  const b = buildRunningPosePrompt({ kind: 'B', variant: 1 });
  assert.match(a, /ONE full-body photograph/i);
  assert.match(a, /front three-quarter view/i);
  assert.match(a, /character's right leg is the leading leg/i);
  assert.match(a, /character's left arm is the forward arm/i);
  assert.match(a, /partly hidden by the body is fine/i);
  assert.match(a, /two hands must never both be in front of the torso/i);
  assert.match(b, /character's left leg is the leading leg/i);
  assert.match(b, /character's right arm is the forward arm/i);
  for (const prompt of [a, b]) {
    assert.doesNotMatch(prompt, /\bcell\b/i);
    assert.doesNotMatch(prompt, /eight/i);
    assert.doesNotMatch(prompt, /alternat/i);
    assert.doesNotMatch(prompt, /turned away from the camera/i);
  }
  const variant = buildRunningPosePrompt({ kind: 'A', variant: 2 });
  assert.match(variant, /slightly different phase/i);
  const retried = buildRunningPosePrompt({ kind: 'B', variant: 1 }, ['left arm stays forward']);
  assert.match(retried, /previous attempt was rejected/i);
  assert.match(retried, /left arm stays forward/);
});

test('跑步单帧请求使用 2K 2:3 且只带底图一张参考', () => {
  const body = buildRunningPoseRequest(
    { kind: 'A', variant: 1 },
    { bytes: Buffer.from('base'), mime: 'image/png' },
    makeConfig().relay,
  );
  const params = body.params as { images: string[]; aspect_ratio: string; resolution: string };
  assert.equal(params.images.length, 1);
  assert.equal(params.aspect_ratio, '2:3');
  assert.equal(params.resolution, '2K');
  assert.match(String(body.prompt), /character's right leg is the leading leg/i);
});

test('跑步八格固定按 A1,B1,A2,B2 交替组装', () => {
  const a1 = Buffer.from('a1');
  const b1 = Buffer.from('b1');
  const a2 = Buffer.from('a2');
  const b2 = Buffer.from('b2');
  const row = assembleRunningRow([a1, b1, a2, b2]);
  assert.equal(row.length, 8);
  assert.strictEqual(row[0], a1);
  assert.strictEqual(row[1], b1);
  assert.strictEqual(row[2], a2);
  assert.strictEqual(row[3], b2);
  assert.strictEqual(row[4], a1);
  assert.strictEqual(row[5], b1);
  assert.strictEqual(row[6], a2);
  assert.strictEqual(row[7], b2);
});

test('单帧统一到 512×684 且脚底基线一致', async () => {
  const frames = await Promise.all([
    singleFramePng('A'),
    singleFramePng('B'),
    singleFramePng('A'),
    singleFramePng('B'),
  ]);
  const normalized = await normalizeRunningFrames(frames);
  for (const frame of normalized) {
    const meta = await sharp(frame).metadata();
    assert.equal(meta.width, PET_ATLAS_ROW_CELL_W);
    assert.equal(meta.height, PET_ATLAS_ROW_CELL_H);
  }
  // B 的原始人物更矮，共用比例后仍与 A 对齐到同一条脚底线。
  const analysisA = await analyzeAlpha(normalized[0]!);
  const analysisB = await analyzeAlpha(normalized[1]!);
  assert.equal(analysisA.bbox.bottom, analysisB.bbox.bottom);
});

test('跑步右向行生成 4 张单帧、抠图后按固定顺序返回 8 帧', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-running-'));
  try {
    const calls: Array<'A' | 'B'> = [];
    const frames: Record<'A' | 'B', Buffer> = {
      A: await singleFramePng('A'),
      B: await singleFramePng('B'),
    };
    const result = await generateRunningAtlasRow({
      action: 'running-right',
      base: { bytes: Buffer.from('base'), mime: 'image/png' },
      config: makeConfig(),
      execute: async (_config, body) => {
        const prompt = String(body.prompt);
        const kind: 'A' | 'B' = /Pose A:/.test(prompt) ? 'A' : 'B';
        calls.push(kind);
        return { status: 'succeeded', totalLatencyMs: 1, resultUrl: dataUrl(frames[kind]) };
      },
      matte: async () => {
        throw new Error('色键成功时不应调用 matte');
      },
      runDir: root,
      costs: silentCosts(),
    });
    assert.equal(result.action, 'running-right');
    assert.equal(result.attempts, 1);
    assert.deepEqual(calls, ['A', 'B', 'A', 'B']);
    assert.equal(result.frames.length, 8);
    assert.strictEqual(result.frames[0], result.frames[4]);
    assert.strictEqual(result.frames[1], result.frames[5]);
    assert.strictEqual(result.frames[2], result.frames[6]);
    assert.strictEqual(result.frames[3], result.frames[7]);
    assert.notStrictEqual(result.frames[0], result.frames[1]);
    const meta = await sharp(result.frames[0]!).metadata();
    assert.equal(meta.width, PET_ATLAS_ROW_CELL_W);
    assert.equal(meta.height, PET_ATLAS_ROW_CELL_H);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('跑步单帧某张生成失败时只重试该帧，不重跑其他帧', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-running-retry-'));
  try {
    const pngA = await singleFramePng('A');
    const pngB = await singleFramePng('B');
    let attempt = 0;
    const result = await generateRunningAtlasRow({
      action: 'running-right',
      base: { bytes: Buffer.from('base'), mime: 'image/png' },
      config: makeConfig(),
      execute: async (_config, body) => {
        attempt += 1;
        const prompt = String(body.prompt);
        const kind: 'A' | 'B' = /Pose A:/.test(prompt) ? 'A' : 'B';
        if (attempt === 2) return { status: 'failed', totalLatencyMs: 1, error: 'boom' };
        return { status: 'succeeded', totalLatencyMs: 1, resultUrl: dataUrl(kind === 'A' ? pngA : pngB) };
      },
      matte: async () => {
        throw new Error('色键成功时不应调用 matte');
      },
      runDir: root,
      costs: silentCosts(),
    });
    assert.equal(result.attempts, 2);
    assert.equal(attempt, 5, 'A1 1 次 + B1 失败重试 2 次 + A2/B2 各 1 次');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('跑步单帧可单独生成，失败只重试该帧一次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-running-slot-'));
  try {
    const pngA = await singleFramePng('A');
    let calls = 0;
    const task = {
      action: 'running-right',
      base: { bytes: Buffer.from('base'), mime: 'image/png' },
      config: makeConfig(),
      execute: async () => {
        calls += 1;
        if (calls === 1) return { status: 'failed' as const, totalLatencyMs: 1, error: 'boom' };
        return { status: 'succeeded' as const, totalLatencyMs: 1, resultUrl: dataUrl(pngA) };
      },
      matte: async () => {
        throw new Error('色键成功时不应调用 matte');
      },
      runDir: root,
      costs: silentCosts(),
    };
    const generated = await generateRunningSlot(task, 'A1');
    assert.equal(generated.attempts, 2);
    assert.equal(calls, 2);
    assert.ok(generated.png.length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('跑步单帧按 slot 存储，旧版八格跑步缓存不被复用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-running-cache-'));
  try {
    const workDir = join(root, 'work');
    const frame = await sharp(Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="684"><rect x="180" y="80" width="140" height="520" fill="#c0504d"/></svg>',
    )).png().toBuffer();
    saveAtlasRow(workDir, 'running-right', Array.from({ length: 8 }, () => frame));
    assert.equal(await loadAtlasRow(workDir, 'running-right'), undefined, '旧八格缓存不再复用');
    for (const name of RUNNING_SLOT_NAMES) saveRunningSlot(workDir, name, frame);
    assert.equal((await loadAtlasRow(workDir, 'running-right'))?.length, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
