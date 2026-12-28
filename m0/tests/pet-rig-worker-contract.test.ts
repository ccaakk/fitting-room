import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeGeometry } from '../src/pet/rig/geometry.ts';
import { packageRigSkin } from '../src/pet/rig/package.ts';
import { PET_RIG_CANVAS, PET_RIG_WINDOW, type PetRigWorkerRequest, type PetRigWorkerResponse } from '../src/pet/rig/types.ts';

const M0 = join(import.meta.dirname, '..');

interface ContractFixture {
  request: PetRigWorkerRequest;
  response: Omit<PetRigWorkerResponse, 'template'> & { template_name: string };
}

function readFixture(): ContractFixture {
  return JSON.parse(readFileSync(join(M0, 'tests/fixtures/pet-rig-worker-contract.json'), 'utf8')) as ContractFixture;
}

function readSharedTemplate(): Record<string, unknown> {
  const path = join(M0, 'deploy/rigfit/rigfit/template.json');
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

test('rigfit worker contract fixture matches TS request/worker response types', () => {
  const fixture = readFixture();
  const req = fixture.request;
  assert.equal(req.v, 1);
  assert.match(req.skin.id, /^pet-rig-[a-z0-9-]+$/);
  assert.equal(req.canvas.w, PET_RIG_CANVAS.w);
  assert.equal(req.canvas.h, PET_RIG_CANVAS.h);
  assert.equal(req.canvas.baseline_y, PET_RIG_CANVAS.baseline_y);
  assert.equal(req.window.w, PET_RIG_WINDOW.w);
  assert.equal(req.window.h, PET_RIG_WINDOW.h);
  assert.ok(Buffer.from(req.rigPlatePngBase64, 'base64').length > 0);
  const geometry = normalizeGeometry(req.geometry);
  assert.equal(geometry.garmentType, 'dress');
  assert.deepEqual(geometry._fallbacks, []);
  assert.equal(req.expressions[0]!.name, 'smile');
  assert.ok(Buffer.from(req.expressions[0]!.pngBase64, 'base64').length > 0);

  const template = readSharedTemplate();
  assert.equal(template.name, fixture.response.template_name);
  assert.equal(fixture.response.v, 1);
  assert.match(String(fixture.response.layout.mouth_point[0]), /\d/);
  for (const name of Object.keys(fixture.response.files)) {
    assert.match(name, /^[a-z0-9_]+\.png$/);
  }
});

test('worker response fixture packages into a valid rig skin manifest', () => {
  const fixture = readFixture();
  const template = readSharedTemplate();
  const response: PetRigWorkerResponse = { ...fixture.response, template };
  const { manifest, files } = packageRigSkin({
    worker: response,
    skinId: fixture.request.skin.id,
    displayName: fixture.request.skin.name,
  });
  assert.equal(manifest.render?.kind, 'rig');
  assert.deepEqual(manifest.render?.actions, ['idle', 'waving', 'jumping', 'click', 'run_left', 'run_right']);
  assert.deepEqual(manifest.render?.expressions, ['smile']);
  assert.equal(manifest.head_box[2]! > manifest.head_box[0]!, true);
  for (const name of manifest.render!.files) {
    assert.equal(files.has(name), true, `打包后应有 ${name}`);
  }
  assert.equal(files.has('idle_0.png'), true);
  assert.equal(files.has('mini.png'), true);
  const rigJson = JSON.parse(files.get('rig.json')!.toString('utf8'));
  assert.equal(rigJson.id, fixture.request.skin.id);
  assert.deepEqual(rigJson.face, fixture.response.rig.face);
});
