/*
 * 用户管理（管理员，仅托管模式）：用户列表、新建账号、重置密码、改配额、启用/禁用、桌宠权限与删除用户。
 * 经典脚本命名空间（同 layer-plan.js）；由 app.js 传入共享 helper 与 state。
 */
(function attachAdminUsers(root) {
  'use strict';

  function create(deps) {
    const { $, el, apiFetch, money, openModalEl, state } = deps;
    const adminModal = $('admin-modal');

    function showAdminError(message) {
      const node = $('admin-error');
      node.textContent = message || '';
      node.hidden = !message;
    }

    function showTempPassword(username, tempPassword) {
      const box = $('admin-temp-password');
      box.textContent = '';
      box.append(
        el('strong', null, `临时密码（只显示一次，请转交 ${username}）：`),
        el('code', 'temp-password', tempPassword),
      );
      box.hidden = false;
    }

    async function adminRequest(path, method, body) {
      const response = await apiFetch(path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `操作失败 HTTP ${response.status}`);
      return data;
    }

    function renderAdminUsers() {
      const list = $('admin-users-list');
      list.textContent = '';
      for (const user of state.adminUsers) {
        const row = el('div', 'admin-user');
        const info = el('div', 'admin-user-info');
        const title = el('div', 'admin-user-name');
        title.append(el('strong', null, user.username));
        if (user.isAdmin) title.append(el('span', 'tag', '管理员'));
        if (!user.isAdmin && user.petAccessGranted) title.append(el('span', 'tag', '桌宠'));
        if (user.disabled) title.append(el('span', 'tag tag-danger', '已禁用'));
        if (user.mustChangePassword) title.append(el('span', 'tag', '待改密'));
        const cap = user.monthlyCapCny === null || user.monthlyCapCny === undefined
          ? '月度不限'
          : `月度上限 ${money(user.monthlyCapCny)}`;
        info.append(
          title,
          el('div', 'muted', `本月 ${money(user.monthlySpendCny)} · 累计 ${money(user.totalSpendCny)} · ${cap}`),
        );

        const actions = el('div', 'admin-user-actions');
        const resetBtn = el('button', 'ghost small', '重置密码');
        resetBtn.type = 'button';
        resetBtn.addEventListener('click', () => void adminResetPassword(user));
        const capBtn = el('button', 'ghost small', '改配额');
        capBtn.type = 'button';
        capBtn.addEventListener('click', () => void adminSetCap(user));
        actions.append(resetBtn, capBtn);
        if (!user.isAdmin) {
          const petBtn = el('button', 'ghost small', user.petAccessGranted ? '关闭桌宠' : '开通桌宠');
          petBtn.type = 'button';
          petBtn.addEventListener('click', () => void adminTogglePetAccess(user));
          actions.append(petBtn);
        }
        if (user.id !== state.me?.id) {
          const toggleBtn = el('button', 'ghost small', user.disabled ? '启用' : '禁用');
          toggleBtn.type = 'button';
          toggleBtn.addEventListener('click', () => void adminToggleDisabled(user));
          const deleteBtn = el('button', 'ghost small danger', '删除');
          deleteBtn.type = 'button';
          deleteBtn.addEventListener('click', () => void adminDeleteUser(user));
          actions.append(toggleBtn, deleteBtn);
        }
        row.append(info, actions);
        list.append(row);
      }
    }

    async function loadAdminUsers() {
      try {
        const data = await adminRequest('/api/admin/users', 'GET');
        state.adminUsers = data.users ?? [];
        renderAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      }
    }

    async function adminResetPassword(user) {
      if (!window.confirm(`重置 ${user.username} 的密码？该用户所有已登录会话会被退出。`)) return;
      showAdminError('');
      try {
        const data = await adminRequest(`/api/admin/users/${encodeURIComponent(user.id)}/reset-password`, 'POST', {});
        showTempPassword(data.user.username, data.tempPassword);
        await loadAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      }
    }

    async function adminSetCap(user) {
      const current = user.monthlyCapCny === null || user.monthlyCapCny === undefined ? '' : String(user.monthlyCapCny);
      const input = window.prompt(`设置 ${user.username} 的月度花费上限（元），留空表示不限：`, current);
      if (input === null) return;
      const trimmed = input.trim();
      let cap = null;
      if (trimmed !== '') {
        cap = Number(trimmed);
        if (!Number.isFinite(cap) || cap < 0) {
          showAdminError('月度上限必须是不小于 0 的数字');
          return;
        }
      }
      showAdminError('');
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, 'PATCH', { monthlyCapCny: cap });
        await loadAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      }
    }

    async function adminToggleDisabled(user) {
      const next = !user.disabled;
      if (next && !window.confirm(`禁用 ${user.username}？该用户将无法登录，已登录会话会立即失效。`)) return;
      showAdminError('');
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, 'PATCH', { disabled: next });
        await loadAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      }
    }

    async function adminTogglePetAccess(user) {
      const next = !user.petAccessGranted;
      showAdminError('');
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, 'PATCH', { canUsePet: next });
        await loadAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      }
    }

    async function adminDeleteUser(user) {
      const ok = window.confirm(
        `删除用户 ${user.username}？该用户的账号、模特、衣柜、作品、桌宠等全部数据会被永久删除，无法恢复。`,
      );
      if (!ok) return;
      showAdminError('');
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(user.id)}`, 'DELETE');
        await loadAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      }
    }

    function openAdminUsers() {
      showAdminError('');
      $('admin-temp-password').hidden = true;
      openModalEl(adminModal);
      void loadAdminUsers();
    }

    $('admin-users-open').addEventListener('click', openAdminUsers);

    $('admin-create-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('admin-new-username');
      const username = input.value.trim();
      if (!username) return;
      const submit = $('admin-create-submit');
      submit.disabled = true;
      showAdminError('');
      try {
        const data = await adminRequest('/api/admin/users', 'POST', { username });
        input.value = '';
        showTempPassword(data.user.username, data.tempPassword);
        await loadAdminUsers();
      } catch (error) {
        showAdminError(error instanceof Error ? error.message : String(error));
      } finally {
        submit.disabled = false;
      }
    });

    return { open: openAdminUsers, load: loadAdminUsers, render: renderAdminUsers };
  }

  root.FittingRoomAdminUsers = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
