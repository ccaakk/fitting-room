import assert from 'node:assert/strict';
import test from 'node:test';
import { ATLAS_DRAFT_ITEMS } from '../src/pet/atlas/draft.ts';
import {
  ATLAS_APPEND_ACTIONS,
  PET_ATLAS_ACTIONS,
  petAtlasTracks,
} from '../src/pet/atlas/layout.ts';
import type { PetAtlasRenderDescriptor } from '../src/pet/atlas/types.ts';
import { appendableActionNames } from '../src/pet/presenter.ts';
import type { PetSkinRecord } from '../src/pet/skins.ts';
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

function atlasRender(actions = PET_ATLAS_ACTIONS): PetAtlasRenderDescriptor {
  return {
    kind: 'atlas',
    version: 1,
    manifest: 'atlas.json',
    atlas: 'spritesheet.webp',
    files: ['atlas.json', 'spritesheet.webp'],
    actions: actions.map((action) => action.name),
    tracks: petAtlasTracks(actions),
  };
}

function atlasRecord(overrides: Partial<PetSkinRecord> = {}): PetSkinRecord {
  return {
    id: 'pet-append-0',
    displayName: '测试桌宠',
    status: 'succeeded',
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    sourceRunId: 'run-1',
    frameKeys: [],
    idleCycle: [],
    actions: { waving: ['waving_0'] },
    actionStepsMs: {},
    renderKind: 'atlas',
    render: atlasRender(),
    ...overrides,
  };
}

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
    body: { setId, slot: 'shot-1', render: 'atlas', displayName: '追加动作桌宠' },
  });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const skinId: string = started.json.skin.id;
  const done = await runDraftAll(ctx, cookie, skinId);
  assert.equal(done.status, 'succeeded', JSON.stringify(done));
  return skinId;
}

async function waitJobDone(ctx: Hosted, cookie: string, skinId: string, jobId: string) {
  return waitFor(async () => {
    const res = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}/action-jobs/${jobId}`, { cookie });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.status === 'succeeded' || res.json.status === 'failed' ? res.json : undefined;
  });
}

async function listSkin(ctx: Hosted, cookie: string, skinId: string): Promise<Record<string, any>> {
  const res = await call(ctx.port, 'GET', '/api/pet/skins', { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const skin = (res.json.skins as Array<Record<string, any>>).find((item) => item.id === skinId);
  assert.ok(skin, `列表应包含皮肤 ${skinId}`);
  return skin;
}

test('可追加动作：过滤已生成项、按图集剩余行容量截断、只看成品图集皮肤', () => {
  assert.deepEqual(appendableActionNames(atlasRecord()), ['dance', 'eat', 'sleep']);
  assert.deepEqual(
    appendableActionNames(atlasRecord({ actions: { waving: ['waving_0'], dance: ['dance_0'] } })),
    ['eat', 'sleep'],
  );
  assert.deepEqual(
    appendableActionNames(
      atlasRecord({ actions: { dance: ['dance_0'], eat: ['eat_0'], sleep: ['sleep_0'] } }),
    ),
    [],
  );
  // 已用到 row 10：只剩 1 行容量，只给第一个可追加动作。
  const twoAppended = atlasRender([...PET_ATLAS_ACTIONS, ATLAS_APPEND_ACTIONS[0]!, ATLAS_APPEND_ACTIONS[1]!]);
  assert.deepEqual(
    appendableActionNames(atlasRecord({ render: twoAppended, actions: { dance: ['dance_0'], eat: ['eat_0'] } })),
    ['sleep'],
  );
  assert.deepEqual(appendableActionNames(atlasRecord({ status: 'failed' })), []);
  assert.deepEqual(
    appendableActionNames(atlasRecord({ renderKind: 'action-sheet', render: undefined })),
    [],
  );
});

test('皮肤列表/详情：在途追加动作带 actionJob 与 appendableActions，完成后自动更新', async () => {
  const rt = petAtlasRuntime('ok');
  const ctx = await startHosted({ ...ootdDeps(), atlasRuntime: rt.runtime });
  try {
    const cookie = await login(ctx.port, 'alice', 'alice-password-1');
    const skinId = await createFinalizedSkin(ctx, cookie, 'run-action-ui');

    const fresh = await listSkin(ctx, cookie, skinId);
    assert.ok(fresh, '列表应包含新生成的皮肤');
    assert.deepEqual(fresh.appendableActions, ['dance', 'eat', 'sleep']);
    assert.equal(fresh.actionJob, undefined);

    rt.setDelayMs(60);
    const started = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-ui-1', actions: ['dance'] },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const jobId: string = started.json.jobId;

    // 在途期间：列表与详情都带轻量 actionJob（不含 skin 大字段），可追加项还没变。
    const inFlight = await listSkin(ctx, cookie, skinId);
    assert.equal(inFlight.actionJob.jobId, jobId);
    assert.deepEqual(inFlight.actionJob.actions, ['dance']);
    assert.ok(['queued', 'running'].includes(inFlight.actionJob.status));
    assert.equal(inFlight.actionJob.progress.total, 1);
    assert.equal(inFlight.actionJob.skin, undefined);
    assert.deepEqual(inFlight.appendableActions, ['dance', 'eat', 'sleep']);
    const detail = await call(ctx.port, 'GET', `/api/pet/skins/${skinId}`, { cookie });
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.skin.actionJob.jobId, jobId);

    const doneJob = await waitJobDone(ctx, cookie, skinId, jobId);
    assert.equal(doneJob.status, 'succeeded', JSON.stringify(doneJob));
    // 任务完成快照里的 skin 走 petSkinPayload，不带过期 actionJob。
    assert.equal(doneJob.skin.actionJob, undefined);

    const afterDance = await listSkin(ctx, cookie, skinId);
    assert.equal(afterDance.actionJob, undefined);
    assert.equal(afterDance.render.tracks.dance.row, 9);
    assert.equal(afterDance.actions.dance.length, 8);
    assert.deepEqual(afterDance.appendableActions, ['eat', 'sleep']);

    rt.setDelayMs(0);
    const second = await call(ctx.port, 'POST', `/api/pet/skins/${skinId}/actions`, {
      cookie,
      body: { requestId: 'req-ui-2', actions: ['eat', 'sleep'] },
    });
    assert.equal(second.status, 202, JSON.stringify(second.json));
    const secondDone = await waitJobDone(ctx, cookie, skinId, second.json.jobId);
    assert.equal(secondDone.status, 'succeeded', JSON.stringify(secondDone));
    const allDone = await listSkin(ctx, cookie, skinId);
    assert.equal(allDone.actionJob, undefined);
    assert.equal(allDone.appendableActions, undefined);
    assert.equal(allDone.render.actions.length, 12);
  } finally {
    await ctx.close();
  }
});