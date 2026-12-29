import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { unzipSync } from 'fflate';
import { ATLAS_DRAFT_ITEMS } from '../src/pet/atlas/draft.ts';
import {
  ATLAS_APPEND_ACTIONS,
  ATLAS_APPEND_ACTION_NAMES,
  ATLAS_APPEND_LABELS,
  ATLAS_GENERATED_ACTIONS,
  PET_ATLAS_ACTIONS,
  PET_ATLAS_CELL_H,
  PET_ATLAS_MAX_ROWS,
  atlasAction,
  atlasCellRect,
  atlasFrameKey,
  petAtlasTracks,
} from '../src/pet/atlas/layout.ts';
import { buildAtlasRowPrompt } from '../src/pet/atlas/prompt.ts';
import { getPetSkin } from '../src/pet/skins.ts';
import {
  call,
  createCompletedOotdSet,
  login,
  ootdDeps,
  petAtlasRuntime,
  seedHostedTryonResult,
  startHosted,
  waitFor,
} from './pet-web-harness.ts';

type Hosted = Awaited<ReturnType<typeof startHosted>>;

async function runDraftAll(ctx: Hosted, cookie: string, skinId: string) {
  for (const key of ATLAS_DRAFT_ITEMS) {
    const res = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/${key}`, { cookie });
    assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.json)}`);
  }
  const done = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  return done.json.skin;
}

async function createFinalizedSkin(ctx: Hosted, cookie: string, runId: string): Promise<string> {
  await seedHostedTryonResult(ctx, ctx.aliceId, runId);
  const setId = await createCompletedOotdSet(ctx, cookie, runId);
  const started = await call(ctx.port, 'POST', '/api/pet/skins', {
    cookie,
    body: { setId, slot: 'shot-1', render: 'atlas', displayName: '动作桌宠' },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const skinId: string = started.json.skin.id;
  const done = await runDraftAll(ctx, cookie, skinId);
  assert.equal(done.status, 'succeeded', JSON.stringify(done));
  return skinId;
}

async function pollJob(
  ctx: Hosted,
  skinId: string,
  jobId: string,
  headers: { cookie?: string; Authorization?: string },
) {
  return waitFor(async () => {
    const res = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/action-jobs/${jobId}`, { headers });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.status === 'succeeded' || res.json.status === 'failed' ? res.json : undefined;
  });
}

test('追加动作行：dance/eat/sleep 定义完整，tracks 行号与图集行数上限', () => {
  assert.deepEqual([...ATLAS_APPEND_ACTION_NAMES], ['dance', 'eat', 'sleep']);
  assert.equal(ATLAS_APPEND_ACTIONS.length, 3);
  for (const action of ATLAS_APPEND_ACTIONS) {
    assert.equal(action.frames.length, 8, action.name);
    assert.equal(action.momoyuName, action.name);
    assert.equal(action.loop, true);
    assert.ok(action.stepMs >= 40 && action.stepMs <= 1000);
    assert.ok(ATLAS_APPEND_LABELS[action.name]);
  }
  assert.equal(ATLAS_APPEND_LABELS.dance, '跳舞');
  assert.equal(ATLAS_APPEND_LABELS.eat, '干饭');
  assert.equal(ATLAS_APPEND_LABELS.sleep, '打盹');
  assert.equal(atlasAction('dance').name, 'dance');
  assert.equal(atlasFrameKey('dance', 0), 'dance_0');
  assert.equal(atlasFrameKey('sleep', 7), 'sleep_7');
  const withDance = petAtlasTracks([...PET_ATLAS_ACTIONS, ATLAS_APPEND_ACTIONS[0]!]);
  assert.equal(withDance.dance!.row, 9);
  assert.equal(Object.keys(withDance).length, 10);
  assert.equal(PET_ATLAS_MAX_ROWS, 12);
  assert.deepEqual(atlasCellRect(11, 0), { left: 0, top: 11 * PET_ATLAS_CELL_H, width: 192, height: 208 });
  assert.throws(() => atlasCellRect(PET_ATLAS_MAX_ROWS, 0), /越界/);
  assert.equal(ATLAS_GENERATED_ACTIONS.includes('dance'), false, '追加动作不参与首次 12 项草稿');
});

test('追加动作提示词：dance/eat/sleep 语义、八格描述与用户补充方向（限 500 字）', () => {
  const dance = buildAtlasRowPrompt('dance');
  assert.match(dance, /DANCE:/);
  assert.match(dance, /Cell 8 \(bottom row, column 4\)/);
  assert.match(buildAtlasRowPrompt('eat'), /EAT:/);
  assert.match(buildAtlasRowPrompt('sleep'), /SLEEP:/);
  const withExtra = buildAtlasRowPrompt('dance', { extraPrompt: '  动作幅度小一点  ' });
  assert.match(withExtra, /Additional direction from the user: 动作幅度小一点/);
  const long = buildAtlasRowPrompt('dance', { extraPrompt: 'a'.repeat(600) });
  assert.equal(long.includes('a'.repeat(501)), false);
  assert.equal(long.includes('a'.repeat(500)), true);
});

test('追加动作 HTTP：Bearer 放行、幂等 202、轮询成功并重建 bundle/图集/清单', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const skinId = await createFinalizedSkin(ctx, cookie, 'run-action-ok');
    const petsDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets');
    assert.ok(existsSync(join(petsDir, skinId, 'base.png')), '成品目录应保留标准底图 base.png');
    const record = getPetSkin(petsDir, skinId)!;
    assert.ok(record.frameLayout, 'skin.json 应记录 frameLayout');
    assert.equal(record.frameLayout!.canvas.w, 480);
    assert.equal(record.frameLayout!.cellW, 512);
    assert.match(record.bundleSha256 ?? '', /^[0-9a-f]{64}$/);

    const createdToken = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie, body: { name: '动作令牌' } });
    assert.equal(createdToken.status, 200, JSON.stringify(createdToken.json));
    const bearer = { Authorization: `Bearer ${createdToken.json.token}` };
    // Bearer 仍不能调用其它写入接口。
    assert.equal((await call(ctx.port, 'POST', '/api/pet/skins', { headers: bearer, body: {} })).status, 403);
    assert.equal((await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/idle`, { headers: bearer })).status, 403);

    // 参数校验：未知动作 / 缺 requestId / 空数组。
    assert.equal(
      (await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
        headers: bearer,
        body: { requestId: 'req-bad-1', actions: ['moonwalk'] },
      })).status,
      400,
    );
    assert.equal(
      (await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, { headers: bearer, body: { actions: ['dance'] } })).status,
      400,
    );
    assert.equal(
      (await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
        headers: bearer,
        body: { requestId: 'req-bad-2', actions: [] },
      })).status,
      400,
    );
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins/pet-nope-0/actions', {
        headers: bearer,
        body: { requestId: 'req-bad-3', actions: ['dance'] },
      })).status,
      404,
    );

    rt.setDelayMs(80);
    const startedRes = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      headers: bearer,
      body: { requestId: 'req-1', actions: ['dance', 'eat'], prompt: '动作幅度小一点' },
    });
    assert.equal(startedRes.status, 202, JSON.stringify(startedRes.json));
    assert.ok(startedRes.json.pollAfterMs > 0);
    assert.equal(startedRes.json.skinId, skinId);
    assert.deepEqual(startedRes.json.actions, ['dance', 'eat']);
    assert.ok(['queued', 'running'].includes(startedRes.json.status));
    const jobId: string = startedRes.json.jobId;
    assert.ok(typeof jobId === 'string' && jobId.length > 0);

    // 同一 requestId 重复 POST：返回同一任务，不重复生图。
    const again = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      headers: bearer,
      body: { requestId: 'req-1', actions: ['dance', 'eat'], prompt: '动作幅度小一点' },
    });
    assert.equal(again.status, 202, JSON.stringify(again.json));
    assert.equal(again.json.jobId, jobId);
    rt.setDelayMs(0);

    const doneJob = await pollJob(ctx, skinId, jobId, bearer);
    assert.equal(doneJob.status, 'succeeded', JSON.stringify(doneJob));
    assert.equal(doneJob.progress.done, 2);
    assert.equal(doneJob.progress.total, 2);
    assert.ok(doneJob.bundleBytes > 0);
    assert.ok(doneJob.bundleSha256);
    assert.ok(doneJob.skin, '成功快照应带最新皮肤 payload');

    const skin = doneJob.skin;
    assert.equal(skin.status, 'succeeded');
    assert.deepEqual(
      skin.actions.dance,
      ['dance_0', 'dance_1', 'dance_2', 'dance_3', 'dance_4', 'dance_5', 'dance_6', 'dance_7'],
    );
    assert.equal(skin.actions.eat.length, 8);
    assert.equal(skin.actionStepsMs.dance, 140);
    assert.equal(skin.actionStepsMs.eat, 160);
    assert.equal(skin.frameKeys.length, 72 + 16);
    assert.equal(Object.keys(skin.frameUrls).length, 72 + 16);
    assert.equal(skin.frameUrls.dance_0, `/media/pet/${skinId}/dance_0`);
    assert.equal(skin.render.tracks.dance.row, 9);
    assert.equal(skin.render.tracks.eat.row, 10);
    assert.equal(Object.keys(skin.render.tracks).length, 11);
    assert.equal(skin.render.actions.length, 11);
    assert.equal(skin.bundleSha256, doneJob.bundleSha256);

    // 新帧走媒体路由，尺寸仍为 480×640 PNG。
    const frameRes = await call(ctx.port, 'GET', skin.frameUrls.dance_0, { cookie });
    assert.equal(frameRes.status, 200);
    const frameMeta = await sharp(frameRes.buffer).metadata();
    assert.deepEqual([frameMeta.width, frameMeta.height, frameMeta.format], [480, 640, 'png']);

    // atlas.json 与新图集：多出两行（11 × 208 = 2288 高）。
    const atlasRes = await call(ctx.port, 'GET', skin.atlasUrls.manifest, { cookie });
    assert.equal(atlasRes.status, 200);
    assert.equal(Object.keys(atlasRes.json.tracks).length, 11);
    assert.equal(atlasRes.json.tracks.dance.row, 9);
    const sheetRes = await call(ctx.port, 'GET', skin.atlasUrls.atlas, { cookie });
    assert.equal(sheetRes.status, 200);
    const sheetMeta = await sharp(sheetRes.buffer).metadata();
    assert.deepEqual([sheetMeta.width, sheetMeta.height], [1536, 11 * PET_ATLAS_CELL_H]);

    // bundle：92 个成员（76 + 16 新帧），pet.json 同步更新，sha256 与下载字节一致。
    const bundleRes = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { headers: bearer });
    assert.equal(bundleRes.status, 200);
    assert.equal(createHash('sha256').update(bundleRes.buffer).digest('hex'), doneJob.bundleSha256);
    const entries = unzipSync(new Uint8Array(bundleRes.buffer));
    const names = Object.keys(entries).sort();
    assert.equal(names.length, 76 + 16);
    assert.ok(names.includes('dance_0.png'));
    assert.ok(names.includes('eat_7.png'));
    const petJson = JSON.parse(Buffer.from(entries['pet.json']!).toString('utf8'));
    assert.equal(petJson.frames.dance_0, 'dance_0.png');
    assert.equal(petJson.actions.dance.length, 8);
    assert.equal(petJson.action_steps_ms.dance, 140);
    assert.equal(petJson.action_labels.dance, '跳舞');
    assert.equal(petJson.action_labels.eat, '干饭');
    assert.equal(petJson.render.tracks.dance.row, 9);
    assert.equal(petJson.render.actions.length, 11);
    assert.equal(petJson.canvas.w, 480);
    assert.equal(getPetSkin(petsDir, skinId)?.frameLayout?.canvas.w, 480);

    // 已存在的动作再 POST（新 requestId）→ 409。
    const duplicate = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      headers: bearer,
      body: { requestId: 'req-dup', actions: ['dance'] },
    });
    assert.equal(duplicate.status, 409);
  } finally {
    await ctx.close();
  }
});

test('追加动作：失败不污染旧皮肤；在途锁与删除保护；旧皮肤缺失 frameLayout 时近似推导', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const skinId = await createFinalizedSkin(ctx, cookie, 'run-action-fail');
    const petsDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets');
    const before = getPetSkin(petsDir, skinId)!;
    const beforeBundle = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { cookie });
    assert.equal(beforeBundle.status, 200);

    // 生成失败：任务 failed，旧皮肤清单/bundle/sha 不变且状态仍 succeeded。
    rt.setFailActions(['sleep']);
    const failedStart = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-fail', actions: ['sleep'] },
    });
    assert.equal(failedStart.status, 202, JSON.stringify(failedStart.json));
    const failedJob = await pollJob(ctx, skinId, failedStart.json.jobId, { cookie });
    assert.equal(failedJob.status, 'failed');
    assert.ok(failedJob.error, '失败快照应带错误原因');
    const afterFail = getPetSkin(petsDir, skinId)!;
    assert.deepEqual(afterFail.frameKeys, before.frameKeys);
    assert.equal(afterFail.bundleSha256, before.bundleSha256);
    assert.equal(afterFail.bundleBytes, before.bundleBytes);
    assert.equal(afterFail.status, 'succeeded');
    const unchangedBundle = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { cookie });
    assert.equal(createHash('sha256').update(unchangedBundle.buffer).digest('hex'), before.bundleSha256);
    // 未知任务 404。
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/action-jobs/nope`, { cookie })).status, 404);

    // 在途锁：不同 requestId 并发 409，生成期间删除 409；完成后成功写入并可从 10 行继续。
    rt.setFailActions([]);
    rt.setDelayMs(100);
    const locked = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-sleep', actions: ['sleep'] },
    });
    assert.equal(locked.status, 202, JSON.stringify(locked.json));
    const busy = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-sleep-2', actions: ['dance'] },
    });
    assert.equal(busy.status, 409);
    const delBusy = await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie });
    assert.equal(delBusy.status, 409);
    rt.setDelayMs(0);
    const okJob = await pollJob(ctx, skinId, locked.json.jobId, { cookie });
    assert.equal(okJob.status, 'succeeded', JSON.stringify(okJob));
    assert.equal(okJob.skin.frameKeys.length, 72 + 8);
    assert.equal(okJob.skin.actions.sleep.length, 8);
    assert.equal(okJob.skin.render.tracks.sleep.row, 9);
    const sheet = await call(ctx.port, 'GET', okJob.skin.atlasUrls.atlas, { cookie });
    const sheetMeta = await sharp(sheet.buffer).metadata();
    assert.deepEqual([sheetMeta.width, sheetMeta.height], [1536, 10 * PET_ATLAS_CELL_H]);

    // 模拟旧版本生成的皮肤（skin.json 没有 frameLayout）：从既有 idle 帧近似推导布局仍能追加。
    const skinJsonPath = join(petsDir, skinId, 'skin.json');
    const raw = JSON.parse(readFileSync(skinJsonPath, 'utf8'));
    delete raw.frameLayout;
    writeFileSync(skinJsonPath, JSON.stringify(raw, null, 2));
    const legacyStart = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-legacy', actions: ['dance'] },
    });
    assert.equal(legacyStart.status, 202, JSON.stringify(legacyStart.json));
    const legacyJob = await pollJob(ctx, skinId, legacyStart.json.jobId, { cookie });
    assert.equal(legacyJob.status, 'succeeded', JSON.stringify(legacyJob));
    assert.equal(legacyJob.skin.frameKeys.length, 72 + 16);
    assert.equal(legacyJob.skin.render.tracks.dance.row, 10);
    const legacyRecord = getPetSkin(petsDir, skinId)!;
    assert.ok(legacyRecord.frameLayout, '旧皮肤追加后应补写 frameLayout');
    // 新帧脚底对齐原脚底基线（≈600），尺寸仍是 480×640。
    const legacyFrame = await call(ctx.port, 'GET', `/media/pet/${skinId}/dance_0`, { cookie });
    assert.equal(legacyFrame.status, 200);
    const legacyMeta = await sharp(legacyFrame.buffer).metadata();
    assert.deepEqual([legacyMeta.width, legacyMeta.height], [480, 640]);
    const { analyzeAlpha } = await import('../src/pet/frame.ts');
    const bbox = (await analyzeAlpha(legacyFrame.buffer)).bbox;
    assert.ok(Math.abs(bbox.bottom - 600) <= 6, `追加帧脚底应接近 600，实际 ${bbox.bottom}`);

    // 追加最后一个动作 eat 后图集正好到 12 行上限，之后不能再追加。
    const lastStart = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-full', actions: ['eat'] },
    });
    assert.equal(lastStart.status, 202, JSON.stringify(lastStart.json));
    const lastJob = await pollJob(ctx, skinId, lastStart.json.jobId, { cookie });
    assert.equal(lastJob.status, 'succeeded', JSON.stringify(lastJob));
    assert.equal(lastJob.skin.frameKeys.length, 72 + 24);
    assert.equal(Object.keys(lastJob.skin.render.tracks).length, PET_ATLAS_MAX_ROWS);
    const fullSheet = await call(ctx.port, 'GET', lastJob.skin.atlasUrls.atlas, { cookie });
    const fullMeta = await sharp(fullSheet.buffer).metadata();
    assert.deepEqual([fullMeta.width, fullMeta.height], [1536, PET_ATLAS_MAX_ROWS * PET_ATLAS_CELL_H]);
    assert.equal(getPetSkin(petsDir, skinId)?.status, 'succeeded');
    assert.ok(getPetSkin(petsDir, skinId)?.frameLayout, '追加后 frameLayout 仍保留');
  } finally {
    await ctx.close();
  }
});