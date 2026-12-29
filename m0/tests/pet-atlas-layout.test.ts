import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ATLAS_GENERATED_ACTIONS,
  atlasAction,
  atlasCellRect,
  atlasFrameKey,
  PET_ATLAS_ACTIONS,
  PET_ATLAS_CELL_H,
  PET_ATLAS_CELL_W,
  PET_ATLAS_COLS,
  PET_ATLAS_FRAMES,
  PET_ATLAS_H,
  PET_ATLAS_MAX_ROWS,
  PET_ATLAS_ROWS,
  PET_ATLAS_W,
  petAtlasTracks,
} from '../src/pet/atlas/layout.ts';

test('图集布局对齐 Codex/dsh-pet：8 列 × 9 行、单格 192×208、总计 1536×1872', () => {
  assert.equal(PET_ATLAS_COLS, 8);
  assert.equal(PET_ATLAS_ROWS, 9);
  assert.equal(PET_ATLAS_FRAMES, 8);
  assert.equal(PET_ATLAS_CELL_W, 192);
  assert.equal(PET_ATLAS_CELL_H, 208);
  assert.equal(PET_ATLAS_W, 1536);
  assert.equal(PET_ATLAS_H, 1872);
});

test('动作行顺序固定为 idle, running-right, running-left, waving, jumping, failed, waiting, running, review', () => {
  assert.deepEqual(
    PET_ATLAS_ACTIONS.map((action) => action.name),
    ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review'],
  );
  for (const action of PET_ATLAS_ACTIONS) {
    assert.equal(action.frames.length, PET_ATLAS_FRAMES, `${action.name} 应有 8 条帧描述`);
    assert.ok(action.stepMs >= 60 && action.stepMs <= 400, `${action.name} 步进时长应在合理范围`);
  }
});

test('running-left 由 running-right 镜像派生，不单独生图', () => {
  assert.deepEqual(ATLAS_GENERATED_ACTIONS, [
    'idle',
    'running-right',
    'waving',
    'jumping',
    'failed',
    'waiting',
    'running',
    'review',
  ]);
  assert.equal(atlasAction('running-left').mirrorOf, 'running-right');
  assert.equal(ATLAS_GENERATED_ACTIONS.length, 8);
});

test('循环规则与 momoyu 动作名映射', () => {
  const loops = Object.fromEntries(PET_ATLAS_ACTIONS.map((action) => [action.name, action.loop]));
  assert.deepEqual(loops, {
    idle: true,
    'running-right': true,
    'running-left': true,
    waving: false,
    jumping: false,
    failed: false,
    waiting: true,
    running: true,
    review: false,
  });
  const momoyu = Object.fromEntries(PET_ATLAS_ACTIONS.map((action) => [action.name, action.momoyuName]));
  assert.deepEqual(momoyu, {
    idle: 'idle',
    'running-right': 'run_right',
    'running-left': 'run_left',
    waving: 'waving',
    jumping: 'jumping',
    failed: 'failed',
    waiting: 'waiting',
    running: 'running',
    review: 'review',
  });
  assert.equal(atlasFrameKey('running-left', 3), 'run_left_3');
  assert.equal(atlasFrameKey('running-right', 0), 'run_right_0');
  assert.equal(atlasFrameKey('idle', 7), 'idle_7');
});

test('图集格子坐标按行优先且不越界，tracks 记录行号/帧数/步进/循环', () => {
  const first = atlasCellRect(0, 0);
  assert.deepEqual(first, { left: 0, top: 0, width: 192, height: 208 });
  const wave = atlasCellRect(PET_ATLAS_ACTIONS.findIndex((action) => action.name === 'waving'), 5);
  assert.deepEqual(wave, { left: 5 * 192, top: 3 * 208, width: 192, height: 208 });
  const last = atlasCellRect(PET_ATLAS_ROWS - 1, PET_ATLAS_COLS - 1);
  assert.equal(last.left + last.width, PET_ATLAS_W);
  assert.equal(last.top + last.height, PET_ATLAS_H);
  // 追加动作后图集最多 12 行；超出上限才算越界。
  assert.equal(PET_ATLAS_MAX_ROWS, 12);
  assert.deepEqual(atlasCellRect(PET_ATLAS_ROWS, 0), { left: 0, top: 9 * PET_ATLAS_CELL_H, width: 192, height: 208 });
  assert.throws(() => atlasCellRect(PET_ATLAS_MAX_ROWS, 0), /越界/);
  assert.throws(() => atlasCellRect(0, 8), /越界/);

  const tracks = petAtlasTracks();
  assert.equal(tracks['running-left']!.row, 2);
  assert.equal(tracks['running-left']!.frames, 8);
  assert.equal(tracks['running-left']!.loop, true);
  assert.equal(tracks.waving!.loop, false);
  assert.equal(Object.keys(tracks).length, 9);
});
