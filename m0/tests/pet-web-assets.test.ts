import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ROOT } from '../src/config.ts';
import { WEB_STATIC_FILES } from '../src/web.ts';

const webDir = join(ROOT, 'web');

test('pet view assets are linked in order and pet.js loads without touching the DOM', () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const styleIndex = html.indexOf('href="/style.css"');
  const petCssIndex = html.indexOf('href="/pet/pet.css"');
  assert.ok(styleIndex >= 0 && petCssIndex > styleIndex, 'pet.css 应在 style.css 之后加载');
  const atlasCssIndex = html.indexOf('href="/pet/atlas-preview.css"');
  assert.ok(atlasCssIndex > petCssIndex, 'atlas-preview.css 应在 pet.css 之后加载');
  const dialogCssIndex = html.indexOf('href="/pet/pet-atlas-dialog.css"');
  assert.ok(dialogCssIndex > atlasCssIndex, 'pet-atlas-dialog.css 应在 atlas-preview.css 之后加载');
  const petCardsIndex = html.indexOf('src="/pet/pet-cards.js"');
  const atlasPreviewIndex = html.indexOf('src="/pet/atlas-preview.js"');
  const draftRunnerIndex = html.indexOf('src="/pet/pet-draft-runner.js"');
  const atlasDialogIndex = html.indexOf('src="/pet/pet-atlas-dialog.js"');
  const petJsIndex = html.indexOf('src="/pet/pet.js"');
  const appIndex = html.indexOf('src="/app.js"');
  assert.ok(
    petCardsIndex >= 0 &&
      atlasPreviewIndex > petCardsIndex &&
      draftRunnerIndex > atlasPreviewIndex &&
      atlasDialogIndex > draftRunnerIndex &&
      petJsIndex > atlasDialogIndex &&
      appIndex > petJsIndex,
    'pet-cards.js、atlas-preview.js、pet-draft-runner.js、pet-atlas-dialog.js 应在 pet.js 之前、pet.js 在 app.js 之前加载',
  );
  assert.match(html, /<script src="\/pet\/pet\.js"><\/script>/, 'pet.js 应为同步经典脚本');
  assert.equal(
    /rig-model|rig-preview|pet-rig|pet-render-kind/.test(html),
    false,
    'index.html 不再引用 2.5D 桌宠资源',
  );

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
  assert.match(html, /class="pet-skins-foot"[\s\S]*?id="pet-skins-more"/, '皮肤区应有加载更多按钮');
  assert.match(petCss, /\.pet-skins-foot\b/);
  assert.match(petJs, /PET_SKINS_PAGE_SIZE = 10/);
  assert.match(petJs, /PET_SOURCE_PAGE_SIZE = 10/);

  const atlasJs = readFileSync(join(webDir, 'pet', 'atlas-preview.js'), 'utf8');
  const atlasSandbox: Record<string, unknown> = {};
  vm.runInNewContext(atlasJs, atlasSandbox, { filename: 'web/pet/atlas-preview.js' });
  const atlasApi = atlasSandbox.FittingRoomAtlasPreview as { create?: unknown; nextStep?: unknown } | undefined;
  assert.ok(atlasApi, 'atlas-preview.js 应暴露 FittingRoomAtlasPreview 命名空间');
  assert.equal(typeof atlasApi.create, 'function');
  assert.equal(typeof atlasApi.nextStep, 'function');
  const atlasCss = readFileSync(join(webDir, 'pet', 'atlas-preview.css'), 'utf8');
  assert.match(atlasCss, /pet-atlas-canvas/);

  const runnerJs = readFileSync(join(webDir, 'pet', 'pet-draft-runner.js'), 'utf8');
  const runnerSandbox: Record<string, unknown> = {};
  vm.runInNewContext(runnerJs, runnerSandbox, { filename: 'web/pet/pet-draft-runner.js' });
  const runnerApi = runnerSandbox.FittingRoomPetDraftRunner as { create?: unknown } | undefined;
  assert.ok(runnerApi, 'pet-draft-runner.js 应暴露 FittingRoomPetDraftRunner 命名空间');
  assert.equal(typeof runnerApi.create, 'function');

  const dialogJs = readFileSync(join(webDir, 'pet', 'pet-atlas-dialog.js'), 'utf8');
  const dialogSandbox: Record<string, unknown> = {};
  vm.runInNewContext(dialogJs, dialogSandbox, { filename: 'web/pet/pet-atlas-dialog.js' });
  const dialogApi = dialogSandbox.FittingRoomPetAtlasDialog as { create?: unknown } | undefined;
  assert.ok(dialogApi, 'pet-atlas-dialog.js 应暴露 FittingRoomPetAtlasDialog 命名空间');
  assert.equal(typeof dialogApi.create, 'function');
  const dialogCss = readFileSync(join(webDir, 'pet', 'pet-atlas-dialog.css'), 'utf8');
  assert.match(dialogCss, /pet-atlas-dialog/);

  const actionCssIndex = html.indexOf('href="/pet/pet-action-dialog.css"');
  assert.ok(actionCssIndex > dialogCssIndex, 'pet-action-dialog.css 应在 pet-atlas-dialog.css 之后加载');
  const actionDialogIndex = html.indexOf('src="/pet/pet-action-dialog.js"');
  assert.ok(
    actionDialogIndex > atlasDialogIndex && actionDialogIndex < petJsIndex,
    'pet-action-dialog.js 应在 pet-atlas-dialog.js 之后、pet.js 之前加载',
  );
  const actionDialogJs = readFileSync(join(webDir, 'pet', 'pet-action-dialog.js'), 'utf8');
  const actionSandbox: Record<string, unknown> = {};
  vm.runInNewContext(actionDialogJs, actionSandbox, { filename: 'web/pet/pet-action-dialog.js' });
  const actionApi = actionSandbox.FittingRoomPetActionDialog as { create?: unknown; isActiveJob?: unknown } | undefined;
  assert.ok(actionApi, 'pet-action-dialog.js 应暴露 FittingRoomPetActionDialog 命名空间');
  assert.equal(typeof actionApi.create, 'function');
  assert.equal(typeof actionApi.isActiveJob, 'function');
  const actionCss = readFileSync(join(webDir, 'pet', 'pet-action-dialog.css'), 'utf8');
  assert.match(actionCss, /pet-action-dialog/);

  const petAccessIndex = html.indexOf('src="/pet/pet-access.js"');
  const adminUsersIndex = html.indexOf('src="/admin/admin-users.js"');
  assert.ok(
    petAccessIndex > petJsIndex && adminUsersIndex > petAccessIndex && appIndex > adminUsersIndex,
    'pet-access.js、admin-users.js 应在 pet.js 之后、app.js 之前加载',
  );
  assert.match(html, /<script src="\/pet\/pet-access\.js"><\/script>/, 'pet-access.js 应为同步经典脚本');
  assert.match(html, /<script src="\/admin\/admin-users\.js"><\/script>/, 'admin-users.js 应为同步经典脚本');

  const petAccessJs = readFileSync(join(webDir, 'pet', 'pet-access.js'), 'utf8');
  const petAccessSandbox: Record<string, unknown> = {};
  vm.runInNewContext(petAccessJs, petAccessSandbox, { filename: 'web/pet/pet-access.js' });
  const petAccessApi = petAccessSandbox.FittingRoomPetAccess as { create?: unknown } | undefined;
  assert.ok(petAccessApi, 'pet-access.js 应暴露 FittingRoomPetAccess 命名空间');
  assert.equal(typeof petAccessApi.create, 'function');

  const adminUsersJs = readFileSync(join(webDir, 'admin', 'admin-users.js'), 'utf8');
  const adminUsersSandbox: Record<string, unknown> = {};
  vm.runInNewContext(adminUsersJs, adminUsersSandbox, { filename: 'web/admin/admin-users.js' });
  const adminUsersApi = adminUsersSandbox.FittingRoomAdminUsers as { create?: unknown } | undefined;
  assert.ok(adminUsersApi, 'admin-users.js 应暴露 FittingRoomAdminUsers 命名空间');
  assert.equal(typeof adminUsersApi.create, 'function');

  const appJs = readFileSync(join(webDir, 'app.js'), 'utf8');
  assert.match(appJs, /globalThis\.FittingRoomPet\.create\(\{/);
  assert.match(appJs, /petView\.enter\(\)/);
  assert.match(appJs, /petView\.leave\(\)/);
  assert.match(appJs, /globalThis\.FittingRoomPetAccess\.create\(\{/);
  assert.match(appJs, /globalThis\.FittingRoomAdminUsers\.create\(\{/);
});

test('every local script and stylesheet referenced by index.html is in the static allowlist', () => {
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  const refs = new Set<string>();
  const pattern = /<(?:script[^>]*\bsrc|link[^>]*\bhref)="(\/[^"]+\.(?:js|css))"/g;
  for (const match of html.matchAll(pattern)) refs.add(match[1]!);
  // 防止正则漏提取导致用例空转：至少应覆盖到上次漏登记的追加动作弹窗资源。
  assert.ok(refs.has('/pet/pet-action-dialog.js'), '应提取到 /pet/pet-action-dialog.js');
  assert.ok(refs.has('/pet/pet-action-dialog.css'), '应提取到 /pet/pet-action-dialog.css');
  for (const ref of refs) {
    const relative = WEB_STATIC_FILES[ref];
    assert.ok(relative, `${ref} 缺少 WEB_STATIC_FILES 白名单条目，浏览器会拿到 404 并中断页面初始化`);
    assert.ok(existsSync(join(webDir, relative)), `${ref} 映射的文件 web/${relative} 不存在`);
  }
});