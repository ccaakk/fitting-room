import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppConfig } from '../src/config.ts';
import {
  buildPolicyUrl,
  buildTempObjectKey,
  buildUploadFields,
  buildUploadForm,
  parseUploadPolicy,
  type UploadPolicy,
} from '../src/dashscope-temp.ts';
import { buildBailianHeaders } from '../src/providers/bailian.ts';
import { AssetUrlResolver, caseHasLocalAssets, caseNeedsOss, selectFileDelivery } from '../src/runner.ts';
import type { AssetMap, TestCase } from '../src/types.ts';

function rawPolicyData(): Record<string, unknown> {
  return {
    policy: 'cG9saWN5',
    signature: 'fake-signature',
    upload_dir: 'dashscope-instant/acct/2026-12-21/xyz',
    upload_host: 'https://dashscope-file.oss-cn-beijing.aliyuncs.com',
    oss_access_key_id: 'LTAI-fake',
    x_oss_object_acl: 'private',
    x_oss_forbid_overwrite: 'true',
    expire_in_seconds: 300,
    max_file_size_mb: 100,
  };
}

function parsedPolicy(): UploadPolicy {
  return parseUploadPolicy({ data: rawPolicyData() });
}

test('temporary upload policy URL encodes the model', () => {
  assert.equal(
    buildPolicyUrl('https://dashscope.aliyuncs.com/api/v1/', 'aitryon-plus'),
    'https://dashscope.aliyuncs.com/api/v1/uploads?action=getPolicy&model=aitryon-plus',
  );
  assert.equal(
    buildPolicyUrl('https://dashscope.aliyuncs.com/api/v1', 'model/x y'),
    'https://dashscope.aliyuncs.com/api/v1/uploads?action=getPolicy&model=model%2Fx%20y',
  );
  assert.throws(() => buildPolicyUrl('https://dashscope.aliyuncs.com/api/v1', ' '), /模型名/);
});

test('temporary upload policy parser validates required fields', () => {
  const policy = parsedPolicy();
  assert.equal(policy.uploadDir, 'dashscope-instant/acct/2026-12-21/xyz');
  assert.equal(policy.uploadHost, 'https://dashscope-file.oss-cn-beijing.aliyuncs.com/');
  assert.equal(policy.maxFileSizeMb, 100);

  assert.throws(() => parseUploadPolicy({}), /没有 data/);
  assert.throws(
    () => parseUploadPolicy({ data: { ...rawPolicyData(), signature: '' } }),
    /signature/,
  );
  assert.throws(
    () => parseUploadPolicy({ data: { ...rawPolicyData(), upload_host: 'http://example.com' } }),
    /https/,
  );
  assert.throws(
    () => parseUploadPolicy({ data: { ...rawPolicyData(), max_file_size_mb: 0 } }),
    /max_file_size_mb/,
  );
});

test('temporary object keys are safe and content-addressed', () => {
  const policy = parsedPolicy();
  const bytes = Buffer.from('image-bytes');
  const key = buildTempObjectKey(policy.uploadDir, 'fixtures/garments/top tee.jpg', bytes);

  assert.match(
    key,
    /^dashscope-instant\/acct\/2026-12-21\/xyz\/[0-9a-f]{16}-top_tee\.jpg$/,
  );
  assert.equal(key, buildTempObjectKey(policy.uploadDir, 'top tee.jpg', bytes));
  assert.notEqual(key, buildTempObjectKey(policy.uploadDir, 'top tee.jpg', Buffer.from('other-bytes')));
  assert.throws(() => buildTempObjectKey(' / ', 'top.jpg', bytes), /upload_dir/);
});

test('multipart upload fields keep documented order and file is last', () => {
  const policy = parsedPolicy();
  const key = 'dashscope-instant/acct/2026-12-21/xyz/abc-top.jpg';
  const fields = buildUploadFields(policy, key);

  assert.deepEqual(
    fields.map(([name]) => name),
    [
      'OSSAccessKeyId',
      'Signature',
      'policy',
      'x-oss-object-acl',
      'x-oss-forbid-overwrite',
      'key',
      'success_action_status',
    ],
  );

  const form = buildUploadForm(policy, key, Buffer.from('abc'), 'top.jpg');
  assert.deepEqual([...form.keys()], [...fields.map(([name]) => name), 'file']);
  assert.ok(form.get('file') instanceof Blob);
});

test('bailian adds the OSS resolve header only for oss:// inputs', () => {
  const httpsHeaders = buildBailianHeaders('fake-key', [
    'https://example.com/person.jpg',
    'https://example.com/top.jpg',
  ]);
  assert.equal(httpsHeaders['X-DashScope-Async'], 'enable');
  assert.equal('X-DashScope-OssResourceResolve' in httpsHeaders, false);

  const ossHeaders = buildBailianHeaders('fake-key', [
    'oss://dashscope-instant/abc/person.jpg',
    'https://example.com/top.jpg',
  ]);
  assert.equal(ossHeaders['X-DashScope-Async'], 'enable');
  assert.equal(ossHeaders['X-DashScope-OssResourceResolve'], 'enable');
});

test('file delivery uses DashScope temp upload for Bailian and OSS only for Aidge', () => {
  assert.equal(selectFileDelivery('bailian', false), 'dashscope-temp');
  assert.equal(selectFileDelivery('bailian', true), 'dashscope-temp');
  assert.equal(selectFileDelivery('aidge', true), 'oss');
  assert.equal(selectFileDelivery('aidge', false), 'unavailable');
});

test('only local Aidge assets require OSS', () => {
  const assets: AssetMap = {
    local: { file: 'fixtures/garments/top-tee.jpg' },
    remote: { url: 'https://example.com/top.jpg' },
  };
  const bailianLocal: TestCase = {
    id: 'bailian-local',
    provider: 'bailian',
    mode: 'single',
    person: 'local',
    garmentImages: [{ asset: 'local', categories: ['tops'] }],
  };
  const aidgeRemote: TestCase = {
    id: 'aidge-remote',
    provider: 'aidge',
    mode: 'single',
    person: 'remote',
    garmentImages: [{ asset: 'remote', categories: ['tops'] }],
  };

  assert.equal(caseHasLocalAssets(bailianLocal, assets), true);
  assert.equal(caseNeedsOss(bailianLocal, assets), false);
  assert.equal(caseNeedsOss({ ...bailianLocal, provider: 'aidge' }, assets), true);
  assert.equal(caseHasLocalAssets(aidgeRemote, assets), false);
  assert.equal(caseNeedsOss(aidgeRemote, assets), false);
});

test('resolver passes public URLs through and gives clear errors for missing uploaders', async () => {
  const assets: AssetMap = {
    local: { file: 'fixtures/garments/top-tee.jpg' },
    remote: { url: 'https://example.com/top.jpg' },
  };
  const resolver = new AssetUrlResolver({} as AppConfig, assets);

  assert.equal(
    await resolver.resolve('remote', { provider: 'bailian', bailianModel: 'aitryon-plus' }),
    'https://example.com/top.jpg',
  );
  assert.equal(await resolver.resolve('remote', { provider: 'aidge' }), 'https://example.com/top.jpg');

  await assert.rejects(
    () => resolver.resolve('local', { provider: 'bailian', bailianModel: 'aitryon-plus' }),
    /DASHSCOPE_API_KEY/,
  );
  await assert.rejects(
    () => resolver.resolve('local', { provider: 'aidge' }),
    /Aidge 需要公网 HTTPS URL/,
  );
});
