import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ATLAS_DRAFT_ITEMS } from '../src/pet/atlas/draft.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';
import {
  createPetSkin,
  failPetSkin,
  petSkinDir,
} from '../src/pet/skins.ts';
import { saveAtlasBase } from '../src/pet/atlas/work.ts';
import {
  call,
  login,
  ootdDeps,
  petAtlasRuntime,
  seedHostedTryonResult,
  startHosted,
  waitFor,
  type HostedCtx,
} from './pet-web-harness.ts';

async function seedDraft(
  ctx: HostedCtx,
  cookie: string,
  runId: string,
  displayName = '九项桌宠',
): Promise<any> {
  await seedHostedTryonResult(ctx, ctx.aliceId, runId);
  const res = await call(ctx.port, 'POST', '/api/pet/skins', {
    cookie,
    body: { runId, displayName },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}

async function generateAllItems(ctx: HostedCtx, cookie: string, skinId: string): Promise<any> {
  for (const key of ATLAS_DRAFT_ITEMS) {
    const res = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/${key}`, { cookie });
    assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.json)}`);
  }
  return (await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/draft`, { cookie })).json;
}

test('草稿：创建只落 preparing 与 12 项 pending，不开生图，列表/详情带进度摘要', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-create', '草稿桌宠');
    const skin = created.skin;
    assert.match(skin.id, /^pet-[a-z0-9]+-[a-z0-9]+$/);
    assert.equal(skin.status, 'preparing');
    assert.equal(skin.displayName, '草稿桌宠');
    assert.ok(skin.estimatedCostCny > 0);
    assert.deepEqual(skin.draft, { readyCount: 0, totalCount: 12, allReady: false });
    assert.equal('bundleUrl' in skin, false);
    assert.equal(rt.executeActions.length, 0, '创建草稿不应调用生图');
    assert.equal(created.draft.allReady, false);
    assert.equal(created.draft.readyCount, 0);
    assert.equal(created.draft.totalCount, 12);
    assert.deepEqual(created.draft.items.map((item: any) => item.key), [...ATLAS_DRAFT_ITEMS]);
    assert.ok(created.draft.items.every((item: any) => item.status === 'pending'));
    assert.deepEqual(created.draft.mirrored, [{ key: 'running-left', mirrorOf: 'running-right' }]);
    assert.equal(created.budget.reservedCny > 0, true);
    assert.equal(created.atlasPlan.available, true);

    const list = (await call(ctx.port, 'GET', '/api/pet/skins', { cookie })).json.skins;
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'preparing');
    assert.deepEqual(list[0].draft, { readyCount: 0, totalCount: 12, allReady: false });
    const detail = (await call(ctx.port, 'GET', `/api/pet/skins/${skin.id}`, { cookie })).json.skin;
    assert.equal(detail.status, 'preparing');
    assert.deepEqual(detail.draft, { readyCount: 0, totalCount: 12, allReady: false });

    const reopened = await call(ctx.port, 'POST', `/api/pet/skins/${skin.id}/draft`, { cookie });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.skin.id, skin.id);
    assert.equal(reopened.json.skin.status, 'preparing');
  } finally {
    await ctx.close();
  }
});

test('单项：底图先于动作行，镜像/未知 key 拒绝，preview 缩略图可读且 no-store', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-items');
    const skinId = created.skin.id;

    const earlyRow = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/idle`, { cookie });
    assert.equal(earlyRow.status, 409);
    assert.match(earlyRow.json.error, /底图/);
    assert.equal(rt.executeActions.length, 0);

    const badKey = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/running-left`, { cookie });
    assert.equal(badKey.status, 400);
    const unknownKey = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/nope`, { cookie });
    assert.equal(unknownKey.status, 400);
    assert.equal(rt.executeActions.length, 0);

    const base = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    assert.equal(base.status, 200, JSON.stringify(base.json));
    assert.deepEqual(rt.executeActions, ['base']);
    const baseItem = base.json.draft.items[0];
    assert.equal(baseItem.status, 'ready');
    assert.match(baseItem.previewUrl, /^\/api\/pet\/skins\/pet-[a-z0-9]+-[a-z0-9]+\/items\/base\/preview\?v=\d+$/);
    assert.equal(base.json.draft.readyCount, 1);
    assert.equal(base.json.skin.status, 'preparing');
    assert.equal(base.json.skin.actualCostCny > 0, true);

    const preview = await call(ctx.port, 'GET', baseItem.previewUrl, { cookie });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers['content-type'], 'image/png');
    assert.match(String(preview.headers['cache-control']), /no-store/);
    const meta = await sharp(preview.buffer).metadata();
    assert.equal(meta.height !== undefined && meta.height <= 256, true);

    for (const key of ATLAS_DRAFT_ITEMS.slice(1)) {
      const res = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/${key}`, { cookie });
      assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.json)}`);
    }
    assert.equal(rt.executeActions.length, 12, '底图 1 次 + 普通动作 7 次 + 跑步单帧 4 次');
    const draft = (await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/draft`, { cookie })).json.draft;
    assert.equal(draft.allReady, true);
    assert.equal(draft.readyCount, 12);

    const rowPreview = await call(ctx.port, 'GET', draft.items[1].previewUrl, { cookie });
    assert.equal(rowPreview.status, 200);
    assert.equal(rowPreview.headers['content-type'], 'image/png');
    const slotItem = draft.items.find((item: any) => item.key === 'running-right:A1');
    assert.equal(slotItem.status, 'ready');
    assert.match(slotItem.previewUrl, /\/items\/running-right%3AA1\/preview\?v=\d+$/);
    const slotPreview = await call(ctx.port, 'GET', slotItem.previewUrl, { cookie });
    assert.equal(slotPreview.status, 200);
    assert.equal(slotPreview.headers['content-type'], 'image/png');

    const cached = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/waving`, { cookie });
    assert.equal(cached.status, 200);
    assert.equal(rt.executeActions.length, 12, '已完成项应直接复用，不再调用生图');
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/items/running-left/preview`, { cookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/items/nope/preview`, { cookie })).status, 404);
  } finally {
    await ctx.close();
  }
});

test('单项失败：只标记该项并保存原因，手动重试只重跑该项并带上次问题', async () => {
  const rt = petAtlasRuntime({ failActions: ['waving'] });
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-fail');
    const skinId = created.skin.id;
    await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    const failed = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/waving`, { cookie });
    assert.equal(failed.status, 200, JSON.stringify(failed.json));
    const failing = failed.json.draft.items.find((item: any) => item.key === 'waving');
    assert.equal(failing.status, 'failed');
    assert.ok(failing.problems?.some((text: string) => text.includes('cell 1')));
    assert.equal(rt.executeActions.filter((action) => action === 'waving').length, 2, '单项内部自动重试 1 次');
    assert.equal(failed.json.skin.status, 'preparing');

    const idle = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/idle`, { cookie });
    assert.equal(idle.status, 200);
    assert.equal(idle.json.draft.items.find((item: any) => item.key === 'idle').status, 'ready');
    assert.equal(idle.json.draft.items.find((item: any) => item.key === 'waving').status, 'failed');

    rt.setFailActions([]);
    rt.executeActions.length = 0;
    rt.prompts.length = 0;
    const retried = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/waving`, { cookie });
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    assert.deepEqual(rt.executeActions, ['waving'], '手动重试只调用该动作行一次');
    assert.match(rt.prompts[0]!, /previous attempt was rejected/);
    assert.match(rt.prompts[0]!, /cell 1/);
    const fixed = retried.json.draft.items.find((item: any) => item.key === 'waving');
    assert.equal(fixed.status, 'ready');
    assert.equal(fixed.problems, undefined);
    assert.ok(fixed.previewUrl);
  } finally {
    await ctx.close();
  }
});

test('跑步单帧失败：只标记失败帧，重试只重跑该帧', async () => {
  const rt = petAtlasRuntime({ failActions: ['running-right:A1'] });
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-slot-fail');
    const skinId = created.skin.id;
    await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    const failed = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/running-right:A1`, { cookie });
    assert.equal(failed.status, 200, JSON.stringify(failed.json));
    const failing = failed.json.draft.items.find((item: any) => item.key === 'running-right:A1');
    assert.equal(failing.status, 'failed');
    assert.ok(failing.problems?.some((text: string) => text.includes('A1')));
    assert.equal(rt.executeActions.filter((action) => action === 'running-right:A1').length, 2, '单帧内部自动重试 1 次');
    assert.equal(rt.executeActions.length, 3, '底图 + A1 两次，不牵连其他帧');

    const b1 = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/running-right:B1`, { cookie });
    assert.equal(b1.status, 200, JSON.stringify(b1.json));
    assert.equal(b1.json.draft.items.find((item: any) => item.key === 'running-right:B1').status, 'ready');
    assert.equal(b1.json.draft.items.find((item: any) => item.key === 'running-right:A1').status, 'failed');
    assert.equal(b1.json.draft.items.find((item: any) => item.key === 'running-right:A2').status, 'pending');

    rt.setFailActions([]);
    rt.executeActions.length = 0;
    rt.prompts.length = 0;
    const retried = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/running-right:A1`, { cookie });
    assert.equal(retried.status, 200, JSON.stringify(retried.json));
    assert.deepEqual(rt.executeActions, ['running-right:A1'], '手动重试只重跑失败的那一帧');
    assert.match(rt.prompts[0]!, /previous attempt was rejected/);
    const fixed = retried.json.draft.items.find((item: any) => item.key === 'running-right:A1');
    assert.equal(fixed.status, 'ready');
    assert.equal(fixed.problems, undefined);
    assert.ok(fixed.previewUrl);
    assert.equal(retried.json.draft.items.find((item: any) => item.key === 'running-right:B1').status, 'ready');
  } finally {
    await ctx.close();
  }
});

test('在途锁：同项并发请求合并扣费，生成期间删除与下一步被拒绝', async () => {
  const rt = petAtlasRuntime({ delayMs: 150 });
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-lock');
    const skinId = created.skin.id;
    const first = call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    const second = call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    await waitFor(async () => (rt.executeActions.length > 0 ? true : undefined));

    const remove = await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie });
    assert.equal(remove.status, 409);
    assert.match(remove.json.error, /正在生成|生成中|等它完成/);
    const finalize = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie });
    assert.equal(finalize.status, 409);
    assert.match(finalize.json.error, /完成|生成/);
    const during = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/draft`, { cookie });
    assert.equal(during.status, 200);
    assert.equal(during.json.draft.items[0].status, 'pending', '未落盘的项仍应显示等待中');

    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(b.status, 200, JSON.stringify(b.json));
    assert.equal(rt.executeActions.filter((action) => action === 'base').length, 1, '在途请求应合并为一次生图');
    const after = (await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { cookie })).json.skin;
    assert.ok(Math.abs((after.actualCostCny ?? 0) - 0.03) < 1e-6, '并发合并不能重复累计成本');
    assert.equal(after.draft.readyCount, 1);
  } finally {
    await ctx.close();
  }
});

test('下一步：缺项 409，齐全后合成成功并清理 work，下载 bundle 可用', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-final', '成品桌宠');
    const skinId = created.skin.id;
    await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    const missing = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie });
    assert.equal(missing.status, 409);
    assert.equal(missing.json.draft.allReady, false);
    assert.equal(missing.json.draft.readyCount, 1);
    assert.equal(rt.visionCalls, 0);

    const draft = await generateAllItems(ctx, cookie, skinId);
    assert.equal(draft.draft.allReady, true);
    const done = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const skin = done.json.skin;
    assert.equal(skin.status, 'succeeded');
    assert.equal(skin.displayName, '成品桌宠');
    assert.equal(skin.frameKeys.length, 72);
    assert.equal(skin.renderKind, 'atlas');
    assert.equal(skin.bundleUrl, `/api/pet/skins/${skinId}/bundle`);
    assert.equal(rt.visionCalls, 1);
    assert.ok(skin.actualCostCny > 0.27, '单项成本与视觉复核成本应累计');
    const workDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets', skinId, 'work');
    assert.equal(existsSync(workDir), false, '成功后应清理 work');
    assert.equal((await call(ctx.port, 'GET', '/api/pet/skins/' + skinId + '/bundle', { cookie })).status, 200);
    assert.equal((await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie })).status, 409);
    assert.equal((await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/draft`, { cookie })).status, 409);
  } finally {
    await ctx.close();
  }
});

test('视觉复核：点名失败退回弹窗标红且不自动重生成，手动重试失败行与 4 张单帧后下一步成功', async () => {
  const rt = petAtlasRuntime({ vision: 'fail-rows' });
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-qa');
    const skinId = created.skin.id;
    await generateAllItems(ctx, cookie, skinId);
    rt.executeActions.length = 0;
    const qaFailed = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie });
    assert.equal(qaFailed.status, 200, JSON.stringify(qaFailed.json));
    assert.equal(qaFailed.json.skin.status, 'preparing');
    assert.match(qaFailed.json.error ?? '', /视觉/);
    assert.deepEqual(rt.executeActions, [], '视觉复核失败不能自动重生成');
    assert.equal(rt.visionCalls, 1);
    const items = qaFailed.json.draft.items as any[];
    const statusOf = (key: string) => items.find((item) => item.key === key);
    assert.equal(statusOf('waving').status, 'failed');
    assert.ok(statusOf('waving').problems?.some((text: string) => text.includes('waving arm torn')));
    for (const name of ['A1', 'B1', 'A2', 'B2']) {
      const slot = statusOf(`running-right:${name}`);
      assert.equal(slot.status, 'failed');
      assert.ok(slot.problems?.some((text: string) => text.includes('running-left')));
    }
    assert.equal(statusOf('running-right'), undefined, '草稿列表里跑步项已拆成 4 个单帧');
    for (const action of ATLAS_GENERATED_ACTIONS) {
      if (action === 'waving' || action === 'running-right') continue;
      assert.equal(statusOf(action).status, 'ready', `${action} 不应被作废`);
    }
    assert.equal(qaFailed.json.draft.allReady, false);

    rt.setVision('ok');
    for (const key of ['waving', 'running-right:A1', 'running-right:B1', 'running-right:A2', 'running-right:B2']) {
      const res = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/${key}`, { cookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
    }
    assert.deepEqual(rt.executeActions, ['waving', 'running-right:A1', 'running-right:B1', 'running-right:A2', 'running-right:B2']);
    const done = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/finalize`, { cookie });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.skin.status, 'succeeded');
    assert.equal(done.json.skin.frameKeys.length, 72);
  } finally {
    await ctx.close();
  }
});

test('旧失败续跑：有 work 的 failed 经 draft 升级 preparing，无进度与已完成 409，旧 retry 已移除', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const petsDir = join(ctx.dir, 'users', String(ctx.aliceId), 'pets');
    createPetSkin(petsDir, {
      id: 'pet-legacy-a1b2c3',
      displayName: '旧进度',
      status: 'running',
      sourceRunId: 'run-legacy',
      setId: 'lookset-x',
      slot: 'shot-1',
      slotLabel: '旧造型',
    });
    saveAtlasBase(join(petSkinDir(petsDir, 'pet-legacy-a1b2c3'), 'work'), await sharp({
      create: { width: 32, height: 48, channels: 4, background: { r: 192, g: 80, b: 77, alpha: 1 } },
    }).png().toBuffer());
    failPetSkin(petsDir, 'pet-legacy-a1b2c3', '旧失败', { failedActions: ['waving'], retryable: true });
    const upgraded = await call(ctx.port, 'POST', '/api/pet/skins/pet-legacy-a1b2c3/draft', { cookie });
    assert.equal(upgraded.status, 200, JSON.stringify(upgraded.json));
    assert.equal(upgraded.json.skin.status, 'preparing');
    assert.equal(upgraded.json.skin.error, undefined);
    assert.equal(upgraded.json.skin.retryable, undefined);
    assert.equal(upgraded.json.draft.items[0].status, 'ready');
    assert.equal(upgraded.json.draft.readyCount, 1);
    const row = await call(ctx.port, 'POST', '/api/pet/skins/pet-legacy-a1b2c3/items/idle', { cookie });
    assert.equal(row.status, 200, JSON.stringify(row.json));
    assert.equal(row.json.draft.items.find((item: any) => item.key === 'idle').status, 'ready');

    createPetSkin(petsDir, {
      id: 'pet-legacy-null',
      displayName: '无进度',
      status: 'running',
      sourceRunId: 'run-legacy',
    });
    failPetSkin(petsDir, 'pet-legacy-null', '无进度失败');
    const noProgress = await call(ctx.port, 'POST', '/api/pet/skins/pet-legacy-null/draft', { cookie });
    assert.equal(noProgress.status, 409);
    assert.match(noProgress.json.error, /没有可重试/);

    createPetSkin(petsDir, {
      id: 'pet-legacy-done',
      displayName: '已完成',
      status: 'succeeded',
      sourceRunId: 'run-legacy',
    });
    const done = await call(ctx.port, 'POST', '/api/pet/skins/pet-legacy-done/draft', { cookie });
    assert.equal(done.status, 409);
    assert.match(done.json.error, /已经生成成功/);

    const oldRetry = await call(ctx.port, 'POST', '/api/pet/skins/pet-legacy-a1b2c3/retry', { cookie });
    assert.equal(oldRetry.status, 404);
  } finally {
    await ctx.close();
  }
});

test('鉴权与清理：Bearer 只读 preview，写入 403；无锁草稿可删，越权与未登录不可读', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const bobCookie = await login(ctx.port, 'bob', 'bob-password-1');
    const created = await seedDraft(ctx, cookie, 'run-draft-auth');
    const skinId = created.skin.id;
    const base = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/items/base`, { cookie });
    const previewUrl: string = base.json.draft.items[0].previewUrl;
    assert.equal((await call(ctx.port, 'GET', previewUrl)).status, 401);
    assert.equal((await call(ctx.port, 'GET', previewUrl, { cookie: bobCookie })).status, 404);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/items/base/preview`)).status, 401);

    const token = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie, body: { name: '桌宠' } });
    const bearer = { Authorization: `Bearer ${token.json.token}` };
    assert.equal((await call(ctx.port, 'GET', previewUrl, { headers: bearer })).status, 200);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/draft`, { headers: bearer })).status, 200);
    for (const [method, path] of [
      ['POST', `/api/pet/skins/${skinId}/draft`],
      ['POST', `/api/pet/skins/${skinId}/items/idle`],
      ['POST', `/api/pet/skins/${skinId}/finalize`],
    ] as const) {
      const res = await call(ctx.port, method, path, { headers: { ...bearer, 'X-FR-Client': 'web' } });
      assert.equal(res.status, 403, `${method} ${path}`);
    }

    const deleted = await call(ctx.port, 'DELETE', `/api/pet/skins/${skinId}`, { cookie });
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json.skins, []);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/draft`, { cookie })).status, 404);
  } finally {
    await ctx.close();
  }
});
