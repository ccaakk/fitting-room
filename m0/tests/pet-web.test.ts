import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { unzipSync } from 'fflate';
import { createPetSkin, failPetSkin } from '../src/pet/skins.ts';
import {
  call,
  createCompletedOotdSet,
  jpegBytes,
  login,
  ootdDeps,
  petAtlasGenerator,
  seedHostedTryonResult,
  seedHostedTryonState,
  startHosted,
  waitFor,
} from './pet-web-harness.ts';

test('pet tokens and Bearer auth: token only reaches /api/pet/* and is isolated per user', async () => {
  const ctx = await startHosted();
  const mutating = (path: string, cookie: string, body?: unknown) =>
    call(ctx.port, 'POST', path, { cookie, body });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');

    assert.equal((await call(ctx.port, 'GET', '/api/pet-tokens')).status, 401);
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet-tokens', {
        cookie: aliceCookie,
        body: { name: 'x' },
        headers: { 'X-FR-Client': '' },
      })).status,
      403,
      '没有 X-FR-Client 的非 GET 仍要过跨站校验',
    );

    const created = await mutating('/api/pet-tokens', aliceCookie, { name: '我的桌宠' });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.match(created.json.token, /^frp_/);
    assert.equal(created.json.summary.name, '我的桌宠');
    assert.equal(created.json.serverUrl, '');
    const token: string = created.json.token;
    const tokenId: string = created.json.summary.id;

    const listed = await call(ctx.port, 'GET', '/api/pet-tokens', { cookie: aliceCookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.tokens.length, 1);
    assert.equal(JSON.stringify(listed.json).includes(token), false);

    const bearer = { Authorization: `Bearer ${token}` };
    const petList = await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer });
    assert.equal(petList.status, 200);
    assert.deepEqual(petList.json.skins, []);
    // 带外站 Origin 的 Bearer GET 不受浏览器跨站校验影响。
    const withEvilOrigin = await call(ctx.port, 'GET', '/api/pet/skins', {
      headers: { ...bearer, Origin: 'https://evil.example' },
    });
    assert.equal(withEvilOrigin.status, 200);

    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: { Authorization: 'Bearer nope' } })).status, 401);
    const noPetMutation = await call(ctx.port, 'POST', '/api/pet/skins', {
      headers: { ...bearer, 'X-FR-Client': 'web' },
      body: {},
    });
    assert.equal(noPetMutation.status, 403, '令牌不能创建任务');
    const otherApi = await call(ctx.port, 'GET', '/api/looksets', { headers: bearer });
    assert.equal(otherApi.status, 401, 'Bearer 不能访问非桌宠接口');

    // 用过之后 lastUsedAt 更新。
    const afterUse = await call(ctx.port, 'GET', '/api/pet-tokens', { cookie: aliceCookie });
    assert.ok(afterUse.json.tokens[0].lastUsedAt);

    // bob 的令牌看不到 alice 的皮肤目录，也不能撤销 alice 的令牌。
    const bobTokenRes = await mutating('/api/pet-tokens', bobCookie, { name: 'bob 桌宠' });
    assert.equal(bobTokenRes.status, 200);
    const bobBearer = { Authorization: `Bearer ${bobTokenRes.json.token}` };
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bobBearer })).status, 200);
    assert.equal(
      (await call(ctx.port, 'DELETE', `/api/pet-tokens/${tokenId}`, { cookie: bobCookie })).status,
      404,
    );
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer })).status, 200);
    // 不支持的令牌接口方法。
    assert.equal(
      (await call(ctx.port, 'DELETE', '/api/pet-tokens', { cookie: aliceCookie })).status,
      405,
    );

    const revoked = await call(ctx.port, 'DELETE', `/api/pet-tokens/${tokenId}`, {
      cookie: aliceCookie,
    });
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.json.tokens, []);
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer })).status, 401);
  } finally {
    await ctx.close();
  }
});

test('hosted static pet assets are served before auth and traversal-shaped paths are rejected', async () => {
  const ctx = await startHosted();
  try {
    const js = await call(ctx.port, 'GET', '/pet/pet.js');
    assert.equal(js.status, 200);
    assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(js.headers['cache-control'], 'private, no-store');
    assert.match(js.buffer.toString('utf8'), /FittingRoomPet/);

    const css = await call(ctx.port, 'GET', '/pet/pet.css');
    assert.equal(css.status, 200);
    assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
    assert.equal(css.headers['cache-control'], 'private, no-store');
    assert.match(css.buffer.toString('utf8'), /\.pet-view/);

    const atlasJs = await call(ctx.port, 'GET', '/pet/atlas-preview.js');
    assert.equal(atlasJs.status, 200);
    assert.match(atlasJs.buffer.toString('utf8'), /FittingRoomAtlasPreview/);
    const atlasCss = await call(ctx.port, 'GET', '/pet/atlas-preview.css');
    assert.equal(atlasCss.status, 200);
    assert.equal(atlasCss.headers['content-type'], 'text/css; charset=utf-8');
    assert.match(atlasCss.buffer.toString('utf8'), /pet-atlas-canvas/);

    // 未登录时穿越形态的路径不能被静态白名单或任何接口放行。
    for (const path of ['/pet/..%2fpet.js', '/pet/%2e%2e%2fstyle.css']) {
      assert.equal((await call(ctx.port, 'GET', path)).status, 401, `${path} without cookie`);
    }
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    for (const path of ['/pet/..%2fpet.js', '/pet/%2e%2e%2fstyle.css']) {
      assert.equal((await call(ctx.port, 'GET', path, { cookie })).status, 404, `${path} with cookie`);
    }
  } finally {
    await ctx.close();
  }
});

test('hosted pet skins: generate from a completed shot, preview, bundle with cookie and Bearer, isolate and delete', async () => {
  const gen = petAtlasGenerator('ok');
  const ctx = await startHosted({ ...ootdDeps(), generatePetAtlas: gen.generate });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-pet');
    const setId = await createCompletedOotdSet(ctx, aliceCookie, 'run-alice-pet');

    // 还没完成的槽位 / 不存在的槽位。
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body: { setId, slot: 'shot-3' } })).status,
      404,
    );
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body: { setId, slot: 'nope' } })).status,
      404,
    );
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: bobCookie, body: { setId, slot: 'shot-1' } })).status,
      404,
      '别人的搭配集不可用',
    );

    // 旧 2.5D 渲染类型已停用；未知渲染类型直接 400，不创建任务。
    const rigStopped = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: aliceCookie,
      body: { setId, slot: 'shot-1', render: 'rig' },
    });
    assert.equal(rigStopped.status, 400);
    assert.match(rigStopped.json.error, /停用/);
    assert.equal(
      (await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body: { setId, slot: 'shot-1', render: 'nope' } })).status,
      400,
    );
    const plan = (await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie })).json.atlasPlan;
    assert.equal(plan.available, true);
    assert.equal(plan.imageCalls, 9);
    assert.equal(plan.maxImageCalls, 18);
    assert.equal(plan.maxBaseCalls, 2);

    const started = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: aliceCookie,
      body: { setId, slot: 'shot-1', render: 'atlas', displayName: '街拍桌宠' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const skinId: string = started.json.skin.id;
    assert.match(skinId, /^pet-[a-z0-9]+-[a-z0-9]+$/);
    assert.equal(started.json.skin.displayName, '街拍桌宠');
    assert.equal(gen.calls.length, 1);
    assert.equal(gen.calls[0]!.slot, 'shot-1');
    assert.equal(gen.calls[0]!.workDir, join(ctx.dir, 'users', String(ctx.aliceId), 'pets', skinId, 'work'));

    const done = started.json.skin;
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(done.error, undefined);
    assert.deepEqual(done.idleCycle, ['idle_0', 'idle_1', 'idle_2', 'idle_3', 'idle_4', 'idle_5', 'idle_6', 'idle_7']);
    assert.deepEqual(Object.keys(done.actions).sort(), [
      'failed',
      'jumping',
      'review',
      'run_left',
      'run_right',
      'running',
      'waiting',
      'waving',
    ]);
    assert.equal(done.actionStepsMs.jumping, 110);
    assert.equal(done.actionStepsMs.failed, 160);
    assert.equal(done.frameKeys.length, 72);
    assert.equal(Object.keys(done.frameUrls).length, 72);
    assert.equal(done.renderKind, 'atlas');
    assert.equal(done.render.kind, 'atlas');
    assert.equal(done.render.files.includes('atlas.json'), true);
    assert.equal(done.render.files.includes('spritesheet.webp'), true);
    assert.equal(done.atlasUrls.manifest, `/media/pet/${skinId}/atlas.json`);
    assert.equal(done.atlasUrls.atlas, `/media/pet/${skinId}/spritesheet.webp`);
    assert.equal(done.frameUrls.idle_0, `/media/pet/${skinId}/idle_0`);
    assert.equal(done.sourceUrl, `/media/pet/${skinId}/source`);
    assert.equal(done.bundleUrl, `/api/pet/skins/${skinId}/bundle`);
    assert.ok(done.estimatedCostCny > 0);
    assert.ok(done.bundleBytes > 0);

    // 帧预览：alice 可看，bob 和未登录不可看。
    const frame = await call(ctx.port, 'GET', done.frameUrls.idle_0, { cookie: aliceCookie });
    assert.equal(frame.status, 200);
    assert.equal(frame.headers['content-type'], 'image/png');
    const frameMeta = await sharp(frame.buffer).metadata();
    assert.deepEqual([frameMeta.width, frameMeta.height], [480, 640]);

    // 图集清单与 spritesheet.webp（Codex/DSH 8×9 规格）：alice 可看，bob/未登录不可看。
    const atlasJson = await call(ctx.port, 'GET', done.atlasUrls.manifest, { cookie: aliceCookie });
    assert.equal(atlasJson.status, 200);
    assert.equal(atlasJson.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(atlasJson.json.spritesheetPath, 'spritesheet.webp');
    assert.equal(Object.keys(atlasJson.json.tracks).length, 9);
    const sheetRes = await call(ctx.port, 'GET', done.atlasUrls.atlas, { cookie: aliceCookie });
    assert.equal(sheetRes.status, 200);
    assert.equal(sheetRes.headers['content-type'], 'image/webp');
    const sheetMeta = await sharp(sheetRes.buffer).metadata();
    assert.deepEqual([sheetMeta.width, sheetMeta.height], [1536, 1872]);
    assert.equal((await call(ctx.port, 'GET', done.atlasUrls.atlas)).status, 401);
    assert.equal((await call(ctx.port, 'GET', done.atlasUrls.manifest, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/pet/${skinId}/skin.json`, { cookie: aliceCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', done.frameUrls.idle_0)).status, 401);
    assert.equal((await call(ctx.port, 'GET', done.frameUrls.idle_0, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/media/pet/${skinId}/../pet` , { cookie: aliceCookie })).status, 404);

    // 列表：alice 一条；bob 空。
    const aliceList = await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie });
    assert.equal(aliceList.json.skins.length, 1);
    assert.equal(aliceList.json.skins[0].id, skinId);
    assert.deepEqual((await call(ctx.port, 'GET', '/api/pet/skins', { cookie: bobCookie })).json.skins, []);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { cookie: bobCookie })).status, 404);

    // bundle：网页 Cookie 下载与桌宠 Bearer 下载都可用，zip 只含预期文件。
    const cookieBundle = await call(ctx.port, 'GET', done.bundleUrl, { cookie: aliceCookie });
    assert.equal(cookieBundle.status, 200);
    assert.equal(cookieBundle.headers['content-type'], 'application/zip');
    assert.match(String(cookieBundle.headers['content-disposition'] ?? ''), new RegExp(`fitting-${skinId}\\.zip`));
    const entries = unzipSync(new Uint8Array(cookieBundle.buffer));
    const names = Object.keys(entries).sort();
    assert.equal(names.length, 76, '72 帧 + mini + pet.json + atlas.json + spritesheet.webp');
    assert.ok(names.includes('atlas.json'));
    assert.ok(names.includes('spritesheet.webp'));
    assert.ok(names.includes('pet.json'));
    assert.ok(names.includes('mini.png'));
    assert.ok(names.includes('idle_0.png'));
    assert.ok(names.includes('waiting_3.png'));
    assert.ok(names.includes('review_0.png'));
    assert.ok(names.includes('failed_7.png'));
    assert.equal(names.some((name) => name.includes('source') || name.includes('skin.json')), false);
    const manifest = JSON.parse(Buffer.from(entries['pet.json']!).toString('utf8'));
    assert.equal(manifest.id, skinId);
    assert.equal(manifest.display_name, '街拍桌宠');
    assert.equal(manifest.source.provider, 'fitting-room');
    assert.equal(manifest.actions.waving.length, 8);
    assert.equal(manifest.actions.run_left.length, 8);
    assert.equal(manifest.actions.run_right.length, 8);
    assert.equal(manifest.actions.running.length, 8);
    assert.equal(manifest.actions.review.length, 8);
    assert.equal(manifest.actions.failed.length, 8);
    assert.equal(manifest.render.kind, 'atlas');
    assert.equal(manifest.source.kind, 'pet-atlas');
    assert.equal(manifest.action_steps_ms.waiting, 180);
    assert.equal(manifest.action_steps_ms.review, 180);

    const tokenRes = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: '桌宠' } });
    assert.equal(tokenRes.status, 200);
    const aliceBearer = { Authorization: `Bearer ${tokenRes.json.token}` };
    const petList = await call(ctx.port, 'GET', '/api/pet/skins', { headers: aliceBearer });
    assert.equal(petList.status, 200);
    assert.equal(petList.json.skins.length, 1);
    assert.equal(petList.json.skins[0].status, 'succeeded');
    const petOne = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { headers: aliceBearer });
    assert.equal(petOne.status, 200);
    assert.equal(petOne.json.skin.frameKeys.length, 72);
    const bearerBundle = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { headers: aliceBearer });
    assert.equal(bearerBundle.status, 200);
    assert.equal(bearerBundle.buffer.length, cookieBundle.buffer.length);
    assert.equal(bearerBundle.headers['content-type'], 'application/zip');

    // bob 的令牌拿不到 alice 的皮肤 / bundle。
    const bobToken = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: bobCookie, body: { name: 'bob' } });
    const bobBearer = { Authorization: `Bearer ${bobToken.json.token}` };
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { headers: bobBearer })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { headers: bobBearer })).status, 404);

    // 删除：网页端可删；删后列表、bundle、帧都 404。
    const deleted = await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie: aliceCookie });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json.skins, []);
    assert.equal((await call(ctx.port, 'GET', done.bundleUrl, { cookie: aliceCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', done.frameUrls.idle_0, { cookie: aliceCookie })).status, 404);
    assert.equal((await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie: aliceCookie })).status, 404);
    // 桌宠令牌不能删除皮肤。
    assert.equal(
      (await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { headers: aliceBearer })).status,
      403,
    );
  } finally {
    await ctx.close();
  }
});

test('hosted pet skins: missing matte config is rejected before creating a skin; generation failures persist as failed', async () => {
  const savedMatte = process.env.MATTE_URL;
  delete process.env.MATTE_URL;
  // 1) 没有注入生成器且未配置 MATTE_URL：应直接被挡下。
  const ctx1 = await startHosted(ootdDeps());
  try {
    const cookie = await login(ctx1.port, 'alice', 'alice-password-1');
    await seedHostedTryonResult(ctx1, ctx1.aliceId, 'run-alice-pet');
    const setId = await createCompletedOotdSet(ctx1, cookie, 'run-alice-pet');
    const blocked = await call(ctx1.port, 'POST', '/api/pet/skins', {
      cookie,
      body: { setId, slot: 'shot-1' },
    });
    assert.equal(blocked.status, 400, JSON.stringify(blocked.json));
    assert.match(blocked.json.error, /抠图服务/);
    assert.deepEqual((await call(ctx1.port, 'GET', '/api/pet/skins', { cookie })).json.skins, []);
  } finally {
    await ctx1.close();
    if (savedMatte !== undefined) process.env.MATTE_URL = savedMatte;
  }

  // 2) 生成器返回失败：skin 状态落成 failed，错误信息可读，不产生 bundle。
  const gen = petAtlasGenerator('fail');
  const ctx2 = await startHosted({ ...ootdDeps(), generatePetAtlas: gen.generate });
  try {
    const cookie = await login(ctx2.port, 'alice', 'alice-password-1');
    await seedHostedTryonResult(ctx2, ctx2.aliceId, 'run-alice-pet-fail');
    const setId = await createCompletedOotdSet(ctx2, cookie, 'run-alice-pet-fail');
    const started = await call(ctx2.port, 'POST', '/api/pet/skins', {
      cookie,
      body: { setId, slot: 'shot-1' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const skinId: string = started.json.skin.id;
    const failed = started.json.skin;
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /标准底图生成失败|模拟图集失败/);
    assert.equal(failed.retryable, true);
    assert.equal(failed.failedActions.length, 8);
    assert.equal('bundleUrl' in failed, false);
    assert.equal((await call(ctx2.port, 'GET', `/api/pet/skins/${skinId}/bundle`, { cookie })).status, 404);
    const list = (await call(ctx2.port, 'GET', '/api/pet/skins', { cookie })).json.skins;
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'failed');
  } finally {
    await ctx2.close();
  }
});
test('pet sources: lists all succeeded history results and completed ootd shots per user', async () => {
  const ctx = await startHosted(ootdDeps());
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-2');
    await seedHostedTryonResult(ctx, ctx.bobId, 'run-bob-1');
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-failed', { status: 'failed' });
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-nofile', { status: 'succeeded' });
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-reserved', { reserveOnly: true });

    const outsidePath = join(ctx.dir, 'outside.jpg');
    writeFileSync(outsidePath, await jpegBytes());
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-outside', {
      status: 'succeeded',
      resultFile: outsidePath,
    });
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-deleted');
    rmSync(join(ctx.dir, 'users', String(ctx.aliceId), 'runs', 'run-alice-deleted', 'result.jpg'));

    const setId = await createCompletedOotdSet(ctx, aliceCookie, 'run-alice-1');

    const res = await call(ctx.port, 'GET', '/api/pet/sources', { cookie: aliceCookie });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const sources: any[] = res.json.sources;
    const historyIds = sources.filter((item) => item.kind === 'history').map((item) => item.runId).sort();
    assert.deepEqual(historyIds, ['run-alice-1', 'run-alice-2']);
    const shots = sources.filter((item) => item.kind === 'lookset-shot');
    assert.equal(shots.length, 2);
    for (const shot of shots) {
      assert.equal(shot.setId, setId);
      assert.match(shot.slot, /^shot-[12]$/);
      assert.equal(shot.url, `/media/lookset/${setId}/${shot.slot}`);
      assert.equal(shot.sourceRunId, 'run-alice-1');
      assert.ok(shot.slotLabel);
    }
    for (const source of sources) {
      assert.ok(source.key);
      assert.ok(source.title);
      assert.ok(source.createdAt);
      const media = await call(ctx.port, 'GET', source.url, { cookie: aliceCookie });
      assert.equal(media.status, 200, `${source.kind} ${source.url}`);
    }
    assert.equal(sources.some((item) => item.runId === 'hosted-shot-plan-1'), false, '多拍派生记录不算历史结果');

    assert.equal((await call(ctx.port, 'GET', '/api/pet/sources')).status, 401);

    const token = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: '桌宠' } });
    const bearer = { Authorization: `Bearer ${token.json.token}` };
    assert.equal((await call(ctx.port, 'GET', '/api/pet/sources', { headers: bearer })).status, 404);

    const bobRes = await call(ctx.port, 'GET', '/api/pet/sources', { cookie: bobCookie });
    assert.equal(bobRes.status, 200, JSON.stringify(bobRes.json));
    assert.deepEqual(
      bobRes.json.sources.filter((item: any) => item.kind === 'history').map((item: any) => item.runId),
      ['run-bob-1'],
    );
    assert.equal(bobRes.json.sources.some((item: any) => item.kind === 'lookset-shot'), false);
  } finally {
    await ctx.close();
  }
});

test('pet sources: returns all history results beyond the default run list limit', async () => {
  const ctx = await startHosted();
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bytes = await jpegBytes();
    const base = Date.parse('2026-12-01T00:00:00.000Z');
    for (let index = 0; index < 65; index += 1) {
      const runId = `run-bulk-${String(index).padStart(2, '0')}`;
      const dir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', runId);
      mkdirSync(dir, { recursive: true });
      const resultPath = join(dir, 'result.jpg');
      writeFileSync(resultPath, bytes);
      seedHostedTryonState(ctx, ctx.aliceId, runId, {
        status: 'succeeded',
        resultFile: resultPath,
        startedAt: new Date(base + index * 1000).toISOString(),
      });
    }
    const first = await call(ctx.port, 'GET', '/api/pet/sources', { cookie: aliceCookie });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.sources.length, 20);
    assert.equal(first.json.total, 65);
    assert.equal(first.json.hasMore, true);
    assert.equal(first.json.offset, 0);

    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const res = await call(ctx.port, 'GET', `/api/pet/sources?limit=20&offset=${offset}`, { cookie: aliceCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.offset, offset);
      assert.equal(res.json.total, 65);
      const ids = res.json.sources.map((item: any) => item.runId);
      seen.push(...ids);
      pages += 1;
      if (!res.json.hasMore) break;
      assert.ok(ids.length > 0);
      offset += ids.length;
      assert.ok(pages < 10);
    }
    assert.equal(pages, 4);
    assert.equal(seen.length, 65);
    assert.equal(new Set(seen).size, 65);
    assert.ok(seen.includes('run-bulk-00'));
    assert.ok(seen.includes('run-bulk-64'));
  } finally {
    await ctx.close();
  }
});

test('pet sources: searches model names and shot titles across both source kinds and paginates matches', async () => {
  const ctx = await startHosted(ootdDeps());
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-search-alice');
    const bytes = await jpegBytes();
    const searchDir = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', 'run-search-alice');
    writeFileSync(join(searchDir, 'result.jpg'), bytes);
    seedHostedTryonState(ctx, ctx.aliceId, 'run-search-alice-person', {
      status: 'succeeded',
      resultFile: join(searchDir, 'result.jpg'),
      personName: 'Alice',
    });
    seedHostedTryonState(ctx, ctx.aliceId, 'run-search-bob-person', {
      status: 'succeeded',
      resultFile: join(searchDir, 'result.jpg'),
      personName: 'Bob',
    });
    await createCompletedOotdSet(ctx, aliceCookie, 'run-search-bob-person');

    const unfiltered = await call(ctx.port, 'GET', '/api/pet/sources', { cookie: aliceCookie });
    assert.equal(unfiltered.status, 200, JSON.stringify(unfiltered.json));
    assert.equal(unfiltered.json.total, 5);

    const byPerson = await call(ctx.port, 'GET', '/api/pet/sources?q=alice', { cookie: aliceCookie });
    assert.equal(byPerson.status, 200, JSON.stringify(byPerson.json));
    assert.equal(byPerson.json.total, 1);
    assert.equal(byPerson.json.sources[0].runId, 'run-search-alice-person');
    const trimmed = await call(ctx.port, 'GET', `/api/pet/sources?q=${encodeURIComponent('  alice  ')}`, { cookie: aliceCookie });
    assert.equal(trimmed.status, 200);
    assert.equal(trimmed.json.total, 1);

    const byHistoryBadge = await call(ctx.port, 'GET', `/api/pet/sources?q=${encodeURIComponent('历史结果')}`, { cookie: aliceCookie });
    assert.equal(byHistoryBadge.status, 200, JSON.stringify(byHistoryBadge.json));
    assert.equal(byHistoryBadge.json.total, 3);
    assert.ok(byHistoryBadge.json.sources.every((item: any) => item.kind === 'history'));
    const byLooksetBadge = await call(ctx.port, 'GET', `/api/pet/sources?q=${encodeURIComponent('一套多拍')}`, { cookie: aliceCookie });
    assert.equal(byLooksetBadge.status, 200, JSON.stringify(byLooksetBadge.json));
    assert.equal(byLooksetBadge.json.total, 2);
    assert.ok(byLooksetBadge.json.sources.every((item: any) => item.kind === 'lookset-shot'));

    const byTitle = await call(
      ctx.port,
      'GET',
      `/api/pet/sources?q=${encodeURIComponent('拍摄方案 1')}`,
      { cookie: aliceCookie },
    );
    assert.equal(byTitle.status, 200, JSON.stringify(byTitle.json));
    assert.equal(byTitle.json.total, 1);
    assert.equal(byTitle.json.sources[0].slot, 'shot-1');

    const missing = await call(ctx.port, 'GET', '/api/pet/sources?q=no-such-source', { cookie: aliceCookie });
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.json.sources, []);
    assert.equal(missing.json.total, 0);
    assert.equal(missing.json.hasMore, false);

    const byBob = await call(ctx.port, 'GET', '/api/pet/sources?q=BOB', { cookie: aliceCookie });
    assert.equal(byBob.status, 200, JSON.stringify(byBob.json));
    assert.equal(byBob.json.total, 3);
    assert.deepEqual(
      byBob.json.sources.map((item: any) => item.kind).sort(),
      ['history', 'lookset-shot', 'lookset-shot'],
    );
    const bobPageOne = await call(ctx.port, 'GET', '/api/pet/sources?q=BOB&limit=2', { cookie: aliceCookie });
    assert.equal(bobPageOne.json.sources.length, 2);
    assert.equal(bobPageOne.json.total, 3);
    assert.equal(bobPageOne.json.hasMore, true);
    const bobPageTwo = await call(ctx.port, 'GET', '/api/pet/sources?q=BOB&limit=2&offset=2', { cookie: aliceCookie });
    assert.equal(bobPageTwo.json.sources.length, 1);
    assert.equal(bobPageTwo.json.total, 3);
    assert.equal(bobPageTwo.json.hasMore, false);
    assert.equal(
      new Set([...bobPageOne.json.sources, ...bobPageTwo.json.sources].map((item: any) => item.key)).size,
      3,
    );

    const beyond = await call(ctx.port, 'GET', '/api/pet/sources?offset=999', { cookie: aliceCookie });
    assert.equal(beyond.status, 200);
    assert.deepEqual(beyond.json.sources, []);
    assert.equal(beyond.json.total, 5);
    assert.equal(beyond.json.hasMore, false);

    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'offset=abc']) {
      const bad = await call(ctx.port, 'GET', `/api/pet/sources?${query}`, { cookie: aliceCookie });
      assert.equal(bad.status, 400, `${query}: ${JSON.stringify(bad.json)}`);
    }
  } finally {
    await ctx.close();
  }
});

test('pet skins: generate from a history result and reject unusable run ids', async () => {
  const gen = petAtlasGenerator('ok');
  const ctx = await startHosted({ ...ootdDeps(), generatePetAtlas: gen.generate });
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-history');
    const sourcePath = join(ctx.dir, 'users', String(ctx.aliceId), 'runs', 'run-alice-history', 'result.jpg');
    const sourceBytes = readFileSync(sourcePath);
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-failed', { status: 'failed' });
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-nofile', { status: 'succeeded' });
    const outsidePath = join(ctx.dir, 'outside-history.jpg');
    writeFileSync(outsidePath, await jpegBytes());
    seedHostedTryonState(ctx, ctx.aliceId, 'run-alice-outside', {
      status: 'succeeded',
      resultFile: outsidePath,
    });
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-deleted');
    rmSync(join(ctx.dir, 'users', String(ctx.aliceId), 'runs', 'run-alice-deleted', 'result.jpg'));
    const setId = await createCompletedOotdSet(ctx, aliceCookie, 'run-alice-history');

    const started = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: aliceCookie,
      body: { runId: 'run-alice-history', displayName: '历史桌宠' },
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const skinId: string = started.json.skin.id;
    assert.equal(started.json.skin.status, 'succeeded');
    assert.equal(gen.calls.length, 1);
    assert.deepEqual(gen.calls[0]!.shot.bytes, sourceBytes);
    assert.equal(gen.calls[0]!.shot.mime, 'image/jpeg');
    assert.equal(gen.calls[0]!.sourceRunId, 'run-alice-history');
    assert.equal(gen.calls[0]!.setId, undefined);
    assert.equal(gen.calls[0]!.slot, 'history');
    assert.ok(gen.calls[0]!.slotLabel);

    const done = started.json.skin;
    assert.equal(done.status, 'succeeded', JSON.stringify(done));
    assert.equal(done.sourceKind, 'history');
    assert.ok(done.sourceLabel);
    assert.equal('setId' in done, false);
    assert.equal('slot' in done, false);
    assert.equal((await call(ctx.port, 'GET', done.bundleUrl, { cookie: aliceCookie })).status, 200);

    const cases: Array<[string, Record<string, unknown>, number]> = [
      ['failed run', { runId: 'run-alice-failed' }, 409],
      ['run without result file', { runId: 'run-alice-nofile' }, 409],
      ['run with outside result path', { runId: 'run-alice-outside' }, 409],
      ['deleted result file', { runId: 'run-alice-deleted' }, 409],
      ['missing run', { runId: 'run-missing' }, 404],
      ['non-tryon run', { runId: 'hosted-shot-plan-1' }, 404],
      ['mixed source fields', { runId: 'run-alice-history', setId, slot: 'shot-1' }, 400],
    ];
    for (const [label, body, status] of cases) {
      const res = await call(ctx.port, 'POST', '/api/pet/skins', { cookie: aliceCookie, body });
      assert.equal(res.status, status, `${label}: ${JSON.stringify(res.json)}`);
    }
    const crossUser = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie: bobCookie,
      body: { runId: 'run-alice-history' },
    });
    assert.equal(crossUser.status, 404);
  } finally {
    await ctx.close();
  }
});

test('pet skins: generation is synchronous and delete/retry are blocked while running', async () => {
  const gen = petAtlasGenerator({ delayMs: 300 });
  const ctx = await startHosted({ ...ootdDeps(), generatePetAtlas: gen.generate });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-sync');
    const setId = await createCompletedOotdSet(ctx, cookie, 'run-alice-sync');

    const pending = call(ctx.port, 'POST', '/api/pet/skins', {
      cookie,
      body: { setId, slot: 'shot-1', displayName: '同步桌宠' },
    });
    const running = await waitFor(async () => {
      const list = (await call(ctx.port, 'GET', '/api/pet/skins', { cookie })).json.skins as any[];
      return list.find((item) => item.status === 'running');
    });
    assert.match(running.id, /^pet-[a-z0-9]+-[a-z0-9]+$/);

    const remove = await call(ctx.port, 'DELETE', `/api/pet/skins/${running.id}`, { cookie });
    assert.equal(remove.status, 409);
    assert.match(remove.json.error, /正在生成/);
    const retry = await call(ctx.port, 'POST', `/api/pet/skins/${running.id}/retry`, { cookie });
    assert.equal(retry.status, 409);
    assert.match(retry.json.error, /正在生成/);

    const created = await pending;
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(created.json.skin.id, running.id);
    assert.equal(created.json.skin.status, 'succeeded');
    assert.equal(gen.calls.length, 1);
    const workDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets', running.id, 'work');
    assert.equal(existsSync(workDir), false, '成品完成后应清理 work 目录');

    assert.equal((await call(ctx.port, 'DELETE', `/api/pet/skins/${running.id}`, { cookie })).status, 200);
  } finally {
    await ctx.close();
  }
});

test('pet skins: retry only regenerates failed action rows and reuses saved work', async () => {
  const gen = petAtlasGenerator({ failActions: ['waving'] });
  const ctx = await startHosted({ ...ootdDeps(), generatePetAtlas: gen.generate });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    await seedHostedTryonResult(ctx, ctx.aliceId, 'run-alice-retry');
    const setId = await createCompletedOotdSet(ctx, cookie, 'run-alice-retry');

    const first = await call(ctx.port, 'POST', '/api/pet/skins', {
      cookie,
      body: { setId, slot: 'shot-1', displayName: '重试桌宠' },
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const failed = first.json.skin;
    assert.equal(failed.status, 'failed');
    assert.deepEqual(failed.failedActions, ['waving']);
    assert.equal(failed.retryable, true);
    assert.match(failed.error ?? '', /waving/);
    assert.equal(gen.executeActions.filter((action) => action === 'waving').length, 2);
    const workDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets', failed.id, 'work');
    assert.equal(existsSync(join(workDir, 'base.png')), true);
    assert.equal(existsSync(join(workDir, 'rows', 'idle', '0.png')), true);
    assert.equal(existsSync(join(workDir, 'rows', 'waving')), false);
    const savedProblems = JSON.parse(readFileSync(join(workDir, 'failed.json'), 'utf8'));
    assert.ok(Array.isArray(savedProblems.waving) && savedProblems.waving.some((item: string) => item.includes('cell 1')));

    gen.setFailActions([]);
    gen.executeActions.length = 0;
    const retried = await call(ctx.port, 'POST', `/api/pet/skins/${failed.id}/retry`, { cookie });
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    assert.equal(retried.json.skin.id, failed.id);
    assert.equal(retried.json.skin.status, 'succeeded', JSON.stringify(retried.json.skin));
    assert.deepEqual(gen.executeActions, ['waving'], '重试只调用失败行，不重跑底图与已完成行');
    assert.equal(existsSync(workDir), false);
    assert.equal(retried.json.skin.failedActions, undefined);
    assert.equal(retried.json.skin.retryable, undefined);
    const bundle = await call(ctx.port, 'GET', retried.json.skin.bundleUrl, { cookie });
    assert.equal(bundle.status, 200);

    const again = await call(ctx.port, 'POST', `/api/pet/skins/${failed.id}/retry`, { cookie });
    assert.equal(again.status, 409);
    assert.match(again.json.error, /已经生成成功/);

    const petsDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets');
    createPetSkin(petsDir, {
      id: 'pet-oldfail-a1b2c3',
      displayName: '旧失败',
      sourceRunId: 'run-x',
      setId,
      slot: 'shot-1',
      slotLabel: '旧造型',
    });
    failPetSkin(petsDir, 'pet-oldfail-a1b2c3', '旧失败');
    const old = await call(ctx.port, 'POST', '/api/pet/skins/pet-oldfail-a1b2c3/retry', { cookie });
    assert.equal(old.status, 409);
    assert.match(old.json.error, /没有可重试/);
    assert.equal((await call(ctx.port, 'POST', '/api/pet/skins/pet-missing-a1b2c3/retry', { cookie })).status, 404);
    assert.equal((await call(ctx.port, 'POST', `/api/pet/skins/${failed.id}/retry`, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'POST', `/api/pet/skins/${failed.id}/retry`)).status, 401);

    const tokenRes = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie, body: { name: '桌宠' } });
    const bearerRetry = await call(ctx.port, 'POST', `/api/pet/skins/${failed.id}/retry`, {
      headers: { Authorization: `Bearer ${tokenRes.json.token}`, 'X-FR-Client': 'web' },
    });
    assert.equal(bearerRetry.status, 403);
  } finally {
    await ctx.close();
  }
});
