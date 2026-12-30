import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { ATLAS_APPEND_ACTIONS, PET_ATLAS_ACTIONS, petAtlasTracks } from '../src/pet/atlas/layout.ts';
import type { PetAtlasRenderDescriptor } from '../src/pet/atlas/types.ts';

interface AtlasPreviewApi {
  trackList: (render: PetAtlasRenderDescriptor) => Array<{
    name: string;
    label: string;
    row: number;
    frames: number;
    stepMs: number;
    loop: boolean;
  }>;
  nextStep: (
    name: string,
    frameIndex: number,
    tracks: Record<string, { row: number; frames: number; stepMs: number; loop: boolean }>,
  ) => { action: string; index: number };
  CELL_W: number;
  CELL_H: number;
  ACTION_LABELS: Record<string, string>;
}

function loadApi(): AtlasPreviewApi {
  const code = readFileSync(join(ROOT, 'web', 'pet', 'atlas-preview.js'), 'utf8');
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(code, sandbox, { filename: 'web/pet/atlas-preview.js' });
  return sandbox.FittingRoomAtlasPreview as AtlasPreviewApi;
}

function sampleRender(): PetAtlasRenderDescriptor {
  return {
    kind: 'atlas',
    version: 1,
    manifest: 'atlas.json',
    atlas: 'spritesheet.webp',
    files: ['atlas.json', 'spritesheet.webp'],
    actions: PET_ATLAS_ACTIONS.map((action) => action.name),
    tracks: petAtlasTracks(),
  };
}

test('图集预览：追加动作行（dance/eat/sleep）接在 9 行之后并显示中文标签', () => {
  const api = loadApi();
  const all = [...PET_ATLAS_ACTIONS, ...ATLAS_APPEND_ACTIONS];
  const render: PetAtlasRenderDescriptor = {
    kind: 'atlas',
    version: 1,
    manifest: 'atlas.json',
    atlas: 'spritesheet.webp',
    files: ['atlas.json', 'spritesheet.webp'],
    actions: all.map((action) => action.name),
    tracks: petAtlasTracks(all),
  };
  const list = api.trackList(render);
  assert.equal(list.length, 12);
  assert.deepEqual(
    Array.from(list.slice(9), (item) => [item.name, item.row, item.label, item.loop]),
    [
      ['dance', 9, '跳舞', true],
      ['eat', 10, '干饭', true],
      ['sleep', 11, '打盹', true],
    ],
  );
});

test('图集预览：9 条动作轨道按行序和中文标签排列，单格 192×208', () => {
  const api = loadApi();
  const list = api.trackList(sampleRender());
  assert.equal(list.length, 9);
  assert.deepEqual(Array.from(list, (item) => item.name), PET_ATLAS_ACTIONS.map((action) => action.name));
  assert.deepEqual(Array.from(list, (item) => item.row), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(list.find((item) => item.name === 'waving')?.label, '挥手');
  assert.equal(list.find((item) => item.name === 'running-left')?.label, '向左跑');
  assert.equal(list.find((item) => item.name === 'waving')?.loop, false);
  assert.equal(list.find((item) => item.name === 'idle')?.stepMs, 240);
  assert.equal(list.find((item) => item.name === 'running-right')?.stepMs, 90);
  assert.equal(api.CELL_W, 192);
  assert.equal(api.CELL_H, 208);
});

test('图集预览：循环动作按 stepMs 循环，单次动作播完回待机，缺轨道回待机', () => {
  const api = loadApi();
  const tracks = petAtlasTracks();
  const step = (name: string, frame: number) => ({ ...api.nextStep(name, frame, tracks) });
  assert.deepEqual(step('idle', 0), { action: 'idle', index: 1 });
  assert.deepEqual(step('running-right', 7), { action: 'running-right', index: 0 });
  assert.deepEqual(step('waving', 2), { action: 'waving', index: 3 });
  assert.deepEqual(step('waving', 7), { action: 'idle', index: 0 });
  assert.deepEqual(step('jumping', 7), { action: 'idle', index: 0 });
  assert.deepEqual(step('unknown', 3), { action: 'idle', index: 0 });
});
