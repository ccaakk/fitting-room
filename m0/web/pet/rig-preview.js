/*
 * 2.5D 骨骼桌宠网页预览播放器：拉取 rig.json/template.json 与部件贴图，用 Canvas 2D 播放动作 clip 与表情切换。
 * 只做轻量 rAF 预览（不做拖拽/弹簧等桌面专属物理）；实例通过 destroy() 释放。
 */
(function attachRigPreview(root) {
  'use strict';

  function create(options) {
    var model = root.FittingRoomRigModel;
    var skin = options.skin || {};
    var canvas = options.canvas;
    var onActionChange = typeof options.onActionChange === 'function' ? options.onActionChange : function () {};
    var onError = typeof options.onError === 'function' ? options.onError : function () {};
    var onReady = typeof options.onReady === 'function' ? options.onReady : function () {};
    var alive = true;

    var state = {
      template: null,
      rig: null,
      bones: new Map(),
      parts: [],
      images: new Map(),
      expressionImages: new Map(),
      expressionCache: new Map(),
      expression: 'neutral',
      current: null,
      blend: null,
      gaze: { x: 0, y: 0 },
      blink: { next: 0, start: -1, amount: 0 },
      raf: 0,
    };

    function rigUrl() {
      return (skin.rigUrls && skin.rigUrls.rig) || fileUrl('rig.json');
    }

    function templateUrl() {
      return (skin.rigUrls && skin.rigUrls.template) || fileUrl('template.json');
    }

    function fileUrl(file) {
      var files = skin.rigUrls && skin.rigUrls.files;
      if (files && files[file]) return files[file];
      return '/media/pet/' + encodeURIComponent(skin.id || '') + '/' + encodeURIComponent(file);
    }

    function loadJson(url) {
      return fetch(url).then(function (response) {
        if (!response.ok) throw new Error('读取 ' + url + ' 失败：' + response.status);
        return response.json();
      });
    }

    function loadImage(url) {
      return new Promise(function (resolve, reject) {
        var image = new Image();
        image.onload = function () { resolve(image); };
        image.onerror = function () { reject(new Error('图片加载失败：' + url)); };
        image.src = url;
      });
    }

    function partImage(partId) {
      if (state.expression !== 'neutral') {
        var override = state.expressionImages.get(state.expression);
        if (override && override.get(partId)) return override.get(partId);
      }
      return state.images.get(partId);
    }

    function ensureExpressionImages(name) {
      if (!name || name === 'neutral') return Promise.resolve();
      if (state.expressionCache.has(name)) return state.expressionCache.get(name);
      var spec = state.rig && state.rig.expressions && state.rig.expressions[name];
      if (!spec) return Promise.resolve();
      var entries = Object.entries(spec.textures || {});
      var promise = Promise.all(entries.map(function (entry) {
        return loadImage(fileUrl(entry[1])).then(function (image) { return [entry[0], image]; });
      })).then(function (loaded) {
        state.expressionImages.set(name, new Map(loaded));
      });
      state.expressionCache.set(name, promise);
      return promise;
    }

    function updateBlink(now) {
      var blink = state.blink;
      if (blink.start < 0) {
        if (now >= blink.next) blink.start = now;
        else { blink.amount = 0; return; }
      }
      var t = now - blink.start;
      if (t < 55) blink.amount = model.smooth(t / 55);
      else if (t < 85) blink.amount = 1;
      else if (t < 175) blink.amount = 1 - model.smooth((t - 85) / 90);
      else {
        blink.amount = 0;
        blink.start = -1;
        blink.next = now + 2500 + Math.random() * 4000;
      }
    }

    function playAction(name) {
      if (!state.template) return false;
      var action = state.template.actions[name] ? name : 'idle';
      var now = performance.now();
      if (state.current) {
        state.blend = { fromName: state.current.name, fromStart: state.current.start, start: now, duration: 240 };
      }
      state.current = { name: action, start: now, once: !state.template.actions[action].loop };
      onActionChange(action);
      return true;
    }

    function currentPose(now) {
      var cur = state.current;
      if (!cur) return model.emptyPose(state.bones);
      var target = model.sampleClip(state.template, state.bones, cur.name, now - cur.start);
      if (!state.blend) return target;
      var blend = state.blend;
      var u = model.clamp((now - blend.start) / blend.duration, 0, 1);
      if (u >= 1) {
        state.blend = null;
        return target;
      }
      var from = model.sampleClip(state.template, state.bones, blend.fromName, now - blend.fromStart);
      return model.blendPoses(state.bones, from, target, model.smooth(u));
    }

    function drawShadow(ctx, pose) {
      var rootPose = pose.root || model.DEFAULT_BONE_POSE;
      var lift = Math.max(0, -(rootPose.y || 0));
      var rx = Math.max(26, 58 - lift * 0.9);
      var ry = Math.max(5, 11 - lift * 0.12);
      var alpha = Math.max(0.06, 0.2 - lift * 0.005);
      var cx = model.CANVAS.w / 2 + (rootPose.x || 0);
      var cy = 612 + (rootPose.y || 0) * 0.12;
      var gradient = ctx.createRadialGradient(cx, cy, 2, cx, cy, rx);
      gradient.addColorStop(0, 'rgba(10, 18, 30, ' + alpha + ')');
      gradient.addColorStop(1, 'rgba(10, 18, 30, 0)');
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      ctx.translate(-cx, -cy);
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(cx, cy, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function draw(ctx, pose, blinkAmount) {
      var world = model.worldTransforms(state.bones, pose);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, model.CANVAS.w, model.CANVAS.h);
      drawShadow(ctx, pose);
      for (var i = 0; i < state.parts.length; i += 1) {
        var part = state.parts[i];
        var image = partImage(part.id);
        if (!image) continue;
        var matrix = world.get(part.bone);
        if (!matrix) continue;
        if (part.eye) {
          var spec = model.eyeSpec(state.rig, state.template, part.eye);
          var eye = model.eyeTransform(spec, state.gaze, blinkAmount);
          matrix = model.matMul(matrix, model.around(eye.center, 0, eye.dx, eye.dy, 1, eye.scaleY));
        }
        ctx.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5]);
        ctx.drawImage(image, 0, 0);
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    function frame(now) {
      state.raf = 0;
      if (!alive || !state.template) return;
      var cur = state.current;
      if (cur && cur.once && cur.name !== 'idle' && now - cur.start >= state.template.actions[cur.name].duration + 40) {
        playAction('idle');
      }
      updateBlink(now);
      var pose = currentPose(now);
      model.applyBreathing(pose, now);
      var ctx = canvas.getContext && canvas.getContext('2d');
      if (ctx) draw(ctx, pose, state.blink.amount);
      state.raf = root.requestAnimationFrame(frame);
    }

    function init() {
      return Promise.all([loadJson(rigUrl()), loadJson(templateUrl())]).then(function (docs) {
        if (!alive) return;
        state.rig = docs[0];
        state.template = docs[1];
        if (!state.rig || !state.rig.textures || !state.template || !state.template.actions || !state.template.actions.idle) {
          throw new Error('骨骼皮肤数据不完整');
        }
        state.bones = model.buildBones(state.template, state.rig);
        state.parts = model.sortParts(state.template);
        var entries = Object.entries(state.rig.textures);
        return Promise.all(entries.map(function (entry) {
          return loadImage(fileUrl(entry[1])).then(function (image) { return [entry[0], image]; });
        })).then(function (loaded) {
          if (!alive) return;
          state.images = new Map(loaded);
          var ctx = canvas.getContext && canvas.getContext('2d');
          if (ctx) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
          }
          var now = performance.now();
          state.blink.next = now + 2200 + Math.random() * 1800;
          state.current = { name: 'idle', start: now, once: false };
          onActionChange('idle');
          onReady();
          state.raf = root.requestAnimationFrame(frame);
        });
      }).catch(function (error) {
        if (alive) onError(error instanceof Error ? error.message : String(error));
      });
    }

    init();

    return {
      playAction: playAction,
      setExpression: function (name) {
        if (!state.rig) return;
        var next = model.normalizeExpression(state.rig, name);
        if (next === 'neutral') {
          state.expression = 'neutral';
          return;
        }
        ensureExpressionImages(next).then(function () {
          if (alive) state.expression = next;
        }).catch(function (error) {
          if (alive) onError(error instanceof Error ? error.message : String(error));
        });
      },
      destroy: function () {
        alive = false;
        if (state.raf) root.cancelAnimationFrame(state.raf);
        state.raf = 0;
      },
    };
  }

  root.FittingRoomRigPreview = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
