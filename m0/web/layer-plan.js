/*
 * 试衣上装层次编排的纯逻辑（前端与 Node 测试共用）。
 * 输入每件上装：key、allowed（可穿层次）、preferred（优先层）、
 * previous（当前自动层次）、fixed（本次手动指定层）。
 */
(function attachLayerPlan(root) {
  'use strict';

  var LAYER_VALUES = [0, 1, 2];

  function uniqAllowed(item) {
    var seen = {};
    var allowed = [];
    var source = Array.isArray(item.allowed) ? item.allowed : [];
    for (var i = 0; i < source.length; i += 1) {
      var value = source[i];
      if ((value === 0 || value === 1 || value === 2) && !seen[value]) {
        seen[value] = true;
        allowed.push(value);
      }
    }
    allowed.sort(function (a, b) { return a - b; });
    return allowed;
  }

  function currentLayerOf(item) {
    return item.fixed !== undefined ? item.fixed : item.previous;
  }

  function compareScore(a, b) {
    var length = Math.min(a.length, b.length);
    for (var i = 0; i < length; i += 1) {
      var diff = a[i] - b[i];
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function scoreChoice(items, layers, prioritizeKey) {
    var movedExisting = 0;
    var movement = 0;
    var prioritizedOffPreferred = 0;
    var newcomerOffPreferred = 0;
    var preferenceDistance = 0;
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      var layer = layers[i];
      if (item.fixed === undefined && item.previous !== undefined) {
        if (layer !== item.previous) {
          movedExisting += 1;
          movement += Math.abs(layer - item.previous);
        }
      }
      if (item.fixed === undefined) {
        if (item.previous === undefined && layer !== item.preferred) {
          newcomerOffPreferred += 1;
          if (item.key === prioritizeKey) prioritizedOffPreferred += 1;
        }
        preferenceDistance += Math.abs(layer - item.preferred);
      }
    }
    return [prioritizedOffPreferred, movedExisting, newcomerOffPreferred, movement, preferenceDistance].concat(layers);
  }

  function solve(items, options) {
    var prioritizeKey = options && options.prioritizeKey;
    if (!Array.isArray(items) || items.length > LAYER_VALUES.length) return undefined;
    var keys = {};
    var choicesByItem = [];
    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      if (keys[item.key]) return undefined;
      keys[item.key] = true;
      var allowed = uniqAllowed(item);
      if (item.fixed !== undefined) {
        choicesByItem.push(allowed.indexOf(item.fixed) >= 0 ? [item.fixed] : []);
      } else {
        choicesByItem.push(allowed);
      }
      if (choicesByItem[choicesByItem.length - 1].length === 0) return undefined;
    }

    var best;
    var used = {};
    var current = new Array(items.length);
    function visit(index) {
      if (index === items.length) {
        var score = scoreChoice(items, current, prioritizeKey);
        if (!best || compareScore(score, best.score) < 0) {
          best = { layers: current.slice(), score: score };
        }
        return;
      }
      var choices = choicesByItem[index];
      for (var j = 0; j < choices.length; j += 1) {
        var layer = choices[j];
        if (used[layer]) continue;
        used[layer] = true;
        current[index] = layer;
        visit(index + 1);
        used[layer] = false;
      }
    }
    visit(0);
    if (!best) return undefined;

    var placement = {};
    for (var index = 0; index < items.length; index += 1) {
      placement[items[index].key] = best.layers[index];
    }
    return placement;
  }

  function planAdd(existing, incoming) {
    if (!incoming || uniqAllowed(incoming).length === 0) return undefined;
    var all = existing.concat([incoming]);
    var options =
      incoming.previous === undefined && incoming.fixed === undefined
        ? { prioritizeKey: incoming.key }
        : undefined;
    var direct = solve(all, options);
    if (direct) return { placement: direct, dropped: [] };

    var victimIndex = -1;
    for (var i = 0; i < existing.length; i += 1) {
      var current = currentLayerOf(existing[i]);
      if (current === incoming.preferred || (current === undefined && existing[i].preferred === incoming.preferred)) {
        victimIndex = i;
        break;
      }
    }
    var order = [];
    if (victimIndex >= 0) order.push(victimIndex);
    for (var j = 0; j < existing.length; j += 1) {
      if (j !== victimIndex) order.push(j);
    }
    for (var k = 0; k < order.length; k += 1) {
      var removeIndex = order[k];
      var remaining = existing.filter(function (_, index) { return index !== removeIndex; });
      var placement = solve(remaining.concat([incoming]), options);
      if (placement) return { placement: placement, dropped: [existing[removeIndex].key] };
    }

    var onlyIncoming = solve([incoming], options);
    if (!onlyIncoming) return undefined;
    return { placement: onlyIncoming, dropped: existing.map(function (item) { return item.key; }) };
  }

  function planOverride(items, key, layer) {
    var target;
    for (var i = 0; i < items.length; i += 1) {
      if (items[i].key === key) {
        target = items[i];
        break;
      }
    }
    if (!target || uniqAllowed(target).indexOf(layer) < 0) return undefined;
    var withFixed = items.map(function (item) {
      return item.key === key ? Object.assign({}, item, { fixed: layer }) : item;
    });
    var direct = solve(withFixed);
    if (direct) return { placement: direct, dropped: [] };

    var occupant;
    for (var j = 0; j < items.length; j += 1) {
      if (items[j].key !== key && currentLayerOf(items[j]) === layer) {
        occupant = items[j];
        break;
      }
    }
    if (!occupant) return undefined;
    var remaining = withFixed.filter(function (item) { return item.key !== occupant.key; });
    var placement = solve(remaining);
    if (!placement) return undefined;
    return { placement: placement, dropped: [occupant.key] };
  }

  function planClearOverride(items, key) {
    var found = false;
    var withAuto = items.map(function (item) {
      if (item.key !== key) return item;
      found = true;
      var next = Object.assign({}, item);
      next.previous = item.fixed !== undefined ? item.fixed : item.previous;
      delete next.fixed;
      return next;
    });
    if (!found) return undefined;
    var placement = solve(withAuto);
    if (!placement) return undefined;
    return { placement: placement, dropped: [] };
  }

  var api = {
    solve: solve,
    planAdd: planAdd,
    planOverride: planOverride,
    planClearOverride: planClearOverride,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FittingRoomLayerPlan = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
