import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseJdPage } from '../src/product-import/adapters/jd.ts';
import { parsePlatformPage, parseTaobaoPage } from '../src/product-import/adapters/index.ts';

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/product-import/${name}`, import.meta.url), 'utf8');

const TAOBAO_PAGE = new URL('https://item.taobao.com/item.htm?id=123');
const JD_PAGE = new URL('https://item.m.jd.com/product/100012043978.html');

test('Taobao JSON-LD extracts title and upgrades image URLs', () => {
  const result = parseTaobaoPage(fixture('taobao-jsonld.html'), TAOBAO_PAGE);
  assert.equal(result.status, 'ok');
  assert.equal(result.title, '春季针织开衫 女');
  assert.deepEqual(result.images, [
    'https://img.alicdn.com/imgextra/i1/123/O1CN01abc.jpg',
    'https://img.alicdn.com/imgextra/i1/123/O1CN01def.jpg',
  ]);
});

test('Taobao embedded fields dedupe, filter CDN hosts and cap at eight images', () => {
  const result = parseTaobaoPage(fixture('taobao-embedded.html'), TAOBAO_PAGE);
  assert.equal(result.status, 'ok');
  assert.equal(result.title, '淘宝针织衫');
  assert.deepEqual(result.images, [
    'https://img.alicdn.com/imgextra/a.jpg',
    'https://img.alicdn.com/imgextra/b.jpg',
    'https://img.alicdn.com/imgextra/c.jpg',
    'https://img.alicdn.com/imgextra/d.jpg',
    'https://img.alicdn.com/imgextra/e.jpg',
    'https://img.alicdn.com/imgextra/f.jpg',
    'https://img.alicdn.com/imgextra/g.jpg',
    'https://img.alicdn.com/imgextra/h.jpg',
  ]);
});

test('Taobao login/verify pages are classified as blocked', () => {
  const result = parseTaobaoPage(fixture('taobao-login.html'), TAOBAO_PAGE);
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.images, []);
});

test('Taobao image tag fallback is used when no embedded product data exists', () => {
  const html = `
    <html><head><title>无脚本商品页</title></head><body>
      <img data-src="//img.alicdn.com/imgextra/fallback-1.jpg">
      <img src="https://img.alicdn.com/imgextra/fallback-2.jpg">
      <img src="https://evil.example.com/ad.jpg">
    </body></html>`;
  const result = parseTaobaoPage(html, TAOBAO_PAGE);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.images, [
    'https://img.alicdn.com/imgextra/fallback-1.jpg',
    'https://img.alicdn.com/imgextra/fallback-2.jpg',
  ]);
});

test('Taobao share landing pages do not expose static CDN assets as product images', () => {
  const result = parseTaobaoPage(
    fixture('taobao-share.html'),
    new URL('https://e.tb.cn/h.test?tk=abc'),
  );
  assert.equal(result.status, 'empty');
  assert.deepEqual(result.images, []);
});

test('JD mobile page extracts item.image in order and normalizes jfs paths', () => {
  const result = parseJdPage(fixture('jd-mobile.html'), JD_PAGE);
  assert.equal(result.status, 'ok');
  assert.equal(result.title, '纯棉白色 T 恤 男');
  assert.deepEqual(result.images, [
    'https://img13.360buyimg.com/n1/jfs/t1/1/1/11111/1111/aaaa.jpg',
    'https://img13.360buyimg.com/n1/jfs/t1/2/2/22222/2222/bbbb.jpg',
    'https://img13.360buyimg.com/n1/jfs/t1/3/3/33333/3333/cccc.jpg',
  ]);
});

test('JD blocked, empty and missing product pages are classified', () => {
  const blocked = parseJdPage(fixture('jd-blocked.html'), JD_PAGE);
  assert.equal(blocked.status, 'blocked');

  const empty = parseJdPage(fixture('jd-empty.html'), JD_PAGE);
  assert.equal(empty.status, 'empty');
  assert.deepEqual(empty.images, []);

  const missing = parseJdPage('<html><head><title>商品已下架</title></head><body>该商品已下架</body></html>', JD_PAGE);
  assert.equal(missing.status, 'not_found');
});

test('parsePlatformPage dispatches by platform', () => {
  const jd = parsePlatformPage('jd', fixture('jd-mobile.html'), JD_PAGE);
  assert.equal(jd.status, 'ok');
  const taobao = parsePlatformPage('taobao', fixture('taobao-jsonld.html'), TAOBAO_PAGE);
  assert.equal(taobao.status, 'ok');
});
