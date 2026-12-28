import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { openDb } from '../src/db.ts';
import {
  completePetSkin,
  createPetSkin,
  deletePetSkin,
  failPetSkin,
  getPetSkin,
  isPetSkinId,
  listPetSkins,
  newPetSkinId,
  normalizePetSkinDisplayName,
  petSkinBundlePath,
  petSkinMediaPath,
} from '../src/pet-skins.ts';
import { createPetToken, getPetTokenUser, listPetTokens, revokePetToken } from '../src/pet-tokens.ts';
import { createUserWithPassword } from '../src/users.ts';
import type { PetActionSkinManifest } from '../src/pet-action-sheet.ts';

test('pet tokens: create, list, authenticate, revoke and isolate users', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-tokens-'));
  const db = openDb(join(dir, 'fr.sqlite'));
  try {
    const alice = await createUserWithPassword(db, { username: 'alice', password: 'alice-password-1' });
    const bob = await createUserWithPassword(db, { username: 'bob', password: 'bob-password-1' });
    assert.equal(bob.isAdmin, false);

    const created = createPetToken(db, alice.id, '  我的桌宠  ');
    assert.match(created.token, /^frp_[A-Za-z0-9_-]{40,}$/);
    assert.equal(created.summary.name, '我的桌宠');
    assert.equal(created.summary.prefix, created.token.slice(0, 12));
    assert.equal(created.summary.lastUsedAt, null);

    const listed = listPetTokens(db, alice.id);
    assert.equal(listed.length, 1);
    assert.equal(JSON.stringify(listed).includes(created.token), false, '列表不返回明文');

    const authed = getPetTokenUser(db, `Bearer ${created.token}`);
    assert.equal(authed?.id, alice.id);
    assert.equal(authed?.username, 'alice');
    assert.ok(getPetTokenUser(db, `bearer ${created.token}`)?.id === alice.id, 'Bearer 前缀大小写不敏感');
    assert.ok(listPetTokens(db, alice.id)[0]!.lastUsedAt, '使用后刷新 lastUsedAt');

    assert.equal(getPetTokenUser(db, undefined), undefined);
    assert.equal(getPetTokenUser(db, 'Bearer nope'), undefined);
    assert.equal(getPetTokenUser(db, created.token), undefined);
    assert.equal(getPetTokenUser(db, `Basic ${created.token}`), undefined);

    // 别人的令牌不能撤销；撤销后立即失效。
    assert.equal(revokePetToken(db, bob.id, created.summary.id), false);
    assert.equal(revokePetToken(db, alice.id, created.summary.id), true);
    assert.equal(revokePetToken(db, alice.id, created.summary.id), false);
    assert.equal(getPetTokenUser(db, `Bearer ${created.token}`), undefined);
    assert.deepEqual(listPetTokens(db, alice.id), []);

    // 默认名称与长度截断。
    const second = createPetToken(db, bob.id, '');
    assert.equal(second.summary.name, '桌宠');
    assert.equal(createPetToken(db, bob.id, 'x'.repeat(80)).summary.name.length, 60);

    // 禁用或强制改密账号的令牌不可用。
    const third = createPetToken(db, alice.id, '');
    db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(alice.id);
    assert.equal(getPetTokenUser(db, `Bearer ${created.token}`), undefined);
    assert.equal(getPetTokenUser(db, `Bearer ${third.token}`), undefined);
    db.prepare('UPDATE users SET must_change_password = 0, disabled_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      alice.id,
    );
    assert.equal(getPetTokenUser(db, `Bearer ${third.token}`), undefined);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
    assert.equal(created.status, 'running');
    assert.equal(getPetSkin(petsDir, id)?.status, 'running');
    assert.equal(getPetSkin(petsDir, 'pet-missing-000000'), undefined);
    assert.equal(getPetSkin(petsDir, '../x'), undefined);

    const list = listPetSkins(petsDir);
    assert.equal(list.length, 2);
    const stale = list.find((item) => item.id === staleId);
    assert.equal(stale?.status, 'failed', '上次进程残留的 running 首次访问应标成 failed');
    assert.match(stale?.error ?? '', /中断/);
    assert.equal(list.find((item) => item.id === id)?.status, 'running');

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