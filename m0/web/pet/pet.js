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
      click: '点击',
      run_left: '向左跑',
      run_right: '向右跑',
      'running-left': '向左跑',
      'running-right': '向右跑',
      running: '忙碌',
      waiting: '等待',
      review: '张望',
      failed: '沮丧',
    };
    const PET_IDLE_STEP_MS = 360;
    const PET_SOURCE_PAGE_SIZE = 10;
    const PET_SKINS_PAGE_SIZE = 10;

    const petState = {
      tokens: [],
      shots: [],
      selectedShot: undefined,
      skins: [],
      skinsLoaded: false,
      skinsTotal: 0,
      skinsHasMore: false,
      skinsLoading: false,
      skinsSeq: 0,
      generating: false,
      sourcesQuery: '',
      sourcesOffset: 0,
      sourcesTotal: 0,
      sourcesHasMore: false,
      sourcesLoading: false,
      sourcesSeq: 0,
      atlasPlan: undefined,
    };

    const petPlayers = new Set();
    let petPollTimer = 0;
    let petSourcesSearchTimer = 0;
    let active = false;

    const petActionDialog = root.FittingRoomPetActionDialog.create({
      el,
      apiFetch,
      onUpdate: (data) => {
        applyPetData(data);
        if (!data || !data.skin) void loadPetSkins({ silent: true, refreshLoaded: true });
      },
      onFinished: (skin) => {
        const statusEl = $('pet-generate-status');
        if (statusEl) statusEl.textContent = '新动作已追加到桌宠，卡片预览已更新。';
        if (skin && skin.id) upsertPetSkin(skin);
        void loadPetSkins({ silent: true, refreshLoaded: true });
      },
      onClosed: () => { if (active) void loadPetSkins({ silent: true, refreshLoaded: true }); },
    });
    const petCards = root.FittingRoomPetCards.create({
      el,
      openLightbox,
      costLabel,
      formatDateTime,
      petActionLabel,
      petStatusLabel,
      players: petPlayers,
      petIdleStepMs: PET_IDLE_STEP_MS,
      onDelete: (skin) => void deletePetSkin(skin),
      onResume: (skin) => resumePetSkin(skin),
      onAppendActions: (skin) => petActionDialog.open(skin),
    });
    const petAtlasDialog = root.FittingRoomPetAtlasDialog.create({
      el,
      apiFetch,
      onUpdate: (data) => applyPetData(data),
      onFinished: (skin) => {
        const statusEl = $('pet-generate-status');
        if (statusEl) statusEl.textContent = `桌宠「${skin.displayName || skin.id}」已生成完成，可在下方预览或下载。`;
        setFormError('pet-error', '');
        void loadPetSkins({ silent: true, refreshLoaded: true });
      },
      onClosed: () => { if (active) void loadPetSkins({ silent: true, refreshLoaded: true }); },
    });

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
      // 追加动作（dance/eat/sleep）的图集中文名统一放在 atlas-preview.js 的 ACTION_LABELS 里。
      const atlasLabels = root.FittingRoomAtlasPreview && root.FittingRoomAtlasPreview.ACTION_LABELS;
      return PET_ACTION_LABELS[name] || (atlasLabels && atlasLabels[name]) || name;
    }

    function isActionJobActive(skin) {
      const job = skin && skin.actionJob;
      return Boolean(job) && (job.status === 'queued' || job.status === 'running');
    }

    function petStatusLabel(status) {
      if (status === 'preparing') return '待继续';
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
      if (!petState.skins.some((skin) => skin.status === 'running' || isActionJobActive(skin))) return;
      petPollTimer = window.setTimeout(async () => {
        petPollTimer = 0;
        if (!active) return;
        await loadPetSkins({ silent: true, refreshLoaded: true });
      }, 1500);
    }

    function syncPetGenerateButton() {
      const button = $('pet-generate');
      if (!button) return;
      button.disabled = petState.generating || !petState.selectedShot;
      button.textContent = petState.generating ? '创建中…' : '生成图集';
      const costEl = $('pet-unit-cost');
      if (costEl) {
        const plan = petState.atlasPlan;
        const unit = Number(state.relay && state.relay.unitCostCny);
        if (plan && Number.isFinite(Number(plan.estimatedCostCny))) {
          const calls = plan.visionQa ? `${plan.imageCalls} 次生图 + 1 次视觉复核` : `${plan.imageCalls} 次生图`;
          costEl.textContent = `约 ${moneyFine(plan.estimatedCostCny)}（${calls}）`;
        } else {
          costEl.textContent = Number.isFinite(unit) && unit > 0 ? `约 ${moneyFine(unit * 12)}（12 次生图）` : '—';
        }
      }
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
        const params = new URLSearchParams({ limit: String(PET_SOURCE_PAGE_SIZE), offset: String(offset) });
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
      petState.skinsTotal = Math.max(petState.skinsTotal, petState.skins.length);
      renderPetSkins();
      syncPetSkinsFooter();
    }

    function applyPetData(data) {
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      if (data.atlasPlan) {
        petState.atlasPlan = data.atlasPlan;
        syncPetGenerateButton();
      }
      if (data.skin) upsertPetSkin(data.skin);
    }

    function syncPetSkinsFooter() {
      const more = $('pet-skins-more');
      if (!more) return;
      more.hidden = !petState.skinsHasMore;
      more.disabled = petState.skinsLoading;
      const remaining = Math.max(0, petState.skinsTotal - petState.skins.length);
      more.textContent = petState.skinsLoading ? '加载中…' : `加载更多（剩余 ${remaining} 套）`;
    }

    /**
     * 读取桌宠皮肤列表（分页）：默认重置第一页；append 追加下一页；
     * refreshLoaded 按已加载数量刷新前几页（轮询/弹窗回调），不把用户展开的页数收回。
     */
    async function loadPetSkins(options = {}) {
      const append = Boolean(options.append);
      const silent = Boolean(options.silent);
      let limit = PET_SKINS_PAGE_SIZE;
      if (!append && options.refreshLoaded) limit = Math.min(100, Math.max(PET_SKINS_PAGE_SIZE, petState.skins.length));
      const offset = append ? petState.skins.length : 0;
      const seq = ++petState.skinsSeq;
      if (append) {
        petState.skinsLoading = true;
        syncPetSkinsFooter();
      }
      try {
        const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
        const response = await apiFetch(`/api/pet/skins?${params.toString()}`);
        const data = await response.json().catch(() => ({}));
        if (seq !== petState.skinsSeq) return;
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        if (data.atlasPlan) petState.atlasPlan = data.atlasPlan;
        const raw = Array.isArray(data.skins) ? data.skins : [];
        let next = raw;
        if (append) {
          const seen = new Set(petState.skins.map((item) => item.id));
          next = [...petState.skins, ...raw.filter((item) => !seen.has(item.id))];
        }
        const changed = !petState.skinsLoaded || JSON.stringify(next) !== JSON.stringify(petState.skins);
        petState.skins = next;
        petState.skinsTotal = Number.isFinite(data.total) ? Number(data.total) : next.length;
        petState.skinsHasMore = Boolean(data.hasMore);
        petState.skinsLoading = false;
        if (changed) {
          petState.skinsLoaded = true;
          renderPetSkins();
        }
        syncPetSkinsFooter();
        syncPetGenerateButton();
        if (!silent) setFormError('pet-error', '');
      } catch (error) {
        if (seq !== petState.skinsSeq) return;
        petState.skinsLoading = false;
        syncPetSkinsFooter();
        if (!silent) setFormError('pet-error', `读取桌宠皮肤失败：${petErrorMessage(error)}`);
      } finally {
        if (seq === petState.skinsSeq) schedulePetPoll();
      }
    }

    function resumePetSkin(skin) {
      if (!skin || !skin.id) return;
      setFormError('pet-error', '');
      void petAtlasDialog.open(skin);
    }

    async function generatePetSkin() {
      const selected = petState.selectedShot;
      if (!selected || petState.generating) return;
      petState.generating = true;
      setFormError('pet-error', '');
      syncPetGenerateButton();
      const statusEl = $('pet-generate-status');
      statusEl.textContent = '正在创建生成草稿…';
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
        applyPetData(data);
        $('pet-display-name').value = '';
        statusEl.textContent = '草稿已创建：在弹窗中逐项生成，关闭弹窗进度会保留。';
        if (data.skin) void petAtlasDialog.open(data.skin);
      } catch (error) {
        statusEl.textContent = '';
        setFormError('pet-error', `创建草稿失败：${petErrorMessage(error)}`);
      } finally {
        petState.generating = false;
        syncPetGenerateButton();
      }
    }

    async function deletePetSkin(skin) {
      if (!window.confirm(`删除桌宠皮肤“${skin.displayName || skin.id}”？动作帧和 zip 会从服务器删除，已下载到桌宠的皮肤不受影响。`)) return;
      setFormError('pet-error', '');
      try {
        const limit = Math.min(100, Math.max(PET_SKINS_PAGE_SIZE, petState.skins.length));
        const response = await apiFetch(`/api/pet/skins/${encodeURIComponent(skin.id)}?limit=${limit}&offset=0`, { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        if (data.atlasPlan) petState.atlasPlan = data.atlasPlan;
        petState.skins = Array.isArray(data.skins) ? data.skins : petState.skins.filter((item) => item.id !== skin.id);
        if (Number.isFinite(data.total)) petState.skinsTotal = Number(data.total);
        if (typeof data.hasMore === 'boolean') petState.skinsHasMore = data.hasMore;
        petState.skinsLoaded = true;
        renderPetSkins();
        syncPetSkinsFooter();
        schedulePetPoll();
      } catch (error) {
        setFormError('pet-error', `删除桌宠皮肤失败：${petErrorMessage(error)}`);
      }
    }

    function renderPetSkins() {
      const container = $('pet-skins');
      if (!container) return;
      for (const player of [...petPlayers]) player.destroy();
      petPlayers.clear();
      container.textContent = '';
      for (const skin of petState.skins) {
        container.append(petCards.buildPetSkinCard(skin));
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
      petAtlasDialog.close();
      petActionDialog.close();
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
    $('pet-skins-more').addEventListener('click', () => void loadPetSkins({ append: true }));
    $('pet-skins-refresh').addEventListener('click', () => void loadPetSkins());
    $('pet-generate').addEventListener('click', () => void generatePetSkin());

    return { enter: enterPetView, leave: leavePetView };
  }

  root.FittingRoomPet = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
