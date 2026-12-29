/*
 * 桌宠权限：托管模式下按当前用户的 canUsePet（管理员恒为 true）控制桌宠 tab 显隐与路由访问；
 * 本地预览模式没有登录用户，桌宠始终可用。经典脚本命名空间（同 layer-plan.js）。
 */
(function attachPetAccess(root) {
  'use strict';

  function create(deps) {
    const { state, $ } = deps;

    function allowed() {
      const me = state.me;
      if (!me) return true;
      return Boolean(me.isAdmin || me.canUsePet);
    }

    function allowsView(view) {
      return view !== 'pet' || allowed();
    }

    function apply() {
      const show = allowed();
      const nav = $('nav-pet');
      if (nav) nav.hidden = !show;
      if (!show) {
        const section = $('view-pet');
        if (section) section.hidden = true;
      }
      return show;
    }

    return { apply, allowsView };
  }

  root.FittingRoomPetAccess = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
