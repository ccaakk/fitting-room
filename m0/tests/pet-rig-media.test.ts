import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { expectedBundleFiles } from '../src/pet/bundle.ts';
import type { PetActionSkinManifest } from '../src/pet/manifest.ts';
import { petRigMediaPath } from '../src/pet/rig/media.ts';
import { petSkinMediaPath } from '../src/pet/skins.ts';

function rigManifest(overrides: Partial<PetActionSkinManifest> = {}): PetActionSkinManifest {
  const base: PetActionSkinManifest = {
    schema: 1,
    id: 'pet-rig-a1b2c3',
    display_name: '2.5D',
    window: { w: 240, h: 320 },
    canvas: { w: 480, h: 640, baseline_y: 600, center_x: 240, align: 'canvas' },
    scale: 1,
    anchor: { bottom_y: 300 },
    head_box: [70, 10, 170, 90],
    mouth_point: [120, 80],
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion: {},
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3'] },
    frames: { idle_0: 'idle_0.png' },
    idle_cycle: ['idle_0'],
    actions: {},
    action_steps_ms: {},
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: 'pet-rig-a1b2c3', kind: 'pet-rig' },
    render: {
      kind: 'rig',
      version: 1,
      rig: 'rig.json',
      template: 'template.json',
      files: ['rig.json', 'template.json', 'body.png', 'expr_smile_head.png'],
      expressions: ['smile'],
      actions: ['idle', 'waving'],
      idle_step_ms: 200,
      action_steps_ms: { waving: 140 },
    },
  };
  return { ...base, ...overrides };
}

test('rig media resolves only declared files and json descriptors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-rig-media-'));
  const petsDir = join(dir, 'pets');
  try {
    const id = 'pet-rig-a1b2c3';
    const skinDir = join(petsDir, id);
    mkdirSync(skinDir, { recursive: true });
    const manifest = rigManifest();
    for (const name of ['pet.json', 'rig.json', 'template.json', 'body.png', 'idle_0.png', 'mini.png', 'expr_smile_head.png']) {
      writeFileSync(join(skinDir, name), name === 'pet.json' ? JSON.stringify(manifest) : name.endsWith('.json') ? '{}' : 'png');
    }
    writeFileSync(join(skinDir, 'secret.png'), 'unlisted');

    assert.equal(petSkinMediaPath(petsDir, id, 'rig'), join(skinDir, 'rig.json'));
    assert.equal(petSkinMediaPath(petsDir, id, 'template'), join(skinDir, 'template.json'));
    assert.equal(petSkinMediaPath(petsDir, id, 'body.png'), join(skinDir, 'body.png'));
    assert.equal(petSkinMediaPath(petsDir, id, 'expr_smile_head.png'), join(skinDir, 'expr_smile_head.png'));
    assert.equal(petSkinMediaPath(petsDir, id, 'idle_0'), join(skinDir, 'idle_0.png'));
    assert.equal(petSkinMediaPath(petsDir, id, 'mini'), join(skinDir, 'mini.png'));

    // 未在 render.files 里声明的文件、未知 key、路径穿越都不放行。
    assert.equal(petSkinMediaPath(petsDir, id, 'secret.png'), undefined);
    assert.equal(petSkinMediaPath(petsDir, id, 'nope'), undefined);
    assert.equal(petSkinMediaPath(petsDir, id, '../pet.json'), undefined);
    assert.equal(petSkinMediaPath(petsDir, id, 'source'), undefined);
    assert.equal(petRigMediaPath(manifest, skinDir, 'secret.png'), undefined);
    assert.equal(petRigMediaPath(rigManifest(), skinDir, 'rig'), join(skinDir, 'rig.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rig media rejects non-rig manifests and escaping paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-rig-media-'));
  try {
    const manifest = rigManifest();
    delete manifest.render;
    assert.equal(petRigMediaPath(manifest, dir, 'rig'), undefined);
    assert.equal(petRigMediaPath(manifest, dir, 'body.png'), undefined);

    const escaping = rigManifest({
      render: { ...rigManifest().render!, files: ['../secret.png'], rig: 'rig.json', template: 'template.json' },
    });
    assert.throws(() => expectedBundleFiles(escaping), /不合法/);
    assert.equal(petRigMediaPath(escaping, dir, '../secret.png'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expectedBundleFiles includes render files and validates them', () => {
  const names = expectedBundleFiles(rigManifest());
  assert.deepEqual(names.sort(), [
    'body.png',
    'expr_smile_head.png',
    'idle_0.png',
    'mini.png',
    'pet.json',
    'rig.json',
    'template.json',
  ]);
  const missingRig = rigManifest({
    render: { ...rigManifest().render!, files: ['template.json', 'body.png'] },
  });
  assert.throws(() => expectedBundleFiles(missingRig), /缺少文件声明/);
  const petJsonFile = rigManifest({
    render: { ...rigManifest().render!, files: ['rig.json', 'template.json', 'pet.json'] },
  });
  assert.throws(() => expectedBundleFiles(petJsonFile), /不合法/);
});
