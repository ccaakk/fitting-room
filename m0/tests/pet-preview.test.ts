import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPetSkin, completePetSkin, markPetSkinRunning } from '../src/pet/skins.ts';
import type { PetActionSkinManifest } from '../src/pet/manifest.ts';
import { petSkinPayload } from '../src/pet/presenter.ts';
import { routePetBearer, type PetHttpContext } from '../src/pet/routes.ts';
import { sendPetSkinPreview } from '../src/pet/preview-route.ts';

function sampleManifest(id: string): PetActionSkinManifest {
  return {
    schema: 1,
    id,
    display_name: '预览皮肤',
    window: { w: 240, h: 320 },
    canvas: { w: 480, h: 640, baseline_y: 600, center_x: 240, align: 'canvas' },
    scale: 1,
    anchor: { bottom_y: 300 },
    head_box: [90, 100, 150, 160],
    mouth_point: [120, 140],
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion: { idle_step_ms: 360, action_step_ms: 140 },
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3'] },
    frames: { idle_0: 'idle_0.png', waving_0: 'waving_0.png' },
    idle_cycle: ['idle_0'],
    actions: { waving: ['waving_0'] },
    action_steps_ms: { waving: 150 },
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: id, kind: 'pet-action-sheet' },
  };
}

function fakeContext(method: string, path: string) {
  const files: string[] = [];
  const errors: Array<{ status: number; error: string }> = [];
  const ctx: PetHttpContext = {
    method,
    path,
    url: new URL(`http://local${path}`),
    readJsonObject: async () => ({}),
    sendJson: (status, body) => errors.push({ status, error: String((body as { error?: unknown }).error ?? '') }),
    sendText: (status, text) => errors.push({ status, error: text }),
    sendFile: (filePath) => files.push(filePath),
    sendZip: () => {},
  };
  return { ctx, files, errors };
}

test('成品皮肤 JSON 带 previewUrl，未完成的皮肤不带', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-preview-'));
  const petsDir = join(dir, 'pets');
  try {
    const id = 'pet-preview-a1b2c3';
    const created = createPetSkin(petsDir, { id, displayName: '预览皮肤', sourceRunId: 'run-source' });
    assert.equal('previewUrl' in petSkinPayload(created), false);
    markPetSkinRunning(petsDir, id);
    const manifest = sampleManifest(id);
    const files = new Map([
      ['idle_0.png', Buffer.from('idle-bytes')],
      ['waving_0.png', Buffer.from('wave-bytes')],
      ['mini.png', Buffer.from('mini-bytes')],
    ]);
    const done = completePetSkin(petsDir, id, { manifest, files });
    assert.equal(petSkinPayload(done).previewUrl, `/api/pet/skins/${id}/preview`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bearer 只读路由可取成品皮肤预览图，他人目录拿不到', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-preview-http-'));
  const alicePets = join(dir, 'alice');
  const bobPets = join(dir, 'bob');
  try {
    const id = 'pet-preview-a1b2c3';
    createPetSkin(alicePets, { id, displayName: '预览皮肤', sourceRunId: 'run-source' });
    markPetSkinRunning(alicePets, id);
    const files = new Map([
      ['idle_0.png', Buffer.from('idle-bytes')],
      ['waving_0.png', Buffer.from('wave-bytes')],
      ['mini.png', Buffer.from('mini-bytes')],
    ]);
    completePetSkin(alicePets, id, { manifest: sampleManifest(id), files });

    const alice = fakeContext('GET', `/api/pet/skins/${id}/preview`);
    await routePetBearer(alice.ctx, { petsDir: alicePets } as never);
    assert.equal(alice.files.length, 1);
    assert.equal(readFileSync(alice.files[0]!, 'utf8'), 'idle-bytes');

    const bob = fakeContext('GET', `/api/pet/skins/${id}/preview`);
    await assert.rejects(
      async () => routePetBearer(bob.ctx, { petsDir: bobPets } as never),
      (error: { status?: number }) => error.status === 404,
    );
    assert.equal(bob.files.length, 0);

    const missing = fakeContext('GET', '/api/pet/skins/pet-missing-a1b2c3/preview');
    await assert.rejects(
      async () => sendPetSkinPreview(missing.ctx, alicePets, 'pet-missing-a1b2c3'),
      /预览/,
    );
    assert.deepEqual(missing.files, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});