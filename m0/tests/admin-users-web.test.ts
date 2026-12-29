import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';

type Listener = (event: { preventDefault(): void }) => unknown;

class FakeNode {
  tagName: string;
  className: string;
  hidden = false;
  type = '';
  disabled = false;
  value = '';
  children: FakeNode[] = [];
  listeners = new Map<string, Listener[]>();
  private text = '';

  constructor(tag: string, className = '', text = '') {
    this.tagName = tag;
    this.className = className;
    this.text = text;
  }

  get textContent(): string {
    return this.text;
  }

  set textContent(value: string) {
    this.text = value;
    if (value === '') this.children = [];
  }

  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: { preventDefault(): void } = { preventDefault() {} }): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

const USERS = [
  {
    id: 1, username: 'admin', isAdmin: true, canUsePet: true, petAccessGranted: false,
    disabled: false, mustChangePassword: false, monthlyCapCny: null, monthlySpendCny: 0, totalSpendCny: 0,
  },
  {
    id: 2, username: 'alice', isAdmin: false, canUsePet: false, petAccessGranted: false,
    disabled: false, mustChangePassword: false, monthlyCapCny: null, monthlySpendCny: 0, totalSpendCny: 0,
  },
  {
    id: 3, username: 'bob', isAdmin: false, canUsePet: true, petAccessGranted: true,
    disabled: false, mustChangePassword: false, monthlyCapCny: null, monthlySpendCny: 0, totalSpendCny: 0,
  },
];

interface ApiCall {
  path: string;
  method: string;
  body: unknown;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setup() {
  const nodes: Record<string, FakeNode> = {
    'admin-modal': new FakeNode('div'),
    'admin-error': new FakeNode('div'),
    'admin-temp-password': new FakeNode('div'),
    'admin-users-list': new FakeNode('div'),
    'admin-users-open': new FakeNode('button'),
    'admin-create-form': new FakeNode('form'),
    'admin-new-username': new FakeNode('input'),
    'admin-create-submit': new FakeNode('button'),
  };
  const calls: ApiCall[] = [];
  const confirmMessages: string[] = [];
  let confirmResult = true;
  let nextResponse: { ok: boolean; status: number; body: unknown } | undefined;

  const apiFetch = async (path: string, options: { method?: string; body?: string } = {}) => {
    const method = (options.method ?? 'GET').toUpperCase();
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    calls.push({ path, method, body });
    const response = nextResponse ?? defaultResponse(path, method);
    nextResponse = undefined;
    return {
      ok: response.ok,
      status: response.status,
      json: async () => response.body,
    };
  };

  function defaultResponse(path: string, method: string): { ok: boolean; status: number; body: unknown } {
    if (method === 'GET' && path === '/api/admin/users') return { ok: true, status: 200, body: { users: USERS } };
    if (method === 'DELETE') return { ok: true, status: 200, body: { ok: true } };
    return { ok: true, status: 200, body: { user: USERS[1] } };
  }

  const sandbox: Record<string, unknown> = {
    window: {
      confirm: (message: string) => {
        confirmMessages.push(message);
        return confirmResult;
      },
      prompt: () => null,
    },
  };
  const js = readFileSync(join(ROOT, 'web', 'admin', 'admin-users.js'), 'utf8');
  vm.runInNewContext(js, sandbox, { filename: 'web/admin/admin-users.js' });
  const api = sandbox.FittingRoomAdminUsers as {
    create(deps: unknown): { open(): void; load(): Promise<void>; render(): void };
  };
  assert.ok(api, 'admin-users.js 应暴露 FittingRoomAdminUsers 命名空间');

  const state = { me: { id: 1 }, adminUsers: [] as unknown[] };
  const view = api.create({
    $: (id: string) => nodes[id],
    el: (tag: string, className: string | null, text: string) => new FakeNode(tag, className ?? '', text ?? ''),
    apiFetch,
    money: (value: number) => `¥${value}`,
    openModalEl: (modal: FakeNode) => {
      modal.hidden = false;
    },
    state,
  });

  return {
    nodes,
    calls,
    confirmMessages,
    setConfirm: (value: boolean) => {
      confirmResult = value;
    },
    failNext: (body: unknown) => {
      nextResponse = { ok: false, status: 400, body };
    },
    state,
    view,
  };
}

function findAll(node: FakeNode, predicate: (node: FakeNode) => boolean, out: FakeNode[] = []): FakeNode[] {
  if (predicate(node)) out.push(node);
  for (const child of node.children) findAll(child, predicate, out);
  return out;
}

function rowOf(list: FakeNode, username: string): FakeNode {
  const row = list.children.find((child) =>
    findAll(child, (node) => node.tagName === 'strong' && node.textContent === username).length > 0,
  );
  assert.ok(row, `missing row for ${username}`);
  return row;
}

function buttonTexts(row: FakeNode): string[] {
  return findAll(row, (node) => node.tagName === 'button').map((node) => node.textContent);
}

function tagTexts(row: FakeNode): string[] {
  return findAll(row, (node) => node.className.split(' ').includes('tag')).map((node) => node.textContent);
}

function button(row: FakeNode, label: string): FakeNode {
  const found = findAll(row, (node) => node.tagName === 'button' && node.textContent === label)[0];
  assert.ok(found, `missing button ${label}`);
  return found;
}

test('admin users list shows pet toggle for regular users and hides self delete', async () => {
  const ctx = setup();
  ctx.nodes['admin-users-open']!.dispatch('click');
  await flush();

  const list = ctx.nodes['admin-users-list']!;
  assert.equal(list.children.length, 3);

  const adminRow = rowOf(list, 'admin');
  assert.ok(buttonTexts(adminRow).includes('重置密码'));
  assert.equal(buttonTexts(adminRow).includes('开通桌宠'), false);
  assert.equal(buttonTexts(adminRow).includes('关闭桌宠'), false);
  assert.equal(buttonTexts(adminRow).includes('删除'), false);
  assert.deepEqual(tagTexts(adminRow), ['管理员']);

  const aliceRow = rowOf(list, 'alice');
  assert.ok(buttonTexts(aliceRow).includes('开通桌宠'));
  assert.ok(buttonTexts(aliceRow).includes('删除'));
  assert.equal(tagTexts(aliceRow).includes('桌宠'), false);

  const bobRow = rowOf(list, 'bob');
  assert.ok(buttonTexts(bobRow).includes('关闭桌宠'));
  assert.ok(tagTexts(bobRow).includes('桌宠'));
});

test('pet toggle sends PATCH canUsePet and reloads the list', async () => {
  const ctx = setup();
  ctx.view.open();
  await flush();

  const list = ctx.nodes['admin-users-list']!;
  button(rowOf(list, 'alice'), '开通桌宠').dispatch('click');
  await flush();

  const patch = ctx.calls.find((entry) => entry.method === 'PATCH');
  assert.ok(patch, 'expected a PATCH request');
  assert.equal(patch.path, '/api/admin/users/2');
  assert.deepEqual(patch.body, { canUsePet: true });
  assert.equal(ctx.calls.at(-1)?.method, 'GET', 'list reloads after toggling');
});

test('delete asks for confirmation and only then sends DELETE', async () => {
  const ctx = setup();
  ctx.view.open();
  await flush();
  const list = ctx.nodes['admin-users-list']!;

  ctx.setConfirm(false);
  button(rowOf(list, 'bob'), '删除').dispatch('click');
  await flush();
  assert.equal(ctx.calls.some((entry) => entry.method === 'DELETE'), false);
  assert.match(ctx.confirmMessages.at(-1) ?? '', /永久删除/);

  ctx.setConfirm(true);
  button(rowOf(list, 'bob'), '删除').dispatch('click');
  await flush();
  const remove = ctx.calls.find((entry) => entry.method === 'DELETE');
  assert.ok(remove, 'expected a DELETE request');
  assert.equal(remove.path, '/api/admin/users/3');
  assert.equal(ctx.calls.at(-1)?.method, 'GET', 'list reloads after deleting');
});

test('admin API errors are shown in the error box', async () => {
  const ctx = setup();
  ctx.view.open();
  await flush();
  const list = ctx.nodes['admin-users-list']!;

  ctx.failNext({ error: 'canUsePet 必须是布尔值' });
  button(rowOf(list, 'alice'), '开通桌宠').dispatch('click');
  await flush();

  const error = ctx.nodes['admin-error']!;
  assert.equal(error.textContent, 'canUsePet 必须是布尔值');
  assert.equal(error.hidden, false);
});
