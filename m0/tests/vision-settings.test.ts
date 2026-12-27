import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  resolveVisionApiKey,
  resolveVisionProtocol,
  visionEstimateCostCny,
  visionProtocolOf,
  type RelayConfig,
} from '../src/config.ts';
import { openDb } from '../src/db.ts';
import {
  applyRelaySettings,
  DbRelaySettingsStore,
  mergeRelaySettings,
  normalizeVisionModelOptions,
  RELAY_MODELS_MAX_COUNT,
  RelaySettingsError,
  RelaySettingsStore,
  resolveRelayConfig,
  resolveVisionModelChoices,
} from '../src/settings.ts';
import type { AppConfig } from '../src/config.ts';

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

test('visionApiKey override stores only the dedicated key and resolves with relay fallback', () => {
  const saved = mergeRelaySettings({}, { visionApiKey: ' vision-key-123456 ' });
  assert.deepEqual(saved, { visionApiKey: 'vision-key-123456' });

  const cleared = mergeRelaySettings(saved, { visionApiKey: '' });
  assert.equal('visionApiKey' in cleared, false);

  assert.equal('visionApiKey' in resolveRelayConfig(DEFAULTS, {}), false);
  assert.equal(resolveVisionApiKey(resolveRelayConfig(DEFAULTS, {})), 'env-key-123456');
  assert.equal(
    resolveVisionApiKey(resolveRelayConfig(DEFAULTS, { visionApiKey: 'vision-key-123456' })),
    'vision-key-123456',
  );
  assert.equal(
    resolveVisionApiKey(resolveRelayConfig(DEFAULTS, { visionApiKey: '' })),
    'env-key-123456',
  );
  assert.equal(
    resolveVisionApiKey({ ...DEFAULTS, apiKey: undefined, visionApiKey: 'vision-only-key' }),
    'vision-only-key',
  );
  assert.throws(
    () => mergeRelaySettings({}, { visionApiKey: 'x'.repeat(513) }),
    /API Key 不能超过 512 个字符/,
  );
});

test('visionBaseUrl override normalizes, clears and resolves without injecting the image fallback', () => {
  const saved = mergeRelaySettings({}, { visionBaseUrl: ' https://vision.example/v1beta/ ' });
  assert.deepEqual(saved, { visionBaseUrl: 'https://vision.example' });

  const cleared = mergeRelaySettings(saved, { visionBaseUrl: '' });
  assert.equal('visionBaseUrl' in cleared, false);

  assert.equal('visionBaseUrl' in resolveRelayConfig(DEFAULTS, {}), false);
  assert.equal(
    resolveRelayConfig({ ...DEFAULTS, visionBaseUrl: 'https://env-vision.example' }, {}).visionBaseUrl,
    'https://env-vision.example',
  );
  const override = resolveRelayConfig(DEFAULTS, { visionBaseUrl: 'https://vision.example' });
  assert.equal(override.visionBaseUrl, 'https://vision.example');
  assert.equal(override.baseUrl, DEFAULTS.baseUrl);
  assert.equal('visionBaseUrl' in resolveRelayConfig(DEFAULTS, { visionBaseUrl: '' }), false);

  assert.throws(() => mergeRelaySettings({}, { visionBaseUrl: 'ftp://vision.example' }), /视觉模型地址/);
  assert.throws(() => mergeRelaySettings({}, { visionBaseUrl: 'https://vision.example?x=1' }), /视觉模型地址/);
});

test('visionEstimateCostCny defaults to 0.05 and honours a configured unit cost', () => {
  assert.equal(visionEstimateCostCny(DEFAULTS), 0.05);
  assert.equal(visionEstimateCostCny({ ...DEFAULTS, visionUnitCostCny: 0.12 }), 0.12);
});

test('visionProtocolOf falls back to openai-chat and resolveVisionProtocol validates env values', () => {
  assert.equal(visionProtocolOf({}), 'openai-chat');
  assert.equal(visionProtocolOf({ visionProtocol: 'gemini' }), 'gemini');
  assert.equal(visionProtocolOf({ visionProtocol: 'bad' as never }), 'openai-chat');
  assert.equal(resolveVisionProtocol(undefined), 'openai-chat');
  assert.equal(resolveVisionProtocol('gemini'), 'gemini');
  assert.equal(resolveVisionProtocol('openai-chat'), 'openai-chat');
  assert.throws(() => resolveVisionProtocol('media'), /RELAY_VISION_PROTOCOL 只允许 openai-chat 或 gemini/);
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
      store.update({
        visionModel: 'gemini-2.5-flash',
        visionBaseUrl: ' https://vision.example/v1/ ',
        visionApiKey: ' vision-key-123456 ',
      });
      assert.equal(store.load().visionBaseUrl, 'https://vision.example');
      assert.equal(store.effective().visionBaseUrl, 'https://vision.example');
      assert.equal(store.load().visionApiKey, 'vision-key-123456');
      assert.equal(store.effective().visionApiKey, 'vision-key-123456');
      store.update({ visionModel: '', visionBaseUrl: '', visionApiKey: '' });
      assert.equal('visionModel' in store.load(), false);
      assert.equal('visionBaseUrl' in store.load(), false);
      assert.equal('visionApiKey' in store.load(), false);
      assert.equal('visionBaseUrl' in store.effective(), false);
      assert.equal('visionApiKey' in store.effective(), false);
    }

    writeFileSync(file, JSON.stringify({ relay: { visionModel: 42 } }), 'utf8');
    assert.throws(() => fileStore.load(), /visionModel 必须是文本或 null/);
    writeFileSync(file, JSON.stringify({ relay: { visionBaseUrl: 42 } }), 'utf8');
    assert.throws(() => fileStore.load(), /visionBaseUrl 必须是文本/);
    writeFileSync(file, JSON.stringify({ relay: { visionApiKey: 42 } }), 'utf8');
    assert.throws(() => fileStore.load(), /visionApiKey 必须是文本/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('visionModel null explicitly turns vision off even when env configures a model', () => {
  const envDefaults: RelayConfig = { ...DEFAULTS, visionModel: 'env-vision' };
  const saved = mergeRelaySettings({}, { visionModel: null });
  assert.deepEqual(saved, { visionModel: null });
  assert.equal('visionModel' in resolveRelayConfig(envDefaults, saved), false);
  // 空串仍是移除覆盖，回到 .env。
  assert.equal(resolveRelayConfig(envDefaults, { visionModel: '' }).visionModel, 'env-vision');
  assert.equal('visionModel' in resolveRelayConfig(envDefaults, {}), true);
  assert.equal('visionModel' in resolveRelayConfig(DEFAULTS, {}), false);

  const cleared = mergeRelaySettings(saved, { visionModel: '' });
  assert.equal('visionModel' in cleared, false);
});

test('visionProtocol override merges, resolves over env, validates and clears without inventing fields', () => {
  assert.equal('visionProtocol' in resolveRelayConfig(DEFAULTS, {}), false);
  const envDefaults: RelayConfig = { ...DEFAULTS, visionModel: 'env-vision', visionProtocol: 'gemini' };
  assert.equal(resolveRelayConfig(envDefaults, {}).visionProtocol, 'gemini');
  assert.equal(resolveRelayConfig(envDefaults, { visionProtocol: 'openai-chat' }).visionProtocol, 'openai-chat');
  assert.equal('visionProtocol' in resolveRelayConfig(envDefaults, { visionModel: null }), true);

  const saved = mergeRelaySettings({}, { visionProtocol: 'gemini' });
  assert.deepEqual(saved, { visionProtocol: 'gemini' });
  const cleared = mergeRelaySettings(saved, { visionProtocol: '' });
  assert.equal('visionProtocol' in cleared, false);
});

test('normalizeVisionModelOptions defaults to openai-chat without inferring from model names', () => {
  assert.deepEqual(
    normalizeVisionModelOptions([' gemini-2.5-flash ', 'gemini-2.5-flash', { model: 'gpt-4o-mini', protocol: 'gemini' }]),
    [
      { model: 'gemini-2.5-flash', protocol: 'openai-chat' },
      { model: 'gpt-4o-mini', protocol: 'gemini' },
    ],
  );
  assert.deepEqual(normalizeVisionModelOptions([]), []);
  assert.throws(() => normalizeVisionModelOptions('gpt-4o-mini'), /数组/);
  assert.throws(() => normalizeVisionModelOptions([42]), /视觉模型列表第 1 项/);
  assert.throws(
    () => normalizeVisionModelOptions([{ model: 'gpt-4o-mini', protocol: 'media' }]),
    /protocol 只允许 openai-chat 或 gemini/,
  );
  const max = Array.from({ length: RELAY_MODELS_MAX_COUNT }, (_, index) => `vision-${index + 1}`);
  assert.equal(normalizeVisionModelOptions(max).length, RELAY_MODELS_MAX_COUNT);
  assert.throws(() => normalizeVisionModelOptions([...max, 'vision-extra']), /视觉模型列表最多 20 个模型/);
});

test('visionModels override keeps explicit empty lists, restores env on null and resolves candidates', () => {
  const saved = mergeRelaySettings({}, {
    visionModels: [' gpt-4o-mini ', { model: 'gemini-2.5-flash', protocol: 'gemini' }, 'gpt-4o-mini'],
  });
  assert.deepEqual(saved, {
    visionModels: [
      { model: 'gpt-4o-mini', protocol: 'openai-chat' },
      { model: 'gemini-2.5-flash', protocol: 'gemini' },
    ],
  });

  const empty = mergeRelaySettings(saved, { visionModels: [] });
  assert.deepEqual(empty, { visionModels: [] });
  assert.equal('visionModels' in empty, true);

  const restored = mergeRelaySettings(empty, { visionModels: null });
  assert.equal('visionModels' in restored, false);
  assert.throws(() => mergeRelaySettings({}, { visionModels: [{ model: 'x', protocol: 'media' as never }] }), RelaySettingsError);

  const envDefaults: RelayConfig = {
    ...DEFAULTS,
    visionModel: 'env-vision',
    visionProtocol: 'gemini',
  };
  // 未覆盖时由纯 .env defaults 推导单条，并带上 env 协议。
  assert.deepEqual(resolveVisionModelChoices('env-vision', 'gemini', {}, envDefaults), [
    { model: 'env-vision', protocol: 'gemini' },
  ]);
  assert.deepEqual(resolveVisionModelChoices('', 'openai-chat', {}, DEFAULTS), []);
  // 显式空列表是覆盖，不回退 env。
  assert.deepEqual(resolveVisionModelChoices('', 'openai-chat', { visionModels: [] }, envDefaults), []);
  // 当前模型不在列表时补到最前；在列表中时把协议对齐为生效协议。
  assert.deepEqual(
    resolveVisionModelChoices('current-model', 'gemini', { visionModels: saved.visionModels }, envDefaults),
    [
      { model: 'current-model', protocol: 'gemini' },
      ...saved.visionModels!,
    ],
  );
  assert.deepEqual(
    resolveVisionModelChoices('gemini-2.5-flash', 'openai-chat', { visionModels: saved.visionModels }, envDefaults),
    [
      { model: 'gpt-4o-mini', protocol: 'openai-chat' },
      { model: 'gemini-2.5-flash', protocol: 'openai-chat' },
    ],
  );
  // 关闭视觉（当前模型为空）保留候选列表，不补当前模型。
  assert.deepEqual(resolveVisionModelChoices('', 'gemini', { visionModels: saved.visionModels }, envDefaults), saved.visionModels);

  // 返回新对象/新数组，不污染覆盖值。
  const choices = resolveVisionModelChoices('gpt-4o-mini', 'gemini', { visionModels: saved.visionModels }, envDefaults);
  choices[0]!.protocol = 'openai-chat';
  choices.push({ model: 'mutated', protocol: 'gemini' });
  assert.deepEqual(saved.visionModels, [
    { model: 'gpt-4o-mini', protocol: 'openai-chat' },
    { model: 'gemini-2.5-flash', protocol: 'gemini' },
  ]);
});

test('vision protocol and model list persist through both stores with envDefaults and limit checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-list-'));
  const file = join(dir, 'settings.local.json');
  const db = openDb(':memory:');
  const envDefaults: RelayConfig = {
    ...DEFAULTS,
    visionModel: 'env-vision',
    visionProtocol: 'gemini',
  };
  try {
    const fileStore = new RelaySettingsStore(file, envDefaults);
    const dbStore = new DbRelaySettingsStore(db, envDefaults);
    for (const store of [fileStore, dbStore]) {
      assert.equal(store.envDefaults?.().visionModel, 'env-vision');
      assert.equal('visionProtocol' in store.envDefaults!(), true);
      store.update({ visionModel: 'gemini-2.5-flash', visionProtocol: 'gemini', visionModels: ['gemini-2.5-flash'] });
      assert.deepEqual(store.load(), {
        visionModel: 'gemini-2.5-flash',
        visionProtocol: 'gemini',
        visionModels: [{ model: 'gemini-2.5-flash', protocol: 'openai-chat' }],
      });
      assert.equal(store.effective().visionProtocol, 'gemini');

      // 关闭视觉写入 null，不删列表；'' 才恢复 .env。
      store.update({ visionModel: null });
      assert.equal(store.load().visionModel, null);
      assert.equal('visionModel' in store.effective(), false);
      assert.deepEqual(store.load().visionModels, [{ model: 'gemini-2.5-flash', protocol: 'openai-chat' }]);
      store.update({ visionModel: '' });
      assert.equal(store.effective().visionModel, 'env-vision');

      // [] 是显式空列表覆盖；null 才移除列表覆盖。
      store.update({ visionModels: [] });
      assert.deepEqual(store.load().visionModels, []);
      store.update({ visionModels: null });
      assert.equal('visionModels' in store.load(), false);

      store.update({ visionProtocol: '' });
      assert.equal('visionProtocol' in store.load(), false);
      assert.equal(store.effective().visionProtocol, 'gemini');

      // 视觉模型列表上限在补入当前模型之后检查。
      const twenty = Array.from({ length: RELAY_MODELS_MAX_COUNT }, (_, index) => `vision-${index + 1}`);
      store.update({ visionModel: 'vision-1', visionModels: twenty });
      assert.equal(store.load().visionModels!.length, RELAY_MODELS_MAX_COUNT);
      assert.throws(() => store.update({ visionModel: 'extra-model' }), /视觉模型列表最多 20 个模型/);
      // 失败时不落盘。
      assert.equal(store.load().visionModel, 'vision-1');
      // 关闭视觉时 20 条候选合法（不再补当前模型）。
      store.update({ visionModel: null });
      assert.equal(store.load().visionModel, null);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision fields tolerate malformed stored lists and reject malformed stored protocol', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-malformed-'));
  const file = join(dir, 'settings.local.json');
  try {
    const store = new RelaySettingsStore(file, DEFAULTS);
    writeFileSync(file, JSON.stringify({ relay: { visionModel: null, visionModels: 'bad' } }), 'utf8');
    assert.deepEqual(store.load(), { visionModel: null });
    writeFileSync(file, JSON.stringify({ relay: { visionModels: ['ok', 'bad model'] } }), 'utf8');
    assert.deepEqual(store.load(), {});
    writeFileSync(file, JSON.stringify({ relay: { visionModels: [] } }), 'utf8');
    assert.deepEqual(store.load(), { visionModels: [] });
    writeFileSync(file, JSON.stringify({ relay: { visionProtocol: 'media' } }), 'utf8');
    assert.throws(() => store.load(), /relay\.visionProtocol 只允许 openai-chat 或 gemini/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyRelaySettings removes stale vision protocol when the override is cleared', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-vision-apply-'));
  const file = join(dir, 'settings.local.json');
  try {
    const store = new RelaySettingsStore(file, { ...DEFAULTS });
    const config = { relay: { ...DEFAULTS } } as AppConfig;
    const relayRef = config.relay;
    store.update({ visionModel: 'gemini-2.5-flash', visionProtocol: 'gemini' });
    applyRelaySettings(config, store);
    assert.equal(config.relay, relayRef);
    assert.equal(relayRef.visionModel, 'gemini-2.5-flash');
    assert.equal(relayRef.visionProtocol, 'gemini');

    store.update({ visionProtocol: '', visionModel: null });
    applyRelaySettings(config, store);
    assert.equal('visionProtocol' in config.relay, false);
    assert.equal('visionModel' in config.relay, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
