import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  LookSetStore,
  MAX_PREBUY_CANDIDATES,
  isLookSetId,
  isOotdPlanSet,
  isShotSlot,
  lookSetSlotFile,
  PREBUY_CANDIDATE_IDS,
  shotSlotOfSpriteGifSlot,
  shotSlotOfSpriteSlot,
  shotSpriteGifSlot,
  shotSpriteSlot,
  type CandidateGarment,
  type OotdPlanSet,
  type OotdSet,
  type OotdSpriteMeta,
  type PrebuySet,
} from '../src/looksets.ts';

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'fitting-looksets-'));
}

const candidate: CandidateGarment = {
  subcategory: 'tshirt',
  category: 'tops',
  color: '黑色',
  pattern: '纯色',
  source: 'vision',
};

function fixedClock(iso: string): () => Date {
  return () => new Date(iso);
}

test('lookset store creates a prebuy set with its candidate image and persists it', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T10:00:00.000Z') });
    const set = store.createPrebuy({ candidate, candidateImage: Buffer.from('candidate-bytes') });

    assert.match(set.id, /^lookset-[a-z0-9]+$/);
    assert.equal(set.kind, 'prebuy');
    assert.equal(set.candidate.subcategory, 'tshirt');
    assert.equal(set.candidate.category, 'tops');
    assert.equal(set.candidate.source, 'vision');
    assert.deepEqual(set.proposals, []);
    assert.deepEqual(set.looks, []);
    assert.equal(set.createdAt, '2026-12-26T10:00:00.000Z');

    const reloaded = new LookSetStore(root).get(set.id) as PrebuySet;
    assert.equal(reloaded.kind, 'prebuy');
    assert.equal(reloaded.candidate.color, '黑色');
    assert.equal(readFileSync(store.slotPath(set.id, 'candidate'), 'utf8'), 'candidate-bytes');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store creates a prebuy set with multiple candidates and mirrors the selected image', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T10:00:00.000Z') });
    const jeans: CandidateGarment = {
      subcategory: 'jeans',
      category: 'bottoms',
      color: '蓝色',
      source: 'vision',
    };
    const set = store.createPrebuy({
      candidates: [
        { candidate, image: Buffer.from('shirt-bytes'), cropped: true, garmentAttributes: { fit: 'loose' } },
        { candidate: jeans, image: Buffer.from('jeans-bytes'), cropped: true },
      ],
      selectedIndex: 1,
    });

    assert.equal(set.candidate.subcategory, 'jeans');
    assert.equal(set.selectedCandidateId, 'candidate-2');
    assert.deepEqual(set.candidates?.map((item) => item.id), ['candidate-1', 'candidate-2']);
    assert.equal(set.candidates?.[0]?.garmentAttributes?.fit, 'loose');
    assert.equal(readFileSync(store.slotPath(set.id, 'candidate-1'), 'utf8'), 'shirt-bytes');
    assert.equal(readFileSync(store.slotPath(set.id, 'candidate-2'), 'utf8'), 'jeans-bytes');
    assert.equal(readFileSync(store.slotPath(set.id, 'candidate'), 'utf8'), 'jeans-bytes');

    const reloaded = new LookSetStore(root).get(set.id) as PrebuySet;
    assert.equal(reloaded.selectedCandidateId, 'candidate-2');
    assert.equal(reloaded.candidates?.[1]?.candidate.subcategory, 'jeans');
    assert.throws(
      () => store.createPrebuy({ candidates: [] }),
      /至少|最多|候选/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store keeps the legacy single-candidate prebuy input as one numbered option', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root);
    const set = store.createPrebuy({ candidate, candidateImage: Buffer.from('candidate-bytes') });
    assert.equal(set.selectedCandidateId, 'candidate-1');
    assert.deepEqual(set.candidates?.map((item) => item.id), ['candidate-1']);
    assert.equal(set.candidates?.[0]?.cropped, false);
    assert.equal(readFileSync(store.slotPath(set.id, 'candidate-1'), 'utf8'), 'candidate-bytes');
    assert.equal(readFileSync(store.slotPath(set.id, 'candidate'), 'utf8'), 'candidate-bytes');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store creates an OOTD draft without shots and finds it by source run', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T10:00:00.000Z') });
    const set = store.createOotd({
      sourceRunId: 'run-abc',
      personName: '小缪',
      sourceImage: Buffer.from('source-bytes'),
    });

    assert.equal(set.kind, 'ootd');
    assert.equal(set.mode, 'plan');
    assert.equal(set.sourceRunId, 'run-abc');
    assert.equal(set.personName, '小缪');
    assert.deepEqual(set.proposals, []);
    assert.deepEqual(set.shots, []);

    const found = store.findOotdBySourceRun('run-abc') as OotdSet;
    assert.equal(found.id, set.id);
    assert.equal(readFileSync(store.slotPath(set.id, 'source'), 'utf8'), 'source-bytes');
    assert.equal(store.findOotdBySourceRun('run-missing'), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store keeps the model personId on OOTD drafts only when given', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T10:00:00.000Z') });
    const withPerson = store.createOotd({
      sourceRunId: 'run-with-person',
      personId: 'model-abc',
      sourceImage: Buffer.from('source-bytes'),
    });
    assert.equal(withPerson.personId, 'model-abc');
    const reloaded = store.get(withPerson.id) as OotdPlanSet;
    assert.equal(reloaded.personId, 'model-abc');

    const withoutPerson = store.createOotd({
      sourceRunId: 'run-without-person',
      sourceImage: Buffer.from('source-bytes'),
    });
    assert.equal(Object.hasOwn(withoutPerson, 'personId'), false);
    const manifest = JSON.parse(readFileSync(join(root, withoutPerson.id, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(Object.hasOwn(manifest, 'personId'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store only accepts safe ids and allowlisted slots', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root);
    assert.equal(isLookSetId('lookset-abc123'), true);
    assert.equal(isLookSetId('../escape'), false);
    assert.equal(isLookSetId('lookset-abc/../../x'), false);
    assert.equal(lookSetSlotFile('candidate'), 'candidate.jpg');
    assert.equal(MAX_PREBUY_CANDIDATES, 10);
    for (const id of PREBUY_CANDIDATE_IDS) {
      assert.equal(lookSetSlotFile(id), `${id}.jpg`);
    }
    assert.equal(lookSetSlotFile('candidate-0'), undefined);
    assert.equal(lookSetSlotFile('candidate-11'), undefined);
    assert.equal(lookSetSlotFile('look-2'), 'look-2.jpg');
    assert.equal(lookSetSlotFile('shot-cafe'), 'shot-cafe.jpg');
    assert.equal(lookSetSlotFile('shot-1'), 'shot-1.jpg');
    assert.equal(lookSetSlotFile('shot-4'), 'shot-4.jpg');
    assert.equal(lookSetSlotFile('card'), 'card-v2.png');
    assert.equal(lookSetSlotFile('card-plan'), 'card-v3.png');
    assert.equal(lookSetSlotFile('card-anim'), 'card-anim.webp');
    assert.equal(lookSetSlotFile('../../secret'), undefined);
    assert.equal(lookSetSlotFile('manifest'), undefined);

    assert.throws(() => store.slotPath('../escape', 'candidate'), /无效的搭配集 ID/);
    assert.throws(() => store.slotPath('lookset-abc123', '../secret'), /无效的图片槽位/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store updates manifests atomically and advances updatedAt', () => {
  const root = tempRoot();
  try {
    let now = '2026-12-26T10:00:00.000Z';
    const store = new LookSetStore(root, { now: () => new Date(now) });
    const set = store.createPrebuy({ candidate, candidateImage: Buffer.from('x') });

    now = '2026-12-26T10:01:00.000Z';
    const updated = store.update(set.id, (current) => {
      assert.equal(current.kind, 'prebuy');
      return {
        ...current,
        proposals: [
          {
            id: 'proposal-1',
            title: '通勤',
            reason: '黑白配',
            source: 'model',
            items: [{ itemId: 'wd-1', variantId: 'main' }],
          },
        ],
      } as PrebuySet;
    });
    assert.equal(updated.updatedAt, '2026-12-26T10:01:00.000Z');
    assert.equal(store.get(set.id)?.kind, 'prebuy');
    const reloaded = store.get(set.id) as PrebuySet;
    assert.equal(reloaded.proposals.length, 1);
    assert.equal(reloaded.proposals[0]!.reason, '黑白配');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store marks stale running jobs and items as failed', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T11:00:00.000Z') });
    const created = store.createOotd({ sourceRunId: 'run-1', sourceImage: Buffer.from('x') });
    const { mode: _mode, ...legacyBase } = created;
    store.save({
      ...legacyBase,
      job: {
        id: 'job-1',
        operation: 'shots',
        status: 'running',
        startedAt: '2026-12-26T10:00:00.000Z',
      },
      shots: [
        { sceneId: 'street', slot: 'shot-street', status: 'succeeded', runId: 'shot-1' },
        { sceneId: 'cafe', slot: 'shot-cafe', status: 'running', runId: 'shot-2' },
        { sceneId: 'studio', slot: 'shot-studio', status: 'waiting' },
      ],
    } as OotdSet);

    assert.equal(store.markStaleJobs(), 1);
    const reloaded = store.get(created.id) as OotdSet;
    assert.equal(reloaded.job?.status, 'failed');
    assert.match(reloaded.job?.error ?? '', /重启/);
    assert.equal(reloaded.shots[0]!.status, 'succeeded');
    assert.equal(reloaded.shots[1]!.status, 'failed');
    assert.equal(reloaded.shots[2]!.status, 'failed');
    assert.equal(store.markStaleJobs(), 0, '已处理过的任务不再重复标记');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store marks a stale plan job failed without touching proposals or shots', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T11:00:00.000Z') });
    const set = store.createOotd({ sourceRunId: 'run-plan', sourceImage: Buffer.from('x') });
    store.save({
      ...set,
      proposals: [
        {
          id: 'plan-1',
          slot: 'shot-1',
          title: '街头',
          labelEn: 'STREET',
          scene: '街道',
          pose: '走路',
          composition: { framing: '全身', subjectScale: '居中', cameraAngle: '平视', lensLook: '街拍' },
          lighting: '日光',
          prompt: 'A natural street photograph of the person walking toward the camera in soft daylight.',
        },
      ],
      job: { id: 'job-plan', operation: 'plan', status: 'running', startedAt: '2026-12-26T10:00:00.000Z' },
    });

    assert.equal(store.markStaleJobs(), 1);
    const reloaded = store.get(set.id) as OotdPlanSet;
    assert.equal(reloaded.job?.status, 'failed');
    assert.equal(reloaded.mode, 'plan');
    assert.equal(reloaded.proposals.length, 1);
    assert.deepEqual(reloaded.shots, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store lists valid sets newest first and skips corrupt directories', () => {
  const root = tempRoot();
  try {
    let now = '2026-12-26T10:00:00.000Z';
    const store = new LookSetStore(root, { now: () => new Date(now) });
    const first = store.createPrebuy({ candidate, candidateImage: Buffer.from('a') });
    now = '2026-12-26T10:05:00.000Z';
    const second = store.createOotd({ sourceRunId: 'run-2', sourceImage: Buffer.from('b') });

    mkdirSync(join(root, 'lookset-corrupt'), { recursive: true });
    writeFileSync(join(root, 'lookset-corrupt', 'manifest.json'), '{bad json', 'utf8');
    mkdirSync(join(root, 'not-a-set'), { recursive: true });

    const all = store.list();
    assert.deepEqual(
      all.map((item) => item.id),
      [second.id, first.id],
    );
    assert.deepEqual(
      store.list('prebuy').map((item) => item.id),
      [first.id],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store removes a set and reports missing updates', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root);
    const set = store.createPrebuy({ candidate, candidateImage: Buffer.from('a') });
    assert.equal(existsSync(join(root, set.id)), true);
    store.remove(set.id);
    assert.equal(existsSync(join(root, set.id)), false);
    assert.equal(store.get(set.id), undefined);
    assert.throws(() => store.update(set.id, (current) => current), /不存在/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ootd set manifest keeps plan run ids across updates', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T10:00:00.000Z') });
    const set = store.createOotd({ sourceRunId: 'run-plan', sourceImage: Buffer.from('s') });
    assert.equal(set.planRunIds, undefined);

    store.update(set.id, (current) => {
      assert.equal(isOotdPlanSet(current), true);
      if (!isOotdPlanSet(current)) return current;
      return { ...current, planRunIds: ['vision-1', 'vision-2'] };
    });
    const reloaded = store.get(set.id) as OotdPlanSet;
    assert.deepEqual(reloaded.planRunIds, ['vision-1', 'vision-2']);

    const manifest = JSON.parse(readFileSync(join(root, set.id, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(manifest.planRunIds, ['vision-1', 'vision-2']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store keeps the OOTD image size locked at creation', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T12:00:00.000Z') });
    const set = store.createOotd({
      sourceRunId: 'run-1',
      sourceImage: Buffer.from('source'),
      imageSize: { resolution: '4K', aspectRatio: '16:9' },
    });
    assert.deepEqual(set.imageSize, { resolution: '4K', aspectRatio: '16:9' });
    const reloaded = new LookSetStore(root).get(set.id) as OotdPlanSet;
    assert.deepEqual(reloaded.imageSize, { resolution: '4K', aspectRatio: '16:9' });

    const legacy = store.createOotd({ sourceRunId: 'run-2', sourceImage: Buffer.from('source') });
    assert.equal('imageSize' in legacy, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lookset store maps per-shot sprite slots and only allows sprite slots for shot slots', () => {
  assert.equal(shotSpriteSlot('shot-1'), 'shot-1-sprite');
  assert.equal(shotSpriteSlot('shot-street'), 'shot-street-sprite');
  assert.equal(shotSlotOfSpriteSlot('shot-1-sprite'), 'shot-1');
  assert.equal(shotSlotOfSpriteSlot('shot-cafe-sprite'), 'shot-cafe');
  assert.equal(shotSlotOfSpriteSlot('shot-5-sprite'), undefined);
  assert.equal(shotSlotOfSpriteSlot('shot-1'), undefined);
  assert.equal(shotSlotOfSpriteSlot('card-anim'), undefined);
  for (const slot of ['shot-1', 'shot-4', 'shot-street', 'shot-cafe', 'shot-studio'] as const) {
    assert.equal(isShotSlot(slot), true);
    assert.equal(isShotSlot(shotSpriteSlot(slot)), false);
    assert.equal(lookSetSlotFile(shotSpriteSlot(slot)), `${slot}-sprite.png`);
    assert.equal(lookSetSlotFile(shotSpriteGifSlot(slot)), `${slot}-sprite.gif`);
    assert.equal(shotSlotOfSpriteGifSlot(shotSpriteGifSlot(slot)), slot);
    assert.equal(shotSlotOfSpriteSlot(shotSpriteGifSlot(slot)), undefined);
    assert.equal(shotSlotOfSpriteGifSlot(shotSpriteSlot(slot)), undefined);
  }
  assert.equal(shotSlotOfSpriteGifSlot('shot-5-sprite-gif'), undefined);
  assert.equal(shotSlotOfSpriteGifSlot('shot-1-sprite-gif'), 'shot-1');
  assert.equal(shotSlotOfSpriteGifSlot('shot-1'), undefined);
});

test('lookset store marks a stale sprite job failed without touching shots or keeping sprite meta', () => {
  const root = tempRoot();
  try {
    const store = new LookSetStore(root, { now: fixedClock('2026-12-26T11:00:00.000Z') });
    const set = store.createOotd({ sourceRunId: 'run-sprite', sourceImage: Buffer.from('x') });
    const sprites: Record<string, OotdSpriteMeta> = {
      'shot-1': {
        inputKey: 'k1',
        cols: 3,
        rows: 2,
        frameMs: 220,
        width: 2048,
        height: 2048,
        generatedAt: '2026-12-26T09:00:00.000Z',
        runId: 'sprite-run-1',
      },
    };
    store.save({
      ...set,
      shots: [
        { sceneId: 'street', slot: 'shot-street', status: 'succeeded', runId: 'shot-run-1' },
        { sceneId: 'cafe', slot: 'shot-cafe', status: 'running' },
      ],
      shotSprites: sprites,
      job: {
        id: 'job-sprite',
        operation: 'sprite',
        status: 'running',
        startedAt: '2026-12-26T10:00:00.000Z',
        slot: 'shot-1',
      },
    } as never);

    assert.equal(store.markStaleJobs(), 1);
    const reloaded = store.get(set.id) as OotdSet;
    assert.equal(reloaded.job?.status, 'failed');
    assert.equal(reloaded.job?.slot, 'shot-1');
    assert.match(reloaded.job?.error ?? '', /重启/);
    assert.deepEqual(reloaded.shotSprites, sprites);
    assert.equal(reloaded.shots[0]!.status, 'succeeded');
    assert.equal(reloaded.shots[1]!.status, 'running', '精灵图任务中断不应改写多拍图状态');
    assert.equal(store.markStaleJobs(), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
