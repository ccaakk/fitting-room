import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { PetActionSkinManifest } from '../src/pet/manifest.ts';
import { completePetSkin, createPetSkin, markPetSkinRunning } from '../src/pet/skins.ts';
import { PET_SKIN_MAX_LIMIT, PET_SKIN_PAGE_SIZE, parsePetSkinsQuery, petSkinsPage } from '../src/pet/skins-page.ts';
import { THUMB_CACHE_CONTROL } from '../src/thumbs.ts';
import { call, login, startHosted, type HostedCtx } from './pet-web-harness.ts';

function seedManifest(id: string): PetActionSkinManifest {
  return {
    schema: 1,
    id,
    display_name: '分页皮肤',
    window: { w: 240, h: 320 },
    canvas: { w: 480, h: 640, baseline_y: 600, center_x: 240, align: 'canvas' },
    scale: 1,
    anchor: { bottom_y: 300 },
    head_box: [90, 100, 150, 160],
    mouth_point: [120, 140],
    bubble: { top: 6, pad: 14, max_width: 196 },
    safe_margin: { top: 28, bottom: 4, left: 8, right: 8 },
    motion: { idle_step_ms: 360, action_step_ms: 140 },
    outline: { color: '#0B1B2E', threshold: 130, grow: 0 },
    fx: { kind: 'hearts', count: [2, 4], colors: ['#FF9DB3'] },
    frames: { idle_0: 'idle_0.png', waving_0: 'waving_0.png' },
    idle_cycle: ['idle_0'],
    actions: { waving: ['waving_0'] },
    action_steps_ms: { waving: 150 },
    mini: 'mini.png',
    source: { provider: 'fitting-room', slug: id, kind: 'pet-action-sheet' },
  };
}

async function flatPng(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: { r: 80, g: 120, b: 200, alpha: 1 } } })
    .png()
    .toBuffer();
}

async function noisyPng(width: number, height: number): Promise<Buffer> {
  const raw = randomBytes(width * height * 3);
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** 直接往托管用户的 pets 目录写成品皮肤记录（不走生图），用于批量分页测试。 */
function seedSucceededSkin(petsDir: string, id: string, idlePng: Buffer): void {
  createPetSkin(petsDir, { id, displayName: `桌宠 ${id}`, sourceRunId: 'run-seed' });
  markPetSkinRunning(petsDir, id);
  completePetSkin(petsDir, id, {
    manifest: seedManifest(id),
    files: new Map([
      ['idle_0.png', idlePng],
      ['waving_0.png', idlePng],
      ['mini.png', idlePng],
    ]),
  });
}

function alicePetsDir(ctx: HostedCtx): string {
  return join(ctx.dir, 'users', String(ctx.aliceId), 'pets');
}

test('皮肤列表分页参数：默认每页 10，非法 limit/offset 返回 400', () => {
  const parse = (search: string) => parsePetSkinsQuery(new URL(`http://local/api/pet/skins${search}`));
  assert.equal(PET_SKIN_PAGE_SIZE, 10);
  assert.equal(PET_SKIN_MAX_LIMIT, 100);
  assert.deepEqual(parse(''), { limit: 10, offset: 0 });
  assert.deepEqual(parse('?limit=5&offset=20'), { limit: 5, offset: 20 });
  assert.deepEqual(parse('?limit=100'), { limit: 100, offset: 0 });
  assert.deepEqual(parse(`?limit=${PET_SKIN_MAX_LIMIT}&offset=0`), { limit: 100, offset: 0 });
  for (const bad of ['?limit=0', '?limit=101', '?limit=-3', '?limit=abc', '?limit=1.5']) {
    assert.throws(
      () => parse(bad),
      (error: { status?: number; message?: string }) => error.status === 400 && /limit 必须是 1-100 的整数/.test(error.message ?? ''),
      bad,
    );
  }
  for (const bad of ['?offset=-1', '?offset=x', '?offset=1.5']) {
    assert.throws(
      () => parse(bad),
      (error: { status?: number; message?: string }) => error.status === 400 && /offset 必须是非负整数/.test(error.message ?? ''),
      bad,
    );
  }
});

test('皮肤分页切片：total/hasMore 按全量算，越界 offset 返回空页', () => {
  const all = Array.from({ length: 23 }, (_, index) => `skin-${index}`);
  const first = petSkinsPage(all, { limit: 10, offset: 0 });
  assert.deepEqual(first.records, all.slice(0, 10));
  assert.equal(first.total, 23);
  assert.equal(first.hasMore, true);
  assert.equal(first.offset, 0);
  const second = petSkinsPage(all, { limit: 10, offset: 10 });
  assert.deepEqual(second.records, all.slice(10, 20));
  assert.equal(second.hasMore, true);
  const third = petSkinsPage(all, { limit: 10, offset: 20 });
  assert.deepEqual(third.records, all.slice(20));
  assert.equal(third.hasMore, false);
  assert.equal(third.offset, 20);
  const beyond = petSkinsPage(all, { limit: 10, offset: 50 });
  assert.deepEqual(beyond.records, []);
  assert.equal(beyond.total, 23);
  assert.equal(beyond.hasMore, false);
  assert.equal(beyond.offset, 50);
  const full = petSkinsPage(all, { limit: 100, offset: 0 });
  assert.equal(full.records.length, 23);
  assert.equal(full.hasMore, false);
});

test('hosted 皮肤列表分页：Cookie 与 Bearer 默认每页 10，limit=100 全量，limit=101 返回 400', async () => {
  const ctx = await startHosted();
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const petsDir = alicePetsDir(ctx);
    const idlePng = await flatPng(480, 640);
    const ids = Array.from({ length: 23 }, (_, index) => `pet-seed-${String(index).padStart(2, '0')}`);
    for (const id of ids) seedSucceededSkin(petsDir, id, idlePng);

    const first = await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.skins.length, 10);
    assert.equal(first.json.total, 23);
    assert.equal(first.json.hasMore, true);
    assert.equal(first.json.offset, 0);
    assert.equal(typeof first.json.budget.reservedCny, 'number');
    assert.equal(typeof first.json.atlasPlan, 'object');
    const firstIds = first.json.skins.map((skin: any) => skin.id as string);
    for (const id of firstIds) assert.ok(ids.includes(id));
    assert.equal(first.json.skins[0].thumbUrl, `/api/pet/skins/${firstIds[0]}/preview?w=320`);

    const seen = [...firstIds];
    let secondIds: string[] = [];
    let offset = 10;
    for (;;) {
      const page = await call(ctx.port, 'GET', `/api/pet/skins?limit=10&offset=${offset}`, { cookie: aliceCookie });
      assert.equal(page.status, 200, JSON.stringify(page.json));
      assert.equal(page.json.total, 23);
      assert.equal(page.json.offset, offset);
      const pageIds: string[] = page.json.skins.map((skin: any) => skin.id as string);
      if (offset === 10) secondIds = pageIds;
      assert.equal(pageIds.some((id) => seen.includes(id)), false, '分页不应重复返回已取的皮肤');
      seen.push(...pageIds);
      if (!page.json.hasMore) break;
      assert.ok(pageIds.length > 0);
      offset += pageIds.length;
      assert.ok(offset <= 30);
    }
    assert.equal(secondIds.length, 10);
    assert.equal(seen.length, 23);
    assert.equal(new Set(seen).size, 23);

    const full = await call(ctx.port, 'GET', '/api/pet/skins?limit=100', { cookie: aliceCookie });
    assert.equal(full.status, 200, JSON.stringify(full.json));
    assert.equal(full.json.skins.length, 23);
    assert.equal(full.json.hasMore, false);
    assert.equal(full.json.total, 23);

    const tooBig = await call(ctx.port, 'GET', '/api/pet/skins?limit=101', { cookie: aliceCookie });
    assert.equal(tooBig.status, 400);
    assert.match(tooBig.json.error, /limit 必须是 1-100 的整数/);
    const zero = await call(ctx.port, 'GET', '/api/pet/skins?limit=0', { cookie: aliceCookie });
    assert.equal(zero.status, 400);
    const negative = await call(ctx.port, 'GET', '/api/pet/skins?offset=-1', { cookie: aliceCookie });
    assert.equal(negative.status, 400);
    assert.match(negative.json.error, /offset 必须是非负整数/);

    const token = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: '桌宠' } });
    assert.equal(token.status, 200, JSON.stringify(token.json));
    const bearer = { Authorization: `Bearer ${token.json.token}` };
    const bearerFirst = await call(ctx.port, 'GET', '/api/pet/skins', { headers: bearer });
    assert.equal(bearerFirst.status, 200, JSON.stringify(bearerFirst.json));
    assert.equal(bearerFirst.json.skins.length, 10);
    assert.equal(bearerFirst.json.total, 23);
    assert.equal(bearerFirst.json.hasMore, true);
    assert.equal(bearerFirst.json.offset, 0);
    const bearerLast = await call(ctx.port, 'GET', '/api/pet/skins?limit=10&offset=20', { headers: bearer });
    assert.equal(bearerLast.status, 200, JSON.stringify(bearerLast.json));
    assert.equal(bearerLast.json.skins.length, 3);
    assert.equal(bearerLast.json.hasMore, false);

    const targetId = ids[0]!;
    const badDelete = await call(ctx.port, 'DELETE', `/api/pet/skins/${targetId}?limit=0`, { cookie: aliceCookie });
    assert.equal(badDelete.status, 400);
    assert.equal((await call(ctx.port, 'GET', `/api/pet/skins/${targetId}`, { cookie: aliceCookie })).status, 200);

    const removed = await call(ctx.port, 'DELETE', `/api/pet/skins/${targetId}?limit=10&offset=0`, { cookie: aliceCookie });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    assert.equal(removed.json.skins.length, 10);
    assert.equal(removed.json.total, 22);
    assert.equal(removed.json.hasMore, true);
    assert.equal(removed.json.offset, 0);
    assert.equal(typeof removed.json.budget.reservedCny, 'number');
    assert.equal(typeof removed.json.atlasPlan, 'object');
    assert.equal(removed.json.skins.some((skin: any) => skin.id === targetId), false);
    const afterDelete = await call(ctx.port, 'GET', '/api/pet/skins', { cookie: aliceCookie });
    assert.equal(afterDelete.json.total, 22);
  } finally {
    await ctx.close();
  }
});

test('hosted 皮肤预览缩略图：?w=320 生成小 JPEG 长缓存，非法 w 返回 400，无 w 返回原图 no-store', async () => {
  const ctx = await startHosted();
  try {
    const aliceCookie = await login(ctx.port, 'alice', 'alice-password-1');
    const petsDir = alicePetsDir(ctx);
    const id = 'pet-thumb-a1b2c3';
    const png = await noisyPng(480, 640);
    seedSucceededSkin(petsDir, id, png);

    const detail = await call(ctx.port, 'GET', `/api/pet/skins/${id}`, { cookie: aliceCookie });
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.skin.previewUrl, `/api/pet/skins/${id}/preview`);
    assert.equal(detail.json.skin.thumbUrl, `/api/pet/skins/${id}/preview?w=320`);

    const original = await call(ctx.port, 'GET', `/api/pet/skins/${id}/preview`, { cookie: aliceCookie });
    assert.equal(original.status, 200);
    assert.ok(original.buffer.equals(png), '不带 w 时应返回原始预览图');
    assert.equal(original.headers['cache-control'], 'private, no-store');

    const thumb = await call(ctx.port, 'GET', `/api/pet/skins/${id}/preview?w=320`, { cookie: aliceCookie });
    assert.equal(thumb.status, 200);
    assert.match(String(thumb.headers['content-type']), /image\/jpeg/);
    assert.equal(thumb.headers['cache-control'], THUMB_CACHE_CONTROL);
    assert.equal(thumb.buffer[0], 0xff);
    assert.equal(thumb.buffer[1], 0xd8);
    assert.ok(thumb.buffer.length < png.length, '320 缩略图应比原图小');
    const sidecar = join(petsDir, id, 'idle_0.png.thumb-320.jpg');
    assert.ok(existsSync(sidecar), '缩略图应写成原图旁的旁路文件');
    assert.ok(readFileSync(sidecar).equals(thumb.buffer));

    const again = await call(ctx.port, 'GET', `/api/pet/skins/${id}/preview?w=320`, { cookie: aliceCookie });
    assert.equal(again.status, 200);
    assert.ok(again.buffer.equals(thumb.buffer), '再次请求应命中同一旁路文件');

    const bad = await call(ctx.port, 'GET', `/api/pet/skins/${id}/preview?w=999`, { cookie: aliceCookie });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /w 必须是/);

    const token = await call(ctx.port, 'POST', '/api/pet-tokens', { cookie: aliceCookie, body: { name: '桌宠' } });
    assert.equal(token.status, 200, JSON.stringify(token.json));
    const bearerThumb = await call(ctx.port, 'GET', `/api/pet/skins/${id}/preview?w=160`, {
      headers: { Authorization: `Bearer ${token.json.token}` },
    });
    assert.equal(bearerThumb.status, 200);
    assert.match(String(bearerThumb.headers['content-type']), /image\/jpeg/);
    assert.equal(bearerThumb.headers['cache-control'], THUMB_CACHE_CONTROL);
  } finally {
    await ctx.close();
  }
});