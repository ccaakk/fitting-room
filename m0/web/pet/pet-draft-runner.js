/*
 * 桌宠图集草稿调度器：底图优先 → 其余 11 个生成项（含向右跑 4 张单帧）并发上限 3 →
 * 失败项不自动重入队，手动 retry 单项（含单张跑步帧）重跑，stop 后不再领取新任务。
 * 纯逻辑，不访问 DOM。经典脚本命名空间 FittingRoomPetDraftRunner；加载期不访问 DOM。
 */
(function attachPetDraftRunner(root) {
  'use strict';

  var BASE_KEY = 'base';

  function create(options) {
    var opts = options || {};
    var items = Array.isArray(opts.items) ? opts.items : [];
    var concurrency = Math.max(1, Number(opts.concurrency) || 3);
    var request = typeof opts.request === 'function' ? opts.request : function () { return Promise.resolve({ ok: true }); };
    var onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};

    var keys = [];
    var states = {};
    for (var i = 0; i < items.length; i += 1) {
      var entry = items[i];
      if (!entry || typeof entry.key !== 'string' || keys.indexOf(entry.key) >= 0) continue;
      keys.push(entry.key);
      if (entry.status === 'ready') states[entry.key] = 'ready';
      else if (entry.status === 'failed') states[entry.key] = 'failed';
      else states[entry.key] = 'pending';
    }
    var inflight = 0;
    var started = false;
    var stopped = false;

    function snapshot() {
      var readyCount = 0;
      var failedKeys = [];
      for (var index = 0; index < keys.length; index += 1) {
        var key = keys[index];
        if (states[key] === 'ready') readyCount += 1;
        else if (states[key] === 'failed') failedKeys.push(key);
      }
      var allReady = keys.length > 0 && readyCount === keys.length;
      return {
        keys: keys.slice(),
        states: Object.assign({}, states),
        inflight: inflight,
        idle: inflight === 0,
        allReady: allReady,
        readyCount: readyCount,
        totalCount: keys.length,
        failedKeys: failedKeys,
      };
    }

    function notify() {
      onChange(snapshot());
    }

    function canRun(key) {
      if (states[key] !== 'pending') return false;
      if (key === BASE_KEY) return true;
      return states[BASE_KEY] === 'ready';
    }

    function nextKey() {
      if (keys.indexOf(BASE_KEY) >= 0 && canRun(BASE_KEY)) return BASE_KEY;
      for (var index = 0; index < keys.length; index += 1) {
        var key = keys[index];
        if (key !== BASE_KEY && canRun(key)) return key;
      }
      return undefined;
    }

    function pump() {
      if (stopped) return;
      while (inflight < concurrency) {
        var key = nextKey();
        if (!key) break;
        states[key] = 'running';
        inflight += 1;
        notify();
        launch(key);
      }
    }

    function launch(key) {
      var pending;
      try {
        pending = Promise.resolve(request(key));
      } catch (error) {
        pending = Promise.reject(error);
      }
      pending
        .then(
          function (result) {
            states[key] = result && result.ok === false ? 'failed' : 'ready';
          },
          function () {
            states[key] = 'failed';
          },
        )
        .then(function () {
          inflight -= 1;
          if (!stopped) pump();
          notify();
        });
    }

    var api = {
      start: function () {
        if (stopped) return api;
        started = true;
        pump();
        return api;
      },
      stop: function () {
        if (stopped) return api;
        stopped = true;
        notify();
        return api;
      },
      retry: function (key) {
        if (stopped) return api;
        if (keys.indexOf(key) < 0) return api;
        if (states[key] === 'ready' || states[key] === 'running') return api;
        states[key] = 'pending';
        notify();
        pump();
        return api;
      },
      isStarted: function () { return started; },
      isStopped: function () { return stopped; },
      isIdle: function () { return inflight === 0; },
      allReady: function () { return snapshot().allReady; },
      readyCount: function () { return snapshot().readyCount; },
      failedKeys: function () { return snapshot().failedKeys; },
      getItemStatus: function (key) { return states[key]; },
      snapshot: snapshot,
    };
    return api;
  }

  root.FittingRoomPetDraftRunner = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
