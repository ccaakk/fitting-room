import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { finalizeAtlas } from '../src/pet/atlas/finalize.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';
import { buildPetAtlasPlan } from '../src/pet/atlas/plan.ts';
import { RUNNING_SLOT_NAMES, runningSlotDraftKey } from '../src/pet/atlas/running-slots.ts';
import {
  loadAtlasRow,
  loadAtlasRowProblems,
  loadRunningSlot,
  saveAtlasBase,
  saveAtlasRow,
  saveRunningSlot,
} from '../src/pet/atlas/work.ts';
import {
  accumulatePetSkinCost,
  createPetSkin,
  getPetSkin,
  markPetSkinRunning,
  petSkinDir,
} from '../src/pet/skins.ts';
import type { OotdSpriteRunRecord } from '../src/types.ts';

function makeConfig(): AppConfig {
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

async function framePng(): Promise<Buffer> {
  return sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="160"><rect x="35" y="20" width="50" height="120" rx="8" fill="#c0504d"/></svg>',
  )).png().toBuffer();
}

async function prepareWork(root: string, id: string, options: { skip?: string } = {}) {
  const petsDir = join(root, 'pets');
  createPetSkin(petsDir, {
    id,
    displayName: '合成桌宠',
    sourceRunId: 'run-source',
    setId: 'lookset-abc',
    slot: 'shot-1',
    slotLabel: '街拍',
  });
  const workDir = join(petSkinDir(petsDir, id), 'work');
  const frame = await framePng();
  saveAtlasBase(workDir, await framePng());
  for (const action of ATLAS_GENERATED_ACTIONS) {
    if (action === options.skip) continue;
    if (action === 'running-right') {
      for (const name of RUNNING_SLOT_NAMES) saveRunningSlot(workDir, name, frame);
    } else {
      saveAtlasRow(workDir, action, Array.from({ length: 8 }, () => frame));
    }
  }
  return { petsDir, workDir };
}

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

const BASE_INPUT = {
  sourceRunId: 'run-source',
  setId: 'lookset-abc',
  slot: 'shot-1',
  slotLabel: '街拍',
  displayName: '合成桌宠',
};

test('finalize：12 项齐全后合成打包、计入视觉成本并清理 work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-finalize-'));
  try {
    const id = 'pet-final-a1b2c3';
    const { petsDir, workDir } = await prepareWork(root, id);
    const config = makeConfig();
    accumulatePetSkinCost(petsDir, id, 2.7);
    const rec = makeRecorder();
    markPetSkinRunning(petsDir, id);
    const outcome = await finalizeAtlas({
      skinId: id,
      workDir,
      petsDir,
      config,
      ...BASE_INPUT,
      runsDir: join(root, 'runs'),
      vision: async (_config, contactSheetPng) => {
        const meta = await sharp(contactSheetPng).metadata();
        assert.deepEqual([meta.width, meta.height], [1536, 1872]);
        return {
          skipped: false,
          verdict: { ok: true, problems: [], repairRows: [] },
          costCny: 0.02,
        };
      },
      recorder: rec.recorder,
      recordLedger: () => {
        throw new Error('有 recorder 时不应写账本');
      },
    });
    assert.equal(outcome.status, 'succeeded');
    assert.equal(outcome.record.status, 'succeeded');
    assert.equal(outcome.record.runId && /^petatlas-/.test(outcome.record.runId), true);
    assert.match(outcome.record.estimatedSummary ?? '', /合成与视觉复核/);
    assert.equal(outcome.skin?.files.size, 75);
    assert.equal(outcome.skin?.manifest.render?.kind, 'atlas');
    assert.equal(rec.reserved.length, 1);
    assert.equal(rec.settled.length, 1);
    const finalizePlan = buildPetAtlasPlan(config.relay, { baseCalls: 0, rowCalls: 0, visionCalls: 1 });
    assert.ok(Math.abs((outcome.record.estimatedCostCny ?? 0) - finalizePlan.estimatedCostCny) < 1e-6);
    assert.ok(Math.abs((outcome.record.actualCostCny ?? 0) - 0.02) < 1e-6);
    const skin = getPetSkin(petsDir, id);
    assert.equal(skin?.status, 'succeeded');
    assert.equal(skin?.runId, outcome.record.runId);
    assert.ok(Math.abs((skin?.actualCostCny ?? 0) - 2.72) < 1e-6);
    assert.ok(skin?.bundleBytes && skin.bundleBytes > 0);
    assert.equal(existsSync(workDir), false, '成功后应清理 work');
    assert.ok(existsSync(join(root, 'runs', outcome.record.runId, 'result.png')));
    assert.ok(existsSync(join(root, 'runs', outcome.record.runId, 'qa', 'report.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalize：缺动作行时拒绝，不预留也不生成', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-finalize-missing-'));
  try {
    const id = 'pet-final-missing';
    const { petsDir, workDir } = await prepareWork(root, id, { skip: 'review' });
    const rec = makeRecorder();
    await assert.rejects(
      () => finalizeAtlas({
        skinId: id,
        workDir,
        petsDir,
        config: makeConfig(),
        ...BASE_INPUT,
        runsDir: join(root, 'runs'),
        vision: false,
        recorder: rec.recorder,
      }),
      /尚未全部生成|缺少/,
    );
    assert.equal(rec.reserved.length, 0);
    assert.equal(rec.settled.length, 0);
    assert.equal(existsSync(join(workDir, 'rows', 'review')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalize：视觉复核点名失败只作废对应行、不自动重生成，镜像行映射到 running-right', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-finalize-qa-'));
  try {
    const id = 'pet-qa-a1b2c3';
    const { petsDir, workDir } = await prepareWork(root, id);
    const rec = makeRecorder();
    markPetSkinRunning(petsDir, id);
    const outcome = await finalizeAtlas({
      skinId: id,
      workDir,
      petsDir,
      config: makeConfig(),
      ...BASE_INPUT,
      runsDir: join(root, 'runs'),
      vision: async () => ({
        ok: false,
        problems: ['waving arm torn', 'running-left faces wrong way'],
        repairRows: ['waving', 'running-left'],
      }),
      recorder: rec.recorder,
    });
    assert.equal(outcome.status, 'qa-failed');
    assert.deepEqual(outcome.failedItems, ['waving', 'running-right']);
    assert.match(outcome.error ?? '', /视觉/);
    assert.equal(outcome.record.status, 'failed');
    assert.equal(rec.settled.length, 1);
    assert.equal(rec.settled[0]?.status, 'failed');
    assert.equal(await loadAtlasRow(workDir, 'waving'), undefined);
    assert.equal(await loadAtlasRow(workDir, 'running-right'), undefined);
    assert.equal((await loadAtlasRow(workDir, 'idle'))?.length, 8, '未点名行保留');
    assert.ok(loadAtlasRowProblems(workDir, 'waving')?.includes('waving arm torn'));
    assert.ok(loadAtlasRowProblems(workDir, 'running-right')?.includes('running-left faces wrong way'));
    for (const name of RUNNING_SLOT_NAMES) {
      const slotKey = runningSlotDraftKey(name);
      assert.equal(await loadRunningSlot(workDir, name), undefined, `${name} 应被作废`);
      assert.ok(loadAtlasRowProblems(workDir, slotKey)?.includes('running-left faces wrong way'));
    }
    const saved = JSON.parse(readFileSync(join(workDir, 'failed.json'), 'utf8'));
    assert.ok(Array.isArray(saved.waving));
    assert.ok(Array.isArray(saved['running-right']));
    assert.ok(Array.isArray(saved['running-right:A1']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalize：视觉复核问题按行写入 failed.json，空逐行映射不泄露整表问题', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-finalize-qa-rows-'));
  try {
    const id = 'pet-qc-c3d4e5';
    const { petsDir, workDir } = await prepareWork(root, id);
    markPetSkinRunning(petsDir, id);
    const outcome = await finalizeAtlas({
      skinId: id,
      workDir,
      petsDir,
      config: makeConfig(),
      ...BASE_INPUT,
      runsDir: join(root, 'runs-rows'),
      vision: async () => ({
        ok: false,
        problems: ['waving arm torn', 'running-left faces wrong way', 'whole sheet is dim'],
        problemsByRow: {
          waving: ['waving arm torn'],
          'running-left': ['running-left faces wrong way'],
        },
        repairRows: ['waving', 'running-left'],
      }),
      recorder: makeRecorder().recorder,
    });
    assert.equal(outcome.status, 'qa-failed');
    assert.deepEqual(outcome.failedItems, ['waving', 'running-right']);
    assert.deepEqual(loadAtlasRowProblems(workDir, 'waving'), ['waving arm torn']);
    assert.deepEqual(loadAtlasRowProblems(workDir, 'running-right'), ['running-left faces wrong way']);
    assert.equal(loadAtlasRowProblems(workDir, 'running'), undefined);
    assert.equal((await loadAtlasRow(workDir, 'idle'))?.length, 8);

    const id2 = 'pet-qd-d4e5f6';
    const second = await prepareWork(root, id2);
    markPetSkinRunning(second.petsDir, id2);
    const emptyMap = await finalizeAtlas({
      skinId: id2,
      workDir: second.workDir,
      petsDir: second.petsDir,
      config: makeConfig(),
      ...BASE_INPUT,
      runsDir: join(root, 'runs-empty-map'),
      vision: async () => ({
        ok: false,
        problems: ['whole sheet looks off'],
        problemsByRow: {},
        repairRows: ['running'],
      }),
      recorder: makeRecorder().recorder,
    });
    assert.equal(emptyMap.status, 'qa-failed');
    assert.deepEqual(emptyMap.failedItems, ['running']);
    assert.deepEqual(loadAtlasRowProblems(second.workDir, 'running'), ['图集视觉复核要求重新生成该动作行']);
    assert.equal(await loadAtlasRow(second.workDir, 'running'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('finalize：视觉复核失败但没有点名行时不污蔑动作行，视觉服务报错按跳过处理', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-finalize-qa2-'));
  try {
    const id = 'pet-qb-b2c3d4';
    const { petsDir, workDir } = await prepareWork(root, id);
    const rec = makeRecorder();
    markPetSkinRunning(petsDir, id);
    const noTargets = await finalizeAtlas({
      skinId: id,
      workDir,
      petsDir,
      config: makeConfig(),
      ...BASE_INPUT,
      runsDir: join(root, 'runs'),
      vision: async () => ({ ok: false, problems: ['whole sheet looks off'], repairRows: [] }),
      recorder: rec.recorder,
    });
    assert.equal(noTargets.status, 'qa-failed');
    assert.deepEqual(noTargets.failedItems, []);
    for (const action of ATLAS_GENERATED_ACTIONS) {
      assert.equal((await loadAtlasRow(workDir, action))?.length, 8, `${action} 不应被作废`);
    }

    const visionDown = await finalizeAtlas({
      skinId: id,
      workDir,
      petsDir,
      config: makeConfig(),
      ...BASE_INPUT,
      runsDir: join(root, 'runs'),
      vision: async () => ({ skipped: false, error: '视觉服务不可用' }),
      recorder: rec.recorder,
    });
    assert.equal(visionDown.status, 'succeeded');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
