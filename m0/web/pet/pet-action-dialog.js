/*
 * 桌宠追加动作弹窗：给已生成的图集皮肤追加动作行（dance/eat/sleep）。
 * 勾选可追加动作 + 可选补充方向（≤500 字）→ POST /api/pet/skins/:id/actions →
 * 按 pollAfterMs 轮询 action-jobs 显示进度；皮肤带在途 actionJob 时直接续看，不重复提交。
 * 经典脚本命名空间 FittingRoomPetActionDialog；加载期不访问 DOM。
 */
(function attachPetActionDialog(root) {
  'use strict';

  var PROMPT_MAX_CHARS = 500;
  var DEFAULT_POLL_MS = 2000;
  var MIN_POLL_MS = 1000;

  function labelFor(name) {
    var labels = root.FittingRoomAtlasPreview && root.FittingRoomAtlasPreview.ACTION_LABELS;
    return (labels && labels[name]) || name;
  }

  function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function isActiveJob(job) {
    if (!job || typeof job !== 'object') return false;
    return job.status === 'queued' || job.status === 'running';
  }

  /** 把服务端给的 pollAfterMs 收进合理区间；没给时用默认 2 秒。 */
  function pollDelayMs(pollAfterMs, minMs, fallbackMs) {
    var value = Number(pollAfterMs);
    if (Number.isFinite(value) && value > 0) return Math.max(minMs, value);
    return fallbackMs;
  }

  function defaultRequestId() {
    var cryptoApi = root.crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
    return 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  /** 进度文案：服务端消息 + 已完成/总数 + 当前动作中文名。 */
  function progressText(job) {
    var progress = (job && job.progress) || {};
    var total = Math.max(0, Number(progress.total) || 0);
    var done = Math.max(0, Number(progress.done) || 0);
    var parts = [(job && job.message) || '正在生成新动作…'];
    if (total > 0) parts.push('已完成 ' + Math.min(done, total) + ' / ' + total);
    if (progress.current) parts.push('当前：' + labelFor(progress.current));
    return parts.join(' · ');
  }

  function create(deps) {
    var el = deps.el;
    var apiFetch = deps.apiFetch;
    var onFinished = typeof deps.onFinished === 'function' ? deps.onFinished : function () {};
    var onClosed = typeof deps.onClosed === 'function' ? deps.onClosed : function () {};
    var onUpdate = typeof deps.onUpdate === 'function' ? deps.onUpdate : function () {};
    var newRequestId = typeof deps.newRequestId === 'function' ? deps.newRequestId : defaultRequestId;
    var minPollMs = Number.isFinite(deps.minPollMs) ? Number(deps.minPollMs) : MIN_POLL_MS;
    var fallbackPollMs = Number.isFinite(deps.pollMs) ? Number(deps.pollMs) : DEFAULT_POLL_MS;
    var active = null;

    function isActive(ctx) {
      return Boolean(ctx) && active === ctx && !ctx.closed;
    }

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

    function stopTimer(ctx) {
      if (ctx.timer) clearTimeout(ctx.timer);
      ctx.timer = 0;
    }

    function showError(ctx, message) {
      ctx.error = message || '';
      if (ctx.errorEl) {
        ctx.errorEl.textContent = ctx.error;
        ctx.errorEl.hidden = !ctx.error;
      }
    }

    function showProgress(ctx, text) {
      ctx.progressEl.textContent = text || '';
      ctx.progressEl.hidden = !text;
    }

    function selectedActions(ctx) {
      var picked = [];
      for (var i = 0; i < ctx.checkboxes.length; i += 1) {
        if (ctx.checkboxes[i].input.checked) picked.push(ctx.checkboxes[i].name);
      }
      return picked;
    }

    function syncForm(ctx) {
      var count = selectedActions(ctx).length;
      for (var i = 0; i < ctx.checkboxes.length; i += 1) {
        ctx.checkboxes[i].input.disabled = ctx.busy;
      }
      if (ctx.promptEl) ctx.promptEl.disabled = ctx.busy;
      ctx.submitBtn.disabled = ctx.busy || ctx.checkboxes.length === 0 || count === 0;
      ctx.submitBtn.textContent = ctx.busy ? '生成中…' : ctx.failed ? '重试' : '开始生成';
    }

    function setBusy(ctx, busy) {
      ctx.busy = busy;
      syncForm(ctx);
    }

    function handleJob(ctx, job) {
      if (!isActive(ctx)) return;
      if (job.status === 'succeeded') {
        stopTimer(ctx);
        var skin = job.skin || ctx.skin;
        closeDialog(ctx, { notifyClosed: false });
        onFinished(skin);
        return;
      }
      if (job.status === 'failed') {
        stopTimer(ctx);
        ctx.failed = true;
        ctx.jobId = 0;
        showProgress(ctx, '');
        setBusy(ctx, false);
        showError(ctx, job.error || job.message || '新动作生成失败，原皮肤保持不变');
        return;
      }
      setBusy(ctx, true);
      showProgress(ctx, progressText(job));
      schedulePoll(ctx);
    }

    function pollOnce(ctx) {
      if (!isActive(ctx) || !ctx.jobId) return;
      var jobId = ctx.jobId;
      var skinId = ctx.skin.id;
      apiFetch('/api/pet/skins/' + encodeURIComponent(skinId) + '/action-jobs/' + encodeURIComponent(jobId))
        .then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (data) {
            return { response: response, data: data };
          });
        })
        .then(function (result) {
          if (!isActive(ctx) || ctx.jobId !== jobId) return;
          if (!result.response.ok) {
            showError(ctx, result.data.error || '进度查询失败，关闭后重新打开可继续查看');
            return;
          }
          handleJob(ctx, result.data);
        }, function (error) {
          if (!isActive(ctx) || ctx.jobId !== jobId) return;
          showError(ctx, '进度查询失败：' + messageOf(error) + '，关闭后重新打开可继续查看');
        });
    }

    function schedulePoll(ctx) {
      stopTimer(ctx);
      ctx.timer = setTimeout(function () {
        ctx.timer = 0;
        pollOnce(ctx);
      }, ctx.pollMs);
    }

    function submit(ctx) {
      if (!isActive(ctx) || ctx.busy) return;
      var actions = selectedActions(ctx);
      if (!actions.length) {
        showError(ctx, '请至少勾选一个新动作');
        return;
      }
      var prompt = ctx.promptEl ? ctx.promptEl.value.trim().slice(0, PROMPT_MAX_CHARS) : '';
      // 同一次提交的网络重试复用 requestId（服务端幂等）；HTTP 明确拒绝后下一次点击换新 id。
      if (!ctx.pendingRequestId) ctx.pendingRequestId = newRequestId();
      var body = { requestId: ctx.pendingRequestId, actions: actions };
      if (prompt) body.prompt = prompt;
      showError(ctx, '');
      ctx.failed = false;
      setBusy(ctx, true);
      apiFetch('/api/pet/skins/' + encodeURIComponent(ctx.skin.id) + '/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (data) {
          return { response: response, data: data };
        });
      }).then(function (result) {
        if (!isActive(ctx)) return;
        if (!result.response.ok) {
          ctx.pendingRequestId = '';
          setBusy(ctx, false);
          showError(ctx, result.data.error || 'HTTP ' + result.response.status);
          if (result.response.status === 409) onUpdate({});
          return;
        }
        ctx.pendingRequestId = '';
        ctx.jobId = result.data.jobId;
        ctx.pollMs = pollDelayMs(result.data.pollAfterMs, minPollMs, fallbackPollMs);
        handleJob(ctx, result.data);
      }, function (error) {
        if (!isActive(ctx)) return;
        setBusy(ctx, false);
        showError(ctx, '提交失败：' + messageOf(error));
      });
    }

    function closeDialog(ctx, options) {
      if (!ctx || ctx.closed) return;
      ctx.closed = true;
      if (active === ctx) active = null;
      stopTimer(ctx);
      if (ctx.onKeydown) document.removeEventListener('keydown', ctx.onKeydown);
      restoreInert(ctx);
      if (ctx.overlay && typeof ctx.overlay.remove === 'function') ctx.overlay.remove();
      var opts = options || {};
      if (opts.restoreFocus !== false && ctx.previousFocus && typeof ctx.previousFocus.focus === 'function') {
        ctx.previousFocus.focus();
      }
      if (opts.notifyClosed !== false) onClosed(ctx.skin && ctx.skin.id);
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

    function buildDialog(ctx) {
      var overlay = el('div', 'modal pet-action-dialog');
      overlay.addEventListener('click', function (event) {
        if (event.target === overlay) closeDialog(ctx);
      });
      var card = el('div', 'modal-card pet-action-dialog-card');
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-modal', 'true');
      card.setAttribute('aria-labelledby', 'pet-action-dialog-title');
      var head = el('div', 'modal-head');
      var title = el('h2', null, '追加动作：' + (ctx.skin.displayName || ctx.skin.id));
      title.setAttribute('id', 'pet-action-dialog-title');
      var closeBtn = el('button', 'ghost small', '关闭');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', function () { closeDialog(ctx); });
      head.append(title, closeBtn);

      var options = Array.isArray(ctx.skin.appendableActions) ? ctx.skin.appendableActions : [];
      var summary = el('p', 'muted pet-action-dialog-summary', options.length
        ? '勾选要生成的动作（每行 8 帧，追加在图集末尾，生成完可直接在卡片预览播放）；关闭弹窗不影响后台生成。'
        : '这个皮肤已经追加了全部可用动作，没有新动作可加。');
      var listEl = el('div', 'pet-action-dialog-actions');
      for (var i = 0; i < options.length; i += 1) {
        (function (name) {
          var option = el('label', 'pet-action-dialog-option');
          var input = el('input');
          input.type = 'checkbox';
          input.value = name;
          input.addEventListener('change', function () { syncForm(ctx); });
          option.append(input, el('span', 'pet-action-dialog-option-label', labelFor(name)));
          listEl.append(option);
          ctx.checkboxes.push({ name: name, input: input });
        })(options[i]);
      }
      var promptLabel = el('label', 'pet-action-dialog-prompt-label', '补充方向（可选，最多 ' + PROMPT_MAX_CHARS + ' 字）');
      var promptEl = el('textarea', 'pet-action-dialog-prompt');
      promptEl.maxLength = PROMPT_MAX_CHARS;
      promptEl.rows = 2;
      promptEl.placeholder = '例如：动作幅度小一点、别拿道具';
      promptLabel.append(promptEl);

      var progressEl = el('p', 'muted pet-action-dialog-progress', '');
      progressEl.setAttribute('role', 'status');
      progressEl.hidden = true;
      var errorEl = el('p', 'error pet-action-dialog-error', '');
      errorEl.hidden = true;
      errorEl.setAttribute('role', 'alert');

      var foot = el('div', 'pet-action-dialog-foot');
      var submitBtn = el('button', 'primary small pet-action-dialog-submit', '开始生成');
      submitBtn.type = 'button';
      submitBtn.disabled = true;
      submitBtn.addEventListener('click', function () { submit(ctx); });
      foot.append(submitBtn);

      var form = el('div', 'pet-action-dialog-form');
      form.append(listEl, promptLabel);
      card.append(head, summary, form, progressEl, errorEl, foot);
      overlay.append(card);
      document.body.append(overlay);
      ctx.overlay = overlay;
      ctx.summaryEl = summary;
      ctx.promptEl = promptEl;
      ctx.submitBtn = submitBtn;
      ctx.progressEl = progressEl;
      ctx.errorEl = errorEl;
      ctx.closeBtn = closeBtn;
      ctx.focusables = [closeBtn, submitBtn];
      ctx.onKeydown = function (event) { handleKeydown(ctx, event); };
      document.addEventListener('keydown', ctx.onKeydown);
      applyInert(ctx);
      if (typeof closeBtn.focus === 'function') closeBtn.focus();
    }

    function open(skin) {
      if (!skin || !skin.id) return;
      if (active) closeDialog(active, { notifyClosed: false, restoreFocus: false });
      var ctx = {
        skin: skin,
        overlay: null,
        summaryEl: null,
        promptEl: null,
        submitBtn: null,
        progressEl: null,
        errorEl: null,
        closeBtn: null,
        checkboxes: [],
        busy: false,
        failed: false,
        jobId: 0,
        pollMs: fallbackPollMs,
        pendingRequestId: '',
        timer: 0,
        error: '',
        focusables: [],
        inertNodes: [],
        previousFocus: document.activeElement,
        closed: false,
        onKeydown: null,
      };
      active = ctx;
      buildDialog(ctx);
      var job = isActiveJob(skin.actionJob) ? skin.actionJob : undefined;
      if (job) {
        ctx.jobId = job.jobId;
        for (var i = 0; i < ctx.checkboxes.length; i += 1) {
          ctx.checkboxes[i].input.checked = Array.isArray(job.actions) && job.actions.indexOf(ctx.checkboxes[i].name) >= 0;
        }
        ctx.summaryEl.textContent = '这个皮肤正在追加动作，进度会自动刷新；关闭弹窗后可在卡片上点「追加中…」继续查看。';
        showProgress(ctx, progressText(job));
        setBusy(ctx, true);
        schedulePoll(ctx);
      } else {
        syncForm(ctx);
      }
    }

    return {
      open: open,
      close: function () { if (active) closeDialog(active); },
    };
  }

  root.FittingRoomPetActionDialog = {
    create: create,
    isActiveJob: isActiveJob,
    progressText: progressText,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);