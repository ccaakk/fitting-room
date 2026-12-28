import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';

interface FakeNode {
  tag: string;
  className: string;
  textContent: string;
  disabled?: boolean;
  hidden?: boolean;
  children: FakeNode[];
  listeners: Record<string, Array<(...args: unknown[]) => void>>;
  append: (...items: FakeNode[]) => void;
  addEventListener: (name: string, fn: (...args: unknown[]) => void) => void;
  setAttribute: (name: string, value: string) => void;
}

function fakeEl(tag: string, className?: string | null, text?: string): FakeNode {
  const node: FakeNode = {
    tag,
    className: className ?? '',
    textContent: text ?? '',
    children: [],
    listeners: {},
    append(...items: FakeNode[]) {
      node.children.push(...items);
    },
    addEventListener(name, fn) {
      node.listeners[name] = [...(node.listeners[name] ?? []), fn];
    },
    setAttribute() {},
  };
  return node;
}

function findButton(node: FakeNode, label: string): FakeNode | undefined {
  if (node.tag === 'button' && node.textContent === label) return node;
  for (const child of node.children) {
    const found = findButton(child, label);
    if (found) return found;
  }
  return undefined;
}

function allText(node: FakeNode): string {
  return [node.textContent, ...node.children.map(allText)].join(' ');
}

function loadPetCards() {
  const code = readFileSync(join(ROOT, 'web', 'pet', 'pet-cards.js'), 'utf8');
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(code, sandbox, { filename: 'web/pet/pet-cards.js' });
  return sandbox.FittingRoomPetCards as {
    create: (deps: Record<string, unknown>) => { buildPetSkinCard: (skin: Record<string, unknown>) => FakeNode };
  };
}

function makeCards(resumed: unknown[]) {
  const api = loadPetCards();
  const cards = api.create({
    el: fakeEl,
    openLightbox: () => {},
    costLabel: () => '',
    formatDateTime: () => '2026-12-28 10:00',
    petActionLabel: (name: string) => ({ waving: '挥手', jumping: '跳跃' })[name] ?? name,
    petStatusLabel: (status: string) => ({ preparing: '待继续', failed: '生成失败' })[status] ?? status,
    players: new Set(),
    onDelete: () => {},
    onResume: (skin: unknown) => resumed.push(skin),
  });
  return { api, cards };
}

test('pet cards: preparing draft shows progress and resume callback', () => {
  const resumed: unknown[] = [];
  const { cards } = makeCards(resumed);
  const skin = {
    id: 'pet-draft-a1b2c3',
    displayName: '草稿桌宠',
    status: 'preparing',
    draft: { readyCount: 3, totalCount: 9, allReady: false },
    createdAt: '2026-12-28T02:00:00.000Z',
    updatedAt: '2026-12-28T02:00:00.000Z',
  };
  const card = cards.buildPetSkinCard(skin);
  const text = allText(card);
  assert.match(text, /待继续/);
  assert.match(text, /草稿进度：已完成 3 \/ 9 项/);
  assert.match(text, /已完成的项不会重跑/);
  assert.equal(allText(card).includes('下载 zip'), false);
  const resume = findButton(card, '继续生成');
  assert.ok(resume, '草稿卡片应出现继续生成按钮');
  resume.listeners.click?.forEach((fn) => fn());
  assert.deepEqual(resumed, [skin]);
});

test('pet cards: legacy failed retryable skin shows failed actions and opens draft via onResume', () => {
  const resumed: unknown[] = [];
  const { cards } = makeCards(resumed);
  const skin = {
    id: 'pet-fail-a1b2c3',
    displayName: '失败桌宠',
    status: 'failed',
    error: '动作 waving 质检不通过',
    failedActions: ['waving', 'jumping'],
    retryable: true,
    createdAt: '2026-12-28T02:00:00.000Z',
    updatedAt: '2026-12-28T02:00:00.000Z',
  };
  const card = cards.buildPetSkinCard(skin);
  const text = allText(card);
  assert.match(text, /缺失动作：挥手、跳跃/);
  assert.match(text, /生成失败：动作 waving 质检不通过/);
  const retry = findButton(card, '重试失败动作');
  assert.ok(retry, '可续跑的旧失败皮肤应出现重试按钮');
  retry.listeners.click?.forEach((fn) => fn());
  assert.deepEqual(resumed, [skin]);

  const nonRetryable = cards.buildPetSkinCard({ ...skin, retryable: false });
  assert.equal(findButton(nonRetryable, '重试失败动作'), undefined);
});
