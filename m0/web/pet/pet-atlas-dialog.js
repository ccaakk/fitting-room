/*
 * 桌宠图集生成进度弹窗：底图 + 7 个普通动作行 + 向右跑 4 张单帧（running-left 由 running-right 镜像派生）。
 * 逐项显示等待/生成/完成/失败原因，失败项可单独重试；向右跑 4 张单帧分组展示、可逐格重试。
 * 全部 12 项齐全后点“下一步：生成桌宠”合成复核。
 * 经典脚本命名空间 FittingRoomPetAtlasDialog；加载期不访问 DOM。
 */
(function attachPetAtlasDialog(root) {
  'use strict';

  var RUNNING_PREFIX = 'running-right:';
  var ITEM_LABELS = {
    base: '标准底图',
    idle: '待机',
    'running-right': '向右跑',
    'running-right:A1': '向右跑 A1',
    'running-right:B1': '向右跑 B1',
    'running-right:A2': '向右跑 A2',
    'running-right:B2': '向右跑 B2',
    waving: '挥手',
    jumping: '跳跃',
    failed: '沮丧',
    waiting: '等待',
    running: '忙碌',
    review: '张望',
  };
  var STATUS_TEXT = {
    pending: '等待中',
    running: '生成中…',
    ready: '已完成',
    failed: '失败',
  };
  var current = null;

  function labelFor(key) {
    return ITEM_LABELS[key] || key;
  }

  function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function isActive(ctx) {
    return Boolean(ctx) && current === ctx && !ctx.closed;
  }

  function create(deps) {
    var el = deps.el;
    var apiFetch = deps.apiFetch;
    var onUpdate = typeof deps.onUpdate === 'function' ? deps.onUpdate : function () {};
    var onFinished = typeof deps.onFinished === 'function' ? deps.onFinished : function () {};
    var onClosed = typeof deps.onClosed === 'function' ? deps.onClosed : function () {};

    function applyInert(ctx) {
      var body = document.body;
      if (!body || !body.children) return;
      for (var i = 0; i < body.children.length; i += 1) {
        var child = body.children[i];
        if (!child || child === ctx.overlay) continue;
        var tag = String(child.tagName || '').toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK') continue;
        if (typeof child.hasAttribute === 'function' && child.hasAttribute('inert')) continue;
        if (typeof child.setAttribute === 'function') {
          child.setAttribute('inert', '');
          ctx.inertNodes.push(child);
        }
      }
      if (document.documentElement && document.documentElement.classList) {
        document.documentElement.classList.add('overlay-open');
      }
    }

    function restoreInert(ctx) {
      for (var i = 0; i < ctx.inertNodes.length; i += 1) {
        var node = ctx.inertNodes[i];
        if (node && typeof node.removeAttribute === 'function') node.removeAttribute('inert');
      }
      ctx.inertNodes = [];
      if (document.documentElement && document.documentElement.classList) {
        document.documentElement.classList.remove('overlay-open');
      }
    }

    function showError(ctx, message) {
      ctx.error = message || '';
      if (ctx.errorEl) {
        ctx.errorEl.textContent = ctx.error;
        ctx.errorEl.hidden = !ctx.error;
      }
    }

    function updateMetaFromDraft(ctx, draft) {
      var next = {};
      var items = draft && Array.isArray(draft.items) ? draft.items : [];
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        if (!item || typeof item.key !== 'string') continue;
        next[item.key] = {
          problems: Array.isArray(item.problems) ? item.problems : undefined,
          previewUrl: item.previewUrl,
        };
      }
      ctx.metaMap = next;
    }

    function resetRunner(ctx, items) {
      if (ctx.runner) ctx.runner.stop();
      var factory = root.FittingRoomPetDraftRunner;
      ctx.runner = factory.create({
        items: items,
        concurrency: 3,
        request: function (key) { return requestItem(ctx, key); },
        onChange: function () { render(ctx); },
      });
    }

    function renderItemRow(ctx, snapshot, key) {
      var status = snapshot.states[key] || 'pending';
      var meta = ctx.metaMap[key] || {};
      var row = el('div', 'pet-atlas-dialog-item is-' + status);
      row.setAttribute('data-item-key', key);
      if (meta.previewUrl) {
        var img = el('img', 'pet-atlas-dialog-thumb');
        img.src = meta.previewUrl;
        img.alt = (ctx.skin && ctx.skin.displayName ? ctx.skin.displayName : '桌宠') + ' ' + labelFor(key);
        row.append(img);
      } else {
        row.append(el('div', 'pet-atlas-dialog-thumb is-placeholder', STATUS_TEXT[status] || ''));
      }
      var main = el('div', 'pet-atlas-dialog-item-main');
      var head = el('div', 'pet-atlas-dialog-item-head');
      head.append(
        el('strong', null, labelFor(key)),
        el('span', 'pet-atlas-dialog-key muted', key),
        el('span', 'pet-atlas-dialog-item-status', STATUS_TEXT[status] || status),
      );
      main.append(head);
      if (status === 'failed' && meta.problems && meta.problems.length) {
        main.append(el('p', 'pet-atlas-dialog-problem', meta.problems.join('；')));
      }
      row.append(main);
      if (status === 'failed') {
        var retryBtn = el('button', 'ghost small pet-atlas-dialog-retry', '重试');
        retryBtn.type = 'button';
        retryBtn.disabled = ctx.finalizing;
        retryBtn.addEventListener('click', function () { retryItem(ctx, key); });
        row.append(retryBtn);
        if (!ctx.finalizing) ctx.focusables.push(retryBtn);
      }
      ctx.listEl.append(row);
    }

    function renderRunningGroup(ctx, snapshot, slotKeys) {
      var ready = 0;
      var running = 0;
      var failed = 0;
      for (var i = 0; i < slotKeys.length; i += 1) {
        var state = snapshot.states[slotKeys[i]] || 'pending';
        if (state === 'ready') ready += 1;
        else if (state === 'running') running += 1;
        else if (state === 'failed') failed += 1;
      }
      var groupStatus = failed > 0
        ? 'failed'
        : running > 0
          ? 'running'
          : ready === slotKeys.length && slotKeys.length > 0 ? 'ready' : 'pending';
      var groupStatusText = failed > 0
        ? '有失败项 · ' + ready + ' / ' + slotKeys.length + ' 已完成'
        : running > 0
          ? '生成中… ' + ready + ' / ' + slotKeys.length + ' 已完成'
          : ready === slotKeys.length && slotKeys.length > 0
            ? '已完成 ' + ready + ' / ' + slotKeys.length
            : ready + ' / ' + slotKeys.length + ' 已完成';
      var row = el('div', 'pet-atlas-dialog-item pet-atlas-dialog-running is-' + groupStatus);
      row.setAttribute('data-item-key', 'running-right');
      var main = el('div', 'pet-atlas-dialog-item-main');
      var head = el('div', 'pet-atlas-dialog-item-head');
      head.append(
        el('strong', null, '向右跑'),
        el('span', 'pet-atlas-dialog-key muted', '4 张单帧交替拼接'),
        el('span', 'pet-atlas-dialog-item-status', groupStatusText),
      );
      main.append(head);
      var slotsEl = el('div', 'pet-atlas-dialog-slots');
      for (var j = 0; j < slotKeys.length; j += 1) {
        (function (slotKey) {
          var status = snapshot.states[slotKey] || 'pending';
          var meta = ctx.metaMap[slotKey] || {};
          var slotName = slotKey.slice(RUNNING_PREFIX.length);
          var cell = el('div', 'pet-atlas-dialog-slot is-' + status);
          cell.setAttribute('data-item-key', slotKey);
          if (meta.previewUrl) {
            var img = el('img', 'pet-atlas-dialog-thumb');
            img.src = meta.previewUrl;
            img.alt = (ctx.skin && ctx.skin.displayName ? ctx.skin.displayName : '桌宠') + ' 向右跑 ' + slotName;
            cell.append(img);
          } else {
            cell.append(el('div', 'pet-atlas-dialog-thumb is-placeholder', STATUS_TEXT[status] || ''));
          }
          cell.append(el('span', 'pet-atlas-dialog-slot-name', slotName));
          cell.append(el('span', 'pet-atlas-dialog-slot-status', STATUS_TEXT[status] || status));
          if (status === 'failed' && meta.problems && meta.problems.length) {
            cell.append(el('p', 'pet-atlas-dialog-problem', meta.problems.join('；')));
          }
          if (status === 'failed') {
            var retryBtn = el('button', 'ghost small pet-atlas-dialog-retry', '重试');
            retryBtn.type = 'button';
            retryBtn.disabled = ctx.finalizing;
            retryBtn.addEventListener('click', function () { retryItem(ctx, slotKey); });
            cell.append(retryBtn);
            if (!ctx.finalizing) ctx.focusables.push(retryBtn);
          }
          slotsEl.append(cell);
        })(slotKeys[j]);
      }
      main.append(slotsEl);
      row.append(main);
      ctx.listEl.append(row);
    }

    function renderItems(ctx, snapshot) {
      ctx.listEl.textContent = '';
      ctx.focusables = [ctx.closeBtn];
      if (!snapshot) return;
      var runningSlotKeys = [];
      for (var r = 0; r < snapshot.keys.length; r += 1) {
        if (String(snapshot.keys[r]).indexOf(RUNNING_PREFIX) === 0) runningSlotKeys.push(snapshot.keys[r]);
      }
      var runningRendered = false;
      for (var i = 0; i < snapshot.keys.length; i += 1) {
        var key = snapshot.keys[i];
        if (String(key).indexOf(RUNNING_PREFIX) === 0) {
          if (!runningRendered) {
            renderRunningGroup(ctx, snapshot, runningSlotKeys);
            runningRendered = true;
          }
          continue;
        }
        renderItemRow(ctx, snapshot, key);
      }
      if (!ctx.finalizing) ctx.focusables.push(ctx.nextBtn);
    }

    function render(ctx) {
      if (!isActive(ctx)) return;
      var snapshot = ctx.runner ? ctx.runner.snapshot() : null;
      var displayName = (ctx.skin && (ctx.skin.displayName || ctx.skin.id)) || '桌宠';
      ctx.titleEl.textContent = '生成桌宠：' + displayName;
      if (ctx.loading) {
        ctx.summaryEl.textContent = '正在读取草稿…';
      } else if (!snapshot) {
        ctx.summaryEl.textContent = '草稿尚未就绪';
      } else {
        ctx.summaryEl.textContent = '已完成 ' + snapshot.readyCount + ' / ' + snapshot.totalCount + ' 项';
      }
      ctx.errorEl.textContent = ctx.error || '';
      ctx.errorEl.hidden = !ctx.error;
      renderItems(ctx, snapshot);
      ctx.nextBtn.disabled = !(snapshot && snapshot.allReady && snapshot.idle && !ctx.finalizing);
      if (ctx.finalizing) ctx.statusEl.textContent = '正在合成并做视觉复核…';
      else if (snapshot && snapshot.allReady) ctx.statusEl.textContent = '全部生成项已就绪，点击下一步合成桌宠。';
      else ctx.statusEl.textContent = '';
    }

    function requestItem(ctx, key) {
      if (!isActive(ctx) || ctx.finalizing) return Promise.resolve({ ok: false });
      var skinId = ctx.skin && ctx.skin.id;
      if (!skinId) return Promise.resolve({ ok: false });
      return apiFetch('/api/pet/skins/' + encodeURIComponent(skinId) + '/items/' + encodeURIComponent(key), {
        method: 'POST',
      }).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          return { response: response, data: data };
        });
      }).then(function (result) {
        if (!isActive(ctx)) return { ok: false };
        var data = result.data || {};
        if (data.draft) updateMetaFromDraft(ctx, data.draft);
        if (data.skin) ctx.skin = data.skin;
        if (data.skin || data.budget || data.atlasPlan) onUpdate(data);
        if (!result.response.ok) {
          showError(ctx, data.error || ('HTTP ' + result.response.status));
          return { ok: false };
        }
        showError(ctx, '');
        var items = data.draft && Array.isArray(data.draft.items) ? data.draft.items : [];
        var item;
        for (var i = 0; i < items.length; i += 1) {
          if (items[i] && items[i].key === key) { item = items[i]; break; }
        }
        return { ok: Boolean(item && item.status === 'ready') };
      }, function (error) {
        if (isActive(ctx)) showError(ctx, '生成失败：' + messageOf(error));
        return { ok: false };
      });
    }

    function retryItem(ctx, key) {
      if (!isActive(ctx) || ctx.finalizing || !ctx.runner) return;
      showError(ctx, '');
      ctx.runner.retry(key);
    }

    function finalize(ctx) {
      if (!isActive(ctx) || ctx.finalizing || !ctx.runner) return;
      if (!ctx.runner.allReady() || !ctx.runner.isIdle()) return;
      var skinId = ctx.skin && ctx.skin.id;
      if (!skinId) return;
      ctx.finalizing = true;
      showError(ctx, '');
      render(ctx);
      apiFetch('/api/pet/skins/' + encodeURIComponent(skinId) + '/finalize', { method: 'POST' })
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            return { response: response, data: data };
          });
        })
        .then(function (result) {
          if (!isActive(ctx)) return;
          var data = result.data || {};
          if (data.skin) ctx.skin = data.skin;
          if (data.skin || data.draft || data.budget || data.atlasPlan) onUpdate(data);
          ctx.finalizing = false;
          if (!result.response.ok) {
            if (data.draft) {
              updateMetaFromDraft(ctx, data.draft);
              resetRunner(ctx, data.draft.items);
            }
            showError(ctx, data.error || ('HTTP ' + result.response.status));
            render(ctx);
            return;
          }
          var skin = data.skin;
          if (skin && skin.status === 'succeeded') {
            closeDialog(ctx, { restoreFocus: true, notifyClosed: false });
            onFinished(skin);
            return;
          }
          if (data.draft) {
            updateMetaFromDraft(ctx, data.draft);
            resetRunner(ctx, data.draft.items);
            showError(ctx, data.error || '图集视觉复核未通过');
            render(ctx);
            return;
          }
          showError(ctx, data.error || (skin && skin.error) || '桌宠生成失败');
          render(ctx);
        }, function (error) {
          if (!isActive(ctx)) return;
          ctx.finalizing = false;
          showError(ctx, '下一步失败：' + messageOf(error));
          render(ctx);
        });
    }

    function closeDialog(ctx, options) {
      if (!ctx || ctx.closed) return;
      ctx.closed = true;
      if (current === ctx) current = null;
      if (ctx.runner) ctx.runner.stop();
      if (ctx.onKeydown) document.removeEventListener('keydown', ctx.onKeydown);
      restoreInert(ctx);
      if (ctx.overlay && typeof ctx.overlay.remove === 'function') ctx.overlay.remove();
      var opts = options || {};
      if (opts.restoreFocus !== false && ctx.previousFocus && typeof ctx.previousFocus.focus === 'function') {
        ctx.previousFocus.focus();
      }
      if (opts.notifyClosed !== false) onClosed(ctx.skin && ctx.skin.id);
    }

    function buildDialog(ctx, skin) {
      var overlay = el('div', 'modal pet-atlas-dialog');
      overlay.addEventListener('click', function (event) {
        if (event.target === overlay) closeDialog(ctx);
      });
      var card = el('div', 'modal-card pet-atlas-dialog-card');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      card.setAttribute('aria-labelledby', 'pet-atlas-dialog-title');
      var head = el('div', 'modal-head');
      var title = el('h2', null, '生成桌宠：' + (skin.displayName || skin.id));
      title.setAttribute('id', 'pet-atlas-dialog-title');
      var closeBtn = el('button', 'ghost small', '关闭');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', function () { closeDialog(ctx); });
      head.append(title, closeBtn);
      var summary = el('p', 'muted pet-atlas-dialog-summary', '正在读取草稿…');
      summary.setAttribute('role', 'status');
      var errorEl = el('p', 'error pet-atlas-dialog-error', '');
      errorEl.hidden = true;
      errorEl.setAttribute('role', 'alert');
      var listEl = el('div', 'pet-atlas-dialog-items');
      var note = el('p', 'muted pet-atlas-dialog-note', '向右跑拆成 A1/B1/A2/B2 四张单帧分别生成再交替拼接；向左跑（running-left）由向右跑自动镜像生成，不单独生图。');
      var foot = el('div', 'pet-atlas-dialog-foot');
      var statusEl = el('p', 'muted pet-atlas-dialog-status', '');
      statusEl.setAttribute('role', 'status');
      var nextBtn = el('button', 'primary small', '下一步：生成桌宠');
      nextBtn.type = 'button';
      nextBtn.disabled = true;
      nextBtn.addEventListener('click', function () { finalize(ctx); });
      foot.append(statusEl, nextBtn);
      card.append(head, summary, errorEl, listEl, note, foot);
      overlay.append(card);
      document.body.append(overlay);
      ctx.overlay = overlay;
      ctx.titleEl = title;
      ctx.closeBtn = closeBtn;
      ctx.summaryEl = summary;
      ctx.errorEl = errorEl;
      ctx.listEl = listEl;
      ctx.statusEl = statusEl;
      ctx.nextBtn = nextBtn;
      ctx.focusables = [closeBtn, nextBtn];
      ctx.onKeydown = function (event) { handleKeydown(ctx, event); };
      document.addEventListener('keydown', ctx.onKeydown);
      applyInert(ctx);
      if (typeof closeBtn.focus === 'function') closeBtn.focus();
    }

    function handleKeydown(ctx, event) {
      if (!isActive(ctx)) return;
      if (event.key === 'Escape') {
        if (event.preventDefault) event.preventDefault();
        closeDialog(ctx);
        return;
      }
      if (event.key !== 'Tab') return;
      var focusables = [];
      for (var i = 0; i < ctx.focusables.length; i += 1) {
        var node = ctx.focusables[i];
        if (node && !node.disabled) focusables.push(node);
      }
      if (!focusables.length) return;
      var index = focusables.indexOf(document.activeElement);
      var nextIndex;
      if (event.shiftKey) nextIndex = index <= 0 ? focusables.length - 1 : index - 1;
      else nextIndex = index < 0 || index >= focusables.length - 1 ? 0 : index + 1;
      if (event.preventDefault) event.preventDefault();
      if (typeof focusables[nextIndex].focus === 'function') focusables[nextIndex].focus();
    }

    function open(skin) {
      if (!skin || !skin.id) return Promise.resolve();
      if (current) closeDialog(current, { restoreFocus: false, notifyClosed: false });
      var ctx = {
        skin: skin,
        loading: true,
        error: '',
        finalizing: false,
        metaMap: {},
        runner: null,
        overlay: null,
        titleEl: null,
        closeBtn: null,
        summaryEl: null,
        errorEl: null,
        listEl: null,
        statusEl: null,
        nextBtn: null,
        focusables: [],
        inertNodes: [],
        previousFocus: document.activeElement,
        closed: false,
        onKeydown: null,
      };
      current = ctx;
      buildDialog(ctx, skin);
      render(ctx);
      var method = skin.status === 'failed' ? 'POST' : 'GET';
      return apiFetch('/api/pet/skins/' + encodeURIComponent(skin.id) + '/draft', { method: method })
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            return { response: response, data: data };
          });
        })
        .then(function (result) {
          if (!isActive(ctx)) return;
          ctx.loading = false;
          var data = result.data || {};
          if (!result.response.ok) {
            showError(ctx, data.error || ('HTTP ' + result.response.status));
            render(ctx);
            return;
          }
          if (data.skin) ctx.skin = data.skin;
          if (data.skin || data.budget || data.atlasPlan) onUpdate(data);
          if (data.draft && Array.isArray(data.draft.items)) {
            updateMetaFromDraft(ctx, data.draft);
            resetRunner(ctx, data.draft.items);
            ctx.runner.start();
          }
          render(ctx);
        }, function (error) {
          if (!isActive(ctx)) return;
          ctx.loading = false;
          showError(ctx, '读取草稿失败：' + messageOf(error));
          render(ctx);
        });
    }

    return {
      open: open,
      close: function () { if (current) closeDialog(current); },
    };
  }

  root.FittingRoomPetAtlasDialog = {
    create: create,
    ITEM_LABELS: ITEM_LABELS,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
