import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { canUsePet, isPetPath } from '../src/pet/access.ts';

test('canUsePet grants admins and users with the pet flag', () => {
  assert.equal(canUsePet({ isAdmin: true, canUsePet: false }), true);
  assert.equal(canUsePet({ isAdmin: false, canUsePet: true }), true);
  assert.equal(canUsePet({ isAdmin: false, canUsePet: false }), false);
});

test('isPetPath matches pet APIs, tokens and media only', () => {
  for (const path of [
    '/api/pet',
    '/api/pet/skins',
    '/api/pet/sources',
    '/api/pet-tokens',
    '/api/pet-tokens/abc',
    '/media/pet/a/b',
  ]) {
    assert.equal(isPetPath(path), true, path);
  }
  for (const path of ['/api/petX', '/api/models', '/api/bootstrap', '/media/run/x/result', '/api/pet-tokensX']) {
    assert.equal(isPetPath(path), false, path);
  }
});

interface PetAccessApi {
  create(deps: { state: { me?: unknown }; $: (id: string) => { hidden: boolean } | undefined }): {
    apply(): boolean;
    allowsView(view: string): boolean;
  };
}

function loadPetAccess(): PetAccessApi {
  const js = readFileSync(join(ROOT, 'web', 'pet', 'pet-access.js'), 'utf8');
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(js, sandbox, { filename: 'web/pet/pet-access.js' });
  const api = sandbox.FittingRoomPetAccess as PetAccessApi | undefined;
  assert.ok(api, 'pet-access.js 应暴露 FittingRoomPetAccess 命名空间');
  return api;
}

test('pet-access controls the pet tab and view from state.me', () => {
  const api = loadPetAccess();
  const nodes: Record<string, { hidden: boolean }> = {
    'nav-pet': { hidden: false },
    'view-pet': { hidden: false },
  };
  const $ = (id: string) => nodes[id];
  const state: { me?: unknown } = {};

  const access = api.create({ state, $ });
  // 本地预览没有登录用户：桌宠始终可用。
  assert.equal(access.allowsView('pet'), true);
  assert.equal(access.apply(), true);
  assert.equal(nodes['nav-pet']!.hidden, false);

  state.me = { isAdmin: false, canUsePet: false };
  assert.equal(access.allowsView('pet'), false);
  assert.equal(access.allowsView('tryon'), true);
  assert.equal(access.apply(), false);
  assert.equal(nodes['nav-pet']!.hidden, true);
  assert.equal(nodes['view-pet']!.hidden, true);

  state.me = { isAdmin: false, canUsePet: true };
  assert.equal(access.allowsView('pet'), true);
  assert.equal(access.apply(), true);
  assert.equal(nodes['nav-pet']!.hidden, false);

  state.me = { isAdmin: true, canUsePet: false };
  assert.equal(access.allowsView('pet'), true);
  assert.equal(access.apply(), true);
  assert.equal(nodes['nav-pet']!.hidden, false);
});
