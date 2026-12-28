import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { ATLAS_GENERATED_ACTIONS } from '../src/pet/atlas/layout.ts';

const ALL_KEYS = ['base', ...ATLAS_GENERATED_ACTIONS];
const SKIN_ID = 'pet-dialog-a1b2c3';

class FakeNode {
  tagName: string;
  className = '';
  private textValue = '';
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  listeners: Record<string, Array<(event: any) => void>> = {};
  disabled = false;
  hidden = false;
  src = '';
  alt = '';
  type = '';
  title = '';
  id = '';
  readonly doc: FakeDocument;

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
  }

  get textContent() {
    return this.textValue;
  }

  set textContent(value: string) {
    this.textValue = String(value);
    this.children = [];
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...names: string[]) => {
        const next = new Set(tokens());
        for (const name of names) next.add(name);
        this.className = [...next].join(' ');
      },
      remove: (...names: string[]) => {
        const drop = new Set(names);
        this.className = tokens().filter((name) => !drop.has(name)).join(' ');
      },
      toggle: (name: string, force?: boolean) => {
        const has = tokens().includes(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want) this.classList.add(name);
        else this.classList.remove(name);
        return want;
      },
      contains: (name: string) => tokens().includes(name),
    };
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attrs.delete(name);
  }

  hasAttribute(name: string) {
    return this.attrs.has(name);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== listener);
  }

  dispatch(type: string, init: Record<string, unknown> = {}) {
    const event: any = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {},
      ...init,
    };
    for (const listener of [...(this.listeners[type] ?? [])]) listener(event);
    return event;
  }

  focus() {
    this.doc.activeElement = this;
    this.doc.focused.push(this);
  }

  contains(node: FakeNode): boolean {
    if (node === this) return true;
    return this.children.some((child: FakeNode): boolean => child.contains(node));
  }
}

class FakeDocument {
  body: FakeNode;
  documentElement: FakeNode;
  activeElement: FakeNode | null = null;
  focused: FakeNode[] = [];
  listeners: Record<string, Array<(event: any) => void>> = {};

  constructor() {
    this.body = new FakeNode('body', this);
    this.documentElement = new FakeNode('html', this);
  }

  createElement(tag: string) {
    return new FakeNode(tag, this);
  }

  addEventListener(type: string, listener: (event: any) => void) {
    (this.listeners[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== listener);
  }

  keydown(key: string, init: Record<string, unknown> = {}) {
    const event: any = {
      type: 'keydown',
      key,
      shiftKey: false,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      stopPropagation() {},
      ...init,
    };
    for (const listener of [...(this.listeners.keydown ?? [])]) listener(event);
    return event;
  }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.children) findAll(child, predicate, out);
  return out;
}

function hasClass(node: FakeNode, name: string): boolean {
  return node.className.split(/\s+/).includes(name);
}

function allText(node: FakeNode): string {
  return [node.textContent, ...node.children.map(allText)].join(' ');
}

function findButton(root: FakeNode, label: string): FakeNode | undefined {
  return findAll(root, (node) => node.tagName === 'BUTTON' && node.textContent === label)[0];
}

function item(key: string, status: string, extra: Record<string, unknown> = {}) {
  return { key, status, ...extra };
}

function makeDraft(statuses: Record<string, string>, extras: Record<string, Record<string, unknown>> = {}) {
  const items = ALL_KEYS.map((key) => item(key, statuses[key] ?? 'pending', extras[key] ?? {}));
  const readyCount = items.filter((entry) => entry.status === 'ready').length;
  return {
    items,
    mirrored: [{ key: 'running-left', mirrorOf: 'running-right' }],
    readyCount,
    totalCount: 9,
    allReady: readyCount === 9,
  };
}

function makeSkin(id = SKIN_ID, displayName = '弹窗桌宠', extra: Record<string, unknown> = {}) {
  return { id, displayName, status: 'preparing', createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z', ...extra };
}

function draftResponse(draft: ReturnType<typeof makeDraft>, skin = makeSkin(), extra: Record<string, unknown> = {}) {
  return {
    skin: { ...skin, draft: { readyCount: draft.readyCount, totalCount: draft.totalCount, allReady: draft.allReady } },
    draft,
    budget: { reservedCny: 1 },
    atlasPlan: { available: true },
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 80; index += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`等待超时：${label}`);
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function loadDialog() {
  const doc = new FakeDocument();
  const sandbox: Record<string, unknown> = {
    document: doc,
    console,
    setTimeout,
    clearTimeout,
  };
  const runnerCode = readFileSync(join(ROOT, 'web', 'pet', 'pet-draft-runner.js'), 'utf8');
  vm.runInNewContext(runnerCode, sandbox, { filename: 'web/pet/pet-draft-runner.js' });
  const dialogCode = readFileSync(join(ROOT, 'web', 'pet', 'pet-atlas-dialog.js'), 'utf8');
  vm.runInNewContext(dialogCode, sandbox, { filename: 'web/pet/pet-atlas-dialog.js' });
  const api = sandbox.FittingRoomPetAtlasDialog as {
    create: (deps: Record<string, unknown>) => {
      open: (skin: Record<string, unknown>) => Promise<void>;
      close: () => void;
    };
  };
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
  const updates: any[] = [];
  const finished: any[] = [];
  return { doc, sandbox, api, appRoot, script, trigger, el, updates, finished };
}

test('图集弹窗：渲染九项与镜像说明，底图就绪后自动跑动作行，九项齐全才启用下一步', async () => {
  const ctx = loadDialog();
  const statuses: Record<string, string> = { base: 'ready' };
  const extras: Record<string, Record<string, unknown>> = { base: { previewUrl: '/preview/base' } };
  const posted: string[] = [];
  const pendingPosts: Array<{ key: string; gate: ReturnType<typeof deferred<any>> }> = [];
  const apiFetch = (url: string, options: { method?: string } = {}) => {
    const method = options.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/draft')) {
      return jsonResponse(draftResponse(makeDraft(statuses, extras)));
    }
    const match = /\/items\/([^/]+)$/.exec(url);
    if (method === 'POST' && match) {
      const key = decodeURIComponent(match[1]!);
      posted.push(key);
      statuses[key] = 'ready';
      extras[key] = { previewUrl: `/preview/${key}` };
      const gate = deferred<any>();
      pendingPosts.push({ key, gate });
      return gate.promise;
    }
    throw new Error(`未预期的请求：${method} ${url}`);
  };
  const dialog = ctx.api.create({
    el: ctx.el,
    apiFetch,
    onUpdate: (data: any) => ctx.updates.push(data),
    onFinished: (skin: any) => ctx.finished.push(skin),
  });
  await dialog.open(makeSkin());
  const dialogRoot = findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog'))[0]!;
  assert.ok(dialogRoot);
  const roleNode = findAll(dialogRoot, (node) => node.getAttribute('role') === 'dialog')[0];
  assert.ok(roleNode, '弹窗应有 role=dialog');
  assert.equal(roleNode.getAttribute('aria-modal'), 'true');
  assert.ok(roleNode.getAttribute('aria-labelledby'));
  const rows = findAll(dialogRoot, (node) => hasClass(node, 'pet-atlas-dialog-item'));
  assert.equal(rows.length, 9);
  const text = allText(dialogRoot);
  assert.match(text, /标准底图/);
  assert.match(text, /待机/);
  assert.match(text, /向右跑/);
  assert.match(text, /向左跑.*由向右跑.*自动镜像生成/);
  assert.equal(posted.length, 3, '底图就绪后自动并发启动 3 个动作行');
  const next = findButton(dialogRoot, '下一步：生成桌宠')!;
  assert.equal(next.disabled, true, '九项未齐前下一步禁用');
  assert.ok(findAll(dialogRoot, (node) => node.tagName === 'IMG' && node.src === '/preview/base').length >= 0);

  let guard = 0;
  while (next.disabled && guard < 20) {
    guard += 1;
    const entry = pendingPosts.shift();
    assert.ok(entry, '应有待完成的单项请求');
    entry.gate.resolve(jsonResponse(draftResponse(makeDraft(statuses, extras))));
    await flush();
  }
  assert.equal(next.disabled, false, '九项全部完成后下一步应启用');
  assert.equal(posted.length, 8);
  assert.deepEqual([...posted].sort(), [...ATLAS_GENERATED_ACTIONS].sort());
  assert.equal(ctx.updates.length > 0, true);
  const finalText = allText(dialogRoot);
  assert.match(finalText, /已完成 9 \/ 9/);
  assert.ok(findAll(dialogRoot, (node) => node.tagName === 'IMG' && node.src === '/preview/waving').length >= 1);
});

test('图集弹窗：失败行显示原因与重试按钮，点击重试只重跑该行', async () => {
  const ctx = loadDialog();
  const statuses: Record<string, string> = { base: 'ready', idle: 'ready', waving: 'failed' };
  for (const action of ATLAS_GENERATED_ACTIONS) statuses[action] ??= 'ready';
  const extras: Record<string, Record<string, unknown>> = {
    waving: { problems: ['waving arm torn'] },
  };
  const posted: string[] = [];
  const apiFetch = (url: string, options: { method?: string } = {}) => {
    const method = options.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/draft')) {
      return jsonResponse(draftResponse(makeDraft(statuses, extras)));
    }
    if (method === 'POST' && url.endsWith('/items/waving')) {
      posted.push('waving');
      statuses.waving = 'ready';
      delete extras.waving;
      extras.waving = { previewUrl: '/preview/waving' };
      return jsonResponse(draftResponse(makeDraft(statuses, extras)));
    }
    throw new Error(`未预期的请求：${method} ${url}`);
  };
  const dialog = ctx.api.create({ el: ctx.el, apiFetch, onUpdate: () => {} });
  await dialog.open(makeSkin());
  const dialogRoot = findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog'))[0]!;
  await flush();
  assert.equal(posted.length, 0, '已有失败原因的项不应自动重跑');
  assert.match(allText(dialogRoot), /waving arm torn/);
  const failedRow = findAll(dialogRoot, (node) => hasClass(node, 'is-failed') && hasClass(node, 'pet-atlas-dialog-item'))[0];
  assert.ok(failedRow, '失败项应标红');
  const next = findButton(dialogRoot, '下一步：生成桌宠')!;
  assert.equal(next.disabled, true);
  const retry = findButton(dialogRoot, '重试')!;
  assert.ok(retry, '失败项应有重试按钮');
  retry.dispatch('click');
  await waitUntil(() => !next.disabled, '重试后下一步启用');
  assert.deepEqual(posted, ['waving']);
  assert.equal(findButton(dialogRoot, '重试'), undefined);
  assert.match(allText(dialogRoot), /已完成 9 \/ 9/);
});

test('图集弹窗：下一步视觉复核失败退回标红且不自动重跑，手动重试后再次下一步成功关闭', async () => {
  const ctx = loadDialog();
  const statuses: Record<string, string> = {};
  for (const key of ALL_KEYS) statuses[key] = 'ready';
  const extras: Record<string, Record<string, unknown>> = {};
  for (const key of ALL_KEYS) extras[key] = { previewUrl: `/preview/${key}` };
  const postedItems: string[] = [];
  let finalizeCalls = 0;
  const firstFinalize = deferred<ReturnType<typeof jsonResponse>>();
  const apiFetch = (url: string, options: { method?: string } = {}) => {
    const method = options.method ?? 'GET';
    if (method === 'GET' && url.endsWith('/draft')) {
      return jsonResponse(draftResponse(makeDraft(statuses, extras)));
    }
    if (method === 'POST' && url.endsWith('/finalize')) {
      finalizeCalls += 1;
      if (finalizeCalls === 1) return firstFinalize.promise;
      const doneSkin = makeSkin(SKIN_ID, '弹窗桌宠', {
        status: 'succeeded',
        frameKeys: ['idle_0'],
        bundleUrl: `/api/pet/skins/${SKIN_ID}/bundle`,
      });
      return jsonResponse({ skin: doneSkin, budget: { reservedCny: 0 }, atlasPlan: { available: true } });
    }
    const match = /\/items\/([^/]+)$/.exec(url);
    if (method === 'POST' && match) {
      const key = decodeURIComponent(match[1]!);
      postedItems.push(key);
      statuses[key] = 'ready';
      delete extras[key];
      extras[key] = { previewUrl: `/preview/${key}` };
      return jsonResponse(draftResponse(makeDraft(statuses, extras)));
    }
    throw new Error(`未预期的请求：${method} ${url}`);
  };
  const dialog = ctx.api.create({
    el: ctx.el,
    apiFetch,
    onUpdate: (data: any) => ctx.updates.push(data),
    onFinished: (skin: any) => ctx.finished.push(skin),
  });
  await dialog.open(makeSkin());
  const dialogRoot = findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog'))[0]!;
  const next = findButton(dialogRoot, '下一步：生成桌宠')!;
  assert.equal(next.disabled, false);
  next.dispatch('click');
  await flush();
  assert.equal(finalizeCalls, 1);
  assert.equal(next.disabled, true, '合成期间下一步禁用');
  assert.match(allText(dialogRoot), /正在合成并做视觉复核/);
  const closeBtn = findButton(dialogRoot, '关闭')!;
  assert.equal(closeBtn.disabled, false, '合成期间允许关闭');

  const qaDraft = makeDraft(
    { ...statuses, waving: 'failed', 'running-right': 'failed' },
    { waving: { problems: ['waving arm torn'] }, 'running-right': { problems: ['running-left faces wrong way'] } },
  );
  firstFinalize.resolve(jsonResponse(
    draftResponse(qaDraft, makeSkin(), { error: '图集视觉复核未通过：waving arm torn；running-left faces wrong way', failedItems: ['waving', 'running-right'] }),
  ));
  await flush();
  assert.equal(postedItems.length, 0, '视觉复核失败后不能自动重跑动作行');
  const text = allText(dialogRoot);
  assert.match(text, /视觉复核未通过/);
  assert.match(text, /waving arm torn/);
  assert.match(text, /running-left faces wrong way/);
  assert.equal(next.disabled, true);
  assert.equal(findAll(dialogRoot, (node) => node.tagName === 'BUTTON' && node.textContent === '重试').length, 2);

  for (let guard = 0; guard < 10; guard += 1) {
    const retry = findButton(dialogRoot, '重试');
    if (!retry) break;
    retry.dispatch('click');
    await flush();
  }
  await waitUntil(() => !next.disabled, '两行重试后下一步启用');
  assert.deepEqual([...postedItems].sort(), ['running-right', 'waving']);
  next.dispatch('click');
  await waitUntil(() => ctx.finished.length === 1, '第二次下一步完成');
  assert.equal(finalizeCalls, 2);
  assert.equal(ctx.finished[0].status, 'succeeded');
  assert.equal(ctx.updates.some((data) => data.skin && data.skin.status === 'succeeded'), true);
  assert.equal(findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog')).length, 0, '成功后应关闭弹窗');
  assert.equal(ctx.trigger, ctx.doc.activeElement, '关闭后焦点应归还触发按钮');
  assert.equal(ctx.appRoot.hasAttribute('inert'), false);
  assert.equal(ctx.doc.documentElement.classList.contains('overlay-open'), false);
});

test('图集弹窗：关闭按钮/遮罩/Esc 均关闭并恢复背景，旧会话响应不污染新弹窗', async () => {
  const ctx = loadDialog();
  const gates: Array<ReturnType<typeof deferred<any>>> = [];
  const apiFetch = (url: string) => {
    const gate = deferred<any>();
    gates.push(gate);
    return gate.promise;
  };
  const dialog = ctx.api.create({ el: ctx.el, apiFetch, onUpdate: () => {} });
  const skinA = makeSkin('pet-a-a1b2c3', '旧会话皮肤');
  const openingA = dialog.open(skinA);
  await flush();
  const overlay = findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog'))[0]!;
  assert.ok(overlay);
  assert.equal(overlay.parentNode, ctx.doc.body);
  assert.equal(ctx.appRoot.hasAttribute('inert'), true, '打开时背景应设 inert');
  assert.equal(ctx.script.hasAttribute('inert'), false, 'script 不设 inert');
  assert.equal(ctx.doc.documentElement.classList.contains('overlay-open'), true);

  const closeBtn = findButton(overlay, '关闭')!;
  closeBtn.dispatch('click');
  assert.equal(findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog')).length, 0);
  assert.equal(ctx.appRoot.hasAttribute('inert'), false);
  assert.equal(ctx.trigger, ctx.doc.activeElement, '关闭按钮关闭后归还焦点');

  // 打开 B（立即加载），随后 A 的旧响应才回来，不应覆盖 B。
  const statusesB: Record<string, string> = {};
  for (const key of ALL_KEYS) statusesB[key] = 'ready';
  const apiFetchB = (url: string) => {
    if (url.includes('pet-b-b2c3d4')) {
      return jsonResponse(draftResponse(makeDraft(statusesB), makeSkin('pet-b-b2c3d4', '新弹窗皮肤')));
    }
    const gate = deferred<any>();
    gates.push(gate);
    return gate.promise;
  };
  const dialogB = ctx.api.create({ el: ctx.el, apiFetch: apiFetchB, onUpdate: () => {} });
  const skinB = makeSkin('pet-b-b2c3d4', '新弹窗皮肤');
  await dialogB.open(skinB);
  gates[0]!.resolve(jsonResponse(draftResponse(makeDraft({}), makeSkin('pet-a-a1b2c3', '旧会话皮肤'))));
  await openingA;
  await flush();
  const overlayB = findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog'))[0]!;
  assert.match(allText(overlayB), /新弹窗皮肤/);
  assert.equal(allText(overlayB).includes('旧会话皮肤'), false);

  // 点遮罩关闭。
  overlayB.dispatch('click', { target: overlayB });
  assert.equal(findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog')).length, 0);
  // Esc 关闭。
  await dialogB.open(skinB);
  ctx.doc.keydown('Escape');
  assert.equal(findAll(ctx.doc.body, (node) => hasClass(node, 'pet-atlas-dialog')).length, 0);
  assert.equal(ctx.trigger, ctx.doc.activeElement);
});
