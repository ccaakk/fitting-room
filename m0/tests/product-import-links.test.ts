import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ProductImportError } from '../src/product-import/errors.ts';
import {
  canonicalEntryUrl,
  extractProductLink,
  extractTaobaoShareTarget,
  platformForHost,
} from '../src/product-import/links.ts';

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/product-import/${name}`, import.meta.url), 'utf8');

function expectImportError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ProductImportError);
    assert.equal(error.code, code);
    return true;
  });
}

test('extractProductLink finds a Taobao short link inside share text', () => {
  const link = extractProductLink('【淘宝】超好看的针织开衫 https://m.tb.cn/h.abc123 CZ0001，快来看看！');
  assert.equal(link.platform, 'taobao');
  assert.equal(link.url.protocol, 'https:');
  assert.equal(link.url.hostname, 'm.tb.cn');
  assert.equal(link.url.pathname, '/h.abc123');
});

test('extractProductLink canonicalizes JD product pages to the mobile page', () => {
  const link = extractProductLink('https://item.jd.com/100012043978.html?spm=abc');
  assert.equal(link.platform, 'jd');
  const canonical = canonicalEntryUrl(link.url, link.platform);
  assert.equal(canonical.toString(), 'https://item.m.jd.com/product/100012043978.html');
});

test('extractProductLink accepts protocol-relative and bare links', () => {
  const tmall = extractProductLink('//detail.tmall.com/item.htm?id=1');
  assert.equal(tmall.platform, 'taobao');
  assert.equal(tmall.url.protocol, 'https:');
  assert.equal(tmall.url.hostname, 'detail.tmall.com');

  const bare = extractProductLink('去京东看看 item.jd.com/123.html 吧');
  assert.equal(bare.platform, 'jd');
  assert.equal(bare.url.protocol, 'https:');
  assert.equal(bare.url.hostname, 'item.jd.com');
});

test('extractProductLink picks the first whitelisted link when text has several links', () => {
  const link = extractProductLink('广告 https://example.com/a 商品 https://item.jd.com/456.html 结束');
  assert.equal(link.platform, 'jd');
  assert.equal(link.url.pathname, '/456.html');
});

test('extractProductLink rejects impersonating domains and unsupported hosts', () => {
  expectImportError(() => extractProductLink('https://item.jd.com.evil.test/123.html'), 'UNSUPPORTED_PLATFORM');
  expectImportError(() => extractProductLink('https://eviljd.com/123.html'), 'UNSUPPORTED_PLATFORM');
  expectImportError(() => extractProductLink('https://example.com/item'), 'UNSUPPORTED_PLATFORM');
});

test('extractProductLink rejects userinfo, non-default ports, IP literals and missing links', () => {
  expectImportError(() => extractProductLink('https://item.jd.com@evil.test/123.html'), 'INVALID_LINK');
  expectImportError(() => extractProductLink('https://item.jd.com:8443/123.html'), 'INVALID_LINK');
  expectImportError(() => extractProductLink('https://127.0.0.1/item'), 'INVALID_LINK');
  expectImportError(() => extractProductLink('https://[::1]/item'), 'INVALID_LINK');
  expectImportError(() => extractProductLink('没有链接的分享文案'), 'INVALID_LINK');
  expectImportError(() => extractProductLink(''), 'INVALID_LINK');
});

test('extractProductLink rejects login hosts as entry links', () => {
  expectImportError(() => extractProductLink('https://login.taobao.com/member/login.jhtml'), 'UNSUPPORTED_PLATFORM');
  expectImportError(() => extractProductLink('https://passport.jd.com/new/login.aspx'), 'UNSUPPORTED_PLATFORM');
});

test('platformForHost maps entry hosts to platforms', () => {
  assert.equal(platformForHost('item.taobao.com'), 'taobao');
  assert.equal(platformForHost('detail.tmall.com'), 'taobao');
  assert.equal(platformForHost('m.tb.cn'), 'taobao');
  assert.equal(platformForHost('item.jd.com'), 'jd');
  assert.equal(platformForHost('item.m.jd.com'), 'jd');
  assert.equal(platformForHost('u.jd.com'), 'jd');
  assert.equal(platformForHost('login.taobao.com'), undefined);
  assert.equal(platformForHost('item.jd.com.evil.test'), undefined);
});

test('canonicalEntryUrl upgrades protocol and leaves Taobao item pages on their host', () => {
  const taobao = new URL('http://item.taobao.com/item.htm?id=123');
  assert.equal(canonicalEntryUrl(taobao, 'taobao').toString(), 'https://item.taobao.com/item.htm?id=123');

  const short = new URL('http://m.tb.cn/h.abc');
  assert.equal(canonicalEntryUrl(short, 'taobao').toString(), 'https://m.tb.cn/h.abc');

  const jdShort = new URL('https://u.jd.com/abcd');
  assert.equal(canonicalEntryUrl(jdShort, 'jd').toString(), 'https://u.jd.com/abcd');
});

test('extractTaobaoShareTarget unwraps tbshare landing pages and merges share params', () => {
  const pageUrl = new URL('https://e.tb.cn/h.test?tk=abc&app=iphone');
  const result = extractTaobaoShareTarget(fixture('taobao-share.html'), pageUrl);
  assert.deepEqual(result, {
    kind: 'target',
    url: new URL('https://item.taobao.com/item.htm?id=123456&spm=a.b&tk=abc&app=iphone'),
  });
  assert.equal(extractTaobaoShareTarget('<html><title>普通商品页</title></html>', pageUrl), undefined);
});

test('extractTaobaoShareTarget rejects expired, unsafe and unsupported landing targets', () => {
  const html = fixture('taobao-share.html');
  const pageUrl = new URL('https://e.tb.cn/h.test');
  assert.deepEqual(
    extractTaobaoShareTarget(html.replace('var status = "true"', 'var status = "false"'), pageUrl),
    { kind: 'expired' },
  );
  assert.deepEqual(
    extractTaobaoShareTarget(
      html.replace(
        "var url = 'https://item.taobao.com/item.htm?id=123456&spm=a.b'",
        "var url = 'https://evil.example.com/item'",
      ),
      pageUrl,
    ),
    { kind: 'unsupported' },
  );
  assert.deepEqual(
    extractTaobaoShareTarget(
      html.replace(
        "var url = 'https://item.taobao.com/item.htm?id=123456&spm=a.b'",
        "var url = 'https://user:pass@item.taobao.com/item.htm?id=1'",
      ),
      pageUrl,
    ),
    { kind: 'invalid' },
  );
  assert.deepEqual(
    extractTaobaoShareTarget(
      html.replace(
        "var url = 'https://item.taobao.com/item.htm?id=123456&spm=a.b'",
        "var url = 'https://item.taobao.com:8443/item.htm?id=1'",
      ),
      pageUrl,
    ),
    { kind: 'invalid' },
  );
});
