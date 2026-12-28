import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppConfig, RelayConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { DEFAULT_IMAGE_SIZE_CATALOG, type ImageSizeCatalog } from '../src/sizes.ts';
import {
  applyRelaySettings,
  DEFAULT_RELAY_MODELS,
  DbRelaySettingsStore,
  mergeRelaySettings,
  normalizeRelayBaseUrl,
  normalizeRelayModel,
  normalizeRelayModelOptions,
  RELAY_MODELS_MAX_COUNT,
  RelaySettingsError,
  RelaySettingsStore,
  resolveRelayConfig,
  resolveRelayModelChoices,
  type RelaySettings,
} from '../src/settings.ts';

const DEFAULTS: RelayConfig = {
  apiKey: 'env-key-123456',
  baseUrl: 'https://api.lk888.ai',
  model: 'tt-image-2.5',
  version: 'flare',
  protocol: 'media',
  unitCostCny: 0.05,
};

function tempFile(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'm0-settings-'));
  return { dir, file: join(dir, 'settings.local.json') };
}

test('normalizeRelayBaseUrl accepts roots and strips endpoint suffixes', () => {
  assert.equal(normalizeRelayBaseUrl('https://api.lk888.ai'), 'https://api.lk888.ai');
  assert.equal(normalizeRelayBaseUrl('  https://api.lk888.ai/  '), 'https://api.lk888.ai');
  assert.equal(normalizeRelayBaseUrl('https://api.lk888.ai/v1'), 'https://api.lk888.ai');
  assert.equal(normalizeRelayBaseUrl('https://api.lk888.ai/v1/'), 'https://api.lk888.ai');
  assert.equal(normalizeRelayBaseUrl('https://api.lk888.ai/v1/media/generate'), 'https://api.lk888.ai');
  assert.equal(normalizeRelayBaseUrl('https://api.lk888.ai/v1/images/generations'), 'https://api.lk888.ai');
  assert.equal(normalizeRelayBaseUrl('https://api.lk888.ai/v1beta'), 'https://api.lk888.ai');
  assert.equal(
    normalizeRelayBaseUrl('https://api.lk888.ai/v1beta/models/banana-3:generateContent'),
    'https://api.lk888.ai',
  );
  assert.equal(normalizeRelayBaseUrl('https://proxy.example.com/fitting/v1'), 'https://proxy.example.com/fitting');
  assert.equal(normalizeRelayBaseUrl('https://proxy.example.com/fitting/v1/images/generations'), 'https://proxy.example.com/fitting');
  assert.equal(normalizeRelayBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
});

test('normalizeRelayBaseUrl rejects empty, non-http and query URLs', () => {
  assert.throws(() => normalizeRelayBaseUrl(''), RelaySettingsError);
  assert.throws(() => normalizeRelayBaseUrl('   '), RelaySettingsError);
  assert.throws(() => normalizeRelayBaseUrl('api.lk888.ai'), /合法 URL/);
  assert.throws(() => normalizeRelayBaseUrl('ftp://api.lk888.ai'), /http/);
  assert.throws(() => normalizeRelayBaseUrl('https://api.lk888.ai/?x=1'), /查询参数/);
});

test('normalizeRelayModel trims, rejects empty, whitespace and overlong names', () => {
  assert.equal(normalizeRelayModel('  tt-image-2.5 '), 'tt-image-2.5');
  assert.throws(() => normalizeRelayModel(''), /不能为空/);
  assert.throws(() => normalizeRelayModel('tt image'), /空白/);
  assert.throws(() => normalizeRelayModel('x'.repeat(101)), /100/);
});

test('normalizeRelayModelOptions accepts names/objects, infers protocols, dedupes, validates and caps', () => {
  assert.deepEqual(
    normalizeRelayModelOptions([' tt-image-3 ', 'tt-image-3', 'gpt-image-1', 'banana-3']),
    [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-1', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ],
  );
  assert.deepEqual(
    normalizeRelayModelOptions([
      { model: ' tt-image-3 ', protocol: 'gemini' },
      { model: 'gpt-image-1' },
      { model: 'banana-3', protocol: 'media' },
      { model: 'tt-image-3', protocol: 'media' },
    ]),
    [
      { model: 'tt-image-3', protocol: 'gemini' },
      { model: 'gpt-image-1', protocol: 'media' },
      { model: 'banana-3', protocol: 'media' },
    ],
  );
  assert.deepEqual(
    normalizeRelayModelOptions([{ model: 'gpt-image-2.6-flare', protocol: 'openai-images' }]),
    [{ model: 'gpt-image-2.6-flare', protocol: 'openai-images' }],
  );
  assert.deepEqual(
    normalizeRelayModelOptions([{ model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' }]),
    [{ model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' }],
  );
  assert.deepEqual(normalizeRelayModelOptions([]), []);
  assert.deepEqual(DEFAULT_RELAY_MODELS, [
    { model: 'tt-image-2.5', protocol: 'media' },
    { model: 'tt-image-3', protocol: 'media' },
    { model: 'banana-3', protocol: 'gemini' },
  ]);

  assert.throws(() => normalizeRelayModelOptions('tt-image-3'), /数组/);
  assert.throws(() => normalizeRelayModelOptions([42]), /第 1 项.*模型名或 \{ model, protocol \} 对象/);
  assert.throws(() => normalizeRelayModelOptions([null]), /第 1 项.*模型名或 \{ model, protocol \} 对象/);
  assert.throws(() => normalizeRelayModelOptions([{ model: 42 }]), /第 1 项.*model 必须是文本/);
  assert.throws(
    () => normalizeRelayModelOptions([{ model: 'tt-image-3', protocol: 'turbo' }]),
    /第 1 项.*protocol 只允许 media、gemini、openai-images 或 openai-images-sync/,
  );
  assert.throws(() => normalizeRelayModelOptions(['tt-image-3', '  ']), /第 2 项.*不能为空/);
  assert.throws(() => normalizeRelayModelOptions(['tt image']), /第 1 项.*空白/);
  assert.throws(() => normalizeRelayModelOptions(['x'.repeat(101)]), /第 1 项.*100/);

  const max = Array.from({ length: RELAY_MODELS_MAX_COUNT }, (_, index) => `model-${index + 1}`);
  assert.equal(normalizeRelayModelOptions(max).length, RELAY_MODELS_MAX_COUNT);
  // 超条数但去重后未超限是合法的。
  assert.equal(normalizeRelayModelOptions([...max, 'model-1']).length, RELAY_MODELS_MAX_COUNT);
  assert.throws(() => normalizeRelayModelOptions([...max, 'model-extra']), /最多 20 个模型/);
});

test('mergeRelaySettings writes, replaces and clears the optional model list', () => {
  const saved = mergeRelaySettings({}, { models: [' tt-image-3 ', 'gpt-image-1', 'tt-image-3', 'banana-3'] });
  assert.deepEqual(saved, {
    models: [
      { model: 'tt-image-3', protocol: 'media' },
      { model: 'gpt-image-1', protocol: 'media' },
      { model: 'banana-3', protocol: 'gemini' },
    ],
  });

  const replaced = mergeRelaySettings(saved, { models: [{ model: 'nano-banana-pro', protocol: 'gemini' }] });
  assert.deepEqual(replaced, { models: [{ model: 'nano-banana-pro', protocol: 'gemini' }] });

  const cleared = mergeRelaySettings(replaced, { models: [] });
  assert.deepEqual(cleared, {});
  assert.equal('models' in cleared, false);

  // 未传 models 时绝不写出 models 键。
  const untouched = mergeRelaySettings({}, { model: 'tt-image-3' });
  assert.equal('models' in untouched, false);
  assert.throws(() => mergeRelaySettings({}, { models: [{ model: 'bad model' }] }), /第 1 项.*空白/);
});

test('resolveRelayModelChoices uses defaults or the custom list and prepends the current model with its protocol', () => {
  assert.deepEqual(resolveRelayModelChoices('tt-image-2.5', 'media', {}), [...DEFAULT_RELAY_MODELS]);
  assert.deepEqual(resolveRelayModelChoices('tt-image-3', 'media', {}), [...DEFAULT_RELAY_MODELS]);
  assert.deepEqual(resolveRelayModelChoices('legacy-model', 'gemini', {}), [
    { model: 'legacy-model', protocol: 'gemini' },
    ...DEFAULT_RELAY_MODELS,
  ]);

  const custom: RelaySettings = {
    models: [
      { model: 'gpt-image-1', protocol: 'gemini' },
      { model: 'tt-image-3', protocol: 'media' },
    ],
  };
  assert.deepEqual(resolveRelayModelChoices('tt-image-3', 'media', custom), custom.models);
  assert.deepEqual(resolveRelayModelChoices('nano-banana-pro', 'media', custom), [
    { model: 'nano-banana-pro', protocol: 'media' },
    ...custom.models!,
  ]);

  // 返回新对象/新数组，修改结果不影响覆盖值或默认列表。
  const choices = resolveRelayModelChoices('tt-image-3', 'media', custom);
  choices[0]!.protocol = 'media';
  choices.push({ model: 'mutated', protocol: 'media' });
  assert.deepEqual(custom.models, [
    { model: 'gpt-image-1', protocol: 'gemini' },
    { model: 'tt-image-3', protocol: 'media' },
  ]);
  const defaults = resolveRelayModelChoices('tt-image-2.5', 'gemini', {});
  defaults.push({ model: 'mutated', protocol: 'media' });
  defaults[1]!.protocol = 'gemini';
  assert.deepEqual(DEFAULT_RELAY_MODELS, [
    { model: 'tt-image-2.5', protocol: 'media' },
    { model: 'tt-image-3', protocol: 'media' },
    { model: 'banana-3', protocol: 'gemini' },
  ]);
});

test('stored model lists round-trip through both stores and malformed lists are ignored leniently', () => {
  const { dir, file } = tempFile();
  const db = openDb(':memory:');
  try {
    const fileStore = new RelaySettingsStore(file, DEFAULTS);
    const dbStore = new DbRelaySettingsStore(db, DEFAULTS);
    for (const store of [fileStore, dbStore]) {
      // 旧格式字符串输入仍可写入（按名称推断协议）。
      store.update({ model: 'tt-image-3', models: ['tt-image-3', ' gpt-image-1 ', 'tt-image-3', 'banana-3'] });
      assert.deepEqual(store.load().models, [
        { model: 'tt-image-3', protocol: 'media' },
        { model: 'gpt-image-1', protocol: 'media' },
        { model: 'banana-3', protocol: 'gemini' },
      ]);
      assert.equal(store.hasOverride(), true);

      // 对象条目按各自协议落盘/读回。
      store.update({ models: [{ model: 'tt-image-3', protocol: 'gemini' }] });
      assert.deepEqual(store.load().models, [{ model: 'tt-image-3', protocol: 'gemini' }]);

      // 空数组只移除列表覆盖，模型覆盖保留。
      store.update({ models: [] });
      assert.equal('models' in store.load(), false);
      assert.equal(store.load().model, 'tt-image-3');
    }
    assert.equal('models' in JSON.parse(readFileSync(file, 'utf8')).relay, false);

    // 旧版本保存的字符串数组仍能读取并推断协议。
    writeFileSync(file, JSON.stringify({ relay: { model: 'tt-image-3', models: ['tt-image-3', 'banana-3'] } }), 'utf8');
    assert.deepEqual(fileStore.load(), {
      model: 'tt-image-3',
      models: [
        { model: 'tt-image-3', protocol: 'media' },
        { model: 'banana-3', protocol: 'gemini' },
      ],
    });

    // 手改文件/库里坏掉的列表被忽略（不抛错、回退默认列表），其他字段照常读取。
    writeFileSync(file, JSON.stringify({ relay: { model: 'tt-image-3', models: 'bad' } }), 'utf8');
    assert.deepEqual(fileStore.load(), { model: 'tt-image-3' });
    writeFileSync(file, JSON.stringify({ relay: { models: ['ok-model', 'bad model'] } }), 'utf8');
    assert.deepEqual(fileStore.load(), {});
    assert.deepEqual(resolveRelayModelChoices('tt-image-3', 'media', fileStore.load()), [...DEFAULT_RELAY_MODELS]);
    writeFileSync(file, JSON.stringify({ relay: { models: [{ model: 'ok-model', protocol: 'turbo' }] } }), 'utf8');
    assert.deepEqual(fileStore.load(), {});

    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('relay', ?, '2026-01-01T00:00:00.000Z')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ relay: { model: 'nano-banana-pro', models: ['gpt-image-1', 'banana-3'] } }));
    assert.deepEqual(dbStore.load(), {
      model: 'nano-banana-pro',
      models: [
        { model: 'gpt-image-1', protocol: 'media' },
        { model: 'banana-3', protocol: 'gemini' },
      ],
    });
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('relay', ?, '2026-01-01T00:00:00.000Z')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ relay: { model: 'nano-banana-pro', models: [42] } }));
    assert.deepEqual(dbStore.load(), { model: 'nano-banana-pro' });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveRelayConfig falls back to .env values and re-derives version from model', () => {
  assert.deepEqual(resolveRelayConfig(DEFAULTS, {}), DEFAULTS);

  const changedModel = resolveRelayConfig(DEFAULTS, { model: 'nano-banana-pro' });
  assert.equal(changedModel.model, 'nano-banana-pro');
  assert.equal(changedModel.version, 'sunburst');
  assert.equal(changedModel.apiKey, DEFAULTS.apiKey);

  const explicitVersion = resolveRelayConfig(DEFAULTS, { model: 'nano-banana-pro', version: 'flare' });
  assert.equal(explicitVersion.version, 'flare');

  const explicitVersionKept = resolveRelayConfig(DEFAULTS, { model: 'tt-image-3', version: 'sunburst' });
  assert.equal(explicitVersionKept.version, 'sunburst');

  const minimaxAuto = resolveRelayConfig(DEFAULTS, { model: 'minimax-h3-image' });
  assert.equal(minimaxAuto.version, 'standard');
  const minimaxFast = resolveRelayConfig(DEFAULTS, { model: 'minimax-h3-image', version: 'highspeed' });
  assert.equal(minimaxFast.version, 'highspeed');
  const minimaxFromFlare = resolveRelayConfig(DEFAULTS, { model: 'minimax-h3-image', version: 'flare' });
  assert.equal(minimaxFromFlare.version, 'standard');

  const onlyUrl = resolveRelayConfig(DEFAULTS, { baseUrl: 'https://other.example' });
  assert.equal(onlyUrl.baseUrl, 'https://other.example');
  assert.equal(onlyUrl.apiKey, DEFAULTS.apiKey);
  assert.equal(onlyUrl.model, DEFAULTS.model);
});

test('relay protocol override resolves, validates and round-trips through both stores', () => {
  assert.equal(resolveRelayConfig(DEFAULTS, {}).protocol, 'media');
  assert.equal(resolveRelayConfig(DEFAULTS, { protocol: 'gemini' }).protocol, 'gemini');
  const geminiDefaults = { ...DEFAULTS, protocol: 'gemini' as const };
  assert.equal(resolveRelayConfig(geminiDefaults, {}).protocol, 'gemini');
  assert.equal(resolveRelayConfig(geminiDefaults, { protocol: 'media' }).protocol, 'media');
  assert.equal(resolveRelayConfig(DEFAULTS, { protocol: 'openai-images' }).protocol, 'openai-images');
  assert.equal(resolveRelayConfig(DEFAULTS, { protocol: 'openai-images-sync' }).protocol, 'openai-images-sync');

  const saved = mergeRelaySettings({}, { protocol: 'gemini', model: 'banana-3' });
  assert.deepEqual(saved, { protocol: 'gemini', model: 'banana-3' });
  const cleared = mergeRelaySettings(saved, { protocol: '' });
  assert.deepEqual(cleared, { model: 'banana-3' });
  assert.equal('protocol' in cleared, false);

  const { dir, file } = tempFile();
  const db = openDb(':memory:');
  try {
    const fileStore = new RelaySettingsStore(file, DEFAULTS);
    const dbStore = new DbRelaySettingsStore(db, DEFAULTS);
    for (const store of [fileStore, dbStore]) {
      const next = store.update({ protocol: 'gemini', model: 'banana-3' });
      assert.equal(next.protocol, 'gemini');
      assert.equal(store.load().protocol, 'gemini');
      const images = store.update({ protocol: 'openai-images', model: 'gpt-image-2.6-flare' });
      assert.equal(images.protocol, 'openai-images');
      assert.equal(store.load().protocol, 'openai-images');
      assert.deepEqual(store.load().model, 'gpt-image-2.6-flare');
      const imagesSync = store.update({ protocol: 'openai-images-sync', model: 'gpt-image-2.6-sunburst' });
      assert.equal(imagesSync.protocol, 'openai-images-sync');
      assert.equal(store.load().protocol, 'openai-images-sync');
      assert.equal(store.load().model, 'gpt-image-2.6-sunburst');
      const back = store.update({ protocol: '' });
      assert.equal(back.protocol, 'media');
      assert.equal('protocol' in store.load(), false);
    }

    writeFileSync(file, JSON.stringify({ relay: { protocol: 'turbo' } }), 'utf8');
    assert.throws(() => fileStore.load(), /relay\.protocol 只允许 media、gemini、openai-images 或 openai-images-sync/);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('relay', ?, '2026-01-01T00:00:00.000Z')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ relay: { protocol: 42 } }));
    assert.throws(() => dbStore.load(), /relay\.protocol 只允许 media、gemini、openai-images 或 openai-images-sync/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveRelayConfig treats empty apiKey as an explicit clear', () => {
  const cleared = resolveRelayConfig(DEFAULTS, { apiKey: '' });
  assert.equal(cleared.apiKey, undefined);
  const override = resolveRelayConfig(DEFAULTS, { apiKey: 'new-key-abcdef' });
  assert.equal(override.apiKey, 'new-key-abcdef');
});

test('mergeRelaySettings keeps untouched fields and removes empty overrides', () => {
  const first = mergeRelaySettings({}, { apiKey: ' new-key-abcdef ', model: ' tt-image-3 ' });
  assert.deepEqual(first, { apiKey: 'new-key-abcdef', model: 'tt-image-3' });

  const second = mergeRelaySettings(first, { baseUrl: 'https://proxy.example/v1/' });
  assert.deepEqual(second, {
    apiKey: 'new-key-abcdef',
    model: 'tt-image-3',
    baseUrl: 'https://proxy.example',
  });

  const third = mergeRelaySettings(second, { model: '' });
  assert.equal(third.model, undefined);
  assert.equal(third.apiKey, 'new-key-abcdef');

  const cleared = mergeRelaySettings(third, { apiKey: '' });
  assert.equal(cleared.apiKey, '');
  assert.equal(resolveRelayConfig(DEFAULTS, cleared).apiKey, undefined);
});

test('shapeCheck override resolves, removes back to .env default and round-trips', () => {
  const envOn = { ...DEFAULTS, shapeCheck: true };
  assert.equal(resolveRelayConfig(DEFAULTS, {}).shapeCheck, undefined);
  assert.equal(resolveRelayConfig(envOn, {}).shapeCheck, true);
  assert.equal(resolveRelayConfig(envOn, { shapeCheck: false }).shapeCheck, false);
  assert.equal(resolveRelayConfig(DEFAULTS, { shapeCheck: true }).shapeCheck, true);

  const enabled = mergeRelaySettings({}, { shapeCheck: true });
  assert.deepEqual(enabled, { shapeCheck: true });
  const disabled = mergeRelaySettings(enabled, { shapeCheck: false });
  assert.deepEqual(disabled, { shapeCheck: false });
  const cleared = mergeRelaySettings(disabled, { shapeCheck: null });
  assert.deepEqual(cleared, {});
  assert.equal(resolveRelayConfig(envOn, cleared).shapeCheck, true);
  assert.equal(resolveRelayConfig(DEFAULTS, cleared).shapeCheck, undefined);

  const { dir, file } = tempFile();
  try {
    const store = new RelaySettingsStore(file, DEFAULTS);
    assert.equal(store.update({ shapeCheck: true }).shapeCheck, true);
    assert.equal(store.load().shapeCheck, true);
    assert.equal(store.update({ shapeCheck: null }).shapeCheck, undefined);
    assert.equal('shapeCheck' in store.load(), false);

    writeFileSync(file, JSON.stringify({ relay: { shapeCheck: 'yes' } }), 'utf8');
    assert.throws(() => store.load(), /relay\.shapeCheck/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RelaySettingsStore persists overrides and clears back to .env defaults', () => {
  const { dir, file } = tempFile();
  try {
    const store = new RelaySettingsStore(file, DEFAULTS);
    assert.deepEqual(store.load(), {});
    assert.equal(store.hasOverride(), false);
    assert.deepEqual(store.effective(), DEFAULTS);

    const next = store.update({ apiKey: 'saved-key-987654', model: 'tt-image-2', version: 'sunburst' });
    assert.equal(next.apiKey, 'saved-key-987654');
    assert.equal(next.model, 'tt-image-2');
    assert.equal(next.version, 'sunburst');
    assert.equal(next.baseUrl, DEFAULTS.baseUrl);
    assert.equal(store.hasOverride(), true);

    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(raw, { relay: { apiKey: 'saved-key-987654', model: 'tt-image-2', version: 'sunburst' } });

    // 重新构造 store，验证从文件读回。
    const reloaded = new RelaySettingsStore(file, DEFAULTS).effective();
    assert.equal(reloaded.apiKey, 'saved-key-987654');
    assert.equal(reloaded.model, 'tt-image-2');
    assert.equal(reloaded.version, 'sunburst');

    const cleared = store.clear();
    assert.deepEqual(cleared, DEFAULTS);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RelaySettingsStore removes the file when no override field remains', () => {
  const { dir, file } = tempFile();
  try {
    const store = new RelaySettingsStore(file, DEFAULTS);
    store.update({ model: 'tt-image-3' });
    assert.equal(existsSync(file), true);
    const back = store.update({ model: '' });
    assert.equal(back.model, DEFAULTS.model);
    assert.equal(existsSync(file), false);
    assert.equal(store.hasOverride(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RelaySettingsStore rejects malformed files with a Chinese message', () => {
  const { dir, file } = tempFile();
  try {
    writeFileSync(file, '{ not json', 'utf8');
    const broken = new RelaySettingsStore(file, DEFAULTS);
    assert.throws(() => broken.load(), /不是合法 JSON/);

    writeFileSync(file, JSON.stringify({ relay: { version: 'turbo' } }), 'utf8');
    assert.throws(() => broken.load(), /只允许 flare、sunburst、standard 或 highspeed/);

    writeFileSync(file, JSON.stringify({ relay: { apiKey: 42 } }), 'utf8');
    assert.throws(() => broken.load(), /apiKey 必须是文本/);

    writeFileSync(file, JSON.stringify([]), 'utf8');
    assert.throws(() => broken.load(), /必须是对象/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyRelaySettings mutates config.relay in place so live consumers see the change', () => {
  const { dir, file } = tempFile();
  try {
    const store = new RelaySettingsStore(file, { ...DEFAULTS });
    const config = { relay: { ...DEFAULTS } } as AppConfig;
    const relayRef = config.relay;

    store.update({ apiKey: 'live-key-555555', model: 'tt-image-3', baseUrl: 'https://relay.example/v1' });
    applyRelaySettings(config, store);

    assert.equal(config.relay, relayRef);
    assert.equal(relayRef.apiKey, 'live-key-555555');
    assert.equal(relayRef.model, 'tt-image-3');
    assert.equal(relayRef.baseUrl, 'https://relay.example');
    assert.equal(relayRef.version, 'flare');

    store.update({
      visionModel: 'vision-a',
      visionBaseUrl: 'https://vision.example/v1/',
      visionApiKey: 'vision-key-123456',
    });
    applyRelaySettings(config, store);
    assert.equal(config.relay, relayRef);
    assert.equal(relayRef.visionModel, 'vision-a');
    assert.equal(relayRef.visionBaseUrl, 'https://vision.example');
    assert.equal(relayRef.visionApiKey, 'vision-key-123456');

    // 清除可选覆盖后运行中的旧值也要删掉，视觉请求才能回退到当前中转地址/Key。
    store.update({ visionModel: '', visionBaseUrl: '', visionApiKey: '' });
    applyRelaySettings(config, store);
    assert.equal('visionModel' in config.relay, false);
    assert.equal('visionBaseUrl' in config.relay, false);
    assert.equal('visionApiKey' in config.relay, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DbRelaySettingsStore persists shared overrides and clears back to defaults', () => {
  const db = openDb(':memory:');
  try {
    const store = new DbRelaySettingsStore(db, DEFAULTS);
    assert.deepEqual(store.load(), {});
    assert.equal(store.hasOverride(), false);
    assert.deepEqual(store.effective(), DEFAULTS);

    const next = store.update({
      apiKey: 'shared-key-987654',
      baseUrl: 'https://relay.example/v1/',
      model: 'tt-image-2',
      version: 'sunburst',
    });
    assert.equal(next.apiKey, 'shared-key-987654');
    assert.equal(next.baseUrl, 'https://relay.example');
    assert.equal(next.model, 'tt-image-2');
    assert.equal(next.version, 'sunburst');
    assert.equal(store.hasOverride(), true);

    // 重新构造 store，验证从数据库读回。
    const reloaded = new DbRelaySettingsStore(db, DEFAULTS).effective();
    assert.equal(reloaded.apiKey, 'shared-key-987654');
    assert.equal(reloaded.baseUrl, 'https://relay.example');
    assert.equal(reloaded.model, 'tt-image-2');
    assert.equal(reloaded.version, 'sunburst');

    // 空串移除覆盖，回退默认值，其他字段保留。
    const back = store.update({ model: '' });
    assert.equal(back.model, DEFAULTS.model);
    assert.equal(back.apiKey, 'shared-key-987654');

    // 空串 apiKey 是明确清空，屏蔽默认 Key。
    const clearedKey = store.update({ apiKey: '' });
    assert.equal(clearedKey.apiKey, undefined);
    assert.equal(store.load().apiKey, '');

    assert.deepEqual(store.clear(), DEFAULTS);
    const row = db.prepare('SELECT COUNT(*) AS count FROM app_settings').get() as { count: number };
    assert.equal(row.count, 0);
  } finally {
    db.close();
  }
});

test('DbRelaySettingsStore removes the row when no override field remains', () => {
  const db = openDb(':memory:');
  try {
    const store = new DbRelaySettingsStore(db, DEFAULTS);
    store.update({ model: 'tt-image-3' });
    let row = db.prepare('SELECT COUNT(*) AS count FROM app_settings').get() as { count: number };
    assert.equal(row.count, 1);
    const back = store.update({ model: '' });
    assert.equal(back.model, DEFAULTS.model);
    assert.equal(store.hasOverride(), false);
    row = db.prepare('SELECT COUNT(*) AS count FROM app_settings').get() as { count: number };
    assert.equal(row.count, 0);
  } finally {
    db.close();
  }
});

test('DbRelaySettingsStore rejects malformed stored JSON with a Chinese message', () => {
  const db = openDb(':memory:');
  try {
    const broken = new DbRelaySettingsStore(db, DEFAULTS);
    const write = (value: string): void => {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES ('relay', ?, '2026-01-01T00:00:00.000Z')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(value);
    };
    write('{ not json');
    assert.throws(() => broken.load(), /数据库里的中转设置不是合法 JSON/);
    write(JSON.stringify({ relay: { version: 'turbo' } }));
    assert.throws(() => broken.load(), /只允许 flare、sunburst、standard 或 highspeed/);
    write(JSON.stringify({ relay: { apiKey: 42 } }));
    assert.throws(() => broken.load(), /apiKey 必须是文本/);
  } finally {
    db.close();
  }
});

test('imageSize override normalizes, persists, and clears back to defaults', () => {
  const custom: ImageSizeCatalog = {
    default: { resolution: '4K', aspectRatio: '16:9' },
    resolutions: ['1K', '4K'],
    aspectRatios: ['1:1', '16:9'],
  };
  const saved = mergeRelaySettings({}, {
    imageSize: {
      default: { resolution: '4K', aspectRatio: '16:9' },
      resolutions: ['4K', '1K', '4K'],
      aspectRatios: ['16:9', '1:1', '16:9'],
    },
  });
  assert.deepEqual(saved, { imageSize: custom });
  assert.deepEqual(mergeRelaySettings(saved, { imageSize: null }), {});
  assert.throws(
    () => mergeRelaySettings({}, { imageSize: { ...custom, resolutions: [] } }),
    RelaySettingsError,
  );
  assert.throws(
    () => mergeRelaySettings({}, { imageSize: { ...custom, default: { resolution: '2K', aspectRatio: '16:9' } } }),
    /默认分辨率必须在启用的分辨率列表里/,
  );

  const defaults: RelayConfig = { ...DEFAULTS, imageSize: DEFAULT_IMAGE_SIZE_CATALOG };
  assert.deepEqual(resolveRelayConfig(defaults, {}).imageSize, DEFAULT_IMAGE_SIZE_CATALOG);
  assert.deepEqual(resolveRelayConfig(defaults, { imageSize: custom }).imageSize, custom);
  assert.equal('imageSize' in resolveRelayConfig(defaults, { imageSize: undefined }), true);

  const { dir, file } = tempFile();
  const db = openDb(':memory:');
  try {
    const fileStore = new RelaySettingsStore(file, defaults);
    fileStore.update({ imageSize: custom });
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(stored.relay.imageSize, custom);
    assert.deepEqual(fileStore.effective().imageSize, custom);
    assert.deepEqual(fileStore.update({ imageSize: null }).imageSize, DEFAULT_IMAGE_SIZE_CATALOG);
    assert.equal(existsSync(file), false);

    const dbStore = new DbRelaySettingsStore(db, defaults);
    dbStore.update({ imageSize: custom });
    assert.deepEqual(dbStore.effective().imageSize, custom);
    assert.deepEqual(dbStore.update({ imageSize: null }).imageSize, DEFAULT_IMAGE_SIZE_CATALOG);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed stored imageSize catalogs are ignored leniently on read', () => {
  const { dir, file } = tempFile();
  try {
    writeFileSync(file, JSON.stringify({ relay: { imageSize: { resolutions: [], aspectRatios: '2:3' } } }), 'utf8');
    const store = new RelaySettingsStore(file, DEFAULTS);
    assert.deepEqual(store.load(), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
