// Phase 0 原型的真浏览器冒烟测试：用 Chrome DevTools Protocol 驱动鼠标/拖拽/点击。
// 默认依次跑 tee-jeans 和 navy-dress 两套皮肤；可用 PET_SKINS=navy-dress 只跑一套。
// 需要先在本机起 http.server 在 8765 端口，或者用 PET_URL 指定页面地址。
// 用法：node scripts/pet/rig-spike/smoke_test.mjs

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PAGE_URL = process.env.PET_URL || 'http://127.0.0.1:8765/scripts/pet/rig-spike/index.html';
const PORT = Number(process.env.CDP_PORT || 9333);
const SKINS = (process.env.PET_SKINS || 'tee-jeans,navy-dress,ai-dress')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'debug');
mkdirSync(outDir, { recursive: true });

function skinManifest(skinId) {
  try {
    return JSON.parse(readFileSync(join(here, 'assets', skinId, 'rig.json'), 'utf8'));
  } catch {
    return {};
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`PASS: ${message}`);
}

async function waitForTarget() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
      const page = targets.find((item) => item.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // Chrome 还没起来
    }
    await sleep(150);
  }
  throw new Error('Chrome 调试端口没有就绪');
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }

  close() {
    this.ws.close();
  }
}

async function runSkin(cdp, skinId, expectSkirt, expectedExpressions) {
  console.log(`\n--- ${skinId} ---`);
  const url = new URL(PAGE_URL);
  url.searchParams.set('skin', skinId);
  await cdp.send('Page.navigate', { url: url.toString() });

  let loaded = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      const state = await cdp.evaluate('window.petSpike ? window.petSpike.getState() : null');
      if (state?.skin === skinId && state.ready) {
        loaded = true;
        break;
      }
    } catch {
      // 页面还在切换
    }
    await sleep(100);
  }
  assert(loaded, `[${skinId}] 原型加载并切到该皮肤`);
  await sleep(450);

  const rect = await cdp.evaluate(`(() => {
    const r = document.getElementById('pet').getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;

  const mouse = (type, x, y, buttons = 0) => cdp.send('Input.dispatchMouseEvent', {
    type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1,
  });
  const screenshot = async (name) => {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(outDir, name), Buffer.from(shot.data, 'base64'));
  };
  const state = () => cdp.evaluate('window.petSpike.getState()');

  let s = await state();
  assert(s.hasSkirt === expectSkirt, `[${skinId}] 裙摆部件存在=${expectSkirt}`);
  assert(s.hasSkirtHem === expectSkirt, `[${skinId}] 裙摆下摆段存在=${expectSkirt}`);
  assert(s.skin === skinId, `[${skinId}] 当前皮肤正确`);
  assert(
    JSON.stringify(s.availableExpressions) === JSON.stringify(expectedExpressions),
    `[${skinId}] 可用表情=${JSON.stringify(expectedExpressions)}`,
  );

  // 1) 视线跟随：鼠标移到画布右上方
  await mouse('mouseMoved', rect.x + rect.w * 0.9, rect.y + rect.h * 0.2);
  await sleep(520);
  s = await state();
  assert(s.gaze.x > 0.45 && s.gaze.y < 0, `[${skinId}] 视线跟随鼠标：gaze=${s.gaze.x.toFixed(2)},${s.gaze.y.toFixed(2)}`);
  await screenshot(`test_${skinId}_gaze.png`);

  // 2) 挥手按钮 + 自动回到待机
  await cdp.evaluate(`document.getElementById('btn-wave').click()`);
  await sleep(760);
  s = await state();
  assert(s.action === 'waving', `[${skinId}] 挥手按钮切换到 waving`);
  await screenshot(`test_${skinId}_wave.png`);
  await sleep(2300);
  s = await state();
  assert(s.action === 'idle', `[${skinId}] waving 播完自动回到 idle（实际 ${s.action}）`);

  // 3) 拖拽：拖动 + 倾斜 + 手臂/裙摆物理 + 松手落地
  await mouse('mouseMoved', cx, cy);
  await mouse('mousePressed', cx, cy, 1);
  await sleep(60);
  let maxTilt = 0;
  let maxArm = 0;
  let maxSkirt = 0;
  let maxHem = 0;
  for (let i = 1; i <= 8; i += 1) {
    await mouse('mouseMoved', cx + i * 8, cy - i * 4, 1);
    await sleep(40);
    s = await state();
    maxTilt = Math.max(maxTilt, Math.abs(s.tilt));
    maxArm = Math.max(maxArm, Math.abs(s.springs.armL), Math.abs(s.springs.armR));
    maxSkirt = Math.max(maxSkirt, Math.abs(s.springs.skirt));
    maxHem = Math.max(maxHem, Math.abs(s.springs.skirtHem));
  }
  s = await state();
  assert(s.drag.active && s.drag.moved, `[${skinId}] 按住并移动后进入拖拽`);
  assert(maxTilt > 1.5, `[${skinId}] 拖拽时身体倾斜（max tilt=${maxTilt.toFixed(2)}°）`);
  assert(maxArm > 0.2, `[${skinId}] 拖拽时手臂有物理滞后（max arm=${maxArm.toFixed(2)}）`);
  if (expectSkirt) {
    assert(maxSkirt > 1, `[${skinId}] 拖拽时裙摆有物理滞后（max skirt=${maxSkirt.toFixed(2)}°）`);
    assert(maxHem > 0.5, `[${skinId}] 拖拽时下摆有次级滞后（max hem=${maxHem.toFixed(2)}°）`);
  } else {
    assert(maxSkirt < 0.01 && maxHem < 0.01, `[${skinId}] 裤装不驱动裙摆/下摆`);
  }
  await screenshot(`test_${skinId}_drag.png`);
  await mouse('mouseReleased', cx + 64, cy - 32, 0);
  await sleep(650);
  s = await state();
  assert(!s.drag.active && Math.abs(s.tilt) < 3, `[${skinId}] 松手后倾斜回正（tilt=${s.tilt.toFixed(2)}°）`);
  assert(s.root.x > 20, `[${skinId}] 松手后停在拖到的位置（root.x=${s.root.x.toFixed(1)}）`);
  if (expectSkirt) {
    assert(Math.abs(s.springs.skirt) < 5, `[${skinId}] 松手后裙摆回落（skirt=${s.springs.skirt.toFixed(2)}°）`);
    assert(Math.abs(s.springs.skirtHem) < 5, `[${skinId}] 松手后下摆回落（hem=${s.springs.skirtHem.toFixed(2)}°）`);
  }

  // 4) 点头顶 → 挥手；点身体 → 点头反应
  await cdp.evaluate('window.petSpike.resetPet()');
  await sleep(350);
  await mouse('mousePressed', cx, rect.y + rect.h * 0.27, 1);
  await mouse('mouseReleased', cx, rect.y + rect.h * 0.27, 0);
  await sleep(280);
  s = await state();
  assert(s.action === 'waving', `[${skinId}] 点头顶触发挥手（实际 ${s.action}）`);
  await mouse('mousePressed', cx, rect.y + rect.h * 0.65, 1);
  await mouse('mouseReleased', cx, rect.y + rect.h * 0.65, 0);
  await sleep(280);
  s = await state();
  assert(s.action === 'click', `[${skinId}] 点身体触发 click（实际 ${s.action}）`);

  // 5) 随机眨眼：页面内按动画帧采样峰值，避免 CDP 往返时机抖动漏掉闭合峰
  const blinkPeak = await cdp.evaluate(`new Promise((resolve) => {
    window.petSpike.blinkNow();
    let peak = 0;
    const start = performance.now();
    const tick = () => {
      peak = Math.max(peak, window.petSpike.getState().blink);
      if (performance.now() - start < 240) requestAnimationFrame(tick);
      else resolve(peak);
    };
    requestAnimationFrame(tick);
  })`);
  assert(blinkPeak > 0.6, `[${skinId}] 眨眼时眼睛闭合（blink=${blinkPeak.toFixed(2)}）`);
  await sleep(300);
  s = await state();
  assert(s.blink < 0.05, `[${skinId}] 眨眼后恢复睁开（blink=${s.blink.toFixed(2)}）`);

  // 5b) 表情切换：有表情包时切到每个表情并截图，再回到 neutral
  for (const name of expectedExpressions) {
    const ok = await cdp.evaluate(`window.petSpike.setExpression(${JSON.stringify(name)})`);
    await sleep(120);
    s = await state();
    assert(ok && s.expression === name, `[${skinId}] 表情切换到 ${name}（实际 ${s.expression}）`);
    await screenshot(`test_${skinId}_expr_${name}.png`);
  }
  if (expectedExpressions.length > 0) {
    const bad = await cdp.evaluate("window.petSpike.setExpression('__no_such_expression__')");
    s = await state();
    assert(!bad && s.expression === 'neutral', `[${skinId}] 不存在的表情回落到 neutral`);
    await cdp.evaluate('window.petSpike.setExpression("neutral")');
  }

  // 6) 帧率（等动作结束、EMA 稳定后再采样）
  await sleep(600);
  s = await state();
  assert(s.fps > 40, `[${skinId}] 浏览器里帧率足够（fps=${s.fps.toFixed(1)}）`);
}

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'pet-rig-spike-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1100,820',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const wsUrl = await waitForTarget();
    cdp = new Cdp(wsUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1100, height: 820, deviceScaleFactor: 1, mobile: false,
    });

    for (const skinId of SKINS) {
      const rig = skinManifest(skinId);
      const expectSkirt = Boolean(rig.textures?.skirt && rig.textures?.skirt_hem);
      const expectedExpressions = Object.keys(rig.expressions ?? {});
      await runSkin(cdp, skinId, expectSkirt, expectedExpressions);
    }

    console.log(`\n全部冒烟项通过（${SKINS.join(', ')}）。`);
  } finally {
    cdp?.close();
    chrome.kill();
    await sleep(300);
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      // Chrome 有时还攥着临时目录，忽略
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});