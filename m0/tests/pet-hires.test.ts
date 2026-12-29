import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.ts';
import { resolvePetHires } from '../src/config.ts';
import { composeAtlasSkin } from '../src/pet/atlas/compose.ts';
import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_CELL_H, PET_ATLAS_CELL_W, PET_ATLAS_FRAMES, PET_ATLAS_W } from '../src/pet/atlas/layout.ts';
import { buildAtlasRowRequest } from '../src/pet/atlas/prompt.ts';
import { generateAtlasItem } from '../src/pet/atlas/item-run.ts';
import { buildRunningPoseRequest } from '../src/pet/atlas/running-row.ts';
import { loadAtlasCanvas, saveAtlasBase, saveAtlasCanvas } from '../src/pet/atlas/work.ts';
import { isHiresCanvas, resolvePetCanvas, rowGenerationSpec } from '../src/pet/canvas.ts';
import {
  analyzeAlpha,
  canvasBoxToWindow,
  PET_SKIN_CANVAS,
  PET_SKIN_CANVAS_HIRES,
  PET_SKIN_WINDOW,
} from '../src/pet/frame.ts';
import { createPetSkin, getPetSkin, petSkinDir } from '../src/pet/skins.ts';

const KEY = '#00B140';

function makeRelay(overrides: Partial<AppConfig['relay']> = {}): AppConfig['relay'] {
  return {
    apiKey: 'fake-key',
    baseUrl: 'https://relay.invalid',
    model: 'tt-image-2.5',
    version: 'flare',
    protocol: 'media',
    unitCostCny: 0.3,
    ...overrides,
  };
}

test('RELAY_PET_HIRES 默认开，0/false/off 关闭', () => {
  assert.equal(resolvePetHires(undefined), true);
  assert.equal(resolvePetHires(''), true);
  assert.equal(resolvePetHires('1'), true);
  assert.equal(resolvePetHires('true'), true);
  assert.equal(resolvePetHires('0'), false);
  assert.equal(resolvePetHires('off'), false);
  assert.equal(resolvePetHires('FALSE'), false);
  assert.equal(resolvePetHires('no'), false);
});

test('resolvePetCanvas：支持的协议默认用 960×1280 母版，不支持的协议与显式关闭回退 480×640', () => {
  assert.equal(resolvePetCanvas({ protocol: 'media' }), PET_SKIN_CANVAS_HIRES);
  assert.equal(resolvePetCanvas({ protocol: 'gemini' }), PET_SKIN_CANVAS_HIRES);
  assert.equal(resolvePetCanvas({ protocol: 'openai-images-sync' }), PET_SKIN_CANVAS_HIRES);
  assert.equal(resolvePetCanvas({ protocol: 'openai-images' }), PET_SKIN_CANVAS);
  assert.equal(resolvePetCanvas({ protocol: 'media', petHires: false }), PET_SKIN_CANVAS);
  assert.equal(resolvePetCanvas({ protocol: 'gemini', petHires: true }), PET_SKIN_CANVAS_HIRES);
  assert.equal(isHiresCanvas(PET_SKIN_CANVAS_HIRES), true);
  assert.equal(isHiresCanvas(PET_SKIN_CANVAS), false);
});

test('rowGenerationSpec：480 母版用 2K 条带，960 母版用 4K 条带', () => {
  assert.deepEqual(rowGenerationSpec(PET_SKIN_CANVAS), {
    resolution: '2K',
    stripW: 2048,
    stripH: 1368,
    cellW: 512,
    cellH: 684,
  });
  assert.deepEqual(rowGenerationSpec(PET_SKIN_CANVAS_HIRES), {
    resolution: '4K',
    stripW: 4096,
    stripH: 2736,
    cellW: 1024,
    cellH: 1368,
  });
});

test('canvasBoxToWindow 对 960×1280 画布得出与 480×640 相同的 240×320 窗口头部框', () => {
  const baseBox = { left: 100, top: 60, right: 380, bottom: 600 };
  const hiresBox = {
    left: baseBox.left * 2,
    top: baseBox.top * 2,
    right: baseBox.right * 2,
    bottom: baseBox.bottom * 2,
  };
  assert.deepEqual(canvasBoxToWindow(hiresBox, PET_SKIN_CANVAS_HIRES), canvasBoxToWindow(baseBox, PET_SKIN_CANVAS));
  const head = canvasBoxToWindow(hiresBox, PET_SKIN_CANVAS_HIRES);
  assert.ok(head[0] >= 2 && head[2] <= PET_SKIN_WINDOW.w - 2);
  assert.ok(head[1] >= 2 && head[3] <= PET_SKIN_WINDOW.h - 2);
});

test('动作行与跑步单帧请求可指定 4K 分辨率', () => {
  const base = { bytes: Buffer.from('x'), mime: 'image/png' };
  const relay = makeRelay();
  const hiresRow = JSON.stringify(buildAtlasRowRequest('waving', base, relay, { resolution: '4K' }));
  const baseRow = JSON.stringify(buildAtlasRowRequest('waving', base, relay));
  assert.match(hiresRow, /"4K"/);
  assert.doesNotMatch(baseRow, /4K/);
  assert.match(baseRow, /2K/);
  const hiresRun = JSON.stringify(buildRunningPoseRequest({ kind: 'A', variant: 1 }, base, relay, [], { resolution: '4K' }));
  assert.match(hiresRun, /4K/);
  const gemini = JSON.stringify(
    buildAtlasRowRequest('waving', base, makeRelay({ protocol: 'gemini', model: 'gemini-2.5-flash-image' }), { resolution: '4K' }),
  );
  assert.match(gemini, /4K/);
});

async function hiresCell(top: number): Promise<Buffer> {
  return sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1368"><rect x="400" y="${top}" width="200" height="1040" rx="16" fill="#c0504d"/></svg>`,
  )).png().toBuffer();
}

async function hiresRows(): Promise<Array<{ action: string; frames: Buffer[] }>> {
  const rows: Array<{ action: string; frames: Buffer[] }> = [];
  for (const action of ATLAS_GENERATED_ACTIONS) {
    const frames: Buffer[] = [];
    for (let frame = 0; frame < PET_ATLAS_FRAMES; frame += 1) {
      const lift = action === 'jumping' && (frame === 3 || frame === 4) ? 120 : 0;
      frames.push(await hiresCell(200 - lift + (frame % 2) * 12));
    }
    rows.push({ action, frames });
  }
  return rows;
}

test('composeAtlasSkin 高分母版：960×1280 webp 帧、canvas 写 960×1280、图集契约不变并返回 frameLayout', async () => {
  const result = await composeAtlasSkin({
    rows: await hiresRows(),
    slug: 'pet-hires',
    displayName: '高清桌宠',
    canvas: PET_SKIN_CANVAS_HIRES,
  });
  const { manifest, files, frameLayout } = result;
  assert.equal(manifest.canvas.w, 960);
  assert.equal(manifest.canvas.h, 1280);
  assert.equal(manifest.canvas.baseline_y, 1200);
  assert.equal(manifest.canvas.center_x, 480);
  assert.equal(manifest.frames.idle_0, 'idle_0.webp');
  assert.equal(manifest.frames.dance, undefined);
  assert.equal(Object.keys(manifest.frames).length, 72);
  assert.equal(files.size, 75);
  const frameMeta = await sharp(files.get('idle_0.webp')!).metadata();
  assert.deepEqual([frameMeta.width, frameMeta.height, frameMeta.format], [960, 1280, 'webp']);
  const sheetMeta = await sharp(files.get('spritesheet.webp')!).metadata();
  assert.equal(sheetMeta.width, PET_ATLAS_W);
  assert.equal(sheetMeta.height, 9 * PET_ATLAS_CELL_H);
  assert.equal(PET_ATLAS_CELL_W * 8, PET_ATLAS_W);
  const idle0 = await analyzeAlpha(files.get('idle_0.webp')!);
  assert.ok(Math.abs(idle0.bbox.bottom - 1200) <= 4, `脚底基线应接近 1200，实际 ${idle0.bbox.bottom}`);
  const head = manifest.head_box;
  assert.ok(head[2] - head[0] >= 24 && head[3] - head[1] >= 24);
  assert.ok(head[0] >= 2 && head[2] <= PET_SKIN_WINDOW.w - 2);
  assert.ok(head[3] <= PET_SKIN_WINDOW.h - 2);
  assert.equal(frameLayout.cellW, 1024);
  assert.equal(frameLayout.cellH, 1368);
  assert.equal(frameLayout.canvas.w, 960);
  assert.ok(frameLayout.scale > 0 && frameLayout.cropW > 0);
});

test('分项生成：960 母版发送 4K 请求；4K 不可用时回退 480 母版，重试按 2K 生成', async () => {
  const relay = makeRelay();
  assert.equal(resolvePetCanvas(relay), PET_SKIN_CANVAS_HIRES);
  const root = mkdtempSync(join(tmpdir(), 'fr-pet-hires-'));
  try {
    const petsDir = join(root, 'pets');
    const id = 'pet-hires-fb';
    createPetSkin(petsDir, {
      id,
      displayName: '高清回退',
      status: 'preparing',
      sourceRunId: 'run-1',
    });
    const workDir = join(petSkinDir(petsDir, id), 'work');
    saveAtlasBase(workDir, await hiresCell(200));
    saveAtlasCanvas(workDir, PET_SKIN_CANVAS_HIRES);
    assert.equal(loadAtlasCanvas(workDir)?.w, 960);
    const bodies: string[] = [];
    const config = {
      sampleModel: 'gpt-image-1',
      relay,
      dashscopeBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      bailianModel: 'aitryon-plus',
      aidgeEndpoint: 'https://aidge.invalid/',
      signedUrlTtlSeconds: 3600,
      pollIntervalMs: 5000,
      pollTimeoutMs: 300_000,
      costs: { bailianUnitCny: 0.5, aidge1kUnitCny: 0.4, aidge2kUnitCny: 0.5 },
    } satisfies AppConfig;
    const first = await generateAtlasItem({
      skinId: id,
      displayName: '高清回退',
      itemKey: 'waving',
      workDir,
      petsDir,
      sourceRunId: 'run-1',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      matte: async (png) => png,
      recordLedger: () => {},
      execute: async (_cfg, body) => {
        bodies.push(JSON.stringify(body));
        return { status: 'failed', totalLatencyMs: 1, error: 'gateway rejected: 4K resolution not supported' };
      },
    });
    assert.equal(first.ok, false);
    assert.equal((JSON.parse(bodies[0]!) as { params: { resolution?: string } }).params.resolution, '4K');
    assert.equal(loadAtlasCanvas(workDir)?.w, 480);
    assert.match(first.error!, /480/);

    const second = await generateAtlasItem({
      skinId: id,
      displayName: '高清回退',
      itemKey: 'waving',
      workDir,
      petsDir,
      sourceRunId: 'run-1',
      slot: 'shot-1',
      slotLabel: '街拍',
      config,
      runsDir: join(root, 'runs'),
      matte: async (png) => png,
      recordLedger: () => {},
      execute: async (_cfg, body) => {
        bodies.push(JSON.stringify(body));
        const cells: string[] = [];
        for (let index = 0; index < 8; index += 1) {
          const left = (index % 4) * 512;
          const top = Math.floor(index / 4) * 684;
          cells.push(`<rect x="${left}" y="${top}" width="512" height="684" fill="${KEY}"/>`);
          cells.push(`<rect x="${left + 200}" y="${top + 100}" width="100" height="520" fill="#c0504d"/>`);
        }
        const strip = await sharp(Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="2048" height="1368">${cells.join('')}</svg>`,
        )).png().toBuffer();
        return { status: 'succeeded', totalLatencyMs: 1, resultUrl: `data:image/png;base64,${strip.toString('base64')}`, usage: { cost: 0.03 } };
      },
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    // 重试提示词里会带上上一次 4K 失败原因，但请求的分辨率参数必须是 2K。
    assert.equal((JSON.parse(bodies.at(-1)!) as { params: { resolution?: string } }).params.resolution, '2K');
    assert.equal(getPetSkin(petsDir, id)?.status, 'preparing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});