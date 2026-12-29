import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';
import { buildPetAtlasPlan, petAtlasPlanInfo } from '../src/pet/atlas/plan.ts';
import { parseAtlasQaVerdict, problemsForAtlasAction, ATLAS_QA_PROMPT } from '../src/pet/atlas/qa.ts';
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

test('图集计划：1 底图 + 7 普通行 + 跑步 4 单帧 = 12 次生图，含重试与视觉 QA 费用', () => {
  const plan = buildPetAtlasPlan(makeConfig().relay);
  assert.equal(plan.baseCalls, 1);
  assert.equal(plan.maxBaseCalls, 2);
  assert.equal(plan.maxBaseRetries, 1);
  assert.equal(plan.imageCalls, 12);
  assert.equal(plan.maxImageCalls, 24);
  assert.equal(plan.visionCalls, 1);
  assert.equal(plan.maxRowRetries, 1);
  assert.ok(Math.abs(plan.estimatedCostCny - (12 * 0.3 + 1 * 0.02)) < 1e-6);
  const resume = buildPetAtlasPlan(makeConfig().relay, { baseCalls: 0, rowCalls: 1 });
  assert.equal(resume.imageCalls, 1);
  assert.equal(resume.maxImageCalls, 2);
  assert.ok(Math.abs(resume.estimatedCostCny - (1 * 0.3 + 1 * 0.02)) < 1e-6);
  const finalize = buildPetAtlasPlan(makeConfig().relay, { baseCalls: 0, rowCalls: 0, visionCalls: 1 });
  assert.equal(finalize.imageCalls, 0);
  assert.equal(finalize.visionCalls, 1);
  assert.ok(Math.abs(finalize.estimatedCostCny - 0.02) < 1e-6);
  const item = buildPetAtlasPlan(makeConfig().relay, { baseCalls: 0, rowCalls: 1, visionCalls: 0 });
  assert.equal(item.imageCalls, 1);
  assert.equal(item.visionCalls, 0);
  assert.ok(Math.abs(item.estimatedCostCny - 0.3) < 1e-6);
  const runningItem = buildPetAtlasPlan(makeConfig().relay, {
    baseCalls: 0,
    rowCalls: 1,
    runningRowCalls: 1,
    visionCalls: 0,
  });
  assert.equal(runningItem.imageCalls, 4);
  assert.equal(runningItem.maxImageCalls, 8);
  assert.ok(Math.abs(runningItem.estimatedCostCny - 4 * 0.3) < 1e-6);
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
  assert.match(ATLAS_QA_PROMPT, /row 8 running is NOT literal running/i);
  assert.match(ATLAS_QA_PROMPT, /legs remaining mostly straight and close together/i);
  assert.match(ATLAS_QA_PROMPT, /expected and NOT a problem/i);
  assert.match(ATLAS_QA_PROMPT, /only rows 2 running-right and 3 running-left require a literal running stride/i);
  assert.match(ATLAS_QA_PROMPT, /row 9 review is watchful observation/i);
  assert.match(ATLAS_QA_PROMPT, /does not need props or documents/i);
  assert.match(ATLAS_QA_PROMPT, /problemsByRow/);
  assert.match(ATLAS_QA_PROMPT, /regenerated: idle, running-right, running-left,/);
  assert.match(ATLAS_QA_PROMPT, /Use an empty array when the sheet is fine/);
  assert.deepEqual(parseAtlasQaVerdict('```json\n{"ok":true,"problems":[],"repairRows":[]}\n```'), {
    ok: true,
    problems: [],
    repairRows: [],
  });
  const bad = parseAtlasQaVerdict('{"ok":false,"problems":["waving arm drifts"],"repairRows":["waving","nope"]}');
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.repairRows, ['waving']);
  assert.equal('problemsByRow' in bad, false);
  assert.throws(() => parseAtlasQaVerdict('not json'), /无法解析/);
});

test('视觉 QA 逐行问题解析与归属：新格式优先、镜像合并、空映射不回退整表', () => {
  const parsed = parseAtlasQaVerdict(JSON.stringify({
    ok: false,
    problems: ['waving arm drifts', 'running-left faces wrong way'],
    problemsByRow: {
      waving: ['waving arm drifts', 'waving arm drifts'],
      'running-left': ['running-left faces wrong way'],
      nope: ['ignored'],
      running: ['   '],
    },
    repairRows: ['waving', 'running-left', 'nope'],
  }));
  assert.deepEqual(parsed.repairRows, ['waving', 'running-left']);
  assert.deepEqual(parsed.problemsByRow, {
    waving: ['waving arm drifts'],
    'running-left': ['running-left faces wrong way'],
  });
  assert.deepEqual(problemsForAtlasAction(parsed, 'waving'), ['waving arm drifts']);
  assert.deepEqual(problemsForAtlasAction(parsed, 'running-right'), ['running-left faces wrong way']);
  assert.deepEqual(problemsForAtlasAction(parsed, 'idle'), []);

  const emptyMap = parseAtlasQaVerdict(JSON.stringify({
    ok: false,
    problems: ['whole sheet looks off'],
    problemsByRow: {},
    repairRows: ['running'],
  }));
  assert.deepEqual(emptyMap.problemsByRow, {});
  assert.deepEqual(problemsForAtlasAction(emptyMap, 'running'), []);

  const legacy = {
    ok: false,
    problems: [
      'waving arm torn',
      'running-left faces wrong way',
      'running-right faces wrong way',
      'row 8 looks busy',
    ],
    repairRows: ['waving', 'running-right', 'running'],
  };
  assert.deepEqual(problemsForAtlasAction(legacy, 'waving'), ['waving arm torn']);
  assert.deepEqual(problemsForAtlasAction(legacy, 'running-right'), [
    'running-left faces wrong way',
    'running-right faces wrong way',
  ]);
  assert.deepEqual(problemsForAtlasAction(legacy, 'running'), [], '旧格式下 running 不能误匹配 running-right/left');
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
