/* M0 预览页：原生 JS，无依赖。所有云端调用都通过本机 /api/tryon。 */
(() => {
  const state = {
    models: [],
    presets: [],
    /** 每个模特上次选中的姿势；缺省回退到原图。 */
    poseByModel: {},
    garments: [],
    taxonomy: [],
    maxGarments: 3,
    personId: undefined,
    /** 内置衣服 id。 */
    garmentIds: new Set(),
    /** 衣柜条目 id。 */
    wardrobeIds: new Set(),
    wardrobe: [],
    wardrobeFilter: 'all',
    wardrobeQuery: '',
    /** 批量管理模式的独立选择，和试衣用的 wardrobeIds 分开。 */
    batchMode: false,
    batchIds: new Set(),
    wardrobeMutating: false,
    /** 导入弹窗当前模式：create | edit。 */
    importMode: 'create',
    editingWardrobeId: undefined,
    editDraft: undefined,
    editReplaceTarget: undefined,
    /** 临时上传：{ dataUrl, filename, subcategory }。 */
    upload: undefined,
    relay: undefined,
    budget: undefined,
    busy: false,
    detailId: undefined,
    /** 姿势生成弹窗的临时状态，不持久化。 */
    poseSelection: new Set(),
    poseStatus: {},
    poseErrors: {},
    generatingPose: false,
    /** 托管模式的登录用户；本地预览没有。 */
    me: undefined,
    hosted: false,
    /** 管理员用户面板的数据。 */
    adminUsers: [],
    /** 管理员生图记录列表的数据。 */
    adminRuns: [],
    adminRunsMatched: 0,
    adminRunsSpend: 0,
    adminRunsHasMore: false,
  };

  const $ = (id) => document.getElementById(id);
  const modelsEl = $('models');
  const posePanel = $('pose-panel');
  const posesEl = $('poses');
  const garmentsEl = $('garments');
  const wardrobeGrid = $('wardrobe-grid');
  const wardrobeFilters = $('wardrobe-filters');
  const comboEl = $('combo');
  const startBtn = $('start');
  const costHint = $('cost-hint');
  const progressEl = $('progress');
  const progressText = $('progress-text');
  const errorEl = $('error');
  const resultEl = $('result');
  const resultImg = $('result-img');
  const resultLink = $('result-link');
  const resultDownload = $('result-download');
  const resultMeta = $('result-meta');
  const historyEl = $('history');
  const lightbox = $('lightbox');
  const lightboxImg = $('lightbox-img');

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function money(value) {
    return `¥${Number(value).toFixed(2)}`;
  }

  /** ISO 时间 → 本地 `YYYY-MM-DD HH:mm:ss`；空值或非法值原样/占位返回。 */
  function formatDateTime(iso) {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
      + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.hidden = true;
    errorEl.textContent = '';
  }

  function openLightbox(src) {
    lightboxImg.src = src;
    lightbox.hidden = false;
  }

  lightbox.addEventListener('click', () => {
    lightbox.hidden = true;
    lightboxImg.removeAttribute('src');
  });

  // ---------- 登录与账号（仅托管模式） ----------

  /** 所有 API 调用走这里：非 GET 自动带 X-FR-Client；401 回登录页、403 待改密回改密页。 */
  async function apiFetch(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    if (method !== 'GET' && method !== 'HEAD') headers.set('X-FR-Client', 'web');
    const response = await fetch(path, { ...options, headers });
    if (response.status === 401 && path !== '/api/auth/login') {
      showAuthGate('login');
    } else if (response.status === 403 && path !== '/api/me/password') {
      const data = await response.clone().json().catch(() => undefined);
      if (data?.code === 'password_change_required') await handlePasswordRequired();
    }
    return response;
  }

  async function refreshMe() {
    try {
      const response = await fetch('/api/me');
      if (!response.ok) return;
      const data = await response.json();
      if (data.user) state.me = data.user;
    } catch {
      // 读取身份失败时保持现状。
    }
  }

  async function handlePasswordRequired() {
    if (!state.me) await refreshMe();
    if (state.me) state.me.mustChangePassword = true;
    applyHostedVisibility();
    showAuthGate('password');
  }

  function showAuthGate(mode) {
    $('auth-gate').hidden = false;
    document.body.classList.add('auth-locked');
    $('login-form').hidden = mode !== 'login';
    $('password-change-form').hidden = mode !== 'password';
    $('auth-pane-title').textContent = mode === 'password' ? '设置密码' : '登录';
    setFormError('login-error', '');
    setFormError('password-change-error', '');
    if (mode === 'password') {
      $('password-change-hint').textContent = state.me?.mustChangePassword
        ? '首次登录请先设置新密码。'
        : '修改登录密码；保存后其它设备上的登录会失效。';
      $('password-change-submit').textContent = state.me?.mustChangePassword ? '保存新密码并进入' : '保存新密码';
      $('password-current').focus();
    } else {
      $('login-username').focus();
    }
  }

  function hideAuthGate() {
    $('auth-gate').hidden = true;
    document.body.classList.remove('auth-locked');
    $('login-form').hidden = true;
    $('password-change-form').hidden = true;
  }

  function setFormError(id, message) {
    const node = $(id);
    node.textContent = message || '';
    node.hidden = !message;
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST', headers: { 'X-FR-Client': 'web' } });
    } catch {
      // 网络失败也回到登录页。
    }
    window.location.reload();
  }

  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    setFormError('login-error', '');
    const submit = $('login-submit');
    submit.disabled = true;
    submit.textContent = '登录中…';
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-FR-Client': 'web' },
        body: JSON.stringify({
          username: $('login-username').value.trim(),
          password: $('login-password').value,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `登录失败 HTTP ${response.status}`);
      $('login-password').value = '';
      state.me = data.user;
      applyHostedVisibility();
      if (data.user.mustChangePassword) {
        showAuthGate('password');
        return;
      }
      // 整页重载：清掉可能残留的上一个用户的界面状态（结果图、上传、已选衣服等）。
      window.location.reload();
    } catch (error) {
      setFormError('login-error', error instanceof Error ? error.message : String(error));
    } finally {
      submit.disabled = false;
      submit.textContent = '登录';
    }
  });

  $('password-change-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    setFormError('password-change-error', '');
    const newPassword = $('password-new').value;
    if (newPassword.length < 8) {
      setFormError('password-change-error', '新密码至少 8 位');
      return;
    }
    const submit = $('password-change-submit');
    submit.disabled = true;
    try {
      const response = await apiFetch('/api/me/password', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword: $('password-current').value,
          newPassword,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `修改失败 HTTP ${response.status}`);
      $('password-current').value = '';
      $('password-new').value = '';
      if (state.me) state.me.mustChangePassword = false;
      // 改密后旧会话已注销、响应里换发了新 Cookie；整页重载拿干净的界面状态。
      window.location.reload();
    } catch (error) {
      setFormError('password-change-error', error instanceof Error ? error.message : String(error));
    } finally {
      submit.disabled = false;
      submit.textContent = state.me?.mustChangePassword ? '保存新密码并进入' : '保存新密码';
    }
  });

  $('password-cancel').addEventListener('click', () => {
    if (state.me?.mustChangePassword) {
      void logout();
      return;
    }
    hideAuthGate();
  });

  $('password-open').addEventListener('click', () => {
    showAuthGate('password');
  });

  $('logout-btn').addEventListener('click', () => {
    void logout();
  });

  /** 托管模式下普通用户隐藏模型设置（管理员可配置全站共享中转参数），显示用户名与管理员入口。 */
  function applyHostedVisibility() {
    const me = state.me;
    state.hosted = Boolean(me);
    $('relay-settings-open').hidden = state.hosted && !me.isAdmin;
    $('user-box').hidden = !state.hosted;
    renderUserModelPicker();
    if (!me) return;
    $('user-name').textContent = me.username;
    $('admin-users-open').hidden = !me.isAdmin;
    $('admin-runs-open').hidden = !me.isAdmin;
  }

  // ---------- 品类 ----------

  function allSubcategories() {
    return state.taxonomy.flatMap((group) =>
      group.subcategories.map((sub) => ({ ...sub, groupId: group.id, groupName: group.name })),
    );
  }

  function subcategoryOf(id) {
    return allSubcategories().find((sub) => sub.id === id);
  }

  function groupOf(subcategoryId) {
    return state.taxonomy.find((group) => group.subcategories.some((sub) => sub.id === subcategoryId));
  }

  /** 按大类分组填充细分下拉；selected 可选。 */
  function fillSubcategorySelect(select, options = {}) {
    select.textContent = '';
    for (const group of state.taxonomy) {
      const optgroup = document.createElement('optgroup');
      optgroup.label = group.name;
      for (const sub of group.subcategories) {
        const option = document.createElement('option');
        option.value = sub.id;
        option.textContent = sub.name;
        optgroup.append(option);
      }
      select.append(optgroup);
    }
    if (options.selected) select.value = options.selected;
  }

  // ---------- 顶栏与花费 ----------

  /** 托管普通用户顶部模型下拉：选项来自管理员配置的模型名列表；选择按账号保存，'' 表示跟随管理员默认。 */
  function renderUserModelPicker() {
    const picker = $('relay-model-picker');
    const select = $('relay-model-select');
    const errorEl = $('relay-model-error');
    const relay = state.relay;
    const models = Array.isArray(relay?.models) ? relay.models.filter((name) => typeof name === 'string') : [];
    const visible = Boolean(state.hosted && state.me && !state.me.isAdmin && relay && models.length > 0);
    picker.hidden = !visible;
    if (!visible) {
      select.textContent = '';
      errorEl.hidden = true;
      errorEl.textContent = '';
      return;
    }
    const names = [...models];
    if (relay.model && !names.includes(relay.model)) names.unshift(relay.model);
    select.textContent = '';
    const defaultOption = document.createElement('option');
    defaultOption.value = '';
    defaultOption.textContent = `跟随管理员默认（当前：${relay.defaultModel ?? relay.model}）`;
    select.append(defaultOption);
    for (const name of names) {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      select.append(option);
    }
    select.value = typeof relay.preferredModel === 'string' ? relay.preferredModel : '';
  }

  /** 切换自己的 AI 模型：PUT /api/me/model；失败时恢复原选择并在旁边提示。 */
  async function saveUserModel() {
    const select = $('relay-model-select');
    const errorEl = $('relay-model-error');
    const previous = typeof state.relay?.preferredModel === 'string' ? state.relay.preferredModel : '';
    if (!state.relay) return;
    const model = select.value;
    errorEl.hidden = true;
    errorEl.textContent = '';
    select.disabled = true;
    try {
      const response = await apiFetch('/api/me/model', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `切换模型失败 HTTP ${response.status}`);
      if (data.relay) {
        state.relay = data.relay;
        renderHeader();
      }
    } catch (error) {
      select.value = previous;
      errorEl.textContent = error instanceof Error ? error.message : String(error);
      errorEl.hidden = false;
    } finally {
      select.disabled = false;
    }
  }

  function renderHeader() {
    syncStudioOption();
    const relay = state.relay;
    if (relay && state.hosted) {
      $('model-line').textContent = `当前模型：${relay.model} · ${relay.version} · 每次预估 ${money(relay.unitCostCny)}`;
    } else {
      $('model-line').textContent = relay
        ? `试衣模型：${relay.model} · ${relay.version} · 每次预估 ${money(relay.unitCostCny)} · ${relay.baseUrl}${relay.overrideActive ? ' · 本机设置' : ''}${relay.keyConfigured ? '' : ' · 中转 Key 未配置'}`
        : '正在读取配置…';
    }
    renderUserModelPicker();

    const spent = state.budget?.reservedCny;
    const budgetEl = $('budget');
    budgetEl.textContent = '';
    if (spent === undefined) {
      budgetEl.append(el('span', 'muted', '花费读取中…'));
    } else if (state.hosted) {
      const cap = state.me?.monthlyCapCny;
      const label = cap === null || cap === undefined
        ? `本月已花预估 ${money(spent)}`
        : `本月已花预估 ${money(spent)} / 上限 ${money(cap)}`;
      budgetEl.append(el('span', 'muted', label));
    } else {
      budgetEl.append(el('span', 'muted', `已花预估 ${money(spent)}`));
    }

    if (relay) {
      // 托管模式只有管理员能拿到 keyConfigured；普通用户不提示配置入口。
      const keyMissing = !relay.keyConfigured && (!state.hosted || Boolean(state.me?.isAdmin));
      costHint.textContent = keyMissing
        ? '中转 Key 未配置，无法试衣；请点右上角“模型设置”填写中转 API Key。'
        : `本次预估 ${money(relay.unitCostCny)}；失败调用也会按预估保守计入账本。`;
    }
    $('limit-hint').textContent = `最多 ${state.maxGarments} 件；连衣裙不能和其他衣服混选`;
  }

  // ---------- 模特与姿势 ----------

  function currentModel() {
    return state.models.find((item) => item.id === state.personId);
  }

  function wardrobeLocked() {
    return Boolean(state.busy || state.wardrobeMutating);
  }

  /** 棚拍模特可用全部 6 个预设；原图模特沿用原来的 5 个（不含 studioOnly）。 */
  function modelPresets(model) {
    return state.presets.filter((preset) => (model?.style === 'studio' ? true : !preset.studioOnly));
  }

  /** 导入弹窗的棚拍勾选项：按当前凭证决定是否可用，并显示费用。 */
  function syncStudioOption() {
    const checkbox = $('model-studio');
    const costEl = $('model-studio-cost');
    if (!checkbox || !costEl) return;
    const relay = state.relay;
    const count = state.presets.length || 6;
    const unit = relay?.unitCostCny;
    const cost = (typeof unit === 'number' ? unit : 0) * count;
    let disabled = false;
    let text;
    if (!relay || (!state.hosted && !relay.keyConfigured)) {
      disabled = true;
      text = state.hosted
        ? '暂时不能生成棚拍套图；请联系管理员检查服务端配置（仍可不勾选保存原图）。'
        : '中转 Key 未配置，暂时不能生成棚拍套图；点右上角“模型设置”填写后即可（仍可不勾选保存原图）。';
    } else if (typeof unit !== 'number') {
      disabled = true;
      text = '暂时不能生成棚拍套图；仍可不勾选保存原图。';
    } else {
      text = `生成 ${count} 张共需 ${money(cost)}（${money(unit)} × ${count}）。保存后自动开始逐张生成，每张单独记账。`;
    }
    checkbox.disabled = disabled;
    if (disabled) checkbox.checked = false;
    costEl.textContent = text;
  }

  function selectedPose(model = currentModel()) {
    if (!model) return undefined;
    const wanted = state.poseByModel[model.id] ?? model.sourcePoseId;
    return model.poses.find((pose) => pose.id === wanted) ?? model.poses.find((pose) => pose.source) ?? model.poses[0];
  }

  function selectModel(model) {
    state.personId = model.id;
    if (!selectedPose(model)) state.poseByModel[model.id] = model.sourcePoseId;
    renderModels();
    renderPoses();
    renderCombo();
    updateStart();
  }

  function renderModels() {
    modelsEl.textContent = '';
    if (state.models.length === 0) {
      modelsEl.append(el('p', 'hint', '还没有模特，点右上角“导入模特”添加。'));
      return;
    }
    for (const model of state.models) {
      const selected = state.personId === model.id;
      const cover = selectedPose(model);
      const wrap = el('div', 'model-card');
      wrap.classList.toggle('selected', selected);

      const pick = el('button', 'card model-pick');
      pick.type = 'button';
      if (cover) {
        const img = el('img');
        img.src = cover.mediaUrl;
        img.alt = model.name;
        img.loading = 'lazy';
        pick.append(img);
      } else {
        pick.append(el('div', 'model-pending', '等待生成'));
      }
      const body = el('div', 'card-body');
      const nameRow = el('div', 'model-name-row');
      nameRow.append(el('div', 'card-name', model.name));
      nameRow.append(el('span', `badge ${model.builtin ? 'builtin' : 'custom'}`, model.builtin ? '内置' : '我的'));
      const note = model.poses.length > 0
        ? `${model.poses.length} 个姿势`
        : model.style === 'studio' ? '等待生成…' : '暂无姿势';
      body.append(nameRow, el('div', 'card-note', note));
      pick.append(body);
      pick.addEventListener('click', () => selectModel(model));
      wrap.append(pick);

      if (!model.builtin) {
        const remove = el('button', 'model-remove ghost', '删除');
        remove.type = 'button';
        remove.title = '删除这个模特';
        remove.addEventListener('click', async (event) => {
          event.stopPropagation();
          await deleteModel(model);
        });
        wrap.append(remove);
      }
      modelsEl.append(wrap);
    }
  }

  function renderPoses() {
    const model = currentModel();
    posesEl.textContent = '';
    if (!model) {
      posePanel.hidden = true;
      return;
    }
    posePanel.hidden = false;
    const active = selectedPose(model);
    $('pose-panel-title').textContent = `${model.name} 的姿势 · ${model.poses.length}`;
    $('pose-open').hidden = model.builtin;
    const poseHint = posePanel.querySelector('.pose-hint');
    if (poseHint) poseHint.hidden = model.poses.length === 0;
    if (model.poses.length === 0) {
      posesEl.append(el('p', 'hint', '还没有生成出姿势，点“生成新姿势”重试。'));
      return;
    }

    for (const pose of model.poses) {
      const item = el('div', 'pose-item');
      item.classList.toggle('selected', active?.id === pose.id);
      const pick = el('button', 'pose-pick');
      pick.type = 'button';
      const img = el('img');
      img.src = pose.mediaUrl;
      img.alt = pose.label;
      img.loading = 'lazy';
      const caption = el('span', 'pose-label');
      caption.textContent = pose.label;
      pick.append(img, caption);
      pick.addEventListener('click', () => {
        state.poseByModel[model.id] = pose.id;
        renderModels();
        renderPoses();
        renderCombo();
        updateStart();
      });
      item.append(pick);

      if (!model.builtin && !pose.source) {
        const remove = el('button', 'pose-remove', '×');
        remove.type = 'button';
        remove.title = '删除这个姿势';
        remove.setAttribute('aria-label', `删除姿势 ${pose.label}`);
        remove.addEventListener('click', async () => {
          if (!window.confirm(`删除姿势“${pose.label}”？之后可以重新生成一版。`)) return;
          try {
            const response = await apiFetch(`/api/models/${encodeURIComponent(model.id)}/poses/${encodeURIComponent(pose.id)}`, {
              method: 'DELETE',
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || `删除失败 HTTP ${response.status}`);
            model.poses = model.poses.filter((entry) => entry.id !== pose.id);
            if (typeof data.sourcePoseId === 'string') model.sourcePoseId = data.sourcePoseId;
            if (state.poseByModel[model.id] === pose.id) {
              const fallback = model.poses.find((item) => item.id === model.sourcePoseId)
                ?? model.poses.find((item) => item.presetId === 'studio-front')
                ?? model.poses.find((item) => item.source)
                ?? model.poses[0];
              state.poseByModel[model.id] = fallback?.id ?? '';
            }
            renderModels();
            renderPoses();
            renderCombo();
            updateStart();
          } catch (error) {
            showError(error instanceof Error ? error.message : String(error));
          }
        });
        item.append(remove);
      }
      posesEl.append(item);
    }
  }

  async function deleteModel(model) {
    if (!window.confirm(`删除模特“${model.name}”？照片和已生成的姿势都会从本机删除，已有试衣结果不受影响。`)) return;
    try {
      const response = await apiFetch(`/api/models/${encodeURIComponent(model.id)}`, { method: 'DELETE' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `删除失败 HTTP ${response.status}`);
      state.models = state.models.filter((item) => item.id !== model.id);
      delete state.poseByModel[model.id];
      if (state.personId === model.id) {
        state.personId = undefined;
        if (state.models.length > 0) {
          state.personId = state.models[0].id;
          state.poseByModel[state.personId] = state.models[0].sourcePoseId;
        }
      }
      renderModels();
      renderPoses();
      renderCombo();
      updateStart();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  }

  $('model-import-open').addEventListener('click', () => {
    const error = $('model-import-error');
    error.hidden = true;
    error.textContent = '';
    $('model-studio').checked = false;
    syncStudioOption();
    $('model-import-modal').hidden = false;
  });

  // ---------- 选择规则 ----------

  function selectedCategories() {
    const categories = [];
    for (const id of state.garmentIds) {
      const garment = state.garments.find((item) => item.id === id);
      if (garment) categories.push(garment.category);
    }
    for (const id of state.wardrobeIds) {
      const item = state.wardrobe.find((entry) => entry.id === id);
      if (item) categories.push(item.category);
    }
    if (state.upload) {
      const sub = subcategoryOf(state.upload.subcategory);
      if (sub) categories.push(sub.category);
    }
    return categories;
  }

  function totalGarments() {
    return state.garmentIds.size + state.wardrobeIds.size + (state.upload ? 1 : 0);
  }

  function hasDress() {
    return selectedCategories().includes('dresses');
  }

  /** 统一的选择切换逻辑：连衣裙互斥、最多 3 件。 */
  function toggleSelection(kind, id, category) {
    if (wardrobeLocked()) return false;
    const set = kind === 'builtin' ? state.garmentIds : state.wardrobeIds;
    if (set.has(id)) {
      set.delete(id);
      clearError();
      return true;
    }
    // 选连衣裙：清掉其它所有选择。
    if (category === 'dresses') {
      state.garmentIds.clear();
      state.wardrobeIds.clear();
      state.upload = undefined;
      renderUpload();
    } else if (hasDress()) {
      // 已有连衣裙：清掉连衣裙相关选择。
      state.garmentIds.clear();
      state.wardrobeIds.clear();
      if (state.upload && subcategoryOf(state.upload.subcategory)?.category === 'dresses') {
        state.upload = undefined;
        renderUpload();
      }
    }
    if (totalGarments() >= state.maxGarments) {
      showError(`最多同时选择 ${state.maxGarments} 件衣服`);
      return false;
    }
    clearError();
    set.add(id);
    return true;
  }

  // ---------- 内置衣服 ----------

  function renderGarments() {
    garmentsEl.textContent = '';
    for (const garment of state.garments) {
      const card = el('button', 'card');
      card.type = 'button';
      const img = el('img');
      img.src = garment.mediaUrl;
      img.alt = garment.name;
      img.loading = 'lazy';
      const body = el('div', 'card-body');
      body.append(el('div', 'card-name', garment.name), el('div', 'card-note', garment.note));
      card.append(img, body);
      card.classList.toggle('selected', state.garmentIds.has(garment.id));
      card.addEventListener('click', () => {
        if (!toggleSelection('builtin', garment.id, garment.category)) return;
        renderGarments();
        renderWardrobe();
        renderCombo();
        updateStart();
      });
      garmentsEl.append(card);
    }
  }

  // ---------- 衣柜 ----------

  function wardrobeMatches(item) {
    if (state.wardrobeFilter !== 'all' && item.category !== state.wardrobeFilter) return false;
    const query = state.wardrobeQuery.trim().toLowerCase();
    if (!query) return true;
    const haystack = [item.brand, item.model, item.color, item.notes, item.subcategoryName, item.name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  }

  function visibleWardrobeItems() {
    return state.wardrobe.filter(wardrobeMatches);
  }

  function showWardrobeError(message) {
    const node = $('wardrobe-error');
    node.textContent = message;
    node.hidden = false;
  }

  function clearWardrobeError() {
    const node = $('wardrobe-error');
    if (!node) return;
    node.hidden = true;
    node.textContent = '';
  }

  function renderBatchBar() {
    const bar = $('batch-bar');
    const toggle = $('wardrobe-batch-toggle');
    const importBtn = $('wardrobe-import');
    const locked = wardrobeLocked();
    if (bar) bar.hidden = !state.batchMode;
    if (toggle) {
      toggle.textContent = state.batchMode ? '退出批量' : '批量管理';
      toggle.classList.toggle('active', state.batchMode);
      toggle.disabled = locked;
    }
    if (importBtn) importBtn.disabled = locked;
    const selectAll = $('batch-select-all');
    const countEl = $('batch-count');
    const deleteBtn = $('batch-delete');
    if (!selectAll || !countEl || !deleteBtn) return;
    const visible = visibleWardrobeItems();
    const selectedCount = visible.filter((item) => state.batchIds.has(item.id)).length;
    selectAll.disabled = locked || visible.length === 0;
    selectAll.checked = visible.length > 0 && selectedCount === visible.length;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < visible.length;
    const count = state.batchIds.size;
    countEl.textContent = `已选 ${count} 件`;
    deleteBtn.disabled = locked || count === 0;
    deleteBtn.textContent = count > 0 ? `删除选中（${count}）` : '删除选中';
  }

  function renderWardrobeFilters() {
    wardrobeFilters.textContent = '';
    const options = [{ id: 'all', name: '全部' }, ...state.taxonomy.map((group) => ({ id: group.id, name: group.name }))];
    for (const option of options) {
      const chip = el('button', 'chip', option.name);
      chip.type = 'button';
      chip.classList.toggle('active', state.wardrobeFilter === option.id);
      chip.addEventListener('click', () => {
        state.wardrobeFilter = option.id;
        if (state.batchMode) state.batchIds.clear();
        clearWardrobeError();
        renderWardrobeFilters();
        renderWardrobe();
      });
      wardrobeFilters.append(chip);
    }
  }

  function renderWardrobe() {
    $('wardrobe-count').textContent = state.wardrobe.length > 0 ? `(${state.wardrobe.length})` : '';
    wardrobeGrid.textContent = '';
    const items = visibleWardrobeItems();
    // 筛选或搜索变化后，不再可见的批量选择直接丢弃。
    if (state.batchIds.size > 0) {
      const visibleIds = new Set(items.map((item) => item.id));
      for (const id of [...state.batchIds]) {
        if (!visibleIds.has(id)) state.batchIds.delete(id);
      }
    }
    $('wardrobe-empty').hidden = state.wardrobe.length > 0;
    if (items.length === 0 && state.wardrobe.length > 0) {
      wardrobeGrid.append(el('p', 'hint', '没有匹配的衣服，换个关键词或品类试试。'));
      renderBatchBar();
      return;
    }
    for (const item of items) {
      const card = el('div', 'card wardrobe-card');
      if (state.batchMode) {
        card.classList.add('batch-mode');
        const selected = state.batchIds.has(item.id);
        card.classList.toggle('batch-selected', selected);
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.className = 'batch-check';
        check.checked = selected;
        check.disabled = wardrobeLocked();
        check.setAttribute('aria-label', `选择 ${item.name}`);
        check.addEventListener('click', (event) => event.stopPropagation());
        check.addEventListener('change', () => {
          if (wardrobeLocked()) {
            renderWardrobe();
            return;
          }
          if (check.checked) state.batchIds.add(item.id);
          else state.batchIds.delete(item.id);
          clearWardrobeError();
          renderWardrobe();
        });
        card.addEventListener('click', () => {
          if (wardrobeLocked()) return;
          if (state.batchIds.has(item.id)) state.batchIds.delete(item.id);
          else state.batchIds.add(item.id);
          clearWardrobeError();
          renderWardrobe();
        });
        card.append(check);
      } else {
        card.classList.toggle('selected', state.wardrobeIds.has(item.id));
        card.addEventListener('click', () => {
          if (!toggleSelection('wardrobe', item.id, item.category)) return;
          renderGarments();
          renderWardrobe();
          renderCombo();
          updateStart();
        });
      }
      const img = el('img');
      img.src = item.images.front;
      img.alt = item.name;
      img.loading = 'lazy';
      const body = el('div', 'card-body');
      body.append(
        el('div', 'card-name', item.name),
        el('div', 'card-note', `${item.subcategoryName ?? ''}${item.color ? ` · ${item.color}` : ''}`),
      );
      const bodyWrap = el('div', 'card-body-wrap');
      if (state.batchMode) {
        bodyWrap.append(body);
      } else {
        const actions = el('div', 'card-actions');
        const info = el('button', 'info-btn', '详情');
        info.type = 'button';
        info.disabled = wardrobeLocked();
        info.addEventListener('click', (event) => {
          event.stopPropagation();
          if (wardrobeLocked()) return;
          openDetail(item.id);
        });
        const edit = el('button', 'info-btn', '编辑');
        edit.type = 'button';
        edit.disabled = wardrobeLocked();
        edit.addEventListener('click', (event) => {
          event.stopPropagation();
          if (wardrobeLocked()) return;
          openEditModal(item);
        });
        actions.append(info, edit);
        bodyWrap.append(body, actions);
      }
      card.append(img, bodyWrap);
      wardrobeGrid.append(card);
    }
    renderBatchBar();
  }

  /** 删除成功后同步本地状态：试衣选择、批量选择、详情、颜色候选和组合预览。 */
  function removeWardrobeItemsLocally(ids) {
    const removed = new Set(ids);
    if (removed.size === 0) return;
    state.wardrobe = state.wardrobe.filter((item) => !removed.has(item.id));
    for (const id of removed) {
      state.wardrobeIds.delete(id);
      state.batchIds.delete(id);
    }
    if (state.detailId && removed.has(state.detailId)) {
      state.detailId = undefined;
      detailModal.hidden = true;
    }
    syncColorOptions();
    renderGarments();
    renderWardrobe();
    renderCombo();
    updateStart();
  }

  $('wardrobe-batch-toggle').addEventListener('click', () => {
    if (wardrobeLocked()) return;
    state.batchMode = !state.batchMode;
    state.batchIds.clear();
    clearWardrobeError();
    renderWardrobe();
  });

  $('batch-select-all').addEventListener('change', (event) => {
    if (wardrobeLocked()) {
      renderBatchBar();
      return;
    }
    const visible = visibleWardrobeItems();
    if (event.target.checked) {
      for (const item of visible) state.batchIds.add(item.id);
    } else {
      for (const item of visible) state.batchIds.delete(item.id);
    }
    clearWardrobeError();
    renderWardrobe();
  });

  $('batch-delete').addEventListener('click', async () => {
    if (wardrobeLocked()) return;
    const visibleIds = new Set(visibleWardrobeItems().map((item) => item.id));
    const ids = [...state.batchIds].filter((id) => visibleIds.has(id));
    if (ids.length === 0) return;
    if (!window.confirm(`确定删除选中的 ${ids.length} 件衣服？图片也会一起删除。`)) return;
    state.wardrobeMutating = true;
    clearWardrobeError();
    renderWardrobe();
    updateStart();
    try {
      const response = await apiFetch('/api/wardrobe/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `批量删除失败 HTTP ${response.status}`);
      const removed = [...(data.deleted ?? []), ...(data.missing ?? [])];
      state.batchIds.clear();
      removeWardrobeItemsLocally(removed);
    } catch (error) {
      showWardrobeError(error instanceof Error ? error.message : String(error));
    } finally {
      state.wardrobeMutating = false;
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    }
  });

  // ---------- 临时上传 ----------

  function renderUpload() {
    const nameEl = $('upload-name');
    const clearBtn = $('upload-clear');
    const preview = $('upload-preview');
    if (!state.upload) {
      nameEl.textContent = '';
      clearBtn.hidden = true;
      preview.hidden = true;
      preview.textContent = '';
      return;
    }
    nameEl.textContent = state.upload.filename || '已选择上传图';
    clearBtn.hidden = false;
    preview.hidden = false;
    preview.textContent = '';
    const img = el('img');
    img.src = state.upload.dataUrl;
    img.alt = '上传的衣服图';
    preview.append(img);
  }

  $('upload-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      showError('只支持 JPEG、PNG、WebP 图片');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      showError('上传图片不能超过 10MB');
      return;
    }
    const subcategory = $('upload-subcategory').value;
    const sub = subcategoryOf(subcategory);
    if (!sub) {
      showError('请选择衣服品类');
      return;
    }
    if (sub.category === 'dresses' || hasDress()) {
      state.garmentIds.clear();
      state.wardrobeIds.clear();
    }
    if (totalGarments() >= state.maxGarments) {
      showError(`最多同时选择 ${state.maxGarments} 件衣服`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      state.upload = { dataUrl: String(reader.result), filename: file.name, subcategory };
      clearError();
      renderGarments();
      renderWardrobe();
      renderUpload();
      renderCombo();
      updateStart();
    };
    reader.readAsDataURL(file);
  });

  $('upload-clear').addEventListener('click', () => {
    state.upload = undefined;
    renderUpload();
    renderCombo();
    updateStart();
  });

  // ---------- 组合预览 ----------

  function renderCombo() {
    comboEl.textContent = '';
    const model = currentModel();
    const pose = selectedPose(model);
    if (!model || !pose) {
      comboEl.append(el('span', 'muted', '选择模特和衣服后显示组合预览'));
      return;
    }
    const personImg = el('img');
    personImg.src = pose.mediaUrl;
    personImg.alt = `${model.name} · ${pose.label}`;
    comboEl.append(personImg);

    const names = [];
    for (const id of state.garmentIds) {
      const garment = state.garments.find((item) => item.id === id);
      if (!garment) continue;
      const img = el('img');
      img.src = garment.mediaUrl;
      img.alt = garment.name;
      comboEl.append(img);
      names.push(garment.name);
    }
    for (const id of state.wardrobeIds) {
      const item = state.wardrobe.find((entry) => entry.id === id);
      if (!item) continue;
      const img = el('img');
      img.src = item.images.front;
      img.alt = item.name;
      comboEl.append(img);
      names.push(item.name);
    }
    if (state.upload) {
      const img = el('img');
      img.src = state.upload.dataUrl;
      img.alt = '上传图';
      comboEl.append(img);
      names.push(`上传图（${subcategoryOf(state.upload.subcategory)?.name ?? ''}）`);
    }
    const caption = el('span', 'muted');
    caption.textContent = `${model.name}（${pose.label}）${names.length > 0 ? ` + ${names.join(' + ')}` : ' · 还没选衣服'}`;
    comboEl.append(caption);
  }

  function updateStart() {
    const ready = Boolean(currentModel() && selectedPose()) && totalGarments() > 0 && !wardrobeLocked();
    startBtn.disabled = !ready;
    startBtn.textContent = state.busy ? '试衣中…' : '开始试衣';
    renderBatchBar();
  }

  // ---------- 标签页 ----------

  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => {
      for (const other of document.querySelectorAll('.tab')) other.classList.toggle('active', other === tab);
      $('tab-builtin').hidden = tab.dataset.tab !== 'builtin';
      $('tab-wardrobe').hidden = tab.dataset.tab !== 'wardrobe';
    });
  }

  $('wardrobe-search').addEventListener('input', (event) => {
    state.wardrobeQuery = event.target.value;
    if (state.batchMode) state.batchIds.clear();
    clearWardrobeError();
    renderWardrobe();
  });

  // ---------- 导入衣柜 ----------

  const importModal = $('import-modal');
  const importGroup = $('import-group');
  const importSubcategory = $('import-subcategory');
  const importError = $('import-error');
  const importPreviews = $('import-previews');
  const editImages = $('edit-images');

  function showImportError(message) {
    importError.textContent = message;
    importError.hidden = false;
  }

  function clearImportError() {
    importError.hidden = true;
    importError.textContent = '';
  }

  function revokeEditEntry(entry) {
    if (entry && entry.kind === 'new' && entry.previewUrl) {
      URL.revokeObjectURL(entry.previewUrl);
      entry.previewUrl = undefined;
    }
  }

  function editDraftEntries(draft) {
    if (!draft) return [];
    return [draft.front, draft.back, ...draft.details].filter(Boolean);
  }

  function clearEditDraft() {
    for (const entry of editDraftEntries(state.editDraft)) revokeEditEntry(entry);
    state.editDraft = undefined;
    state.editReplaceTarget = undefined;
  }

  function closeImportModal() {
    importModal.hidden = true;
    clearEditDraft();
    state.importMode = 'create';
    state.editingWardrobeId = undefined;
    $('edit-replace-input').value = '';
    $('edit-detail-input').value = '';
    $('import-modal-title').textContent = '导入衣服到衣柜';
    $('import-submit').textContent = '保存到衣柜';
    $('import-create-images').hidden = false;
    editImages.hidden = true;
    clearImportError();
  }

  function openCreateModal() {
    if (wardrobeLocked()) return;
    closeImportModal();
    $('import-form').reset();
    importPreviews.textContent = '';
    fillImportGroups();
    $('import-modal-title').textContent = '导入衣服到衣柜';
    $('import-submit').textContent = '保存到衣柜';
    $('import-create-images').hidden = false;
    editImages.hidden = true;
    clearImportError();
    state.importMode = 'create';
    state.editingWardrobeId = undefined;
    importModal.hidden = false;
  }

  function detailSlotsOf(item) {
    return Object.keys(item.images)
      .filter((slot) => slot.startsWith('detail-'))
      .sort((a, b) => Number(a.slice('detail-'.length)) - Number(b.slice('detail-'.length)));
  }

  function newEditEntry(file) {
    return { kind: 'new', file, previewUrl: URL.createObjectURL(file) };
  }

  function buildEditDraft(item) {
    return {
      front: { kind: 'existing', url: item.images.front },
      back: item.images.back ? { kind: 'existing', url: item.images.back } : null,
      details: detailSlotsOf(item).map((slot) => ({ kind: 'existing', slot, url: item.images[slot] })),
    };
  }

  function openEditModal(item) {
    if (wardrobeLocked()) return;
    clearEditDraft();
    state.importMode = 'edit';
    state.editingWardrobeId = item.id;
    state.editDraft = buildEditDraft(item);
    state.editReplaceTarget = undefined;
    $('import-form').reset();
    importPreviews.textContent = '';
    fillImportGroups();
    const group = groupOf(item.subcategory);
    if (group) {
      importGroup.value = group.id;
      fillImportSubcategories();
    }
    if (subcategoryOf(item.subcategory)) importSubcategory.value = item.subcategory;
    $('import-brand').value = item.brand ?? '';
    $('import-model').value = item.model ?? '';
    $('import-color').value = item.color ?? '';
    $('import-link').value = item.link ?? '';
    $('import-notes').value = item.notes ?? '';
    $('import-modal-title').textContent = '编辑衣服';
    $('import-submit').textContent = '保存修改';
    $('import-create-images').hidden = true;
    editImages.hidden = false;
    clearImportError();
    renderEditImages();
    importModal.hidden = false;
  }

  function editDraftSource(entry) {
    return entry.kind === 'new' ? entry.previewUrl : entry.url;
  }

  function editImageFileError(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return '只支持 JPEG、PNG、WebP 图片';
    if (file.size > 10 * 1024 * 1024) return '单张图片不能超过 10MB';
    return '';
  }

  function createEditTile(entry, caption, options = {}) {
    const tile = el('div', 'edit-image-tile');
    const thumb = el('div', 'edit-image-thumb');
    const img = el('img');
    img.src = editDraftSource(entry);
    img.alt = caption;
    img.loading = 'lazy';
    img.addEventListener('click', () => openLightbox(img.src));
    thumb.append(img);
    if (entry.kind === 'new') thumb.append(el('span', 'edit-image-badge', '新图'));
    const buttons = el('div', 'edit-image-buttons');
    if (options.onReplace) {
      const replace = el('button', 'ghost', '替换');
      replace.type = 'button';
      replace.disabled = wardrobeLocked();
      replace.addEventListener('click', options.onReplace);
      buttons.append(replace);
    }
    if (options.onRemove) {
      const remove = el('button', 'ghost danger', '移除');
      remove.type = 'button';
      remove.disabled = wardrobeLocked();
      remove.addEventListener('click', options.onRemove);
      buttons.append(remove);
    }
    tile.append(thumb, el('div', 'edit-image-caption', caption), buttons);
    return tile;
  }

  function requestEditReplace(target) {
    if (wardrobeLocked()) return;
    state.editReplaceTarget = target;
    const input = $('edit-replace-input');
    input.value = '';
    input.click();
  }

  function removeEditEntry(entry) {
    const draft = state.editDraft;
    if (!draft) return;
    if (draft.back === entry) {
      revokeEditEntry(entry);
      draft.back = null;
    } else {
      const index = draft.details.indexOf(entry);
      if (index < 0) return;
      const [removed] = draft.details.splice(index, 1);
      revokeEditEntry(removed);
    }
    clearImportError();
    renderEditImages();
  }

  function renderEditImages() {
    const draft = state.editDraft;
    const frontRow = $('edit-front-row');
    const backRow = $('edit-back-row');
    const detailsRow = $('edit-details-row');
    frontRow.textContent = '';
    backRow.textContent = '';
    detailsRow.textContent = '';
    if (!draft) return;
    const locked = wardrobeLocked();
    frontRow.append(
      createEditTile(draft.front, '正面图', {
        onReplace: () => requestEditReplace({ scope: 'front' }),
      }),
    );
    if (draft.back) {
      backRow.append(
        createEditTile(draft.back, '背面图', {
          onReplace: () => requestEditReplace({ scope: 'back' }),
          onRemove: () => removeEditEntry(draft.back),
        }),
      );
    } else {
      const empty = el('div', 'edit-image-empty');
      empty.append(el('span', null, '没有背面图'));
      const add = el('button', 'ghost small', '+ 添加背面图');
      add.type = 'button';
      add.disabled = locked;
      add.addEventListener('click', () => requestEditReplace({ scope: 'back' }));
      empty.append(add);
      backRow.append(empty);
    }
    draft.details.forEach((entry, index) => {
      detailsRow.append(
        createEditTile(entry, `细节 ${index + 1}`, {
          onReplace: () => requestEditReplace({ scope: 'detail', entry }),
          onRemove: () => removeEditEntry(entry),
        }),
      );
    });
    const count = draft.details.length;
    $('edit-details-title').textContent = `细节图（可选，${count}/4）`;
    const addDetail = $('edit-add-detail');
    addDetail.disabled = locked || count >= 4;
    addDetail.textContent = count >= 4 ? '细节图已满（4/4）' : `+ 添加细节图（${count}/4）`;
  }

  /**
   * 纯函数：把编辑草稿转成后端需要的图片槽位变更。
   * 未改动的槽位不出现；新细节图优先填回被移除旧细节空出的槽位，再占用空闲的 detail-1..4。
   */
  function planImageChanges(item, draft) {
    const changes = {};
    if (draft.front.kind === 'new') changes.front = draft.front.file;
    if (draft.back === null) {
      if (item.images.back) changes.back = null;
    } else if (draft.back.kind === 'new') {
      changes.back = draft.back.file;
    }

    const existingSlots = detailSlotsOf(item);
    const existingSet = new Set(existingSlots);
    const finalSlots = new Set();
    const added = [];
    for (const entry of draft.details) {
      if (entry.kind === 'existing') {
        if (existingSet.has(entry.slot)) finalSlots.add(entry.slot);
      } else if (entry.kind === 'new') {
        if (entry.originSlot && existingSet.has(entry.originSlot)) {
          finalSlots.add(entry.originSlot);
          changes[entry.originSlot] = entry.file;
        } else {
          added.push(entry);
        }
      }
    }
    for (const entry of added) {
      let slot = existingSlots.find((candidate) => !finalSlots.has(candidate));
      if (!slot) {
        for (let i = 1; i <= 4; i += 1) {
          const candidate = `detail-${i}`;
          if (!finalSlots.has(candidate) && !existingSet.has(candidate)) {
            slot = candidate;
            break;
          }
        }
      }
      if (!slot) throw new Error('细节图最多 4 张');
      finalSlots.add(slot);
      changes[slot] = entry.file;
    }
    for (const slot of existingSlots) {
      if (!finalSlots.has(slot)) changes[slot] = null;
    }
    if (finalSlots.size > 4) throw new Error('细节图最多 4 张');
    return changes;
  }

  function fillImportGroups() {
    importGroup.textContent = '';
    for (const group of state.taxonomy) {
      const option = document.createElement('option');
      option.value = group.id;
      option.textContent = group.name;
      importGroup.append(option);
    }
    fillImportSubcategories();
  }

  function fillImportSubcategories() {
    const group = state.taxonomy.find((item) => item.id === importGroup.value) ?? state.taxonomy[0];
    importSubcategory.textContent = '';
    for (const sub of group?.subcategories ?? []) {
      const option = document.createElement('option');
      option.value = sub.id;
      option.textContent = sub.name;
      importSubcategory.append(option);
    }
  }

  importGroup.addEventListener('change', fillImportSubcategories);

  $('wardrobe-import').addEventListener('click', () => {
    openCreateModal();
  });

  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => {
      const targetId = button.dataset.close;
      if (targetId === 'import-modal') closeImportModal();
      else $(targetId).hidden = true;
    });
  }

  for (const modal of document.querySelectorAll('.modal')) {
    // 只有按下和松开都在遮罩上才算“点遮罩关闭”；在输入框里拖选文字拖出卡片松手不关闭。
    let pressedOnBackdrop = false;
    modal.addEventListener('pointerdown', (event) => {
      pressedOnBackdrop = event.target === modal;
    });
    modal.addEventListener('click', (event) => {
      const fromBackdrop = pressedOnBackdrop;
      pressedOnBackdrop = false;
      if (!fromBackdrop || event.target !== modal) return;
      if (modal === importModal) closeImportModal();
      else modal.hidden = true;
    });
  }

  /** 读取文件并缩到指定长边的 JPEG data URL，控制请求体大小。 */
  function readImageForUpload(file, maxEdge = 1600) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('图片格式无法识别'));
        img.onload = () => {
          const scale = Math.min(1, maxEdge / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  function renderImportPreviews(files) {
    importPreviews.textContent = '';
    for (const [label, file] of files) {
      const box = el('div', 'preview-box');
      const img = el('img');
      img.src = URL.createObjectURL(file);
      img.alt = label;
      img.onload = () => URL.revokeObjectURL(img.src);
      box.append(img, el('span', 'muted', label));
      importPreviews.append(box);
    }
  }

  async function submitWardrobeEdit(submit) {
    const id = state.editingWardrobeId;
    const draft = state.editDraft;
    const item = state.wardrobe.find((entry) => entry.id === id);
    if (!id || !draft || !item) {
      showImportError('要编辑的衣服不存在，可能已被删除');
      return;
    }
    submit.disabled = true;
    submit.textContent = '保存中…';
    try {
      const changes = planImageChanges(item, draft);
      const images = {};
      for (const [slot, value] of Object.entries(changes)) {
        images[slot] = value === null ? null : await readImageForUpload(value);
      }
      const body = {
        subcategory: importSubcategory.value,
        brand: $('import-brand').value,
        model: $('import-model').value,
        color: $('import-color').value,
        link: $('import-link').value,
        notes: $('import-notes').value,
      };
      if (Object.keys(images).length > 0) body.images = images;
      const response = await apiFetch(`/api/wardrobe/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
      const updated = data.item;
      const index = state.wardrobe.findIndex((entry) => entry.id === id);
      if (index >= 0) state.wardrobe[index] = updated;
      // 已选中的衣服改成连衣裙时，清掉其它冲突选择，只保留它。
      if (updated.category === 'dresses' && state.wardrobeIds.has(id)) {
        for (const other of [...state.wardrobeIds]) {
          if (other !== id) state.wardrobeIds.delete(other);
        }
        state.garmentIds.clear();
        state.upload = undefined;
        renderUpload();
      }
      syncColorOptions();
      const keepDetail = state.detailId === id && !detailModal.hidden;
      closeImportModal();
      if (keepDetail) openDetail(id);
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    } catch (error) {
      showImportError(error instanceof Error ? error.message : String(error));
    } finally {
      submit.disabled = false;
      submit.textContent = state.importMode === 'edit' ? '保存修改' : '保存到衣柜';
    }
  }

  $('import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearImportError();
    if (state.importMode === 'edit') {
      await submitWardrobeEdit($('import-submit'));
      return;
    }
    const front = $('import-front').files[0];
    const back = $('import-back').files[0];
    const details = [...$('import-details').files].slice(0, 4);
    if (!front) {
      showImportError('必须上传正面图');
      return;
    }
    const submit = $('import-submit');
    submit.disabled = true;
    submit.textContent = '保存中…';
    try {
      // 正面必转；背面和细节有才转。
      const frontUrl = await readImageForUpload(front);
      const backUrl = back ? await readImageForUpload(back) : undefined;
      const detailUrls = [];
      for (const file of details) detailUrls.push(await readImageForUpload(file));
      const response = await apiFetch('/api/wardrobe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subcategory: importSubcategory.value,
          brand: $('import-brand').value,
          model: $('import-model').value,
          color: $('import-color').value,
          link: $('import-link').value,
          notes: $('import-notes').value,
          images: { front: frontUrl, ...(backUrl ? { back: backUrl } : {}), details: detailUrls },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
      state.wardrobe.unshift(data.item);
      syncColorOptions();
      // 新条目直接选中；若已有连衣裙冲突则先清空。
      if (data.item.category === 'dresses' || hasDress()) {
        state.garmentIds.clear();
        state.wardrobeIds.clear();
        state.upload = undefined;
      }
      state.wardrobeIds.add(data.item.id);
      importModal.hidden = true;
      $('import-form').reset();
      importPreviews.textContent = '';
      fillImportGroups();
      renderGarments();
      renderWardrobe();
      renderUpload();
      renderCombo();
      updateStart();
    } catch (error) {
      showImportError(error instanceof Error ? error.message : String(error));
    } finally {
      submit.disabled = false;
      submit.textContent = state.importMode === 'edit' ? '保存修改' : '保存到衣柜';
    }
  });

  for (const id of ['import-front', 'import-back', 'import-details']) {
    $(id).addEventListener('change', () => {
      const front = $('import-front').files[0];
      const back = $('import-back').files[0];
      const details = [...$('import-details').files].slice(0, 4);
      const files = [];
      if (front) files.push(['正面', front]);
      if (back) files.push(['背面', back]);
      details.forEach((file, index) => files.push([`细节 ${index + 1}`, file]));
      renderImportPreviews(files);
    });
  }

  $('edit-replace-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    const target = state.editReplaceTarget;
    state.editReplaceTarget = undefined;
    if (!file || !target || !state.editDraft || state.importMode !== 'edit') return;
    const message = editImageFileError(file);
    if (message) {
      showImportError(message);
      return;
    }
    const draft = state.editDraft;
    if (target.scope === 'front') {
      revokeEditEntry(draft.front);
      draft.front = newEditEntry(file);
    } else if (target.scope === 'back') {
      revokeEditEntry(draft.back);
      draft.back = newEditEntry(file);
    } else if (target.scope === 'detail') {
      const index = draft.details.indexOf(target.entry);
      if (index < 0) return;
      const old = draft.details[index];
      const next = newEditEntry(file);
      // 替换旧细节图时保留原槽位，新图提交到同一个槽位。
      const originSlot = old.kind === 'existing' ? old.slot : old.originSlot;
      if (originSlot) next.originSlot = originSlot;
      revokeEditEntry(old);
      draft.details[index] = next;
    }
    clearImportError();
    renderEditImages();
  });

  $('edit-add-detail').addEventListener('click', () => {
    if (wardrobeLocked()) return;
    if (!state.editDraft || state.editDraft.details.length >= 4) return;
    const input = $('edit-detail-input');
    input.value = '';
    input.click();
  });

  $('edit-detail-input').addEventListener('change', (event) => {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    if (!state.editDraft || state.importMode !== 'edit' || files.length === 0) return;
    const remaining = 4 - state.editDraft.details.length;
    if (remaining <= 0) {
      showImportError('细节图最多 4 张');
      return;
    }
    const accepted = [];
    let message = '';
    for (const file of files) {
      const fileError = editImageFileError(file);
      if (fileError) {
        message = fileError;
        continue;
      }
      if (accepted.length >= remaining) {
        message = '细节图最多 4 张，超出的图片没有添加';
        continue;
      }
      accepted.push(file);
    }
    for (const file of accepted) state.editDraft.details.push(newEditEntry(file));
    if (message) showImportError(message);
    else clearImportError();
    renderEditImages();
  });

  // ---------- 导入模特 ----------

  const modelImportModal = $('model-import-modal');
  const modelImportError = $('model-import-error');
  const modelPhotoInput = $('model-photo');
  const modelImportPreview = $('model-import-preview');
  const preservePromptInput = $('model-preserve-prompt');

  for (const chip of document.querySelectorAll('[data-preserve]')) {
    chip.addEventListener('click', () => {
      const phrase = chip.dataset.preserve;
      if (!phrase || !preservePromptInput) return;
      const current = preservePromptInput.value.trim();
      if (current.includes(phrase)) return;
      preservePromptInput.value = `${current ? `${current}、` : ''}${phrase}`.slice(0, 200);
      preservePromptInput.focus();
    });
  }

  modelPhotoInput.addEventListener('change', () => {
    modelImportPreview.textContent = '';
    const file = modelPhotoInput.files[0];
    if (!file) {
      modelImportPreview.hidden = true;
      return;
    }
    const img = el('img');
    img.src = URL.createObjectURL(file);
    img.alt = '全身照预览';
    img.onload = () => URL.revokeObjectURL(img.src);
    modelImportPreview.append(img, el('span', 'muted', file.name));
    modelImportPreview.hidden = false;
  });

  $('model-import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    modelImportError.hidden = true;
    const name = $('model-name').value.trim();
    const file = modelPhotoInput.files[0];
    if (!name) {
      modelImportError.textContent = '请填写模特名字';
      modelImportError.hidden = false;
      return;
    }
    if (!file) {
      modelImportError.textContent = '请选择一张全身照';
      modelImportError.hidden = false;
      return;
    }
    const submit = $('model-import-submit');
    submit.disabled = true;
    submit.textContent = '保存中…';
    try {
      const studio = $('model-studio').checked;
      const preservePrompt = preservePromptInput ? preservePromptInput.value.trim() : '';
      // 模特原图保留到 2048 长边，生成姿势时细节更多；服务端还会再规范化一次。
      const dataUrl = await readImageForUpload(file, 2048);
      const response = await apiFetch('/api/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, dataUrl, studio, preservePrompt }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
      state.models.push(data.model);
      state.poseByModel[data.model.id] = data.model.sourcePoseId;
      modelImportModal.hidden = true;
      $('model-import-form').reset();
      modelImportPreview.textContent = '';
      modelImportPreview.hidden = true;
      syncStudioOption();
      selectModel(data.model);
      if (data.model.style === 'studio') {
        openPoseModal({ selectAll: true, autoStart: true });
      }
    } catch (error) {
      modelImportError.textContent = error instanceof Error ? error.message : String(error);
      modelImportError.hidden = false;
    } finally {
      submit.disabled = false;
      submit.textContent = '保存到我的模特';
    }
  });

  // ---------- 生成姿势 ----------

  const poseModal = $('pose-modal');
  const presetList = $('preset-list');
  const poseError = $('pose-error');

  function presetGenerated(model, presetId) {
    return model.poses.some((pose) => pose.presetId === presetId);
  }

  function presetStatusText(model, presetId) {
    if (presetGenerated(model, presetId)) return '已生成';
    const status = state.poseStatus[presetId];
    if (status === 'running') return '生成中…';
    if (status === 'waiting') return '等待';
    if (status === 'failed') return '失败，可重试';
    return '';
  }

  function updatePoseFooter() {
    const model = currentModel();
    const relay = state.relay;
    const unit = relay?.unitCostCny ?? 0;
    if (!model) return;
    const selected = modelPresets(model).filter((preset) => state.poseSelection.has(preset.id) && !presetGenerated(model, preset.id));
    const available = modelPresets(model).filter((preset) => !presetGenerated(model, preset.id));
    const cost = selected.length * unit;
    if (state.generatingPose) {
      $('pose-cost').textContent = `正在生成 ${selected.length} 张 · 每张预估 ${money(unit)}`;
    } else if (available.length === 0) {
      $('pose-cost').textContent = '这个模特的姿势预设都已生成；想换一版可先删掉旧姿势。';
    } else if (selected.length === 0) {
      $('pose-cost').textContent = `每张预估 ${money(unit)}`;
    } else {
      $('pose-cost').textContent = `已选 ${selected.length} 张 · 预计 ${money(cost)}`;
    }
    const button = $('pose-generate');
    button.disabled = state.generatingPose || selected.length === 0;
    const hasFailed = selected.some((preset) => state.poseStatus[preset.id] === 'failed');
    button.textContent = state.generatingPose
      ? '生成中…'
      : selected.length > 0
        ? `${hasFailed ? '重试失败' : '开始生成'}（${selected.length} 张）`
        : '开始生成';
    $('pose-close').disabled = state.generatingPose;
  }

  function renderPresetList() {
    const model = currentModel();
    presetList.textContent = '';
    if (!model) return;
    for (const preset of modelPresets(model)) {
      const generated = presetGenerated(model, preset.id);
      const status = state.poseStatus[preset.id];
      const row = el('label', 'preset-row');
      row.classList.toggle('generated', generated);
      row.classList.toggle('running', status === 'running');
      row.classList.toggle('failed', status === 'failed');
      row.classList.toggle('checked', state.poseSelection.has(preset.id) && !generated);

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = !generated && state.poseSelection.has(preset.id);
      checkbox.disabled = generated || state.generatingPose;
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) state.poseSelection.add(preset.id);
        else state.poseSelection.delete(preset.id);
        delete state.poseErrors[preset.id];
        if (state.poseStatus[preset.id] === 'failed') delete state.poseStatus[preset.id];
        renderPresetList();
        updatePoseFooter();
      });

      const text = el('div', 'preset-text');
      text.append(el('div', 'preset-name', preset.name), el('div', 'preset-note', preset.note));
      const badgeText = presetStatusText(model, preset.id);
      const badge = el('span', 'preset-status', badgeText);
      if (status === 'failed' && state.poseErrors[preset.id]) badge.title = state.poseErrors[preset.id];

      row.append(checkbox, text, badge);
      presetList.append(row);
    }
  }

  function openPoseModal(options = {}) {
    const model = currentModel();
    if (!model || model.builtin) return;
    const { selectAll = false, autoStart = false } = options;
    if (!state.generatingPose) {
      state.poseSelection.clear();
      state.poseStatus = {};
      state.poseErrors = {};
    }
    if (selectAll && !state.generatingPose) {
      for (const preset of modelPresets(model)) {
        if (!presetGenerated(model, preset.id)) state.poseSelection.add(preset.id);
      }
    }
    poseError.hidden = true;
    poseError.textContent = '';
    const freshStudio = model.style === 'studio' && model.poses.length === 0;
    $('pose-modal-title').textContent = `${model.name} · ${freshStudio ? '生成棚拍套图' : '生成新姿势'}`;
    const baseHint = model.style === 'studio'
      ? '每张都从上传原图单独生成：保持脸、发型、肤色和体型，换成纯白棚拍背景、纯白圆领 T 恤、深色直筒长裤和白鞋，再切换站姿；原图只作参考，不会出现在姿势里。通用编辑模型不能保证完全像本人，生成后请先看效果再使用。'
      : '每张都从原始全身照单独生成，保持脸、体型、衣服和背景不变，只改站姿。通用编辑模型不能保证完全像本人，生成后请先看效果再使用。';
    $('pose-modal-hint').textContent = model.preservePrompt
      ? `${baseHint} 保真关键词：${model.preservePrompt}`
      : baseHint;
    renderPresetList();
    updatePoseFooter();
    poseModal.hidden = false;
    if (autoStart) void generateSelectedPoses();
  }

  $('pose-open').addEventListener('click', () => {
    openPoseModal();
  });

  async function generateSelectedPoses() {
    const model = currentModel();
    if (!model || model.builtin || state.generatingPose) return;
    const ids = modelPresets(model)
      .map((preset) => preset.id)
      .filter((id) => state.poseSelection.has(id) && !presetGenerated(model, id));
    if (ids.length === 0) return;

    state.generatingPose = true;
    poseError.hidden = true;
    poseError.textContent = '';
    for (const id of ids) {
      state.poseStatus[id] = 'waiting';
      delete state.poseErrors[id];
    }
    renderPresetList();
    updatePoseFooter();

    for (const presetId of ids) {
      if (state.poseSelection.has(presetId) === false) continue;
      state.poseStatus[presetId] = 'running';
      renderPresetList();
      updatePoseFooter();
      let stop = false;
      try {
        const response = await apiFetch(`/api/models/${encodeURIComponent(model.id)}/poses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ presetId }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const error = new Error(data.error || `生成失败 HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        model.poses.push(data.pose);
        if (typeof data.sourcePoseId === 'string') model.sourcePoseId = data.sourcePoseId;
        state.poseByModel[model.id] = data.pose.id;
        state.poseSelection.delete(presetId);
        delete state.poseStatus[presetId];
        delete state.poseErrors[presetId];
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        renderModels();
        renderPoses();
        renderCombo();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state.poseStatus[presetId] = 'failed';
        state.poseErrors[presetId] = message;
        poseError.textContent = message;
        poseError.hidden = false;
        // 状态冲突（如该姿势已生成）时继续发只会重复失败；其余失败继续尝试下一张。
        stop = error && error.status === 409;
      }
      renderPresetList();
      updatePoseFooter();
      if (stop) {
        for (const id of ids) {
          if (state.poseStatus[id] === 'waiting') delete state.poseStatus[id];
        }
        break;
      }
    }

    state.generatingPose = false;
    renderPresetList();
    updatePoseFooter();
    renderModels();
    renderPoses();
    renderCombo();
    updateStart();
  }

  $('pose-generate').addEventListener('click', () => {
    void generateSelectedPoses();
  });

  // ---------- 详情与删除 ----------

  const detailModal = $('detail-modal');
  const detailBody = $('detail-body');
  const detailError = $('detail-error');

  function openDetail(id) {
    const item = state.wardrobe.find((entry) => entry.id === id);
    if (!item) return;
    state.detailId = id;
    detailError.hidden = true;
    $('detail-title').textContent = item.name;
    detailBody.textContent = '';

    const gallery = el('div', 'detail-gallery');
    for (const [slot, url] of Object.entries(item.images)) {
      const label = slot === 'front' ? '正面' : slot === 'back' ? '背面' : `细节 ${slot.replace('detail-', '')}`;
      const box = el('div', 'preview-box');
      const img = el('img');
      img.src = url;
      img.alt = label;
      img.addEventListener('click', () => openLightbox(url));
      box.append(img, el('span', 'muted', label));
      gallery.append(box);
    }
    detailBody.append(gallery);

    const rows = [
      ['品类', `${groupOf(item.subcategory)?.name ?? ''} · ${item.subcategoryName ?? ''}`],
      ['品牌', item.brand],
      ['型号', item.model],
      ['颜色', item.color],
      ['备注', item.notes],
    ];
    for (const [label, value] of rows) {
      if (!value) continue;
      const row = el('div', 'detail-row');
      row.append(el('span', 'muted', label), el('span', null, value));
      detailBody.append(row);
    }
    if (item.link) {
      const row = el('div', 'detail-row');
      const link = el('a', null, item.link);
      link.href = item.link;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(el('span', 'muted', '链接'), link);
      detailBody.append(row);
    }
    detailModal.hidden = false;
  }

  $('detail-edit').addEventListener('click', () => {
    if (wardrobeLocked()) return;
    const item = state.wardrobe.find((entry) => entry.id === state.detailId);
    if (!item) return;
    openEditModal(item);
  });

  $('detail-delete').addEventListener('click', async () => {
    const id = state.detailId;
    if (!id || wardrobeLocked()) return;
    if (!window.confirm('确定从衣柜删除这件衣服？图片也会一起删除。')) return;
    const deleteBtn = $('detail-delete');
    const editBtn = $('detail-edit');
    detailError.hidden = true;
    state.wardrobeMutating = true;
    deleteBtn.disabled = true;
    editBtn.disabled = true;
    renderWardrobe();
    updateStart();
    try {
      const response = await apiFetch(`/api/wardrobe/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `删除失败 HTTP ${response.status}`);
      removeWardrobeItemsLocally([id]);
    } catch (error) {
      detailError.textContent = error instanceof Error ? error.message : String(error);
      detailError.hidden = false;
    } finally {
      state.wardrobeMutating = false;
      deleteBtn.disabled = false;
      editBtn.disabled = false;
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    }
  });

  // ---------- 提交试衣 ----------

  let timer;

  function startProgress() {
    const startedAt = Date.now();
    progressEl.hidden = false;
    progressText.textContent = '正在提交…';
    const tick = () => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      progressText.textContent = `正在生成，已等待 ${seconds} 秒`;
    };
    tick();
    timer = setInterval(tick, 1000);
  }

  function stopProgress() {
    clearInterval(timer);
    progressEl.hidden = true;
  }

  startBtn.addEventListener('click', async () => {
    if (state.busy) return;
    clearError();
    state.busy = true;
    updateStart();
    renderWardrobe();
    resultEl.hidden = true;
    startProgress();

    const pose = selectedPose();
    const payload = {
      personId: state.personId,
      poseId: pose?.id,
      garmentIds: [...state.garmentIds],
      wardrobeIds: [...state.wardrobeIds],
      ...(state.upload
        ? { upload: { dataUrl: state.upload.dataUrl, filename: state.upload.filename, subcategory: state.upload.subcategory } }
        : {}),
    };

    try {
      const response = await apiFetch('/api/tryon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || `请求失败 HTTP ${response.status}`);
      }
      showResult(data);
      await refreshHistory();
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      stopProgress();
      state.busy = false;
      updateStart();
      renderWardrobe();
    }
  });

  function showResult(data) {
    const record = data.record;
    if (data.resultUrl) {
      resultImg.src = data.resultUrl;
      resultLink.href = data.resultUrl;
      resultDownload.href = data.downloadUrl ?? `${data.resultUrl}?download=1`;
      resultDownload.hidden = false;
      resultEl.hidden = false;
    } else {
      resultDownload.hidden = true;
      resultDownload.removeAttribute('href');
      resultEl.hidden = true;
    }
    resultMeta.textContent = '';
    if (record.status === 'succeeded') {
      resultMeta.append(el('div', null, `成功 · ${(record.durationMs / 1000).toFixed(1)} 秒 · 预估 ${money(record.estimatedCostCny)}`));
      resultMeta.append(el('div', null, '运行目录：'));
      resultMeta.append(el('code', null, `runs/${record.runId}/`));
    } else {
      resultMeta.append(el('div', null, `失败：${record.error || '未知错误'}`));
    }
    if (data.budget) {
      state.budget = data.budget;
      renderHeader();
    }
  }

  resultImg.addEventListener('click', () => {
    if (resultImg.src) openLightbox(resultImg.src);
  });

  // ---------- 历史结果 ----------

  function renderHistory(items) {
    historyEl.textContent = '';
    if (!items || items.length === 0) {
      historyEl.append(el('p', 'history-empty', '还没有记录。跑一次试衣后会出现在这里。'));
      return;
    }
    for (const item of items) {
      const card = el('div', 'history-item');
      if (item.resultUrl) {
        const img = el('img');
        img.src = item.resultUrl;
        img.alt = item.caseId;
        img.loading = 'lazy';
        img.addEventListener('click', () => openLightbox(item.resultUrl));
        card.append(img);
      }
      const meta = el('div', 'history-meta');
      const status = el('span', item.status === 'succeeded' ? 'ok' : 'fail', item.status === 'succeeded' ? '成功' : '失败');
      meta.append(el('div', null, item.caseId), status);
      meta.append(el('div', null, ` ${(item.durationMs / 1000).toFixed(1)}s · ${money(item.estimatedCostCny)}`));
      if (item.resultUrl) {
        const download = el('a', 'history-download', '下载原图');
        download.href = item.downloadUrl ?? `${item.resultUrl}?download=1`;
        download.setAttribute('download', '');
        download.title = '下载完整分辨率的原图';
        meta.append(download);
      }
      card.append(meta);
      historyEl.append(card);
    }
  }

  async function refreshHistory() {
    try {
      const response = await apiFetch('/api/bootstrap');
      if (!response.ok) return;
      const data = await response.json();
      state.budget = data.budget;
      renderHeader();
      renderHistory(data.history);
    } catch {
      // 历史刷新失败不影响本次结果展示。
    }
  }

  // ---------- 中转模型设置 ----------

  const relaySettingsModal = $('relay-settings-modal');
  const relaySettingsForm = $('relay-settings-form');
  const relaySettingsError = $('relay-settings-error');
  const relaySettingsHintLocal = $('relay-settings-hint').innerHTML;
  /** AI 模型列表草稿与打开弹窗时的服务端快照（用于判断是否要提交 models）；条目为 { model, protocol }。 */
  let relaySettingsModels = [];
  let relaySettingsModelsOriginal = [];
  /** 与服务端 settings.ts 保持一致（客户端先校验，服务端仍是最终权威）。 */
  const RELAY_MODEL_MAX_LENGTH = 100;
  const RELAY_MODELS_MAX_COUNT = 20;

  function relayProtocolLabel(protocol) {
    return protocol === 'gemini' ? 'Gemini' : '媒体';
  }

  /** 兼容旧服务端/旧缓存返回的字符串条目：按模型名推断协议。 */
  function normalizeRelayModelEntry(item) {
    if (typeof item === 'string') {
      return { model: item, protocol: /banana/i.test(item) ? 'gemini' : 'media' };
    }
    if (item && typeof item === 'object' && typeof item.model === 'string') {
      const protocol = item.protocol === 'media' || item.protocol === 'gemini'
        ? item.protocol
        : (/banana/i.test(item.model) ? 'gemini' : 'media');
      return { model: item.model, protocol };
    }
    return null;
  }

  function cloneRelayModelEntries(entries) {
    return entries.map((entry) => ({ model: entry.model, protocol: entry.protocol }));
  }

  function relayModelsChanged() {
    if (relaySettingsModels.length !== relaySettingsModelsOriginal.length) return true;
    return relaySettingsModels.some((entry, index) => {
      const original = relaySettingsModelsOriginal[index];
      return !original || entry.model !== original.model || entry.protocol !== original.protocol;
    });
  }

  function selectedRelayModelEntry() {
    const chosen = $('relay-settings-model').value;
    return relaySettingsModels.find((entry) => entry.model === chosen);
  }

  function syncProtocolSelectToSelectedModel() {
    const entry = selectedRelayModelEntry();
    if (entry) $('relay-settings-protocol').value = entry.protocol;
  }

  /** 重建模型下拉与 AI 模型 chip 列表；options.syncProtocol 为 true 时把接口协议下拉同步为所选条目的协议。 */
  function renderRelayModelEditor(selected, options = {}) {
    const select = $('relay-settings-model');
    const chosen = selected ?? select.value;
    select.textContent = '';
    for (const entry of relaySettingsModels) {
      const option = document.createElement('option');
      option.value = entry.model;
      option.textContent = `${entry.model} · ${relayProtocolLabel(entry.protocol)}`;
      select.append(option);
    }
    if (chosen && relaySettingsModels.some((entry) => entry.model === chosen)) select.value = chosen;
    else if (relaySettingsModels.length > 0) select.value = relaySettingsModels[0].model;
    if (options.syncProtocol) syncProtocolSelectToSelectedModel();

    const chips = $('relay-settings-models');
    chips.textContent = '';
    for (const entry of relaySettingsModels) {
      const chip = el('span', 'relay-model-chip');
      chip.append(el('span', 'relay-model-name', entry.model));
      const protocolBtn = el('button', 'relay-model-protocol', relayProtocolLabel(entry.protocol));
      protocolBtn.type = 'button';
      protocolBtn.classList.toggle('gemini', entry.protocol === 'gemini');
      protocolBtn.title = '点击切换接口协议（中转媒体接口 / Gemini 接口）';
      protocolBtn.setAttribute('aria-label', `切换模型 ${entry.model} 的接口协议，当前${relayProtocolLabel(entry.protocol)}`);
      protocolBtn.addEventListener('click', () => {
        const nextProtocol = entry.protocol === 'gemini' ? 'media' : 'gemini';
        const model = entry.model;
        relaySettingsModels = relaySettingsModels.map((item) =>
          item.model === model ? { ...item, protocol: nextProtocol } : item);
        showRelaySettingsError('');
        const wasSelected = select.value === model;
        renderRelayModelEditor(select.value);
        if (wasSelected) {
          $('relay-settings-protocol').value = nextProtocol;
          updateRelayProtocolHint();
        }
      });
      chip.append(protocolBtn);
      const remove = el('button', 'relay-model-remove', '×');
      remove.type = 'button';
      remove.setAttribute('aria-label', `移除模型 ${entry.model}`);
      remove.addEventListener('click', () => {
        if (relaySettingsModels.length <= 1) {
          showRelaySettingsError('至少保留一个可选模型');
          return;
        }
        const wasSelected = select.value === entry.model;
        relaySettingsModels = relaySettingsModels.filter((item) => item.model !== entry.model);
        showRelaySettingsError('');
        renderRelayModelEditor(wasSelected ? relaySettingsModels[0].model : select.value, {
          syncProtocol: wasSelected,
        });
      });
      chip.append(remove);
      chips.append(chip);
    }
    $('relay-settings-models-reset').hidden = !state.relay?.modelsOverride;
    updateRelayProtocolHint();
  }

  /** 当前模型与接口协议不匹配（banana 系列 + 中转媒体接口、或与列表标注不一致）时给出醒目提醒。 */
  function updateRelayProtocolHint() {
    const hint = $('relay-settings-protocol-hint');
    if (!hint) return;
    const protocol = $('relay-settings-protocol').value;
    const model = $('relay-settings-model').value;
    const entry = relaySettingsModels.find((item) => item.model === model);
    const isBanana = /banana/i.test(model);
    const mismatch = Boolean(entry && entry.protocol !== protocol);
    hint.classList.toggle('warning', mismatch || (isBanana && protocol === 'media'));
    if (mismatch) {
      const entryLabel = entry.protocol === 'gemini' ? 'Gemini 接口' : '中转媒体接口';
      const selectLabel = protocol === 'gemini' ? 'Gemini 接口' : '中转媒体接口';
      hint.textContent = `列表里 ${model} 标注为${entryLabel}，当前协议下拉为${selectLabel}；可点该模型的协议标签或重新选择模型同步。`;
    } else if (isBanana && protocol === 'media') {
      hint.textContent = `当前模型 ${model} 属于 banana 系列，中转媒体接口可能不支持，请确认是否应选择 Gemini generateContent 接口（可点该模型的协议标签切换）。`;
    } else if (isBanana) {
      hint.textContent = `当前模型 ${model} 将调用 /v1beta/models/${model}:generateContent（x-goog-api-key），不使用版本参数。普通用户选择该模型时也按列表条目的协议调用。`;
    } else {
      hint.textContent = '当前默认模型使用此协议；普通用户选择其他模型时按各模型条目自己的协议调用。banana 系列（如 banana-3）选 Gemini 接口；tt-image 等选默认的中转媒体接口。';
    }
  }

  function addRelaySettingsModel() {
    const input = $('relay-settings-model-add');
    const protocolSelect = $('relay-settings-model-add-protocol');
    const raw = input.value.trim();
    if (!raw) {
      showRelaySettingsError('请输入要添加的模型名');
      return;
    }
    if (/\s/.test(raw)) {
      showRelaySettingsError('模型名不能包含空白字符');
      return;
    }
    if (raw.length > RELAY_MODEL_MAX_LENGTH) {
      showRelaySettingsError(`模型名不能超过 ${RELAY_MODEL_MAX_LENGTH} 个字符`);
      return;
    }
    if (relaySettingsModels.some((entry) => entry.model === raw)) {
      showRelaySettingsError(`AI 模型列表里已有 ${raw}`);
      return;
    }
    if (relaySettingsModels.length >= RELAY_MODELS_MAX_COUNT) {
      showRelaySettingsError(`AI 模型列表最多 ${RELAY_MODELS_MAX_COUNT} 个模型`);
      return;
    }
    const protocol = protocolSelect.value === 'gemini' ? 'gemini' : 'media';
    relaySettingsModels = [...relaySettingsModels, { model: raw, protocol }];
    input.value = '';
    protocolSelect.value = 'media';
    showRelaySettingsError('');
    renderRelayModelEditor($('relay-settings-model').value);
  }

  function showRelaySettingsError(message) {
    relaySettingsError.textContent = message;
    relaySettingsError.hidden = !message;
  }

  function applyRelayPayload(relay) {
    if (!relay) return;
    state.relay = relay;
    renderHeader();
  }

  function syncRelaySettingsButtons() {
    const relay = state.relay;
    $('relay-settings-save').disabled = false;
    $('relay-settings-clear-key').disabled = !relay?.keyConfigured;
    $('relay-settings-reset').disabled = !relay?.overrideActive;
  }

  /** 切换 Key 输入框的明文 / 掩码；只影响正在输入的内容，已保存的 Key 仍只显示尾号。 */
  function setKeyVisible(visible) {
    const keyInput = $('relay-settings-key');
    const toggle = $('relay-settings-key-toggle');
    keyInput.type = visible ? 'text' : 'password';
    toggle.textContent = visible ? '隐藏' : '显示';
    toggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
    toggle.setAttribute('aria-label', visible ? '隐藏 API Key' : '显示 API Key');
  }

  function openRelaySettings() {
    const relay = state.relay;
    const keyInput = $('relay-settings-key');
    const hosted = state.hosted;
    if (hosted) {
      $('relay-settings-hint').textContent =
        '保存在服务器数据库，所有账号共享生效；保存后下一次试衣或生成姿势立即使用新配置。已保存的 Key 不回显明文。';
      $('relay-settings-reset').textContent = '恢复 .env 默认';
    } else {
      $('relay-settings-hint').innerHTML = relaySettingsHintLocal;
      $('relay-settings-reset').textContent = '恢复 .env 配置';
    }
    setKeyVisible(false);
    keyInput.value = '';
    keyInput.placeholder = relay?.keyConfigured ? '已配置，留空保持不变' : '未配置，填写中转 API Key';
    $('relay-settings-key-hint').textContent = relay?.keyConfigured
      ? `已配置${relay.keyHint ? `（${relay.keyHint}）` : ''}，留空保持不变。`
      : '未配置；填写后保存，下一次试衣立即生效。';
    $('relay-settings-base-url').value = relay?.baseUrl ?? '';
    $('relay-settings-protocol').value = relay?.protocol === 'gemini' ? 'gemini' : 'media';
    const rawChoices = Array.isArray(relay?.models) ? relay.models : [];
    const modelChoices = rawChoices.map(normalizeRelayModelEntry).filter(Boolean);
    if (relay?.model && !modelChoices.some((entry) => entry.model === relay.model)) {
      modelChoices.unshift({
        model: relay.model,
        protocol: relay.protocol === 'gemini' ? 'gemini' : 'media',
      });
    }
    relaySettingsModels = cloneRelayModelEntries(modelChoices);
    relaySettingsModelsOriginal = cloneRelayModelEntries(modelChoices);
    $('relay-settings-model-add').value = '';
    $('relay-settings-model-add-protocol').value = 'media';
    renderRelayModelEditor(relay?.model);
    $('relay-settings-version').value = relay?.versionOverride ? relay.version : 'auto';
    showRelaySettingsError('');
    syncRelaySettingsButtons();
    relaySettingsModal.hidden = false;
    keyInput.focus();
  }

  /** 提交设置修改；成功时用返回值刷新顶栏和按钮，失败在弹窗内提示。 */
  async function saveRelaySettings(method, body) {
    $('relay-settings-save').disabled = true;
    $('relay-settings-clear-key').disabled = true;
    $('relay-settings-reset').disabled = true;
    showRelaySettingsError('');
    try {
      const response = await apiFetch('/api/settings/relay', {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
      if (data.budget) state.budget = data.budget;
      applyRelayPayload(data.relay);
      return true;
    } catch (error) {
      showRelaySettingsError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      syncRelaySettingsButtons();
    }
  }

  $('relay-settings-open').addEventListener('click', openRelaySettings);
  $('relay-model-select').addEventListener('change', () => {
    void saveUserModel();
  });
  $('relay-settings-model').addEventListener('change', () => {
    syncProtocolSelectToSelectedModel();
    updateRelayProtocolHint();
  });
  $('relay-settings-protocol').addEventListener('change', () => {
    const protocol = $('relay-settings-protocol').value === 'gemini' ? 'gemini' : 'media';
    const model = $('relay-settings-model').value;
    if (model) {
      relaySettingsModels = relaySettingsModels.map((entry) =>
        entry.model === model ? { ...entry, protocol } : entry);
      renderRelayModelEditor(model);
    }
    updateRelayProtocolHint();
  });

  $('relay-settings-key-toggle').addEventListener('click', () => {
    setKeyVisible($('relay-settings-key').type === 'password');
  });

  $('relay-settings-model-add-btn').addEventListener('click', addRelaySettingsModel);

  $('relay-settings-model-add').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    addRelaySettingsModel();
  });

  $('relay-settings-models-reset').addEventListener('click', async () => {
    if (!window.confirm('把 AI 模型列表恢复为默认列表？其他中转设置保持不变。')) return;
    if (await saveRelaySettings('PUT', { models: [] })) openRelaySettings();
  });

  relaySettingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const apiKey = $('relay-settings-key').value.trim();
    const model = $('relay-settings-model').value;
    if (!model) {
      showRelaySettingsError('请先添加并选择一个模型');
      return;
    }
    const protocol = $('relay-settings-protocol').value === 'gemini' ? 'gemini' : 'media';
    const payload = {
      baseUrl: $('relay-settings-base-url').value.trim(),
      model,
      protocol,
      version: $('relay-settings-version').value,
    };
    // 只有改动过 AI 模型列表才提交 models，避免仅改其他字段时写入多余的覆盖。
    if (relayModelsChanged()) payload.models = relaySettingsModels;
    // Key 留空表示保持原值，不覆盖已保存的 Key。
    if (apiKey) payload.apiKey = apiKey;
    if (!(await saveRelaySettings('PUT', payload))) return;
    relaySettingsModal.hidden = true;
  });

  $('relay-settings-clear-key').addEventListener('click', async () => {
    const message = state.hosted
      ? '清除共享中转 API Key 后，服务器 .env 里的 Key 也不会再使用，所有账号的试衣和生成姿势都会被拒绝，直到重新填写。确定清除？'
      : '清除中转 API Key 后，.env 里的 Key 也不会再使用，试衣和生成姿势会被拒绝，直到重新填写。确定清除？';
    if (!window.confirm(message)) return;
    if (await saveRelaySettings('PUT', { clearApiKey: true })) openRelaySettings();
  });

  $('relay-settings-reset').addEventListener('click', async () => {
    const message = state.hosted
      ? '清除服务器保存的共享中转设置，恢复 .env 里的默认配置（所有账号生效）？'
      : '删除本机保存的中转设置，恢复 .env 里的配置？';
    if (!window.confirm(message)) return;
    if (await saveRelaySettings('DELETE')) openRelaySettings();
  });

  // ---------- 用户管理（管理员，仅托管模式） ----------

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
      if (user.id !== state.me?.id) {
        const toggleBtn = el('button', 'ghost small', user.disabled ? '启用' : '禁用');
        toggleBtn.type = 'button';
        toggleBtn.addEventListener('click', () => void adminToggleDisabled(user));
        actions.append(toggleBtn);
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

  $('admin-users-open').addEventListener('click', () => {
    showAdminError('');
    $('admin-temp-password').hidden = true;
    adminModal.hidden = false;
    void loadAdminUsers();
  });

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

  // ---------- 生图记录（管理员，仅托管模式） ----------

  const ADMIN_RUNS_PAGE_SIZE = 50;
  const adminRunsModal = $('admin-runs-modal');
  let adminRunsSeq = 0;
  let adminRunsTimer;

  function showAdminRunsError(message) {
    const node = $('admin-runs-error');
    node.textContent = message || '';
    node.hidden = !message;
  }

  function adminRunsStatusLabel(status) {
    if (status === 'succeeded') return '成功';
    if (status === 'reserved') return '进行中';
    return '失败';
  }

  function renderAdminRuns() {
    const list = $('admin-runs-list');
    list.textContent = '';
    const runs = state.adminRuns;
    $('admin-runs-summary').textContent = runs.length === 0
      ? '共 0 条匹配记录'
      : `共 ${state.adminRunsMatched} 条匹配记录 · 合计预估 ${money(state.adminRunsSpend)}（含失败/进行中）`;
    if (runs.length === 0) {
      list.append(el('p', 'hint', '没有匹配的生图记录。'));
      return;
    }
    for (const run of runs) {
      const row = el('div', 'admin-run');
      const thumb = el('div', 'admin-run-thumb');
      if (run.resultUrl) {
        const img = el('img');
        img.src = run.resultUrl;
        img.alt = run.summary || run.runId;
        img.loading = 'lazy';
        img.addEventListener('click', () => openLightbox(run.resultUrl));
        img.addEventListener('error', () => {
          img.remove();
          thumb.textContent = '无图';
        });
        thumb.append(img);
      } else {
        thumb.textContent = '无图';
      }

      const info = el('div', 'admin-run-info');
      const title = el('div', 'admin-run-title');
      const statusClass = run.status === 'succeeded' ? 'ok' : run.status === 'reserved' ? 'muted' : 'fail';
      title.append(
        el('strong', null, run.username),
        el('span', 'tag', run.kind === 'pose' ? '姿势' : '试衣'),
        el('span', statusClass, adminRunsStatusLabel(run.status)),
      );
      info.append(title);
      const modelLine = [run.model || '—', run.version].filter(Boolean).join(' · ');
      const meta = [
        formatDateTime(run.startedAt),
        modelLine,
        run.durationMs === undefined || run.durationMs === null ? null : `${(run.durationMs / 1000).toFixed(1)}s`,
        money(run.estimatedCostCny),
      ].filter(Boolean).join(' · ');
      info.append(el('div', 'muted', meta));
      info.append(el('div', 'muted', `任务 ${run.runId}`));
      if (run.summary) info.append(el('div', 'admin-run-summary', run.summary));
      if (run.error) info.append(el('div', 'fail admin-run-error', `失败：${run.error}`));

      const actions = el('div', 'admin-run-actions');
      if (run.resultUrl) {
        const viewBtn = el('button', 'ghost small', '查看大图');
        viewBtn.type = 'button';
        viewBtn.addEventListener('click', () => openLightbox(run.resultUrl));
        const download = el('a', 'admin-run-download', '下载原图');
        download.href = run.downloadUrl ?? `${run.resultUrl}?download=1`;
        download.setAttribute('download', '');
        actions.append(viewBtn, download);
      }
      row.append(thumb, info, actions);
      list.append(row);
    }
  }

  async function loadAdminRuns(append = false) {
    const seq = ++adminRunsSeq;
    const params = new URLSearchParams();
    const query = $('admin-runs-search').value.trim();
    if (query) params.set('q', query);
    const kind = $('admin-runs-kind').value;
    if (kind) params.set('kind', kind);
    const status = $('admin-runs-status').value;
    if (status) params.set('status', status);
    params.set('limit', String(ADMIN_RUNS_PAGE_SIZE));
    if (append) {
      const last = state.adminRuns[state.adminRuns.length - 1];
      if (last) {
        params.set('beforeStartedAt', last.startedAt);
        params.set('beforeRunId', last.runId);
      }
    }
    const more = $('admin-runs-more');
    more.disabled = true;
    showAdminRunsError('');
    try {
      const response = await apiFetch(`/api/admin/runs?${params.toString()}`);
      if (seq !== adminRunsSeq) return;
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `加载失败 HTTP ${response.status}`);
      if (adminRunsModal.hidden) return;
      const incoming = Array.isArray(data.runs) ? data.runs : [];
      const seen = new Set(append ? state.adminRuns.map((run) => run.runId) : []);
      const merged = append ? [...state.adminRuns] : [];
      for (const run of incoming) {
        if (seen.has(run.runId)) continue;
        seen.add(run.runId);
        merged.push(run);
      }
      state.adminRuns = merged;
      state.adminRunsMatched = Number(data.matched) || 0;
      state.adminRunsSpend = Number(data.spendCny) || 0;
      state.adminRunsHasMore = incoming.length >= ADMIN_RUNS_PAGE_SIZE && merged.length < state.adminRunsMatched;
      renderAdminRuns();
    } catch (error) {
      if (seq !== adminRunsSeq) return;
      showAdminRunsError(error instanceof Error ? error.message : String(error));
    } finally {
      if (seq === adminRunsSeq) {
        more.disabled = false;
        more.hidden = !state.adminRunsHasMore;
      }
    }
  }

  $('admin-runs-open').addEventListener('click', () => {
    state.adminRuns = [];
    state.adminRunsMatched = 0;
    state.adminRunsSpend = 0;
    state.adminRunsHasMore = false;
    showAdminRunsError('');
    renderAdminRuns();
    adminRunsModal.hidden = false;
    void loadAdminRuns(false);
  });

  $('admin-runs-search').addEventListener('input', () => {
    clearTimeout(adminRunsTimer);
    adminRunsTimer = setTimeout(() => {
      if (adminRunsModal.hidden) return;
      void loadAdminRuns(false);
    }, 250);
  });

  $('admin-runs-kind').addEventListener('change', () => {
    void loadAdminRuns(false);
  });

  $('admin-runs-status').addEventListener('change', () => {
    void loadAdminRuns(false);
  });

  $('admin-runs-more').addEventListener('click', () => {
    void loadAdminRuns(true);
  });

  // ---------- 启动 ----------

  // 颜色候选：默认颜色 + 当前衣柜里出现过的自定义颜色；删除/修改后重建，避免旧颜色残留。
  let baseColorOptions;
  function syncColorOptions() {
    const list = $('import-color-options');
    if (!list) return;
    if (!baseColorOptions) baseColorOptions = [...list.options].map((option) => option.value);
    const seen = new Set();
    list.textContent = '';
    const append = (value) => {
      const color = value?.trim();
      if (!color || seen.has(color)) return;
      seen.add(color);
      const option = document.createElement('option');
      option.value = color;
      list.append(option);
    };
    for (const value of baseColorOptions) append(value);
    for (const item of state.wardrobe) append(item.color);
  }

  async function boot() {
    try {
      const response = await apiFetch('/api/bootstrap');
      const data = await response.json().catch(() => ({}));
      // 401 已在 apiFetch 里切到登录页；403 待改密也已在 apiFetch 里切到改密页。
      if (response.status === 401 || data.code === 'password_change_required') return;
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      state.models = data.catalog.models ?? [];
      state.presets = data.catalog.presets ?? [];
      state.garments = data.catalog.garments;
      state.taxonomy = data.catalog.taxonomy;
      state.maxGarments = data.catalog.maxGarments ?? 3;
      state.wardrobe = data.wardrobe ?? [];
      state.relay = data.relay;
      state.budget = data.budget;
      if (data.me) state.me = data.me;
      applyHostedVisibility();
      hideAuthGate();

      syncColorOptions();
      fillSubcategorySelect($('upload-subcategory'));
      fillImportGroups();
      renderHeader();
      renderModels();
      renderPoses();
      renderGarments();
      renderWardrobeFilters();
      renderWardrobe();
      renderUpload();
      renderCombo();
      renderHistory(data.history);
      updateStart();
    } catch (error) {
      showError(`读取配置失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  boot();
})();
