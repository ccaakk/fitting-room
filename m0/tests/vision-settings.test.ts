import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { visionEstimateCostCny, type RelayConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import {
  DbRelaySettingsStore,
  mergeRelaySettings,
  RelaySettingsStore,
  resolveRelayConfig,
} from '../src/settings.ts';

const DEFAULTS: RelayConfig = {
  apiKey: 'env-key-123456',
  baseUrl: 'https://api.lk888.ai',
  model: 'tt-image-2.5',
  version: 'flare',
  protocol: 'media',
  unitCostCny: 0.05,
};

test('visionModel override merges, clears and resolves over env defaults', () => {
  const saved = mergeRelaySettings({}, { visionModel: ' gemini-2.5-flash ' });
  assert.deepEqual(saved, { visionModel: 'gemini-2.5-flash' });

  const cleared = mergeRelaySettings(saved, { visionModel: '' });
  assert.equal('visionModel' in cleared, false);

  assert.equal(resolveRelayConfig(DEFAULTS, {}).visionModel, undefined);
  assert.equal(
    resolveRelayConfig({ ...DEFAULTS, visionModel: 'env-vision' }, {}).visionModel,
    'env-vision',
  );
  const override = resolveRelayConfig({ ...DEFAULTS, visionModel: 'env-vision' }, { visionModel: 'gemini-2.5-flash' });
  assert.equal(override.visionModel, 'gemini-2.5-flash');
  assert.equal(override.model, DEFAULTS.model);

  assert.throws(() => mergeRelaySettings({}, { visionModel: 'bad model' }), /空白/);
});

test('visionEstimateCostCny defaults to 0.05 and honours a configured unit cost', () => {
  assert.equal(visionEstimateCostCny(DEFAULTS), 0.05);
  assert.equal(visionEstimateCostCny({ ...DEFAULTS, visionUnitCostCny: 0.12 }), 0.12);
});

test('visionModel persists through file and db stores and rejects non-text values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-settings-'));
  const file = join(dir, 'settings.local.json');
  const db = openDb(':memory:');
  try {
    const fileStore = new RelaySettingsStore(file, DEFAULTS);
    const dbStore = new DbRelaySettingsStore(db, DEFAULTS);
    for (const store of [fileStore, dbStore]) {
      store.update({ visionModel: 'gemini-2.5-flash' });
      assert.equal(store.load().visionModel, 'gemini-2.5-flash');
      assert.equal(store.effective().visionModel, 'gemini-2.5-flash');
      store.update({ visionModel: '' });
      assert.equal('visionModel' in store.load(), false);
    }

    writeFileSync(file, JSON.stringify({ relay: { visionModel: 42 } }), 'utf8');
    assert.throws(() => fileStore.load(), /visionModel 必须是文本/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
