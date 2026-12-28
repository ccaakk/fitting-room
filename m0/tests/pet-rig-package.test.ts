import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { packageRigSkin } from '../src/pet/rig/package.ts';
import type { PetRigWorkerResponse } from '../src/pet/rig/types.ts';
import { completePetSkin, createPetSkin, getPetSkin } from '../src/pet/skins.ts';

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function workerTemplate(): Record<string, unknown> {
  return {
    version: 1,
    name: 'front-fullbody-v1',
    canvas: { w: 480, h: 640, baseline_y: 600, window: { w: 240, h: 320 } },
    bones: [
      { id: 'root', parent: null, at: [0.5, 0.9375] },
      { id: 'torso', parent: 'root', at: [0.5, 0.45] },
    ],
    parts: [
      { id: 'body', bone: 'root', z: 10 },
      { id: 'head', bone: 'torso', z: 30 },
    ],
    actions: {
      idle: { loop: true, duration: 1000, tracks: {} },
      waving: { loop: false, duration: 800, tracks: {} },
      jumping: { loop: false, duration: 600, tracks: {} },
      click: { loop: false, duration: 500, tracks: {} },
      run_left: { loop: true, duration: 600, tracks: {} },
      run_right: { loop: true, duration: 600, tracks: {} },
    },
  };
}

function workerResponse(overrides: Partial<PetRigWorkerResponse> = {}): PetRigWorkerResponse {
  const base: PetRigWorkerResponse = {
    v: 1,
    rig: {
      textures: {
        body: 'body.png',
        head: 'head.png',
        eye_l: 'eye_l.png',
        eye_r: 'eye_r.png',
      },
      pivots: { root: [240, 600], head: [240, 180] },
      face: {
        eye_left: { center: [0.48, 0.14], gaze_max: [2.2, 1.2], blink_scale: 0.1 },
        eye_right: { center: [0.52, 0.14], gaze_max: [2.2, 1.2], blink_scale: 0.1 },
      },
      expressions: {
        smile: {
          textures: { head: 'expr_smile_head.png', eye_l: 'expr_smile_eye_l.png', eye_r: 'expr_smile_eye_r.png' },
        },
      },
    },
    template: workerTemplate(),
    files: {
      'body.png': b64('body'),
      'head.png': b64('head'),
      'eye_l.png': b64('eye_l'),
      'eye_r.png': b64('eye_r'),
      'expr_smile_head.png': b64('smile-head'),
      'expr_smile_eye_l.png': b64('smile-eye-l'),
      'expr_smile_eye_r.png': b64('smile-eye-r'),
      'idle_0.png': b64('idle-0'),
      'mini.png': b64('mini'),
    },
    layout: { head_box: [70, 10, 170, 90], mouth_point: [120, 80] },
    report: { garmentType: 'dress' },
  };
  return { ...base, ...overrides };
}

test('packageRigSkin accepts optional parts omitted from rig textures', () => {
  const base = workerResponse();
  const template = {
    ...workerTemplate(),
    bones: [
      { id: 'root', parent: null, at: [0.5, 0.9375] },
      { id: 'torso', parent: 'root', at: [0.5, 0.45] },
      { id: 'arm_r_lower', parent: 'torso', at: [0.63, 0.43] },
    ],
    parts: [
      { id: 'body', bone: 'root', z: 10 },
      { id: 'arm_r_lower', bone: 'arm_r_lower', z: 23, optional: true },
      { id: 'head', bone: 'torso', z: 30 },
    ],
  };
  const worker: PetRigWorkerResponse = {
    ...base,
    template,
    rig: {
      ...base.rig,
      textures: { body: 'body.png', head: 'head.png', eye_l: 'eye_l.png', eye_r: 'eye_r.png' },
    },
  };
  const { manifest, files } = packageRigSkin({ worker, skinId: 'pet-opt-1', displayName: '可选部件' });
  assert.equal(manifest.render?.files.includes('arm_r_lower.png'), false);
  const rigJson = JSON.parse(files.get('rig.json')!.toString('utf8'));
  assert.equal(rigJson.textures.arm_r_lower, undefined);
  assert.equal(JSON.parse(files.get('template.json')!.toString('utf8')).parts[1].optional, true);
});

test('packageRigSkin builds a schema-1 compatible manifest with render descriptor', () => {
  const { manifest, files } = packageRigSkin({
    worker: workerResponse(),
    skinId: 'pet-rig-a1b2c3',
    displayName: '藏青连衣裙 2.5D',
  });
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.id, 'pet-rig-a1b2c3');
  assert.equal(manifest.display_name, '藏青连衣裙 2.5D');
  assert.deepEqual(manifest.canvas, { w: 480, h: 640, baseline_y: 600, center_x: 240, align: 'canvas' });
  assert.deepEqual(manifest.window, { w: 240, h: 320 });
  assert.deepEqual(manifest.head_box, [70, 10, 170, 90]);
  assert.deepEqual(manifest.mouth_point, [120, 80]);
  assert.deepEqual(manifest.frames, { idle_0: 'idle_0.png' });
  assert.deepEqual(manifest.idle_cycle, ['idle_0']);
  assert.equal(manifest.mini, 'mini.png');
  assert.equal(manifest.source.kind, 'pet-rig');
  assert.equal(manifest.motion.bob_px, 0);
  assert.equal(manifest.motion.idle_step_ms, 200);
  const render = manifest.render;
  assert.ok(render);
  assert.equal(render.kind, 'rig');
  assert.equal(render.rig, 'rig.json');
  assert.equal(render.template, 'template.json');
  assert.deepEqual(render.actions, ['idle', 'waving', 'jumping', 'click', 'run_left', 'run_right']);
  assert.deepEqual(render.expressions, ['smile']);
  assert.equal(render.idle_step_ms, 200);
  assert.deepEqual(render.action_steps_ms, { waving: 140, jumping: 110, click: 110, run_left: 140, run_right: 140 });
  assert.deepEqual(render.files, [
    'rig.json',
    'template.json',
    'body.png',
    'expr_smile_eye_l.png',
    'expr_smile_eye_r.png',
    'expr_smile_head.png',
    'eye_l.png',
    'eye_r.png',
    'head.png',
  ]);
  // idle_0.png 和 mini.png 由 frames/mini 声明，不重复放进 render.files。
  assert.equal(render.files.includes('idle_0.png'), false);
  assert.equal(render.files.includes('mini.png'), false);

  const rigJson = JSON.parse(files.get('rig.json')!.toString('utf8'));
  assert.equal(rigJson.id, 'pet-rig-a1b2c3');
  assert.equal(rigJson.template, 'template.json');
  assert.deepEqual(rigJson.textures, workerResponse().rig.textures);
  assert.deepEqual(rigJson.expressions, workerResponse().rig.expressions);
  assert.equal(rigJson.source.provider, 'fitting-room');
  const templateJson = JSON.parse(files.get('template.json')!.toString('utf8'));
  assert.equal(templateJson.name, 'front-fullbody-v1');
});

test('rig skin completes into a flat zip bundle with exact members and media', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fitting-pet-rig-'));
  const petsDir = join(dir, 'pets');
  try {
    const id = 'pet-rig-a1b2c3';
    createPetSkin(petsDir, {
      id,
      displayName: '2.5D 桌宠',
      sourceRunId: 'run-source',
      sourceKind: 'history',
      sourceLabel: '试衣结果',
      renderKind: 'rig',
    });
    assert.equal(getPetSkin(petsDir, id)?.renderKind, 'rig');
    const { manifest, files } = packageRigSkin({ worker: workerResponse(), skinId: id, displayName: '2.5D 桌宠' });
    const done = completePetSkin(petsDir, id, { manifest, files, runId: 'rig-run-1', estimatedCostCny: 0.5, actualCostCny: 0.4 });
    assert.equal(done.status, 'succeeded');
    assert.equal(done.renderKind, 'rig');
    assert.deepEqual(done.frameKeys, ['idle_0']);
    assert.deepEqual(done.render, manifest.render);

    const skinDir = join(petsDir, id);
    for (const name of ['pet.json', 'rig.json', 'template.json', 'source.png']) {
      if (name === 'source.png') continue;
      assert.ok(readFileSync(join(skinDir, name)).length > 0, `应写出 ${name}`);
    }
    const petJson = JSON.parse(readFileSync(join(skinDir, 'pet.json'), 'utf8'));
    assert.equal(petJson.render.kind, 'rig');

    const raw = readFileSync(join(skinDir, 'bundle.zip'));
    const entries = unzipSync(new Uint8Array(raw));
    assert.deepEqual(Object.keys(entries).sort(), [
      'body.png',
      'expr_smile_eye_l.png',
      'expr_smile_eye_r.png',
      'expr_smile_head.png',
      'eye_l.png',
      'eye_r.png',
      'head.png',
      'idle_0.png',
      'mini.png',
      'pet.json',
      'rig.json',
      'template.json',
    ]);
    const manifestFromZip = JSON.parse(strFromU8(entries['pet.json']!));
    assert.equal(manifestFromZip.render.kind, 'rig');
    assert.equal(Buffer.from(entries['body.png']!).toString('utf8'), 'body');
    assert.equal(JSON.parse(strFromU8(entries['rig.json']!)).textures.head, 'head.png');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function assertRejects(worker: PetRigWorkerResponse, pattern: RegExp): void {
  assert.throws(() => packageRigSkin({ worker, skinId: 'pet-rig-a1b2c3', displayName: 'x' }), pattern);
}

test('packageRigSkin rejects malformed worker output', () => {
  assertRejects(workerResponse({ v: 2 as 1 }), /版本/);
  assertRejects(workerResponse({ rig: undefined as never }), /缺少 rig/);

  const nested = workerResponse();
  nested.files['parts/body.png'] = b64('x');
  assertRejects(nested, /文件名不合法/);

  const missingTexture = workerResponse();
  delete missingTexture.files['head.png'];
  assertRejects(missingTexture, /缺少贴图文件/);

  const missingIdle = workerResponse();
  delete missingIdle.files['idle_0.png'];
  assertRejects(missingIdle, /缺少皮肤文件/);

  const badExpr = workerResponse();
  badExpr.rig.expressions = { smile: { textures: { head: 'expr_smile_head.png', eye_l: 'expr_smile_eye_l.png' } } };
  assertRejects(badExpr, /缺少 eye_r 贴图/);

  const missingExprFile = workerResponse();
  delete missingExprFile.files['expr_smile_eye_r.png'];
  assertRejects(missingExprFile, /缺少贴图文件/);

  const badTemplate = workerResponse();
  badTemplate.template = { ...workerTemplate(), actions: { waving: {} } };
  assertRejects(badTemplate, /缺少 idle/);

  const badCanvas = workerResponse();
  badCanvas.template = { ...workerTemplate(), canvas: { w: 300, h: 300, baseline_y: 280 } };
  assertRejects(badCanvas, /画布/);

  const badLayout = workerResponse();
  badLayout.layout = { head_box: [10, 10, 10, 20], mouth_point: [1, 2] };
  assertRejects(badLayout, /布局/);

  // 空 base64 内容也拒绝。
  const emptyBytes = workerResponse();
  emptyBytes.files['body.png'] = '';
  assertRejects(emptyBytes, /内容为空/);
});
