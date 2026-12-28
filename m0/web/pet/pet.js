/*
 * 桌宠视图：个人令牌、来源搜索与加载更多、动作表生成、皮肤列表与预览。
 * 经典脚本命名空间（同 layer-plan.js）；由 app.js 传入共享 helper 与 state，返回 { enter, leave }。
 */
(function attachPetView(root) {
  'use strict';

  function create(deps) {
    const {
      $,
      el,
      apiFetch,
      setFormError,
      renderHeader,
      openLightbox,
      thumbUrl,
      moneyFine,
      costLabel,
      formatDateTime,
      state,
    } = deps;


    const PET_ACTION_LABELS = {
      idle: '待机',
      waving: '挥手',
      jumping: '跳跃',
      run_left: '向左跑',
      run_right: '向右跑',
      running: '忙碌',
      waiting: '等待',
      review: '张望',
      failed: '沮丧',
    };
    const PET_IDLE_STEP_MS = 360;

    const petState = {
      tokens: [],
      shots: [],
      selectedShot: undefined,
      skins: [],
      skinsLoaded: false,
      generating: false,
      sourcesQuery: '',
      sourcesOffset: 0,
      sourcesTotal: 0,
      sourcesHasMore: false,
      sourcesLoading: false,
      sourcesSeq: 0,
    };

    const petPlayers = new Set();
    let petPollTimer = 0;
    let petSourcesSearchTimer = 0;
    let active = false;

    /** 停表、停动画：切走「桌宠」视图时调用，避免隐藏页签里持续跑定时器。 */
    function stopPetViewWork() {
      if (petPollTimer) {
        window.clearTimeout(petPollTimer);
        petPollTimer = 0;
      }
      if (petSourcesSearchTimer) {
        window.clearTimeout(petSourcesSearchTimer);
        petSourcesSearchTimer = 0;
      }
      for (const player of [...petPlayers]) player.destroy();
      petPlayers.clear();
    }

    function petErrorMessage(error) {
      return error instanceof Error ? error.message : String(error);
    }

    function petActionLabel(name) {
      return PET_ACTION_LABELS[name] || name;
    }

    function petStatusLabel(status) {
      if (status === 'running') return '生成中…';
      if (status === 'failed') return '生成失败';
      if (status === 'succeeded') return '已完成';
      return status || '';
    }

    function schedulePetPoll() {
      if (petPollTimer) {
        window.clearTimeout(petPollTimer);
        petPollTimer = 0;
      }
      if (!active) return;
      if (!petState.skins.some((skin) => skin.status === 'running')) return;
      petPollTimer = window.setTimeout(async () => {
        petPollTimer = 0;
        if (!active) return;
        await loadPetSkins({ silent: true });
      }, 1500);
    }

    function syncPetGenerateButton() {
      const button = $('pet-generate');
      if (!button) return;
      button.disabled = petState.generating || !petState.selectedShot;
      button.textContent = petState.generating ? '提交中…' : '生成动作表';
      const unit = Number(state.relay?.unitCostCny);
      const costEl = $('pet-unit-cost');
      if (costEl) costEl.textContent = Number.isFinite(unit) && unit > 0 ? `约 ${moneyFine(unit)}` : '—';
    }

    function renderPetTokens() {
      const list = $('pet-tokens');
      if (!list) return;
      list.textContent = '';
      for (const token of petState.tokens) {
        const item = el('li', 'pet-token-item');
        const main = el('div', 'pet-token-main');
        main.append(
          el('strong', null, token.name),
          el('code', null, `${token.prefix}…`),
          el('span', 'muted', `创建 ${formatDateTime(token.createdAt)}${token.lastUsedAt ? ` · 最近使用 ${formatDateTime(token.lastUsedAt)}` : ' · 尚未使用'}`),
        );
        const revoke = el('button', 'ghost small danger', '撤销');
        revoke.type = 'button';
        revoke.addEventListener('click', () => void revokePetToken(token));
        item.append(main, revoke);
        list.append(item);
      }
      list.hidden = petState.tokens.length === 0;
    }

    async function loadPetTokens() {
      const access = $('pet-access');
      const note = $('pet-hosted-note');
      const serverInput = $('pet-server-url');
      if (!state.hosted) {
        if (access) access.hidden = true;
        if (note) note.hidden = false;
        const reveal = $('pet-token-reveal');
        if (reveal) reveal.hidden = true;
        return;
      }
      if (access) access.hidden = false;
      if (note) note.hidden = true;
      if (serverInput && !serverInput.value) serverInput.value = window.location.origin;
      try {
        const response = await apiFetch('/api/pet-tokens');
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        petState.tokens = Array.isArray(data.tokens) ? data.tokens : [];
        if (serverInput) serverInput.value = data.serverUrl || window.location.origin;
        renderPetTokens();
      } catch (error) {
        setFormError('pet-error', `读取个人令牌失败：${petErrorMessage(error)}`);
      }
    }

    async function createPetToken() {
      const button = $('pet-token-create');
      if (!button || button.disabled) return;
      button.disabled = true;
      setFormError('pet-error', '');
      try {
        const response = await apiFetch('/api/pet-tokens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: $('pet-token-name').value.trim() }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        petState.tokens = Array.isArray(data.tokens) ? data.tokens : petState.tokens;
        $('pet-token-name').value = '';
        const valueEl = $('pet-token-value');
        const reveal = $('pet-token-reveal');
        if (valueEl) valueEl.textContent = data.token || '';
        if (reveal) reveal.hidden = !data.token;
        const serverInput = $('pet-server-url');
        if (serverInput && data.serverUrl) serverInput.value = data.serverUrl;
        renderPetTokens();
      } catch (error) {
        setFormError('pet-error', `生成个人令牌失败：${petErrorMessage(error)}`);
      } finally {
        button.disabled = false;
      }
    }

    async function copyPetToken() {
      const valueEl = $('pet-token-value');
      const button = $('pet-token-copy');
      if (!valueEl || !button) return;
      const value = valueEl.textContent || '';
      if (!value) return;
      let copied = false;
      try {
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(value);
          copied = true;
        }
      } catch {
        copied = false;
      }
      if (!copied) {
        // 非安全上下文或剪贴板被拒绝：选中令牌文本，让用户手动复制。
        const range = document.createRange();
        range.selectNodeContents(valueEl);
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
        try {
          copied = document.execCommand('copy');
        } catch {
          copied = false;
        }
      }
      button.textContent = copied ? '已复制' : '已选中，请手动复制';
      window.setTimeout(() => {
        const current = $('pet-token-copy');
        if (current) current.textContent = '复制令牌';
      }, 1800);
    }

    async function revokePetToken(token) {
      if (!window.confirm(`撤销令牌“${token.name}”？使用这个令牌的桌宠会立即无法刷新和下载皮肤。`)) return;
      setFormError('pet-error', '');
      try {
        const response = await apiFetch(`/api/pet-tokens/${encodeURIComponent(token.id)}`, { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        petState.tokens = Array.isArray(data.tokens) ? data.tokens : petState.tokens.filter((item) => item.id !== token.id);
        renderPetTokens();
      } catch (error) {
        setFormError('pet-error', `撤销令牌失败：${petErrorMessage(error)}`);
      }
    }

    function mapPetSource(item) {
      if (!item || !item.kind || !item.key || !item.url) return undefined;
      return {
        kind: item.kind,
        key: item.key,
        url: item.url,
        title: item.title || (item.kind === 'history' ? '试衣结果' : item.slotLabel || '一套多拍'),
        createdAt: item.createdAt || '',
        ...(item.runId ? { runId: item.runId } : {}),
        ...(item.setId ? { setId: item.setId } : {}),
        ...(item.slot ? { slot: item.slot } : {}),
      };
    }

    function syncPetShotsFooter() {
      const more = $('pet-shots-more');
      const summary = $('pet-sources-summary');
      const empty = $('pet-shots-empty');
      if (summary) {
        summary.textContent = petState.sourcesTotal > 0
          ? `共 ${petState.sourcesTotal} 张，已显示 ${petState.shots.length} 张`
          : '';
      }
      if (more) {
        more.hidden = !petState.sourcesHasMore;
        more.disabled = petState.sourcesLoading;
        const remaining = Math.max(0, petState.sourcesTotal - petState.shots.length);
        more.textContent = petState.sourcesLoading ? '加载中…' : `加载更多（剩余 ${remaining} 张）`;
      }
      if (empty) {
        empty.hidden = petState.shots.length > 0;
        empty.textContent = petState.sourcesQuery
          ? '没有匹配的图片，换个关键词试试。'
          : '还没有可用的图片。先到「试衣」生成结果图（会自动出现在这里），或点「一套多拍」生成造型图，再回到这里。';
      }
    }

    function renderPetShots() {
      const list = $('pet-shots');
      if (!list) return;
      list.textContent = '';
      for (const shot of petState.shots) {
        const selected = petState.selectedShot?.key === shot.key;
        const card = el('button', `pet-shot${selected ? ' is-selected' : ''}`);
        card.type = 'button';
        card.setAttribute('role', 'radio');
        card.setAttribute('aria-checked', selected ? 'true' : 'false');
        const img = el('img');
        img.src = thumbUrl(shot.url);
        img.alt = shot.title;
        img.loading = 'lazy';
        const badge = el('span', 'pet-shot-badge', shot.kind === 'history' ? '历史结果' : '一套多拍');
        const meta = el('span', 'pet-shot-meta', formatDateTime(shot.createdAt));
        card.append(img, badge, el('span', 'pet-shot-title', shot.title), meta);
        card.addEventListener('click', () => {
          petState.selectedShot = { ...shot };
          renderPetShots();
        });
        list.append(card);
      }
      syncPetShotsFooter();
      syncPetGenerateButton();
    }

    async function loadPetShots(options = {}) {
      const append = Boolean(options.append);
      const input = $('pet-sources-search');
      const query = append ? petState.sourcesQuery : (input ? input.value.trim() : '');
      const queryChanged = !append && query !== petState.sourcesQuery;
      if (!append) petState.sourcesQuery = query;
      const offset = append ? petState.sourcesOffset : 0;
      const seq = ++petState.sourcesSeq;
      petState.sourcesLoading = true;
      syncPetShotsFooter();
      try {
        const params = new URLSearchParams({ limit: '20', offset: String(offset) });
        if (query) params.set('q', query);
        const response = await apiFetch(`/api/pet/sources?${params.toString()}`);
        const data = await response.json().catch(() => ({}));
        if (seq !== petState.sourcesSeq) return;
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        const raw = Array.isArray(data.sources) ? data.sources : [];
        const next = raw.map(mapPetSource).filter(Boolean);
        let shots;
        if (append) {
          const seen = new Set(petState.shots.map((item) => item.key));
          shots = [...petState.shots, ...next.filter((item) => !seen.has(item.key))];
        } else {
          shots = next;
        }
        petState.shots = shots;
        petState.sourcesOffset = offset + raw.length;
        petState.sourcesTotal = Number.isFinite(data.total) ? Number(data.total) : shots.length;
        petState.sourcesHasMore = Boolean(data.hasMore);
        petState.sourcesLoading = false;
        if (queryChanged && petState.selectedShot && !shots.some((item) => item.key === petState.selectedShot.key)) {
          petState.selectedShot = undefined;
        }
        setFormError('pet-error', '');
        renderPetShots();
      } catch (error) {
        if (seq !== petState.sourcesSeq) return;
        petState.sourcesLoading = false;
        syncPetShotsFooter();
        setFormError('pet-error', `读取可用图片失败：${petErrorMessage(error)}`);
      }
    }

    function upsertPetSkin(skin) {
      const index = petState.skins.findIndex((item) => item.id === skin.id);
      if (index >= 0) petState.skins[index] = skin;
      else petState.skins.unshift(skin);
      petState.skinsLoaded = true;
      renderPetSkins();
    }

    async function loadPetSkins(options = {}) {
      try {
        const response = await apiFetch('/api/pet/skins');
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        const next = Array.isArray(data.skins) ? data.skins : [];
        const changed = !petState.skinsLoaded || JSON.stringify(next) !== JSON.stringify(petState.skins);
        petState.skins = next;
        if (changed) {
          petState.skinsLoaded = true;
          renderPetSkins();
        }
        if (!options.silent) setFormError('pet-error', '');
      } catch (error) {
        if (!options.silent) setFormError('pet-error', `读取桌宠皮肤失败：${petErrorMessage(error)}`);
      } finally {
        schedulePetPoll();
      }
    }

    async function generatePetSkin() {
      const selected = petState.selectedShot;
      if (!selected || petState.generating) return;
      petState.generating = true;
      setFormError('pet-error', '');
      syncPetGenerateButton();
      const statusEl = $('pet-generate-status');
      statusEl.textContent = '正在提交生成任务…';
      try {
        const body = selected.kind === 'history'
          ? { runId: selected.runId, displayName: $('pet-display-name').value.trim() }
          : { setId: selected.setId, slot: selected.slot, displayName: $('pet-display-name').value.trim() };
        const response = await apiFetch('/api/pet/skins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        $('pet-display-name').value = '';
        statusEl.textContent = '已提交：正在生成 8×5 动作表（40 帧）并在服务器本地抠图打包，完成后会出现在下面的皮肤列表。';
        if (data.skin) upsertPetSkin(data.skin);
        schedulePetPoll();
      } catch (error) {
        statusEl.textContent = '';
        setFormError('pet-error', `提交生成失败：${petErrorMessage(error)}`);
      } finally {
        petState.generating = false;
        syncPetGenerateButton();
      }
    }

    async function deletePetSkin(skin) {
      if (!window.confirm(`删除桌宠皮肤“${skin.displayName || skin.id}”？动作帧和 zip 会从服务器删除，已下载到桌宠的皮肤不受影响。`)) return;
      setFormError('pet-error', '');
      try {
        const response = await apiFetch(`/api/pet/skins/${encodeURIComponent(skin.id)}`, { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        petState.skins = Array.isArray(data.skins) ? data.skins : petState.skins.filter((item) => item.id !== skin.id);
        petState.skinsLoaded = true;
        renderPetSkins();
        schedulePetPoll();
      } catch (error) {
        setFormError('pet-error', `删除桌宠皮肤失败：${petErrorMessage(error)}`);
      }
    }

    /** 把皮肤记录拆成可预览的动作行：待机循环 + 挥手/跳跃/向左跑/向右跑 等 actions。 */
    function petSkinRows(skin) {
      const rows = [];
      const idleKeys = Array.isArray(skin.idleCycle) ? skin.idleCycle : [];
      if (idleKeys.length) {
        rows.push({ key: 'idle', label: petActionLabel('idle'), keys: idleKeys, stepMs: PET_IDLE_STEP_MS });
      }
      for (const [name, keys] of Object.entries(skin.actions || {})) {
        if (!Array.isArray(keys) || !keys.length) continue;
        const step = Number(skin.actionStepsMs?.[name]);
        rows.push({ key: name, label: petActionLabel(name), keys, stepMs: Number.isFinite(step) && step > 0 ? step : 140 });
      }
      return rows;
    }

    /** 每张皮肤一个小播放器：左边舞台逐帧播放，右边按动作切换；帧图只加载当前行。 */
    function buildPetPreview(skin) {
      const rows = petSkinRows(skin);
      const frameUrls = skin.frameUrls || {};
      if (!rows.length || Object.keys(frameUrls).length === 0) return undefined;
      const wrap = el('div', 'pet-preview');
      const stage = el('div', 'pet-preview-stage');
      const controls = el('div', 'pet-preview-rows');
      const rowButtons = new Map();
      const built = new Map();
      let current;
      let frameIndex = 0;
      let timer = 0;
      let alive = true;

      const player = {
        destroy() {
          alive = false;
          if (timer) window.clearTimeout(timer);
          timer = 0;
          petPlayers.delete(player);
        },
      };
      petPlayers.add(player);

      const showFrame = () => {
        if (!current) return;
        const active = current.imgs[frameIndex % current.imgs.length];
        for (const entry of built.values()) {
          for (const img of entry.imgs) img.hidden = img !== active;
        }
      };

      const tick = () => {
        timer = 0;
        if (!alive || !current) return;
        frameIndex = (frameIndex + 1) % current.imgs.length;
        showFrame();
        timer = window.setTimeout(tick, Math.max(40, current.stepMs));
      };

      const buildRow = (row) => {
        const existing = built.get(row.key);
        if (existing) return existing;
        const imgs = [];
        for (const key of row.keys) {
          const url = frameUrls[key];
          if (!url) continue;
          const img = el('img', 'pet-preview-frame');
          img.alt = `${skin.displayName || '桌宠'} ${row.label}`;
          img.hidden = true;
          img.src = url;
          stage.append(img);
          imgs.push(img);
        }
        const entry = { ...row, imgs };
        built.set(row.key, entry);
        return entry;
      };

      const selectRow = (row) => {
        const entry = buildRow(row);
        if (!entry.imgs.length) return;
        current = entry;
        frameIndex = 0;
        showFrame();
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(tick, Math.max(40, current.stepMs));
        for (const [key, button] of rowButtons) {
          button.classList.toggle('is-active', key === row.key);
        }
      };

      for (const row of rows) {
        const button = el('button', 'pet-preview-row');
        button.type = 'button';
        button.title = `播放「${row.label}」动作`;
        button.append(
          el('span', 'pet-preview-label', row.label),
          el('span', 'pet-preview-frames', `${row.keys.length} 帧`),
        );
        button.addEventListener('click', () => selectRow(row));
        rowButtons.set(row.key, button);
        controls.append(button);
      }
      wrap.append(stage, controls);
      selectRow(rows[0]);
      return wrap;
    }

    function buildPetSkinCard(skin) {
      const card = el('div', 'pet-skin-card');
      const head = el('div', 'pet-skin-head');
      const title = el('div', 'pet-skin-title');
      title.append(
        el('strong', null, skin.displayName || skin.id),
        el('span', `pet-skin-status is-${skin.status}`, petStatusLabel(skin.status)),
      );
      head.append(title);

      const actions = el('div', 'pet-skin-actions');
      if (skin.status === 'succeeded' && skin.sourceUrl) {
        const sheet = el('button', 'ghost small', '原始动作表');
        sheet.type = 'button';
        sheet.addEventListener('click', () => openLightbox(skin.sourceUrl));
        actions.append(sheet);
      }
      if (skin.status === 'succeeded' && skin.bundleUrl) {
        const download = el('a', 'ghost small', '下载 zip');
        download.href = skin.bundleUrl;
        download.setAttribute('download', `fitting-${skin.id}.zip`);
        actions.append(download);
      }
      const remove = el('button', 'ghost small danger', '删除');
      remove.type = 'button';
      remove.addEventListener('click', () => void deletePetSkin(skin));
      actions.append(remove);
      head.append(actions);
      card.append(head);

      const metaParts = [];
      if (skin.slotLabel) metaParts.push(`来源：${skin.slotLabel}`);
      if (skin.status === 'succeeded') {
        const rows = petSkinRows(skin);
        if (rows.length) metaParts.push(`动作：${rows.map((row) => `${row.label} ${row.keys.length} 帧`).join(' / ')}`);
        if (typeof skin.estimatedCostCny === 'number' || typeof skin.actualCostCny === 'number') {
          metaParts.push(`费用：${costLabel(skin.estimatedCostCny, skin.actualCostCny)}`);
        }
        if (skin.bundleBytes) metaParts.push(`包体：${(skin.bundleBytes / 1024 / 1024).toFixed(1)}MB`);
      }
      metaParts.push(`更新：${formatDateTime(skin.updatedAt || skin.createdAt)}`);
      card.append(el('p', 'pet-skin-meta', metaParts.join(' · ')));

      if (skin.status === 'failed') {
        card.append(el('p', 'error', `生成失败：${skin.error || '未知错误'}`));
        return card;
      }
      if (skin.status === 'succeeded') {
        const preview = buildPetPreview(skin);
        if (preview) card.append(preview);
        return card;
      }
      card.append(el('p', 'muted', '正在生成 8×5 动作表并本地抠图打包，通常需要 2–3 分钟左右…'));
      return card;
    }

    function renderPetSkins() {
      const container = $('pet-skins');
      if (!container) return;
      for (const player of [...petPlayers]) player.destroy();
      petPlayers.clear();
      container.textContent = '';
      for (const skin of petState.skins) {
        container.append(buildPetSkinCard(skin));
      }
      const empty = $('pet-skins-empty');
      if (empty) empty.hidden = petState.skins.length > 0;
    }

    function enterPetView() {
      active = true;
      setFormError('pet-error', '');
      $('pet-generate-status').textContent = '';
      syncPetGenerateButton();
      void loadPetTokens();
      void loadPetShots();
      void loadPetSkins();
    }

    /** 离开「桌宠」视图：停止轮询、搜索防抖和预览播放器。 */
    function leavePetView() {
      active = false;
      stopPetViewWork();
    }

    function triggerPetSourcesSearch() {
      if (petSourcesSearchTimer) {
        window.clearTimeout(petSourcesSearchTimer);
        petSourcesSearchTimer = 0;
      }
      void loadPetShots();
    }

    const petSourcesSearch = $('pet-sources-search');
    if (petSourcesSearch) {
      petSourcesSearch.addEventListener('input', () => {
        if (petSourcesSearchTimer) window.clearTimeout(petSourcesSearchTimer);
        petSourcesSearchTimer = window.setTimeout(() => {
          petSourcesSearchTimer = 0;
          void loadPetShots();
        }, 250);
      });
      petSourcesSearch.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          triggerPetSourcesSearch();
        }
      });
    }
    $('pet-token-create').addEventListener('click', () => void createPetToken());
    $('pet-token-copy').addEventListener('click', () => void copyPetToken());
    $('pet-shots-reload').addEventListener('click', triggerPetSourcesSearch);
    $('pet-shots-more').addEventListener('click', () => void loadPetShots({ append: true }));
    $('pet-skins-refresh').addEventListener('click', () => void loadPetSkins());
    $('pet-generate').addEventListener('click', () => void generatePetSkin());

    return { enter: enterPetView, leave: leavePetView };
  }

  root.FittingRoomPet = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
