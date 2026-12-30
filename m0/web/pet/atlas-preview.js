/*
 * 桌宠动作图集预览：按 pet.json 的 render 轨道表切 8×9 spritesheet.webp（单格 192×208），
 * 循环动作按 stepMs 循环，单次动作播完回落待机；图集加载失败时用 idle_0 PNG 兜底。
 * 经典脚本命名空间 FittingRoomAtlasPreview；加载期不访问 DOM。
 */
(function attachAtlasPreview(root) {
  'use strict';

  var COLS = 8;
  var ROWS = 9;
  var CELL_W = 192;
  var CELL_H = 208;
  var ACTION_LABELS = {
    idle: '待机',
    'running-right': '向右跑',
    'running-left': '向左跑',
    waving: '挥手',
    jumping: '跳跃',
    failed: '沮丧',
    waiting: '等待',
    running: '忙碌',
    review: '张望',
    dance: '跳舞',
    eat: '干饭',
    sleep: '打盹',
  };
  var ACTION_ORDER = ['idle', 'running-right', 'running-left', 'waving', 'jumping', 'failed', 'waiting', 'running', 'review'];

  /** 把 render 描述整理成按行序排列的动作轨道列表。 */
  function trackList(render) {
    var tracks = (render && render.tracks) || {};
    var names = render && Array.isArray(render.actions) && render.actions.length ? render.actions : ACTION_ORDER;
    var list = [];
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      var track = tracks[name];
      if (!track || !Number.isFinite(Number(track.row))) continue;
      list.push({
        name: name,
        label: ACTION_LABELS[name] || name,
        row: Number(track.row),
        frames: Math.max(1, Number(track.frames) || COLS),
        stepMs: Math.max(40, Number(track.stepMs) || 150),
        loop: track.loop !== false,
      });
    }
    return list;
  }

  /** 推进一帧：循环动作回到第 0 帧，单次动作播完切回待机第 0 帧。 */
  function nextStep(name, frameIndex, tracks) {
    var track = tracks && tracks[name];
    if (!track) return { action: 'idle', index: 0 };
    var frames = Math.max(1, Number(track.frames) || COLS);
    var next = Number(frameIndex) + 1;
    if (next < frames) return { action: name, index: next };
    if (track.loop === false) return { action: 'idle', index: 0 };
    return { action: name, index: 0 };
  }

  function create(deps) {
    var el = deps.el;
    var players = deps.players;

    function buildPreview(skin) {
      var render = skin && skin.render;
      var urls = skin && skin.atlasUrls;
      if (!render || render.kind !== 'atlas' || !urls || !urls.atlas) return undefined;
      var list = trackList(render);
      if (!list.length) return undefined;
      var tracks = render.tracks || {};
      if (!tracks.idle) return undefined;

      var wrap = el('div', 'pet-preview pet-atlas-preview');
      var stage = el('div', 'pet-preview-stage pet-atlas-stage');
      var canvas = document.createElement('canvas');
      canvas.width = CELL_W;
      canvas.height = CELL_H;
      canvas.className = 'pet-atlas-canvas';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', (skin.displayName || '桌宠') + ' 动作预览');
      stage.append(canvas);
      var controls = el('div', 'pet-preview-rows');
      var rowButtons = new Map();
      var state = { action: 'idle', index: 0, img: null, failed: false };
      var timer = 0;
      var alive = true;
      var ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

      var player = {
        destroy: function () {
          alive = false;
          if (timer) window.clearTimeout(timer);
          timer = 0;
          players.delete(player);
        },
      };
      players.add(player);
      wrap.petDestroy = player.destroy;

      var draw = function () {
        if (!ctx || !state.img || state.failed) return;
        var track = tracks[state.action] || tracks.idle;
        var row = Number(track && track.row) || 0;
        ctx.clearRect(0, 0, CELL_W, CELL_H);
        ctx.drawImage(state.img, state.index * CELL_W, row * CELL_H, CELL_W, CELL_H, 0, 0, CELL_W, CELL_H);
      };

      var schedule = function (action) {
        if (timer) window.clearTimeout(timer);
        timer = 0;
        if (state.failed) return;
        var track = tracks[action] || tracks.idle;
        timer = window.setTimeout(tick, Math.max(40, Number(track && track.stepMs) || 150));
      };

      var tick = function () {
        timer = 0;
        if (!alive || state.failed) return;
        var step = nextStep(state.action, state.index, tracks);
        state.action = step.action;
        state.index = step.index;
        setActive();
        draw();
        schedule(state.action);
      };

      var setActive = function () {
        rowButtons.forEach(function (button, name) {
          button.classList.toggle('is-active', name === state.action);
        });
      };

      var selectAction = function (name) {
        if (!tracks[name]) name = 'idle';
        state.action = name;
        state.index = 0;
        setActive();
        draw();
        schedule(name);
      };

      var showFallback = function (message) {
        state.failed = true;
        if (timer) window.clearTimeout(timer);
        timer = 0;
        stage.textContent = '';
        var fallbackUrl = skin.frameUrls && skin.frameUrls.idle_0;
        if (fallbackUrl) {
          var img = el('img', 'pet-preview-frame');
          img.alt = (skin.displayName || '桌宠') + ' 待机';
          img.src = fallbackUrl;
          stage.append(img);
        }
        wrap.append(el('p', 'hint pet-atlas-fallback', message));
      };

      for (var i = 0; i < list.length; i += 1) {
        (function (item) {
          var button = el('button', 'pet-preview-row');
          button.type = 'button';
          button.title = '播放「' + item.label + '」动作';
          button.append(
            el('span', 'pet-preview-label', item.label),
            el('span', 'pet-preview-frames', item.frames + ' 帧'),
          );
          button.addEventListener('click', function () { selectAction(item.name); });
          rowButtons.set(item.name, button);
          controls.append(button);
        })(list[i]);
      }
      wrap.append(stage, controls);
      selectAction('idle');

      var image = new Image();
      image.onload = function () {
        if (!alive) return;
        state.img = image;
        draw();
      };
      image.onerror = function () {
        if (!alive) return;
        showFallback('图集加载失败，暂用待机帧兜底显示');
      };
      image.src = urls.atlas;

      // 读取 atlas.json 核对轨道表；读取失败时仍按 pet.json 的 render.tracks 播放。
      if (urls.manifest && typeof fetch === 'function') {
        fetch(urls.manifest, { credentials: 'same-origin', cache: 'no-store' })
          .then(function (response) { return response.ok ? response.json() : undefined; })
          .then(function (manifest) {
            if (!alive || !manifest || !manifest.tracks || typeof manifest.tracks !== 'object') return;
            var keys = Object.keys(manifest.tracks);
            for (var k = 0; k < keys.length; k += 1) {
              if (!tracks[keys[k]]) tracks[keys[k]] = manifest.tracks[keys[k]];
            }
          })
          .catch(function () {});
      }
      return wrap;
    }

    return { buildPreview: buildPreview };
  }

  root.FittingRoomAtlasPreview = {
    create: create,
    trackList: trackList,
    nextStep: nextStep,
    ACTION_LABELS: ACTION_LABELS,
    COLS: COLS,
    ROWS: ROWS,
    CELL_W: CELL_W,
    CELL_H: CELL_H,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
