import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppConfig, RelayConfig } from '../src/config.ts';
import {
  applyRelaySettings,
  mergeRelaySettings,
  normalizeRelayBaseUrl,
  normalizeRelayModel,
  RelaySettingsError,
  RelaySettingsStore,
  resolveRelayConfig,
} from '../src/settings.ts';

const DEFAULTS: RelayConfig = {
  apiKey: 'env-key-123456',
  baseUrl: 'https://api.lk888.ai',
  model: 'tt-image-2.5',
  version: 'flare',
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

  const onlyUrl = resolveRelayConfig(DEFAULTS, { baseUrl: 'https://other.example' });
  assert.equal(onlyUrl.baseUrl, 'https://other.example');
  assert.equal(onlyUrl.apiKey, DEFAULTS.apiKey);
  assert.equal(onlyUrl.model, DEFAULTS.model);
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
    assert.throws(() => broken.load(), /flare 或 sunburst/);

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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
