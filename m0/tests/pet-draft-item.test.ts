import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { generateAtlasItem } from '../src/pet/atlas/item-run.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';
import { buildPetAtlasPlan } from '../src/pet/atlas/plan.ts';
import { loadAtlasBase, loadAtlasRow, loadAtlasRowProblems, loadRunningSlot, saveAtlasBase } from '../src/pet/atlas/work.ts';
import { createPetSkin, getPetSkin, petSkinDir } from '../src/pet/skins.ts';
import type { PetSkinSource } from '../src/pet/start-source.ts';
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
    const left = (index % 4) * CELL_W;
    const top = Math.floor(index / 4) * CELL_H;
    parts.push(`<rect x="${left}" y="${top}" width="${CELL_W}" height="${CELL_H}" fill="${KEY}"/>`);
    const lift = action === 'jumping' && (index === 3 || index === 4) ? 80 : 0;
    if (bad && index === 0) {
      parts.push(`<rect x="${left + 200}" y="${top}" width="100" height="620" fill="#c0504d"/>`);
    } else {
      parts.push(`<rect x="${left + 200}" y="${top + 100 - lift}" width="100" height="${520 - lift}" rx="12" fill="#c0504d"/>`);
    }
  }
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1368">${parts.join('')}</svg>`,
  )).png().toBuffer();
}

async function runningFramePng(kind: 'A' | 'B'): Promise<Buffer> {
  const height = kind === 'A' ? 1000 : 900;
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1536"><rect width="1024" height="1536" fill="${KEY}"/><rect x="${kind === 'A' ? 360 : 420}" y="260" width="240" height="${height}" rx="20" fill="#c0504d"/></svg>`,
  )).png().toBuffer();
}

function actionFromPrompt(prompt: string): string {
  if (/canonical full-body reference/.test(prompt)) return 'base';
  if (/\nPose [AB]:/.test(prompt)) return 'running-right';
  for (const action of ATLAS_GENERATED_ACTIONS) {
    if (prompt.includes(`\n${action.toUpperCase()}:`)) return action;
  }
  throw new Error(`无法识别动作行：${prompt.slice(0, 80)}`);
}

function dataUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString('base64')}`;
}

const SOURCE: PetSkinSource = {
  sourceKind: 'lookset-shot',
  sourceRunId: 'run-source',
  sourceLabel: '街拍',
  setIdForRecord: 'lookset-abc',
  slot: 'shot-1',
  shotBytes: Buffer.from('scene'),
  shotMime: 'image/jpeg',
};

function makeRecorder() {
  const reserved: Array<Record<string, unknown>> = [];
  const settled: OotdSpriteRunRecord[] = [];
  return {
    reserved,
    settled,
    recorder: {
      reserve: (input: unknown) => reserved.push(input as Record<string, unknown>),
      settle: (record: OotdSpriteRunRecord) => settled.push(record),
    },
  };
}

function setup(root: string, id: string) {
  const petsDir = join(root, 'pets');
  createPetSkin(petsDir, {
    id,
    displayName: '草稿桌宠',
    sourceRunId: 'run-source',
    setId: 'lookset-abc',
    slot: 'shot-1',
    slotLabel: '街拍',
  });
  const workDir = join(petSkinDir(petsDir, id), 'work');
  return { petsDir, workDir };
}

test('单项生成：底图与动作行分别落盘、计价、结算并累计皮肤成本', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-item-'));
  try {
    const id = 'pet-draft-a1b2c3';
    const { petsDir, workDir } = setup(root, id);
    const config = makeConfig();
    const rec = makeRecorder();
    const actions: string[] = [];
    let matteCalls = 0;
    const execute = async (_config: AppConfig, body: Record<string, unknown>) => {
      const action = actionFromPrompt(String(body.prompt));
      actions.push(action);
      const png = action === 'base'
        ? await basePng()
        : action === 'running-right'
          ? await runningFramePng(/Pose A:/.test(String(body.prompt)) ? 'A' : 'B')
          : await stripPng(action);
      return { status: 'succeeded' as const, resultUrl: dataUrl(png), totalLatencyMs: 5, usage: { cost: 0.3 } };
    };
    const matte = async () => {
      matteCalls += 1;
      return stripPng('idle');
    };
    const baseOutcome = await generateAtlasItem({
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'base',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      setId: 'lookset-abc',
      slot: 'shot-1',
      slotLabel: '街拍',
      source: SOURCE,
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte,
      recorder: rec.recorder,
      recordLedger: () => {
        throw new Error('有 recorder 时不应写账本');
      },
    });
    assert.equal(baseOutcome.ok, true);
    assert.equal(baseOutcome.record?.status, 'succeeded');
    assert.match(baseOutcome.record?.runId ?? '', /^petatlas-/);
    assert.match(baseOutcome.record?.estimatedSummary ?? '', /标准底图/);
    assert.ok(loadAtlasBase(workDir));
    assert.equal(rec.reserved.length, 1);
    assert.equal(rec.settled.length, 1);
    const basePlan = buildPetAtlasPlan(config.relay, { baseCalls: 1, rowCalls: 0, visionCalls: 0 });
    assert.ok(Math.abs((baseOutcome.record?.estimatedCostCny ?? 0) - basePlan.estimatedCostCny) < 1e-6);
    assert.ok(Math.abs((getPetSkin(petsDir, id)?.actualCostCny ?? 0) - 0.3) < 1e-6);

    const rowOutcome = await generateAtlasItem({
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'idle',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      setId: 'lookset-abc',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte,
      recorder: rec.recorder,
    });
    assert.equal(rowOutcome.ok, true);
    assert.equal((await loadAtlasRow(workDir, 'idle'))?.length, 8);
    assert.deepEqual(actions, ['base', 'idle']);
    assert.equal(matteCalls, 0, '色键成功时不走 matte');
    const rowPlan = buildPetAtlasPlan(config.relay, { baseCalls: 0, rowCalls: 1, visionCalls: 0 });
    assert.ok(Math.abs((rowOutcome.record?.estimatedCostCny ?? 0) - rowPlan.estimatedCostCny) < 1e-6);
    assert.ok(Math.abs((rowOutcome.record?.estimatedCostCny ?? 0) - 0.3) < 1e-6);
    assert.equal(rec.reserved.length, 2);
    assert.equal(rec.settled.length, 2);
    assert.ok(Math.abs((getPetSkin(petsDir, id)?.actualCostCny ?? 0) - 0.6) < 1e-6);

    // 已完成项再次请求直接复用，不再调用 relay、不新增 run 记录。
    const cached = await generateAtlasItem({
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'idle',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      setId: 'lookset-abc',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte,
      recorder: rec.recorder,
    });
    assert.equal(cached.ok, true);
    assert.equal(cached.cached, true);
    assert.deepEqual(actions, ['base', 'idle']);
    assert.equal(rec.settled.length, 2);
    assert.equal(getPetSkin(petsDir, id)?.status, 'preparing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('单项生成：底图未就绪拒绝动作行，底图首次失败自动重试一次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-item-ready-'));
  try {
    const id = 'pet-draft-d4e5f6';
    const { petsDir, workDir } = setup(root, id);
    const config = makeConfig();
    await assert.rejects(
      () => generateAtlasItem({
        skinId: id,
        displayName: '草稿桌宠',
        itemKey: 'waving',
        workDir,
        petsDir,
        sourceRunId: 'run-source',
        slot: 'shot-1',
        slotLabel: '街拍',
        config,
        runsDir: join(root, 'runs'),
        execute: async () => ({ status: 'failed', totalLatencyMs: 1, error: '不应被调用' }),
        matte: async () => stripPng('idle'),
        recordLedger: () => {},
      }),
      /标准底图/,
    );

    let baseCalls = 0;
    const rec = makeRecorder();
    const outcome = await generateAtlasItem({
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'base',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      source: SOURCE,
      config,
      runsDir: join(root, 'runs'),
      execute: async () => {
        baseCalls += 1;
        if (baseCalls === 1) return { status: 'failed', totalLatencyMs: 5, error: '瞬时底图失败' };
        return { status: 'succeeded', resultUrl: dataUrl(await basePng()), totalLatencyMs: 5, usage: { cost: 0.3 } };
      },
      matte: async () => stripPng('idle'),
      recorder: rec.recorder,
    });
    assert.equal(outcome.ok, true);
    assert.equal(baseCalls, 2);
    assert.equal(rec.settled.length, 1);
    assert.equal(rec.settled[0]?.status, 'succeeded');
    assert.ok(loadAtlasBase(workDir));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('单项生成：行失败保存原因、按失败结算，手动重试只跑该行并带上次问题', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-item-retry-'));
  try {
    const id = 'pet-draft-g7h8i9';
    const { petsDir, workDir } = setup(root, id);
    const config = makeConfig();
    const rec = makeRecorder();
    saveAtlasBase(workDir, await basePng());
    const prompts: string[] = [];
    let bad = true;
    const execute = async (_config: AppConfig, body: Record<string, unknown>) => {
      const prompt = String(body.prompt);
      prompts.push(prompt);
      const action = actionFromPrompt(prompt);
      assert.equal(action, 'waving');
      return {
        status: 'succeeded' as const,
        resultUrl: dataUrl(await stripPng(action, bad)),
        totalLatencyMs: 5,
        usage: { cost: 0.3 },
      };
    };
    const failed = await generateAtlasItem({
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'waving',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte: async () => stripPng('idle'),
      recorder: rec.recorder,
    });
    assert.equal(failed.ok, false);
    assert.ok(failed.problems?.some((item) => item.includes('cell 1')));
    assert.match(failed.error ?? '', /waving/);
    assert.equal(prompts.length, 2, '单行质检失败自动重试一次');
    assert.ok(!existsSync(join(workDir, 'rows', 'waving', '0.png')));
    const saved = JSON.parse(readFileSync(join(workDir, 'failed.json'), 'utf8'));
    assert.ok(Array.isArray(saved.waving) && saved.waving.some((item: string) => item.includes('cell 1')));
    assert.equal(rec.settled.length, 1);
    assert.equal(rec.settled[0]?.status, 'failed');
    assert.ok(Math.abs((getPetSkin(petsDir, id)?.actualCostCny ?? 0) - 0.6) < 1e-6);

    bad = false;
    prompts.length = 0;
    const retried = await generateAtlasItem({
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'waving',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte: async () => stripPng('idle'),
      recorder: rec.recorder,
    });
    assert.equal(retried.ok, true);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /previous attempt was rejected/);
    assert.match(prompts[0]!, /cell 1/);
    assert.equal((await loadAtlasRow(workDir, 'waving'))?.length, 8);
    assert.equal(loadAtlasRowProblems(workDir, 'waving'), undefined);
    assert.equal(rec.settled.length, 2);
    assert.equal(rec.settled[1]?.status, 'succeeded');
    assert.equal(getPetSkin(petsDir, id)?.status, 'preparing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('单项生成：跑步单帧单独落盘，1 次生图计费，失败只重跑该帧', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-item-slot-'));
  try {
    const id = 'pet-draft-slot1';
    const { petsDir, workDir } = setup(root, id);
    const config = makeConfig();
    const rec = makeRecorder();
    saveAtlasBase(workDir, await basePng());
    const prompts: string[] = [];
    let failA1 = true;
    const execute = async (_config: AppConfig, body: Record<string, unknown>) => {
      const prompt = String(body.prompt);
      prompts.push(prompt);
      assert.match(prompt, /Pose A:/);
      if (failA1) return { status: 'failed' as const, totalLatencyMs: 5, error: 'A1 瞬时失败' };
      return {
        status: 'succeeded' as const,
        resultUrl: dataUrl(await runningFramePng('A')),
        totalLatencyMs: 5,
        usage: { cost: 0.3 },
      };
    };
    const input = {
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'running-right:A1',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte: async () => stripPng('idle'),
      recorder: rec.recorder,
    };
    const failed = await generateAtlasItem(input);
    assert.equal(failed.ok, false);
    assert.equal(prompts.length, 2, '单帧失败自动重试 1 次');
    assert.ok(failed.problems?.some((item) => item.includes('A1')));
    assert.equal(await loadRunningSlot(workDir, 'A1'), undefined);
    const slotPlan = buildPetAtlasPlan(config.relay, { baseCalls: 0, rowCalls: 1, visionCalls: 0 });
    assert.ok(Math.abs((failed.record?.estimatedCostCny ?? 0) - slotPlan.estimatedCostCny) < 1e-6);
    assert.equal(failed.record?.estimatedSummary.includes('向右跑单帧 A1'), true);

    failA1 = false;
    prompts.length = 0;
    const ok = await generateAtlasItem(input);
    assert.equal(ok.ok, true);
    assert.equal(prompts.length, 1, '手动重试只调用 1 次');
    assert.match(prompts[0]!, /previous attempt was rejected/);
    assert.ok(await loadRunningSlot(workDir, 'A1'));
    assert.equal(loadAtlasRowProblems(workDir, 'running-right:A1'), undefined);
    assert.equal(await loadRunningSlot(workDir, 'B1'), undefined, '不牵连其他帧');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('单项生成：聚合 running-right 生成 4 张单帧，重试只补失败帧', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-item-running-'));
  try {
    const id = 'pet-draft-run1';
    const { petsDir, workDir } = setup(root, id);
    const config = makeConfig();
    const rec = makeRecorder();
    saveAtlasBase(workDir, await basePng());
    const slots: string[] = [];
    let failB2 = true;
    const execute = async (_config: AppConfig, body: Record<string, unknown>) => {
      const prompt = String(body.prompt);
      const kind: 'A' | 'B' = /Pose A:/.test(prompt) ? 'A' : 'B';
      const name = `${kind}${/slightly different phase/.test(prompt) ? '2' : '1'}`;
      slots.push(name);
      if (name === 'B2' && failB2) return { status: 'failed' as const, totalLatencyMs: 5, error: 'B2 失败' };
      return {
        status: 'succeeded' as const,
        resultUrl: dataUrl(await runningFramePng(kind)),
        totalLatencyMs: 5,
        usage: { cost: 0.3 },
      };
    };
    const input = {
      skinId: id,
      displayName: '草稿桌宠',
      itemKey: 'running-right',
      workDir,
      petsDir,
      sourceRunId: 'run-source',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      execute,
      matte: async () => stripPng('idle'),
      recorder: rec.recorder,
    };
    const failed = await generateAtlasItem(input);
    assert.equal(failed.ok, false);
    assert.deepEqual(slots, ['A1', 'B1', 'A2', 'B2', 'B2'], 'B2 失败只重试 B2');
    assert.ok(await loadRunningSlot(workDir, 'A1'));
    assert.ok(await loadRunningSlot(workDir, 'B1'));
    assert.ok(await loadRunningSlot(workDir, 'A2'));
    assert.equal(await loadRunningSlot(workDir, 'B2'), undefined);
    assert.ok(loadAtlasRowProblems(workDir, 'running-right:B2')?.some((item) => item.includes('B2')));
    assert.equal(loadAtlasRowProblems(workDir, 'running-right:A1'), undefined);
    const runningPlan = buildPetAtlasPlan(config.relay, { baseCalls: 0, rowCalls: 0, runningRowCalls: 1, visionCalls: 0 });
    assert.ok(Math.abs((failed.record?.estimatedCostCny ?? 0) - runningPlan.estimatedCostCny) < 1e-6);

    failB2 = false;
    slots.length = 0;
    const retried = await generateAtlasItem(input);
    assert.equal(retried.ok, true);
    assert.deepEqual(slots, ['B2'], '已成功的 A1/B1/A2 不重跑');
    assert.equal((await loadAtlasRow(workDir, 'running-right'))?.length, 8);
    assert.equal(loadAtlasRowProblems(workDir, 'running-right'), undefined);
    assert.equal(loadAtlasRowProblems(workDir, 'running-right:B2'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
