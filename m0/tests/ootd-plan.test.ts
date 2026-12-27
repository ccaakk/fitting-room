import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppConfig } from '../src/config.ts';
import {
  buildOotdPlanPrompt,
  generateOotdPlan,
  parseOotdPlan,
} from '../src/ootd-plan.ts';
import type { ChatCompletionResult } from '../src/providers/relay-vision.ts';
import type { WardrobeRunRecord } from '../src/types.ts';

function makeConfig(overrides: Partial<AppConfig['relay']> = {}): AppConfig {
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
      visionUnitCostCny: 0.01,
      ...overrides,
    },
    dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    bailianModel: 'aitryon-plus',
    aidgeEndpoint: 'https://aidge.invalid/',
    signedUrlTtlSeconds: 3600,
    pollIntervalMs: 5000,
    pollTimeoutMs: 300_000,
    costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.8 },
  };
}

function proposal(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: `方案 ${index + 1}`,
    labelEn: `LOOK ${index + 1}`,
    scene: '安静的城市街角',
    pose: '自然站立，重心放在一条腿上',
    composition: {
      framing: '七分身',
      subjectScale: '人物占画面约三分之二',
      cameraAngle: '略低机位平视',
      lensLook: '50mm 自然透视',
    },
    lighting: '傍晚柔和侧光',
    prompt:
      'A natural three-quarter street portrait at a quiet city corner, the person filling about two thirds of the frame from a slightly low camera angle with a fifty millimeter lens look and warm soft evening side light.',
    ...overrides,
  };
}

function validJson(overrides: Record<string, unknown>[] = []): string {
  const proposals = [0, 1, 2, 3].map((index) => proposal(index, overrides[index] ?? {}));
  return JSON.stringify({ analysis: '剪裁利落的一套穿搭', proposals });
}

test('parseOotdPlan assigns fixed ids and slots to exactly four valid plans', () => {
  const parsed = parseOotdPlan(validJson());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok && parsed.proposals.length, 4);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.proposals.map((plan) => plan.id), ['plan-1', 'plan-2', 'plan-3', 'plan-4']);
  assert.deepEqual(parsed.proposals.map((plan) => plan.slot), ['shot-1', 'shot-2', 'shot-3', 'shot-4']);
  assert.equal(parsed.analysis, '剪裁利落的一套穿搭');
  assert.equal(parsed.proposals[0]!.composition.framing, '七分身');
});

test('parseOotdPlan rejects the whole batch when any plan is invalid', () => {
  const tooFew = JSON.stringify({ proposals: [proposal(0), proposal(1), proposal(2)] });
  assert.equal(parseOotdPlan(tooFew).ok, false);
  assert.match((parseOotdPlan(tooFew) as { error: string }).error, /恰好 4 个/);

  const duplicateLabel = parseOotdPlan(validJson([{}, {}, { labelEn: 'LOOK 1' }]));
  assert.equal(duplicateLabel.ok, false);
  assert.match((duplicateLabel as { error: string }).error, /短标签重复/);

  const badComposition = parseOotdPlan(validJson([{}, { composition: { framing: '全身' } }]));
  assert.equal(badComposition.ok, false);
  assert.match((badComposition as { error: string }).error, /构图字段不完整/);

  const chinesePrompt = parseOotdPlan(validJson([{ prompt: '这是一段中文提示词而不是给生图模型的英文摄影说明内容还需要足够长一些才可以。' }]));
  assert.equal(chinesePrompt.ok, false);
  assert.match((chinesePrompt as { error: string }).error, /英文摄影说明无效/);
});

test('buildOotdPlanPrompt asks for four distinct outfit-led photography plans', () => {
  const prompt = buildOotdPlanPrompt();
  assert.match(prompt, /恰好 4 个|恰好 4 项|恰好 4/);
  assert.match(prompt, /不换装/);
  assert.match(prompt, /景别/);
  assert.match(prompt, /人物占比/);
  assert.match(prompt, /构图/);
  assert.match(prompt, /labelEn/);
});

test('generateOotdPlan sends the source image to the vision model and records a failed parse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-plan-gen-'));
  try {
    let bodySeen: Record<string, unknown> | undefined;
    const ledger: WardrobeRunRecord[] = [];
    const ok = await generateOotdPlan({
      source: { bytes: Buffer.from('source-image'), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: root,
      recordLedger: (record) => ledger.push(record),
      execute: async (_config, body) => {
        bodySeen = body;
        return {
          status: 'succeeded',
          content: validJson(),
          totalLatencyMs: 10,
          usage: { cost: 0.01 },
        } satisfies ChatCompletionResult;
      },
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.proposals.length, 4);
    assert.equal(ok.record?.kind, 'vision');
    assert.equal(ledger.length, 1);
    assert.match(JSON.stringify(bodySeen), /data:image\/jpeg;base64/);
    assert.match(JSON.stringify(bodySeen), /vision-model/);
    assert.ok(existsSync(join(root, ok.record!.runId, 'request.json')));

    const bad = await generateOotdPlan({
      source: { bytes: Buffer.from('source-image'), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: root,
      recordLedger: () => undefined,
      execute: async () => ({
        status: 'succeeded',
        content: '{"proposals":[]}',
        totalLatencyMs: 10,
        usage: { cost: 0.01 },
      }),
    });
    assert.equal(bad.proposals.length, 0);
    assert.match(bad.error ?? '', /恰好 4 个/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('generateOotdPlan runs with only a dedicated vision API key', async () => {
  let called = false;
  const outcome = await generateOotdPlan({
    source: { bytes: Buffer.from('x'), mime: 'image/jpeg' },
    config: makeConfig({ apiKey: '', visionApiKey: 'vision-only-key' }),
    runsDir: undefined,
    execute: async () => {
      called = true;
      return { status: 'succeeded', content: validJson(), totalLatencyMs: 1 };
    },
  });
  assert.equal(called, true);
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.proposals.length, 4);
});

test('generateOotdPlan does not call the model without a vision model', async () => {
  let called = false;
  const outcome = await generateOotdPlan({
    source: { bytes: Buffer.from('x'), mime: 'image/jpeg' },
    config: makeConfig({ visionModel: '' }),
    execute: async () => {
      called = true;
      return { status: 'succeeded', content: validJson(), totalLatencyMs: 1 };
    },
  });
  assert.equal(called, false);
  assert.match(outcome.error ?? '', /未配置视觉模型/);
});

test('generateOotdPlan retries once without JSON mode when the relay rejects response_format', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-ootd-plan-retry-'));
  try {
    const bodies: Array<Record<string, unknown>> = [];
    const outcome = await generateOotdPlan({
      source: { bytes: Buffer.from('x'), mime: 'image/jpeg' },
      config: makeConfig(),
      runsDir: root,
      recordLedger: () => undefined,
      execute: async (_config, body) => {
        bodies.push(body);
        if (bodies.length === 1) {
          return {
            status: 'failed',
            error: 'HTTP 400: response_format is not supported',
            totalLatencyMs: 1,
          };
        }
        return { status: 'succeeded', content: validJson(), totalLatencyMs: 1, usage: { cost: 0.01 } };
      },
    });
    assert.equal(bodies.length, 2);
    assert.equal(outcome.proposals.length, 4);
    assert.equal(
      JSON.parse(readFileSync(join(root, outcome.record!.runId, 'request.json'), 'utf8')).response_format,
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});