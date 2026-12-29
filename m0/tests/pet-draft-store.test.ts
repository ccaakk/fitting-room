import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';
import {
  ATLAS_DRAFT_ITEMS,
  atlasDraftSummary,
  isAtlasDraftItemKey,
  isAtlasDraftItemReady,
  loadAtlasDraft,
} from '../src/pet/atlas/draft.ts';
import { RUNNING_SLOT_NAMES } from '../src/pet/atlas/running-slots.ts';
import {
  ensureAtlasPreview,
  saveAtlasBase,
  saveAtlasRow,
  saveAtlasRowProblems,
  saveRunningSlot,
} from '../src/pet/atlas/work.ts';

async function framePng(): Promise<Buffer> {
  return sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="140"><rect x="30" y="20" width="40" height="100" fill="#c0504d"/></svg>',
  )).png().toBuffer();
}

test('atlas draft: 12 项固定顺序、镜像说明与 ready/failed/pending 推导', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-draft-'));
  try {
    const workDir = join(root, 'work');
    assert.deepEqual(ATLAS_DRAFT_ITEMS, [
      'base',
      'idle',
      'running-right:A1',
      'running-right:B1',
      'running-right:A2',
      'running-right:B2',
      'waving',
      'jumping',
      'failed',
      'waiting',
      'running',
      'review',
    ]);
    assert.equal(ATLAS_DRAFT_ITEMS.length, 12);
    assert.equal(isAtlasDraftItemKey('base'), true);
    assert.equal(isAtlasDraftItemKey('waving'), true);
    assert.equal(isAtlasDraftItemKey('running-right:A1'), true);
    assert.equal(isAtlasDraftItemKey('running-right'), true, '聚合 key 仍兼容旧路由');
    assert.equal(isAtlasDraftItemKey('running-left'), false);
    assert.equal(isAtlasDraftItemKey('nope'), false);

    const empty = await loadAtlasDraft(workDir, 'pet-draft-a1b2c3');
    assert.equal(empty.totalCount, 12);
    assert.equal(empty.readyCount, 0);
    assert.equal(empty.allReady, false);
    assert.deepEqual(empty.mirrored, [{ key: 'running-left', mirrorOf: 'running-right' }]);
    assert.ok(empty.items.every((item) => item.status === 'pending'));

    saveAtlasBase(workDir, await framePng());
    const frame = await framePng();
    saveAtlasRow(workDir, 'idle', Array.from({ length: 8 }, () => frame));
    saveRunningSlot(workDir, 'A1', frame);
    saveRunningSlot(workDir, 'B1', frame);
    saveAtlasRowProblems(workDir, 'running-right:A2', ['A2: 两只手都在身前']);
    saveAtlasRowProblems(workDir, 'waving', ['cell 1: 人物触到格子边缘']);
    const draft = await loadAtlasDraft(workDir, 'pet-draft-a1b2c3');
    const byKey = new Map(draft.items.map((item) => [item.key, item]));
    assert.equal(byKey.get('base')?.status, 'ready');
    assert.match(byKey.get('base')?.previewUrl ?? '', /^\/api\/pet\/skins\/pet-draft-a1b2c3\/items\/base\/preview\?v=\d+$/);
    assert.equal(byKey.get('idle')?.status, 'ready');
    assert.match(byKey.get('idle')?.previewUrl ?? '', /\/items\/idle\/preview\?v=\d+$/);
    assert.equal(byKey.get('running-right:A1')?.status, 'ready');
    assert.match(byKey.get('running-right:A1')?.previewUrl ?? '', /\/items\/running-right%3AA1\/preview\?v=\d+$/);
    assert.equal(byKey.get('running-right:B1')?.status, 'ready');
    assert.equal(byKey.get('running-right:A2')?.status, 'failed');
    assert.deepEqual(byKey.get('running-right:A2')?.problems, ['A2: 两只手都在身前']);
    assert.equal(byKey.get('running-right:B2')?.status, 'pending');
    assert.equal(byKey.get('waving')?.status, 'failed');
    assert.deepEqual(byKey.get('waving')?.problems, ['cell 1: 人物触到格子边缘']);
    assert.equal(byKey.get('jumping')?.status, 'pending');
    assert.equal(draft.readyCount, 4);
    assert.equal(draft.allReady, false);

    assert.equal(await isAtlasDraftItemReady(workDir, 'base'), true);
    assert.equal(await isAtlasDraftItemReady(workDir, 'idle'), true);
    assert.equal(await isAtlasDraftItemReady(workDir, 'running-right:A1'), true);
    assert.equal(await isAtlasDraftItemReady(workDir, 'running-right:A2'), false);
    assert.equal(await isAtlasDraftItemReady(workDir, 'running-right'), false, '4 帧未齐时聚合项未就绪');
    assert.equal(await isAtlasDraftItemReady(workDir, 'waving'), false);

    assert.deepEqual(atlasDraftSummary(workDir), { readyCount: 4, totalCount: 12, allReady: false });

    // 4 帧齐全后聚合项就绪。
    for (const name of RUNNING_SLOT_NAMES) saveRunningSlot(workDir, name, frame);
    assert.equal(await isAtlasDraftItemReady(workDir, 'running-right'), true);
    assert.deepEqual(atlasDraftSummary(workDir), { readyCount: 6, totalCount: 12, allReady: false });

    // 缺一帧或坏帧都视为未完成，不会把损坏进度当 ready。
    rmSync(join(workDir, 'rows', 'idle', '3.png'));
    assert.equal((await loadAtlasDraft(workDir, 'pet-draft-a1b2c3')).items.find((item) => item.key === 'idle')?.status, 'pending');
    writeFileSync(join(workDir, 'running', 'B1.png'), 'not-a-png');
    assert.equal((await loadAtlasDraft(workDir, 'pet-draft-a1b2c3')).items.find((item) => item.key === 'running-right:B1')?.status, 'pending');
    const badDir = join(workDir, 'rows', 'waving');
    mkdirSync(badDir, { recursive: true });
    for (let index = 0; index < 8; index += 1) {
      writeFileSync(join(badDir, `${index}.png`), 'not-a-png');
    }
    const afterBad = await loadAtlasDraft(workDir, 'pet-draft-a1b2c3');
    const waving = afterBad.items.find((item) => item.key === 'waving');
    assert.equal(waving?.status, 'failed');
    assert.deepEqual(waving?.problems, ['cell 1: 人物触到格子边缘']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('atlas draft: preview 缓存按需生成并在动作行作废时清理', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-preview-'));
  try {
    const workDir = join(root, 'work');
    saveAtlasBase(workDir, await framePng());
    const frame = await framePng();
    saveAtlasRow(workDir, 'waving', Array.from({ length: 8 }, () => frame));

    const basePreview = await ensureAtlasPreview(workDir, 'base');
    assert.ok(basePreview);
    assert.ok(existsSync(basePreview));
    const meta = await sharp(basePreview).metadata();
    assert.ok((meta.height ?? 999) <= 256, '缩略图应缩到 256 高以内');
    const rowPreview = await ensureAtlasPreview(workDir, 'waving');
    assert.ok(rowPreview);
    assert.ok(existsSync(rowPreview));
    saveRunningSlot(workDir, 'A1', frame);
    const slotPreview = await ensureAtlasPreview(workDir, 'running-right:A1');
    assert.ok(slotPreview);
    assert.ok(existsSync(slotPreview));
    assert.ok(existsSync(join(workDir, 'previews', 'running-right-A1.png')), '缓存文件名不能含冒号');
    assert.equal(await ensureAtlasPreview(workDir, 'running-right'), undefined);
    assert.equal(await ensureAtlasPreview(workDir, 'running-left'), undefined);
    assert.equal(await ensureAtlasPreview(workDir, 'nope'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
