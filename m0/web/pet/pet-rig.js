/*
 * 桌宠 2.5D（骨骼）模式：模式选择、rigPlan 可用性/费用提示、2.5D 皮肤 Canvas 预览与动作/表情按钮。
 * 经典脚本命名空间 FittingRoomPetRig；由 pet.js 接线。
 */
(function attachPetRig(root) {
  'use strict';

  var RIG_LOOP_ACTIONS = { idle: true, run_left: true, run_right: true };

  function create(deps) {
    var $ = deps.$;
    var el = deps.el;
    var moneyFine = deps.moneyFine;
    var petActionLabel = deps.petActionLabel;
    var expressionLabel = typeof deps.petExpressionLabel === 'function' ? deps.petExpressionLabel : function (name) { return name; };
    var state = deps.state;
    var plan = null;

    function selectedMode() {
      var select = $('pet-render-kind');
      return select && select.value === 'rig' ? 'rig' : 'action-sheet';
    }

    function isRigAvailable() {
      return Boolean(plan && plan.available);
    }

    function renderMode() {
      return isRigAvailable() && selectedMode() === 'rig' ? 'rig' : 'action-sheet';
    }

    /** 2.5D 可用性/费用变化后刷新模式选项与提示；不可用时自动回到动作表模式。 */
    function refresh() {
      var select = $('pet-render-kind');
      if (select) {
        var rigOption = select.querySelector('option[value="rig"]');
        if (rigOption) {
          rigOption.disabled = !isRigAvailable();
          rigOption.textContent = isRigAvailable() ? '2.5D 骨骼（多动作 + 表情）' : '2.5D 骨骼（不可用）';
        }
        if (!isRigAvailable() && select.value === 'rig') select.value = 'action-sheet';
      }
      var hint = $('pet-rig-hint');
      if (hint) {
        if (renderMode() === 'rig' && plan) {
          var exprs = Array.isArray(plan.expressions) ? plan.expressions : [];
          hint.textContent = '2.5D 模式：' + plan.candidates + ' 张候选底图 + ' + exprs.length + ' 个表情（'
            + exprs.map(expressionLabel).join('、') + '），预估 ' + plan.imageCalls + ' 次生图 + '
            + plan.visionCalls + ' 次视觉，约 ' + moneyFine(plan.estimatedCostCny) + '；生成后自动拆层并打包。';
          hint.hidden = false;
        } else if (selectedMode() === 'rig' && !isRigAvailable()) {
          hint.textContent = '2.5D 模式不可用：' + (plan && plan.reason ? plan.reason : '服务未配置');
          hint.hidden = false;
        } else {
          hint.textContent = '';
          hint.hidden = true;
        }
      }
    }

    function setPlan(next) {
      plan = next && typeof next === 'object' ? next : null;
      refresh();
    }

    function requestExtras() {
      return renderMode() === 'rig' ? { render: 'rig' } : {};
    }

    function generateLabel(generating) {
      if (generating) return '提交中…';
      return renderMode() === 'rig' ? '生成 2.5D 桌宠' : '生成动作表';
    }

    function generateBlocked() {
      return renderMode() === 'rig' && !isRigAvailable();
    }

    function costHint() {
      if (renderMode() === 'rig' && plan) return '约 ' + moneyFine(plan.estimatedCostCny);
      var unit = Number(state.relay && state.relay.unitCostCny);
      return Number.isFinite(unit) && unit > 0 ? '约 ' + moneyFine(unit) : '—';
    }

    function submittedMessage() {
      if (renderMode() === 'rig') {
        return '已提交：正在生成 2.5D 候选底图、视觉选片、自动拆层并打包（约 2–4 分钟），完成后会出现在下面的皮肤列表。';
      }
      return '已提交：正在生成 8×5 动作表（40 帧）并在服务器本地抠图打包，完成后会出现在下面的皮肤列表。';
    }

    /** 2.5D 皮肤卡片里的预览：Canvas 舞台 + 动作按钮 + 表情按钮。player 由 pet.js 的统一集合回收。 */
    function buildRigPreview(skin, players) {
      var render = skin.render || {};
      var actions = Array.isArray(render.actions) && render.actions.length ? render.actions : ['idle'];
      var expressions = Array.isArray(render.expressions) ? render.expressions : [];
      var wrap = el('div', 'pet-preview pet-rig-preview');
      var stage = el('div', 'pet-preview-stage pet-rig-stage');
      var canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 640;
      canvas.className = 'pet-rig-canvas';
      canvas.setAttribute('aria-label', (skin.displayName || '桌宠') + ' 2.5D 预览');
      var errorEl = el('p', 'pet-rig-error', '');
      errorEl.hidden = true;
      stage.append(canvas, errorEl);

      var controls = el('div', 'pet-rig-controls');
      var actionRow = el('div', 'pet-preview-rows pet-rig-actions');
      var actionButtons = new Map();
      var expressionRow = el('div', 'pet-rig-expressions');
      var expressionButtons = new Map();

      var player = root.FittingRoomRigPreview.create({
        skin: skin,
        canvas: canvas,
        onActionChange: function (name) {
          actionButtons.forEach(function (button, key) {
            button.classList.toggle('is-active', key === name);
          });
        },
        onError: function (message) {
          errorEl.textContent = message;
          errorEl.hidden = false;
        },
      });

      var controller = {
        destroy: function () {
          player.destroy();
          if (players) players.delete(controller);
        },
      };
      if (players) players.add(controller);

      actions.forEach(function (name) {
        var button = el('button', 'pet-preview-row');
        button.type = 'button';
        button.title = '播放「' + petActionLabel(name) + '」动作';
        button.append(
          el('span', 'pet-preview-label', petActionLabel(name)),
          el('span', 'pet-preview-frames', RIG_LOOP_ACTIONS[name] ? '循环' : '单次'),
        );
        button.addEventListener('click', function () { player.playAction(name); });
        actionButtons.set(name, button);
        actionRow.append(button);
      });

      if (expressions.length) {
        var names = ['neutral'].concat(expressions);
        names.forEach(function (name) {
          var label = name === 'neutral' ? '默认' : expressionLabel(name);
          var button = el('button', 'pet-rig-expression' + (name === 'neutral' ? ' is-active' : ''), label);
          button.type = 'button';
          button.dataset.expression = name;
          button.addEventListener('click', function () {
            player.setExpression(name);
            expressionButtons.forEach(function (item, key) {
              item.classList.toggle('is-active', key === name);
            });
          });
          expressionButtons.set(name, button);
          expressionRow.append(button);
        });
      }

      controls.append(actionRow);
      if (expressions.length) {
        controls.append(el('div', 'pet-rig-subtitle', '表情'), expressionRow);
      }
      wrap.append(stage, controls);
      return wrap;
    }

    return {
      refresh: refresh,
      setPlan: setPlan,
      renderMode: renderMode,
      requestExtras: requestExtras,
      generateLabel: generateLabel,
      generateBlocked: generateBlocked,
      costHint: costHint,
      submittedMessage: submittedMessage,
      buildRigPreview: buildRigPreview,
    };
  }

  root.FittingRoomPetRig = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
