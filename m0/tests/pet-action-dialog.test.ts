import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { FakeDocument, FakeNode, findAll, findButton } from './pet-dom-stub.ts';

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待超时：${label}`);
}

function makeSkin(extra: Record<string, unknown> = {}) {
  return {
    id: 'pet-append-ui-1',
    displayName: '跳跳',
    status: 'succeeded',
    renderKind: 'atlas',
    actions: { waving: ['waving_0'] },
    appendableActions: ['dance', 'eat', 'sleep'],
    ...extra,
  };
}

interface ActionDialogApi {
  create: (deps: Record<string, unknown>) => {
    open: (skin: Record<string, unknown>) => void;
    close: () => void;
  };
  isActiveJob: (job: unknown) => boolean;
  progressText: (job: Record<string, unknown>) => string;
}

type FetchStub = (url: string, options?: Record<string, any>) => Promise<any>;

function loadActionDialog(apiFetch: FetchStub, extra: Record<string, unknown> = {}) {
  const doc = new FakeDocument();
  const sandbox: Record<string, unknown> = { document: doc, console, setTimeout, clearTimeout };
  vm.runInNewContext(readFileSync(join(ROOT, 'web', 'pet', 'atlas-preview.js'), 'utf8'), sandbox, {
    filename: 'web/pet/atlas-preview.js',
  });
  vm.runInNewContext(readFileSync(join(ROOT, 'web', 'pet', 'pet-action-dialog.js'), 'utf8'), sandbox, {
    filename: 'web/pet/pet-action-dialog.js',
  });
  const api = sandbox.FittingRoomPetActionDialog as ActionDialogApi;
  const appRoot = doc.createElement('div');
  appRoot.id = 'views';
  const script = doc.createElement('script');
  doc.body.append(appRoot, script);
  const trigger = doc.createElement('button');
  trigger.textContent = '打开';
  appRoot.append(trigger);
  trigger.focus();
  const el = (tag: string, className?: string | null, text?: string) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const finished: any[] = [];
  const closed: any[] = [];
  const updates: any[] = [];
  let seq = 0;
  const dialog = api.create({
    el,
    apiFetch,
    minPollMs: 1,
    pollMs: 1,
    newRequestId: () => `req-test-${(seq += 1)}`,
    onFinished: (skin: unknown) => finished.push(skin),
    onClosed: (id: unknown) => closed.push(id),
    onUpdate: (data: unknown) => updates.push(data),
    ...extra,
  });
  return { doc, api, dialog, finished, closed, updates, trigger };
}

test('追加动作弹窗：勾选动作+补充方向提交，按 pollAfterMs 轮询到成功回调并关闭', async () => {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  let polls = 0;
  const newSkin = makeSkin({
    appendableActions: ['eat', 'sleep'],
    actions: { waving: ['waving_0'], dance: ['dance_0'] },
  });
  const apiFetch: FetchStub = (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ url, method, body: options.body ? JSON.parse(options.body) : undefined });
    if (method === 'POST' && url === '/api/pet/skins/pet-append-ui-1/actions') {
      return jsonResponse(
        {
          jobId: 'pact-1',
          skinId: 'pet-append-ui-1',
          actions: ['dance'],
          requestId: 'req-test-1',
          status: 'queued',
          pollAfterMs: 1,
          progress: { done: 0, total: 1 },
          message: '已排队，等待生成新动作',
        },
        202,
      );
    }
    if (method === 'GET' && url === '/api/pet/skins/pet-append-ui-1/action-jobs/pact-1') {
      polls += 1;
      if (polls === 1) {
        return jsonResponse({
          jobId: 'pact-1',
          status: 'running',
          progress: { done: 0, total: 1, current: 'dance' },
          message: '正在生成「跳舞」（1/1）…',
        });
      }
      return jsonResponse({
        jobId: 'pact-1',
        status: 'succeeded',
        progress: { done: 1, total: 1 },
        skin: newSkin,
        message: '新动作已生成并写入皮肤',
      });
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  const ctx = loadActionDialog(apiFetch);
  assert.equal(
    ctx.api.progressText({ message: '正在生成…', progress: { done: 1, total: 2, current: 'eat' } }),
    '正在生成… · 已完成 1 / 2 · 当前：干饭',
  );
  assert.equal(ctx.api.isActiveJob({ status: 'succeeded' }), false);
  assert.equal(ctx.api.isActiveJob({ status: 'running' }), true);

  ctx.dialog.open(makeSkin());
  const boxes = findAll(ctx.doc.body, (node) => node.tagName === 'INPUT');
  assert.equal(boxes.length, 3);
  const labels = findAll(ctx.doc.body, (node) => node.className === 'pet-action-dialog-option-label');
  assert.deepEqual(
    labels.map((node) => node.textContent),
    ['跳舞', '干饭', '打盹'],
  );
  const submit = findButton(ctx.doc.body, '开始生成')!;
  assert.ok(submit, '应有开始生成按钮');
  assert.equal(submit.disabled, true, '未勾选动作时不能提交');
  boxes[0]!.checked = true;
  boxes[0]!.dispatch('change');
  assert.equal(submit.disabled, false);
  const promptEl = findAll(ctx.doc.body, (node) => node.tagName === 'TEXTAREA')[0]!;
  promptEl.value = '动作幅度小一点';
  submit.dispatch('click');

  await waitUntil(() => ctx.finished.length === 1, '追加动作完成回调');
  const post = calls.find((item) => item.method === 'POST');
  assert.ok(post, '应发 POST /actions');
  assert.equal(post!.url, '/api/pet/skins/pet-append-ui-1/actions');
  assert.deepEqual(post!.body.actions, ['dance']);
  assert.equal(post!.body.prompt, '动作幅度小一点');
  assert.equal(post!.body.requestId, 'req-test-1');
  assert.equal(ctx.finished[0], newSkin);
  assert.equal(polls, 2);
  assert.equal(
    ctx.doc.body.children.some((child) => child.className.includes('pet-action-dialog')),
    false,
    '成功后弹窗应关闭',
  );
  assert.deepEqual(ctx.closed, [], '成功后自动关闭不触发 onClosed');
});

test('追加动作弹窗：皮肤带在途 actionJob 时直接续看进度，不重复提交', async () => {
  const calls: string[] = [];
  const newSkin = makeSkin({ appendableActions: ['eat', 'sleep'] });
  const apiFetch: FetchStub = (url, options = {}) => {
    calls.push(`${options.method || 'GET'} ${url}`);
    if (url === '/api/pet/skins/pet-append-ui-1/action-jobs/pact-9') {
      return jsonResponse({ jobId: 'pact-9', status: 'succeeded', progress: { done: 1, total: 1 }, skin: newSkin });
    }
    throw new Error(`unexpected ${url}`);
  };
  const ctx = loadActionDialog(apiFetch);
  ctx.dialog.open(
    makeSkin({
      appendableActions: ['eat'],
      actionJob: {
        jobId: 'pact-9',
        actions: ['eat'],
        status: 'running',
        progress: { done: 0, total: 1 },
        message: '正在生成「干饭」（1/1）…',
      },
    }),
  );
  const submit = findAll(ctx.doc.body, (node) => node.className.includes('pet-action-dialog-submit'))[0]!;
  assert.equal(submit.disabled, true);
  assert.equal(submit.textContent, '生成中…');
  const boxes = findAll(ctx.doc.body, (node) => node.tagName === 'INPUT');
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0]!.checked, true, '续看时勾选在途任务的动作');
  await waitUntil(() => ctx.finished.length === 1, '续看完成回调');
  assert.deepEqual(calls, ['GET /api/pet/skins/pet-append-ui-1/action-jobs/pact-9']);
  assert.equal(ctx.finished[0], newSkin);
});

test('追加动作弹窗：任务失败显示原因，重试换新 requestId 重新提交', async () => {
  const posts: any[] = [];
  let jobSeq = 0;
  const newSkin = makeSkin({ appendableActions: ['eat', 'sleep'] });
  const apiFetch: FetchStub = (url, options = {}) => {
    const method = options.method || 'GET';
    if (method === 'POST') {
      posts.push(JSON.parse(options.body));
      jobSeq += 1;
      return jsonResponse(
        {
          jobId: `pact-${jobSeq}`,
          status: 'queued',
          pollAfterMs: 1,
          progress: { done: 0, total: 1 },
          message: '已排队，等待生成新动作',
        },
        202,
      );
    }
    if (jobSeq === 1) {
      return jsonResponse({
        jobId: 'pact-1',
        status: 'failed',
        progress: { done: 0, total: 1 },
        error: '动作 dance 质检不通过：cell 2 有问题',
        message: '新动作生成失败，原皮肤保持不变',
      });
    }
    return jsonResponse({ jobId: 'pact-2', status: 'succeeded', progress: { done: 1, total: 1 }, skin: newSkin });
  };
  const ctx = loadActionDialog(apiFetch);
  ctx.dialog.open(makeSkin());
  const boxes = findAll(ctx.doc.body, (node) => node.tagName === 'INPUT');
  boxes[0]!.checked = true;
  boxes[0]!.dispatch('change');
  findButton(ctx.doc.body, '开始生成')!.dispatch('click');

  await waitUntil(() => findButton(ctx.doc.body, '重试') !== undefined, '失败后出现重试按钮');
  const errorEl = findAll(ctx.doc.body, (node) => node.className.includes('pet-action-dialog-error'))[0]!;
  assert.match(errorEl.textContent, /质检不通过/);
  findButton(ctx.doc.body, '重试')!.dispatch('click');
  await waitUntil(() => ctx.finished.length === 1, '重试完成回调');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].requestId, 'req-test-1');
  assert.equal(posts[1].requestId, 'req-test-2');
  assert.deepEqual(posts[1].actions, ['dance']);
});

test('追加动作弹窗：409 在途冲突显示服务端原因并刷新列表', async () => {
  const apiFetch: FetchStub = (_url, options = {}) => {
    if ((options.method || 'GET') === 'POST') {
      return jsonResponse({ error: '这个桌宠皮肤正在生成动作，等它完成后再试' }, 409);
    }
    throw new Error('冲突后不应轮询');
  };
  const ctx = loadActionDialog(apiFetch);
  ctx.dialog.open(makeSkin());
  const boxes = findAll(ctx.doc.body, (node) => node.tagName === 'INPUT');
  boxes[1]!.checked = true;
  boxes[1]!.dispatch('change');
  findButton(ctx.doc.body, '开始生成')!.dispatch('click');
  await waitUntil(() => ctx.updates.length === 1, '409 后刷新列表');
  const errorEl = findAll(ctx.doc.body, (node) => node.className.includes('pet-action-dialog-error'))[0]!;
  assert.match(errorEl.textContent, /正在生成动作/);
  assert.equal(ctx.updates.length, 1);
  assert.equal(Object.keys(ctx.updates[0]).length, 0, '409 时以空数据通知调用方刷新列表');
  const submit = findButton(ctx.doc.body, '开始生成')!;
  assert.equal(submit.disabled, false, '冲突后可重新提交');
});

test('追加动作弹窗：关闭后停止轮询并通知 onClosed', async () => {
  let polls = 0;
  const apiFetch: FetchStub = (_url, options = {}) => {
    if ((options.method || 'GET') === 'POST') {
      return jsonResponse(
        {
          jobId: 'pact-7',
          status: 'queued',
          pollAfterMs: 10,
          progress: { done: 0, total: 1 },
          message: '已排队，等待生成新动作',
        },
        202,
      );
    }
    polls += 1;
    return jsonResponse({
      jobId: 'pact-7',
      status: 'running',
      progress: { done: 0, total: 1, current: 'dance' },
      message: '正在生成「跳舞」（1/1）…',
    });
  };
  const ctx = loadActionDialog(apiFetch, { minPollMs: 10, pollMs: 10 });
  ctx.dialog.open(makeSkin());
  const boxes = findAll(ctx.doc.body, (node) => node.tagName === 'INPUT');
  boxes[0]!.checked = true;
  boxes[0]!.dispatch('change');
  findButton(ctx.doc.body, '开始生成')!.dispatch('click');

  await waitUntil(() => polls >= 2, '至少轮询两次');
  const progressEl = findAll(ctx.doc.body, (node) => node.className.includes('pet-action-dialog-progress'))[0]!;
  assert.match(progressEl.textContent, /正在生成「跳舞」/);
  findButton(ctx.doc.body, '关闭')!.dispatch('click');
  assert.deepEqual(ctx.closed, ['pet-append-ui-1']);
  const seen = polls;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(polls, seen, '关闭后不再轮询');
});