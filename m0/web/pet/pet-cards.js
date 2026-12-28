/*
 * 桌宠皮肤卡片与动作表帧预览：从 pet.js 抽出，供动作表皮肤（每行帧播放）和 2.5D 皮肤共用卡片外壳。
 * 经典脚本命名空间 FittingRoomPetCards；不访问 DOM（元素由调用方传入的 el() 创建）。
 */
(function attachPetCards(root) {
  'use strict';

  var EXPRESSION_LABELS = {
    smile: '微笑',
    surprised: '惊讶',
    happy: '开心',
    wink: '眨眼',
  };

  function petExpressionLabel(name) {
    return EXPRESSION_LABELS[name] || name;
  }

  function isRigSkin(skin) {
    return Boolean(skin && (skin.renderKind === 'rig' || (skin.render && skin.render.kind === 'rig')));
  }

  function create(deps) {
    var el = deps.el;
    var openLightbox = deps.openLightbox;
    var costLabel = deps.costLabel;
    var formatDateTime = deps.formatDateTime;
    var petActionLabel = deps.petActionLabel;
    var petStatusLabel = deps.petStatusLabel;
    var players = deps.players;
    var onDelete = deps.onDelete;
    var buildRigPreview = typeof deps.buildRigPreview === 'function' ? deps.buildRigPreview : function () { return undefined; };
    var petIdleStepMs = deps.petIdleStepMs || 360;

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

    function rigMeta(skin) {
      var parts = [];
      var render = skin.render || {};
      var actions = Array.isArray(render.actions) ? render.actions : [];
      if (actions.length) {
        parts.push('动作：' + actions.map(petActionLabel).join(' / '));
      }
      var expressions = Array.isArray(render.expressions) ? render.expressions : [];
      if (expressions.length) {
        parts.push('表情：' + expressions.map(petExpressionLabel).join(' / '));
      }
      return parts;
    }

    function buildPetSkinCard(skin) {
      var rig = isRigSkin(skin);
      var card = el('div', 'pet-skin-card');
      var head = el('div', 'pet-skin-head');
      var title = el('div', 'pet-skin-title');
      title.append(
        el('strong', null, skin.displayName || skin.id),
        el('span', 'pet-skin-kind', rig ? '2.5D 骨骼' : '动作表'),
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
      if (skin.slotLabel) metaParts.push('来源：' + skin.slotLabel);
      if (skin.status === 'succeeded') {
        var rows = petSkinRows(skin);
        if (rig) {
          metaParts.push.apply(metaParts, rigMeta(skin));
        } else if (rows.length) {
          metaParts.push('动作：' + rows.map(function (row) { return row.label + ' ' + row.keys.length + ' 帧'; }).join(' / '));
        }
        if (typeof skin.estimatedCostCny === 'number' || typeof skin.actualCostCny === 'number') {
          metaParts.push('费用：' + costLabel(skin.estimatedCostCny, skin.actualCostCny));
        }
        if (skin.bundleBytes) metaParts.push('包体：' + (skin.bundleBytes / 1024 / 1024).toFixed(1) + 'MB');
      }
      metaParts.push('更新：' + formatDateTime(skin.updatedAt || skin.createdAt));
      card.append(el('p', 'pet-skin-meta', metaParts.join(' · ')));

      if (skin.status === 'failed') {
        card.append(el('p', 'error', '生成失败：' + (skin.error || '未知错误')));
        return card;
      }
      if (skin.status === 'succeeded') {
        var preview = rig ? buildRigPreview(skin) : buildPetPreview(skin);
        if (preview) card.append(preview);
        return card;
      }
      card.append(el('p', 'muted', rig
        ? '正在生成 2.5D 候选底图、自动拆层并打包，通常需要 2–4 分钟左右…'
        : '正在生成 8×5 动作表并本地抠图打包，通常需要 2–3 分钟左右…'));
      return card;
    }

    return {
      petSkinRows: petSkinRows,
      buildPetPreview: buildPetPreview,
      buildPetSkinCard: buildPetSkinCard,
      petExpressionLabel: petExpressionLabel,
    };
  }

  root.FittingRoomPetCards = { create: create, petExpressionLabel: petExpressionLabel };
})(typeof globalThis !== 'undefined' ? globalThis : this);
