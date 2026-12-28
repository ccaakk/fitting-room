import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import {
  accumulatePetSkinCost,
  completePetSkin,
  createPetSkin,
  deletePetSkin,
  failPetSkin,
  getPetSkin,
  listPetSkins,
  markPetSkinPreparing,
  markPetSkinRunning,
  normalizePetSkinDisplayName,
  petSkinBundlePath,
  petSkinMediaPath,
} from '../src/pet/skins.ts';
import { petSkinPayload } from '../src/pet/presenter.ts';
import { isPetSkinId, newPetSkinId } from '../src/pet/ids.ts';
import type { PetActionSkinManifest } from '../src/pet/manifest.ts';

test('pet skin ids and display names are normalized and path-safe', () => {
  const id = newPetSkinId(1700000000000);
  assert.equal(isPetSkinId(id), true);
  assert.equal(isPetSkinId('pet-1-abc'), true);
  assert.equal(isPetSkinId('../pet-1-abc'), false);
  assert.equal(isPetSkinId('pet-1-ABC'), false);
  assert.equal(isPetSkinId('pet-1-..'), false);
  assert.equal(isPetSkinId('x'.repeat(90)), false);
  assert.equal(isPetSkinId('con'), false);

  assert.equal(normalizePetSkinDisplayName('  街拍\n桌宠' + String.fromCharCode(0, 31) + '  ', 'fallback'), '街拍桌宠');
  assert.equal(normalizePetSkinDisplayName('', ' 默认名 '), '默认名');
  assert.equal(normalizePetSkinDisplayName(undefined, ''), '桌宠');
  assert.equal(normalizePetSkinDisplayName('a'.repeat(120), 'x').length, 60);
});

function sampleManifest(): PetActionSkinManifest {
  return {
    schema: 1,
    id: 'pet-test-a1b2c3',
    display_name: '测试皮肤',
    window: { w: 240, h: 320 },
    canvas: { w: 480, h: 640, baseline_y: 600, center_x: 240, align: 'canvas' },
    scale: 1,
    anchor: { bottom_y: 300 },
    head_box: [90, 100, 150, 160],
    mouth_point: [120, 140],
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion: { idle_step_ms: 360, action_step_ms: 140 },
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3'] },
    frames: { idle_0: 'idle_0.png', waving_0: 'waving_0.png' },
    idle_cycle: ['idle_0'],
    actions: { waving: ['waving_0'] },
    action_steps_ms: { waving: 150 },
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: 'pet-test-a1b2c3', kind: 'pet-action-sheet' },
  };
}

test('pet skin store: create, stale recovery, complete with zip bundle, media lookup and delete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-skins-'));
  const petsDir = join(dir, 'pets');
  try {
    // 先放一个上次进程残留的 running 目录，首次访问应标成 failed。
    const staleId = 'pet-stale-abc123';
    mkdirSync(join(petsDir, staleId), { recursive: true });
    writeFileSync(
      join(petsDir, staleId, 'skin.json'),
      JSON.stringify({
        id: staleId,
        displayName: '旧的',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        setId: 'lookset-x',
        slot: 'shot-1',
        slotLabel: '旧图',
        sourceRunId: 'run-old',
        frameKeys: [],
        idleCycle: [],
        actions: {},
        actionStepsMs: {},
      }),
    );

    const id = 'pet-test-a1b2c3';
    const created = createPetSkin(petsDir, {
      id,
      displayName: '测试皮肤',
      setId: 'lookset-abc123',
      slot: 'shot-1',
      slotLabel: '街拍',
      sourceRunId: 'run-source',
    });
    assert.equal(created.status, 'preparing');
    assert.equal(getPetSkin(petsDir, id)?.status, 'preparing');
    assert.equal(getPetSkin(petsDir, 'pet-missing-000000'), undefined);
    assert.equal(getPetSkin(petsDir, '../x'), undefined);

    const list = listPetSkins(petsDir);
    assert.equal(list.length, 2);
    const stale = list.find((item) => item.id === staleId);
    assert.equal(stale?.status, 'failed', '上次进程残留的 running 首次访问应标成 failed');
    assert.match(stale?.error ?? '', /中断/);
    assert.equal(list.find((item) => item.id === id)?.status, 'preparing');

    const manifest = sampleManifest();
    const files = new Map<string, Buffer>([
      ['idle_0.png', Buffer.from('idle-0-bytes')],
      ['waving_0.png', Buffer.from('waving-0-bytes')],
      ['mini.png', Buffer.from('mini-bytes')],
      ['unexpected.png', Buffer.from('should-not-be-packed')],
    ]);
    const done = completePetSkin(petsDir, id, {
      manifest,
      files,
      sourceSheetPng: Buffer.from('sheet-bytes'),
      runId: 'petsheet-run-1',
      estimatedCostCny: 0.3,
      actualCostCny: 0.31,
    });
    assert.equal(done.status, 'succeeded');
    assert.equal(done.error, undefined);
    assert.deepEqual(done.frameKeys, ['idle_0', 'waving_0']);
    assert.deepEqual(done.idleCycle, ['idle_0']);
    assert.deepEqual(done.actions, { waving: ['waving_0'] });
    assert.deepEqual(done.actionStepsMs, { waving: 150 });
    assert.equal(done.runId, 'petsheet-run-1');
    assert.equal(done.estimatedCostCny, 0.3);
    assert.equal(done.actualCostCny, 0.31);

    const skinDir = join(petsDir, id);
    for (const name of ['pet.json', 'skin.json', 'idle_0.png', 'waving_0.png', 'mini.png', 'source.png', 'bundle.zip']) {
      assert.ok(existsSync(join(skinDir, name)), `应写出 ${name}`);
    }
    assert.equal(JSON.parse(readFileSync(join(skinDir, 'pet.json'), 'utf8')).id, id);

    const bundlePath = petSkinBundlePath(petsDir, id);
    assert.ok(bundlePath);
    const bundle = readFileSync(bundlePath);
    assert.equal(done.bundleBytes, bundle.length);
    const entries = unzipSync(new Uint8Array(bundle));
    assert.deepEqual(Object.keys(entries).sort(), ['idle_0.png', 'mini.png', 'pet.json', 'waving_0.png']);
    assert.equal(Buffer.from(entries['idle_0.png']!).toString(), 'idle-0-bytes');
    assert.equal(Buffer.from(entries['mini.png']!).toString(), 'mini-bytes');
    assert.equal(Buffer.from(entries['waving_0.png']!).toString(), 'waving-0-bytes');
    const manifestFromZip = JSON.parse(strFromU8(entries['pet.json']!)) as PetActionSkinManifest;
    assert.deepEqual(manifestFromZip.actions, { waving: ['waving_0'] });

    assert.ok(petSkinMediaPath(petsDir, id, 'idle_0'));
    assert.ok(petSkinMediaPath(petsDir, id, 'mini'));
    assert.ok(petSkinMediaPath(petsDir, id, 'source'));
    assert.equal(petSkinMediaPath(petsDir, id, 'nope'), undefined);
    assert.equal(petSkinMediaPath(petsDir, id, '../pet.json'), undefined);
    assert.equal(petSkinMediaPath(petsDir, '../x', 'idle_0'), undefined);

    // 缺文件时不能标成成功，也不能生成 bundle。
    const missingId = 'pet-missing-a1b2c3';
    createPetSkin(petsDir, {
      id: missingId,
      displayName: '缺文件',
      status: 'running',
      setId: 'lookset-abc123',
      slot: 'shot-1',
      slotLabel: '街拍',
      sourceRunId: 'run-source',
    });
    assert.throws(
      () => completePetSkin(petsDir, missingId, { manifest, files: new Map([['idle_0.png', Buffer.from('x')]]) }),
      /缺少皮肤文件/,
    );
    assert.equal(getPetSkin(petsDir, missingId)?.status, 'running');
    assert.equal(failPetSkin(petsDir, missingId, '抠图服务报错')?.status, 'failed');
    assert.equal(getPetSkin(petsDir, missingId)?.status, 'failed');
    assert.equal(Object.keys(listPetSkins(petsDir)).length >= 2, true);

    assert.equal(deletePetSkin(petsDir, id), true);
    assert.equal(deletePetSkin(petsDir, id), false);
    assert.equal(getPetSkin(petsDir, id), undefined);
    assert.equal(petSkinBundlePath(petsDir, id), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pet skin store: history source records omit lookset fields; legacy input defaults to lookset-shot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-skins-'));
  const petsDir = join(dir, 'pets');
  try {
    const history = createPetSkin(petsDir, {
      id: 'pet-hist-a1b2c3',
      displayName: '历史桌宠',
      sourceRunId: 'run-hist',
      sourceKind: 'history',
      sourceLabel: '试衣结果',
    });
    assert.equal(history.sourceKind, 'history');
    assert.equal(history.sourceLabel, '试衣结果');
    assert.equal(history.sourceRunId, 'run-hist');
    assert.equal('setId' in history, false);
    assert.equal('slot' in history, false);

    const lookset = createPetSkin(petsDir, {
      id: 'pet-look-a1b2c3',
      displayName: '一套多拍桌宠',
      sourceRunId: 'run-look',
      setId: 'lookset-abc123',
      slot: 'shot-1',
      slotLabel: '街拍',
    });
    assert.equal(lookset.sourceKind, 'lookset-shot');
    assert.equal(lookset.sourceLabel, '街拍');
    assert.equal(lookset.setId, 'lookset-abc123');
    assert.equal(lookset.slot, 'shot-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('pet skin store: atlas render packs atlas.json/spritesheet.webp and exposes only declared media keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-skins-'));
  const petsDir = join(dir, 'pets');
  const id = 'pet-atlas-a1b2c3';
  try {
    createPetSkin(petsDir, {
      id,
      displayName: '图集皮肤',
      setId: 'lookset-abc123',
      slot: 'shot-1',
      slotLabel: '街拍',
      sourceRunId: 'run-source',
    });
    const manifest: PetActionSkinManifest = {
      ...sampleManifest(),
      id,
      source: { provider: 'fitting-room', slug: id, kind: 'pet-atlas' },
      render: {
        kind: 'atlas',
        version: 1,
        manifest: 'atlas.json',
        atlas: 'spritesheet.webp',
        files: ['atlas.json', 'spritesheet.webp'],
        actions: ['idle', 'waving'],
        tracks: {
          idle: { row: 0, frames: 8, stepMs: 240, loop: true },
          waving: { row: 1, frames: 8, stepMs: 150, loop: false },
        },
      },
    };
    const files = new Map<string, Buffer>([
      ['idle_0.png', Buffer.from('idle-0-bytes')],
      ['waving_0.png', Buffer.from('waving-0-bytes')],
      ['mini.png', Buffer.from('mini-bytes')],
      ['atlas.json', Buffer.from('{"tracks":{}}')],
      ['spritesheet.webp', Buffer.from('webp-bytes')],
      ['evil.json', Buffer.from('should-not-be-packed')],
    ]);
    const done = completePetSkin(petsDir, id, { manifest, files, runId: 'petatlas-run-1' });
    assert.equal(done.status, 'succeeded');
    assert.equal(done.renderKind, 'atlas');
    assert.equal(done.render?.kind, 'atlas');
    assert.deepEqual(done.render?.files, ['atlas.json', 'spritesheet.webp']);

    const bundlePath = petSkinBundlePath(petsDir, id);
    assert.ok(bundlePath);
    const entries = unzipSync(new Uint8Array(readFileSync(bundlePath)));
    assert.deepEqual(Object.keys(entries).sort(), [
      'atlas.json',
      'idle_0.png',
      'mini.png',
      'pet.json',
      'spritesheet.webp',
      'waving_0.png',
    ]);
    assert.equal(Buffer.from(entries['spritesheet.webp']!).toString(), 'webp-bytes');

    assert.ok(petSkinMediaPath(petsDir, id, 'atlas.json'));
    assert.ok(petSkinMediaPath(petsDir, id, 'spritesheet.webp'));
    assert.ok(petSkinMediaPath(petsDir, id, 'idle_0'));
    assert.equal(petSkinMediaPath(petsDir, id, 'evil.json'), undefined);
    assert.equal(petSkinMediaPath(petsDir, id, 'pet.json'), undefined);
    assert.equal(petSkinMediaPath(petsDir, id, 'skin.json'), undefined);

    const missingId = 'pet-missing-a1b2c4';
    createPetSkin(petsDir, {
      id: missingId,
      displayName: '缺图集',
      sourceRunId: 'run-source',
    });
    const missingFiles = new Map(files);
    missingFiles.delete('spritesheet.webp');
    assert.throws(
      () => completePetSkin(petsDir, missingId, { manifest, files: missingFiles }),
      /缺少皮肤文件：spritesheet\.webp/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pet skin store: failed retry metadata persists, clears on retry/complete, and stale work is retryable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-skins-retry-'));
  const petsDir = join(dir, 'pets');
  try {
    const staleId = 'pet-stalework-a1b2c3';
    mkdirSync(join(petsDir, staleId, 'work'), { recursive: true });
    writeFileSync(
      join(petsDir, staleId, 'skin.json'),
      JSON.stringify({
        id: staleId,
        displayName: '残留进度',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        sourceRunId: 'run-old',
        frameKeys: [],
        idleCycle: [],
        actions: {},
        actionStepsMs: {},
      }),
    );
    const stale = listPetSkins(petsDir).find((item) => item.id === staleId);
    assert.equal(stale?.status, 'failed');
    assert.equal(stale?.retryable, true, '保留 work 目录的残留任务可重试');
    assert.match(stale?.error ?? '', /中断/);

    const id = 'pet-retry-a1b2c3';
    createPetSkin(petsDir, { id, displayName: '重试皮肤', sourceRunId: 'run-source' });
    markPetSkinRunning(petsDir, id);
    const failed = failPetSkin(petsDir, id, 'waving 失败', { failedActions: ['waving'], retryable: true });
    assert.equal(failed?.status, 'failed');
    assert.deepEqual(failed?.failedActions, ['waving']);
    assert.equal(failed?.retryable, true);
    const persisted = JSON.parse(readFileSync(join(petsDir, id, 'skin.json'), 'utf8'));
    assert.deepEqual(persisted.failedActions, ['waving']);
    assert.equal(persisted.retryable, true);

    const running = markPetSkinRunning(petsDir, id);
    assert.equal(running?.status, 'running');
    assert.equal(running?.error, undefined);
    assert.equal(running?.failedActions, undefined);
    assert.equal(running?.retryable, undefined);
    assert.equal(running?.finishedAt, undefined);

    failPetSkin(petsDir, id, 'waving 再次失败', { failedActions: ['waving'], retryable: true });
    const files = new Map<string, Buffer>([
      ['idle_0.png', Buffer.from('idle')],
      ['waving_0.png', Buffer.from('waving')],
      ['mini.png', Buffer.from('mini')],
    ]);
    const done = completePetSkin(petsDir, id, { manifest: sampleManifest(), files });
    assert.equal(done.status, 'succeeded');
    assert.equal(done.error, undefined);
    assert.equal(done.failedActions, undefined);
    assert.equal(done.retryable, undefined);
    const finalRecord = JSON.parse(readFileSync(join(petsDir, id, 'skin.json'), 'utf8'));
    assert.equal('failedActions' in finalRecord, false);
    assert.equal('retryable' in finalRecord, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pet skin store: preparing 恢复清掉旧错误，累计成本四舍五入，presenter 输出 draft 摘要', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-skins-draft-'));
  const petsDir = join(dir, 'pets');
  try {
    const id = 'pet-draft-a1b2c3';
    const created = createPetSkin(petsDir, {
      id,
      displayName: '草稿皮肤',
      sourceRunId: 'run-source',
      estimatedCostCny: 2.72,
    });
    assert.equal(created.status, 'preparing');
    assert.equal(created.estimatedCostCny, 2.72);
    assert.deepEqual(petSkinPayload(created, { readyCount: 3, totalCount: 9, allReady: false }).draft, {
      readyCount: 3,
      totalCount: 9,
      allReady: false,
    });
    assert.equal('frameUrls' in petSkinPayload(created), false);

    markPetSkinRunning(petsDir, id);
    failPetSkin(petsDir, id, '视觉复核未通过', { retryable: true });
    const prepared = markPetSkinPreparing(petsDir, id);
    assert.equal(prepared?.status, 'preparing');
    assert.equal(prepared?.error, undefined);
    assert.equal(prepared?.retryable, undefined);
    assert.equal(prepared?.failedActions, undefined);
    assert.equal(prepared?.finishedAt, undefined);

    accumulatePetSkinCost(petsDir, id, 0.03);
    accumulatePetSkinCost(petsDir, id, 0.015);
    accumulatePetSkinCost(petsDir, id, undefined);
    assert.equal(getPetSkin(petsDir, id)?.actualCostCny, 0.045);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
