import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RelayConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import {
  addRelayProfile,
  DbRelayProfileStore,
  deleteRelayProfile,
  FileRelayProfileStore,
  normalizeRelayProfileName,
  parseRelayProfileInput,
  relayProfilePayload,
  RelayProfileNotFoundError,
  RELAY_PROFILES_KEY,
  RELAY_PROFILES_MAX_COUNT,
  updateRelayProfile,
  type RelayProfileInput,
  type RelayProfileRecord,
} from '../src/relay-profiles.ts';
import { DbRelaySettingsStore, RelaySettingsError, RelaySettingsStore } from '../src/settings.ts';

const DEFAULTS: RelayConfig = {
  apiKey: 'env-key-123456',
  baseUrl: 'https://api.lk888.ai',
  model: 'tt-image-2.5',
  version: 'flare',
  protocol: 'media',
  unitCostCny: 0.05,
};

function sampleInput(overrides: Partial<RelayProfileInput> = {}): RelayProfileInput {
  return {
    name: '官方中转',
    baseUrl: 'https://relay.example',
    model: 'tt-image-3',
    protocol: 'gemini',
    version: 'sunburst',
    models: [{ model: 'tt-image-3', protocol: 'gemini' }],
    visionModel: 'gemini-2.5-flash',
    visionBaseUrl: 'https://vision.example',
    ...overrides,
  };
}

test('normalizeRelayProfileName trims, validates and rejects control characters', () => {
  assert.equal(normalizeRelayProfileName('  官方中转  '), '官方中转');
  assert.throws(() => normalizeRelayProfileName('   '), /不能为空/);
  assert.throws(() => normalizeRelayProfileName('x'.repeat(41)), /40/);
  assert.throws(() => normalizeRelayProfileName(`a${String.fromCharCode(10)}b`), /控制字符/);
});

test('parseRelayProfileInput normalizes fields and resolves a concrete model catalog', () => {
  const input = parseRelayProfileInput({
    name: ' 备用 ',
    baseUrl: ' https://relay.example/v1/ ',
    model: ' tt-image-3 ',
    protocol: 'gemini',
    version: 'auto',
    models: ['banana-3'],
    visionModel: ' gemini-2.5-flash ',
    visionBaseUrl: ' https://vision.example/v1beta/ ',
  });
  assert.deepEqual(input, {
    name: '备用',
    baseUrl: 'https://relay.example',
    model: 'tt-image-3',
    protocol: 'gemini',
    models: [
      { model: 'tt-image-3', protocol: 'gemini' },
      { model: 'banana-3', protocol: 'gemini' },
    ],
    visionModel: 'gemini-2.5-flash',
    visionBaseUrl: 'https://vision.example',
  });
  assert.equal('version' in input, false);

  const syncInput = parseRelayProfileInput({
    name: '必安',
    baseUrl: ' https://bian.bbroot.com/v1 ',
    model: 'gpt-image-2.6-sunburst',
    protocol: 'openai-images-sync',
    models: [{ model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' }],
    visionModel: '',
    visionBaseUrl: '',
  });
  assert.equal(syncInput.baseUrl, 'https://bian.bbroot.com');
  assert.equal(syncInput.protocol, 'openai-images-sync');
  assert.deepEqual(syncInput.models, [{ model: 'gpt-image-2.6-sunburst', protocol: 'openai-images-sync' }]);

  assert.throws(
    () => parseRelayProfileInput({ name: 'x', model: 'tt-image-3', protocol: 'bad' }),
    RelaySettingsError,
  );
  assert.throws(
    () => parseRelayProfileInput({ name: 'x', model: 'tt-image-3', protocol: 'media', version: 'bad' }),
    /version/,
  );
  assert.throws(
    () => parseRelayProfileInput({ name: 'x', baseUrl: 'ftp://relay.example', model: 'tt-image-3', protocol: 'media' }),
    /http/,
  );
  assert.throws(
    () => parseRelayProfileInput({
      name: 'x',
      model: 'tt-image-3',
      protocol: 'media',
      visionBaseUrl: 'ftp://vision.example',
    }),
    /视觉模型地址/,
  );
});

test('profile record helpers enforce unique names, limits and preserve timestamps', () => {
  const input = sampleInput();
  const first = addRelayProfile(
    [],
    input,
    'key-1234567890',
    '2026-01-01T00:00:00.000Z',
    'vision-key-123456',
  );
  assert.match(first.profile.id, /^rp_[0-9a-f]{16}$/);
  assert.equal(first.profile.apiKey, 'key-1234567890');
  assert.equal(first.profile.visionApiKey, 'vision-key-123456');
  assert.equal(first.profile.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(first.profiles.length, 1);

  assert.throws(
    () => addRelayProfile(first.profiles, sampleInput({ name: '官方中转' }), undefined),
    /同名/,
  );

  const updated = updateRelayProfile(
    first.profiles,
    first.profile.id,
    sampleInput({ name: '官方中转-新' }),
    'new-key-abcdefgh',
    '2026-02-01T00:00:00.000Z',
    'vision-key-updated',
  );
  assert.equal(updated.profile.id, first.profile.id);
  assert.equal(updated.profile.name, '官方中转-新');
  assert.equal(updated.profile.apiKey, 'new-key-abcdefgh');
  assert.equal(updated.profile.visionApiKey, 'vision-key-updated');
  assert.equal(updated.profile.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(updated.profile.updatedAt, '2026-02-01T00:00:00.000Z');

  const keyless = updateRelayProfile(
    updated.profiles,
    first.profile.id,
    updated.profile,
    undefined,
    '2026-03-01T00:00:00.000Z',
  );
  assert.equal(keyless.profile.apiKey, undefined);
  assert.equal(keyless.profile.visionApiKey, undefined);

  assert.throws(
    () => updateRelayProfile(updated.profiles, 'rp_missing', input, undefined),
    RelayProfileNotFoundError,
  );
  assert.throws(
    () => deleteRelayProfile(updated.profiles, 'rp_missing'),
    RelayProfileNotFoundError,
  );
  assert.deepEqual(deleteRelayProfile(updated.profiles, first.profile.id), []);

  let profiles: RelayProfileRecord[] = [];
  for (let index = 0; index < RELAY_PROFILES_MAX_COUNT; index += 1) {
    profiles = addRelayProfile(profiles, sampleInput({ name: `配置 ${index}` }), undefined).profiles;
  }
  assert.throws(
    () => addRelayProfile(profiles, sampleInput({ name: '第 21 套' }), undefined),
    new RegExp(String(RELAY_PROFILES_MAX_COUNT)),
  );
});

test('relayProfilePayload never includes the API keys', () => {
  const { profile } = addRelayProfile(
    [],
    sampleInput(),
    'key-1234567890',
    undefined,
    'vision-key-123456',
  );
  const payload = relayProfilePayload(profile);
  assert.equal('apiKey' in payload, false);
  assert.equal('visionApiKey' in payload, false);
  assert.equal(payload.keyConfigured, true);
  assert.equal(payload.keyHint, '尾号 7890');
  assert.equal(payload.visionKeyConfigured, true);
  assert.equal(payload.visionKeyHint, '尾号 3456');
  assert.equal(payload.visionBaseUrl, 'https://vision.example');
  assert.equal(JSON.stringify(payload).includes('key-1234567890'), false);
  assert.equal(JSON.stringify(payload).includes('vision-key-123456'), false);

  const short = addRelayProfile([], sampleInput({ name: '短 Key' }), 'short').profile;
  const shortPayload = relayProfilePayload(short);
  assert.equal(shortPayload.keyConfigured, true);
  assert.equal('keyHint' in shortPayload, false);
  assert.equal(shortPayload.visionKeyConfigured, false);
  assert.equal('visionKeyHint' in shortPayload, false);

  const keyless = addRelayProfile([], sampleInput({ name: '无 Key' }), undefined).profile;
  assert.equal(relayProfilePayload(keyless).keyConfigured, false);
  assert.equal(relayProfilePayload(keyless).visionKeyConfigured, false);
});

test('FileRelayProfileStore persists independently from active relay settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm0-relay-profiles-'));
  try {
    const profileFile = join(dir, 'relay-profiles.local.json');
    const settingsFile = join(dir, 'settings.local.json');
    const store = new FileRelayProfileStore(profileFile);
    assert.deepEqual(store.load(), []);

    const { profiles } = addRelayProfile(
      [],
      sampleInput(),
      'profile-key-123456',
      undefined,
      'profile-vision-key-123456',
    );
    store.save(profiles);
    assert.equal(existsSync(profileFile), true);
    assert.deepEqual(new FileRelayProfileStore(profileFile).load(), profiles);

    // 恢复 .env / 保存当前生效设置不应删除或改写已保存配置。
    const settings = new RelaySettingsStore(settingsFile, DEFAULTS);
    settings.update({ apiKey: 'active-key-abcdef', baseUrl: 'https://active.example', model: 'tt-image-3' });
    assert.equal(new FileRelayProfileStore(profileFile).load().length, 1);
    settings.clear();
    assert.equal(existsSync(settingsFile), false);
    assert.equal(new FileRelayProfileStore(profileFile).load().length, 1);
    assert.equal(new FileRelayProfileStore(profileFile).load()[0]!.apiKey, 'profile-key-123456');

    // 旧配置没有 visionBaseUrl 时按留空读取，回填后沿用当前中转地址。
    const legacy = JSON.parse(JSON.stringify({ profiles })) as {
      profiles: Array<Record<string, unknown>>;
    };
    delete legacy.profiles[0]!.visionBaseUrl;
    delete legacy.profiles[0]!.visionApiKey;
    writeFileSync(profileFile, JSON.stringify(legacy), 'utf8');
    const legacyLoaded = store.load();
    assert.equal(legacyLoaded[0]!.visionBaseUrl, '');
    assert.equal(legacyLoaded[0]!.visionApiKey, undefined);
    assert.equal(legacyLoaded[0]!.apiKey, 'profile-key-123456');

    store.save([]);
    assert.equal(existsSync(profileFile), false);

    writeFileSync(profileFile, '{ broken', 'utf8');
    assert.throws(() => store.load(), /不是合法 JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DbRelayProfileStore persists independently from app_settings relay row', () => {
  const db = openDb(':memory:');
  try {
    const store = new DbRelayProfileStore(db);
    assert.deepEqual(store.load(), []);
    const { profiles } = addRelayProfile([], sampleInput(), 'profile-key-abcdef');
    store.save(profiles);
    assert.deepEqual(new DbRelayProfileStore(db).load(), profiles);

    const settings = new DbRelaySettingsStore(db, DEFAULTS);
    settings.update({ apiKey: 'active-key-abcdef', model: 'tt-image-3' });
    assert.equal(new DbRelayProfileStore(db).load().length, 1);
    settings.clear();
    assert.equal(new DbRelayProfileStore(db).load().length, 1);

    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(RELAY_PROFILES_KEY) as
      | { value: string }
      | undefined;
    assert.ok(row);
    assert.equal(row.value.includes('profile-key-abcdef'), true);

    store.save([]);
    const count = db
      .prepare('SELECT COUNT(*) AS count FROM app_settings WHERE key = ?')
      .get(RELAY_PROFILES_KEY) as { count: number };
    assert.equal(count.count, 0);
  } finally {
    db.close();
  }
});