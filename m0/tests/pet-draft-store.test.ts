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
import {
  ensureAtlasPreview,
  saveAtlasBase,
  saveAtlasRow,
  saveAtlasRowProblems,
} from '../src/pet/atlas/work.ts';

async function framePng(): Promise<Buffer> {
  return sharp(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="140"><rect x="30" y="20" width="40" height="100" fill="#c0504d"/></svg>',
  )).png().toBuffer();
}

test('atlas draft: 九项固定顺序、镜像说明与 ready/failed/pending 推导', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fitting-pet-draft-'));
  try {
    const workDir = join(root, 'work');
    assert.deepEqual(ATLAS_DRAFT_ITEMS, ['base', ...ATLAS_GENERATED_ACTIONS]);
    assert.equal(ATLAS_DRAFT_ITEMS.length, 9);
    assert.equal(isAtlasDraftItemKey('base'), true);
    assert.equal(isAtlasDraftItemKey('waving'), true);
    assert.equal(isAtlasDraftItemKey('running-left'), false);
    assert.equal(isAtlasDraftItemKey('nope'), false);

    const empty = await loadAtlasDraft(workDir, 'pet-draft-a1b2c3');
    assert.equal(empty.totalCount, 9);
    assert.equal(empty.readyCount, 0);
    assert.equal(empty.allReady, false);
    assert.deepEqual(empty.mirrored, [{ key: 'running-left', mirrorOf: 'running-right' }]);
    assert.ok(empty.items.every((item) => item.status === 'pending'));

    saveAtlasBase(workDir, await framePng());
    const frame = await framePng();
    saveAtlasRow(workDir, 'idle', Array.from({ length: 8 }, () => frame));
    saveAtlasRowProblems(workDir, 'waving', ['cell 1: 人物触到格子边缘']);
    const draft = await loadAtlasDraft(workDir, 'pet-draft-a1b2c3');
    const byKey = new Map(draft.items.map((item) => [item.key, item]));
    assert.equal(byKey.get('base')?.status, 'ready');
    assert.match(byKey.get('base')?.previewUrl ?? '', /^\/api\/pet\/skins\/pet-draft-a1b2c3\/items\/base\/preview\?v=\d+$/);
    assert.equal(byKey.get('idle')?.status, 'ready');
    assert.match(byKey.get('idle')?.previewUrl ?? '', /\/items\/idle\/preview\?v=\d+$/);
    assert.equal(byKey.get('waving')?.status, 'failed');
    assert.deepEqual(byKey.get('waving')?.problems, ['cell 1: 人物触到格子边缘']);
    assert.equal(byKey.get('jumping')?.status, 'pending');
    assert.equal(draft.readyCount, 2);
    assert.equal(draft.allReady, false);

    assert.equal(await isAtlasDraftItemReady(workDir, 'base'), true);
    assert.equal(await isAtlasDraftItemReady(workDir, 'idle'), true);
    assert.equal(await isAtlasDraftItemReady(workDir, 'waving'), false);

    assert.deepEqual(atlasDraftSummary(workDir), { readyCount: 2, totalCount: 9, allReady: false });

    // 缺一帧或坏帧都视为未完成，不会把损坏进度当 ready。
    rmSync(join(workDir, 'rows', 'idle', '3.png'));
    assert.equal((await loadAtlasDraft(workDir, 'pet-draft-a1b2c3')).items.find((item) => item.key === 'idle')?.status, 'pending');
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
    assert.equal(await ensureAtlasPreview(workDir, 'running-left'), undefined);
    assert.equal(await ensureAtlasPreview(workDir, 'nope'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
