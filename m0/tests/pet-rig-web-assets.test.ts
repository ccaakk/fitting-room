import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';

const webDir = join(ROOT, 'web');

function loadScript(relative: string, sandbox: Record<string, unknown> = {}): Record<string, unknown> {
  const source = readFileSync(join(webDir, relative), 'utf8');
  vm.runInNewContext(source, sandbox, { filename: `web/${relative}` });
  return sandbox;
}

test('2.5D 脚本按依赖顺序加载且加载期不访问 DOM', () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const order = ['/rig-model.js', '/pet/rig-preview.js', '/pet/pet-cards.js', '/pet/pet-rig.js', '/pet/pet.js'];
  let previous = -1;
  for (const src of order) {
    const index = html.indexOf(`<script src="${src}"></script>`);
    assert.ok(index > previous, `${src} 应按顺序同步加载`);
    previous = index;
  }

  // 沙箱里没有 document / window：所有模块加载期都不应触碰 DOM。
  const sandbox: Record<string, unknown> = {};
  loadScript('rig-model.js', sandbox);
  loadScript('pet/rig-preview.js', sandbox);
  loadScript('pet/pet-cards.js', sandbox);
  loadScript('pet/pet-rig.js', sandbox);
  loadScript('pet/pet.js', sandbox);
  assert.deepEqual(Object.keys(sandbox).sort(), [
    'FittingRoomPet',
    'FittingRoomPetCards',
    'FittingRoomPetRig',
    'FittingRoomRigModel',
    'FittingRoomRigPreview',
  ]);
  for (const name of ['FittingRoomRigPreview', 'FittingRoomPetCards', 'FittingRoomPetRig', 'FittingRoomPet']) {
    const api = sandbox[name] as { create?: unknown };
    assert.equal(typeof api.create, 'function', `${name}.create 应为函数`);
  }
  assert.equal(typeof (sandbox.FittingRoomPetCards as { petExpressionLabel?: unknown }).petExpressionLabel, 'function');
  assert.equal((sandbox.FittingRoomPetCards as { petExpressionLabel: (n: string) => string }).petExpressionLabel('smile'), '微笑');
  assert.equal((sandbox.FittingRoomPetCards as { petExpressionLabel: (n: string) => string }).petExpressionLabel('wink'), '眨眼');
  assert.equal((sandbox.FittingRoomPetCards as { petExpressionLabel: (n: string) => string }).petExpressionLabel('custom'), 'custom');
});

test('pet-rig 模式切换：可用时提交 render=rig 并显示费用，不可用时回落动作表', () => {
  const sandbox: Record<string, unknown> = {};
  loadScript('pet/pet-rig.js', sandbox);
  const api = sandbox.FittingRoomPetRig as {
    create: (deps: Record<string, unknown>) => {
      refresh: () => void;
      setPlan: (plan: unknown) => void;
      renderMode: () => string;
      requestExtras: () => Record<string, unknown>;
      generateLabel: (generating: boolean) => string;
      generateBlocked: () => boolean;
      costHint: () => string;
      submittedMessage: () => string;
      buildRigPreview: (skin: unknown, players: unknown) => unknown;
    };
  };

  const option = { disabled: false, textContent: '' };
  const select = { value: 'action-sheet', querySelector: () => option };
  const hint = { textContent: '', hidden: true };
  const nodes: Record<string, unknown> = { 'pet-render-kind': select, 'pet-rig-hint': hint };
  const rig = api.create({
    $: (id: string) => nodes[id],
    el: () => ({}),
    moneyFine: (v: number) => `¥${v.toFixed(2)}`,
    state: { relay: { unitCostCny: 0.1 } },
    petActionLabel: (name: string) => name,
    petExpressionLabel: (name: string) => (name === 'smile' ? '微笑' : name),
  });

  // 未拿到 plan 时默认动作表。
  rig.refresh();
  assert.equal(rig.renderMode(), 'action-sheet');
  assert.equal(rig.requestExtras().render, undefined);
  assert.equal(rig.generateLabel(false), '生成动作表');
  assert.equal(rig.generateBlocked(), false);
  assert.equal(rig.costHint(), '约 ¥0.10');
  assert.equal(hint.hidden, true);

  const plan = {
    available: true,
    candidates: 3,
    expressions: ['smile', 'surprised'],
    imageCalls: 5,
    visionCalls: 4,
    estimatedCostCny: 0.8,
  };
  rig.setPlan(plan);
  select.value = 'rig';
  rig.refresh();
  assert.equal(option.disabled, false);
  assert.match(option.textContent, /^2\.5D 骨骼（多动作 \+ 表情）$/);
  assert.equal(rig.renderMode(), 'rig');
  assert.deepEqual({ ...rig.requestExtras() }, { render: 'rig' });
  assert.equal(rig.generateLabel(false), '生成 2.5D 桌宠');
  assert.equal(rig.generateLabel(true), '提交中…');
  assert.equal(rig.generateBlocked(), false);
  assert.equal(rig.costHint(), '约 ¥0.80');
  assert.equal(hint.hidden, false);
  assert.match(hint.textContent, /3 张候选底图 \+ 2 个表情/);
  assert.match(hint.textContent, /微笑、surprised/);
  assert.match(hint.textContent, /5 次生图 \+ 4 次视觉/);
  assert.match(hint.textContent, /¥0\.80/);
  assert.match(rig.submittedMessage(), /2\.5D/);

  // 拆层服务不可用：禁用 2.5D 选项并强制回到动作表。
  select.value = 'rig';
  rig.setPlan({ available: false, reason: '未配置拆层服务（RIGFIT_URL）', candidates: 3, expressions: [], imageCalls: 3, visionCalls: 4, estimatedCostCny: 0.5 });
  assert.equal(select.value, 'action-sheet');
  assert.equal(rig.renderMode(), 'action-sheet');
  assert.equal(rig.generateBlocked(), false);
  assert.equal(rig.requestExtras().render, undefined);
  assert.equal(rig.generateLabel(false), '生成动作表');
  assert.equal(option.disabled, true);
  assert.equal(option.textContent, '2.5D 骨骼（不可用）');
  assert.equal(hint.hidden, true, '已回落到动作表，不再显示 2.5D 提示');
  assert.match(rig.submittedMessage(), /8×5 动作表/);
});
