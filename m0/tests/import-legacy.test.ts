import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { openDb } from '../src/db.ts';
import { importLegacy } from '../scripts/import-legacy.ts';
import { listRuns } from '../src/run-store.ts';
import type { RunRecord } from '../src/types.ts';
import { createUserModelStore, createUserWardrobeStore } from '../src/user-data.ts';
import { createUserWithPassword } from '../src/users.ts';

async function tinyJpeg(color = '#ff0000'): Promise<Buffer> {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).jpeg().toBuffer();
}

test('importLegacy copies models, wardrobe and runs into the target user, idempotently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fr-legacy-'));
  const db = openDb(join(dir, 'fr.sqlite'));
  try {
    const user = await createUserWithPassword(db, { username: 'alice', password: 'secret-password' });
    const legacy = join(dir, 'legacy');
    const createdAt = new Date().toISOString();

    // 旧模特库
    mkdirSync(join(legacy, 'models', 'images', 'md-old'), { recursive: true });
    writeFileSync(join(legacy, 'models', 'images', 'md-old', 'source.jpg'), await tinyJpeg());
    writeFileSync(
      join(legacy, 'models', 'library.json'),
      JSON.stringify([
        {
          id: 'md-old',
          name: '旧模特',
          builtin: false,
          style: 'studio',
          createdAt,
          referenceFile: 'models/images/md-old/source.jpg',
          sourcePoseId: 'source',
          preservePrompt: 'keep hair',
          poses: [
            {
              id: 'source',
              presetId: 'source',
              label: '原图',
              file: 'models/images/md-old/source.jpg',
              source: true,
              generated: false,
            },
          ],
        },
      ]),
    );

    // 旧衣柜
    mkdirSync(join(legacy, 'wardrobe', 'images', 'wd-old'), { recursive: true });
    writeFileSync(join(legacy, 'wardrobe', 'images', 'wd-old', 'front.jpg'), await tinyJpeg('#00ff00'));
    writeFileSync(
      join(legacy, 'wardrobe', 'items.json'),
      JSON.stringify([
        {
          id: 'wd-old',
          category: 'tops',
          subcategory: 'tshirt',
          brand: 'Uniqlo',
          images: { front: 'wardrobe/images/wd-old/front.jpg' },
          createdAt,
        },
      ]),
    );

    // 旧账本 + 运行结果
    const runId = 'web-abc-20260101T000000';
    mkdirSync(join(legacy, 'runs', runId), { recursive: true });
    writeFileSync(join(legacy, 'runs', runId, 'result.jpg'), await tinyJpeg('#0000ff'));
    const record: RunRecord = {
      kind: 'tryon',
      runId,
      caseId: 'web-abc',
      provider: 'relay',
      mode: 'single',
      startedAt: createdAt,
      finishedAt: createdAt,
      durationMs: 1200,
      status: 'succeeded',
      estimatedCostCny: 0.05,
      resultFile: `runs/${runId}/result.jpg`,
      estimatedSummary: '旧记录',
    };
    writeFileSync(join(legacy, 'runs', runId, 'summary.json'), JSON.stringify(record));
    writeFileSync(join(legacy, 'runs', 'ledger.jsonl'), `${JSON.stringify(record)}\n`);

    const first = await importLegacy({ db, dataDir: dir, legacyDir: legacy, userId: user.id });
    assert.deepEqual(
      { models: first.models, poses: first.poses, wardrobe: first.wardrobe, runs: first.runs },
      { models: 1, poses: 1, wardrobe: 1, runs: 1 },
    );

    const models = createUserModelStore(db, dir, user.id, {});
    const importedModel = models.get('md-old');
    assert.equal(importedModel?.name, '旧模特');
    assert.equal(importedModel?.style, 'studio');
    assert.equal(importedModel?.preservePrompt, 'keep hair');
    assert.ok(models.resolveImage('md-old', 'source'));

    const wardrobe = createUserWardrobeStore(db, dir, user.id);
    assert.equal(wardrobe.get('wd-old')?.brand, 'Uniqlo');
    assert.ok(wardrobe.resolveImage('wd-old', 'front'));

    const runs = listRuns(db, user.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.runId, runId);
    assert.equal(runs[0]!.status, 'succeeded');
    assert.ok(existsSync(join(dir, 'users', String(user.id), 'runs', runId, 'result.jpg')));

    // 再跑一次不会重复导入。
    const second = await importLegacy({ db, dataDir: dir, legacyDir: legacy, userId: user.id });
    assert.deepEqual(
      { models: second.models, wardrobe: second.wardrobe, runs: second.runs },
      { models: 0, wardrobe: 0, runs: 0 },
    );
    assert.equal(listRuns(db, user.id).length, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
