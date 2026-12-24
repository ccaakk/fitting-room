import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  planUpperLayerAdd,
  planUpperLayerClearOverride,
  planUpperLayerOverride,
  solveUpperLayerPlacement,
  type UpperLayerItem,
} from '../src/tryon-layers.ts';

interface WebLayerPlan {
  solve: (items: UpperLayerItem[]) => Record<string, number> | undefined;
  planAdd: (existing: UpperLayerItem[], incoming: UpperLayerItem) => { placement: Record<string, number>; dropped: string[] } | undefined;
  planOverride: (items: UpperLayerItem[], key: string, layer: 0 | 1 | 2) => { placement: Record<string, number>; dropped: string[] } | undefined;
  planClearOverride: (items: UpperLayerItem[], key: string) => { placement: Record<string, number>; dropped: string[] } | undefined;
}

const layerPlanPath = fileURLToPath(new URL('../web/layer-plan.js', import.meta.url));
new Function(readFileSync(layerPlanPath, 'utf8'))();
const webPlanner = (globalThis as unknown as { FittingRoomLayerPlan: WebLayerPlan }).FittingRoomLayerPlan;

test('upper layer solver places fixed and flexible items deterministically', () => {
  assert.deepEqual(
    solveUpperLayerPlacement([
      { key: 'top', allowed: [0], preferred: 0 },
      { key: 'cardigan', allowed: [1, 2], preferred: 2 },
    ]),
    { top: 0, cardigan: 2 },
  );
  assert.deepEqual(
    solveUpperLayerPlacement([
      { key: 'top', allowed: [0], preferred: 0 },
      { key: 'cardigan', allowed: [1, 2], preferred: 1 },
      { key: 'coat', allowed: [2], preferred: 2 },
    ]),
    { top: 0, cardigan: 1, coat: 2 },
  );
  // 超过三层、重复 key、固定层不在可穿层次内都无解。
  assert.equal(
    solveUpperLayerPlacement([
      { key: 'a', allowed: [0], preferred: 0 },
      { key: 'b', allowed: [1], preferred: 1 },
      { key: 'c', allowed: [2], preferred: 2 },
      { key: 'd', allowed: [0, 1, 2], preferred: 1 },
    ]),
    undefined,
  );
  assert.equal(
    solveUpperLayerPlacement([
      { key: 'a', allowed: [0], preferred: 0 },
      { key: 'a', allowed: [1], preferred: 1 },
    ]),
    undefined,
  );
  assert.equal(
    solveUpperLayerPlacement([{ key: 'coat', allowed: [2], preferred: 2, fixed: 1 }]),
    undefined,
  );
});

test('adding an upper item shifts existing flexible items before replacing', () => {
  const existing: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'cardigan', allowed: [1, 2], preferred: 2, previous: 2 },
  ];
  const plan = planUpperLayerAdd(existing, {
    key: 'coat',
    allowed: [2],
    preferred: 2,
  });
  assert.deepEqual(plan, {
    placement: { top: 0, cardigan: 1, coat: 2 },
    dropped: [],
  });
  assert.deepEqual(webPlanner.planAdd(existing, { key: 'coat', allowed: [2], preferred: 2 }), plan);

  // 新单品固定层被可多穿旧单品占着时，旧单品让位而不是被替换。
  const shifted = planUpperLayerAdd(
    [{ key: 'flex', allowed: [0, 1], preferred: 0, previous: 0 }],
    { key: 'base', allowed: [0], preferred: 0 },
  );
  assert.deepEqual(shifted, {
    placement: { flex: 1, base: 0 },
    dropped: [],
  });
  assert.deepEqual(
    webPlanner.planAdd(
      [{ key: 'flex', allowed: [0, 1], preferred: 0, previous: 0 }],
      { key: 'base', allowed: [0], preferred: 0 },
    ),
    shifted,
  );

  // 新外层外套首选外层时，已有可多穿开衫让到中间层，不能反过来把新外套压到中间。
  const flexibleOuter: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'cardigan', allowed: [1, 2], preferred: 2, previous: 2 },
  ];
  const incomingOuter: UpperLayerItem = { key: 'coat', allowed: [1, 2], preferred: 2 };
  const outerPlan = planUpperLayerAdd(flexibleOuter, incomingOuter);
  assert.deepEqual(outerPlan, {
    placement: { top: 0, cardigan: 1, coat: 2 },
    dropped: [],
  });
  assert.deepEqual(webPlanner.planAdd(flexibleOuter, incomingOuter), outerPlan);

  // 编辑已选单品等带 previous 的重新编排不触发新单品优先，仍保持当前层次。
  const rebalanced = planUpperLayerAdd(
    [
      { key: 'top', allowed: [0], preferred: 0, previous: 0 },
      { key: 'cardigan', allowed: [1, 2], preferred: 2, previous: 2 },
    ],
    { key: 'vest', allowed: [1, 2], preferred: 2, previous: 1 },
  );
  assert.deepEqual(rebalanced, {
    placement: { top: 0, cardigan: 2, vest: 1 },
    dropped: [],
  });
  assert.deepEqual(
    webPlanner.planAdd(
      [
        { key: 'top', allowed: [0], preferred: 0, previous: 0 },
        { key: 'cardigan', allowed: [1, 2], preferred: 2, previous: 2 },
      ],
      { key: 'vest', allowed: [1, 2], preferred: 2, previous: 1 },
    ),
    rebalanced,
  );

  // 手动固定的旧单品不会被新单品挤走；新单品只能去其它合法层。
  const fixedOuter: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'coat', allowed: [2], preferred: 2, fixed: 2 },
  ];
  const fixedPlan = planUpperLayerAdd(fixedOuter, { key: 'cardigan', allowed: [1, 2], preferred: 2 });
  assert.deepEqual(fixedPlan, {
    placement: { top: 0, coat: 2, cardigan: 1 },
    dropped: [],
  });
  assert.deepEqual(webPlanner.planAdd(fixedOuter, { key: 'cardigan', allowed: [1, 2], preferred: 2 }), fixedPlan);
});

test('adding an upper item replaces the occupant of its preferred layer when full', () => {
  const existing: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'cardigan', allowed: [1], preferred: 1, previous: 1 },
    { key: 'coat', allowed: [2], preferred: 2, previous: 2 },
  ];
  const incoming: UpperLayerItem = { key: 'vest', allowed: [1], preferred: 1 };
  const plan = planUpperLayerAdd(existing, incoming);
  assert.deepEqual(plan, {
    placement: { top: 0, coat: 2, vest: 1 },
    dropped: ['cardigan'],
  });
  assert.deepEqual(webPlanner.planAdd(existing, incoming), plan);
});

test('manual layer override shifts movable occupants and replaces immovable ones', () => {
  const movable: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'knit', allowed: [1, 2], preferred: 1, previous: 1 },
    { key: 'cardigan', allowed: [1, 2], preferred: 2, previous: 2 },
  ];
  const shifted = planUpperLayerOverride(movable, 'cardigan', 1);
  assert.deepEqual(shifted, {
    placement: { top: 0, knit: 2, cardigan: 1 },
    dropped: [],
  });
  assert.deepEqual(webPlanner.planOverride(movable, 'cardigan', 1), shifted);

  const immovable: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'vest', allowed: [1], preferred: 1, previous: 1 },
    { key: 'cardigan', allowed: [1, 2], preferred: 2, previous: 2 },
  ];
  const replaced = planUpperLayerOverride(immovable, 'cardigan', 1);
  assert.deepEqual(replaced, {
    placement: { top: 0, cardigan: 1 },
    dropped: ['vest'],
  });
  assert.deepEqual(webPlanner.planOverride(immovable, 'cardigan', 1), replaced);

  assert.equal(planUpperLayerOverride(immovable, 'cardigan', 0), undefined);
  assert.equal(webPlanner.planOverride(immovable, 'cardigan', 0), undefined);
});

test('clearing a manual layer keeps the current layer when possible', () => {
  const items: UpperLayerItem[] = [
    { key: 'top', allowed: [0], preferred: 0, previous: 0 },
    { key: 'cardigan', allowed: [1, 2], preferred: 2, fixed: 1 },
    { key: 'coat', allowed: [2], preferred: 2, previous: 2 },
  ];
  const plan = planUpperLayerClearOverride(items, 'cardigan');
  assert.deepEqual(plan, {
    placement: { top: 0, cardigan: 1, coat: 2 },
    dropped: [],
  });
  assert.deepEqual(webPlanner.planClearOverride(items, 'cardigan'), plan);
  assert.equal(planUpperLayerClearOverride(items, 'missing'), undefined);
});
