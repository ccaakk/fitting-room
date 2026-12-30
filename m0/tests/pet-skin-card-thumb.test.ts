import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { FakeDocument, FakeNode, findAll, findButton, hasClass } from './pet-dom-stub.ts';

type DestroyableNode = FakeNode & { petDestroy?: () => void };

function elFactory(doc: FakeDocument) {
  return function el(tag: string, className?: string | null, text?: string): FakeNode {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
}

function succeededAtlasSkin(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'pet-thumb-a1b2c3',
    displayName: '街拍桌宠',
    status: 'succeeded',
    renderKind: 'atlas',
    render: { kind: 'atlas', actions: ['idle'], tracks: { idle: { row: 0, frames: 8, stepMs: 240, loop: true } } },
    previewUrl: '/api/pet/skins/pet-thumb-a1b2c3/preview',
    thumbUrl: '/api/pet/skins/pet-thumb-a1b2c3/preview?w=320',
    frameUrls: { idle_0: '/media/pet/pet-thumb-a1b2c3/idle_0.png' },
    idleCycle: ['idle_0'],
    actions: {},
    actionStepsMs: {},
    createdAt: '2026-12-28T02:00:00.000Z',
    updatedAt: '2026-12-28T02:00:00.000Z',
    ...overrides,
  };
}

function makeCards(
  doc: FakeDocument,
  buildPreview: (skin: any) => DestroyableNode | undefined,
  players = new Set<unknown>(),
) {
  const code = readFileSync(join(ROOT, 'web', 'pet', 'pet-cards.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    FittingRoomAtlasPreview: { create: () => ({ buildPreview }) },
    window: {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout,
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'web/pet/pet-cards.js' });
  const api = sandbox.FittingRoomPetCards as {
    create: (deps: Record<string, unknown>) => { buildPetSkinCard: (skin: Record<string, unknown>) => FakeNode };
  };
  const cards = api.create({
    el: elFactory(doc),
    openLightbox: () => {},
    costLabel: () => '',
    formatDateTime: () => '2026-12-28 10:00',
    petActionLabel: (name: string) => ({ idle: '待机', waving: '挥手' })[name] ?? name,
    petStatusLabel: (status: string) => ({ succeeded: '已完成' })[status] ?? status,
    players,
    onDelete: () => {},
    onResume: () => {},
    onAppendActions: () => {},
  });
  return { cards };
}

function thumbImages(card: FakeNode, src: string): FakeNode[] {
  return findAll(card, (node) => node.tagName === 'IMG' && node.src === src);
}

test('缩略图卡片：成品皮肤初始只渲染小缩略图和播放按钮，不加载图集预览', () => {
  const doc = new FakeDocument();
  const calls: unknown[] = [];
  const buildPreview = (skin: unknown) => {
    calls.push(skin);
    return undefined;
  };
  const { cards } = makeCards(doc, buildPreview);
  const skin = succeededAtlasSkin();
  const card = cards.buildPetSkinCard(skin);
  assert.equal(calls.length, 0, '初始渲染不应调用图集预览');
  const thumbs = thumbImages(card, String(skin.thumbUrl));
  assert.equal(thumbs.length, 1);
  assert.equal((thumbs[0] as any).loading, 'lazy');
  assert.equal((thumbs[0] as any).decoding, 'async');
  assert.ok(findButton(card, '播放动作'), '缩略图旁应有播放动作按钮');
  assert.equal(findButton(card, '收起'), undefined);
});

test('缩略图卡片：点播放动作才构图集预览，点收起销毁播放器并回到缩略图', () => {
  const doc = new FakeDocument();
  const calls: unknown[] = [];
  const destroyed = { count: 0 };
  const buildPreview = (skin: unknown) => {
    calls.push(skin);
    const node = doc.createElement('div') as DestroyableNode;
    node.className = 'pet-preview pet-atlas-preview';
    node.petDestroy = () => {
      destroyed.count += 1;
    };
    return node;
  };
  const { cards } = makeCards(doc, buildPreview);
  const skin = succeededAtlasSkin();
  const card = cards.buildPetSkinCard(skin);

  const play = findButton(card, '播放动作');
  assert.ok(play);
  play.dispatch('click');
  assert.equal(calls.length, 1);
  assert.equal(calls[0], skin);
  assert.equal(findButton(card, '播放动作'), undefined);
  assert.ok(findButton(card, '收起'), '展开后应出现收起按钮');
  assert.equal(thumbImages(card, String(skin.thumbUrl)).length, 0);
  assert.equal(findAll(card, (node) => hasClass(node, 'pet-atlas-preview')).length, 1);
  assert.equal(destroyed.count, 0);

  findButton(card, '收起')!.dispatch('click');
  assert.equal(destroyed.count, 1, '收起时应调用预览的 petDestroy');
  assert.equal(thumbImages(card, String(skin.thumbUrl)).length, 1, '收起后回到缩略图');
  assert.ok(findButton(card, '播放动作'));

  findButton(card, '播放动作')!.dispatch('click');
  assert.equal(calls.length, 2);
  findButton(card, '收起')!.dispatch('click');
  assert.equal(destroyed.count, 2);
});

test('缩略图卡片：图集预览构建失败时回退逐帧预览，收起同样销毁并停表', () => {
  const doc = new FakeDocument();
  const players = new Set<unknown>();
  const { cards } = makeCards(doc, () => undefined, players);
  const skin = succeededAtlasSkin();
  const card = cards.buildPetSkinCard(skin);
  assert.equal(players.size, 0, '缩略图态不应创建播放器');

  findButton(card, '播放动作')!.dispatch('click');
  assert.equal(players.size, 1, '回退逐帧预览应注册播放器');
  const previewNode = findAll(card, (node) => hasClass(node, 'pet-preview') && !hasClass(node, 'pet-thumb-preview'))[0] as DestroyableNode | undefined;
  assert.ok(previewNode, '应出现逐帧预览');
  assert.equal(typeof previewNode.petDestroy, 'function');
  assert.equal(findAll(previewNode, (node) => hasClass(node, 'pet-preview-rows')).length, 1);

  findButton(card, '收起')!.dispatch('click');
  assert.equal(players.size, 0, '收起后逐帧播放器应被销毁并从 players 移除');
  assert.equal(thumbImages(card, String(skin.thumbUrl)).length, 1);
});

test('缩略图卡片：没有 thumbUrl 时用 previewUrl 作为缩略图，两者都没有时直接展开预览', () => {
  const doc = new FakeDocument();
  const calls: unknown[] = [];
  const buildPreview = (skin: unknown) => {
    calls.push(skin);
    const node = doc.createElement('div') as DestroyableNode;
    node.className = 'pet-preview pet-atlas-preview';
    node.petDestroy = () => {};
    return node;
  };
  const { cards } = makeCards(doc, buildPreview);

  const legacy = succeededAtlasSkin({ thumbUrl: undefined });
  const card = cards.buildPetSkinCard(legacy);
  assert.equal(calls.length, 0);
  assert.equal(thumbImages(card, String(legacy.previewUrl)).length, 1);
  assert.ok(findButton(card, '播放动作'));

  const noUrls = succeededAtlasSkin({ thumbUrl: undefined, previewUrl: undefined });
  const expanded = cards.buildPetSkinCard(noUrls);
  assert.equal(calls.length, 1, '没有缩略图地址时直接展开预览');
  assert.equal(findButton(expanded, '播放动作'), undefined);
});

test('图集预览元素挂 petDestroy：销毁后停表并从 players 移除', () => {
  const doc = new FakeDocument();
  const players = new Set<unknown>();
  const code = readFileSync(join(ROOT, 'web', 'pet', 'atlas-preview.js'), 'utf8');
  const sandbox: Record<string, unknown> = {
    document: doc,
    window: {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout,
    },
    Image: class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {}
    },
  };
  vm.runInNewContext(code, sandbox, { filename: 'web/pet/atlas-preview.js' });
  const api = sandbox.FittingRoomAtlasPreview as {
    create: (deps: Record<string, unknown>) => { buildPreview: (skin: Record<string, unknown>) => DestroyableNode | undefined };
  };
  const preview = api.create({ el: elFactory(doc), players });
  const skin = succeededAtlasSkin({ atlasUrls: { manifest: '/media/pet/x/atlas.json', atlas: '/media/pet/x/spritesheet.webp' } });
  const wrap = preview.buildPreview(skin);
  assert.ok(wrap, '应构建图集预览');
  assert.equal(typeof wrap.petDestroy, 'function');
  assert.equal(players.size, 1);
  wrap.petDestroy!();
  assert.equal(players.size, 0);
});