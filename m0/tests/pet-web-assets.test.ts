import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';

const webDir = join(ROOT, 'web');

test('pet view assets are linked in order and pet.js loads without touching the DOM', () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const styleIndex = html.indexOf('href="/style.css"');
  const petCssIndex = html.indexOf('href="/pet/pet.css"');
  const petRigCssIndex = html.indexOf('href="/pet/pet-rig.css"');
  assert.ok(styleIndex >= 0 && petCssIndex > styleIndex, 'pet.css 应在 style.css 之后加载');
  assert.ok(petRigCssIndex > petCssIndex, 'pet-rig.css 应在 pet.css 之后加载');
  const layerIndex = html.indexOf('src="/layer-plan.js"');
  const rigModelIndex = html.indexOf('src="/rig-model.js"');
  const rigPreviewIndex = html.indexOf('src="/pet/rig-preview.js"');
  const petCardsIndex = html.indexOf('src="/pet/pet-cards.js"');
  const petRigIndex = html.indexOf('src="/pet/pet-rig.js"');
  const petJsIndex = html.indexOf('src="/pet/pet.js"');
  const appIndex = html.indexOf('src="/app.js"');
  assert.ok(
    layerIndex >= 0 && rigModelIndex > layerIndex && rigPreviewIndex > rigModelIndex
      && petCardsIndex > rigPreviewIndex && petRigIndex > petCardsIndex
      && petJsIndex > petRigIndex && appIndex > petJsIndex,
    '2.5D 脚本应在 layer-plan.js 之后、pet.js 之前，pet.js 在 app.js 之前加载',
  );
  assert.match(html, /<script src="\/pet\/pet\.js"><\/script>/, 'pet.js 应为同步经典脚本');
  assert.match(html, /<select id="pet-render-kind">/, '应提供动作表/2.5D 渲染类型选择');
  assert.match(html, /<option value="rig">/, '渲染类型应包含 2.5D 选项');
  assert.match(html, /id="pet-rig-hint"/, '应提供 2.5D 费用/不可用提示');

  const petCss = readFileSync(join(webDir, 'pet', 'pet.css'), 'utf8');
  assert.match(petCss, /\.pet-view\b/);
  assert.match(petCss, /\.pet-field\b/);
  const styleCss = readFileSync(join(webDir, 'style.css'), 'utf8');
  assert.equal(styleCss.includes('/* ---------- 桌宠视图 ---------- */'), false, '桌宠样式已移出 style.css');

  const petJs = readFileSync(join(webDir, 'pet', 'pet.js'), 'utf8');
  const sandbox: Record<string, unknown> = {};
  // 加载期不应访问 DOM：沙箱里没有 document / window。
  vm.runInNewContext(petJs, sandbox, { filename: 'web/pet/pet.js' });
  const api = sandbox.FittingRoomPet as { create?: unknown } | undefined;
  assert.ok(api, 'pet.js 应暴露 FittingRoomPet 命名空间');
  assert.equal(typeof api.create, 'function');

  const appJs = readFileSync(join(webDir, 'app.js'), 'utf8');
  assert.match(appJs, /globalThis\.FittingRoomPet\.create\(\{/);
  assert.match(appJs, /petView\.enter\(\)/);
  assert.match(appJs, /petView\.leave\(\)/);
});