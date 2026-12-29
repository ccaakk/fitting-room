/*
 * 桌宠皮肤卡片与预览：图集皮肤用 Canvas 按轨道表切帧播放，旧动作表皮肤回退到逐帧 PNG；
 * 从 pet.js 抽出，经典脚本命名空间 FittingRoomPetCards；不访问 DOM（元素由调用方传入的 el() 创建）。
 */
(function attachPetCards(root) {
  'use strict';

  function create(deps) {
    var el = deps.el;
    var openLightbox = deps.openLightbox;
    var costLabel = deps.costLabel;
    var formatDateTime = deps.formatDateTime;
    var petActionLabel = deps.petActionLabel;
    var petStatusLabel = deps.petStatusLabel;
    var players = deps.players;
    var onDelete = deps.onDelete;
    var onResume = deps.onResume;
    var petIdleStepMs = deps.petIdleStepMs || 360;
    var atlasPreview = root.FittingRoomAtlasPreview && typeof root.FittingRoomAtlasPreview.create === 'function'
      ? root.FittingRoomAtlasPreview.create({ el: el, players: players })
      : undefined;

    /** 把动作表皮肤记录拆成可预览的动作行：待机循环 + 挥手/跳跃/向左跑/向右跑 等 actions。 */
    function petSkinRows(skin) {
      var rows = [];
      var idleKeys = Array.isArray(skin.idleCycle) ? skin.idleCycle : [];
      if (idleKeys.length) {
        rows.push({ key: 'idle', label: petActionLabel('idle'), keys: idleKeys, stepMs: petIdleStepMs });
      }
      var actions = skin.actions || {};
      for (var i = 0; i < Object.keys(actions).length; i += 1) {
        var name = Object.keys(actions)[i];
        var keys = actions[name];
        if (!Array.isArray(keys) || !keys.length) continue;
        var step = Number(skin.actionStepsMs && skin.actionStepsMs[name]);
        rows.push({ key: name, label: petActionLabel(name), keys: keys, stepMs: Number.isFinite(step) && step > 0 ? step : 140 });
      }
      return rows;
    }

    /** 每张皮肤一个小播放器：左边舞台逐帧播放，右边按动作切换；帧图只加载当前行。 */
    function buildPetPreview(skin) {
      var rows = petSkinRows(skin);
      var frameUrls = skin.frameUrls || {};
      if (!rows.length || Object.keys(frameUrls).length === 0) return undefined;
      var wrap = el('div', 'pet-preview');
      var stage = el('div', 'pet-preview-stage');
      var controls = el('div', 'pet-preview-rows');
      var rowButtons = new Map();
      var built = new Map();
      var current;
      var frameIndex = 0;
      var timer = 0;
      var alive = true;

      var player = {
        destroy: function () {
          alive = false;
          if (timer) window.clearTimeout(timer);
          timer = 0;
          players.delete(player);
        },
      };
      players.add(player);

      var showFrame = function () {
        if (!current) return;
        var active = current.imgs[frameIndex % current.imgs.length];
        built.forEach(function (entry) {
          for (var i = 0; i < entry.imgs.length; i += 1) entry.imgs[i].hidden = entry.imgs[i] !== active;
        });
      };

      var tick = function () {
        timer = 0;
        if (!alive || !current) return;
        frameIndex = (frameIndex + 1) % current.imgs.length;
        showFrame();
        timer = window.setTimeout(tick, Math.max(40, current.stepMs));
      };

      var buildRow = function (row) {
        var existing = built.get(row.key);
        if (existing) return existing;
        var imgs = [];
        for (var i = 0; i < row.keys.length; i += 1) {
          var url = frameUrls[row.keys[i]];
          if (!url) continue;
          var img = el('img', 'pet-preview-frame');
          img.alt = (skin.displayName || '桌宠') + ' ' + row.label;
          img.hidden = true;
          img.src = url;
          stage.append(img);
          imgs.push(img);
        }
        var entry = Object.assign({}, row, { imgs: imgs });
        built.set(row.key, entry);
        return entry;
      };

      var selectRow = function (row) {
        var entry = buildRow(row);
        if (!entry.imgs.length) return;
        current = entry;
        frameIndex = 0;
        showFrame();
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(tick, Math.max(40, current.stepMs));
        rowButtons.forEach(function (button, key) {
          button.classList.toggle('is-active', key === row.key);
        });
      };

      for (var i = 0; i < rows.length; i += 1) {
        (function (row) {
          var button = el('button', 'pet-preview-row');
          button.type = 'button';
          button.title = '播放「' + row.label + '」动作';
          button.append(
            el('span', 'pet-preview-label', row.label),
            el('span', 'pet-preview-frames', row.keys.length + ' 帧'),
          );
          button.addEventListener('click', function () { selectRow(row); });
          rowButtons.set(row.key, button);
          controls.append(button);
        })(rows[i]);
      }
      wrap.append(stage, controls);
      selectRow(rows[0]);
      return wrap;
    }

    function buildPetSkinCard(skin) {
      var card = el('div', 'pet-skin-card');
      var head = el('div', 'pet-skin-head');
      var title = el('div', 'pet-skin-title');
      title.append(
        el('strong', null, skin.displayName || skin.id),
        el('span', 'pet-skin-status is-' + skin.status, petStatusLabel(skin.status)),
      );
      head.append(title);

      var actions = el('div', 'pet-skin-actions');
      if (skin.status === 'succeeded' && skin.sourceUrl) {
        var sheet = el('button', 'ghost small', '原始动作表');
        sheet.type = 'button';
        sheet.addEventListener('click', function () { openLightbox(skin.sourceUrl); });
        actions.append(sheet);
      }
      if (skin.status === 'succeeded' && skin.bundleUrl) {
        var download = el('a', 'ghost small', '下载 zip');
        download.href = skin.bundleUrl;
        download.setAttribute('download', 'fitting-' + skin.id + '.zip');
        actions.append(download);
      }
      var remove = el('button', 'ghost small danger', '删除');
      remove.type = 'button';
      remove.addEventListener('click', function () { onDelete(skin); });
      actions.append(remove);
      head.append(actions);
      card.append(head);

      var metaParts = [];
      if (skin.renderKind === 'atlas' || (skin.render && skin.render.kind === 'atlas')) metaParts.push('类型：动作图集（8×9）');
      else if (skin.renderKind === 'rig') metaParts.push('类型：2.5D 骨骼（旧）');
      if (skin.slotLabel) metaParts.push('来源：' + skin.slotLabel);
      if (skin.status === 'preparing') {
        var draftInfo = skin.draft || {};
        var readyCount = Number(draftInfo.readyCount) || 0;
        var totalCount = Number(draftInfo.totalCount) || 12;
        metaParts.push('草稿进度：已完成 ' + readyCount + ' / ' + totalCount + ' 项');
      }
      if (skin.status === 'succeeded') {
        var rows = petSkinRows(skin);
        if (rows.length) {
          metaParts.push('动作：' + rows.map(function (row) { return row.label + ' ' + row.keys.length + ' 帧'; }).join(' / '));
        }
        if (typeof skin.estimatedCostCny === 'number' || typeof skin.actualCostCny === 'number') {
          metaParts.push('费用：' + costLabel(skin.estimatedCostCny, skin.actualCostCny));
        }
        if (skin.bundleBytes) metaParts.push('包体：' + (skin.bundleBytes / 1024 / 1024).toFixed(1) + 'MB');
      }
      metaParts.push('更新：' + formatDateTime(skin.updatedAt || skin.createdAt));
      card.append(el('p', 'pet-skin-meta', metaParts.join(' · ')));

      if (skin.status === 'preparing') {
        card.append(el('p', 'muted', '草稿已保存，关闭弹窗或刷新页面后可继续生成；已完成的项不会重跑。'));
        var resume = el('button', 'ghost small', '继续生成');
        resume.type = 'button';
        resume.addEventListener('click', function () { if (typeof onResume === 'function') onResume(skin); });
        var resumeRow = el('div', 'pet-skin-actions');
        resumeRow.append(resume);
        card.append(resumeRow);
        return card;
      }
      if (skin.status === 'failed') {
        if (Array.isArray(skin.failedActions) && skin.failedActions.length) {
          card.append(el('p', 'muted', '缺失动作：' + skin.failedActions.map(petActionLabel).join('、')));
        }
        card.append(el('p', 'error', '生成失败：' + (skin.error || '未知错误')));
        if (skin.retryable) {
          var retry = el('button', 'ghost small', '重试失败动作');
          retry.type = 'button';
          retry.addEventListener('click', function () { if (typeof onResume === 'function') onResume(skin); });
          var retryRow = el('div', 'pet-skin-actions');
          retryRow.append(retry);
          card.append(retryRow);
        }
        return card;
      }
      if (skin.status === 'succeeded') {
        var preview = atlasPreview && skin.render && skin.render.kind === 'atlas'
          ? atlasPreview.buildPreview(skin)
          : undefined;
        if (!preview) preview = buildPetPreview(skin);
        if (preview) card.append(preview);
        return card;
      }
      card.append(el('p', 'muted', '正在生成 8×9 动作图集（12 次生图 + 逐行质检打包），通常需要 5–10 分钟左右…'));
      return card;
    }

    return {
      petSkinRows: petSkinRows,
      buildPetPreview: buildPetPreview,
      buildPetSkinCard: buildPetSkinCard,
    };
  }

  root.FittingRoomPetCards = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
