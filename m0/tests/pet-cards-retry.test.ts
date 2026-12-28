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
  return sandbox.FittingRoomPetCards as { create: (deps: Record<string, unknown>) => { buildPetSkinCard: (skin: Record<string, unknown>) => FakeNode } };
}

test('pet cards: failed retryable skin shows failed actions and invokes retry callback', () => {
  const api = loadPetCards();
  const retried: unknown[] = [];
  const cards = api.create({
    el: fakeEl,
    openLightbox: () => {},
    costLabel: () => '',
    formatDateTime: () => '2026-12-28 10:00',
    petActionLabel: (name: string) => ({ waving: '挥手', jumping: '跳跃' })[name] ?? name,
    petStatusLabel: (status: string) => ({ failed: '生成失败' })[status] ?? status,
    players: new Set(),
    onDelete: () => {},
    onRetry: (skin: unknown) => retried.push(skin),
    isRetrying: () => false,
  });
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
  assert.ok(retry, '可重试皮肤应出现重试按钮');
  retry.listeners.click?.forEach((fn) => fn());
  assert.deepEqual(retried, [skin]);

  const retryingCard = api.create({
    el: fakeEl,
    openLightbox: () => {},
    costLabel: () => '',
    formatDateTime: () => '2026-12-28 10:00',
    petActionLabel: (name: string) => name,
    petStatusLabel: (status: string) => status,
    players: new Set(),
    onDelete: () => {},
    onRetry: () => {},
    isRetrying: () => true,
  }).buildPetSkinCard(skin);
  const retrying = findButton(retryingCard, '重试中…');
  assert.equal(retrying?.disabled, true);

  const nonRetryable = cards.buildPetSkinCard({ ...skin, retryable: false });
  assert.equal(findButton(nonRetryable, '重试失败动作'), undefined);
});
