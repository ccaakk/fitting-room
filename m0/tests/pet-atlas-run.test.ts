import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';
import { buildPetAtlasPlan, petAtlasPlanInfo } from '../src/pet/atlas/plan.ts';
import { parseAtlasQaVerdict, ATLAS_QA_PROMPT } from '../src/pet/atlas/qa.ts';
import { runPetAtlas } from '../src/pet/atlas/run.ts';
import {
  hasAtlasWork,
  loadAtlasBase,
  loadAtlasRow,
  loadAtlasRowProblems,
  removeAtlasWork,
  saveAtlasBase,
  saveAtlasRow,
  saveAtlasRowProblems,
} from '../src/pet/atlas/work.ts';
import type { OotdSpriteRunRecord } from '../src/types.ts';

const KEY = '#00B140';
const CELL_W = 512;
const CELL_H = 684;

function makeConfig(overrides: Partial<AppConfig['relay']> = {}): AppConfig {
  return {
    sampleModel: 'gpt-image-1',
    relay: {
      apiKey: 'fake-key',
      baseUrl: 'https://relay.invalid',
      model: 'tt-image-2.5',
      version: 'flare',
      protocol: 'media',
      unitCostCny: 0.3,
      visionModel: 'vision-model',
      visionUnitCostCny: 0.02,
      ...overrides,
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

async function basePng(): Promise<Buffer> {
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536"><rect width="1024" height="1536" fill="${KEY}"/><rect x="400" y="200" width="220" height="1100" fill="#c0504d"/></svg>`,
  )).png().toBuffer();
}

async function stripPng(action: string, bad = false): Promise<Buffer> {
  const parts: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const col = index % 4;
    const row = Math.floor(index / 4);
    const left = col * CELL_W;
    const top = row * CELL_H;
    parts.push(`<rect x="${left}" y="${top}" width="${CELL_W}" height="${CELL_H}" fill="${KEY}"/>`);
    // 跳跃最高点抬升 80px，仍与格子上沿保留 20px 余量（触格会被质检拒绝）。
    const lift = action === 'jumping' && (index === 3 || index === 4) ? 80 : 0;
    const bodyTop = bad && index === 0 ? top - 60 : top + 100 - lift;
    const body = bad && index === 0
      ? `<rect x="${left + 200}" y="${top}" width="100" height="620" fill="#c0504d"/>`
      : `<rect x="${left + 200}" y="${bodyTop}" width="100" height="${520 - lift}" rx="12" fill="#c0504d"/>`;
    parts.push(body);
  }
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1368">${parts.join('')}</svg>`,
  )).png().toBuffer();
}

function actionFromPrompt(prompt: string): string | undefined {
  if (/canonical full-body reference/.test(prompt)) return 'base';
  for (const action of ATLAS_GENERATED_ACTIONS) {
    if (prompt.includes(`\n${action.toUpperCase()}:`)) return action;
  }
  return undefined;
}

function dataUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString('base64')}`;
}

test('图集计划：1 底图 + 8 行 = 9 次生图，含重试与视觉 QA 费用', () => {
  const plan = buildPetAtlasPlan(makeConfig().relay);
  assert.equal(plan.baseCalls, 1);
  assert.equal(plan.maxBaseCalls, 2);
  assert.equal(plan.maxBaseRetries, 1);
  assert.equal(plan.imageCalls, 9);
  assert.equal(plan.maxImageCalls, 18);
  assert.equal(plan.visionCalls, 1);
  assert.equal(plan.maxRowRetries, 1);
  assert.ok(Math.abs(plan.estimatedCostCny - (9 * 0.3 + 1 * 0.02)) < 1e-6);
  const resume = buildPetAtlasPlan(makeConfig().relay, { baseCalls: 0, rowCalls: 1 });
  assert.equal(resume.imageCalls, 1);
  assert.equal(resume.maxImageCalls, 2);
  assert.ok(Math.abs(resume.estimatedCostCny - (1 * 0.3 + 1 * 0.02)) < 1e-6);
  const info = petAtlasPlanInfo(makeConfig().relay);
  assert.equal(info.available, true);
  const noKey = petAtlasPlanInfo(makeConfig({ apiKey: '' }).relay);
  assert.equal(noKey.available, false);
  assert.match(noKey.reason ?? '', /生图 Key/);
});

test('视觉 QA 提示词与响应解析', () => {
  assert.match(ATLAS_QA_PROMPT, /8 columns by 9 rows/);
  for (const action of ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review']) {
    assert.ok(ATLAS_QA_PROMPT.includes(action), `提示词应列出 ${action}`);
  }
  assert.match(ATLAS_QA_PROMPT, /identity/);
  assert.match(ATLAS_QA_PROMPT, /repairRows/);
  assert.deepEqual(parseAtlasQaVerdict('```json\n{"ok":true,"problems":[],"repairRows":[]}\n```'), {
    ok: true,
    problems: [],
    repairRows: [],
  });
  const bad = parseAtlasQaVerdict('{"ok":false,"problems":["waving arm drifts"],"repairRows":["waving","nope"]}');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.repairRows, ['waving']);
  assert.throws(() => parseAtlasQaVerdict('not json'), /无法解析/);
});

test('runPetAtlas 成功：9 次生图、逐行抠图质检、打包图集与 momoyu 帧并落盘', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-atlas-'));
  try {
    const bodies: Array<Record<string, unknown>> = [];
    const reserved: Array<Record<string, unknown>> = [];
    const settled: OotdSpriteRunRecord[] = [];
    let matteCalls = 0;
    let visionCalls = 0;
    const outcome = await runPetAtlas({
      sourceRunId: 'run-source',
      setId: 'lookset-abc',
      slot: 'shot-1',
      slotLabel: '街拍造型',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-atlas-demo',
      displayName: '图集桌宠',
      runsDir: root,
      execute: async (_config, body) => {
        bodies.push(body);
        const action = actionFromPrompt(String(body.prompt));
        assert.ok(action, '请求应能识别是底图还是哪个动作行');
        const png = action === 'base' ? await basePng() : await stripPng(action);
        return {
          status: 'succeeded',
          resultUrl: dataUrl(png),
          totalLatencyMs: 10,
          usage: { cost: 0.3 },
        };
      },
      matte: async () => {
        matteCalls += 1;
        return stripPng('idle');
      },
      vision: async (_config, contactSheetPng) => {
        visionCalls += 1;
        const meta = await sharp(contactSheetPng).metadata();
        assert.deepEqual([meta.width, meta.height], [1536, 1872]);
        return { ok: true, problems: [], repairRows: [] };
      },
      recorder: {
        reserve: (input) => reserved.push(input as unknown as Record<string, unknown>),
        settle: (record) => settled.push(record as unknown as OotdSpriteRunRecord),
      },
      recordLedger: () => {
        throw new Error('有 recorder 时不应写本地账本');
      },
    });
    assert.equal(outcome.record.kind, 'sprite');
    assert.equal(outcome.record.status, 'succeeded');
    assert.match(outcome.record.runId, /^petatlas-shot-1-/);
    assert.match(outcome.record.estimatedSummary ?? '', /桌宠图集/);
    assert.equal(outcome.record.cols, 8);
    assert.equal(outcome.record.rows, 9);
    assert.equal(outcome.record.width, 1536);
    assert.equal(outcome.record.height, 1872);
    assert.ok(outcome.record.actualCostCny && outcome.record.actualCostCny > 2.4, '9 次调用成本应累加');
    assert.equal(bodies.length, 9);
    assert.equal(matteCalls, 0, '色键成功时不走 matte');
    assert.equal(visionCalls, 1);
    assert.equal(reserved.length, 1);
    assert.equal(settled.length, 1);
    assert.equal(outcome.skin?.manifest.source.kind, 'pet-atlas');
    assert.equal(outcome.skin?.manifest.render?.kind, 'atlas');
    assert.equal(outcome.skin?.files.size, 75);
    assert.ok(outcome.record.resultFile && existsSync(outcome.record.resultFile));
    const runDir = join(root, outcome.record.runId);
    assert.ok(existsSync(join(runDir, 'base', 'result.png')));
    for (const action of ATLAS_GENERATED_ACTIONS) {
      assert.ok(existsSync(join(runDir, action, 'result.png')), `应有 ${action} 行产物`);
    }
    assert.ok(existsSync(join(runDir, 'atlas-summary.json')));
    assert.ok(existsSync(join(runDir, 'qa', 'report.json')));
    const qaReport = JSON.parse(readFileSync(join(runDir, 'qa', 'report.json'), 'utf8'));
    assert.equal(qaReport.skipped, false);
    assert.equal(qaReport.verdict.ok, true);
    const baseBody = bodies.find((body) => /canonical full-body reference/.test(String(body.prompt)))!;
    assert.equal((baseBody.params as { aspect_ratio: string }).aspect_ratio, '2:3');
    const rowBody = bodies.find((body) => String(body.prompt).includes('\nWAVING:'))!;
    assert.equal((rowBody.params as { aspect_ratio: string }).aspect_ratio, '3:2');
    assert.equal((rowBody.params as { images: string[] }).images.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runPetAtlas 单行质检失败只重试该行，重试带上失败原因', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-atlas-retry-'));
  try {
    const attempts = new Map<string, number>();
    const prompts: string[] = [];
    const outcome = await runPetAtlas({
      sourceRunId: 'run-source',
      slot: 'history',
      slotLabel: '试衣结果',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-atlas-retry',
      displayName: '重试桌宠',
      runsDir: root,
      execute: async (_config, body) => {
        const prompt = String(body.prompt);
        prompts.push(prompt);
        const action = actionFromPrompt(prompt)!;
        if (action !== 'base') {
          const n = (attempts.get(action) ?? 0) + 1;
          attempts.set(action, n);
        }
        const png = action === 'base' ? await basePng() : await stripPng(action, action === 'waving' && (attempts.get(action) ?? 0) === 1);
        return { status: 'succeeded', resultUrl: dataUrl(png), totalLatencyMs: 5 };
      },
      matte: async () => stripPng('idle'),
      vision: false,
      recordLedger: () => {},
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(attempts.get('waving'), 2);
    for (const action of ATLAS_GENERATED_ACTIONS) {
      if (action === 'waving') continue;
      assert.equal(attempts.get(action), 1, `${action} 不应重试`);
    }
    const retryPrompt = prompts.find((prompt) => prompt.includes('previous attempt was rejected'))!;
    assert.ok(retryPrompt, '重试提示词应说明上一轮被拒');
    assert.match(retryPrompt, /cell 1/);
    assert.equal(prompts.length, 10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runPetAtlas 重试耗尽后失败、按失败结算且不产出皮肤', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-atlas-fail-'));
  try {
    const ledger: OotdSpriteRunRecord[] = [];
    let jumpingCalls = 0;
    const outcome = await runPetAtlas({
      sourceRunId: 'run-source',
      slot: 'shot-2',
      slotLabel: '夜景',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-atlas-fail',
      displayName: '失败桌宠',
      runsDir: root,
      execute: async (_config, body) => {
        const action = actionFromPrompt(String(body.prompt))!;
        if (action === 'jumping') jumpingCalls += 1;
        const png = action === 'base' ? await basePng() : await stripPng(action, action === 'jumping');
        return { status: 'succeeded', resultUrl: dataUrl(png), totalLatencyMs: 5 };
      },
      matte: async () => stripPng('idle'),
      vision: false,
      recordLedger: (record) => ledger.push(record),
    });
    assert.equal(outcome.record.status, 'failed');
    assert.equal(outcome.skin, undefined);
    assert.equal(jumpingCalls, 2);
    assert.match(outcome.record.error ?? '', /jumping/);
    assert.match(outcome.record.error ?? '', /质检/);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.status, 'failed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runPetAtlas 底图首次失败只重试底图，随后成功', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-atlas-base-retry-'));
  try {
    let baseCalls = 0;
    let rowCalls = 0;
    const outcome = await runPetAtlas({
      sourceRunId: 'run-source',
      slot: 'history',
      slotLabel: '试衣结果',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-atlas-base-retry',
      displayName: '底图重试',
      runsDir: root,
      execute: async (_config, body) => {
        const action = actionFromPrompt(String(body.prompt))!;
        if (action === 'base') {
          baseCalls += 1;
          if (baseCalls === 1) {
            return { status: 'failed', totalLatencyMs: 5, error: '瞬时底图失败' };
          }
        } else {
          rowCalls += 1;
        }
        const png = action === 'base' ? await basePng() : await stripPng(action);
        return { status: 'succeeded', resultUrl: dataUrl(png), totalLatencyMs: 5, usage: { cost: 0.3 } };
      },
      matte: async () => stripPng('idle'),
      vision: false,
      recordLedger: () => {},
    });
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(baseCalls, 2);
    assert.equal(rowCalls, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runPetAtlas 失败保留 workDir 进度，重试只补跑失败动作行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-atlas-resume-'));
  try {
    const workDir = join(root, 'work');
    const firstPrompts: string[] = [];
    const first = await runPetAtlas({
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-atlas-resume',
      displayName: '续跑桌宠',
      runsDir: root,
      workDir,
      execute: async (_config, body) => {
        const prompt = String(body.prompt);
        firstPrompts.push(prompt);
        const action = actionFromPrompt(prompt)!;
        const png = action === 'base' ? await basePng() : await stripPng(action, action === 'waving');
        return { status: 'succeeded', resultUrl: dataUrl(png), totalLatencyMs: 5, usage: { cost: 0.3 } };
      },
      matte: async () => stripPng('idle'),
      vision: false,
      recordLedger: () => {},
    });
    assert.equal(first.record.status, 'failed');
    assert.deepEqual(first.failedActions, ['waving']);
    assert.equal(existsSync(join(workDir, 'base.png')), true);
    for (const action of ATLAS_GENERATED_ACTIONS) {
      const exists = existsSync(join(workDir, 'rows', action, '0.png'));
      assert.equal(exists, action !== 'waving', `${action} 进度落盘状态`);
    }
    const savedProblems = loadAtlasRowProblems(workDir, 'waving');
    assert.ok(savedProblems && savedProblems.some((item) => item.includes('cell 1')));
    assert.equal(firstPrompts.filter((prompt) => prompt.includes('\nWAVING:')).length, 2);

    const secondPrompts: string[] = [];
    const second = await runPetAtlas({
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      shot: { bytes: Buffer.from('scene'), mime: 'image/jpeg' },
      config: makeConfig(),
      skinId: 'pet-atlas-resume',
      displayName: '续跑桌宠',
      runsDir: root,
      workDir,
      execute: async (_config, body) => {
        const prompt = String(body.prompt);
        secondPrompts.push(prompt);
        const action = actionFromPrompt(prompt)!;
        assert.equal(action, 'waving', '重试只应调用失败的动作行');
        const png = await stripPng(action);
        return { status: 'succeeded', resultUrl: dataUrl(png), totalLatencyMs: 5, usage: { cost: 0.3 } };
      },
      matte: async () => stripPng('idle'),
      vision: false,
      recordLedger: () => {},
    });
    assert.equal(second.record.status, 'succeeded');
    assert.equal(second.failedActions, undefined);
    assert.equal(secondPrompts.length, 1);
    assert.match(secondPrompts[0]!, /previous attempt was rejected/);
    assert.match(secondPrompts[0]!, /cell 1/);
    assert.ok(Math.abs((second.record.estimatedCostCny ?? 0) - (0.3 + 0.02)) < 1e-6);
    assert.equal(loadAtlasRowProblems(workDir, 'waving'), undefined);
    assert.equal(second.skin?.files.size, 75);
    removeAtlasWork(workDir);
    assert.equal(hasAtlasWork(workDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('atlas work: 保存与校验底图、动作行帧与失败原因', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-atlas-work-'));
  try {
    const workDir = join(root, 'work');
    saveAtlasBase(workDir, Buffer.from('base-bytes'));
    assert.equal(loadAtlasBase(workDir)?.toString(), 'base-bytes');
    assert.equal(hasAtlasWork(workDir), true);

    const frame = await sharp(Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="140"><rect x="30" y="20" width="40" height="100" fill="#c0504d"/></svg>',
    )).png().toBuffer();
    const frames = Array.from({ length: 8 }, () => frame);
    saveAtlasRow(workDir, 'idle', frames);
    const loaded = await loadAtlasRow(workDir, 'idle');
    assert.equal(loaded?.length, 8);

    saveAtlasRowProblems(workDir, 'waving', ['cell 1: 人物触到格子边缘']);
    assert.deepEqual(loadAtlasRowProblems(workDir, 'waving'), ['cell 1: 人物触到格子边缘']);
    saveAtlasRowProblems(workDir, 'waving', []);
    assert.equal(loadAtlasRowProblems(workDir, 'waving'), undefined);

    rmSync(join(workDir, 'rows', 'idle', '3.png'));
    assert.equal(await loadAtlasRow(workDir, 'idle'), undefined);
    writeFileSync(join(workDir, 'rows', 'idle', '3.png'), 'not-a-png');
    assert.equal(await loadAtlasRow(workDir, 'idle'), undefined);

    removeAtlasWork(workDir);
    assert.equal(hasAtlasWork(workDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
