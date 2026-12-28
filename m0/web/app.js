/* M0 预览页：原生 JS，无依赖。所有云端调用都通过本机 /api/tryon。 */
(() => {
  function emptyWardrobeView() {
    return {
      items: [],
      total: 0,
      matched: 0,
      hasMore: false,
      colors: [],
      filter: 'all',
      /** 大类内进一步筛选的细分品类 id；'all' 表示整个大类。 */
      subcategory: 'all',
      query: '',
      /** 首次/切换范围拉取中：先不显示“衣柜还是空的”，避免闪一下空状态。 */
      loading: false,
    };
  }

  const state = {
    models: [],
    presets: [],
    /** 每个模特上次选中的姿势；缺省回退到原图。 */
    poseByModel: {},
    garments: [],
    taxonomy: [],
    /** category → 可编辑的版型 / 袜类字段 key 列表，由服务端 catalogue 下发。 */
    attributeFieldsByCategory: {},
    /** 袜类叠穿顺序配置：筒长取值顺序 + 各细分缺省筒长，由服务端下发。 */
    sockLayering: { lengths: [], defaultLengths: {} },
    /** 配饰大类的试衣 category（由 taxonomy 里 accessory 组推导）。 */
    accessoryCategories: new Set(),
    maxGarments: 3,
    personId: undefined,
    /** 内置衣服 id。 */
    garmentIds: new Set(),
    /** 衣柜条目 id。 */
    wardrobeIds: new Set(),
    /** 衣柜条目 id → 当前预览/本次选用的配色 id；缺省用主配色。选中后切换即改本次所用外观。 */
    wardrobeVariantChoice: new Map(),
    /** 展开配色列表的卡片 id；同一时间只展开一个。 */
    wardrobeVariantMenuId: undefined,
    /** 当前查看的衣柜：permanent | temporary。 */
    wardrobeScope: 'permanent',
    /** 两个范围各自独立的列表、筛选、搜索和分页状态。 */
    wardrobeViews: {
      permanent: emptyWardrobeView(),
      temporary: emptyWardrobeView(),
    },
    /** 两个范围的服务端总数，不受当前搜索、分类和分页影响。 */
    wardrobeCounts: { permanent: 0, temporary: 0 },
    /** id → 条目，跨范围/分页累积，供已选衣服、组合预览、详情和编辑按 id 取数。 */
    wardrobeIndex: new Map(),
    /** 批量管理模式的独立选择，和试衣用的 wardrobeIds 分开。 */
    batchMode: false,
    batchIds: new Set(),
    wardrobeMutating: false,
    /** 导入弹窗当前模式：create | edit。 */
    importMode: 'create',
    /** 新建导入打开时固定下来的目标范围，避免保存途中切换标签后落错地方。 */
    importScope: 'permanent',
    editingWardrobeId: undefined,
    /** 编辑弹窗当前操作的变体；添加新配色时为 undefined。 */
    editingVariantId: undefined,
    /** 编辑弹窗模式：edit = 修改当前变体；add = 上传图片新增一个配色。 */
    editVariantMode: 'edit',
    editDraft: undefined,
    editReplaceTarget: undefined,
    /** 编辑弹窗里正在按版型重新生成正面图。 */
    editRegenerating: false,
    /**
     * 临时上传位（单选）：手动文件 { kind: 'file', dataUrl, filename, subcategory }
     * 或链接导入 { kind: 'import', assetId, previewUrl, filename, subcategory }。
     */
    upload: undefined,
    /** 本次试衣上装自动编排后的层次：单品身份 → 0 | 1 | 2。 */
    resolvedLayers: new Map(),
    /** 本次试衣手动指定的上装层次：单品身份 → 0 | 1 | 2；只影响本单。 */
    layerOverrides: new Map(),
    /** 本次试衣的外套穿着方式：单品身份 → open | closed | half-open；未记录按敞开。 */
    outerwearWear: new Map(),
    /** 本次试衣的包包携带方式：单品身份 → 携带方式；未记录按自然携带。 */
    bagCarry: new Map(),
    /** 本次试衣的围巾 / 披肩穿法：单品身份 → draped | looped | knotted | shawl；未记录按细分默认。 */
    scarfWear: new Map(),
    /** 本次试衣的领带系法：单品身份 → classic | loose；未记录按标准系法。 */
    tieWear: new Map(),
    /** 本次试衣的版型微调：单品身份 → { fit?, length?, sleeve? }；只影响本单，不写回衣柜。 */
    fitAdjustments: new Map(),
    /** 本次试衣/多拍手选的出图尺寸 { resolution, aspectRatio }；undefined 表示跟随配置默认。 */
    imageSizeChoice: undefined,
    /** 已选文件但还没选品类时暂存，选完品类自动读取，避免丢文件。 */
    pendingUploadFile: undefined,
    /** 商品链接解析：{ loading, seq, result, error, fallback }。 */
    productImport: { loading: false, seq: 0, result: undefined, error: '', fallback: false },
    relay: undefined,
    /** 照片解析功能可用性（来自 bootstrap.vision，所有用户可见）。 */
    vision: { available: false },
    /** 版型核对/手动修正可用性（来自 bootstrap.shapeCheck，所有用户可见）。 */
    shapeCheck: { available: false },
    /** 当前从照片导入的服务端任务快照；刷新/重新点按钮后从这里恢复。 */
    photoImport: undefined,
    /** 已填入姿势弹窗的动作副本 { label, prompt, props, referenceImage? }，与照片导入任务分开。 */
    recognizedAction: undefined,
    budget: undefined,
    /** 已加载的历史记录与当前筛选：all | ok | fail。 */
    history: [],
    historyFilter: 'all',
    historyHasMore: false,
    /** 服务端统计的全部/成功/失败总数（不受分页与状态筛选影响）。 */
    historyCounts: { all: 0, ok: 0, fail: 0 },
    /** 后台任务完成后历史有新增但还没刷新（用户正在别处翻页时延后到进入作品页）。 */
    historyStale: false,
    /** 历史筛选条件：模特关键词与日期范围（YYYY-MM-DD，本地日期）。 */
    historyPerson: '',
    historyFrom: '',
    historyTo: '',
    /** 历史批量管理模式的独立选择（runId），和衣柜 batchIds 分开；只覆盖已加载的条目。 */
    historyBatchMode: false,
    historyBatchIds: new Set(),
    busy: false,
    /** 试衣后台任务（来自 bootstrap / 轮询）：每个用户最新一个。 */
    tryonJobs: [],
    /** 已处理过结束状态的任务 id，避免轮询/启动时重复提示。 */
    handledTryonJobId: undefined,
    /** 当前结果区展示的试衣 runId；没有成功结果时为 undefined。 */
    resultRunId: undefined,
    /** 一套多拍弹窗当前打开的搭配集。 */
    ootdSet: undefined,
    /** 买前试搭弹窗当前打开的搭配集。 */
    prebuySet: undefined,
    /** 买前试搭弹窗提示（模型兜底等）。 */
    prebuyWarning: '',
    /** 买前试搭切换候选后的一次性提示。 */
    prebuySwitchNote: '',
    detailId: undefined,
    /** 姿势生成弹窗的临时状态，不持久化。 */
    poseSelection: new Set(),
    /** 模特 id → 最近一次姿势后台任务（来自 bootstrap / 轮询）。 */
    poseJobs: {},
    /** 当前键盘操作的预设 id，用于列表重绘后恢复焦点。 */
    poseFocusId: undefined,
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
  const wardrobeSubfilters = $('wardrobe-subfilters');
  const manageWardrobeGrid = $('manage-wardrobe-grid');
  const manageWardrobeFilters = $('manage-wardrobe-filters');
  const manageWardrobeSubfilters = $('manage-wardrobe-subfilters');
  const historyFiltersEl = $('history-filters');
  const comboEl = $('combo');
  const comboDock = $('combo-dock');
  const comboClearBtn = $('combo-clear');
  const comboOptionsPanel = $('combo-options');
  const comboOptionsToggle = $('combo-options-toggle');
  const comboFullPanel = $('combo-full');
  const comboExpandToggle = $('combo-expand-toggle');
  const comboOverflowCount = $('combo-overflow-count');
  const startBtn = $('start');
  const progressEl = $('progress');
  const progressText = $('progress-text');
  const progressTrack = $('progress-track');
  const progressSteps = $('progress-steps');
  const errorEl = $('error');
  const resultEl = $('result');
  const resultImg = $('result-img');
  const resultLink = $('result-link');
  const resultDownload = $('result-download');
  const resultOotd = $('result-ootd');
  const resultShapeRepair = $('result-shape-repair');
  const resultShapeMessageEl = $('result-shape-message');
  const resultMeta = $('result-meta');
  let resultShapeRunId;
  let resultShapeBusy = false;
  let resultShapeMessage = '';
  let resultShapeMessageError = false;
  /** 结果区当前显示的消费节点（多拍结束后按源 runId 定位刷新）。 */
  let resultCostEl = null;
  const historyEl = $('history');
  const lightbox = $('lightbox');
  const lightboxImg = $('lightbox-img');
  const lightboxClose = $('lightbox-close');
  /** 灯箱打开前的焦点元素，关闭后归还。 */
  let lightboxReturnFocus = null;
  /** 每个弹窗打开前的焦点元素，关闭后归还。 */
  const modalReturnFocus = new Map();
  const srStatus = $('sr-status');
  /** 页面原始标题：后台完成试衣时临时改标题提醒，回到页面后恢复。 */
  const BASE_TITLE = document.title;
  let titleAlertActive = false;

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && titleAlertActive) {
      document.title = BASE_TITLE;
      titleAlertActive = false;
    }
  });

  /** 试衣在后台跑完时提醒：读屏播报、后台标签页标题、结果区滚入视口并轻提示。 */
  function announceTryonDone(ok, message) {
    // 在别的视图里跑完：只播报 + 标题提醒，并给「试衣」导航加新结果标记，不滚动当前页面。
    const away = activeView !== 'tryon';
    if (srStatus) {
      srStatus.textContent = ok
        ? (away ? '试衣完成，结果在“试衣”页。' : '试衣完成，结果已显示。')
        : `试衣失败：${message || '未知错误'}`;
    }
    if (document.hidden) {
      document.title = ok ? `✓ 试衣完成 · ${BASE_TITLE}` : `试衣失败 · ${BASE_TITLE}`;
      titleAlertActive = true;
    }
    if (away) {
      markTryonNews();
      return;
    }
    if (isAnyOverlayOpen()) return;
    const target = ok ? resultEl : errorEl;
    if (!target || target.hidden) return;
    const rect = target.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    }
    if (ok) {
      resultEl.classList.remove('is-fresh');
      void resultEl.offsetWidth;
      resultEl.classList.add('is-fresh');
    }
  }

  resultEl.addEventListener('animationend', (event) => {
    if (event.target === resultEl) resultEl.classList.remove('is-fresh');
  });

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /**
   * 重建列表前记下滚动位置和焦点所在控件（用 data-focus-key 标识），
   * 重建后恢复：点选衣服/切换配色不再把列表弹回顶部，键盘焦点也不会丢。
   */
  function captureListState(container, options = {}) {
    // 隐藏中的容器读 scrollTop 恒为 0，跳过捕获，避免把原来的滚动位置清掉。
    if (!container || container.getClientRects().length === 0) return undefined;
    const active = document.activeElement;
    const inside = active && container.contains(active);
    return {
      scrollTop: container.scrollTop,
      scrollLeft: options.horizontal ? container.scrollLeft : undefined,
      focusKey: inside && active.dataset ? active.dataset.focusKey : undefined,
    };
  }

  function restoreListState(container, saved) {
    if (!container || !saved) return;
    container.scrollTop = saved.scrollTop;
    if (saved.scrollLeft !== undefined) container.scrollLeft = saved.scrollLeft;
    if (!saved.focusKey) return;
    const target = [...container.querySelectorAll('[data-focus-key]')]
      .find((node) => node.dataset.focusKey === saved.focusKey);
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }

  /** 给点开看大图的图片补上键盘可达：Tab 能聚焦，Enter / 空格打开灯箱。 */
  function makeZoomable(img, url, label) {
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', label);
    img.addEventListener('click', () => openLightbox(url));
    img.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      openLightbox(url);
    });
    return img;
  }

  /** 列表小图走服务端 320px 缩略图，灯箱大图走 1024px 缩略图；下载原图仍用原图。 */
  function withImageWidth(url, width) {
    if (!url) return url;
    // blob:/data: 是本地图片（新选文件、识别候选图），不需要也不该加 w=。
    if (!/^(?:https?:)?\//.test(url)) return url;
    const hashIndex = url.indexOf('#');
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
    const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    const queryIndex = base.indexOf('?');
    const params = new URLSearchParams(queryIndex >= 0 ? base.slice(queryIndex + 1) : '');
    params.set('w', String(width));
    return `${queryIndex >= 0 ? base.slice(0, queryIndex) : base}?${params}${hash}`;
  }

  /** 给媒体 URL 追加缓存失效参数（保留已有查询参数与 w= 缩略图参数）。 */
  function withCacheBust(url, token) {
    if (!url) return url;
    if (!/^(?:https?:)?\//.test(url)) return url;
    const hashIndex = url.indexOf('#');
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
    const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    const queryIndex = base.indexOf('?');
    const params = new URLSearchParams(queryIndex >= 0 ? base.slice(queryIndex + 1) : '');
    params.set('v', String(token));
    return `${queryIndex >= 0 ? base.slice(0, queryIndex) : base}?${params}${hash}`;
  }

  function thumbUrl(url) {
    return withImageWidth(url, 320);
  }

  function lightboxUrl(url) {
    return withImageWidth(url, 1024);
  }

  function money(value) {
    return `¥${Number(value).toFixed(2)}`;
  }

  /** 实际扣费可能很小（如 0.0228）：最多保留 4 位小数并去掉末尾的 0。 */
  function moneyFine(value) {
    return `¥${Number(value).toFixed(4).replace(/\.?0+$/, '')}`;
  }

  /** 只显示消费：有中转返回的实际扣费就显示实际，拿不到时显示本次记账金额。 */
  function costLabel(estimated, actual) {
    if (typeof actual === 'number' && Number.isFinite(actual)) {
      return `实际 ${moneyFine(actual)}`;
    }
    return moneyFine(estimated);
  }

  /**
   * 源试衣结果合并「一套多拍」的派生费用（方案分析 + 所有多拍尝试，含失败/重试）。
   * 返回 { text, title }：没有派生费用时退化为原来的 costLabel；有则显示「实际 ¥x（含多拍 ¥y）」，
   * 悬浮明细列出本图、方案分析、逐张多拍和合计。
   */
  function derivedCostLabel(record) {
    const derived = record && record.derivedCost;
    if (!derived || !(Number(derived.totalCny) > 0)) {
      return { text: costLabel(record.estimatedCostCny, record.actualCostCny), title: '' };
    }
    const hasActual = typeof record.actualCostCny === 'number' && Number.isFinite(record.actualCostCny);
    const base = hasActual ? record.actualCostCny : Number(record.estimatedCostCny) || 0;
    const total = base + Number(derived.totalCny);
    const hasSprite = Number(derived.spriteAttempts) > 0;
    const included = hasSprite ? '含多拍/精灵图' : '含多拍';
    const text = hasActual
      ? `实际 ${moneyFine(total)}（${included} ${moneyFine(derived.totalCny)}）`
      : `${moneyFine(total)}（${included} ${moneyFine(derived.totalCny)}）`;
    const lines = [`本图 ${costLabel(record.estimatedCostCny, record.actualCostCny)}`];
    if (Number(derived.planAttempts) > 0) {
      lines.push(`方案分析 ${derived.planAttempts} 次 · ${moneyFine(derived.planCny)}`);
    }
    lines.push(`多拍 ${derived.shotCount} 张 · ${moneyFine(derived.shotCny)}（共 ${derived.shotAttempts} 次尝试）`);
    if (hasSprite) {
      lines.push(`精灵动图 ${derived.spriteAttempts} 次 · ${moneyFine(derived.spriteCny)}（含失败/重生成）`);
    }
    for (const item of derived.items || []) {
      const name = item.kind === 'plan' ? '方案分析' : item.label;
      lines.push(`· ${name} · ${item.status === 'succeeded' ? '成功' : '失败'} · ${moneyFine(item.costCny)}`);
    }
    lines.push(`合计 ${moneyFine(total)}（含失败/重试的尝试）`);
    return { text, title: lines.join('\n') };
  }

  /** 消费文案做成独立节点，便于多拍结束后就地更新；有明细时挂悬浮提示。 */
  function costNode(record, prefix = '') {
    const cost = derivedCostLabel(record);
    const node = el('span', null, cost.text);
    if (cost.title) node.title = cost.title;
    if (!prefix) return node;
    const line = el('div', null, prefix);
    line.append(node);
    return line;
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

  // ---------- 弹层栈：焦点陷阱 + 背景 inert + 滚动锁 ----------

  /** 当前打开的自定义弹层（.modal / 灯箱 / 手机上的颜色底部弹层），后进先出。 */
  const overlayStack = [];
  const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

  function overlayTop() {
    return overlayStack[overlayStack.length - 1];
  }

  function isAnyOverlayOpen() {
    return overlayStack.length > 0 || isColorPickerOpen();
  }

  function pushOverlay(root) {
    if (!root) return;
    const existing = overlayStack.indexOf(root);
    if (existing >= 0) overlayStack.splice(existing, 1);
    overlayStack.push(root);
    syncOverlayState();
  }

  function popOverlay(root) {
    const index = overlayStack.indexOf(root);
    if (index >= 0) overlayStack.splice(index, 1);
    syncOverlayState();
  }

  /** 只有最上层弹层可交互：其余 body 子元素设 inert，并锁住页面滚动。 */
  function syncOverlayState() {
    const top = overlayTop();
    for (const child of document.body.children) {
      if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.tagName === 'LINK') continue;
      // 没有弹层时全部解除；登录/改密是整页级门禁，桌面端颜色选择器是挂在弹窗输入框下的
      // 非模态浮层，都不设 inert。
      if (!top || child === top || child.id === 'auth-gate' || child.id === 'color-picker') {
        child.removeAttribute('inert');
      } else {
        child.setAttribute('inert', '');
      }
    }
    document.documentElement.classList.toggle('overlay-open', Boolean(top));
  }

  function visibleFocusables(root) {
    if (!root) return [];
    return [...root.querySelectorAll(FOCUSABLE_SELECTOR)]
      .filter((node) => node.getClientRects().length > 0);
  }

  function focusFirstInOverlay(root) {
    if (!root) return;
    // 聚焦弹窗里第一个可见可聚焦元素（通常是标题栏的“关闭”），不自动跳进输入框：
    // 避免手机上弹键盘挡住内容，也避免把“用户管理”这类长弹窗直接滚到底部。
    const target = visibleFocusables(root)[0];
    if (target && typeof target.focus === 'function') target.focus();
  }

  function openLightbox(src) {
    lightboxImg.src = lightboxUrl(src);
    lightboxReturnFocus = document.activeElement;
    lightbox.hidden = false;
    pushOverlay(lightbox);
    lightboxClose.focus?.();
  }

  function closeLightbox() {
    if (lightbox.hidden) return;
    lightbox.hidden = true;
    popOverlay(lightbox);
    lightboxImg.removeAttribute('src');
    const previous = lightboxReturnFocus;
    lightboxReturnFocus = null;
    if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
      previous.focus();
    }
  }

  lightbox.addEventListener('click', closeLightbox);
  if (lightboxClose) {
    lightboxClose.addEventListener('click', (event) => {
      event.stopPropagation();
      closeLightbox();
    });
  }

  // ---------- 通用弹窗：焦点归还 + Esc 关闭 ----------

  /** 打开弹窗时聚焦首个可见表单控件 / 可聚焦元素；关闭时把焦点还给触发元素。 */
  function openModalEl(modal) {
    if (!modal || !modal.hidden) return;
    modalReturnFocus.set(modal, document.activeElement);
    modal.hidden = false;
    pushOverlay(modal);
    focusFirstInOverlay(modal);
  }

  function closeModalEl(modal) {
    if (!modal || modal.hidden) return;
    closeColorPicker({ restoreFocus: false });
    modal.hidden = true;
    popOverlay(modal);
    const previous = modalReturnFocus.get(modal);
    modalReturnFocus.delete(modal);
    if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
      previous.focus();
    }
  }

  /** Esc 关闭最上层弹层；Tab 在弹层内循环，不跑到背景页面。 */
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (isColorPickerOpen()) {
        event.preventDefault();
        closeColorPicker();
        return;
      }
      const top = overlayTop();
      if (!top) return;
      event.preventDefault();
      if (top === lightbox) closeLightbox();
      else if (top === importModal) closeImportModal();
      else if (top === photoImportModal) closePhotoImportModal();
      else closeModalEl(top);
      return;
    }
    if (event.key !== 'Tab') return;
    const top = overlayTop();
    if (!top) return;
    const focusables = visibleFocusables(top);
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!top.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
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
    if (options.placeholder) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = options.placeholder;
      select.append(placeholder);
    }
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
    else if (options.placeholder) select.value = '';
  }

  // ---------- 衣服版型 / 层次属性 ----------

  const GARMENT_ATTRIBUTE_FIELDS = [
    {
      key: 'fit',
      label: '版型',
      options: [['slim', '修身'], ['regular', '常规'], ['loose', '宽松'], ['oversized', '超大廓形']],
    },
    {
      key: 'silhouette',
      label: '廓形',
      options: [
        ['fitted', '贴身'], ['straight', '直筒'], ['boxy', '箱型'], ['relaxed', '休闲宽松'],
        ['a-line', 'A 字'], ['flared', '伞摆'], ['wrap', '裹身'], ['tapered', '收窄'],
      ],
    },
    {
      key: 'hemLandmark',
      label: '下摆位置',
      options: [
        ['waist', '腰线'], ['high-hip', '髋上'], ['hip', '髋部'], ['upper-thigh', '大腿上部'],
        ['knee', '膝盖'], ['mid-calf', '小腿中'], ['ankle', '脚踝'], ['floor', '拖地'],
      ],
    },
    {
      key: 'hemShape',
      label: '下摆形状',
      options: [['even', '前后同高'], ['high-low', '前短后长'], ['asymmetrical', '左右不对称']],
    },
    {
      key: 'backHemLandmark',
      label: '后摆位置',
      options: [
        ['waist', '腰线'], ['high-hip', '髋上'], ['hip', '髋部'], ['upper-thigh', '大腿上部'],
        ['knee', '膝盖'], ['mid-calf', '小腿中'], ['ankle', '脚踝'], ['floor', '拖地'],
      ],
    },
    {
      key: 'slit',
      label: '开衩',
      options: [['none', '无开衩'], ['side', '单侧'], ['both-sides', '左右两侧'], ['front', '前中'], ['back', '后中']],
    },
    {
      key: 'slitLandmark',
      label: '开衩上端',
      options: [['upper-thigh', '大腿上部'], ['knee', '膝盖'], ['mid-calf', '小腿中'], ['ankle', '脚踝']],
    },
    {
      key: 'sleeveLength',
      label: '袖长',
      options: [
        ['sleeveless', '无袖'], ['cap', '盖袖'], ['short', '短袖'],
        ['elbow', '五分袖'], ['three-quarter', '七分袖'], ['long', '长袖'],
      ],
    },
    {
      key: 'cuffLandmark',
      label: '袖口位置',
      options: [
        ['upper-arm', '上臂'], ['elbow', '手肘'], ['forearm', '前臂'], ['wrist', '手腕'], ['hand', '盖住手'],
      ],
    },
    {
      key: 'drape',
      label: '垂坠感',
      options: [['structured', '挺括'], ['medium', '中等'], ['fluid', '垂顺']],
    },
    {
      key: 'sockLength',
      label: '筒长',
      options: [
        ['no-show', '船袜'], ['ankle', '短袜'], ['mid-calf', '中筒袜'],
        ['knee', '及膝袜'], ['over-knee', '过膝袜'], ['waist', '连裤袜'],
      ],
    },
    {
      key: 'sockSheerness',
      label: '透感',
      options: [['sheer', '薄透'], ['semi-sheer', '半透'], ['opaque', '不透']],
    },
    {
      key: 'sockStyle',
      label: '款式',
      options: [['plain', '纯色'], ['fishnet', '网袜'], ['lace', '蕾丝'], ['ribbed', '罗纹'], ['slouch', '堆堆']],
    },
    {
      key: 'scarfLength',
      label: '围巾长度',
      options: [
        ['neck', '到颈部'], ['chest', '到胸口'], ['waist', '到腰部'], ['hip', '到髋部'],
        ['knee', '到膝盖'], ['ankle', '到脚踝'], ['floor', '拖地'],
      ],
    },
    {
      key: 'scarfWidth',
      label: '围巾宽度',
      options: [['narrow', '窄'], ['medium', '中等'], ['wide', '宽'], ['oversized', '超大']],
    },
    {
      key: 'tieWidth',
      label: '领带宽度',
      options: [['skinny', '细（窄）'], ['standard', '标准'], ['wide', '宽']],
    },
    {
      key: 'tieLength',
      label: '领带长度',
      options: [['short', '短（带尖在腰上）'], ['standard', '标准（到腰头）'], ['long', '长（过腰头）']],
    },
    {
      key: 'heelHeight',
      label: '鞋跟高度',
      options: [['flat', '平底'], ['low', '低跟'], ['mid', '中跟'], ['high', '高跟']],
    },
    {
      key: 'bootShaftHeight',
      label: '靴筒高度',
      options: [['ankle', '踝部'], ['mid-calf', '中筒'], ['knee', '及膝'], ['over-knee', '过膝']],
    },
  ];

  const GARMENT_ATTRIBUTE_FIELD_KEYS = GARMENT_ATTRIBUTE_FIELDS.map((field) => field.key);

  /** 当前品类可编辑的版型 / 袜类字段；服务端没下发时退回旧行为（全部字段）。 */
  function attributeFieldsForCategory(category) {
    let resolved = typeof category === 'string' ? category : '';
    if (resolved && !state.attributeFieldsByCategory[resolved]) {
      const group = state.taxonomy.find((entry) => entry.id === resolved);
      if (group?.subcategories?.[0]) resolved = group.subcategories[0].category;
    }
    if (!resolved) return [];
    const fields = state.attributeFieldsByCategory[resolved];
    return Array.isArray(fields) ? fields : GARMENT_ATTRIBUTE_FIELD_KEYS;
  }

  const GARMENT_LAYER_LABELS = { 0: '内搭', 1: '中间层', 2: '外层' };
  const GARMENT_LAYER_OPTIONS = [[0, '内搭'], [1, '中间层'], [2, '外层']];

  function isUpperBodyCategory(category) {
    return category === 'tops' || category === 'outwear';
  }

  /** 与后端一致：外套和下装被遮挡时必须有强证据才允许补全，其他品类照旧。 */
  function requiresStrongOcclusionEvidence(category) {
    return category === 'outwear' || category === 'bottoms';
  }

  function canReconstructOccluded(attributes, category) {
    if (attributes?.occluded !== true) return false;
    if (!requiresStrongOcclusionEvidence(category)) return true;
    return attributes.occlusionConfidence === 'strong';
  }

  /** 遮挡物的中文名（来自品类表）；未知时返回空串。 */
  function occluderName(attributes) {
    const id = typeof attributes?.occludedBy === 'string' ? attributes.occludedBy : '';
    return id ? subcategoryOf(id)?.name ?? '' : '';
  }

  /** 改成外套/下装后，证据不强的遮挡字段不再可信：清掉遮挡补全相关字段（原地修改）。 */
  function dropUnsupportedOcclusion(attributes, category) {
    if (!attributes || attributes.occluded !== true) return;
    if (!requiresStrongOcclusionEvidence(category)) return;
    if (attributes.occlusionConfidence === 'strong') return;
    delete attributes.occluded;
    delete attributes.occludedBy;
    delete attributes.occlusionConfidence;
    delete attributes.visibleParts;
    delete attributes.reconstructionHint;
    delete attributes.reconstructed;
  }

  function defaultLayerOf(category) {
    return category === 'outwear' ? 2 : 0;
  }

  function normalizeGarmentLayers(values) {
    const layers = [];
    for (const value of Array.isArray(values) ? values : []) {
      const num = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
      if ((num === 0 || num === 1 || num === 2) && !layers.includes(num)) layers.push(num);
    }
    return layers.sort((a, b) => a - b);
  }

  /** 与后端一致的层次能力解析：旧 layer 视作单层，无数据按品类默认。 */
  function resolveLayerProfile(category, attributes) {
    if (!isUpperBodyCategory(category)) return undefined;
    const defaultLayer = defaultLayerOf(category);
    let allowed;
    if (Array.isArray(attributes?.layers) && attributes.layers.length > 0) {
      allowed = normalizeGarmentLayers(attributes.layers);
    } else if (attributes?.layer !== undefined) {
      allowed = normalizeGarmentLayers([attributes.layer]);
    } else {
      allowed = [defaultLayer];
    }
    if (allowed.length === 0) allowed = [defaultLayer];
    const explicit = attributes?.layer;
    const preferred = allowed.includes(explicit)
      ? explicit
      : allowed.includes(defaultLayer)
        ? defaultLayer
        : allowed[allowed.length - 1];
    return { allowed, preferred };
  }

  /** 把可穿层次写回属性：多层写 layers，单层只写 layer；优先层尽量保持原值。 */
  function setGarmentLayers(attributes, category, values) {
    const defaultLayer = defaultLayerOf(category);
    const allowed = normalizeGarmentLayers(values);
    if (allowed.length === 0) return;
    const oldLayer = attributes.layer;
    const preferred = allowed.includes(oldLayer)
      ? oldLayer
      : allowed.includes(defaultLayer)
        ? defaultLayer
        : allowed[allowed.length - 1];
    delete attributes.layer;
    delete attributes.layers;
    if (allowed.length > 1) {
      attributes.layers = allowed;
      attributes.layer = preferred;
    } else {
      attributes.layer = allowed[0];
    }
  }

  /** 徽标/摘要展示用：没有层次字段时不显示默认层。 */
  function garmentLayerText(attributes) {
    if (!attributes) return '';
    const layers = Array.isArray(attributes.layers) && attributes.layers.length > 1
      ? normalizeGarmentLayers(attributes.layers)
      : attributes.layer !== undefined
        ? normalizeGarmentLayers([attributes.layer])
        : [];
    return layers.map((value) => GARMENT_LAYER_LABELS[value] ?? '').filter(Boolean).join(' / ');
  }

  function garmentAttributeOptionLabel(field, value) {
    const found = field.options.find(([optionValue]) => optionValue === String(value));
    return found ? found[1] : '';
  }

  function hasGarmentAttributes(attributes) {
    return Boolean(attributes && Object.keys(attributes).length > 0);
  }

  /**
   * 生成「版型与叠穿」控件，直接修改传入的 attributes 对象；
   * 按品类只显示适用的版型 / 袜类字段，并清掉不适用的字段；
   * 上装/外套额外显示可多选的“可穿层次”，没有可编辑项的品类隐藏整个编辑区。
   */
  function fillGarmentAttributeControls(container, attributes, options = {}) {
    container.textContent = '';
    const category = typeof options.category === 'string' ? options.category : '';
    const upper = isUpperBodyCategory(category);
    const allowedKeys = attributeFieldsForCategory(category);
    if (category && !upper) {
      delete attributes.layer;
      delete attributes.layers;
    }
    if (category) {
      for (const key of GARMENT_ATTRIBUTE_FIELD_KEYS) {
        if (!allowedKeys.includes(key)) delete attributes[key];
      }
    }
    if (!upper && allowedKeys.length === 0 && attributes?.occluded !== true) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const details = document.createElement('details');
    details.className = 'garment-attributes-editor';
    if (options.open || hasGarmentAttributes(attributes)) details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = allowedKeys.some((key) => key.startsWith('sock'))
      ? '袜类属性'
      : allowedKeys.some((key) => key.startsWith('scarf'))
        ? '围巾属性'
        : allowedKeys.some((key) => key.startsWith('tie'))
          ? '领带属性'
          : allowedKeys.some((key) => key === 'heelHeight' || key === 'bootShaftHeight')
            ? '鞋类属性'
            : upper
              ? '版型与叠穿'
              : '版型属性';
    details.append(summary);

    if (upper) {
      const profile = resolveLayerProfile(category, attributes);
      const layerField = el('div', 'garment-layer-field');
      layerField.append(el('span', 'garment-layer-label', '可穿层次'));
      const chips = el('div', 'chips garment-layer-chips');
      chips.setAttribute('role', 'group');
      chips.setAttribute('aria-label', '可穿层次（可多选）');
      let selected = [...profile.allowed];
      for (const [value, label] of GARMENT_LAYER_OPTIONS) {
        const button = el('button', 'chip', label);
        button.type = 'button';
        button.classList.toggle('active', selected.includes(value));
        button.setAttribute('aria-pressed', String(selected.includes(value)));
        button.addEventListener('click', () => {
          if (selected.includes(value)) {
            if (selected.length === 1) return;
            selected = selected.filter((item) => item !== value);
          } else {
            selected = normalizeGarmentLayers([...selected, value]);
          }
          setGarmentLayers(attributes, category, selected);
          if (options.onLayerChange) options.onLayerChange();
          if (options.onChange) options.onChange();
          const next = resolveLayerProfile(category, attributes);
          for (const chip of chips.querySelectorAll('.chip')) {
            const chipValue = Number(chip.dataset.layer);
            chip.classList.toggle('active', next.allowed.includes(chipValue));
            chip.setAttribute('aria-pressed', String(next.allowed.includes(chipValue)));
          }
        });
        button.dataset.layer = String(value);
        chips.append(button);
      }
      layerField.append(chips);
      details.append(layerField);
    }

    const grid = el('div', 'garment-attr-grid');
    for (const field of GARMENT_ATTRIBUTE_FIELDS) {
      if (!allowedKeys.includes(field.key)) continue;
      const label = document.createElement('label');
      label.append(field.label);
      const select = document.createElement('select');
      select.setAttribute('data-garment-attribute', field.key);
      select.setAttribute('aria-label', field.label);
      const unknown = document.createElement('option');
      unknown.value = '';
      unknown.textContent = '未知';
      select.append(unknown);
      for (const [optionValue, optionLabel] of field.options) {
        const option = document.createElement('option');
        option.value = optionValue;
        option.textContent = optionLabel;
        select.append(option);
      }
      const current = attributes?.[field.key];
      select.value = current === undefined ? '' : String(current);
      if (field.key === 'backHemLandmark') select.disabled = attributes?.hemShape !== 'high-low';
      if (field.key === 'slitLandmark') select.disabled = !attributes?.slit || attributes.slit === 'none';
      select.addEventListener('change', () => {
        if (select.value === '') delete attributes[field.key];
        else attributes[field.key] = field.numeric ? Number(select.value) : select.value;
        // 依赖字段只在主字段成立时保留；界面同步清空，避免提交无效组合。
        if (field.key === 'hemShape' && select.value !== 'high-low') delete attributes.backHemLandmark;
        if (field.key === 'slit' && (!select.value || select.value === 'none')) delete attributes.slitLandmark;
        if (field.key === 'hemShape' || field.key === 'slit') {
          for (const dependent of grid.querySelectorAll('select[data-garment-attribute]')) {
            const key = dependent.getAttribute('data-garment-attribute');
            if (key === 'backHemLandmark' || key === 'slitLandmark') {
              dependent.value = attributes?.[key] === undefined ? '' : String(attributes[key]);
            }
            if (key === 'backHemLandmark') dependent.disabled = attributes?.hemShape !== 'high-low';
            if (key === 'slitLandmark') dependent.disabled = !attributes?.slit || attributes.slit === 'none';
          }
        }
        if (options.onChange) options.onChange();
      });
      label.append(select);
      grid.append(label);
    }
    if (grid.childElementCount > 0) details.append(grid);
    if (attributes?.occluded) {
      const hintLabel = document.createElement('label');
      hintLabel.className = 'garment-reconstruction-hint';
      hintLabel.append('补全说明（可选）');
      const hintInput = document.createElement('input');
      hintInput.type = 'text';
      hintInput.maxLength = 200;
      hintInput.value = attributes.reconstructionHint || '';
      hintInput.placeholder = '例如：纯白衬衫，不要羊毛内衬、不要格纹';
      hintInput.setAttribute('aria-label', '补全说明（可选）');
      hintInput.addEventListener('input', () => {
        if (hintInput.value.trim()) attributes.reconstructionHint = hintInput.value;
        else delete attributes.reconstructionHint;
        if (options.onChange) options.onChange();
      });
      hintLabel.append(hintInput);
      details.append(hintLabel);
    }
    container.append(details);
  }

  /** 徽标：被遮挡、可穿层次、含推断部分。 */
  function appendGarmentAttributeBadges(container, attributes) {
    if (!attributes) return;
    const badges = [];
    if (attributes.occluded) {
      const occluder = occluderName(attributes);
      badges.push(occluder ? `被${occluder}遮挡` : '被遮挡');
    }
    const layers = garmentLayerText(attributes);
    if (layers) badges.push(layers);
    if (attributes.reconstructed) badges.push('含推断部分');
    for (const badge of badges.filter(Boolean)) {
      container.append(el('span', 'tag tag-attr', badge));
    }
  }

  /** 详情页的版型文字摘要。 */
  function garmentAttributesSummary(attributes) {
    if (!attributes) return '';
    const parts = [];
    for (const field of GARMENT_ATTRIBUTE_FIELDS) {
      const value = attributes[field.key];
      if (value === undefined) continue;
      const label = garmentAttributeOptionLabel(field, value);
      if (label) parts.push(`${field.label} ${label}`);
    }
    const layers = garmentLayerText(attributes);
    if (layers) parts.unshift(layers);
    if (attributes.occluded) {
      const occluder = occluderName(attributes);
      parts.push(occluder ? `被${occluder}遮挡` : '被遮挡');
    }
    if (attributes.visibleParts?.length) parts.push(`可见部位 ${attributes.visibleParts.join(', ')}`);
    if (attributes.reconstructionHint) parts.push(`补全说明 ${attributes.reconstructionHint}`);
    if (attributes.reconstructed) parts.push('含推断部分');
    return parts.filter(Boolean).join(' · ');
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
        syncImageSizeChoice();
        renderImageSizePicker();
        syncComboOptions();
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
      $('model-line').textContent = `当前模型：${relay.model} · ${relay.version}`;
    } else {
      $('model-line').textContent = relay
        ? `试衣模型：${relay.model} · ${relay.version} · ${relay.baseUrl}${relay.overrideActive ? ' · 本机设置' : ''}${relay.keyConfigured ? '' : ' · 中转 Key 未配置'}`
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
        ? `本月已花 ${money(spent)}`
        : `本月已花 ${money(spent)} / 上限 ${money(cap)}`;
      budgetEl.append(el('span', 'muted', label));
    } else {
      budgetEl.append(el('span', 'muted', `已花 ${money(spent)}`));
    }

    $('limit-hint').textContent = `单品照最多 ${state.maxGarments} 件；连衣裙可搭配配饰、袜子和鞋，整套造型还能另搭包、眼镜和假发`;
    syncPhotoImportEntry();
  }

  // ---------- 模特与姿势 ----------

  function currentModel() {
    return state.models.find((item) => item.id === state.personId);
  }

  /** 写操作互斥：仅在提交试衣请求或衣柜写入中锁定；后台试衣任务在跑不锁其他动作。 */
  function wardrobeLocked() {
    return Boolean(state.busy || state.wardrobeMutating);
  }

  /** 正在生成中的后台试衣任务（没有则返回 undefined）。 */
  function activeTryonJob() {
    return state.tryonJobs.find((job) => job && job.status === 'running');
  }

  function latestTryonJob() {
    return state.tryonJobs.length > 0 ? state.tryonJobs[state.tryonJobs.length - 1] : undefined;
  }

  /** 棚拍模特可用全部 6 个预设；原图模特沿用原来的 5 个（不含 studioOnly）。 */
  function modelPresets(model) {
    return state.presets.filter((preset) => (model?.style === 'studio' ? true : !preset.studioOnly));
  }

  /** 导入弹窗的棚拍勾选项：按当前凭证决定是否可用。 */
  function syncStudioOption() {
    const checkbox = $('model-studio');
    const costEl = $('model-studio-cost');
    if (!checkbox || !costEl) return;
    const relay = state.relay;
    let disabled = false;
    let text = '';
    if (!relay || (!state.hosted && !relay.keyConfigured)) {
      disabled = true;
      text = state.hosted
        ? '暂时不能生成棚拍套图；请联系管理员检查服务端配置（仍可不勾选保存原图）。'
        : '中转 Key 未配置，暂时不能生成棚拍套图；点右上角“模型设置”填写后即可（仍可不勾选保存原图）。';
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
      pick.setAttribute('aria-pressed', String(selected));
      const activeJob = modelActiveJob(model.id);
      const jobText = activeJob ? `生成中 ${poseJobDone(activeJob)}/${activeJob.items.length}` : '';
      if (cover) {
        const img = el('img');
        img.src = cover.mediaUrl;
        img.alt = model.name;
        img.loading = 'lazy';
        pick.append(img);
      } else {
        pick.append(el('div', 'model-pending', jobText || '等待生成'));
      }
      const body = el('div', 'card-body');
      const nameRow = el('div', 'model-name-row');
      nameRow.append(el('div', 'card-name', model.name));
      nameRow.append(el('span', `badge ${model.builtin ? 'builtin' : 'custom'}`, model.builtin ? '内置' : '我的'));
      const note = activeJob
        ? jobText
        : model.poses.length > 0
          ? `${model.poses.length} 个姿势`
          : model.style === 'studio' ? '等待生成…' : '暂无姿势';
      const genderLabel = model.gender === 'male' ? '男' : model.gender === 'female' ? '女' : '';
      body.append(nameRow, el('div', 'card-note', genderLabel ? `${note} · ${genderLabel}` : note));
      pick.append(body);
      pick.addEventListener('click', () => selectModel(model));
      wrap.append(pick);

      if (!model.builtin) {
        const genderSelect = el('select', 'model-gender-select');
        genderSelect.setAttribute('aria-label', `${model.name} 的性别`);
        genderSelect.title = '用于买前试搭筛选搭配单品；内置男/女模特自动带性别。';
        for (const [value, label] of [['', '性别未设置'], ['female', '女'], ['male', '男']]) {
          const option = el('option', '', label);
          option.value = value;
          genderSelect.append(option);
        }
        genderSelect.value = model.gender || '';
        genderSelect.addEventListener('click', (event) => event.stopPropagation());
        genderSelect.addEventListener('change', async () => {
          const previous = model.gender || '';
          const next = genderSelect.value;
          genderSelect.disabled = true;
          try {
            const response = await apiFetch(`/api/models/${encodeURIComponent(model.id)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ gender: next }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
            if (data.budget) {
              state.budget = data.budget;
              renderHeader();
            }
            const index = state.models.findIndex((item) => item.id === model.id);
            if (index >= 0) state.models[index] = data.model;
            renderModels();
            if (state.prebuySet) renderPrebuy();
          } catch (error) {
            genderSelect.value = previous;
            genderSelect.disabled = false;
            showError(error instanceof Error ? error.message : String(error));
          }
        });
        wrap.append(genderSelect);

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
    const listState = captureListState(posesEl);
    posesEl.textContent = '';
    if (!model) {
      posePanel.hidden = true;
      return;
    }
    posePanel.hidden = false;
    const active = selectedPose(model);
    $('pose-panel-title').textContent = `${model.name} 的姿势 · ${model.poses.length}`;
    $('pose-open').hidden = model.builtin;

    const faceDetailOpen = $('face-detail-open');
    const faceDetailHint = $('face-detail-hint');
    const canOptimizeFace = !model.builtin;
    faceDetailOpen.hidden = !canOptimizeFace;
    faceDetailOpen.title = model.faceDetailReady
      ? '已保存面部细节，可再次点击重新框选调整'
      : '当前还没有自动裁好面部细节，点击手动框选头部';
    // 旧模特或自动定位失败时，提示可以手动优化。
    if (faceDetailHint) {
      const needsFace = canOptimizeFace && !model.faceDetailReady;
      faceDetailHint.hidden = !needsFace || model.poses.length === 0;
      faceDetailHint.textContent = needsFace
        ? '这张原图还没有自动裁出面部细节，建议点“优化面部细节”框选整个头部和脸。'
        : '';
    }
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
      pick.dataset.focusKey = `pose:${model.id}:${pose.id}`;
      pick.setAttribute('aria-pressed', String(active?.id === pose.id));
      const img = el('img');
      img.src = pose.mediaUrl;
      img.alt = pose.label;
      img.loading = 'lazy';
      const caption = el('span', 'pose-label');
      caption.textContent = pose.label;
      // 自定义动作的完整描述放进 title，缩略图标签只显示截断名。
      if (pose.customPrompt) {
        caption.title = pose.customPrompt;
        pick.title = pose.customPrompt;
      }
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
          const confirmText = pose.presetId === IMPORTED_POSE_PRESET_ID
            ? `删除导入的姿势“${pose.label}”？删除后需要重新导入才能恢复，不影响模特原图。`
            : `删除姿势“${pose.label}”？之后可以重新生成一版。`;
          if (!window.confirm(confirmText)) return;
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
    restoreListState(posesEl, listState);
  }

  // ---------- 优化面部细节：手动框选原图脸部区域 ----------

  const FACE_DEFAULT_BOX = [300, 40, 700, 440];
  const FACE_MIN_BOX = 40;
  const faceDetailModal = $('face-detail-modal');
  const faceDetailImg = $('face-detail-img');
  const faceDetailStage = $('face-detail-stage');
  const faceDetailBoxEl = $('face-detail-box');
  const faceDetailStatus = $('face-detail-status');
  const faceDetailError = $('face-detail-error');
  const faceDetailSave = $('face-detail-save');
  const faceDetailOpen = $('face-detail-open');
  let faceCropModelId = null;
  let faceCropBox = [...FACE_DEFAULT_BOX];
  let faceCropDrag = null;
  let faceCropSaving = false;
  let faceCropLoadToken = 0;

  function isValidFaceBox(value) {
    if (!Array.isArray(value) || value.length !== 4) return false;
    if (!value.every((item) => typeof item === 'number' && Number.isFinite(item))) return false;
    const [x0, y0, x1, y1] = value;
    return x0 >= 0 && y0 >= 0 && x1 <= 1000 && y1 <= 1000
      && x1 - x0 >= 20 && y1 - y0 >= 20;
  }

  function clampNumber(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function renderFaceCropBox() {
    if (!isValidFaceBox(faceCropBox)) {
      faceDetailBoxEl.hidden = true;
      return;
    }
    const [x0, y0, x1, y1] = faceCropBox;
    faceDetailBoxEl.hidden = false;
    faceDetailBoxEl.style.left = `${x0 / 10}%`;
    faceDetailBoxEl.style.top = `${y0 / 10}%`;
    faceDetailBoxEl.style.width = `${(x1 - x0) / 10}%`;
    faceDetailBoxEl.style.height = `${(y1 - y0) / 10}%`;
  }

  function openFaceDetailModal(model) {
    faceCropModelId = model.id;
    faceCropBox = isValidFaceBox(model.faceDetailBox)
      ? model.faceDetailBox.slice(0, 4)
      : [...FACE_DEFAULT_BOX];
    faceCropDrag = null;
    faceCropSaving = false;
    faceDetailError.hidden = true;
    faceDetailError.textContent = '';
    faceDetailSave.disabled = false;
    faceDetailSave.textContent = '保存面部细节';
    faceDetailStatus.textContent = '正在加载原图…';
    faceDetailBoxEl.hidden = true;
    faceDetailImg.removeAttribute('src');
    const token = ++faceCropLoadToken;
    faceDetailImg.onload = () => {
      if (token !== faceCropLoadToken) return;
      faceDetailStatus.textContent = '拖动方框选中人物整个头部和脸，拖四角可缩放；框外区域会变暗。';
      renderFaceCropBox();
    };
    faceDetailImg.onerror = () => {
      if (token !== faceCropLoadToken) return;
      faceDetailStatus.textContent = '';
      faceDetailError.textContent = '原图加载失败，请稍后重试。';
      faceDetailError.hidden = false;
      faceDetailSave.disabled = true;
      faceDetailBoxEl.hidden = true;
    };
    faceDetailImg.src = `/media/model/${encodeURIComponent(model.id)}/face-source?t=${Date.now()}`;
    openModalEl(faceDetailModal);
  }

  function faceCropPointerRect() {
    const rect = faceDetailImg.getBoundingClientRect();
    return {
      width: Math.max(rect.width, 1),
      height: Math.max(rect.height, 1),
    };
  }

  function beginFaceCropDrag(event, mode) {
    if (faceCropSaving || faceDetailBoxEl.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    faceCropDrag = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      box: faceCropBox.slice(),
    };
    if (typeof faceDetailBoxEl.setPointerCapture === 'function') {
      faceDetailBoxEl.setPointerCapture(event.pointerId);
    }
  }

  faceDetailBoxEl.addEventListener('pointerdown', (event) => {
    const handle = event.target && event.target.closest
      ? event.target.closest('[data-handle]')
      : null;
    beginFaceCropDrag(event, handle ? handle.dataset.handle : 'move');
  });

  faceDetailBoxEl.addEventListener('pointermove', (event) => {
    const drag = faceCropDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const rect = faceCropPointerRect();
    const dx = ((event.clientX - drag.startX) / rect.width) * 1000;
    const dy = ((event.clientY - drag.startY) / rect.height) * 1000;
    let [x0, y0, x1, y1] = drag.box;
    if (drag.mode === 'move') {
      const width = x1 - x0;
      const height = y1 - y0;
      x0 = clampNumber(x0 + dx, 0, 1000 - width);
      y0 = clampNumber(y0 + dy, 0, 1000 - height);
      x1 = x0 + width;
      y1 = y0 + height;
    } else {
      if (drag.mode.includes('w')) x0 = clampNumber(x0 + dx, 0, x1 - FACE_MIN_BOX);
      if (drag.mode.includes('e')) x1 = clampNumber(x1 + dx, x0 + FACE_MIN_BOX, 1000);
      if (drag.mode.includes('n')) y0 = clampNumber(y0 + dy, 0, y1 - FACE_MIN_BOX);
      if (drag.mode.includes('s')) y1 = clampNumber(y1 + dy, y0 + FACE_MIN_BOX, 1000);
    }
    faceCropBox = [x0, y0, x1, y1];
    renderFaceCropBox();
  });

  function endFaceCropDrag(event) {
    if (!faceCropDrag || faceCropDrag.pointerId !== event.pointerId) return;
    if (typeof faceDetailBoxEl.releasePointerCapture === 'function'
      && faceDetailBoxEl.hasPointerCapture?.(event.pointerId)) {
      faceDetailBoxEl.releasePointerCapture(event.pointerId);
    }
    faceCropDrag = null;
  }
  faceDetailBoxEl.addEventListener('pointerup', endFaceCropDrag);
  faceDetailBoxEl.addEventListener('pointercancel', endFaceCropDrag);

  faceDetailBoxEl.addEventListener('keydown', (event) => {
    if (faceCropSaving || faceDetailBoxEl.hidden) return;
    const step = event.shiftKey ? 20 : 8;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowDown') dy = step;
    else return;
    event.preventDefault();
    let [x0, y0, x1, y1] = faceCropBox;
    const width = x1 - x0;
    const height = y1 - y0;
    x0 = clampNumber(x0 + dx, 0, 1000 - width);
    y0 = clampNumber(y0 + dy, 0, 1000 - height);
    faceCropBox = [x0, y0, x0 + width, y0 + height];
    renderFaceCropBox();
  });

  faceDetailOpen.addEventListener('click', () => {
    const model = currentModel();
    if (!model || model.builtin) return;
    openFaceDetailModal(model);
  });

  faceDetailSave.addEventListener('click', async () => {
    if (!faceCropModelId || faceCropSaving) return;
    const model = state.models.find((item) => item.id === faceCropModelId);
    if (!model) {
      closeModalEl(faceDetailModal);
      return;
    }
    faceCropSaving = true;
    faceCropDrag = null;
    faceDetailSave.disabled = true;
    faceDetailSave.textContent = '保存中…';
    faceDetailError.hidden = true;
    faceDetailError.textContent = '';
    try {
      const response = await apiFetch(`/api/models/${encodeURIComponent(model.id)}/face-detail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ box: faceCropBox }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
      model.faceDetailReady = true;
      model.faceDetailBox = Array.isArray(data.faceDetailBox) ? data.faceDetailBox : faceCropBox.slice();
      closeModalEl(faceDetailModal);
      renderPoses();
    } catch (error) {
      faceDetailError.textContent = error instanceof Error ? error.message : String(error);
      faceDetailError.hidden = false;
    } finally {
      faceCropSaving = false;
      faceDetailSave.disabled = false;
      faceDetailSave.textContent = '保存面部细节';
    }
  });

  // 关闭弹窗时清掉加载令牌，防止迟到的原图回调改到已关闭的弹窗。
  faceDetailModal.addEventListener('click', (event) => {
    if (event.target.closest && event.target.closest('[data-close="face-detail-modal"]')) {
      faceCropLoadToken += 1;
    }
  });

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
    openModalEl($('model-import-modal'));
  });

  // ---------- 选择规则 ----------

  function isAccessoryCategory(category) {
    return state.accessoryCategories.has(category);
  }

  /** 衣柜条目的试衣类别：按细分反推，未知细分回落到存储的 category。 */
  function categoryOfWardrobeItem(item) {
    return subcategoryOf(item.subcategory)?.category ?? item.category;
  }

  const layerPlanner = window.FittingRoomLayerPlan;
  const SOCKS_LAYERING_LIMIT = 2;
  const SOCKS_LAYERING_LIMIT_MESSAGE = `袜子最多叠穿 ${SOCKS_LAYERING_LIMIT} 件，请先取消一件`;

  /** 整套造型已经包含衣服、鞋袜、帽子、首饰、围巾、领带和假发；包、眼镜和假发可以另搭（假发会替换自带发型）。 */
  function isCostumeCompanionCategory(category) {
    return category === 'bags' || category === 'glasses' || category === 'wigs';
  }

  const COSTUME_COMPANION_SLOTS = new Set(['accessory:bags', 'accessory:glasses', 'accessory:wigs']);

  /** 非上装品类的槽位：配饰按品类各占一个，其余按品类；上装层次由层次求解器处理。 */
  function slotOfCategory(category) {
    if (category === 'dresses') return 'dress';
    if (category === 'costume') return 'costume';
    if (category === 'bottoms') return 'bottom';
    if (category === 'shoes') return 'shoes';
    if (isAccessoryCategory(category)) return `accessory:${category}`;
    return `category:${category}`;
  }

  /**
   * 非上装槽位是否互斥；连衣裙与服务端一致：可与配饰、袜子、鞋同选，和上装/下装/整套搭配互斥。
   * 整套造型独占：除了包、眼镜和假发，和所有品类（含另一套整套造型）互斥。
   */
  function slotsConflict(a, b) {
    if (a === b) return true;
    if (a === 'costume' || b === 'costume') {
      const other = a === 'costume' ? b : a;
      return !COSTUME_COMPANION_SLOTS.has(other);
    }
    if (a === 'dress') return b === 'bottom' || b === 'category:tops_and_bottoms';
    if (b === 'dress') return a === 'bottom' || a === 'category:tops_and_bottoms';
    return false;
  }

  /** 当前所有选中项（内置、衣柜、上传），带试衣类别和属性。 */
  function selectionEntries() {
    const entries = [];
    for (const id of state.garmentIds) {
      const garment = state.garments.find((item) => item.id === id);
      if (garment) {
        const entry = {
          kind: 'builtin',
          id,
          category: garment.category,
          subcategory: garment.subcategory,
          attributes: garment.garmentAttributes,
        };
        entry.key = selectionEntryKey(entry);
        entries.push(entry);
      }
    }
    for (const id of state.wardrobeIds) {
      const item = wardrobeItemById(id);
      if (item) {
        const entry = {
          kind: 'wardrobe',
          id,
          category: categoryOfWardrobeItem(item),
          subcategory: item.subcategory,
          attributes: item.garmentAttributes,
        };
        entry.key = selectionEntryKey(entry);
        entries.push(entry);
      }
    }
    if (state.upload) {
      const sub = subcategoryOf(state.upload.subcategory);
      if (sub) {
        const entry = {
          kind: 'upload',
          id: undefined,
          category: sub.category,
          subcategory: sub.id,
          attributes: state.upload.garmentAttributes,
        };
        entry.key = selectionEntryKey(entry);
        entries.push(entry);
      }
    }
    return entries;
  }

  function selectedUpperEntries() {
    return selectionEntries().filter((entry) => isUpperBodyCategory(entry.category));
  }

  /** 袜类叠穿排名：覆盖越大排名越高（连裤袜在内、短袜在外）；未知排最外。 */
  function sockLayerRankOf(entry) {
    const lengths = Array.isArray(state.sockLayering?.lengths) ? state.sockLayering.lengths : [];
    const defaults = state.sockLayering?.defaultLengths ?? {};
    const length = entry.attributes?.sockLength ?? defaults[entry.subcategory];
    return typeof length === 'string' ? lengths.indexOf(length) : -1;
  }

  function selectedSockEntries() {
    return selectionEntries().filter((entry) => entry.category === 'socks');
  }

  /** 已选袜子从内到外排序；同筒长保持选择顺序。 */
  function orderedSockEntries() {
    return selectedSockEntries()
      .map((entry, index) => ({ entry, index, rank: sockLayerRankOf(entry) }))
      .sort((a, b) => b.rank - a.rank || a.index - b.index)
      .map((item) => item.entry);
  }

  function selectedCategories() {
    return selectionEntries().map((entry) => entry.category);
  }

  function totalGarments() {
    return state.garmentIds.size + state.wardrobeIds.size + (state.upload ? 1 : 0);
  }

  /** 非上装/连衣裙/整套造型与现有选择的基础冲突；上装之间的层次冲突交给求解器，袜子之间允许叠穿。 */
  function baseConflictEntries(category, exclude) {
    const targetUpper = isUpperBodyCategory(category);
    const targetSlot = slotOfCategory(category);
    return selectionEntries().filter((entry) => {
      if (exclude && exclude(entry)) return false;
      // 袜子之间不互斥，最多 2 件由 planSelectionAddition 统一限制。
      if (category === 'socks' && entry.category === 'socks') return false;
      if (category === 'costume') return !isCostumeCompanionCategory(entry.category);
      if (targetUpper) return entry.category === 'dresses' || entry.category === 'costume';
      if (category === 'dresses') {
        return isUpperBodyCategory(entry.category) || slotsConflict(targetSlot, slotOfCategory(entry.category));
      }
      if (isUpperBodyCategory(entry.category)) return false;
      return slotsConflict(targetSlot, slotOfCategory(entry.category));
    });
  }

  /** 生成层次求解器的当前输入：清理失效的手动层，旧自动层仅在不越界时作为保持目标。 */
  function buildUpperPlannerItems(entries) {
    const items = [];
    for (const entry of entries) {
      const profile = resolveLayerProfile(entry.category, entry.attributes);
      if (!profile) continue;
      let fixed = state.layerOverrides.get(entry.key);
      if (fixed !== undefined && !profile.allowed.includes(fixed)) {
        state.layerOverrides.delete(entry.key);
        fixed = undefined;
      }
      let previous = state.resolvedLayers.get(entry.key);
      if (previous !== undefined && !profile.allowed.includes(previous)) previous = undefined;
      items.push({
        key: entry.key,
        allowed: profile.allowed,
        preferred: profile.preferred,
        ...(previous !== undefined ? { previous } : {}),
        ...(fixed !== undefined ? { fixed } : {}),
      });
    }
    return items;
  }

  /** 选择变化后清掉已离开选择、或不再属于可穿层次的层次记录。 */
  function cleanupLayerState() {
    const upperEntries = selectedUpperEntries();
    const byKey = new Map(upperEntries.map((entry) => [entry.key, entry]));
    for (const key of [...state.resolvedLayers.keys()]) {
      const entry = byKey.get(key);
      const profile = entry ? resolveLayerProfile(entry.category, entry.attributes) : undefined;
      if (!profile || !profile.allowed.includes(state.resolvedLayers.get(key))) {
        state.resolvedLayers.delete(key);
      }
    }
    for (const key of [...state.layerOverrides.keys()]) {
      const entry = byKey.get(key);
      const profile = entry ? resolveLayerProfile(entry.category, entry.attributes) : undefined;
      if (!profile || !profile.allowed.includes(state.layerOverrides.get(key))) {
        state.layerOverrides.delete(key);
      }
    }
  }

  function applyLayerPlacement(placement) {
    if (!placement) return;
    for (const [key, layer] of Object.entries(placement)) {
      state.resolvedLayers.set(key, layer);
    }
  }

  /** 去掉选中的单品并清理它的临时层次；返回是否清掉了上传位。 */
  function dropSelectionEntries(entries) {
    let uploadDropped = false;
    for (const entry of entries) {
      if (entry.kind === 'builtin') state.garmentIds.delete(entry.id);
      else if (entry.kind === 'wardrobe') state.wardrobeIds.delete(entry.id);
      else {
        state.upload = undefined;
        uploadDropped = true;
      }
      state.resolvedLayers.delete(entry.key);
      state.layerOverrides.delete(entry.key);
      state.fitAdjustments.delete(entry.key);
    }
    if (uploadDropped) {
      renderUpload();
      renderProductImport();
    }
    return uploadDropped;
  }

  /** 加入/改层会挤掉已有单品时先确认；取消时调用方不得修改任何状态。 */
  function confirmSelectionReplacement(actionLabel, victims) {
    if (!victims || victims.length === 0) return true;
    const names = victims.map((entry) => `「${selectionEntryLabel(entry)}」`).join('、');
    return window.confirm(`${actionLabel}将替换已选单品${names}，继续吗？`);
  }

  function selectionNameFor(kind, id) {
    if (kind === 'builtin') return state.garments.find((item) => item.id === id)?.name ?? '内置单品';
    if (kind === 'wardrobe') return wardrobeItemById(id)?.name ?? '衣柜单品';
    return '上传图';
  }

  /**
   * 规划加入一件单品：基础槽位冲突 + 上装层次自动编排。
   * excludeKey 用于替换上传位或重新编排正在编辑的已选单品。
   */
  function planSelectionAddition(category, attributes, incomingKey, options = {}) {
    const excludeKey = options.excludeKey;
    const exclude = excludeKey ? (entry) => entry.key === excludeKey : undefined;
    if (category === 'socks') {
      const existingSocks = selectionEntries().filter(
        (entry) => entry.category === 'socks' && !(exclude && exclude(entry)),
      );
      if (existingSocks.length >= SOCKS_LAYERING_LIMIT) return { victims: [], blocked: 'socks-limit' };
    }
    const baseVictims = baseConflictEntries(category, exclude);
    let plannedDropped = [];
    let placement;

    if (isUpperBodyCategory(category)) {
      const existingUppers = selectedUpperEntries().filter((entry) => entry.key !== excludeKey);
      const profile = resolveLayerProfile(category, attributes);
      if (!profile) return undefined;
      const incoming = { key: incomingKey, allowed: profile.allowed, preferred: profile.preferred };
      if (options.previous !== undefined && profile.allowed.includes(options.previous)) {
        incoming.previous = options.previous;
      }
      if (options.fixed !== undefined && profile.allowed.includes(options.fixed)) {
        incoming.fixed = options.fixed;
      }
      const plan = layerPlanner.planAdd(buildUpperPlannerItems(existingUppers), incoming);
      if (!plan) return undefined;
      placement = plan.placement;
      const droppedKeys = new Set(plan.dropped);
      plannedDropped = existingUppers.filter((entry) => droppedKeys.has(entry.key));
    }

    const victims = [];
    const seen = new Set();
    for (const entry of [...baseVictims, ...plannedDropped]) {
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      victims.push(entry);
    }
    return { victims, placement };
  }

  /** 统一的选择切换逻辑：连衣裙/整套造型/槽位互斥、上装自动编排、受 maxGarments 上限约束。 */
  function toggleSelection(kind, id, category, attributes) {
    if (wardrobeLocked()) return false;
    const set = kind === 'builtin' ? state.garmentIds : state.wardrobeIds;
    if (set.has(id)) {
      const entry = selectionEntries().find(
        (item) => item.kind === kind && (kind === 'upload' || item.id === id),
      );
      if (entry) dropSelectionEntries([entry]);
      else set.delete(id);
      cleanupLayerState();
      clearError();
      return true;
    }
    const incomingKey = `${kind}:${id}`;
    const plan = planSelectionAddition(category, attributes, incomingKey);
    if (!plan) {
      showError('无法安排这件衣服的穿着层次');
      return false;
    }
    if (plan.blocked === 'socks-limit') {
      showError(SOCKS_LAYERING_LIMIT_MESSAGE);
      return false;
    }
    if (totalGarments() - plan.victims.length >= state.maxGarments) {
      showError(`最多同时选择 ${state.maxGarments} 件衣服`);
      return false;
    }
    if (!confirmSelectionReplacement(`加入「${selectionNameFor(kind, id)}」`, plan.victims)) return false;
    if (plan.victims.length > 0) dropSelectionEntries(plan.victims);
    clearError();
    set.add(id);
    applyLayerPlacement(plan.placement);
    cleanupLayerState();
    return true;
  }

  /** 已选衣柜单品改了品类或层次后重新编排；保留仍有效的手动层次，必要时替换其它冲突项。 */
  function reconcileSelectedWardrobeItem(id) {
    if (!state.wardrobeIds.has(id)) return;
    const entry = selectionEntries().find((item) => item.kind === 'wardrobe' && item.id === id);
    if (!entry) return;
    const options = { excludeKey: entry.key };
    if (isUpperBodyCategory(entry.category)) {
      const fixed = state.layerOverrides.get(entry.key);
      const previous = state.resolvedLayers.get(entry.key);
      if (fixed !== undefined) options.fixed = fixed;
      if (previous !== undefined) options.previous = previous;
    }
    const plan = planSelectionAddition(entry.category, entry.attributes, entry.key, options);
    if (!plan || plan.blocked) return;
    if (!confirmSelectionReplacement(`调整「${selectionEntryLabel(entry)}」的品类或层次`, plan.victims)) return;
    if (plan.victims.length > 0) dropSelectionEntries(plan.victims);
    if (isUpperBodyCategory(entry.category)) {
      applyLayerPlacement(plan.placement);
    } else {
      state.resolvedLayers.delete(entry.key);
      state.layerOverrides.delete(entry.key);
    }
    cleanupLayerState();
  }

  /** 新建衣柜单品后自动选中；放不下或超过件数上限时返回 false，不改变已有选择。 */
  function autoSelectWardrobeItem(item) {
    if (!item || state.wardrobeIds.has(item.id)) return true;
    const category = categoryOfWardrobeItem(item);
    const key = `wardrobe:${item.id}`;
    const plan = planSelectionAddition(category, item.garmentAttributes, key);
    if (!plan) return false;
    if (plan.blocked === 'socks-limit') {
      showError(SOCKS_LAYERING_LIMIT_MESSAGE);
      return false;
    }
    if (totalGarments() - plan.victims.length >= state.maxGarments) {
      showError(`最多同时选择 ${state.maxGarments} 件衣服，新衣服未自动选中`);
      return false;
    }
    if (plan.victims.length > 0) {
      const names = plan.victims.map((entry) => `「${selectionEntryLabel(entry)}」`).join('、');
      showError(`新衣服「${item.name}」会替换已选单品${names}，未自动选中`);
      return false;
    }
    state.wardrobeIds.add(item.id);
    applyLayerPlacement(plan.placement);
    cleanupLayerState();
    return true;
  }

  // ---------- 内置衣服 ----------

  function renderGarments() {
    const listState = captureListState(garmentsEl);
    garmentsEl.textContent = '';
    for (const garment of state.garments) {
      const card = el('button', 'card');
      card.type = 'button';
      card.dataset.focusKey = `builtin:${garment.id}`;
      const img = el('img');
      img.src = garment.mediaUrl;
      img.alt = garment.name;
      img.loading = 'lazy';
      const body = el('div', 'card-body');
      body.append(el('div', 'card-name', garment.name), el('div', 'card-note', garment.note));
      card.append(img, body);
      const selected = state.garmentIds.has(garment.id);
      card.classList.toggle('selected', selected);
      card.setAttribute('aria-pressed', String(selected));
      card.addEventListener('click', () => {
        if (!toggleSelection('builtin', garment.id, garment.category, garment.garmentAttributes)) return;
        renderGarments();
        renderWardrobe();
        renderCombo();
        updateStart();
      });
      garmentsEl.append(card);
    }
    restoreListState(garmentsEl, listState);
  }

  // ---------- 衣柜 ----------

  const WARDROBE_PAGE_SIZE = 20;
  let wardrobeSeq = 0;
  let wardrobeSearchTimer;

  function wardrobeView(scope = state.wardrobeScope) {
    return state.wardrobeViews[scope === 'temporary' ? 'temporary' : 'permanent'];
  }

  function wardrobeScopeOfItem(item) {
    return item && item.scope === 'temporary' ? 'temporary' : 'permanent';
  }

  function renderWardrobeCounts() {
    const permanentText = state.wardrobeCounts.permanent > 0 ? `(${state.wardrobeCounts.permanent})` : '';
    const temporaryText = state.wardrobeCounts.temporary > 0 ? `(${state.wardrobeCounts.temporary})` : '';
    for (const id of ['wardrobe-count', 'manage-wardrobe-count']) {
      const node = $(id);
      if (node) node.textContent = permanentText;
    }
    for (const id of ['temporary-wardrobe-count', 'manage-temporary-wardrobe-count']) {
      const node = $(id);
      if (node) node.textContent = temporaryText;
    }
  }

  function applyWardrobeCounts(counts) {
    if (!counts || typeof counts !== 'object') return;
    const permanent = Number(counts.permanent);
    const temporary = Number(counts.temporary);
    if (Number.isFinite(permanent)) state.wardrobeCounts.permanent = Math.max(0, permanent);
    if (Number.isFinite(temporary)) state.wardrobeCounts.temporary = Math.max(0, temporary);
    renderWardrobeCounts();
  }

  function formatWardrobeExpiry(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())} 到期`;
  }

  /** 按 id 取条目：跨范围和分页累积，筛选与标签切换不会丢掉已加载的条目。 */
  function wardrobeItemById(id) {
    return state.wardrobeIndex.get(id);
  }

  /** 旧接口兜底：没有 variants 时把顶层字段当作唯一主配色。 */
  function variantsOfItem(item) {
    if (Array.isArray(item?.variants) && item.variants.length > 0) return item.variants;
    if (!item) return [];
    return [{
      id: 'main',
      color: item.color,
      pattern: item.pattern,
      label: [item.color, item.pattern].filter(Boolean).join(' · ') || '配色 1',
      images: item.images ?? {},
      frontShapeStale: Boolean(item.frontShapeStale),
    }];
  }

  function variantLabelOf(variant, index = 0) {
    if (!variant) return '';
    if (variant.label) return variant.label;
    return [variant.color, variant.pattern].filter(Boolean).join(' · ') || `配色 ${index + 1}`;
  }

  /** 当前预览/所选变体；id 失效时自动回落到主变体，避免删配色后页面留空。 */
  function chosenVariantOf(item) {
    const variants = variantsOfItem(item);
    const chosenId = state.wardrobeVariantChoice.get(item.id);
    const found = variants.find((variant) => variant.id === chosenId);
    if (found) return found;
    if (chosenId) state.wardrobeVariantChoice.delete(item.id);
    return variants[0];
  }

  function chooseWardrobeVariant(itemId, variantId) {
    const item = wardrobeItemById(itemId);
    if (!item || !variantsOfItem(item).some((variant) => variant.id === variantId)) return;
    state.wardrobeVariantChoice.set(itemId, variantId);
    state.wardrobeVariantMenuId = undefined;
    clearWardrobeError();
    renderGarments();
    renderWardrobe();
    renderCombo();
    updateStart();
  }

  /** 单条是否仍属于指定范围及其筛选；仅用于增/改后决定是否留在已加载列表，不用于列表过滤。 */
  function wardrobeItemMatchesView(item, scope = wardrobeScopeOfItem(item)) {
    if (wardrobeScopeOfItem(item) !== scope) return false;
    const view = wardrobeView(scope);
    if (view.filter !== 'all') {
      const itemGroup = groupOf(item.subcategory)?.id ?? item.category;
      if (itemGroup !== view.filter) return false;
    }
    // 精确比对细分 id；未知细分的旧条目不会被具体细分命中，与服务端一致。
    if (view.subcategory !== 'all' && item.subcategory !== view.subcategory) return false;
    const query = view.query.trim().toLowerCase();
    if (!query) return true;
    const haystack = [
      item.brand,
      item.model,
      item.notes,
      item.subcategoryName,
      item.name,
      ...variantsOfItem(item).flatMap((variant) => [variant.color, variant.pattern, variant.label]),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(query);
  }

  /** 服务端已按关键词/大类过滤并倒序排序，这里直接用当前范围已加载列表。 */
  function visibleWardrobeItems() {
    return wardrobeView().items;
  }

  /** 把服务端返回的新衣柜条目并入它所属范围的本地状态；不自动勾选，供保存后刷新视图。 */
  function addWardrobeItemToState(item, counts) {
    const scope = wardrobeScopeOfItem(item);
    const view = wardrobeView(scope);
    state.wardrobeIndex.set(item.id, item);
    view.total += 1;
    if (wardrobeItemMatchesView(item, scope)) {
      view.items.unshift(item);
      view.matched += 1;
    }
    for (const variant of variantsOfItem(item)) {
      const color = variant.color?.trim();
      if (color && !view.colors.includes(color)) {
        view.colors = [...view.colors, color];
      }
    }
    if (counts) {
      applyWardrobeCounts(counts);
    } else {
      state.wardrobeCounts[scope] += 1;
      renderWardrobeCounts();
    }
    syncColorOptions();
  }

  function showWardrobeError(message) {
    // 衣柜有两个界面（试衣快速挑选 / 衣柜管理），错误可能发生在任一边，两边都写。
    for (const id of ['wardrobe-error', 'manage-wardrobe-error']) {
      const node = $(id);
      if (!node) continue;
      node.textContent = message;
      node.hidden = false;
    }
  }

  function clearWardrobeError() {
    for (const id of ['wardrobe-error', 'manage-wardrobe-error']) {
      const node = $(id);
      if (!node) continue;
      node.hidden = true;
      node.textContent = '';
    }
  }

  /**
   * 拉取衣柜：reset=true 从第一页重拉（搜索/品类筛选变化），否则用末条
   * (createdAt, id) 作游标加载下一页。seq 防止旧请求覆盖新结果。
   */
  async function loadWardrobe(reset = true) {
    const seq = ++wardrobeSeq;
    const scope = state.wardrobeScope;
    const view = wardrobeView(scope);
    if (reset) view.loading = true;
    const params = new URLSearchParams();
    params.set('scope', scope);
    const query = view.query.trim();
    if (query) params.set('q', query);
    if (view.filter !== 'all') params.set('category', view.filter);
    if (view.subcategory !== 'all') params.set('subcategory', view.subcategory);
    params.set('limit', String(WARDROBE_PAGE_SIZE));
    if (!reset) {
      const last = view.items[view.items.length - 1];
      if (last) {
        params.set('beforeCreatedAt', last.createdAt);
        params.set('beforeId', last.id);
      }
    }
    const more = $('wardrobe-more');
    const manageMore = $('manage-wardrobe-more');
    if (more) more.disabled = true;
    if (manageMore) manageMore.disabled = true;
    try {
      const response = await apiFetch(`/api/wardrobe?${params.toString()}`);
      if (seq !== wardrobeSeq) return;
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `加载衣柜失败 HTTP ${response.status}`);
      const incoming = Array.isArray(data.items) ? data.items : [];
      const seen = new Set(reset ? [] : view.items.map((item) => item.id));
      if (reset) view.items = [];
      for (const item of incoming) {
        state.wardrobeIndex.set(item.id, item);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        view.items.push(item);
      }
      view.matched = Number(data.matched) || 0;
      view.total = Number(data.total) || 0;
      view.hasMore = Boolean(data.hasMore);
      if (Array.isArray(data.colors)) view.colors = data.colors;
      applyWardrobeCounts(data.counts);
      clearWardrobeError();
      syncColorOptions();
      view.loading = false;
      // 搜索/筛选/切换范围后回到列表顶部；加载更多保留当前滚动位置。
      if (reset) {
        wardrobeGrid.scrollTop = 0;
        if (manageWardrobeGrid) manageWardrobeGrid.scrollTop = 0;
      }
      renderWardrobe();
    } catch (error) {
      if (seq !== wardrobeSeq) return;
      view.loading = false;
      showWardrobeError(error instanceof Error ? error.message : String(error));
      // 失败也要重绘，避免“加载中”把空状态一直藏住。
      renderWardrobe();
    } finally {
      if (seq === wardrobeSeq) {
        if (more) {
          more.disabled = false;
          more.hidden = !view.hasMore;
        }
        if (manageMore) {
          manageMore.disabled = false;
          manageMore.hidden = !view.hasMore;
        }
      }
    }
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
    syncPhotoImportEntry();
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

  /** 卡片右下角的配色切换：4 个以内直接点缩略图，更多时折叠成「+N」列表。 */
  function buildVariantSwitcher(item, variants, shown) {
    if (variants.length <= 1) return null;
    const wrap = el('div', 'variant-switcher');
    const stop = (event) => event.stopPropagation();
    wrap.addEventListener('click', stop);
    wrap.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') state.wardrobeVariantMenuId = undefined;
    });
    const direct = variants.length <= 4 ? variants : variants.slice(0, 3);
    for (const variant of direct) {
      const index = variants.indexOf(variant);
      const button = el('button', 'variant-swatch');
      button.type = 'button';
      button.dataset.focusKey = `variant:${item.id}:${variant.id}`;
      button.classList.toggle('active', variant.id === shown.id);
      button.title = variantLabelOf(variant, index);
      button.setAttribute('aria-label', `切换到 ${variantLabelOf(variant, index)}`);
      button.setAttribute('aria-pressed', String(variant.id === shown.id));
      const img = document.createElement('img');
      img.src = thumbUrl(variant.images.front);
      img.alt = '';
      img.loading = 'lazy';
      button.append(img);
      button.addEventListener('click', () => chooseWardrobeVariant(item.id, variant.id));
      wrap.append(button);
    }
    if (variants.length > 4) {
      const more = el('button', 'variant-swatch variant-more', `+${variants.length - direct.length}`);
      more.type = 'button';
      more.dataset.focusKey = `variant-more:${item.id}`;
      more.setAttribute('aria-label', `查看全部 ${variants.length} 个配色`);
      more.setAttribute('aria-expanded', String(state.wardrobeVariantMenuId === item.id));
      more.addEventListener('click', () => {
        state.wardrobeVariantMenuId = state.wardrobeVariantMenuId === item.id ? undefined : item.id;
        renderWardrobe();
      });
      wrap.append(more);
    }
    if (state.wardrobeVariantMenuId === item.id) {
      const menu = el('div', 'variant-menu');
      variants.forEach((variant, index) => {
        const option = el('button', 'variant-option');
        option.type = 'button';
        option.dataset.focusKey = `variant-option:${item.id}:${variant.id}`;
        option.classList.toggle('active', variant.id === shown.id);
        const img = document.createElement('img');
        img.src = thumbUrl(variant.images.front);
        img.alt = '';
        img.loading = 'lazy';
        option.append(img, el('span', null, variantLabelOf(variant, index)));
        option.addEventListener('click', () => chooseWardrobeVariant(item.id, variant.id));
        menu.append(option);
      });
      wrap.append(menu);
    }
    return wrap;
  }

  /** 往一个 chips 容器里填筛选按钮；试衣快速挑选和衣柜管理各有一组，共用同一份筛选状态。 */
  function fillWardrobeChips(container, options, activeId, focusPrefix, onPick) {
    if (!container) return;
    const saved = captureListState(container);
    container.textContent = '';
    for (const option of options) {
      const chip = el('button', 'chip', option.name);
      chip.type = 'button';
      chip.dataset.focusKey = `${focusPrefix}:${option.id}`;
      const active = activeId === option.id;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-pressed', String(active));
      chip.addEventListener('click', () => onPick(option.id));
      container.append(chip);
    }
    restoreListState(container, saved);
  }

  /** 大类一行；选中具体大类后，下一行出现该组的细分品类（选中「全部」大类时隐藏）。 */
  function renderWardrobeFilters() {
    const view = wardrobeView();
    const options = [{ id: 'all', name: '全部' }, ...state.taxonomy.map((group) => ({ id: group.id, name: group.name }))];
    const group = view.filter === 'all' ? undefined : state.taxonomy.find((entry) => entry.id === view.filter);
    const subOptions = group
      ? [{ id: 'all', name: '全部' }, ...group.subcategories.map((sub) => ({ id: sub.id, name: sub.name }))]
      : [];
    const pickFilter = (id) => {
      view.filter = id;
      view.subcategory = 'all';
      if (state.batchMode) state.batchIds.clear();
      clearWardrobeError();
      renderWardrobeFilters();
      void loadWardrobe(true);
    };
    const pickSub = (id) => {
      view.subcategory = id;
      if (state.batchMode) state.batchIds.clear();
      clearWardrobeError();
      renderWardrobeFilters();
      void loadWardrobe(true);
    };
    for (const target of [wardrobeFilters, manageWardrobeFilters]) {
      fillWardrobeChips(target, options, view.filter, 'filter', pickFilter);
    }
    for (const target of [wardrobeSubfilters, manageWardrobeSubfilters]) {
      if (!target) continue;
      target.hidden = subOptions.length === 0;
      fillWardrobeChips(target, subOptions, view.subcategory, 'subfilter', pickSub);
    }
  }

  /** 试衣快速挑选里的已选摘要 + 衣柜页的「去试衣」入口共用同一份本次试衣选中数量。 */
  function updateTryonSelectionCounts() {
    const count = state.garmentIds.size + state.wardrobeIds.size;
    const quick = $('quick-wardrobe-selected');
    if (quick) {
      quick.hidden = count === 0;
      quick.textContent = count > 0 ? `本次试衣已选 ${count} 件，可在底部“确认组合”里查看` : '';
    }
    const link = $('manage-tryon-link');
    if (link) {
      link.hidden = count === 0;
      link.textContent = count > 0 ? `去试衣 · 已选 ${count} 件` : '去试衣';
    }
  }

  /** 试衣快速挑选里提示衣柜页的搜索词正在生效，并提供一键清除。 */
  function syncQuickQueryNote() {
    const note = $('quick-wardrobe-query-note');
    if (!note) return;
    const query = wardrobeView().query.trim();
    note.hidden = query === '';
    const text = $('quick-wardrobe-query-text');
    if (text) text.textContent = query;
  }

  /** 卡片上的详情 / 编辑 / 存到我的衣柜按钮；两种界面共用。 */
  function buildWardrobeCardActions(item) {
    const actions = el('div', 'card-actions');
    const info = el('button', 'info-btn', '详情');
    info.type = 'button';
    info.disabled = wardrobeLocked();
    info.dataset.focusKey = `info:${item.id}`;
    info.addEventListener('click', (event) => {
      event.stopPropagation();
      if (wardrobeLocked()) return;
      openDetail(item.id);
    });
    const edit = el('button', 'info-btn', '编辑');
    edit.type = 'button';
    edit.disabled = wardrobeLocked();
    edit.dataset.focusKey = `edit:${item.id}`;
    edit.addEventListener('click', (event) => {
      event.stopPropagation();
      if (wardrobeLocked()) return;
      openEditModal(item);
    });
    actions.append(info, edit);
    if (wardrobeScopeOfItem(item) === 'temporary') {
      const promote = el('button', 'info-btn promote-btn', '存到我的衣柜');
      promote.type = 'button';
      promote.disabled = wardrobeLocked();
      promote.dataset.focusKey = `promote:${item.id}`;
      promote.addEventListener('click', (event) => {
        event.stopPropagation();
        if (wardrobeLocked()) return;
        void promoteWardrobeItem(item.id);
      });
      actions.append(promote);
    }
    return actions;
  }

  /**
   * 衣柜卡片。mode='pick' 用于试衣快速挑选（点卡片切换本次试衣选中）；
   * mode='manage' 用于衣柜页（点卡片看详情，批量模式下可勾选），不切换试衣选中。
   */
  function buildWardrobeCard(item, mode) {
    const variants = variantsOfItem(item);
    const shown = chosenVariantOf(item);
    const shownLabel = variantLabelOf(shown, variants.indexOf(shown));
    const batchMode = mode === 'manage' && state.batchMode;
    const card = el('div', 'card wardrobe-card');
    if (batchMode) {
      card.classList.add('batch-mode');
      const selected = state.batchIds.has(item.id);
      card.classList.toggle('batch-selected', selected);
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'batch-check';
      check.checked = selected;
      check.disabled = wardrobeLocked();
      check.dataset.focusKey = `batch:${item.id}`;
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
    }
    const img = el('img');
    img.src = thumbUrl(shown.images.front);
    img.alt = `${item.name} · ${shownLabel}`;
    img.loading = 'lazy';
    const imageWrap = el('div', 'card-image-wrap');
    const body = el('div', 'card-body');
    const appearance = [shown.color, shown.pattern].filter(Boolean).join(' · ');
    body.append(
      el('div', 'card-name', item.name),
      el('div', 'card-note', `${item.subcategoryName ?? ''}${appearance ? ` · ${appearance}` : ''}`),
    );
    if (wardrobeScopeOfItem(item) === 'temporary' && item.expiresAt) {
      const expiry = formatWardrobeExpiry(item.expiresAt);
      if (expiry) body.append(el('div', 'card-note wardrobe-expiry', expiry));
    }
    const badges = el('div', 'card-badges');
    appendGarmentAttributeBadges(badges, item.garmentAttributes);
    if (shown.frontShapeStale) badges.append(el('span', 'tag tag-warn', '单品图版型未同步'));
    if (mode === 'manage' && state.wardrobeIds.has(item.id)) {
      badges.append(el('span', 'tag', '试衣已选'));
    }
    if (badges.childElementCount > 0) body.append(badges);
    const bodyWrap = el('div', 'card-body-wrap');
    if (batchMode) {
      imageWrap.append(img);
      bodyWrap.append(body);
    } else if (mode === 'pick') {
      const selectedNow = state.wardrobeIds.has(item.id);
      card.classList.toggle('selected', selectedNow);
      // 选择语义放在包住图片的真实 button 上，避免 div[role=button] 里再嵌
      // “详情/编辑”和配色按钮这种不合法的嵌套交互控件。
      const selectBtn = el('button', 'card-select');
      selectBtn.type = 'button';
      selectBtn.dataset.focusKey = `wardrobe:${item.id}`;
      selectBtn.setAttribute('aria-pressed', String(selectedNow));
      selectBtn.setAttribute('aria-label', `${item.name} · ${shownLabel}${selectedNow ? '（已选）' : ''}`);
      selectBtn.append(img);
      imageWrap.append(selectBtn);
      const activate = () => {
        state.wardrobeVariantChoice.set(item.id, shown.id);
        if (!toggleSelection('wardrobe', item.id, categoryOfWardrobeItem(item), item.garmentAttributes)) return;
        renderGarments();
        renderWardrobe();
        renderCombo();
        updateStart();
      };
      // 点图片按钮、文字或卡片空白处都能选中；点“详情/编辑/配色”会 stopPropagation，不会误触。
      card.addEventListener('click', activate);
      bodyWrap.append(body, buildWardrobeCardActions(item));
    } else {
      // 管理界面：点卡片看详情，不切换试衣选中；已用于试衣的条目用徽标提示。
      const openBtn = el('button', 'card-select');
      openBtn.type = 'button';
      openBtn.dataset.focusKey = `manage:${item.id}`;
      openBtn.setAttribute('aria-label', `${item.name} · ${shownLabel} · 查看详情`);
      openBtn.append(img);
      imageWrap.append(openBtn);
      card.addEventListener('click', () => {
        if (wardrobeLocked()) return;
        openDetail(item.id);
      });
      bodyWrap.append(body, buildWardrobeCardActions(item));
    }
    card.append(imageWrap, bodyWrap);
    if (!batchMode) {
      const switcher = buildVariantSwitcher(item, variants, shown);
      if (switcher) imageWrap.append(switcher);
    }
    return card;
  }

  /** 试衣页「02 选择衣服」里的快速挑选网格：只做选中/取消，不做批量管理。 */
  function renderPickWardrobeGrid(view, items) {
    const scope = state.wardrobeScope;
    const listState = captureListState(wardrobeGrid);
    const moreBtn = $('wardrobe-more');
    if (moreBtn) moreBtn.hidden = !view.hasMore;
    wardrobeGrid.textContent = '';
    const emptyEl = $('wardrobe-empty');
    // 切换范围后的首次拉取还没回来时不显示“衣柜还是空的”，避免闪一下空状态。
    emptyEl.hidden = view.loading || !(items.length === 0 && view.total === 0);
    emptyEl.textContent = scope === 'temporary'
      ? '临时衣柜还是空的，去“衣柜”页导入一件，7 天后自动清理。'
      : '衣柜还是空的，去“衣柜”页导入第一件。';
    if (items.length === 0 && view.total > 0) {
      const hint = view.subcategory !== 'all'
        ? '这个细分品类下没有匹配的衣服，换个细分品类、大类或关键词试试。'
        : '没有匹配的衣服，换个关键词或品类试试。';
      wardrobeGrid.append(el('p', 'hint', hint));
      restoreListState(wardrobeGrid, listState);
      return;
    }
    for (const item of items) wardrobeGrid.append(buildWardrobeCard(item, 'pick'));
    restoreListState(wardrobeGrid, listState);
  }

  /** 衣柜页的管理网格：搜索、筛选、批量、导入的落点，与快速挑选共用同一份数据。 */
  function renderManageWardrobeGrid(view, items) {
    if (!manageWardrobeGrid) return;
    const scope = state.wardrobeScope;
    const listState = captureListState(manageWardrobeGrid);
    const policy = $('manage-wardrobe-policy');
    if (policy) policy.hidden = scope !== 'temporary';
    const moreBtn = $('manage-wardrobe-more');
    if (moreBtn) moreBtn.hidden = !view.hasMore;
    manageWardrobeGrid.textContent = '';
    const emptyEl = $('manage-wardrobe-empty');
    emptyEl.hidden = view.loading || !(items.length === 0 && view.total === 0);
    emptyEl.textContent = scope === 'temporary'
      ? '临时衣柜还是空的，点“导入衣服”添加一件，7 天后自动清理。'
      : '衣柜还是空的，点“导入衣服”添加第一件。';
    if (items.length === 0 && view.total > 0) {
      const hint = view.subcategory !== 'all'
        ? '这个细分品类下没有匹配的衣服，换个细分品类、大类或关键词试试。'
        : '没有匹配的衣服，换个关键词或品类试试。';
      manageWardrobeGrid.append(el('p', 'hint', hint));
      restoreListState(manageWardrobeGrid, listState);
      return;
    }
    for (const item of items) manageWardrobeGrid.append(buildWardrobeCard(item, 'manage'));
    restoreListState(manageWardrobeGrid, listState);
  }

  /** 衣柜所有界面（试衣快速挑选 + 衣柜管理）的统一刷新入口。 */
  function renderWardrobe() {
    const view = wardrobeView(state.wardrobeScope);
    const items = visibleWardrobeItems();
    // 筛选、搜索或标签变化后，不再可见的批量选择直接丢弃。
    if (state.batchIds.size > 0) {
      const visibleIds = new Set(items.map((item) => item.id));
      for (const id of [...state.batchIds]) {
        if (!visibleIds.has(id)) state.batchIds.delete(id);
      }
    }
    renderWardrobeCounts();
    syncQuickQueryNote();
    renderPickWardrobeGrid(view, items);
    renderManageWardrobeGrid(view, items);
    renderBatchBar();
    updateTryonSelectionCounts();
  }

  /** 删除或缺失后同步本地状态：试衣选择、批量选择、详情、计数、颜色候选和组合预览。 */
  function removeWardrobeItemsLocally(ids, counts) {
    const removed = new Set(ids);
    if (removed.size === 0) return;
    const removedItems = [];
    for (const id of removed) {
      const item = state.wardrobeIndex.get(id);
      if (item) removedItems.push(item);
    }
    for (const scope of ['permanent', 'temporary']) {
      const view = wardrobeView(scope);
      const scopeRemoved = removedItems.filter((item) => wardrobeScopeOfItem(item) === scope);
      view.items = view.items.filter((item) => !removed.has(item.id));
      const matchedGone = scopeRemoved.filter((item) => wardrobeItemMatchesView(item, scope)).length;
      view.matched = Math.max(0, view.matched - matchedGone);
    }
    for (const id of removed) {
      state.wardrobeIndex.delete(id);
      state.wardrobeIds.delete(id);
      state.wardrobeVariantChoice.delete(id);
      if (state.wardrobeVariantMenuId === id) state.wardrobeVariantMenuId = undefined;
      state.batchIds.delete(id);
      state.resolvedLayers.delete(`wardrobe:${id}`);
      state.layerOverrides.delete(`wardrobe:${id}`);
    }
    if (counts) {
      applyWardrobeCounts(counts);
    } else {
      for (const item of removedItems) {
        const scope = wardrobeScopeOfItem(item);
        state.wardrobeCounts[scope] = Math.max(0, state.wardrobeCounts[scope] - 1);
      }
      renderWardrobeCounts();
    }
    for (const scope of ['permanent', 'temporary']) {
      wardrobeView(scope).total = state.wardrobeCounts[scope];
    }
    if (state.detailId && removed.has(state.detailId)) {
      state.detailId = undefined;
      closeModalEl(detailModal);
    }
    syncColorOptions();
    renderGarments();
    renderWardrobe();
    renderCombo();
    updateStart();
  }

  /** 临时单品转长期：保留同一个 id、图片和已选状态，只把它从临时列表移到计数里。 */
  async function promoteWardrobeItem(id) {
    if (wardrobeLocked()) return;
    const item = wardrobeItemById(id);
    if (!item || wardrobeScopeOfItem(item) !== 'temporary') return;
    state.wardrobeMutating = true;
    clearWardrobeError();
    detailError.hidden = true;
    let keepDetail = false;
    renderWardrobe();
    updateStart();
    try {
      const response = await apiFetch(`/api/wardrobe/${encodeURIComponent(id)}/promote`, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || `保存失败 HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const updated = data.item;
      state.wardrobeIndex.set(id, updated);
      const temporaryView = wardrobeView('temporary');
      temporaryView.items = temporaryView.items.filter((entry) => entry.id !== id);
      if (wardrobeItemMatchesView(item, 'temporary')) {
        temporaryView.matched = Math.max(0, temporaryView.matched - 1);
      }
      applyWardrobeCounts(data.counts);
      for (const scope of ['permanent', 'temporary']) {
        wardrobeView(scope).total = state.wardrobeCounts[scope];
      }
      syncColorOptions();
      keepDetail = state.detailId === id && !detailModal.hidden;
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    } catch (error) {
      const status = error && typeof error === 'object' ? error.status : undefined;
      if (status === 404) {
        removeWardrobeItemsLocally([id]);
        showWardrobeError('这件衣服已过期或不存在，已从选择中移除。');
        void loadWardrobe(true);
      } else if (state.detailId === id && !detailModal.hidden) {
        detailError.textContent = error instanceof Error ? error.message : String(error);
        detailError.hidden = false;
      } else {
        showWardrobeError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      state.wardrobeMutating = false;
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
      if (keepDetail && state.detailId === id && !detailModal.hidden) openDetail(id);
    }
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
      removeWardrobeItemsLocally(removed, data.counts);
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

  const wardrobeMoreBtn = $('wardrobe-more');
  if (wardrobeMoreBtn) {
    wardrobeMoreBtn.addEventListener('click', () => {
      void loadWardrobe(false);
    });
  }

  const manageWardrobeMoreBtn = $('manage-wardrobe-more');
  if (manageWardrobeMoreBtn) {
    manageWardrobeMoreBtn.addEventListener('click', () => {
      void loadWardrobe(false);
    });
  }

  // ---------- 临时上传 / 商品链接导入 ----------

  const PRODUCT_LINK_HINT = '支持淘宝 / 天猫、京东商品页链接或手机分享文案；解析后点选一张主图。';
  const PRODUCT_LINK_FALLBACK_HINT = '也可以：电脑右键 / 手机长按保存主图，再用下方“临时上传衣服图”手动上传。';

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
    img.src = state.upload.previewUrl || state.upload.dataUrl;
    img.alt = '上传的衣服图';
    preview.append(img);
  }

  /** 手动上传和链接主图共用：品类校验、连衣裙/整套造型的互斥规则、件数上限；替换上传位不重复占名额。 */
  function applyUploadSelection(next) {
    if (wardrobeLocked()) return false;
    const sub = subcategoryOf(next.subcategory);
    if (!sub) {
      showError('请选择衣服品类');
      $('upload-subcategory').focus();
      return false;
    }
    const isReplacing = Boolean(state.upload);
    // 替换上传位时，旧上传图要被新图替代，既不占名额也不参与冲突。
    const plan = planSelectionAddition(sub.category, undefined, 'upload', {
      excludeKey: isReplacing ? 'upload' : undefined,
    });
    if (!plan) {
      showError('无法安排这件衣服的穿着层次');
      return false;
    }
    if (plan.blocked === 'socks-limit') {
      showError(SOCKS_LAYERING_LIMIT_MESSAGE);
      return false;
    }
    const remaining = totalGarments() - (isReplacing ? 1 : 0) - plan.victims.length;
    if (remaining >= state.maxGarments) {
      showError(`最多同时选择 ${state.maxGarments} 件衣服`);
      return false;
    }
    const replaced = [];
    if (isReplacing) {
      const currentUpload = selectionEntries().find((entry) => entry.kind === 'upload');
      if (currentUpload) replaced.push(currentUpload);
    }
    for (const entry of plan.victims) {
      if (!replaced.some((item) => item.key === entry.key)) replaced.push(entry);
    }
    if (!confirmSelectionReplacement(`加入「上传图（${sub.name}）」`, replaced)) return false;
    if (isReplacing) {
      state.resolvedLayers.delete('upload');
      state.layerOverrides.delete('upload');
    }
    if (plan.victims.length > 0) dropSelectionEntries(plan.victims);
    state.upload = {
      kind: next.kind,
      ...(next.kind === 'import'
        ? { assetId: next.assetId, previewUrl: next.previewUrl }
        : { dataUrl: next.dataUrl, previewUrl: next.dataUrl }),
      filename: next.filename,
      subcategory: next.subcategory,
    };
    applyLayerPlacement(plan.placement);
    cleanupLayerState();
    clearError();
    renderGarments();
    renderWardrobe();
    renderUpload();
    renderCombo();
    updateStart();
    return true;
  }

  function renderProductImport() {
    const statusEl = $('product-link-status');
    const resultsEl = $('product-link-results');
    const button = $('product-link-fetch');
    // 商品链接抓图（爬虫）功能已停用，界面元素已注释掉，缺少元素时直接跳过。
    if (!statusEl || !resultsEl || !button) return;
    const data = state.productImport;
    button.disabled = data.loading;
    button.textContent = data.loading ? '解析中…' : '解析主图';
    statusEl.className = 'hint product-link-status';
    if (data.loading) {
      statusEl.textContent = '正在读取商品主图，请稍候…';
      resultsEl.hidden = true;
      resultsEl.textContent = '';
      return;
    }
    if (data.error) {
      statusEl.classList.add(data.fallback ? 'is-warn' : 'is-error');
      statusEl.textContent = data.fallback ? `${data.error}\n${PRODUCT_LINK_FALLBACK_HINT}` : data.error;
      resultsEl.hidden = true;
      resultsEl.textContent = '';
      return;
    }
    const result = data.result;
    if (!result) {
      statusEl.textContent = PRODUCT_LINK_HINT;
      resultsEl.hidden = true;
      resultsEl.textContent = '';
      return;
    }
    const candidates = Array.isArray(result.candidates) ? result.candidates : [];
    statusEl.textContent = `${result.title || '商品主图'} · 共 ${candidates.length} 张主图，点选一张使用；选另一张会直接替换。`;
    resultsEl.textContent = '';
    resultsEl.hidden = candidates.length === 0;
    candidates.forEach((candidate, index) => {
      const assetId = `${result.id}:${candidate.id}`;
      const selected = state.upload?.kind === 'import' && state.upload.assetId === assetId;
      const card = el('button', 'product-link-card');
      card.type = 'button';
      card.dataset.assetId = assetId;
      card.classList.toggle('selected', selected);
      card.setAttribute('aria-pressed', selected ? 'true' : 'false');
      card.setAttribute('aria-label', `主图 ${index + 1}${selected ? '，已选中' : ''}`);
      const img = el('img');
      img.src = candidate.thumbUrl;
      img.alt = `主图 ${index + 1}`;
      img.loading = 'lazy';
      const check = el('span', 'product-link-check', '✓');
      check.setAttribute('aria-hidden', 'true');
      card.append(img, check);
      card.addEventListener('click', () => selectProductImportCandidate(candidate, index));
      resultsEl.append(card);
    });
  }

  function selectProductImportCandidate(candidate, index) {
    if (wardrobeLocked()) return;
    const result = state.productImport.result;
    if (!result) return;
    const subcategory = $('upload-subcategory').value;
    if (!subcategoryOf(subcategory)) {
      const statusEl = $('product-link-status');
      statusEl.className = 'hint product-link-status is-warn';
      statusEl.textContent = '请先选择衣服品类，再点选要使用的主图。';
      $('upload-subcategory').focus();
      return;
    }
    const applied = applyUploadSelection({
      kind: 'import',
      assetId: `${result.id}:${candidate.id}`,
      previewUrl: candidate.imageUrl,
      filename: result.title ? `${result.title} · 主图 ${index + 1}` : `商品主图 ${index + 1}`,
      subcategory,
    });
    if (applied) renderProductImport();
  }

  async function fetchProductImages() {
    if (state.productImport.loading) return;
    const input = $('product-link-input');
    const text = input.value.trim();
    const seq = state.productImport.seq + 1;
    state.productImport.seq = seq;
    if (!text) {
      state.productImport.loading = false;
      state.productImport.result = undefined;
      state.productImport.error = '请先粘贴淘宝、天猫或京东商品链接，或整段分享文案。';
      state.productImport.fallback = false;
      renderProductImport();
      input.focus();
      return;
    }
    state.productImport.loading = true;
    state.productImport.result = undefined;
    state.productImport.error = '';
    state.productImport.fallback = false;
    clearError();
    renderProductImport();
    try {
      const response = await apiFetch('/api/product-imports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const data = await response.json().catch(() => ({}));
      if (seq !== state.productImport.seq) return;
      if (!response.ok) {
        const error = new Error(data.error || `解析主图失败 HTTP ${response.status}`);
        error.fallback = data.fallback === 'manual';
        throw error;
      }
      if (!data || typeof data.id !== 'string' || !Array.isArray(data.candidates)) {
        const error = new Error('解析结果格式异常，请手动上传图片。');
        error.fallback = true;
        throw error;
      }
      state.productImport.result = data;
    } catch (error) {
      if (seq !== state.productImport.seq) return;
      state.productImport.result = undefined;
      state.productImport.error = error instanceof Error ? error.message : String(error);
      state.productImport.fallback = Boolean(error && error.fallback);
    } finally {
      if (seq === state.productImport.seq) {
        state.productImport.loading = false;
        renderProductImport();
      }
    }
  }

  function buildUploadPayload() {
    const upload = state.upload;
    if (!upload) return undefined;
    if (upload.kind === 'import') {
      return { assetId: upload.assetId, filename: upload.filename, subcategory: upload.subcategory };
    }
    return { dataUrl: upload.dataUrl, filename: upload.filename, subcategory: upload.subcategory };
  }

  // 商品链接抓图（爬虫）功能已停用，入口元素已注释掉，事件绑定保留但仅在元素存在时生效。
  const productLinkFetchButton = $('product-link-fetch');
  const productLinkInput = $('product-link-input');
  if (productLinkFetchButton) {
    productLinkFetchButton.addEventListener('click', () => {
      void fetchProductImages();
    });
  }
  if (productLinkInput) {
    productLinkInput.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void fetchProductImages();
      }
    });
  }

  $('upload-subcategory').addEventListener('change', () => {
    if (state.productImport.result) renderProductImport();
    // 先选了文件、后选了品类：这时才真正读取并应用暂存的文件。
    if (state.pendingUploadFile) {
      const pending = state.pendingUploadFile;
      state.pendingUploadFile = undefined;
      void handleUploadFile(pending);
    }
  });

  /** 上传文件统一校验：类型、大小。返回错误文案，通过返回空串。 */
  function validateUploadFile(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return '只支持 JPEG、PNG、WebP 图片';
    if (file.size > 10 * 1024 * 1024) return '上传图片不能超过 10MB';
    return '';
  }

  /** 读文件 → 压缩成 JPEG data URL → 应用为本次试衣的上传位。 */
  async function handleUploadFile(file) {
    if (wardrobeLocked()) return;
    const invalid = validateUploadFile(file);
    if (invalid) {
      showError(invalid);
      return;
    }
    const subcategory = $('upload-subcategory').value;
    if (!subcategoryOf(subcategory)) {
      // 还没有品类：先暂存文件，提示选品类，选完自动读取，不再要求重选。
      state.pendingUploadFile = file;
      showError('请先选择衣服品类，选好会自动读取刚才的图片');
      $('upload-subcategory').focus();
      return;
    }
    let dataUrl;
    try {
      dataUrl = await readImageForUpload(file, 2048);
    } catch (error) {
      showError(error instanceof Error ? error.message : '读取图片失败，请重试');
      return;
    }
    if (!applyUploadSelection({ kind: 'file', dataUrl, previewUrl: dataUrl, filename: file.name, subcategory })) {
      return;
    }
    renderProductImport();
  }

  $('upload-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    void handleUploadFile(file);
  });

  // 拖拽上传：只有拖进上传区才处理，离开时取消高亮。
  const uploadDrop = $('upload-drop');
  if (uploadDrop) {
    let dragDepth = 0;
    uploadDrop.addEventListener('dragenter', (event) => {
      event.preventDefault();
      dragDepth += 1;
      uploadDrop.classList.add('drag-over');
    });
    uploadDrop.addEventListener('dragover', (event) => {
      event.preventDefault();
    });
    uploadDrop.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) uploadDrop.classList.remove('drag-over');
    });
    uploadDrop.addEventListener('drop', (event) => {
      event.preventDefault();
      dragDepth = 0;
      uploadDrop.classList.remove('drag-over');
      const file = event.dataTransfer?.files && event.dataTransfer.files[0];
      if (file) void handleUploadFile(file);
    });
  }

  // 粘贴上传：页面任意位置粘贴图片都作为临时上传图。
  document.addEventListener('paste', (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          void handleUploadFile(file);
          return;
        }
      }
    }
  });

  $('upload-clear').addEventListener('click', () => {
    state.upload = undefined;
    state.resolvedLayers.delete('upload');
    state.layerOverrides.delete('upload');
    cleanupLayerState();
    renderUpload();
    renderProductImport();
    renderCombo();
    updateStart();
  });

  // ---------- 组合预览 ----------

  /** 从本次选择里去掉一件（组合缩略图的 × 用），效果等同在卡片上取消勾选。 */
  function removeSelection(kind, id) {
    if (wardrobeLocked()) return;
    const entry = selectionEntries().find(
      (item) => item.kind === kind && (kind === 'upload' || item.id === id),
    );
    if (entry) dropSelectionEntries([entry]);
    else if (kind === 'builtin') state.garmentIds.delete(id);
    else if (kind === 'wardrobe') state.wardrobeIds.delete(id);
    else state.upload = undefined;
    cleanupLayerState();
    clearError();
    renderGarments();
    renderWardrobe();
    renderUpload();
    renderProductImport();
    renderCombo();
    updateStart();
  }

  /** 清空当前搭配里的所有单品（保留模特和姿势）；效果等同逐件点 ×。 */
  function clearComboSelection() {
    if (wardrobeLocked()) return;
    // 清空后整栏会隐藏，先收起浮层，避免下次再出现时莫名处于展开态
    comboOptionsOpen = false;
    comboFullOpen = false;
    if (selectionEntries().length > 0) dropSelectionEntries(selectionEntries());
    state.garmentIds.clear();
    state.wardrobeIds.clear();
    state.upload = undefined;
    cleanupLayerState();
    clearError();
    renderGarments();
    renderWardrobe();
    renderUpload();
    renderProductImport();
    renderCombo();
    updateStart();
  }

  if (comboClearBtn) {
    comboClearBtn.addEventListener('click', () => {
      const count = selectionEntries().length;
      if (count === 0) return;
      if (!window.confirm(`清空已选的 ${count} 件单品？模特和姿势会保留。`)) return;
      clearComboSelection();
    });
  }

  function comboThumb(src, alt, onRemove) {
    const wrap = el('div', 'combo-item');
    const img = el('img');
    img.src = src;
    img.alt = alt;
    wrap.append(img);
    if (onRemove) {
      wrap.classList.add('combo-item-removable');
      const remove = el('button', 'combo-remove', '×');
      remove.type = 'button';
      remove.title = `移除 ${alt}`;
      remove.setAttribute('aria-label', `移除 ${alt}`);
      remove.disabled = wardrobeLocked();
      remove.addEventListener('click', onRemove);
      wrap.append(remove);
    }
    return wrap;
  }

  const OUTERWEAR_WEAR_OPTIONS = [
    ['open', '敞开'],
    ['closed', '扣上 / 拉上'],
    ['half-open', '半开'],
  ];

  function selectionEntryKey(entry) {
    return entry.kind === 'upload' ? 'upload' : `${entry.kind}:${entry.id}`;
  }

  function outerwearWearStyleOf(entry) {
    return state.outerwearWear.get(selectionEntryKey(entry)) ?? 'open';
  }

  function selectionEntryLabel(entry) {
    if (entry.kind === 'builtin') {
      return state.garments.find((item) => item.id === entry.id)?.name ?? '内置单品';
    }
    if (entry.kind === 'wardrobe') {
      return wardrobeItemById(entry.id)?.name ?? '衣柜单品';
    }
    return `上传图（${subcategoryOf(state.upload?.subcategory)?.name ?? '单品'}）`;
  }

  // 本次版型微调的轴和上下限；与服务端 garment-fit-adjust.ts 保持一致。
  const FIT_ADJUSTMENT_AXES = [
    { axis: 'fit', label: '版型', negative: '更修身', positive: '更宽松', max: 2 },
    { axis: 'length', label: '下摆', negative: '短一点', positive: '长一点', max: 1 },
    { axis: 'sleeve', label: '袖长', negative: '短一点', positive: '长一点', max: 1 },
  ];

  function fitAdjustmentAxesForCategory(category) {
    if (category === 'tops' || category === 'outwear' || category === 'dresses') {
      return ['fit', 'length', 'sleeve'];
    }
    if (category === 'bottoms') return ['fit', 'length'];
    return [];
  }

  function fitAdjustmentOf(entry) {
    return state.fitAdjustments.get(selectionEntryKey(entry)) ?? {};
  }

  function fitAdjustmentValueLabel(axis, value) {
    const spec = FIT_ADJUSTMENT_AXES.find((item) => item.axis === axis);
    if (!spec || !value) return '原样';
    const name = value > 0 ? spec.positive : spec.negative;
    return Math.abs(value) > 1 ? `${name} ×${Math.abs(value)}` : name;
  }

  function setFitAdjustmentAxis(entry, axis, nextValue) {
    const key = selectionEntryKey(entry);
    const spec = FIT_ADJUSTMENT_AXES.find((item) => item.axis === axis);
    if (!spec) return;
    const current = { ...(fitAdjustmentOf(entry)) };
    const clamped = Math.max(-spec.max, Math.min(spec.max, nextValue));
    if (clamped === 0) delete current[axis];
    else current[axis] = clamped;
    if (Object.keys(current).length === 0) state.fitAdjustments.delete(key);
    else state.fitAdjustments.set(key, current);
    persistSelectionSnapshot();
    renderFitAdjust();
  }

  /** 选中的可调单品 → 本次版型微调；没有调整的条目不上送。 */
  function selectedFitAdjustments() {
    return selectionEntries()
      .filter((entry) => fitAdjustmentAxesForCategory(entry.category).length > 0)
      .map((entry) => {
        const adjustment = fitAdjustmentOf(entry);
        if (!FIT_ADJUSTMENT_AXES.some((spec) => typeof adjustment[spec.axis] === 'number' && adjustment[spec.axis] !== 0)) {
          return undefined;
        }
        return {
          source: entry.kind,
          ...(entry.kind === 'upload' ? {} : { id: entry.id }),
          ...adjustment,
        };
      })
      .filter(Boolean);
  }

  /** 选中的外套 → 本次试衣临时穿着方式；未选择时返回空数组。 */
  function selectedOuterwearWear() {
    return selectionEntries()
      .filter((entry) => entry.category === 'outwear')
      .map((entry) => ({
        source: entry.kind,
        ...(entry.kind === 'upload' ? {} : { id: entry.id }),
        style: outerwearWearStyleOf(entry),
      }));
  }

  /** 选择变化后刷新所有依赖选择状态的界面。 */
  function refreshSelectionUi() {
    renderGarments();
    renderWardrobe();
    renderUpload();
    renderProductImport();
    renderCombo();
    updateStart();
  }

  /** 本次试衣手动指定某件可多穿上装的层次。 */
  function setUpperLayerOverride(key, layer) {
    if (wardrobeLocked()) return;
    const entries = selectedUpperEntries();
    const plan = layerPlanner.planOverride(buildUpperPlannerItems(entries), key, layer);
    if (!plan) return;
    const droppedKeys = new Set(plan.dropped);
    const victims = entries.filter((entry) => droppedKeys.has(entry.key));
    const target = entries.find((entry) => entry.key === key);
    if (!confirmSelectionReplacement(
      `将「${target ? selectionEntryLabel(target) : '该单品'}」改为${GARMENT_LAYER_LABELS[layer] ?? '所选层次'}`,
      victims,
    )) return;
    state.layerOverrides.set(key, layer);
    if (victims.length > 0) dropSelectionEntries(victims);
    applyLayerPlacement(plan.placement);
    cleanupLayerState();
    refreshSelectionUi();
  }

  /** 清除本次手动指定的层次，回到自动编排。 */
  function clearUpperLayerOverride(key) {
    if (wardrobeLocked()) return;
    const entries = selectedUpperEntries();
    const plan = layerPlanner.planClearOverride(buildUpperPlannerItems(entries), key);
    if (!plan) return;
    state.layerOverrides.delete(key);
    if (plan.dropped.length > 0) {
      const droppedKeys = new Set(plan.dropped);
      dropSelectionEntries(entries.filter((entry) => droppedKeys.has(entry.key)));
    }
    applyLayerPlacement(plan.placement);
    cleanupLayerState();
    refreshSelectionUi();
  }

  /** 只给可穿层次多于一个的已选上装显示本次层次控件；不改衣柜属性。 */
  function renderUpperLayers() {
    const wrap = $('upper-layer');
    const list = $('upper-layer-list');
    if (!wrap || !list) return;
    cleanupLayerState();
    const flexible = selectedUpperEntries().filter((entry) => {
      const profile = resolveLayerProfile(entry.category, entry.attributes);
      return profile && profile.allowed.length > 1;
    });
    // 两件袜子时只读显示自动排好的内外层顺序（按筒长，覆盖多的在内）。
    const socks = orderedSockEntries();
    list.textContent = '';
    wrap.hidden = flexible.length === 0 && socks.length < 2;
    if (wrap.hidden) return;

    for (const entry of flexible) {
      const profile = resolveLayerProfile(entry.category, entry.attributes);
      const key = entry.key;
      const fixed = state.layerOverrides.get(key);
      const resolved = fixed ?? state.resolvedLayers.get(key) ?? profile.preferred;
      const row = el('div', 'outerwear-wear-row');
      row.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
      const options = el('div', 'chips');

      const auto = el('button', 'chip', `自动（当前：${GARMENT_LAYER_LABELS[resolved] ?? ''}）`);
      auto.type = 'button';
      auto.classList.toggle('active', fixed === undefined);
      auto.setAttribute('aria-pressed', String(fixed === undefined));
      auto.disabled = wardrobeLocked();
      auto.addEventListener('click', () => clearUpperLayerOverride(key));
      options.append(auto);

      for (const value of profile.allowed) {
        const button = el('button', 'chip', GARMENT_LAYER_LABELS[value]);
        button.type = 'button';
        button.classList.toggle('active', fixed === value);
        button.setAttribute('aria-pressed', String(fixed === value));
        button.disabled = wardrobeLocked();
        button.addEventListener('click', () => setUpperLayerOverride(key, value));
        options.append(button);
      }
      row.append(options);
      list.append(row);
    }

    if (socks.length === 2) {
      socks.forEach((entry, position) => {
        const row = el('div', 'outerwear-wear-row');
        row.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
        row.append(el('span', 'tag tag-attr', position === 0 ? '袜子·内层' : '袜子·外层'));
        list.append(row);
      });
    }
  }

  /** 提交给服务端的本次上装层次：每件已选上装都带上自动或手动后的结果。 */
  function selectedLayerAssignments() {
    const entries = selectedUpperEntries();
    if (entries.length === 0) return [];
    const placement = layerPlanner.solve(buildUpperPlannerItems(entries)) ?? {};
    return entries.map((entry) => {
      const profile = resolveLayerProfile(entry.category, entry.attributes);
      const layer =
        state.layerOverrides.get(entry.key) ??
        placement[entry.key] ??
        profile?.preferred ??
        defaultLayerOf(entry.category);
      return {
        source: entry.kind,
        ...(entry.kind === 'upload' ? {} : { id: entry.id }),
        layer,
      };
    });
  }

  /** 只有选中外套时显示；换掉外套后清掉旧记录，重新选中回到默认敞开。 */
  function renderOuterwearWear() {
    const wrap = $('outerwear-wear');
    const list = $('outerwear-wear-list');
    const outerwear = selectionEntries().filter((entry) => entry.category === 'outwear');
    const activeKeys = new Set(outerwear.map(selectionEntryKey));
    for (const key of state.outerwearWear.keys()) {
      if (!activeKeys.has(key)) state.outerwearWear.delete(key);
    }
    list.textContent = '';
    wrap.hidden = outerwear.length === 0;
    if (outerwear.length === 0) return;

    for (const entry of outerwear) {
      const key = selectionEntryKey(entry);
      const row = el('div', 'outerwear-wear-row');
      row.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
      const options = el('div', 'chips');
      const current = outerwearWearStyleOf(entry);
      for (const [value, label] of OUTERWEAR_WEAR_OPTIONS) {
        const button = el('button', 'chip', label);
        button.type = 'button';
        button.classList.toggle('active', current === value);
        button.setAttribute('aria-pressed', String(current === value));
        button.addEventListener('click', () => {
          if (value === 'open') state.outerwearWear.delete(key);
          else state.outerwearWear.set(key, value);
          persistSelectionSnapshot();
          renderOuterwearWear();
        });
        options.append(button);
      }
      row.append(options);
      list.append(row);
    }
  }

  /** 本次版型微调：只看上装/外套、下装、连衣裙；不改衣柜，只改本次请求。 */
  function renderFitAdjust() {
    const wrap = $('fit-adjust');
    const list = $('fit-adjust-list');
    if (!wrap || !list) return;
    const eligible = selectionEntries().filter(
      (entry) => fitAdjustmentAxesForCategory(entry.category).length > 0,
    );
    const activeKeys = new Set(eligible.map(selectionEntryKey));
    for (const key of [...state.fitAdjustments.keys()]) {
      if (!activeKeys.has(key)) state.fitAdjustments.delete(key);
    }
    // 衣柜里改了品类后，只保留当前品类支持的调整轴。
    for (const entry of eligible) {
      const key = selectionEntryKey(entry);
      const current = state.fitAdjustments.get(key);
      if (!current) continue;
      const allowed = fitAdjustmentAxesForCategory(entry.category);
      const next = { ...current };
      let changed = false;
      for (const axis of Object.keys(next)) {
        if (!allowed.includes(axis)) {
          delete next[axis];
          changed = true;
        }
      }
      if (Object.keys(next).length === 0) state.fitAdjustments.delete(key);
      else if (changed) state.fitAdjustments.set(key, next);
    }
    list.textContent = '';
    wrap.hidden = eligible.length === 0;
    if (wrap.hidden) return;

    for (const entry of eligible) {
      const key = selectionEntryKey(entry);
      const current = fitAdjustmentOf(entry);
      const row = el('div', 'fit-adjust-row');
      const head = el('div', 'fit-adjust-head');
      head.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
      if (Object.keys(current).length > 0) {
        const reset = el('button', 'ghost small fit-adjust-reset', '恢复原样');
        reset.type = 'button';
        reset.disabled = wardrobeLocked();
        reset.addEventListener('click', () => {
          state.fitAdjustments.delete(key);
          persistSelectionSnapshot();
          renderFitAdjust();
        });
        head.append(reset);
      }
      row.append(head);
      const controls = el('div', 'fit-adjust-controls');
      for (const axis of fitAdjustmentAxesForCategory(entry.category)) {
        const spec = FIT_ADJUSTMENT_AXES.find((item) => item.axis === axis);
        if (!spec) continue;
        const value = typeof current[axis] === 'number' ? current[axis] : 0;
        const control = el('div', 'fit-adjust-control');
        control.append(el('span', 'fit-adjust-axis-label', spec.label));
        const stepper = el('div', 'fit-adjust-stepper');
        const minus = el('button', 'fit-adjust-step', '−');
        minus.type = 'button';
        minus.disabled = wardrobeLocked() || value <= -spec.max;
        minus.title = `${spec.label}${spec.negative}`;
        minus.setAttribute('aria-label', `${selectionEntryLabel(entry)} ${spec.label}${spec.negative}`);
        minus.addEventListener('click', () => setFitAdjustmentAxis(entry, axis, value - 1));
        const display = el('span', 'fit-adjust-value', fitAdjustmentValueLabel(axis, value));
        display.setAttribute('aria-live', 'polite');
        const plus = el('button', 'fit-adjust-step', '+');
        plus.type = 'button';
        plus.disabled = wardrobeLocked() || value >= spec.max;
        plus.title = `${spec.label}${spec.positive}`;
        plus.setAttribute('aria-label', `${selectionEntryLabel(entry)} ${spec.label}${spec.positive}`);
        plus.addEventListener('click', () => setFitAdjustmentAxis(entry, axis, value + 1));
        stepper.append(minus, display, plus);
        control.append(stepper);
        controls.append(control);
      }
      row.append(controls);
      list.append(row);
    }
  }

  const BAG_CARRY_OPTIONS = [
    ['', '自动（自然携带）'],
    ['shoulder', '单肩背'],
    ['crossbody', '斜挎'],
    ['handheld', '手提'],
    ['backpack', '双肩背'],
    ['forearm', '手挽在臂弯'],
    ['clutch', '手拿 / 夹在腋下'],
    ['wrist', '挂在手腕'],
    ['front', '背在胸前'],
  ];

  function bagCarryStyleOf(entry) {
    return state.bagCarry.get(selectionEntryKey(entry)) ?? '';
  }

  /** 选中的包包里明确指定了携带方式的条目；自动时返回空数组。 */
  function selectedBagCarry() {
    return selectionEntries()
      .filter((entry) => entry.category === 'bags')
      .map((entry) => ({
        source: entry.kind,
        ...(entry.kind === 'upload' ? {} : { id: entry.id }),
        style: bagCarryStyleOf(entry),
      }))
      .filter((item) => item.style);
  }

  /** 只有选中包包时显示；换掉包包后清掉旧记录，重新选中回到自然携带。 */
  function renderBagCarry() {
    const wrap = $('bag-carry');
    const list = $('bag-carry-list');
    const bags = selectionEntries().filter((entry) => entry.category === 'bags');
    const activeKeys = new Set(bags.map(selectionEntryKey));
    for (const key of state.bagCarry.keys()) {
      if (!activeKeys.has(key)) state.bagCarry.delete(key);
    }
    list.textContent = '';
    wrap.hidden = bags.length === 0;
    if (bags.length === 0) return;

    for (const entry of bags) {
      const key = selectionEntryKey(entry);
      const row = el('div', 'outerwear-wear-row');
      row.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
      const select = document.createElement('select');
      select.setAttribute('aria-label', `${selectionEntryLabel(entry)} 携带方式`);
      for (const [value, label] of BAG_CARRY_OPTIONS) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.append(option);
      }
      select.value = bagCarryStyleOf(entry);
      select.addEventListener('change', () => {
        if (select.value) state.bagCarry.set(key, select.value);
        else state.bagCarry.delete(key);
        persistSelectionSnapshot();
      });
      row.append(select);
      list.append(row);
    }
  }

  const SCARF_WEAR_OPTIONS = [
    ['draped', '搭在颈后'],
    ['looped', '绕颈一圈'],
    ['knotted', '颈前打结'],
    ['shawl', '当披肩披'],
  ];

  /** 围巾默认垂挂，披肩细分默认当披肩披。 */
  function defaultScarfWearOf(entry) {
    return entry.subcategory === 'shawl' ? 'shawl' : 'draped';
  }

  function scarfWearStyleOf(entry) {
    return state.scarfWear.get(selectionEntryKey(entry)) ?? defaultScarfWearOf(entry);
  }

  /** 选中的围巾 / 披肩 → 本次试衣临时穿法；未选择时返回空数组。 */
  function selectedScarfWear() {
    return selectionEntries()
      .filter((entry) => entry.category === 'scarves')
      .map((entry) => ({
        source: entry.kind,
        ...(entry.kind === 'upload' ? {} : { id: entry.id }),
        style: scarfWearStyleOf(entry),
      }));
  }

  /** 只有选中围巾 / 披肩时显示；换掉后清掉旧记录，重新选中回到默认穿法。 */
  function renderScarfWear() {
    const wrap = $('scarf-wear');
    const list = $('scarf-wear-list');
    if (!wrap || !list) return;
    const scarves = selectionEntries().filter((entry) => entry.category === 'scarves');
    const activeKeys = new Set(scarves.map(selectionEntryKey));
    for (const key of state.scarfWear.keys()) {
      if (!activeKeys.has(key)) state.scarfWear.delete(key);
    }
    list.textContent = '';
    wrap.hidden = scarves.length === 0;
    if (scarves.length === 0) return;

    for (const entry of scarves) {
      const key = selectionEntryKey(entry);
      const row = el('div', 'outerwear-wear-row');
      row.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
      const options = el('div', 'chips');
      const current = scarfWearStyleOf(entry);
      for (const [value, label] of SCARF_WEAR_OPTIONS) {
        const button = el('button', 'chip', label);
        button.type = 'button';
        button.classList.toggle('active', current === value);
        button.setAttribute('aria-pressed', String(current === value));
        button.addEventListener('click', () => {
          if (value === defaultScarfWearOf(entry)) state.scarfWear.delete(key);
          else state.scarfWear.set(key, value);
          persistSelectionSnapshot();
          renderScarfWear();
        });
        options.append(button);
      }
      row.append(options);
      list.append(row);
    }
  }

  const TIE_WEAR_OPTIONS = [
    ['classic', '标准系法'],
    ['loose', '松开领口'],
  ];

  function tieWearStyleOf(entry) {
    return state.tieWear.get(selectionEntryKey(entry)) ?? 'classic';
  }

  /** 选中的领带 → 本次试衣临时系法；未选择时返回空数组。 */
  function selectedTieWear() {
    return selectionEntries()
      .filter((entry) => entry.category === 'ties')
      .map((entry) => ({
        source: entry.kind,
        ...(entry.kind === 'upload' ? {} : { id: entry.id }),
        style: tieWearStyleOf(entry),
      }));
  }

  /** 只有选中领带时显示；换掉后清掉旧记录，重新选中回到标准系法。 */
  function renderTieWear() {
    const wrap = $('tie-wear');
    const list = $('tie-wear-list');
    if (!wrap || !list) return;
    const ties = selectionEntries().filter((entry) => entry.category === 'ties');
    const activeKeys = new Set(ties.map(selectionEntryKey));
    for (const key of state.tieWear.keys()) {
      if (!activeKeys.has(key)) state.tieWear.delete(key);
    }
    list.textContent = '';
    wrap.hidden = ties.length === 0;
    if (ties.length === 0) return;

    for (const entry of ties) {
      const key = selectionEntryKey(entry);
      const row = el('div', 'outerwear-wear-row');
      row.append(el('span', 'outerwear-wear-name', selectionEntryLabel(entry)));
      const options = el('div', 'chips');
      const current = tieWearStyleOf(entry);
      for (const [value, label] of TIE_WEAR_OPTIONS) {
        const button = el('button', 'chip', label);
        button.type = 'button';
        button.classList.toggle('active', current === value);
        button.setAttribute('aria-pressed', String(current === value));
        button.addEventListener('click', () => {
          if (value === 'classic') state.tieWear.delete(key);
          else state.tieWear.set(key, value);
          persistSelectionSnapshot();
          renderTieWear();
        });
        options.append(button);
      }
      row.append(options);
      list.append(row);
    }
  }

  /** 已选衣柜单品的配色开关；只改外观，不改选中集合、层次、外套穿法或背包方式。 */
  function renderComboVariants() {
    const wrap = $('combo-variants');
    const list = $('combo-variants-list');
    if (!wrap || !list) return;
    list.textContent = '';
    const entries = [...state.wardrobeIds]
      .map((id) => wardrobeItemById(id))
      .filter((item) => item && variantsOfItem(item).length > 1);
    wrap.hidden = entries.length === 0;
    for (const item of entries) {
      const variants = variantsOfItem(item);
      const shown = chosenVariantOf(item);
      const row = el('div', 'outerwear-wear-row');
      row.append(el('span', 'outerwear-wear-name', item.name));
      const options = el('div', 'chips');
      variants.forEach((variant, index) => {
        const button = el('button', 'chip', variantLabelOf(variant, index));
        button.type = 'button';
        button.classList.toggle('active', variant.id === shown.id);
        button.setAttribute('aria-pressed', String(variant.id === shown.id));
        button.disabled = wardrobeLocked();
        button.addEventListener('click', () => chooseWardrobeVariant(item.id, variant.id));
        options.append(button);
      });
      row.append(options);
      list.append(row);
    }
  }

  /** 出图尺寸目录来自 bootstrap.relay.imageSize；缺省/旧载荷时选择器隐藏。 */
  function imageSizeCatalog() {
    const catalog = state.relay && state.relay.imageSize;
    if (!catalog || !Array.isArray(catalog.resolutions) || !Array.isArray(catalog.aspectRatios) || !catalog.default) {
      return undefined;
    }
    return catalog;
  }

  function isImageSizeInCatalog(size, catalog) {
    return Boolean(
      catalog &&
      size &&
      catalog.resolutions.includes(size.resolution) &&
      catalog.aspectRatios.includes(size.aspectRatio),
    );
  }

  /** 当前生效尺寸：显式选择仍有效则用它，否则跟随配置默认。 */
  function effectiveImageSize() {
    const catalog = imageSizeCatalog();
    if (!catalog) return undefined;
    return isImageSizeInCatalog(state.imageSizeChoice, catalog) ? state.imageSizeChoice : catalog.default;
  }

  /** 只有用户显式选了且仍有效时才在请求里发送尺寸；没动过选择器就不发，跟随服务端默认。 */
  function explicitImageSizePayload() {
    const catalog = imageSizeCatalog();
    return isImageSizeInCatalog(state.imageSizeChoice, catalog) ? state.imageSizeChoice : undefined;
  }

  function imageSizeLabel(size) {
    return `${size.resolution} · ${size.aspectRatio}`;
  }

  let imageSizeStep = 'summary';
  let imageSizePendingResolution = undefined;

  function resetImageSizeStep() {
    imageSizeStep = 'summary';
    imageSizePendingResolution = undefined;
  }

  /** 目录/默认值变化后丢掉失效的显式选择。 */
  function syncImageSizeChoice() {
    const catalog = imageSizeCatalog();
    if (!isImageSizeInCatalog(state.imageSizeChoice, catalog)) state.imageSizeChoice = undefined;
    if (imageSizeStep !== 'summary') resetImageSizeStep();
  }

  /**
   * 试衣按钮旁的两级尺寸选择：摘要（2K · 2:3）→ 第一级分辨率（1K/2K/4K）→ 第二级画幅（9:16 等）。
   * 目录完全来自后端配置，前端不写死选项。
   */
  function renderImageSizePicker() {
    const section = $('image-size-options');
    const list = $('image-size-list');
    if (!section || !list) return;
    const catalog = imageSizeCatalog();
    const effective = effectiveImageSize();
    if (!catalog || !effective) {
      section.hidden = true;
      list.textContent = '';
      resetImageSizeStep();
      return;
    }
    if (imageSizeStep !== 'summary' && !catalog.resolutions.includes(imageSizePendingResolution)) {
      resetImageSizeStep();
    }
    section.hidden = false;
    list.textContent = '';
    const locked = wardrobeLocked();

    if (imageSizeStep === 'summary') {
      const row = el('div', 'image-size-row');
      const button = el('button', 'chip image-size-summary', imageSizeLabel(effective));
      button.type = 'button';
      button.disabled = locked;
      button.title = '选择出图分辨率和画幅';
      button.setAttribute('aria-haspopup', 'true');
      button.addEventListener('click', () => {
        imageSizePendingResolution = effective.resolution;
        imageSizeStep = 'resolution';
        renderImageSizePicker();
      });
      row.append(button);
      list.append(row);
      return;
    }

    const head = el('div', 'image-size-head');
    const back = el('button', 'ghost small image-size-back', imageSizeStep === 'resolution' ? '‹ 返回' : '‹ 返回');
    back.type = 'button';
    back.setAttribute('aria-label', '返回上一级');
    back.addEventListener('click', () => {
      if (imageSizeStep === 'ratio') {
        imageSizeStep = 'resolution';
      } else {
        resetImageSizeStep();
      }
      renderImageSizePicker();
    });
    const heading = el(
      'span',
      'image-size-heading',
      imageSizeStep === 'resolution' ? '选择分辨率' : `${imageSizePendingResolution} · 选择比例`,
    );
    head.append(back, heading);
    list.append(head);

    const row = el('div', 'chips image-size-chips');
    if (imageSizeStep === 'resolution') {
      for (const resolution of catalog.resolutions) {
        const active = resolution === effective.resolution;
        const chip = el('button', 'chip', resolution);
        chip.type = 'button';
        chip.classList.toggle('active', active);
        chip.setAttribute('aria-pressed', String(active));
        chip.disabled = locked;
        chip.addEventListener('click', () => {
          imageSizePendingResolution = resolution;
          imageSizeStep = 'ratio';
          renderImageSizePicker();
        });
        row.append(chip);
      }
    } else {
      for (const aspectRatio of catalog.aspectRatios) {
        const active = imageSizePendingResolution === effective.resolution && aspectRatio === effective.aspectRatio;
        const chip = el('button', 'chip', aspectRatio);
        chip.type = 'button';
        chip.classList.toggle('active', active);
        chip.setAttribute('aria-pressed', String(active));
        chip.disabled = locked;
        chip.addEventListener('click', () => {
          state.imageSizeChoice = { resolution: imageSizePendingResolution, aspectRatio };
          resetImageSizeStep();
          persistSelectionSnapshot();
          renderImageSizePicker();
          syncComboOptions();
        });
        row.append(chip);
      }
    }
    list.append(row);
  }

  /** 底栏「搭配选项」里的各组本次设置；只在有内容时显示，点开才浮出，不占据固定高度。 */
  const COMBO_OPTION_GROUPS = [
    'combo-variants',
    'upper-layer',
    'fit-adjust',
    'outerwear-wear',
    'scarf-wear',
    'tie-wear',
    'bag-carry',
  ];
  let comboOptionsOpen = false;
  /** 展开全部浮层：与搭配选项互斥，点栏外或 Esc 一起收起。 */
  let comboFullOpen = false;
  /** 最近一次底栏渲染的条目（模特姿势 + 已选单品），展开浮层和溢出测量都复用它。 */
  let comboEntries = [];
  /** 上一次渲染的条目 key，用来识别新加入的缩略图（只有新增的才滚动 + 淡入）。 */
  let comboEntryKeys = null;
  let comboOverflowFrame = 0;

  /** 按四组选项的显隐更新底栏按钮与面板：不自动展开，全部消失自动收起。 */
  function syncComboOptions() {
    const count = COMBO_OPTION_GROUPS
      .map((id) => $(id))
      .filter((node) => node && !node.hidden).length;
    if (count === 0) comboOptionsOpen = false;
    if (comboOptionsToggle) {
      comboOptionsToggle.hidden = count === 0;
      comboOptionsToggle.textContent = count > 0 ? `搭配选项（${count}）` : '搭配选项';
      comboOptionsToggle.classList.toggle('active', comboOptionsOpen);
      comboOptionsToggle.setAttribute('aria-expanded', String(comboOptionsOpen));
    }
    if (comboOptionsPanel) comboOptionsPanel.hidden = !(comboOptionsOpen && count > 0);
  }

  /** 展开全部按钮与浮层的显隐/文案。是否出现由 measureComboOverflow 决定，这里只管开关状态。 */
  function syncComboFull() {
    if (comboFullPanel) comboFullPanel.hidden = !comboFullOpen;
    if (!comboExpandToggle) return;
    comboExpandToggle.classList.toggle('active', comboFullOpen);
    comboExpandToggle.setAttribute('aria-expanded', String(comboFullOpen));
    comboExpandToggle.textContent = comboFullOpen ? '收起' : `展开全部（${comboEntries.length}）`;
  }

  /** 底栏的两个浮层（搭配选项 / 展开全部）点栏外或 Esc 时一起收起。 */
  function closeComboPopovers() {
    let changed = false;
    if (imageSizeStep !== 'summary') {
      resetImageSizeStep();
      renderImageSizePicker();
      changed = true;
    }
    if (comboOptionsOpen) {
      comboOptionsOpen = false;
      syncComboOptions();
      changed = true;
    }
    if (comboFullOpen) {
      comboFullOpen = false;
      syncComboFull();
      changed = true;
    }
    if (changed) scheduleComboOverflowMeasure();
  }

  /** 量一下底栏缩略图有没有被横向滚出可视区：显示 +N，并决定「展开全部」是否出现。 */
  function measureComboOverflow() {
    comboOverflowFrame = 0;
    const strip = comboEl.querySelector('.combo-strip');
    if (!strip || !comboExpandToggle) {
      if (comboExpandToggle) comboExpandToggle.hidden = true;
      if (comboOverflowCount) comboOverflowCount.hidden = true;
      return;
    }
    const stripRect = strip.getBoundingClientRect();
    let hiddenCount = 0;
    for (const item of strip.children) {
      const rect = item.getBoundingClientRect();
      if (rect.left < stripRect.left - 1 || rect.right > stripRect.right + 1) hiddenCount += 1;
    }
    const total = strip.children.length;
    const overflowing = hiddenCount > 0 || strip.scrollWidth > strip.clientWidth + 1;
    comboExpandToggle.hidden = !(comboFullOpen || overflowing || total > 4);
    comboExpandToggle.disabled = wardrobeLocked();
    if (comboOverflowCount) {
      comboOverflowCount.hidden = hiddenCount === 0;
      comboOverflowCount.textContent = hiddenCount > 0 ? `+${hiddenCount}` : '';
      comboOverflowCount.title = hiddenCount > 0 ? `还有 ${hiddenCount} 件没显示，点「展开全部」查看` : '';
    }
  }

  function scheduleComboOverflowMeasure() {
    if (comboOverflowFrame) return;
    const schedule = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (fn) => setTimeout(fn, 0);
    comboOverflowFrame = schedule(measureComboOverflow);
  }

  /** 展开全部浮层的内容：网格列出所有已选单品、名称和移除按钮，不用横向拖。 */
  function renderComboFull(entries) {
    if (!comboFullPanel) return;
    comboFullPanel.textContent = '';
    if (!comboFullOpen || entries.length === 0) return;
    const head = el('div', 'combo-full-head');
    head.append(el('span', 'combo-full-title', `已选单品（${entries.length}）`));
    const close = el('button', 'ghost small', '收起');
    close.type = 'button';
    close.addEventListener('click', () => {
      comboFullOpen = false;
      renderComboFull(comboEntries);
      syncComboFull();
      scheduleComboOverflowMeasure();
    });
    head.append(close);
    comboFullPanel.append(head);
    const grid = el('div', 'combo-full-grid');
    for (const entry of entries) {
      const card = el('div', 'combo-full-item');
      if (entry.onRemove) card.classList.add('combo-full-item-removable');
      const thumb = el('div', 'combo-full-thumb');
      const img = el('img');
      img.src = entry.src;
      img.alt = entry.alt;
      thumb.append(img);
      card.append(thumb);
      const name = el('div', 'combo-full-name', entry.name);
      name.title = entry.alt;
      card.append(name);
      if (entry.sub) {
        const sub = el('div', 'combo-full-sub', entry.sub);
        sub.title = entry.sub;
        card.append(sub);
      }
      if (entry.onRemove) {
        const remove = el('button', 'combo-remove combo-full-remove', '×');
        remove.type = 'button';
        remove.title = `移除 ${entry.alt}`;
        remove.setAttribute('aria-label', `移除 ${entry.alt}`);
        remove.disabled = wardrobeLocked();
        remove.addEventListener('click', entry.onRemove);
        card.append(remove);
      }
      grid.append(card);
    }
    comboFullPanel.append(grid);
  }

  if (comboOptionsToggle && comboOptionsPanel) {
    comboOptionsToggle.addEventListener('click', () => {
      comboOptionsOpen = !comboOptionsOpen;
      if (comboOptionsOpen && comboFullOpen) {
        comboFullOpen = false;
        syncComboFull();
      }
      syncComboOptions();
      scheduleComboOverflowMeasure();
    });
  }

  if (comboExpandToggle) {
    comboExpandToggle.addEventListener('click', () => {
      comboFullOpen = !comboFullOpen;
      if (comboFullOpen && comboOptionsOpen) {
        comboOptionsOpen = false;
        syncComboOptions();
      }
      renderComboFull(comboEntries);
      syncComboFull();
      scheduleComboOverflowMeasure();
    });
  }

  if (comboDock) {
    // 浮层：点栏外或按 Esc 收起
    document.addEventListener('click', (event) => {
      // 选项被点击后 renderCombo 会换掉节点，event.target 已脱离文档；composedPath 保留点击时的路径
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.includes(comboDock) || comboDock.contains(event.target)) return;
      closeComboPopovers();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      // 尺寸选择器展开到二级时，Esc 先退回上一级而不是直接收起弹层。
      if (imageSizeStep !== 'summary') {
        imageSizeStep = imageSizeStep === 'ratio' ? 'resolution' : 'summary';
        if (imageSizeStep === 'summary') imageSizePendingResolution = undefined;
        renderImageSizePicker();
        return;
      }
      closeComboPopovers();
    });
    window.addEventListener('resize', scheduleComboOverflowMeasure);
  }

  function renderCombo() {
    updateTryonSelectionCounts();
    renderComboVariants();
    renderUpperLayers();
    renderFitAdjust();
    renderOuterwearWear();
    renderScarfWear();
    renderTieWear();
    renderBagCarry();
    renderImageSizePicker();
    syncComboOptions();
    persistSelectionSnapshot();
    comboEl.textContent = '';
    const model = currentModel();
    const pose = selectedPose(model);
    // 桌面端没选齐（模特 + 姿势 + 至少一件单品）时整栏隐藏，把底部空间让给选衣服
    if (comboDock) comboDock.classList.toggle('is-empty', !(model && pose && totalGarments() > 0));
    if (!model || !pose) {
      comboEntries = [];
      comboEntryKeys = null;
      comboFullOpen = false;
      renderComboFull([]);
      syncComboFull();
      scheduleComboOverflowMeasure();
      comboEl.append(el('span', 'muted combo-empty', '选择模特和衣服后显示组合预览'));
      return;
    }
    const entries = [];
    entries.push({
      key: `pose:${pose.mediaUrl}`,
      src: pose.mediaUrl,
      name: `${model.name}（${pose.label}）`,
      sub: '模特 · 姿势',
      alt: `${model.name} · ${pose.label}`,
    });
    for (const id of state.garmentIds) {
      const garment = state.garments.find((item) => item.id === id);
      if (!garment) continue;
      entries.push({
        key: `builtin:${id}`,
        src: garment.mediaUrl,
        name: garment.name,
        sub: '内置单品',
        alt: garment.name,
        onRemove: () => removeSelection('builtin', id),
      });
    }
    for (const id of state.wardrobeIds) {
      const item = wardrobeItemById(id);
      if (!item) continue;
      const variants = variantsOfItem(item);
      const variant = chosenVariantOf(item);
      const label = variantLabelOf(variant, variants.indexOf(variant));
      entries.push({
        key: `wardrobe:${id}`,
        src: thumbUrl(variant.images.front),
        name: item.name,
        sub: label,
        alt: `${item.name} · ${label}`,
        onRemove: () => removeSelection('wardrobe', id),
      });
    }
    if (state.upload) {
      const uploadLabel = subcategoryOf(state.upload.subcategory)?.name ?? '';
      entries.push({
        key: 'upload',
        src: state.upload.previewUrl || state.upload.dataUrl,
        name: '上传图',
        sub: uploadLabel ? `上传 · ${uploadLabel}` : '上传',
        alt: '上传图',
        onRemove: () => removeSelection('upload'),
      });
    }
    const keys = new Set(entries.map((entry) => entry.key));
    const added = new Set();
    const hadPreviousKeys = comboEntryKeys !== null;
    if (hadPreviousKeys) for (const key of keys) if (!comboEntryKeys.has(key)) added.add(key);
    comboEntryKeys = keys;
    comboEntries = entries;

    const strip = el('div', 'combo-strip');
    strip.addEventListener('scroll', scheduleComboOverflowMeasure, { passive: true });
    for (const entry of entries) {
      const thumb = comboThumb(entry.src, entry.alt, entry.onRemove);
      if (hadPreviousKeys && added.has(entry.key)) {
        thumb.classList.add('combo-item-new');
        thumb.addEventListener('animationend', () => thumb.classList.remove('combo-item-new'), { once: true });
      }
      strip.append(thumb);
    }
    comboEl.append(strip);
    const names = entries.slice(1).map((entry) => entry.alt);
    const caption = el('span', 'muted combo-caption');
    caption.textContent = `${model.name}（${pose.label}）${names.length > 0 ? ` + ${names.join(' + ')}` : ' · 还没选衣服'}`;
    caption.title = caption.textContent;
    comboEl.append(caption);
    const staleNames = [...state.wardrobeIds]
      .map((id) => {
        const item = wardrobeItemById(id);
        if (!item) return undefined;
        const variant = chosenVariantOf(item);
        if (!variant.frontShapeStale) return undefined;
        return `${item.name}（${variantLabelOf(variant, variantsOfItem(item).indexOf(variant))}）`;
      })
      .filter(Boolean);
    if (staleNames.length > 0) {
      comboEl.append(
        el('span', 'hint is-warn', `${staleNames.join('、')} 的单品图版型未同步，试衣可能仍按旧单品图的版型`),
      );
    }
    renderComboFull(entries);
    syncComboFull();
    scheduleComboOverflowMeasure();
    // 新选的衣服加在末尾：平滑滚到最右让它可见（换模特/姿势不算）
    if ([...added].some((key) => !key.startsWith('pose:')) && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (strip.isConnected && typeof strip.scrollTo === 'function') {
          strip.scrollTo({ left: strip.scrollWidth, behavior: 'smooth' });
        }
      });
    }
  }

  function updateStart() {
    const ready = Boolean(currentModel() && selectedPose()) && totalGarments() > 0 && !wardrobeLocked();
    const generating = Boolean(state.busy || activeTryonJob());
    startBtn.disabled = !ready || generating;
    startBtn.textContent = generating ? '试衣中…' : '开始试衣';
    startBtn.classList.toggle('is-loading', generating);
    if (comboClearBtn) comboClearBtn.disabled = wardrobeLocked();
    renderBatchBar();
  }

  // ---------- 标签页 ----------

  /** 切到某个衣柜范围：每个范围保留自己的搜索和筛选，进入时重取第一页以同步到期或转换结果。 */
  function switchWardrobeScope(scope) {
    const next = scope === 'temporary' ? 'temporary' : 'permanent';
    clearTimeout(wardrobeSearchTimer);
    state.wardrobeScope = next;
    state.batchIds.clear();
    clearWardrobeError();
    wardrobeView(next).loading = true;
    syncWardrobeScopeUI();
    renderWardrobeFilters();
    renderWardrobe();
    void loadWardrobe(true);
  }

  /** 管理端范围 tab 与试衣快速挑选的来源 tab 共享 state.wardrobeScope，切换后把两边的选中态对齐。 */
  function syncWardrobeScopeUI() {
    const scope = state.wardrobeScope;
    for (const btn of document.querySelectorAll('.scope-tab')) {
      const active = btn.dataset.scope === scope;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    const panel = $('manage-wardrobe-panel');
    const activeManageTab = $(`manage-tab-${scope === 'temporary' ? 'temporary' : 'permanent'}`);
    if (panel && activeManageTab) panel.setAttribute('aria-labelledby', activeManageTab.id);
    const search = $('wardrobe-search');
    if (search && document.activeElement !== search) search.value = wardrobeView(scope).query;
    // 试衣快速挑选正停在衣柜来源 tab 时，把来源 tab 也切到同一个范围。
    const wardrobePanel = $('tab-wardrobe');
    const sourceBtn = $(`tab-btn-wardrobe-${scope === 'temporary' ? 'temporary' : 'permanent'}`);
    if (wardrobePanel && !wardrobePanel.hidden && sourceBtn && !sourceBtn.classList.contains('active')) {
      for (const btn of tabButtons) {
        const active = btn === sourceBtn;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
      }
      wardrobePanel.setAttribute('aria-labelledby', sourceBtn.id);
    }
  }

  const tabButtons = [...document.querySelectorAll('.tab:not(.scope-tab)')];

  const scopeTabs = [...document.querySelectorAll('.scope-tab')];
  for (const [index, btn] of scopeTabs.entries()) {
    btn.tabIndex = btn.classList.contains('active') ? 0 : -1;
    btn.addEventListener('click', () => {
      const scope = btn.dataset.scope === 'temporary' ? 'temporary' : 'permanent';
      if (scope !== state.wardrobeScope) switchWardrobeScope(scope);
    });
    btn.addEventListener('keydown', (event) => {
      let nextIndex;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % scopeTabs.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + scopeTabs.length) % scopeTabs.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = scopeTabs.length - 1;
      else return;
      event.preventDefault();
      scopeTabs[nextIndex].focus();
      scopeTabs[nextIndex].click();
    });
  }

  function activateTab(tab, options = {}) {
    for (const other of tabButtons) {
      const active = other === tab;
      other.classList.toggle('active', active);
      other.setAttribute('aria-selected', String(active));
      other.tabIndex = active ? 0 : -1;
    }
    $('tab-builtin').hidden = tab.dataset.tab !== 'builtin';
    $('tab-wardrobe').hidden = tab.dataset.tab !== 'wardrobe';
    if (tab.dataset.tab === 'wardrobe') {
      $('tab-wardrobe').setAttribute('aria-labelledby', tab.id);
      switchWardrobeScope(tab.dataset.scope === 'temporary' ? 'temporary' : 'permanent');
    }
    if (options.focus) tab.focus();
  }

  for (const tab of tabButtons) {
    tab.tabIndex = tab.classList.contains('active') ? 0 : -1;
    tab.addEventListener('click', () => activateTab(tab));
    tab.addEventListener('keydown', (event) => {
      const index = tabButtons.indexOf(tab);
      let nextIndex;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabButtons.length;
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = tabButtons.length - 1;
      else return;
      event.preventDefault();
      activateTab(tabButtons[nextIndex], { focus: true });
    });
  }

  $('wardrobe-search').addEventListener('input', (event) => {
    wardrobeView().query = event.target.value;
    if (state.batchMode) state.batchIds.clear();
    clearWardrobeError();
    syncQuickQueryNote();
    clearTimeout(wardrobeSearchTimer);
    wardrobeSearchTimer = setTimeout(() => {
      void loadWardrobe(true);
    }, 250);
  });

  const quickQueryClear = $('quick-wardrobe-query-clear');
  if (quickQueryClear) {
    quickQueryClear.addEventListener('click', () => {
      const view = wardrobeView();
      view.query = '';
      if (state.batchMode) state.batchIds.clear();
      clearWardrobeError();
      clearTimeout(wardrobeSearchTimer);
      const search = $('wardrobe-search');
      if (search) search.value = '';
      syncQuickQueryNote();
      void loadWardrobe(true);
    });
  }

  // ---------- 导入衣柜 ----------

  const importModal = $('import-modal');
  const importGroup = $('import-group');
  const importSubcategory = $('import-subcategory');
  const importError = $('import-error');
  /** 导入/编辑表单里正在编辑的版型属性；保存时直接作为 garmentAttributes 发送。 */
  let importAttributeDraft;
  let importAttributeHadValues = false;

  function importAttributeCategory() {
    return subcategoryOf(importSubcategory.value)?.category ?? '';
  }

  function renderImportAttributeControls(options = {}) {
    if (!importAttributeDraft) return;
    fillGarmentAttributeControls($('import-attributes'), importAttributeDraft, {
      category: importAttributeCategory(),
      open: options.open ?? importAttributeHadValues,
      onLayerChange: () => updateEditShapeHint(),
      onChange: () => updateEditShapeHint(),
    });
  }

  function resetImportAttributeControls(attributes) {
    importAttributeDraft = { ...(attributes ?? {}) };
    importAttributeHadValues = hasGarmentAttributes(importAttributeDraft);
    renderImportAttributeControls({ open: importAttributeHadValues });
  }

  /** 版型属性的稳定签名，用来判断编辑草稿里的版型是否改动过。 */
  function attributesSignature(attributes) {
    if (!attributes) return '';
    const keys = ['fit', 'silhouette', 'hemLandmark', 'sleeveLength', 'cuffLandmark', 'drape', 'occluded', 'reconstructionHint', 'reconstructed'];
    return JSON.stringify(keys.map((key) => attributes[key] ?? null).concat([(attributes.visibleParts ?? []).join(',')]));
  }

  /** 编辑弹窗：版型改过但正面图没重新生成时提示，引导先点“按当前版型重新生成”。 */
  function updateEditShapeHint() {
    const hint = $('edit-shape-hint');
    if (!hint) return;
    const item = editingWardrobeItem();
    const variant = editingWardrobeVariant(item);
    const draft = state.editDraft;
    if (!item || !variant || !draft || state.editVariantMode === 'add') {
      hint.hidden = true;
      return;
    }
    const frontPending = draft.front && draft.front.kind === 'new';
    const changed = attributesSignature(importAttributeDraft) !== attributesSignature(item.garmentAttributes);
    const show = (changed || variant.frontShapeStale) && !frontPending && !state.editRegenerating;
    hint.hidden = !show;
    hint.textContent = show ? '版型改动影响所有配色。当前配色的正面图还没按新版型重新生成；直接保存后试衣可能仍按旧版型。建议先点「按当前版型重新生成」。' : '';
  }

  /** 表单里的属性提交值：有值发对象；编辑时原本有值又被清空则发 null；否则不带这个键。 */
  function importAttributesPayload() {
    if (hasGarmentAttributes(importAttributeDraft)) return importAttributeDraft;
    if (state.importMode === 'edit' && importAttributeHadValues) return null;
    return undefined;
  }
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

  function importCreateLabels() {
    return state.importScope === 'temporary'
      ? { title: '导入衣服到临时衣柜', submit: '保存到临时衣柜' }
      : { title: '导入衣服到衣柜', submit: '保存到衣柜' };
  }

  function closeImportModal() {
    closeModalEl(importModal);
    clearEditDraft();
    state.importMode = 'create';
    state.editingWardrobeId = undefined;
    state.editingVariantId = undefined;
    state.editVariantMode = 'edit';
    state.editRegenerating = false;
    $('edit-replace-input').value = '';
    $('edit-detail-input').value = '';
    $('variant-bar').hidden = true;
    const labels = importCreateLabels();
    $('import-modal-title').textContent = labels.title;
    $('import-submit').textContent = labels.submit;
    $('import-create-images').hidden = false;
    editImages.hidden = true;
    clearImportError();
  }

  function openCreateModal() {
    if (wardrobeLocked()) return;
    state.importScope = state.wardrobeScope;
    closeImportModal();
    $('import-form').reset();
    importPreviews.textContent = '';
    fillImportGroups();
    resetImportAttributeControls();
    const labels = importCreateLabels();
    $('import-modal-title').textContent = labels.title;
    $('import-submit').textContent = labels.submit;
    $('import-create-images').hidden = false;
    editImages.hidden = true;
    $('variant-bar').hidden = true;
    clearImportError();
    state.importMode = 'create';
    state.editingWardrobeId = undefined;
    state.editingVariantId = undefined;
    state.editVariantMode = 'edit';
    openModalEl(importModal);
  }

  function detailSlotsOf(item) {
    return Object.keys(item.images)
      .filter((slot) => slot.startsWith('detail-'))
      .sort((a, b) => Number(a.slice('detail-'.length)) - Number(b.slice('detail-'.length)));
  }

  function newEditEntry(file) {
    return { kind: 'new', file, previewUrl: URL.createObjectURL(file) };
  }

  function buildEditDraft(variant) {
    return {
      front: { kind: 'existing', url: variant.images.front },
      back: variant.images.back ? { kind: 'existing', url: variant.images.back } : null,
      details: detailSlotsOf(variant).map((slot) => ({ kind: 'existing', slot, url: variant.images[slot] })),
      /** 第一次按版型重生成时，把当时的正面图备份为原图，保存时落到 source 槽位。 */
      sourceBackup: undefined,
    };
  }

  function editingWardrobeItem() {
    return state.editingWardrobeId ? wardrobeItemById(state.editingWardrobeId) : undefined;
  }

  function editingWardrobeVariant(item = editingWardrobeItem()) {
    if (!item || !state.editingVariantId) return undefined;
    return variantsOfItem(item).find((variant) => variant.id === state.editingVariantId);
  }

  function setVariantFormValues(variant) {
    $('import-color').value = variant?.color ?? '';
    $('import-pattern').value = variant?.pattern ?? '';
  }

  function renderVariantBar() {
    const bar = $('variant-bar');
    const tabs = $('variant-tabs');
    const item = editingWardrobeItem();
    if (!bar || !tabs) return;
    const show = state.importMode === 'edit' && item;
    bar.hidden = !show;
    tabs.textContent = '';
    if (!show) return;
    const variants = variantsOfItem(item);
    variants.forEach((variant, index) => {
      const tab = el('button', 'variant-tab');
      tab.type = 'button';
      tab.classList.toggle('active', state.editVariantMode === 'edit' && state.editingVariantId === variant.id);
      tab.disabled = wardrobeLocked();
      const img = document.createElement('img');
      img.src = thumbUrl(variant.images.front);
      img.alt = '';
      tab.append(img, el('span', null, variantLabelOf(variant, index)));
      tab.addEventListener('click', () => selectEditVariant(variant.id));
      tabs.append(tab);
    });
    const add = $('variant-add');
    add.disabled = wardrobeLocked();
    add.classList.toggle('active', state.editVariantMode === 'add');
    add.textContent = state.editVariantMode === 'add' ? '取消添加' : '+ 添加配色 / 图案';
    const remove = $('variant-delete');
    remove.hidden = state.editVariantMode !== 'edit' || variants.length <= 1;
    remove.disabled = wardrobeLocked();
  }

  /** 切换编辑中的配色：只替换当前配色的字段与图片草稿，共用信息和版型保持不动。 */
  function selectEditVariant(variantId) {
    const item = editingWardrobeItem();
    if (!item) return;
    const variant = variantsOfItem(item).find((entry) => entry.id === variantId);
    if (!variant) return;
    if (state.editVariantMode === 'add') {
      $('import-create-images').hidden = true;
      $('import-front').value = '';
      $('import-back').value = '';
      $('import-details').value = '';
      importPreviews.textContent = '';
      editImages.hidden = false;
    }
    clearEditDraft();
    state.editVariantMode = 'edit';
    state.editingVariantId = variant.id;
    state.editDraft = buildEditDraft(variant);
    state.editReplaceTarget = undefined;
    state.editRegenerating = false;
    setVariantFormValues(variant);
    $('import-modal-title').textContent = '编辑衣服';
    $('import-submit').textContent = '保存修改';
    clearImportError();
    renderVariantBar();
    renderEditImages();
  }

  /** 新增配色沿用当前款式信息，但必须上传这个配色自己的正面图。 */
  function startAddVariant() {
    const item = editingWardrobeItem();
    if (!item || state.importMode !== 'edit') return;
    if (state.editVariantMode === 'add') {
      selectEditVariant(state.editingVariantId ?? variantsOfItem(item)[0].id);
      return;
    }
    clearEditDraft();
    state.editVariantMode = 'add';
    state.editingVariantId = undefined;
    state.editReplaceTarget = undefined;
    state.editRegenerating = false;
    $('import-color').value = '';
    $('import-pattern').value = '';
    $('import-front').value = '';
    $('import-back').value = '';
    $('import-details').value = '';
    importPreviews.textContent = '';
    editImages.hidden = true;
    $('import-create-images').hidden = false;
    $('import-modal-title').textContent = '添加配色 / 图案';
    $('import-submit').textContent = '保存新配色';
    clearImportError();
    renderVariantBar();
  }

  async function removeEditingVariant() {
    const item = editingWardrobeItem();
    const variant = editingWardrobeVariant(item);
    if (!item || !variant || wardrobeLocked()) return;
    if (variantsOfItem(item).length <= 1) return;
    if (!window.confirm(`确定删除配色「${variantLabelOf(variant, variantsOfItem(item).indexOf(variant))}」？这个配色自己的图片也会一起删除。`)) return;
    clearImportError();
    try {
      const response = await apiFetch(
        `/api/wardrobe/${encodeURIComponent(item.id)}/variants/${encodeURIComponent(variant.id)}`,
        { method: 'DELETE' },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `删除配色失败 HTTP ${response.status}`);
      applyWardrobeItemUpdate(data.item, data.counts);
      state.wardrobeVariantChoice.set(item.id, variantsOfItem(data.item)[0].id);
      closeImportModal();
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    } catch (error) {
      showImportError(error instanceof Error ? error.message : String(error));
    }
  }

  function openEditModal(item, variantId) {
    if (wardrobeLocked()) return;
    closeColorPicker({ restoreFocus: false });
    clearEditDraft();
    const variants = variantsOfItem(item);
    const variant = variants.find((entry) => entry.id === variantId) ?? chosenVariantOf(item);
    state.importMode = 'edit';
    state.editingWardrobeId = item.id;
    state.editingVariantId = variant.id;
    state.editVariantMode = 'edit';
    state.editDraft = buildEditDraft(variant);
    state.editReplaceTarget = undefined;
    state.editRegenerating = false;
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
    setVariantFormValues(variant);
    $('import-link').value = item.link ?? '';
    $('import-notes').value = item.notes ?? '';
    resetImportAttributeControls(item.garmentAttributes);
    $('import-modal-title').textContent = '编辑衣服';
    $('import-submit').textContent = '保存修改';
    $('import-create-images').hidden = true;
    editImages.hidden = false;
    clearImportError();
    renderVariantBar();
    renderEditImages();
    openModalEl(importModal);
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
    makeZoomable(img, img.src, `查看${caption}大图`);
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
    frontRow.classList.remove('is-scanning');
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
    // 重新生成正面单品图期间：正面图区域显示扫描光带
    frontRow.classList.toggle('is-scanning', Boolean(state.editRegenerating));
    const regenBtn = $('edit-regenerate-front');
    if (regenBtn) {
      regenBtn.disabled = locked || Boolean(state.editRegenerating);
      regenBtn.textContent = state.editRegenerating ? '生成中…' : '按当前版型重新生成';
      regenBtn.classList.toggle('is-loading', Boolean(state.editRegenerating));
    }
    updateEditShapeHint();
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

  importGroup.addEventListener('change', () => {
    fillImportSubcategories();
    dropUnsupportedOcclusion(importAttributeDraft, importAttributeCategory());
    renderImportAttributeControls({ open: true });
  });
  importSubcategory.addEventListener('change', () => {
    dropUnsupportedOcclusion(importAttributeDraft, importAttributeCategory());
    renderImportAttributeControls({ open: true });
  });

  $('wardrobe-import').addEventListener('click', () => {
    openCreateModal();
  });

  $('variant-add').addEventListener('click', () => {
    if (wardrobeLocked()) return;
    startAddVariant();
  });

  $('variant-delete').addEventListener('click', () => {
    void removeEditingVariant();
  });

  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => {
      const targetId = button.dataset.close;
      if (targetId === 'import-modal') closeImportModal();
      else if (targetId === 'photo-import-modal') closePhotoImportModal();
      else closeModalEl($(targetId));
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
      else if (modal === photoImportModal) closePhotoImportModal();
      else closeModalEl(modal);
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

  /** data URL → File，供编辑草稿里的“新图”条目使用（保存时和普通上传一样走 readImageForUpload）。 */
  function dataUrlToFile(dataUrl, filename = 'image.jpg') {
    const match = /^data:([^;,]+)?;base64,(.*)$/i.exec(dataUrl);
    if (!match) throw new Error('图片数据格式不正确');
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new File([bytes], filename, { type: match[1] || 'image/jpeg' });
  }

  /** 把同源图片地址读成 File；格式不对时抛出中文错误。 */
  async function fetchUrlAsFile(url, filename = 'image.jpg') {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`读取图片失败 HTTP ${response.status}`);
    const blob = await response.blob();
    return new File([blob], filename, { type: blob.type || 'image/jpeg' });
  }

  /** 重生成正面图时的源图：优先用已经保存的原图，其次本次编辑的备份，最后才是当前正面图。 */
  async function editRegenerateSourceFile(variant) {
    if (variant.images.source) return fetchUrlAsFile(variant.images.source, 'source.jpg');
    const draft = state.editDraft;
    if (draft.sourceBackup) return draft.sourceBackup;
    if (draft.front.kind === 'new') return draft.front.file;
    return fetchUrlAsFile(draft.front.url, 'source.jpg');
  }

  /** 按当前表单里的品类、颜色、版型重新生成正面图，结果先放进编辑草稿，保存时才落盘。 */
  async function regenerateEditFront() {
    const id = state.editingWardrobeId;
    const draft = state.editDraft;
    const item = editingWardrobeItem();
    const variant = editingWardrobeVariant(item);
    if (!id || !draft || !item || !variant || state.editVariantMode === 'add' || wardrobeLocked() || state.editRegenerating) return;
    const subcategory = importSubcategory.value;
    if (!subcategoryOf(subcategory)) {
      showImportError('请先选择细分品类，再重新生成单品图');
      return;
    }
    clearImportError();
    state.editRegenerating = true;
    renderEditImages();
    try {
      const sourceFile = await editRegenerateSourceFile(variant);
      // 没有原图时，第一次重生成前的正面图就是原图；记下来，保存时落到 source 槽位。
      if (!variant.images.source && !draft.sourceBackup) draft.sourceBackup = sourceFile;
      const image = await readImageForUpload(sourceFile);
      // 当前草稿里的细节图（保留的旧图、替换后的新图、新加的图）作为附加参考图一起发送。
      const details = [];
      for (const entry of draft.details) {
        const detailFile = entry.kind === 'new' ? entry.file : await fetchUrlAsFile(entry.url, 'detail.jpg');
        details.push(await readImageForUpload(detailFile));
      }
      const attributes = importAttributesPayload();
      const response = await apiFetch('/api/wardrobe/regenerate-garment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image,
          ...(details.length > 0 ? { details } : {}),
          subcategory,
          color: $('import-color').value,
          pattern: $('import-pattern').value,
          ...(attributes && typeof attributes === 'object' ? { garmentAttributes: attributes } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `生成单品图失败 HTTP ${response.status}`);
      if (state.editDraft !== draft || state.editingWardrobeId !== id || state.editingVariantId !== variant.id) return;
      if (typeof data.image !== 'string') throw new Error('生成单品图失败：响应中没有图片');
      const next = newEditEntry(dataUrlToFile(data.image, 'front.jpg'));
      revokeEditEntry(draft.front);
      draft.front = next;
      renderEditImages();
    } catch (error) {
      if (state.editDraft === draft) {
        showImportError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (state.editDraft === draft) {
        state.editRegenerating = false;
        renderEditImages();
      }
    }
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

  /** 共用信息提交体；旧单品接口的 color/pattern 只投影主配色，所以固定回传主配色，避免清空。 */
  function sharedWardrobeEditBody(item) {
    const primary = variantsOfItem(item)[0];
    const body = {
      subcategory: importSubcategory.value,
      brand: $('import-brand').value,
      model: $('import-model').value,
      color: primary?.color ?? '',
      pattern: primary?.pattern ?? '',
      link: $('import-link').value,
      notes: $('import-notes').value,
    };
    const attributes = importAttributesPayload();
    if (attributes !== undefined) body.garmentAttributes = attributes;
    return body;
  }

  async function saveSharedWardrobeFields(id, item) {
    const response = await apiFetch(`/api/wardrobe/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sharedWardrobeEditBody(item)),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `保存款式信息失败 HTTP ${response.status}`);
      error.status = response.status;
      error.code = data.code;
      throw error;
    }
    return data;
  }

  /** 保存或新增变体后，把服务端返回的整条单品同步到列表、筛选和试衣状态。 */
  function applyWardrobeItemUpdate(updated, counts) {
    const id = updated.id;
    const updatedScope = wardrobeScopeOfItem(updated);
    const view = wardrobeView(updatedScope);
    const previous = state.wardrobeIndex.get(id);
    const matchedBefore = previous ? wardrobeItemMatchesView(previous, updatedScope) : false;
    state.wardrobeIndex.set(id, updated);
    const index = view.items.findIndex((entry) => entry.id === id);
    if (index >= 0) {
      if (wardrobeItemMatchesView(updated, updatedScope)) view.items[index] = updated;
      else {
        view.items.splice(index, 1);
        view.matched = Math.max(0, view.matched - 1);
      }
    } else if (wardrobeItemMatchesView(updated, updatedScope)) {
      view.items.unshift(updated);
      // 之前不命中、现在命中才增加命中数；未加载但本来就命中的条目已计入 matched。
      if (!matchedBefore) view.matched += 1;
    }
    for (const variant of variantsOfItem(updated)) {
      const color = variant.color?.trim();
      if (color && !view.colors.includes(color)) view.colors = [...view.colors, color];
    }
    applyWardrobeCounts(counts);
    chosenVariantOf(updated);
    // 已选中的衣服改了品类或可穿层次时，按新条件重新编排并清掉其它冲突选择。
    if (state.wardrobeIds.has(id)) reconcileSelectedWardrobeItem(id);
    syncColorOptions();
  }

  async function submitWardrobeEdit(submit) {
    const id = state.editingWardrobeId;
    const draft = state.editDraft;
    const item = editingWardrobeItem();
    const variant = editingWardrobeVariant(item);
    if (!id || !draft || !item || !variant) {
      showImportError('要编辑的衣服或配色不存在，可能已被删除');
      return;
    }
    submit.disabled = true;
    submit.textContent = '保存中…';
    try {
      const changes = planImageChanges(variant, draft);
      const images = {};
      for (const [slot, value] of Object.entries(changes)) {
        images[slot] = value === null ? null : await readImageForUpload(value);
      }
      // 按版型重生成过正面图时，把重生成前的原正面图落到 source 槽位，之后重生成都基于它。
      if (draft.sourceBackup && !variant.images.source) {
        images.source = await readImageForUpload(draft.sourceBackup);
      }
      await saveSharedWardrobeFields(id, item);
      const response = await apiFetch(
        `/api/wardrobe/${encodeURIComponent(id)}/variants/${encodeURIComponent(variant.id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            color: $('import-color').value,
            pattern: $('import-pattern').value,
            ...(Object.keys(images).length > 0 ? { images } : {}),
          }),
        },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || `保存配色失败 HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const updated = data.item;
      applyWardrobeItemUpdate(updated, data.counts);
      state.wardrobeVariantChoice.set(id, variant.id);
      const keepDetail = state.detailId === id && !detailModal.hidden;
      closeImportModal();
      if (keepDetail) openDetail(id);
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    } catch (error) {
      if (error && typeof error === 'object' && error.status === 404) {
        closeImportModal();
        removeWardrobeItemsLocally([id]);
        showWardrobeError('这件衣服已过期或不存在，已从选择中移除。');
        void loadWardrobe(true);
      } else {
        showImportError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      submit.disabled = false;
      submit.textContent = state.importMode === 'edit' ? '保存修改' : importCreateLabels().submit;
    }
  }

  /** 新配色只上传自己的整套图片；共用信息先保存，再以独立请求新增变体。 */
  async function submitVariantAdd(submit) {
    const id = state.editingWardrobeId;
    const item = editingWardrobeItem();
    if (!id || !item) {
      showImportError('要编辑的衣服不存在，可能已被删除');
      return;
    }
    const front = $('import-front').files[0];
    const back = $('import-back').files[0];
    const details = [...$('import-details').files].slice(0, 4);
    if (!front) {
      showImportError('新增配色必须上传这个配色自己的正面图');
      return;
    }
    submit.disabled = true;
    submit.textContent = '保存中…';
    try {
      const frontUrl = await readImageForUpload(front);
      const backUrl = back ? await readImageForUpload(back) : undefined;
      const detailUrls = [];
      for (const file of details) detailUrls.push(await readImageForUpload(file));
      await saveSharedWardrobeFields(id, item);
      const response = await apiFetch(`/api/wardrobe/${encodeURIComponent(id)}/variants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          color: $('import-color').value,
          pattern: $('import-pattern').value,
          images: { front: frontUrl, ...(backUrl ? { back: backUrl } : {}), details: detailUrls },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || `保存新配色失败 HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const updated = data.item;
      const added = variantsOfItem(updated).find((variant) => !variantsOfItem(item).some((old) => old.id === variant.id));
      applyWardrobeItemUpdate(updated, data.counts);
      if (added) state.wardrobeVariantChoice.set(id, added.id);
      closeImportModal();
      renderGarments();
      renderWardrobe();
      renderCombo();
      updateStart();
    } catch (error) {
      if (error && typeof error === 'object' && error.status === 404) {
        closeImportModal();
        removeWardrobeItemsLocally([id]);
        showWardrobeError('这件衣服已过期或不存在，已从选择中移除。');
        void loadWardrobe(true);
      } else {
        showImportError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      submit.disabled = false;
      submit.textContent = state.importMode === 'edit'
        ? (state.editVariantMode === 'add' ? '保存新配色' : '保存修改')
        : importCreateLabels().submit;
    }
  }

  $('import-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    clearImportError();
    if (state.importMode === 'edit') {
      if (state.editVariantMode === 'add') await submitVariantAdd($('import-submit'));
      else await submitWardrobeEdit($('import-submit'));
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
      const attributes = importAttributesPayload();
      const response = await apiFetch('/api/wardrobe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subcategory: importSubcategory.value,
          brand: $('import-brand').value,
          model: $('import-model').value,
          color: $('import-color').value,
          pattern: $('import-pattern').value,
          link: $('import-link').value,
          notes: $('import-notes').value,
          scope: state.importScope,
          ...(attributes !== undefined ? { garmentAttributes: attributes } : {}),
          images: { front: frontUrl, ...(backUrl ? { back: backUrl } : {}), details: detailUrls },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
      addWardrobeItemToState(data.item, data.counts);
      // 新条目直接选中；有冲突/层次需要编排时由统一规则处理，加不下则保留不选中。
      autoSelectWardrobeItem(data.item);
      closeModalEl(importModal);
      $('import-form').reset();
      importPreviews.textContent = '';
      fillImportGroups();
      renderGarments();
      renderWardrobe();
      renderUpload();
      renderProductImport();
      renderCombo();
      updateStart();
    } catch (error) {
      showImportError(error instanceof Error ? error.message : String(error));
    } finally {
      submit.disabled = false;
      submit.textContent = state.importMode === 'edit' ? '保存修改' : importCreateLabels().submit;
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

  $('edit-regenerate-front').addEventListener('click', () => {
    void regenerateEditFront();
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

  // ---------- 从照片导入衣柜 ----------

  const photoImportModal = $('photo-import-modal');
  const photoImportFile = $('photo-import-file');
  const photoImportFilePick = $('photo-import-file-pick');
  const photoImportFileLabel = $('photo-import-file-label');
  const photoImportParseBtn = $('photo-import-parse');
  const photoImportDoneBtn = $('photo-import-done');
  const photoImportPreview = $('photo-import-preview');
  const photoImportStatusEl = $('photo-import-status');
  const photoImportError = $('photo-import-error');
  const photoImportCandidatesEl = $('photo-import-candidates');
  const photoImportFoot = $('photo-import-foot');
  const photoImportFileName = $('photo-import-file-name');
  const photoImportActionEl = $('photo-import-action');
  const photoImportActionLabel = $('photo-import-action-label');
  const photoImportActionProps = $('photo-import-action-props');
  const photoImportActionPrompt = $('photo-import-action-prompt');
  const photoImportActionModel = $('photo-import-action-model');
  const photoImportActionUse = $('photo-import-action-use');
  const photoImportActionHint = $('photo-import-action-hint');

  /** 动作文本归一化：去首尾空白并把连续空白压成一个空格（与后端一致）。 */
  function normalizePoseActionText(value) {
    return String(value ?? '').trim().replace(/\s+/g, ' ');
  }

  /** 照片导入任务的纯界面状态：服务端快照只存数据，这里存展开项、输入草稿和轮询句柄。 */
  const photoImportUi = {
    expanded: new Set(),
    targetModelId: '',
    colorDrafts: new Map(),
    attributeTimers: new Map(),
    actionKey: '',
    actionCopy: undefined,
    actionReferenceUrl: '',
    actionPromise: Promise.resolve(),
    savedSeen: new Set(),
    pollTimer: null,
    pollInFlight: false,
    newSource: undefined,
    newFileName: '',
    selecting: false,
    starting: false,
    dismissing: false,
    composing: false,
    pendingRender: false,
  };

  function showPhotoImportError(message) {
    photoImportError.textContent = message;
    photoImportError.hidden = !message;
  }

  function setPhotoImportStatus(message, options = {}) {
    photoImportStatusEl.textContent = '';
    if (!message) {
      photoImportStatusEl.hidden = true;
      return;
    }
    if (options.busy) {
      const spinner = el('span', 'spinner inline');
      spinner.setAttribute('aria-hidden', 'true');
      photoImportStatusEl.append(spinner);
    }
    photoImportStatusEl.append(el('span', null, message));
    photoImportStatusEl.hidden = false;
  }

  let photoImportTicker = null;

  function stopPhotoImportTicker() {
    if (photoImportTicker) clearInterval(photoImportTicker);
    photoImportTicker = null;
  }

  function ensurePhotoImportTicker() {
    const should = !photoImportModal.hidden && state.photoImport?.parse?.status === 'running';
    if (!should) {
      stopPhotoImportTicker();
      return;
    }
    if (!photoImportTicker) {
      photoImportTicker = setInterval(() => syncPhotoImportStatus(), 1000);
    }
  }

  function photoImportSaved(candidate) {
    return candidate?.save?.status === 'saved';
  }

  function photoImportSaving(candidate) {
    return candidate?.save?.status === 'queued' || candidate?.save?.status === 'saving';
  }

  function photoImportRegenerating(candidate) {
    return candidate?.generation?.status === 'running';
  }

  function photoImportStatusText(job) {
    if (!job) return '';
    if (job.parse.status === 'running') {
      const started = Date.parse(job.parse.startedAt);
      const seconds = Number.isFinite(started) ? Math.max(0, Math.floor((Date.now() - started) / 1000)) : 0;
      const joined = job.candidates.filter(photoImportSaved).length;
      const progress = job.candidates.length > 0
        ? `已识别 ${job.candidates.length} 件，已加入 ${joined} 件；`
        : '';
      const tail = seconds >= 60 ? '照片里单品较多时会更久' : '';
      return `${progress}正在识别照片里的单品，已等待 ${seconds} 秒…${tail}`;
    }
    if (job.candidates.some(photoImportSaving)) {
      return '正在把识别到的单品加入衣柜…';
    }
    const generating = job.candidates.filter(photoImportRegenerating).length;
    if (generating > 0) return `正在生成 ${generating} 件单品图，可以关闭弹窗或先去做别的…`;
    if (job.parse.status === 'failed') return '';
    if (job.candidates.length > 0) {
      const joined = job.candidates.filter(photoImportSaved).length;
      const pending = job.candidates.length - joined;
      return pending > 0 ? `已加入 ${joined} 件，还有 ${pending} 件未加入。` : `已加入 ${joined} 件。`;
    }
    if (job.parse.status === 'succeeded') {
      return job.parse.warnings.length > 0
        ? '没有识别到可保存的单品；被遮挡且证据不足的单品已跳过，详见下方提示。'
        : '没有识别到可穿戴的单品，换一张更清晰的照片再试试。';
    }
    return '';
  }

  function syncPhotoImportStatus() {
    const job = state.photoImport;
    const busy = Boolean(job && (job.parse.status === 'running' || job.candidates.some(photoImportSaving)));
    setPhotoImportStatus(photoImportStatusText(job), { busy });
  }

  /** 衣柜工具栏“从照片导入”按钮：有当前导入时点它恢复进度，不清空。 */
  function syncPhotoImportEntry() {
    const btn = $('wardrobe-photo-import');
    if (!btn) return;
    const available = Boolean(state.vision?.available);
    btn.disabled = wardrobeLocked() || !available;
    if (!available) {
      btn.textContent = '从照片导入';
      btn.title = '视觉识别模型未配置，请联系管理员在“模型设置”中填写';
      return;
    }
    const job = state.photoImport;
    if (!job) {
      btn.textContent = '从照片导入';
      btn.title = '';
      return;
    }
    btn.textContent = job.active ? '从照片导入 · 进行中' : '从照片导入 · 查看结果';
    btn.title = '打开当前照片导入的进度';
  }

  function syncPhotoImportControls() {
    const job = state.photoImport;
    const parsing = job?.parse?.status === 'running';
    const saving = Boolean(job?.candidates?.some(photoImportSaving));
    const fileBusy = photoImportUi.selecting
      || photoImportUi.starting
      || photoImportUi.dismissing
      || saving;
    photoImportParseBtn.disabled = Boolean(job)
      || photoImportUi.starting
      || photoImportUi.selecting
      || photoImportUi.dismissing
      || !photoImportUi.newSource;
    photoImportParseBtn.textContent = parsing
      ? '识别中…'
      : photoImportUi.starting ? '正在开始…' : '开始识别';
    photoImportParseBtn.classList.toggle('is-loading', Boolean(parsing));
    photoImportFile.disabled = fileBusy;
    photoImportFilePick.classList.toggle('is-disabled', fileBusy);
    photoImportFilePick.setAttribute('aria-disabled', String(fileBusy));
    photoImportFileLabel.textContent = job ? '换一张' : '选择照片';
    photoImportDoneBtn.disabled = !job
      || photoImportUi.selecting
      || photoImportUi.starting
      || photoImportUi.dismissing
      || saving;
    photoImportActionUse.disabled = !job
      || job.parse.status !== 'succeeded'
      || !job.parse.action
      || photoImportActionModel.options.length === 0;
    // 关闭只隐藏弹窗，任何后台进行中都不拦着；真正清空由“完成”或“换一张”负责。
    for (const button of photoImportModal.querySelectorAll('[data-close="photo-import-modal"]')) {
      button.disabled = false;
    }
  }

  /** 照片导入弹窗的“识别到的动作”区块：单品生成中也可以点，动作本身不自动生成姿势。 */
  function renderPhotoImportAction() {
    const job = state.photoImport;
    const action = job?.parse?.status === 'succeeded' ? job.parse.action : null;
    photoImportActionEl.hidden = !action;
    if (!action) return;
    photoImportActionLabel.textContent = action.label;
    const propLabels = Array.isArray(action.props) ? action.props : [];
    photoImportActionProps.textContent = propLabels.length ? `道具：${propLabels.join('、')}` : '';
    photoImportActionProps.hidden = propLabels.length === 0;
    photoImportActionPrompt.textContent = action.prompt;
    const models = state.models.filter((model) => !model.builtin);
    const previous = photoImportUi.targetModelId || photoImportActionModel.value;
    photoImportActionModel.textContent = '';
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = model.name;
      photoImportActionModel.append(option);
    }
    // 用户在下拉框里改过的目标优先；没有改过再跟随当前模特。
    const preferred = [previous, state.personId].find((id) => models.some((model) => model.id === id));
    if (preferred) {
      photoImportActionModel.value = preferred;
      photoImportUi.targetModelId = preferred;
    }
    photoImportActionModel.disabled = models.length === 0;
    photoImportActionUse.disabled = models.length === 0;
    photoImportActionHint.textContent = models.length === 0
      ? '还没有自己的模特：先点右上角“+ 导入模特”添加一个模特，再回来把动作填入姿势弹窗。'
      : '会把动作提示词填入“生成新姿势”弹窗的自定义动作输入框，并在生成时参考照片中人物的姿势、表情和动作里用到的道具（如椅子、单车）；单品图生成中也可以直接去生成，确认后再点“生成自定义动作”。';
  }

  /** 收起时的一行摘要：第 N 件 · 细分名（退回大类名） · 颜色。 */
  function photoCandidateSummaryText(candidate) {
    const sub = candidate.subcategory ? subcategoryOf(candidate.subcategory) : undefined;
    const name = sub?.name
      || state.taxonomy.find((group) => group.id === candidate.category)?.name
      || '未选品类';
    const color = String(photoImportUi.colorDrafts.has(candidate.id)
      ? photoImportUi.colorDrafts.get(candidate.id)
      : candidate.color || '').trim();
    return [`第 ${candidate.index + 1} 件`, name, color].filter(Boolean).join(' · ');
  }

  function photoCandidateNeedsCategory(candidate) {
    return !candidate.subcategory || !subcategoryOf(candidate.subcategory);
  }

  /** 卡片头部状态：加入 / 生成进度，或需要用户处理的提示。 */
  function photoCandidateStatusNodes(candidate) {
    if (photoImportSaved(candidate)) return [el('span', 'tag', '已加入衣柜')];
    if (photoImportSaving(candidate) || photoImportRegenerating(candidate)) {
      const status = el('span', 'photo-candidate-saving');
      status.append(
        el('span', 'spinner inline'),
        el('span', null, photoImportSaving(candidate) ? '正在加入衣柜…' : '正在生成单品图…'),
      );
      return [status];
    }
    if (candidate.save.status === 'failed') {
      const failed = el('span', 'tag tag-warn', '加入失败');
      failed.title = candidate.save.error || '';
      return [failed];
    }
    if (candidate.generation.status === 'failed') {
      const regenFailed = el('span', 'tag tag-warn', '生成失败');
      regenFailed.title = candidate.generation.error || '';
      return [regenFailed];
    }
    if (photoCandidateNeedsCategory(candidate)) return [el('span', 'tag tag-warn', '待选细分')];
    return [el('span', 'tag', '待加入')];
  }

  /** 轮询重画卡片时按候选 id + 控件标识找回焦点；不依赖 CSS.escape。 */
  function photoImportControlByField(card, field) {
    if (!card) return null;
    if (field === 'color' || field === 'group' || field === 'sub') {
      return card.querySelector(`[data-import-field="${field}"]`);
    }
    if (field.startsWith('attr:')) {
      const key = field.slice(5);
      return Array.from(card.querySelectorAll('select[data-garment-attribute]'))
        .find((control) => control.getAttribute('data-garment-attribute') === key) || null;
    }
    if (field.startsWith('layer:')) {
      const layer = field.slice(6);
      return Array.from(card.querySelectorAll('.chip[data-layer]'))
        .find((control) => control.dataset.layer === layer) || null;
    }
    if (field.startsWith('aria:')) {
      const label = field.slice(5);
      return Array.from(card.querySelectorAll('input, select, textarea, button'))
        .find((control) => control.getAttribute('aria-label') === label) || null;
    }
    return null;
  }

  function restorePhotoImportFocus(info) {
    const card = Array.from(photoImportCandidatesEl.querySelectorAll('.photo-candidate'))
      .find((item) => item.dataset.candidateId === info.candidateId);
    const control = photoImportControlByField(card, info.field);
    if (!control || control.disabled) return;
    control.focus({ preventScroll: true });
    if (info.selectionStart !== null && typeof control.setSelectionRange === 'function') {
      control.setSelectionRange(info.selectionStart, info.selectionEnd ?? info.selectionStart);
    }
  }

  function renderPhotoImportCandidates() {
    const job = state.photoImport;
    // 先记下正在聚焦的控件和展开的属性编辑区，重建卡片后恢复，避免轮询打断输入。
    const activeElement = document.activeElement;
    let focusInfo = null;
    if (activeElement instanceof HTMLElement && photoImportCandidatesEl.contains(activeElement)) {
      const card = activeElement.closest('.photo-candidate');
      const candidateId = card?.dataset.candidateId;
      let field = activeElement.dataset.importField || '';
      if (!field && activeElement.matches('select[data-garment-attribute]')) {
        field = `attr:${activeElement.getAttribute('data-garment-attribute') || ''}`;
      } else if (!field && activeElement.classList.contains('chip') && activeElement.dataset.layer) {
        field = `layer:${activeElement.dataset.layer}`;
      } else if (!field && activeElement.getAttribute('aria-label')) {
        field = `aria:${activeElement.getAttribute('aria-label')}`;
      }
      if (candidateId && field) {
        focusInfo = {
          candidateId,
          field,
          selectionStart: typeof activeElement.selectionStart === 'number' ? activeElement.selectionStart : null,
          selectionEnd: typeof activeElement.selectionEnd === 'number' ? activeElement.selectionEnd : null,
        };
      }
    }
    const openAttributeEditors = new Set();
    for (const card of photoImportCandidatesEl.querySelectorAll('.photo-candidate')) {
      const candidateId = card.dataset.candidateId;
      const details = card.querySelector('.photo-candidate-attributes details');
      if (candidateId && details?.open) openAttributeEditors.add(candidateId);
    }
    photoImportCandidatesEl.textContent = '';
    if (!job) {
      photoImportCandidatesEl.hidden = true;
      photoImportFoot.hidden = true;
      return;
    }
    const parsing = job.parse.status === 'running';
    const finished = !parsing;
    const warnings = job.parse.warnings ?? [];
    // 识别到的单品全部由用户手动加入；识别进行中也可以先编辑/单件加入已有卡片。
    photoImportCandidatesEl.setAttribute('aria-busy', parsing ? 'true' : 'false');
    const hasCandidates = job.candidates.length > 0;
    // 没有候选但有警告（例如被遮挡的外套/下装证据不足被跳过）时也要显示，否则用户看不到跳过提示。
    photoImportCandidatesEl.hidden = !hasCandidates
      && warnings.length === 0
      && !job.parse.error
      && !parsing
      && !finished;
    photoImportFoot.hidden = false;
    if (hasCandidates) {
      const target = job.scope === 'temporary' ? '临时衣柜（7 天后自动清理）' : '我的衣柜';
      const joined = job.candidates.filter(photoImportSaved).length;
      photoImportCandidatesEl.append(
        el('p', 'hint', `识别到 ${job.candidates.length} 件单品，已加入 ${joined} 件到${target}；点每件的「展开」可修改品类、属性并加入衣柜。`),
      );
    }
    if (job.parse.error) {
      photoImportCandidatesEl.append(el('p', 'hint warning', job.parse.error));
    }
    for (const warning of warnings) {
      photoImportCandidatesEl.append(el('p', 'hint warning', warning));
    }
    for (const candidate of job.candidates) {
      const card = el('div', 'photo-candidate');
      card.dataset.candidateId = candidate.id;
      const saved = photoImportSaved(candidate);
      const saving = photoImportSaving(candidate);
      const regenerating = photoImportRegenerating(candidate);
      if (saved) card.classList.add('saved');

      const locked = saved || saving || regenerating;
      const thumb = el('button', `photo-candidate-thumb${regenerating ? ' is-scanning' : ''}`);
      thumb.type = 'button';
      thumb.title = '查看大图';
      thumb.setAttribute('aria-label', `查看第 ${candidate.index + 1} 件单品大图`);
      const img = el('img');
      img.src = candidate.imageUrl;
      img.alt = `第 ${candidate.index + 1} 件单品`;
      thumb.append(img);
      thumb.addEventListener('click', () => openLightbox(candidate.imageUrl));

      const body = el('div', 'photo-candidate-body');
      const summary = el('span', 'photo-candidate-summary', photoCandidateSummaryText(candidate));
      const status = el('span', 'photo-candidate-status');
      for (const node of photoCandidateStatusNodes(candidate)) status.append(node);
      const detailsId = `photo-candidate-details-${candidate.id}`;
      const expanded = photoImportUi.expanded.has(candidate.id);
      const toggle = el('button', 'ghost small photo-candidate-toggle', expanded ? '收起' : '展开');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-controls', detailsId);
      toggle.setAttribute('aria-label', `第 ${candidate.index + 1} 件单品详情`);
      const head = el('div', 'photo-candidate-head');
      head.append(summary, status, toggle);
      const detailsBox = el('div', 'photo-candidate-details');
      detailsBox.id = detailsId;
      detailsBox.hidden = !expanded;
      toggle.addEventListener('click', () => {
        if (photoImportUi.expanded.has(candidate.id)) photoImportUi.expanded.delete(candidate.id);
        else photoImportUi.expanded.add(candidate.id);
        const next = photoImportUi.expanded.has(candidate.id);
        detailsBox.hidden = !next;
        toggle.textContent = next ? '收起' : '展开';
        toggle.setAttribute('aria-expanded', String(next));
      });
      body.append(head, detailsBox);
      const fields = el('div', 'photo-candidate-fields');

      const groupLabel = document.createElement('label');
      groupLabel.append('大类');
      const groupSelect = document.createElement('select');
      groupSelect.dataset.importField = 'group';
      groupSelect.setAttribute('aria-label', `第 ${candidate.index + 1} 件单品大类`);
      for (const group of state.taxonomy) {
        const option = document.createElement('option');
        option.value = group.id;
        option.textContent = group.name;
        groupSelect.append(option);
      }
      const knownGroup = candidate.subcategory ? groupOf(candidate.subcategory)?.id : undefined;
      const fallbackGroup = state.taxonomy.find((group) => group.id === candidate.category)?.id;
      groupSelect.value = knownGroup ?? fallbackGroup ?? state.taxonomy[0]?.id ?? '';
      groupLabel.append(groupSelect);

      const subLabel = document.createElement('label');
      subLabel.append('细分');
      const subSelect = document.createElement('select');
      subSelect.dataset.importField = 'sub';
      subSelect.setAttribute('aria-label', `第 ${candidate.index + 1} 件单品细分`);
      const fillSubs = () => {
        subSelect.textContent = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '请选择细分';
        subSelect.append(placeholder);
        const group = state.taxonomy.find((entry) => entry.id === groupSelect.value);
        for (const sub of group?.subcategories ?? []) {
          const option = document.createElement('option');
          option.value = sub.id;
          option.textContent = sub.name;
          subSelect.append(option);
        }
        const valid = candidate.subcategory && subcategoryOf(candidate.subcategory);
        subSelect.value = valid && groupOf(candidate.subcategory)?.id === groupSelect.value
          ? candidate.subcategory
          : '';
      };
      fillSubs();
      subLabel.append(subSelect);

      const colorLabel = document.createElement('label');
      colorLabel.append('颜色');
      const colorField = document.createElement('input');
      colorField.type = 'text';
      colorField.maxLength = 40;
      colorField.placeholder = '例如 白色';
      colorField.dataset.importField = 'color';
      colorField.addEventListener('compositionstart', () => {
        photoImportUi.composing = true;
      });
      colorField.addEventListener('compositionend', () => {
        photoImportUi.composing = false;
        if (!photoImportUi.pendingRender) return;
        photoImportUi.pendingRender = false;
        setTimeout(() => {
          if (!photoImportModal.hidden && !photoImportUi.composing) renderPhotoImportModal();
        }, 0);
      });
      const colorValue = photoImportUi.colorDrafts.has(candidate.id)
        ? photoImportUi.colorDrafts.get(candidate.id)
        : candidate.color || '';
      colorField.value = colorValue;
      colorField.setAttribute('aria-label', `第 ${candidate.index + 1} 件单品颜色`);
      colorField.addEventListener('input', () => {
        photoImportUi.colorDrafts.set(candidate.id, colorField.value);
        summary.textContent = photoCandidateSummaryText(candidate);
      });
      colorField.addEventListener('change', () => {
        photoImportUi.colorDrafts.set(candidate.id, colorField.value);
        void patchPhotoImportCandidate(candidate, { color: colorField.value });
      });
      colorLabel.append(colorField);

      groupSelect.disabled = locked;
      subSelect.disabled = locked;
      colorField.disabled = locked;
      groupSelect.addEventListener('change', () => {
        fillSubs();
        void patchPhotoImportCandidate(candidate, { subcategory: '', category: groupSelect.value });
      });
      subSelect.addEventListener('change', () => {
        const nextSub = subSelect.value;
        void patchPhotoImportCandidate(
          candidate,
          nextSub
            ? { subcategory: nextSub, category: subcategoryOf(nextSub)?.category ?? '' }
            : { subcategory: '' },
        );
      });

      fields.append(groupLabel, subLabel, colorLabel);
      detailsBox.append(fields);

      if (hasGarmentAttributes(candidate.garmentAttributes)) {
        const badges = el('div', 'card-badges');
        appendGarmentAttributeBadges(badges, candidate.garmentAttributes);
        if (badges.childElementCount > 0) detailsBox.append(badges);
      }
      const attributesBox = el('div', 'photo-candidate-attributes');
      const attributes = { ...(candidate.garmentAttributes ?? {}) };
      fillGarmentAttributeControls(attributesBox, attributes, {
        category: candidate.category || subcategoryOf(candidate.subcategory)?.category || '',
        open: openAttributeEditors.has(candidate.id),
        onChange: () => schedulePhotoImportAttributePatch(candidate.id, attributes),
      });
      if (locked) {
        for (const control of attributesBox.querySelectorAll('select, input, button')) control.disabled = true;
      }
      detailsBox.append(attributesBox);
      if (candidate.garmentAttributes?.occluded) {
        const occluder = occluderName(candidate.garmentAttributes);
        const category = candidate.category || subcategoryOf(candidate.subcategory)?.category || '';
        const prefix = occluder ? `被${occluder}遮挡` : '有一部分被遮挡';
        const reconstruct = canReconstructOccluded(candidate.garmentAttributes, category);
        detailsBox.append(el(
          'p',
          'hint',
          reconstruct
            ? `${prefix}：重新生成单品图时会${requiresStrongOcclusionEvidence(category) ? '按该类单品的标准结构' : '按可见部分'}补全，结果标为「含推断部分」，请核对款式。`
            : `${prefix}，可见特征不足：不会按遮挡补全，请手动核对款式。`,
        ));
      }

      if (!saved && !saving) {
        const actions = el('div', 'photo-candidate-actions');
        const needsCategory = photoCandidateNeedsCategory(candidate);
        const saveFailed = candidate.save.status === 'failed';
        if (saveFailed) {
          detailsBox.append(el('p', 'hint is-warn', candidate.save.error || '加入衣柜失败，请重试'));
        } else if (needsCategory) {
          detailsBox.append(el('p', 'hint', '请选择细分品类后加入衣柜。'));
        }
        const addBtn = el('button', 'primary small', saveFailed ? '重新加入' : '加入衣柜');
        addBtn.type = 'button';
        addBtn.disabled = locked || needsCategory;
        addBtn.addEventListener('click', () => void addPhotoImportCandidate(candidate.id));
        actions.append(addBtn);
        const regenBtn = el(
          'button',
          `ghost small${regenerating ? ' is-loading' : ''}`,
          regenerating ? '生成中…' : '重新生成单品图',
        );
        regenBtn.type = 'button';
        regenBtn.disabled = locked;
        regenBtn.addEventListener('click', () => void regeneratePhotoImportCandidate(candidate.id));
        actions.append(regenBtn);
        detailsBox.append(actions);
      }
      if (candidate.generation.status === 'failed' && candidate.generation.error) {
        detailsBox.append(el('p', 'hint is-warn', candidate.generation.error));
      }

      card.append(thumb, body);
      photoImportCandidatesEl.append(card);
    }
    if (parsing) {
      const waiting = el('p', 'hint photo-import-waiting');
      waiting.append(el('span', 'spinner inline'), el('span', null, hasCandidates ? '正在识别下一件…' : '正在识别照片里的单品…'));
      photoImportCandidatesEl.append(waiting);
    }
    if (focusInfo) restorePhotoImportFocus(focusInfo);
  }

  function renderPhotoImportSource() {
    const job = state.photoImport;
    photoImportPreview.textContent = '';
    if (job) {
      photoImportFileName.textContent = job.fileName || '';
      const img = el('img');
      img.src = job.sourceUrl;
      img.alt = '待识别照片';
      photoImportPreview.append(img);
      photoImportPreview.hidden = false;
      photoImportPreview.classList.toggle('is-scanning', job.parse.status === 'running');
      return;
    }
    photoImportPreview.classList.remove('is-scanning');
    if (photoImportUi.newSource) {
      photoImportFileName.textContent = photoImportUi.newFileName || '';
      const img = el('img');
      img.src = photoImportUi.newSource;
      img.alt = '待识别照片';
      photoImportPreview.append(img);
      photoImportPreview.hidden = false;
      return;
    }
    photoImportFileName.textContent = '';
    photoImportPreview.hidden = true;
  }

  function renderPhotoImportModal() {
    renderPhotoImportSource();
    renderPhotoImportCandidates();
    renderPhotoImportAction();
    syncPhotoImportControls();
    syncPhotoImportStatus();
    ensurePhotoImportTicker();
  }

  /** 轮询更新时若正在输入法组词，等 compositionend 再重画，避免打断中文输入。 */
  function renderPhotoImportModalIfOpen() {
    if (photoImportModal.hidden) return;
    if (photoImportUi.composing) {
      photoImportUi.pendingRender = true;
      return;
    }
    renderPhotoImportModal();
  }

  function clearPhotoImportJobUi() {
    for (const timer of photoImportUi.attributeTimers.values()) clearTimeout(timer);
    photoImportUi.attributeTimers.clear();
    photoImportUi.expanded.clear();
    photoImportUi.colorDrafts.clear();
    photoImportUi.savedSeen = new Set();
  }

  /** 把服务端快照应用到界面；旧版本的响应不覆盖新快照。 */
  function applyPhotoImportJob(job) {
    const previous = state.photoImport;
    if (job && previous && job.id === previous.id && Number(job.version) <= Number(previous.version)) {
      return false;
    }
    if (!job) {
      const hadJob = Boolean(previous);
      state.photoImport = undefined;
      clearPhotoImportJobUi();
      if (hadJob) {
        photoImportUi.newSource = undefined;
        photoImportUi.newFileName = '';
        photoImportFile.value = '';
      }
      syncPhotoImportEntry();
      renderPhotoImportModalIfOpen();
      ensurePhotoImportPolling();
      return true;
    }
    if (!previous || previous.id !== job.id) {
      clearPhotoImportJobUi();
      photoImportUi.savedSeen = new Set(job.candidates.filter(photoImportSaved).map((item) => item.id));
      photoImportUi.expanded.clear();
    } else {
      for (const candidate of job.candidates) {
        if (photoImportSaved(candidate) && !photoImportUi.savedSeen.has(candidate.id)) {
          photoImportUi.savedSeen.add(candidate.id);
          void refreshPhotoImportWardrobe(job.scope);
        }
      }
    }
    state.photoImport = job;
    for (const candidate of job.candidates) {
      if (!photoImportUi.colorDrafts.has(candidate.id)) continue;
      const draft = photoImportUi.colorDrafts.get(candidate.id);
      if (draft.trim() === String(candidate.color || '').trim()) photoImportUi.colorDrafts.delete(candidate.id);
    }
    if (job.parse.status === 'succeeded' && job.parse.action) {
      void ensureRecognizedActionForJob(job);
    }
    syncPhotoImportEntry();
    renderPhotoImportModalIfOpen();
    ensurePhotoImportPolling();
    return true;
  }

  async function refreshPhotoImportWardrobe(scope) {
    try {
      if (state.wardrobeScope === scope) {
        await loadWardrobe(true);
      } else {
        const params = new URLSearchParams();
        params.set('scope', scope);
        params.set('limit', '1');
        const response = await apiFetch(`/api/wardrobe?${params.toString()}`);
        const data = await response.json().catch(() => ({}));
        if (response.ok && data.counts) applyWardrobeCounts(data.counts);
      }
      renderGarments();
      renderCombo();
      updateStart();
    } catch {
      // 衣柜刷新失败不影响照片导入任务本身；下次进入衣柜会重新加载。
    }
  }

  async function refreshPhotoImportJob() {
    if (photoImportUi.pollInFlight) return;
    photoImportUi.pollInFlight = true;
    const requestJobId = state.photoImport?.id ?? null;
    try {
      const response = await apiFetch('/api/photo-import');
      if (!response.ok) return;
      const data = await response.json().catch(() => ({}));
      const incoming = data.job ?? null;
      const currentId = state.photoImport?.id ?? null;
      // 请求在途时本地已清除/换了新任务：迟到的旧快照不能把旧任务或空状态盖回来。
      if (requestJobId !== currentId && (incoming?.id ?? null) !== currentId) return;
      applyPhotoImportJob(incoming);
    } catch {
      // 网络抖动保留上一份快照，下一次轮询再试。
    } finally {
      photoImportUi.pollInFlight = false;
      ensurePhotoImportPolling();
    }
  }

  function ensurePhotoImportPolling() {
    const job = state.photoImport;
    const should = Boolean(job && job.active);
    if (!should) {
      if (photoImportUi.pollTimer) clearTimeout(photoImportUi.pollTimer);
      photoImportUi.pollTimer = null;
      return;
    }
    if (photoImportUi.pollTimer || photoImportUi.pollInFlight) return;
    photoImportUi.pollTimer = setTimeout(() => {
      photoImportUi.pollTimer = null;
      void refreshPhotoImportJob();
    }, 1000);
  }

  async function photoImportRequest(path, options = {}) {
    const response = await apiFetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `操作失败 HTTP ${response.status}`);
    return data;
  }

  async function patchPhotoImportCandidate(candidate, patch) {
    const job = state.photoImport;
    if (!job) return;
    const pendingTimer = photoImportUi.attributeTimers.get(candidate.id);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      photoImportUi.attributeTimers.delete(candidate.id);
    }
    showPhotoImportError('');
    try {
      const data = await photoImportRequest(
        `/api/photo-import/tasks/${encodeURIComponent(job.id)}/candidates/${encodeURIComponent(candidate.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...patch, expectedRevision: candidate.revision }),
        },
      );
      if (data.job && state.photoImport?.id === data.job.id) applyPhotoImportJob(data.job);
    } catch (error) {
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      await refreshPhotoImportJob();
    }
  }

  function schedulePhotoImportAttributePatch(candidateId, attributes) {
    const pending = photoImportUi.attributeTimers.get(candidateId);
    if (pending) clearTimeout(pending);
    const timer = setTimeout(() => {
      photoImportUi.attributeTimers.delete(candidateId);
      const job = state.photoImport;
      const candidate = job?.candidates.find((item) => item.id === candidateId);
      if (!candidate || photoImportSaved(candidate) || photoImportSaving(candidate) || photoImportRegenerating(candidate)) {
        return;
      }
      void patchPhotoImportCandidate(candidate, { garmentAttributes: { ...attributes } });
    }, 250);
    photoImportUi.attributeTimers.set(candidateId, timer);
  }

  async function regeneratePhotoImportCandidate(candidateId) {
    const job = state.photoImport;
    const candidate = job?.candidates.find((item) => item.id === candidateId);
    if (!job || !candidate) return;
    if (photoCandidateNeedsCategory(candidate)) {
      showPhotoImportError('请先为这件单品选择细分品类，再重新生成单品图');
      return;
    }
    showPhotoImportError('');
    try {
      const data = await photoImportRequest(
        `/api/photo-import/tasks/${encodeURIComponent(job.id)}/candidates/${encodeURIComponent(candidate.id)}/garment-image`,
        { method: 'POST' },
      );
      if (data.job && state.photoImport?.id === data.job.id) applyPhotoImportJob(data.job);
    } catch (error) {
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      await refreshPhotoImportJob();
    }
  }

  async function addPhotoImportCandidate(candidateId) {
    const job = state.photoImport;
    const candidate = job?.candidates.find((item) => item.id === candidateId);
    if (!job || !candidate) return;
    if (photoCandidateNeedsCategory(candidate)) {
      showPhotoImportError('请先为这件单品选择细分品类，再加入衣柜');
      return;
    }
    showPhotoImportError('');
    try {
      const data = await photoImportRequest(
        `/api/photo-import/tasks/${encodeURIComponent(job.id)}/candidates/${encodeURIComponent(candidate.id)}/save`,
        { method: 'POST' },
      );
      if (data.job && state.photoImport?.id === data.job.id) applyPhotoImportJob(data.job);
    } catch (error) {
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      await refreshPhotoImportJob();
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
      reader.readAsDataURL(blob);
    });
  }

  async function loadPhotoImportReference(copy, url) {
    try {
      const response = await apiFetch(url);
      if (!response.ok) return;
      const dataUrl = await blobToDataUrl(await response.blob());
      if (state.recognizedAction === copy && dataUrl.startsWith('data:image/')) {
        copy.referenceImage = dataUrl;
        if (!poseModal.hidden) updateCustomPoseState();
      }
    } catch {
      // 参考图读取失败时保留纯文字动作，用户仍可生成。
    }
  }

  /** 把照片导入识别到的动作复制给姿势弹窗使用，参考图单独取一次。 */
  function ensureRecognizedActionForJob(job) {
    const action = job?.parse?.status === 'succeeded' ? job.parse.action : undefined;
    if (!action) return Promise.resolve(undefined);
    const key = `${job.id}:${action.label}:${action.prompt}`;
    if (photoImportUi.actionKey !== key) {
      const copy = {
        label: action.label,
        prompt: action.prompt,
        props: Array.isArray(action.props) ? [...action.props] : [],
      };
      state.recognizedAction = copy;
      photoImportUi.actionKey = key;
      photoImportUi.actionCopy = copy;
      photoImportUi.actionReferenceUrl = action.referenceUrl || '';
      photoImportUi.actionPromise = action.referenceUrl
        ? loadPhotoImportReference(copy, action.referenceUrl)
        : Promise.resolve();
    }
    return photoImportUi.actionPromise;
  }

  /** 关闭只隐藏弹窗；识别、单品生成和加入衣柜都留在服务端继续。 */
  function closePhotoImportModal() {
    photoImportUi.composing = false;
    photoImportUi.pendingRender = false;
    closeModalEl(photoImportModal);
    stopPhotoImportTicker();
    showPhotoImportError('');
    ensurePhotoImportPolling();
  }

  async function openPhotoImportModal() {
    if (wardrobeLocked()) return;
    if (!state.vision?.available) {
      showWardrobeError('视觉识别模型未配置，请联系管理员在“模型设置”中填写');
      return;
    }
    clearWardrobeError();
    showPhotoImportError('');
    photoImportUi.targetModelId = photoImportUi.targetModelId || state.personId || '';
    openModalEl(photoImportModal);
    renderPhotoImportModal();
    await refreshPhotoImportJob();
  }

  $('wardrobe-photo-import').addEventListener('click', () => {
    void openPhotoImportModal();
  });

  function confirmPhotoImportReplace(job) {
    if (!job.active && job.candidates.length === 0) return true;
    const message = job.active
      ? '换一张会停止正在进行的识别或单品图生成，并清空这次导入尚未加入衣柜的结果；已加入衣柜的单品不会撤回。确定要换吗？'
      : '换一张会清空这次照片导入的识别结果；已加入衣柜的单品不会撤回。确定要换吗？';
    return window.confirm(message);
  }

  async function selectPhotoImportFile(file) {
    if (state.photoImport || photoImportUi.selecting || photoImportUi.starting || photoImportUi.dismissing) return;
    showPhotoImportError('');
    setPhotoImportStatus('');
    photoImportUi.selecting = true;
    photoImportUi.newSource = undefined;
    photoImportUi.newFileName = file.name || '';
    photoImportFileName.textContent = photoImportUi.newFileName;
    photoImportPreview.textContent = '';
    photoImportPreview.hidden = true;
    syncPhotoImportControls();
    try {
      photoImportUi.newSource = await readImageForUpload(file, 1600);
    } catch (error) {
      photoImportUi.newSource = undefined;
      photoImportUi.newFileName = '';
      showPhotoImportError(error instanceof Error ? error.message : String(error));
    } finally {
      photoImportUi.selecting = false;
      renderPhotoImportSource();
      syncPhotoImportControls();
    }
  }

  async function replacePhotoImportWithFile(file) {
    const job = state.photoImport;
    if (!job || photoImportUi.selecting || photoImportUi.starting || photoImportUi.dismissing) return;
    if (job.candidates.some(photoImportSaving)) {
      showPhotoImportError('有单品正在加入衣柜，等它完成后再换一张');
      syncPhotoImportControls();
      return;
    }
    showPhotoImportError('');
    photoImportUi.selecting = true;
    syncPhotoImportControls();
    let source;
    try {
      source = await readImageForUpload(file, 1600);
    } catch (error) {
      photoImportUi.selecting = false;
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      syncPhotoImportControls();
      return;
    }
    const currentJob = state.photoImport;
    if (!currentJob || currentJob.id !== job.id) {
      photoImportUi.selecting = false;
      syncPhotoImportControls();
      await refreshPhotoImportJob();
      return;
    }
    if (currentJob.candidates.some(photoImportSaving)) {
      photoImportUi.selecting = false;
      showPhotoImportError('有单品正在加入衣柜，等它完成后再换一张');
      syncPhotoImportControls();
      await refreshPhotoImportJob();
      return;
    }
    if (!confirmPhotoImportReplace(currentJob)) {
      photoImportUi.selecting = false;
      syncPhotoImportControls();
      return;
    }
    try {
      await photoImportRequest(`/api/photo-import/tasks/${encodeURIComponent(job.id)}`, { method: 'DELETE' });
    } catch (error) {
      photoImportUi.selecting = false;
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      syncPhotoImportControls();
      await refreshPhotoImportJob();
      return;
    }
    if (state.photoImport && state.photoImport.id !== job.id) {
      // 删除在途时另一个标签页已建了新任务，不能把新任务清掉。
      photoImportUi.selecting = false;
      syncPhotoImportControls();
      await refreshPhotoImportJob();
      return;
    }
    applyPhotoImportJob(null);
    photoImportUi.newSource = source;
    photoImportUi.newFileName = file.name || '';
    photoImportUi.selecting = false;
    showPhotoImportError('');
    setPhotoImportStatus('');
    renderPhotoImportModalIfOpen();
  }

  photoImportFile.addEventListener('change', async () => {
    const file = photoImportFile.files && photoImportFile.files[0];
    photoImportFile.value = '';
    if (!file) return;
    if (state.photoImport) {
      await replacePhotoImportWithFile(file);
    } else {
      await selectPhotoImportFile(file);
    }
  });

  photoImportParseBtn.addEventListener('click', async () => {
    if (state.photoImport || photoImportUi.starting || !photoImportUi.newSource) return;
    showPhotoImportError('');
    photoImportUi.starting = true;
    syncPhotoImportControls();
    try {
      const fileName = photoImportUi.newFileName;
      const source = photoImportUi.newSource;
      const data = await photoImportRequest('/api/photo-import/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: source, fileName, scope: state.wardrobeScope }),
      });
      photoImportUi.newSource = undefined;
      photoImportUi.newFileName = '';
      photoImportFile.value = '';
      if (data.job) applyPhotoImportJob(data.job);
    } catch (error) {
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      // 响应丢失但服务端已建好任务，或者另一标签页刚建了任务：拉一次快照恢复。
      await refreshPhotoImportJob();
    } finally {
      photoImportUi.starting = false;
      renderPhotoImportModal();
    }
  });

  photoImportActionModel.addEventListener('change', () => {
    photoImportUi.targetModelId = photoImportActionModel.value;
  });

  photoImportActionUse.addEventListener('click', async () => {
    const job = state.photoImport;
    const action = job?.parse?.status === 'succeeded' ? job.parse.action : null;
    if (!job || !action) return;
    const models = state.models.filter((model) => !model.builtin);
    const target = models.find((model) => model.id === photoImportActionModel.value)
      ?? models.find((model) => model.id === photoImportUi.targetModelId)
      ?? models[0];
    if (!target) {
      showPhotoImportError('还没有自己的模特，请先点右上角“+ 导入模特”添加');
      return;
    }
    showPhotoImportError('');
    await ensureRecognizedActionForJob(job);
    if (photoImportUi.actionReferenceUrl && !photoImportUi.actionCopy?.referenceImage) {
      // 首次读取失败时，点按钮再试一次。
      photoImportUi.actionPromise = loadPhotoImportReference(photoImportUi.actionCopy, photoImportUi.actionReferenceUrl);
      await photoImportUi.actionPromise;
    }
    if (
      photoImportUi.actionCopy
      && !photoImportUi.actionCopy.referenceImage
      && photoImportUi.actionReferenceUrl
    ) {
      showPhotoImportError('动作参考图读取失败，将只按动作文字生成姿势');
    }
    if (state.personId !== target.id) selectModel(target);
    openPoseModal({ prefillAction: 'always' });
  });

  photoImportDoneBtn.addEventListener('click', async () => {
    const job = state.photoImport;
    if (!job) {
      closePhotoImportModal();
      return;
    }
    if (photoImportUi.selecting || photoImportUi.starting || photoImportUi.dismissing) return;
    if (job.active && !window.confirm('识别或单品图生成还在进行，点“完成”会清空本次导入并放弃未完成内容。确定吗？')) {
      return;
    }
    showPhotoImportError('');
    photoImportUi.dismissing = true;
    syncPhotoImportControls();
    try {
      await photoImportRequest(`/api/photo-import/tasks/${encodeURIComponent(job.id)}`, { method: 'DELETE' });
      if (!state.photoImport || state.photoImport.id === job.id) applyPhotoImportJob(null);
      closePhotoImportModal();
    } catch (error) {
      showPhotoImportError(error instanceof Error ? error.message : String(error));
      await refreshPhotoImportJob();
    } finally {
      photoImportUi.dismissing = false;
      syncPhotoImportControls();
    }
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
    img.alt = '模特照片预览';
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
      modelImportError.textContent = '请选择一张模特照片';
      modelImportError.hidden = false;
      return;
    }
    const submit = $('model-import-submit');
    submit.disabled = true;
    submit.textContent = '正在校验照片…';
    let data;
    try {
      const studio = $('model-studio').checked;
      const preservePrompt = preservePromptInput ? preservePromptInput.value.trim() : '';
      // 空串表示自动识别；手动选择的女/男优先于视觉模型的识别结果。
      const gender = $('model-gender') ? $('model-gender').value : '';
      // 模特原图保留到 2048 长边，生成姿势时细节更多；服务端还会再规范化一次。
      const dataUrl = await readImageForUpload(file, 2048);
      const response = await apiFetch('/api/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, dataUrl, studio, preservePrompt, gender }),
      });
      data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存失败 HTTP ${response.status}`);
    } catch (error) {
      modelImportError.textContent = error instanceof Error ? error.message : String(error);
      modelImportError.hidden = false;
      return;
    } finally {
      submit.disabled = false;
      submit.textContent = '保存到我的模特';
    }
    // 保存成功后的界面切换独立处理：导入弹窗随即关闭，这里出错要显示在页面顶部，
    // 写进已经隐藏的 modelImportError 会让失败悄无声息（如姿势弹窗没打开、也没提交生成任务）。
    try {
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.models.push(data.model);
      state.poseByModel[data.model.id] = data.model.sourcePoseId;
      closeModalEl(modelImportModal);
      $('model-import-form').reset();
      modelImportPreview.textContent = '';
      modelImportPreview.hidden = true;
      syncStudioOption();
      selectModel(data.model);
      if (data.model.style === 'studio') {
        openPoseModal({ selectAll: true, autoStart: true });
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  });

  // ---------- 生成姿势 ----------

  const poseModal = $('pose-modal');
  const presetList = $('preset-list');
  const poseError = $('pose-error');
  const poseCustomInput = $('pose-custom-input');
  const poseCustomCount = $('pose-custom-count');
  const poseCustomGenerate = $('pose-custom-generate');
  const poseCustomSource = $('pose-custom-source');
  const poseImportFile = $('pose-import-file');
  const poseImportPreview = $('pose-import-preview');
  const poseImportSubmit = $('pose-import-submit');
  const poseImportNote = $('pose-import-note');
  const poseImportError = $('pose-import-error');
  const poseImportStudioNote = $('pose-import-studio-note');
  const POSE_CUSTOM_MAX = 500;
  /** 与后端 IMPORTED_POSE_PRESET_ID 保持一致：手机导入照片的 presetId。 */
  const IMPORTED_POSE_PRESET_ID = 'imported';
  /** 导入照片的状态：busy 时（压缩/上传在途）禁用控件，避免连选覆盖。 */
  const poseImport = { dataUrl: '', fileName: '', busy: false };

  /** 当前模特（或指定模特）的最近一次姿势后台任务。 */
  function poseJobFor(modelId) {
    return modelId ? state.poseJobs[modelId] : undefined;
  }

  function modelActiveJob(modelId) {
    const job = poseJobFor(modelId);
    return job && job.active ? job : undefined;
  }

  function poseJobDone(job) {
    return job.items.filter((item) => item.status !== 'waiting' && item.status !== 'running').length;
  }

  function jobItemForPreset(job, presetId) {
    return job?.items?.find((item) => !item.customPrompt && item.presetId === presetId);
  }

  function poseJobFeedbackText(job) {
    if (!job || job.active) return '';
    const failed = job.items.filter((item) => item.status === 'failed').length;
    const cancelled = job.items.filter((item) => item.status === 'cancelled').length;
    const parts = [];
    if (failed > 0) parts.push(`${failed} 张生成失败，失败原因见对应行；可重新勾选后重试。`);
    if (cancelled > 0) parts.push(`${cancelled} 张已取消。`);
    return parts.join(' ');
  }

  /** 用服务端任务快照替换本地状态，并把已成功的姿势合并进模特（刷新后也能恢复到最新）。 */
  function applyPoseJobs(jobs) {
    if (!Array.isArray(jobs)) return;
    const next = {};
    for (const job of jobs) {
      if (!job || typeof job.modelId !== 'string') continue;
      next[job.modelId] = job;
      const model = state.models.find((item) => item.id === job.modelId);
      if (!model || !Array.isArray(job.items)) continue;
      for (const item of job.items) {
        if (item.status !== 'succeeded' || !item.pose) continue;
        if (!model.poses.some((pose) => pose.id === item.pose.id)) {
          model.poses.push(item.pose);
          state.poseByModel[model.id] = item.pose.id;
        }
        if (typeof item.sourcePoseId === 'string') model.sourcePoseId = item.sourcePoseId;
      }
    }
    state.poseJobs = next;
  }

  function renderAfterPoseJobs() {
    renderModels();
    renderPoses();
    renderCombo();
    const model = currentModel();
    if (!poseModal.hidden) {
      renderPresetList();
      updatePoseFooter();
      updateCustomPoseState();
      const text = poseJobFeedbackText(model ? poseJobFor(model.id) : undefined);
      if (text) {
        poseError.textContent = text;
        poseError.hidden = false;
      }
    }
    updateStart();
  }

  let posePollTimer = null;
  let posePollBusy = false;

  function hasActivePoseJob() {
    return Object.values(state.poseJobs).some((job) => job && job.active);
  }

  /** 有任务在跑时每 2 秒拉一次任务状态；没有任务时停表。 */
  function ensurePosePolling() {
    if (!hasActivePoseJob()) {
      if (posePollTimer) clearTimeout(posePollTimer);
      posePollTimer = null;
      return;
    }
    if (posePollTimer || posePollBusy) return;
    posePollTimer = setTimeout(() => {
      posePollTimer = null;
      void pollPoseJobs();
    }, 2000);
  }

  async function pollPoseJobs() {
    if (posePollBusy) return;
    posePollBusy = true;
    try {
      const response = await apiFetch('/api/pose-jobs');
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        applyPoseJobs(data.jobs ?? []);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        renderAfterPoseJobs();
      }
    } catch {
      // 网络抖动：下一次轮询再试。
    } finally {
      posePollBusy = false;
      ensurePosePolling();
    }
  }

  /** 同步自定义动作字数与按钮可用性。 */
  function updateCustomPoseState() {
    if (!poseCustomInput) return;
    const length = poseCustomInput.value.length;
    if (poseCustomCount) poseCustomCount.textContent = `${length} / ${POSE_CUSTOM_MAX}`;
    const model = currentModel();
    const jobActive = Boolean(model && modelActiveJob(model.id));
    if (poseCustomGenerate) {
      poseCustomGenerate.disabled = jobActive || poseCustomInput.value.trim().length === 0;
    }
    poseCustomInput.disabled = jobActive;
    const action = state.recognizedAction;
    const matchesAction = Boolean(action && normalizePoseActionText(poseCustomInput.value) === action.prompt);
    if (poseCustomSource) {
      poseCustomSource.hidden = !matchesAction;
      // action 为空时 matchesAction 必为 false，道具串只能在这里求值，不能提前取 action.props。
      poseCustomSource.textContent = matchesAction
        ? `已填入照片识别的动作：${action.label}${action.props?.length ? `（道具：${action.props.join('、')}）` : ''}，${action.referenceImage ? '生成时会参考照片中的姿势、表情和道具，改动文字后只按文字生成' : '可修改'}`
        : '';
    }
  }

  function setPoseImportError(message) {
    if (!poseImportError) return;
    poseImportError.textContent = message || '';
    poseImportError.hidden = !message;
  }

  /** 清空导入区；上传在途时不要调用。keepNote 保留成功提示。 */
  function resetPoseImport({ keepNote = false } = {}) {
    poseImport.dataUrl = '';
    poseImport.fileName = '';
    if (poseImportFile) {
      poseImportFile.value = '';
      poseImportFile.disabled = false;
    }
    if (poseImportPreview) {
      poseImportPreview.textContent = '';
      poseImportPreview.hidden = true;
    }
    if (poseImportSubmit) {
      poseImportSubmit.disabled = true;
      poseImportSubmit.textContent = '导入为新姿势';
    }
    if (!keepNote && poseImportNote) {
      poseImportNote.textContent = '';
      poseImportNote.hidden = true;
    }
    setPoseImportError('');
  }

  function renderPoseImportPreview() {
    if (!poseImportPreview) return;
    poseImportPreview.textContent = '';
    if (!poseImport.dataUrl) {
      poseImportPreview.hidden = true;
      return;
    }
    const img = document.createElement('img');
    img.src = poseImport.dataUrl;
    img.alt = poseImport.fileName || '待导入照片';
    poseImportPreview.append(img, el('span', 'import-pose-filename', poseImport.fileName || '照片'));
    poseImportPreview.hidden = false;
  }

  /** 选中照片后就地压缩成 JPEG data URL（与提交的是同一份），预览确认后再点导入。 */
  async function handlePoseImportFile() {
    const model = currentModel();
    if (!model || model.builtin || poseImport.busy) return;
    const file = poseImportFile?.files?.[0];
    if (!file) return;
    setPoseImportError('');
    if (poseImportNote) {
      poseImportNote.textContent = '';
      poseImportNote.hidden = true;
    }
    // 部分手机文件选择器给出的 type 为空，不在这里拒绝，交给后面的解码器判断。
    if (file.type && !file.type.startsWith('image/')) {
      setPoseImportError('请选择一张图片');
      if (poseImportFile) poseImportFile.value = '';
      return;
    }

    poseImport.busy = true;
    poseImport.dataUrl = '';
    poseImport.fileName = file.name || '照片';
    if (poseImportFile) poseImportFile.disabled = true;
    if (poseImportSubmit) poseImportSubmit.disabled = true;
    if (poseImportNote) {
      poseImportNote.textContent = '正在处理照片…';
      poseImportNote.hidden = false;
    }
    try {
      const dataUrl = await readImageForUpload(file, 2048);
      poseImport.dataUrl = dataUrl;
      poseImport.busy = false;
      renderPoseImportPreview();
      if (poseImportSubmit) poseImportSubmit.disabled = false;
      if (poseImportNote) poseImportNote.textContent = '选好了，点右边按钮校验并导入。';
    } catch (error) {
      poseImport.busy = false;
      poseImport.dataUrl = '';
      poseImport.fileName = '';
      if (poseImportFile) poseImportFile.value = '';
      if (poseImportPreview) {
        poseImportPreview.textContent = '';
        poseImportPreview.hidden = true;
      }
      if (poseImportNote) {
        poseImportNote.textContent = '';
        poseImportNote.hidden = true;
      }
      const reason = error instanceof Error ? error.message : '';
      setPoseImportError(`这张照片无法读取${reason ? `（${reason}）` : ''}，请换成 JPEG / PNG，或截图后再试`);
    } finally {
      if (poseImportFile) poseImportFile.disabled = false;
    }
  }

  /** 提交前先做一次视觉模型主体完整全身校验，通过后才登记为姿势；校验会记账。 */
  async function importPosePhoto() {
    const model = currentModel();
    if (!model || model.builtin || poseImport.busy || !poseImport.dataUrl) return;
    const modelId = model.id;

    poseImport.busy = true;
    setPoseImportError('');
    if (poseImportSubmit) {
      poseImportSubmit.disabled = true;
      poseImportSubmit.textContent = '正在校验…';
    }
    if (poseImportFile) poseImportFile.disabled = true;
    if (poseImportNote) {
      poseImportNote.textContent = '正在校验主体人物是否从头到脚入镜…';
      poseImportNote.hidden = false;
    }

    try {
      const response = await apiFetch(`/api/models/${encodeURIComponent(modelId)}/poses/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl: poseImport.dataUrl }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `导入失败 HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }

      const target = state.models.find((item) => item.id === modelId);
      if (target && data.pose) {
        target.poses = target.poses.filter((pose) => pose.id !== data.pose.id);
        target.poses.push(data.pose);
        if (typeof data.sourcePoseId === 'string' && data.sourcePoseId) target.sourcePoseId = data.sourcePoseId;
        state.poseByModel[modelId] = data.pose.id;
        renderModels();
        renderPoses();
        renderCombo();
        updateStart();
      }
      poseImport.busy = false;
      resetPoseImport({ keepNote: true });
      if (poseImportNote && target && data.pose && currentModel()?.id === modelId) {
        poseImportNote.textContent = `已通过全身校验并导入为「${data.pose.label || '新姿势'}」，设为当前姿势。`;
        poseImportNote.hidden = false;
      }
    } catch (error) {
      poseImport.busy = false;
      if (poseImportSubmit) {
        poseImportSubmit.disabled = false;
        poseImportSubmit.textContent = '导入为新姿势';
      }
      if (poseImportFile) poseImportFile.disabled = false;
      if (poseImportNote) {
        poseImportNote.textContent = '';
        poseImportNote.hidden = true;
      }
      setPoseImportError(error instanceof Error ? error.message : String(error));
    }
  }

  function presetGenerated(model, presetId) {
    return model.poses.some((pose) => pose.presetId === presetId);
  }

  function presetStatusText(model, presetId) {
    if (presetGenerated(model, presetId)) return '已生成';
    const item = jobItemForPreset(poseJobFor(model.id), presetId);
    if (!item) return '';
    if (item.status === 'running') return '生成中…';
    if (item.status === 'waiting') return '等待';
    if (item.status === 'failed') return '失败，可重试';
    if (item.status === 'cancelled') return '已取消';
    return '';
  }

  function updatePoseFooter() {
    const model = currentModel();
    if (!model) return;
    const job = modelActiveJob(model.id);
    const selected = modelPresets(model).filter((preset) => state.poseSelection.has(preset.id) && !presetGenerated(model, preset.id));
    const available = modelPresets(model).filter((preset) => !presetGenerated(model, preset.id));
    const poseCost = $('pose-cost');
    if (job) {
      poseCost.textContent = `后台生成中 ${poseJobDone(job)}/${job.items.length}，可以关掉弹窗做别的`;
    } else if (available.length === 0) {
      poseCost.textContent = '这个模特的姿势预设都已生成；想换一版可先删掉旧姿势。';
    } else if (selected.length === 0) {
      poseCost.textContent = '';
    } else {
      poseCost.textContent = `已选 ${selected.length} 张`;
    }
    const poseProgressTrack = $('pose-progress-track');
    const poseProgressLoad = $('pose-progress-load');
    if (poseProgressTrack && poseProgressLoad) {
      poseProgressTrack.hidden = !job;
      const total = job ? job.items.length : 0;
      poseProgressLoad.style.width = job && total > 0
        ? `${Math.round((poseJobDone(job) / total) * 100)}%`
        : '0%';
    }
    const button = $('pose-generate');
    button.disabled = Boolean(job) || selected.length === 0;
    const hasFailed = selected.some((preset) => jobItemForPreset(poseJobFor(model.id), preset.id)?.status === 'failed');
    button.textContent = job
      ? '生成中…'
      : selected.length > 0
        ? `${hasFailed ? '重试失败' : '开始生成'}（${selected.length} 张）`
        : '开始生成';
    button.classList.toggle('is-loading', Boolean(job));
  }

  function renderPresetList() {
    const model = currentModel();
    presetList.textContent = '';
    if (!model) return;
    const job = poseJobFor(model.id);
    const jobActive = Boolean(job && job.active);
    for (const preset of modelPresets(model)) {
      const generated = presetGenerated(model, preset.id);
      const item = jobItemForPreset(job, preset.id);
      const status = item?.status;
      const message = item?.error;
      const row = el('label', 'preset-row');
      row.classList.toggle('generated', generated);
      row.classList.toggle('running', status === 'running');
      row.classList.toggle('failed', status === 'failed');
      row.classList.toggle('checked', state.poseSelection.has(preset.id) && !generated);

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = !generated && state.poseSelection.has(preset.id);
      checkbox.disabled = generated || jobActive;
      checkbox.dataset.presetId = preset.id;
      checkbox.addEventListener('focus', () => {
        state.poseFocusId = preset.id;
      });
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) state.poseSelection.add(preset.id);
        else state.poseSelection.delete(preset.id);
        // 就地更新，不重建整个列表，避免键盘焦点掉回 body、无法连续勾选。
        row.classList.toggle('checked', checkbox.checked);
        row.classList.remove('failed');
        badge.textContent = presetStatusText(model, preset.id);
        badge.removeAttribute('title');
        updatePoseFooter();
      });

      const text = el('div', 'preset-text');
      text.append(el('div', 'preset-name', preset.name), el('div', 'preset-note', preset.note));
      const badgeText = presetStatusText(model, preset.id);
      const badge = el('span', 'preset-status', badgeText);
      if (status === 'failed' && message) badge.title = message;

      row.append(checkbox, text, badge);
      // 失败原因除 title 外给一行可见文本，触屏也能看到。
      if (status === 'failed' && message) {
        const errLine = el('div', 'preset-error', message.length > 40 ? `${message.slice(0, 40)}…` : message);
        errLine.title = message;
        row.append(errLine);
      }
      presetList.append(row);
    }
    // 全量重绘后把焦点恢复到当前操作的预设勾选框（如果仍存在）。
    if (state.poseFocusId) {
      const next = presetList.querySelector(`input[data-preset-id="${CSS.escape(state.poseFocusId)}"]`);
      if (next && !next.disabled) next.focus();
    }
  }

  function openPoseModal(options = {}) {
    const model = currentModel();
    if (!model || model.builtin) return;
    const { selectAll = false, autoStart = false, prefillAction } = options;
    const jobActive = Boolean(modelActiveJob(model.id));
    if (!jobActive) state.poseSelection.clear();
    if (selectAll && !jobActive) {
      for (const preset of modelPresets(model)) {
        if (!presetGenerated(model, preset.id)) state.poseSelection.add(preset.id);
      }
    }
    poseError.hidden = true;
    poseError.textContent = '';
    const freshStudio = model.style === 'studio' && !model.poses.some((pose) => pose.presetId !== IMPORTED_POSE_PRESET_ID);
    $('pose-modal-title').textContent = `${model.name} · ${freshStudio ? '生成棚拍套图' : '生成新姿势'}`;
    if (!poseImport.busy) resetPoseImport();
    if (poseImportStudioNote) poseImportStudioNote.hidden = model.style !== 'studio';
    const baseHint = model.style === 'studio'
      ? '每张都从上传原图单独生成：保持脸、发型、肤色和体型，换成纯白棚拍背景、纯白圆领 T 恤、深色直筒长裤和白鞋，再切换站姿；自定义动作里写了表情时，会按描述一并调整表情；原图只作参考，不会出现在姿势里。通用编辑模型不能保证完全像本人，生成后请先看效果再使用；点开始后会转到后台生成，可以关掉弹窗做别的，回来再看结果。'
      : '每张都从原始全身照单独生成，保持脸、体型、衣服和背景不变，只改站姿；自定义动作里写了表情时，会按描述一并调整表情。通用编辑模型不能保证完全像本人，生成后请先看效果再使用；点开始后会转到后台生成，可以关掉弹窗做别的，回来再看结果。';
    $('pose-modal-hint').textContent = model.preservePrompt
      ? `${baseHint} 保真关键词：${model.preservePrompt}`
      : baseHint;
    const finishedText = poseJobFeedbackText(poseJobFor(model.id));
    if (finishedText) {
      poseError.textContent = finishedText;
      poseError.hidden = false;
    }
    const action = state.recognizedAction;
    if (prefillAction && action && poseCustomInput) {
      if (prefillAction === 'always' || poseCustomInput.value.trim() === '') {
        poseCustomInput.value = action.prompt;
      }
    }
    renderPresetList();
    updatePoseFooter();
    updateCustomPoseState();
    openModalEl(poseModal);
    if (autoStart) void generateSelectedPoses();
  }

  $('pose-open').addEventListener('click', () => {
    openPoseModal({ prefillAction: 'ifEmpty' });
  });

  /** 提交后台任务：立即返回，进度由轮询更新。 */
  async function startPoseJob(model, body) {
    const response = await apiFetch(`/api/models/${encodeURIComponent(model.id)}/pose-jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `生成失败 HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    applyPoseJobs([...Object.values(state.poseJobs).filter((job) => job.modelId !== data.job.modelId), data.job]);
    if (data.budget) {
      state.budget = data.budget;
      renderHeader();
    }
    ensurePosePolling();
  }

  async function generateSelectedPoses() {
    const model = currentModel();
    if (!model || model.builtin || modelActiveJob(model.id)) return;
    const ids = modelPresets(model)
      .map((preset) => preset.id)
      .filter((id) => state.poseSelection.has(id) && !presetGenerated(model, id));
    if (ids.length === 0) return;

    poseError.hidden = true;
    poseError.textContent = '';
    try {
      await startPoseJob(model, { presetIds: ids });
      for (const id of ids) state.poseSelection.delete(id);
    } catch (error) {
      poseError.textContent = error instanceof Error ? error.message : String(error);
      poseError.hidden = false;
    }
    renderPresetList();
    updatePoseFooter();
    updateCustomPoseState();
    renderModels();
    renderPoses();
    renderCombo();
    updateStart();
  }

  $('pose-generate').addEventListener('click', () => {
    void generateSelectedPoses();
  });

  /** 生成一张自定义动作：提交后台任务，请求体为 { customPrompt }。 */
  async function generateCustomPose() {
    const model = currentModel();
    if (!model || model.builtin || modelActiveJob(model.id)) return;
    const customPrompt = poseCustomInput ? poseCustomInput.value.trim() : '';
    if (!customPrompt) {
      poseError.textContent = '请先填写自定义动作描述';
      poseError.hidden = false;
      return;
    }

    poseError.hidden = true;
    poseError.textContent = '';
    const action = state.recognizedAction;
    const matchesAction = Boolean(action && normalizePoseActionText(customPrompt) === action.prompt);
    const body = { customPrompt };
    if (action && matchesAction) {
      body.customLabel = action.label;
      // 动作提示词没被改动时，把识别照片的主体裁图作为姿势参考图一起发给生图模型。
      if (action.referenceImage) body.poseReference = action.referenceImage;
    }
    try {
      await startPoseJob(model, body);
      if (poseCustomInput) poseCustomInput.value = '';
    } catch (error) {
      poseError.textContent = `自定义动作生成失败：${error instanceof Error ? error.message : String(error)}`;
      poseError.hidden = false;
    }
    renderPresetList();
    updatePoseFooter();
    updateCustomPoseState();
    renderModels();
    renderPoses();
    renderCombo();
    updateStart();
  }

  if (poseCustomInput) {
    poseCustomInput.addEventListener('input', updateCustomPoseState);
    // 回车直接生成（Shift+Enter 换行）。
    poseCustomInput.addEventListener('keydown', (event) => {
      // 中文输入法选词时按回车只是确认候选词，不应触发生成。
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void generateCustomPose();
      }
    });
  }
  if (poseCustomGenerate) {
    poseCustomGenerate.addEventListener('click', () => {
      void generateCustomPose();
    });
  }
  if (poseImportFile) {
    poseImportFile.addEventListener('change', () => {
      void handlePoseImportFile();
    });
  }
  if (poseImportSubmit) {
    poseImportSubmit.addEventListener('click', () => {
      void importPosePhoto();
    });
  }

  // ---------- 详情与删除 ----------

  const detailModal = $('detail-modal');
  const detailBody = $('detail-body');
  const detailError = $('detail-error');

  function openDetail(id) {
    const item = wardrobeItemById(id);
    if (!item) return;
    state.detailId = id;
    detailError.hidden = true;
    $('detail-title').textContent = item.name;
    detailBody.textContent = '';

    const variants = variantsOfItem(item);
    const variant = chosenVariantOf(item);
    const variantIndex = variants.indexOf(variant);
    if (variants.length > 1) {
      const tabs = el('div', 'variant-tabs detail-variant-tabs');
      variants.forEach((entry, index) => {
        const tab = el('button', 'variant-tab');
        tab.type = 'button';
        tab.classList.toggle('active', entry.id === variant.id);
        const thumb = document.createElement('img');
        thumb.src = thumbUrl(entry.images.front);
        thumb.alt = '';
        tab.append(thumb, el('span', null, variantLabelOf(entry, index)));
        tab.addEventListener('click', () => {
          state.wardrobeVariantChoice.set(id, entry.id);
          renderWardrobe();
          renderGarments();
          renderCombo();
          openDetail(id);
        });
        tabs.append(tab);
      });
      detailBody.append(tabs);
    }
    const gallery = el('div', 'detail-gallery');
    for (const [slot, url] of Object.entries(variant.images)) {
      const label = slot === 'front' ? '正面' : slot === 'back' ? '背面' : slot === 'source' ? '原图' : `细节 ${slot.replace('detail-', '')}`;
      const box = el('div', 'preview-box');
      const img = el('img');
      img.src = url;
      img.alt = label;
      makeZoomable(img, url, `查看${label}大图`);
      box.append(img, el('span', 'muted', label));
      gallery.append(box);
    }
    detailBody.append(gallery);
    if (variant.frontShapeStale) {
      detailBody.append(
        el(
          'p',
          'hint is-warn',
          '版型改过了，但这个配色的正面单品图还没按新版型重新生成；建议点「编辑 → 按当前版型重新生成」并保存后再试衣。',
        ),
      );
    }

    const expiry = wardrobeScopeOfItem(item) === 'temporary' && item.expiresAt
      ? formatWardrobeExpiry(item.expiresAt)
      : '';
    const rows = [
      ['品类', `${groupOf(item.subcategory)?.name ?? ''} · ${item.subcategoryName ?? ''}`],
      ['品牌', item.brand],
      ['型号', item.model],
      ['配色 / 图案', variantLabelOf(variant, variantIndex)],
      ['颜色', variant.color],
      ['图案', variant.pattern],
      ['版型', garmentAttributesSummary(item.garmentAttributes)],
      ...(expiry ? [['到期', `${expiry}（加入后保留 7 天）`]] : []),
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
    const promote = $('detail-promote');
    if (promote) {
      promote.hidden = wardrobeScopeOfItem(item) !== 'temporary';
      promote.disabled = wardrobeLocked();
    }
    openModalEl(detailModal);
  }

  $('detail-promote').addEventListener('click', () => {
    if (wardrobeLocked()) return;
    const id = state.detailId;
    if (id) void promoteWardrobeItem(id);
  });

  $('detail-edit').addEventListener('click', () => {
    if (wardrobeLocked()) return;
    const item = wardrobeItemById(state.detailId);
    if (!item) return;
    openEditModal(item, chosenVariantOf(item).id);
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
      if (!response.ok) {
        const error = new Error(data.error || `删除失败 HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      removeWardrobeItemsLocally([id], data.counts);
    } catch (error) {
      const status = error && typeof error === 'object' ? error.status : undefined;
      if (status === 404) {
        removeWardrobeItemsLocally([id]);
        showWardrobeError('这件衣服已过期或不存在，已从选择中移除。');
        void loadWardrobe(true);
      } else {
        detailError.textContent = error instanceof Error ? error.message : String(error);
        detailError.hidden = false;
      }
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
  let progressStartedAtMs;

  /** 按等待时长给出诚实的阶段文案；多步试衣会带上当前步骤。 */
  function progressLabel(seconds) {
    const progress = activeTryonJob()?.progress;
    const stepPrefix = progress && progress.total > 1 ? `第 ${progress.current}/${progress.total} 步，` : '';
    if (seconds < 5) return `${stepPrefix}正在提交…`;
    if (seconds <= 90) return `${stepPrefix}云端生成中，已等待 ${seconds} 秒`;
    return `${stepPrefix}仍在生成，已等待 ${seconds} 秒（通常 30–90 秒，最长约 7 分钟）`;
  }

  /** 多步试衣：有真实步骤数时用分段指示当前第几步，单步则用不定量进度条。 */
  function syncProgressSteps() {
    const progress = activeTryonJob()?.progress;
    const total = progress && progress.total > 1 ? progress.total : 0;
    progressTrack.hidden = total > 0;
    progressSteps.hidden = total === 0;
    if (!total) return;
    if (progressSteps.childElementCount !== total) {
      progressSteps.textContent = '';
      for (let i = 0; i < total; i += 1) progressSteps.append(el('span', 'progress-step'));
    }
    const current = progress.current;
    [...progressSteps.children].forEach((node, index) => {
      const step = index + 1;
      node.classList.toggle('is-done', step < current);
      node.classList.toggle('is-current', step === current);
    });
  }

  /** 显示进度并每秒更新；startedAtMs 用任务的服务端开始时间，刷新后恢复时等待秒数也连续。 */
  function startProgress(startedAtMs = Date.now()) {
    const startedAt = Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
    // 同一个任务轮询刷新时只更新时间文案，不重置计时、不重复滚动。
    if (timer && progressStartedAtMs === startedAt) {
      progressText.textContent = progressLabel(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
      syncProgressSteps();
      return;
    }
    progressStartedAtMs = startedAt;
    clearInterval(timer);
    progressEl.hidden = false;
    const tick = () => {
      const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      progressText.textContent = progressLabel(seconds);
      syncProgressSteps();
    };
    tick();
    timer = setInterval(tick, 1000);
    // 窄屏布局下进度区在左侧面板之后，点完按钮可能看不到，主动滚入视口。
    if (typeof progressEl.scrollIntoView === 'function') {
      progressEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function stopProgress() {
    clearInterval(timer);
    timer = undefined;
    progressStartedAtMs = undefined;
    progressEl.hidden = true;
  }

  // ---------- 后台试衣任务 ----------

  let tryonPollTimer = null;
  let tryonPollBusy = false;
  /** 结果区展示序号：showResult / restoreLatestResult 各自递增，作废旧的历史恢复请求。 */
  let resultViewSeq = 0;

  /** 任务是否拿到了可展示的成功图（任务成功但记录失败/无图不算）。 */
  function hasDisplayableResult(job) {
    return Boolean(
      job
      && job.status === 'succeeded'
      && job.result?.resultUrl
      && job.result.record?.status === 'succeeded',
    );
  }

  /** 用服务端任务快照替换本地状态，并让进度区/按钮/结果区跟着当前任务状态走。 */
  function applyTryonJobs(jobs) {
    if (!Array.isArray(jobs)) return;
    state.tryonJobs = jobs.filter((job) => job && typeof job.id === 'string');
    const active = activeTryonJob();
    if (active) {
      resultEl.classList.add('is-stale');
      startProgress(Date.parse(active.startedAt));
    } else {
      stopProgress();
      resultEl.classList.remove('is-stale');
    }
    // 运行态不再锁衣柜等交互，轮询时只刷新开始按钮，避免重建衣柜 DOM 打断操作。
    updateStart();
  }

  /** 任务结束（成功或失败）只处理一次：显示结果/错误并刷新历史。 */
  function finishTryonJob(job, options = {}) {
    if (!job || job.status === 'running' || state.handledTryonJobId === job.id) return;
    state.handledTryonJobId = job.id;
    // boot() 恢复上次已完成的任务时 refresh=false：只显示结果，不当成“刚完成”来提醒。
    const live = options.refresh !== false;
    if (hasDisplayableResult(job)) {
      // 刷新恢复只展示缩略图，实时完成仍看原图。
      const restored = options.restored === true;
      showResult(job.result, { thumbnail: restored, restored });
      if (live) announceTryonDone(true);
    } else {
      const message = job.error || job.result?.record?.error || '试衣失败';
      showError(message);
      if (live) announceTryonDone(false, message);
    }
    if (live) markHistoryStale();
  }

  /**
   * 刷新后结果区恢复：展示历史里最新一张成功图（640 缩略图）。
   * 首屏历史里没有成功项但还有更早记录时，再按状态筛选取一条；只用于展示，不写回历史列表。
   */
  async function restoreLatestResult() {
    const seq = ++resultViewSeq;
    const usable = (item) => item && item.status === 'succeeded' && Boolean(item.resultUrl);
    let item = state.history.find(usable);
    if (!item && state.historyHasMore && state.historyCounts.ok > 0) {
      try {
        const response = await apiFetch('/api/history?limit=1&status=succeeded');
        if (seq !== resultViewSeq) return;
        if (response.ok) {
          const data = await response.json().catch(() => ({}));
          if (seq !== resultViewSeq) return;
          item = (Array.isArray(data.items) ? data.items : []).find(usable);
        }
      } catch {
        // 恢复失败保持静默：不覆盖当前错误提示，历史区自己的错误处理照常。
      }
      if (seq !== resultViewSeq) return;
    }
    if (!item) return;
    showResult(
      { record: item, resultUrl: item.resultUrl, downloadUrl: item.downloadUrl },
      { thumbnail: true, restored: true },
    );
  }

  /** 有任务在跑时每 2 秒拉一次任务状态；没有任务时停表。 */
  function ensureTryonPolling() {
    if (!activeTryonJob()) {
      if (tryonPollTimer) clearTimeout(tryonPollTimer);
      tryonPollTimer = null;
      return;
    }
    if (tryonPollTimer || tryonPollBusy) return;
    tryonPollTimer = setTimeout(() => {
      tryonPollTimer = null;
      void pollTryonJobs();
    }, 2000);
  }

  async function pollTryonJobs() {
    if (tryonPollBusy) return;
    tryonPollBusy = true;
    try {
      const response = await apiFetch('/api/tryon-jobs');
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        applyTryonJobs(data.jobs ?? []);
        finishTryonJob(latestTryonJob());
      }
    } catch {
      // 网络抖动：下一次轮询再试。
    } finally {
      tryonPollBusy = false;
      ensureTryonPolling();
    }
  }

  startBtn.addEventListener('click', async () => {
    if (state.busy || activeTryonJob()) return;
    clearError();
    state.busy = true;
    updateStart();
    renderWardrobe();
    // 不再立刻隐藏上一次结果：生成中半透明保留，失败时还能看到旧图。
    resultEl.classList.add('is-stale');
    startProgress();
    // 窄屏单列布局：进度和结果在左栏下面，点完按钮直接滚到「试衣结果」顶部。
    if (window.matchMedia('(max-width: 900px)').matches) {
      const panel = $('result-panel');
      if (panel && typeof panel.scrollIntoView === 'function') {
        const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        panel.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
      }
    }

    const pose = selectedPose();
    const upload = buildUploadPayload();
    const outerwearWear = selectedOuterwearWear();
    const bagCarry = selectedBagCarry();
    const scarfWear = selectedScarfWear();
    const tieWear = selectedTieWear();
    const fitAdjustments = selectedFitAdjustments();
    const layerAssignments = selectedLayerAssignments();
    const wardrobeSelections = [...state.wardrobeIds]
      .map((id) => {
        const item = wardrobeItemById(id);
        return item ? { itemId: id, variantId: chosenVariantOf(item).id } : undefined;
      })
      .filter(Boolean);
    const payload = {
      personId: state.personId,
      poseId: pose?.id,
      garmentIds: [...state.garmentIds],
      wardrobeSelections,
      ...(upload ? { upload } : {}),
      ...(layerAssignments.length > 0 ? { layerAssignments } : {}),
      ...(outerwearWear.length > 0 ? { outerwearWear } : {}),
      ...(bagCarry.length > 0 ? { bagCarry } : {}),
      ...(scarfWear.length > 0 ? { scarfWear } : {}),
      ...(tieWear.length > 0 ? { tieWear } : {}),
      ...(fitAdjustments.length > 0 ? { fitAdjustments } : {}),
      ...(explicitImageSizePayload() ? { imageSize: explicitImageSizePayload() } : {}),
    };

    try {
      // 后台试衣：立即返回任务，生成在服务端继续；刷新页面后从 bootstrap / 轮询恢复。
      const response = await apiFetch('/api/tryon-jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || `请求失败 HTTP ${response.status}`);
        error.status = response.status;
        error.code = data.code;
        error.fallback = data.fallback;
        error.missingWardrobeIds = data.missingWardrobeIds;
        error.missingWardrobeVariants = data.missingWardrobeVariants;
        throw error;
      }
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      applyTryonJobs(data.job ? [data.job] : []);
      ensureTryonPolling();
    } catch (error) {
      if (error && error.status === 409) {
        // 别的标签页或刷新前提交的任务还在跑：直接接管它的进度。
        await pollTryonJobs();
      } else {
        const code = error && typeof error === 'object' ? error.code : undefined;
        const missingWardrobeIds = error && typeof error === 'object' && Array.isArray(error.missingWardrobeIds)
          ? error.missingWardrobeIds
          : [];
        const missingVariants = error && typeof error === 'object' && Array.isArray(error.missingWardrobeVariants)
          ? error.missingWardrobeVariants
          : [];
        if (code === 'WARDROBE_ITEMS_MISSING' && missingWardrobeIds.length > 0) {
          removeWardrobeItemsLocally(missingWardrobeIds);
          void loadWardrobe(true);
          showError('选中的部分单品已过期或不存在，已从组合中移除，请重新选择。');
        } else if (code === 'WARDROBE_VARIANTS_MISSING' && missingVariants.length > 0) {
          for (const entry of missingVariants) {
            if (!entry || typeof entry.itemId !== 'string') continue;
            state.wardrobeVariantChoice.delete(entry.itemId);
            removeSelection('wardrobe', entry.itemId);
          }
          void loadWardrobe(true);
          showError('所选配色已不存在，相关单品已从组合中移除，请重新选择配色。');
        } else {
          showError(error instanceof Error ? error.message : String(error));
        }
        if ((code === 'IMPORT_EXPIRED' || code === 'IMPORT_NOT_FOUND') && state.upload?.kind === 'import') {
          state.upload = undefined;
          state.productImport.loading = false;
          state.productImport.result = undefined;
          state.productImport.error = '解析结果已过期或不存在，请重新解析链接，或手动上传图片。';
          state.productImport.fallback = true;
          renderProductImport();
          renderUpload();
          renderCombo();
        }
      }
    } finally {
      state.busy = false;
      // 没有后台任务在跑时才收起进度/去掉半透明；任务在跑时进度区由 applyTryonJobs 接管。
      if (!activeTryonJob()) {
        stopProgress();
        resultEl.classList.remove('is-stale');
      }
      updateStart();
      renderWardrobe();
    }
  });

  function shapeResultLabel(check, repair) {
    if (!check) return '';
    if (check.status === 'mismatch') {
      if (repair?.status === 'succeeded') return '版型已校正';
      if (repair?.status === 'failed') return '版型校验有差异，修补未成功';
      return '版型校验有差异';
    }
    if (check.status === 'pass') return '版型已验证';
    return '版型未能核对';
  }

  function shapeFieldLabel(field) {
    const spec = GARMENT_ATTRIBUTE_FIELDS.find((entry) => entry.key === field);
    return spec?.label ?? String(field);
  }

  function shapeValueLabel(field, value) {
    const spec = GARMENT_ATTRIBUTE_FIELDS.find((entry) => entry.key === field);
    const label = spec ? garmentAttributeOptionLabel(spec, value) : '';
    return label || String(value);
  }

  function appendShapeCheckMeta(container, record) {
    const check = record.shapeCheck;
    if (!check) return;
    const block = el('div', 'shape-check');
    block.append(el('div', 'hint', shapeResultLabel(check, record.shapeRepair)));
    if (Array.isArray(check.mismatches) && check.mismatches.length > 0) {
      const list = el('ul', 'shape-mismatch-list');
      for (const mismatch of check.mismatches) {
        const subject = mismatch.label ? `${mismatch.label} · ` : '';
        list.append(el('li', null,
          `${subject}${shapeFieldLabel(mismatch.field)}：期望「${shapeValueLabel(mismatch.field, mismatch.expected)}」，实际「${shapeValueLabel(mismatch.field, mismatch.observed)}」`));
      }
      block.append(list);
    }
    if (check.status === 'unverifiable' && check.reason === 'no-visible-fields') {
      block.append(el('div', 'hint', '画面里看不清可核对的版型部位。'));
    }
    container.append(block);
  }

  function renderResultShapeAction() {
    const visible = Boolean(resultShapeRunId);
    resultShapeRepair.hidden = !visible;
    if (!visible) {
      resultShapeRepair.disabled = false;
      resultShapeRepair.textContent = '核对并修正版型';
      resultShapeMessageEl.hidden = true;
      resultShapeMessageEl.textContent = '';
      resultShapeMessageEl.classList.remove('is-error');
      return;
    }
    resultShapeRepair.disabled = resultShapeBusy;
    resultShapeRepair.textContent = resultShapeBusy ? '正在核对修正…' : '核对并修正版型';
    resultShapeMessageEl.hidden = !resultShapeMessage;
    resultShapeMessageEl.textContent = resultShapeMessage;
    resultShapeMessageEl.classList.toggle('is-error', resultShapeMessageError);
  }

  async function repairResultShape() {
    const runId = resultShapeRunId;
    if (!runId || resultShapeBusy) return;
    resultShapeBusy = true;
    resultShapeMessage = '';
    resultShapeMessageError = false;
    renderResultShapeAction();
    try {
      const response = await apiFetch(`/api/history/${encodeURIComponent(runId)}/shape-repair`, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `核对失败 HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      let item = data.item;
      try {
        const fresh = await apiFetch(`/api/history/${encodeURIComponent(runId)}`);
        if (fresh.ok) {
          const freshData = await fresh.json().catch(() => ({}));
          if (freshData.item) item = freshData.item;
        }
      } catch {
        // 返回体里已有更新后的记录，重新拉取失败时继续使用它。
      }
      if (!item || item.runId !== runId) throw new Error('没有取到更新后的结果记录');
      const index = state.history.findIndex((entry) => entry.runId === runId);
      if (index >= 0) state.history[index] = item;
      const repaired = Boolean(data.repaired);
      const check = item.shapeCheck ?? data.shapeCheck;
      const repair = item.shapeRepair ?? data.shapeRepair;
      resultShapeBusy = false;
      showResult(
        { record: item, resultUrl: item.resultUrl, downloadUrl: item.downloadUrl },
        repaired ? { version: Date.now() } : {},
      );
      resultShapeMessage = repaired
        ? '已按核对结果修正版型'
        : shapeResultLabel(check, repair) || '版型核对完成';
      resultShapeMessageError = false;
      renderResultShapeAction();
    } catch (error) {
      resultShapeBusy = false;
      resultShapeMessage = error instanceof Error ? error.message : String(error);
      resultShapeMessageError = true;
      renderResultShapeAction();
    }
  }

  function showResult(data, options = {}) {
    resultViewSeq += 1;
    const record = data.record;
    if (data.resultUrl) {
      const displayUrl = options.version !== undefined ? withCacheBust(data.resultUrl, options.version) : data.resultUrl;
      // 刷新恢复只加载 640 缩略图；点图灯箱会再请求 1024，原图仍留给链接与下载。
      resultImg.src = options.thumbnail ? withImageWidth(displayUrl, 640) : displayUrl;
      resultLink.href = displayUrl;
      const downloadBase = data.downloadUrl ?? `${data.resultUrl}?download=1`;
      resultDownload.href = options.version !== undefined ? withCacheBust(downloadBase, options.version) : downloadBase;
      resultDownload.hidden = false;
      resultEl.hidden = false;
    } else {
      resultDownload.hidden = true;
      resultDownload.removeAttribute('href');
      resultEl.hidden = true;
    }
    resultMeta.textContent = '';
    resultCostEl = null;
    if (options.restored) {
      resultMeta.append(el('div', 'hint', `最近一次成功结果 · ${formatDateTime(record.startedAt)}`));
    }
    if (record.status === 'succeeded') {
      const stageLabel = record.stageCount > 1 ? ` · 分 ${record.stageCount} 步` : '';
      const costLine = costNode(record, `成功 · ${(record.durationMs / 1000).toFixed(1)} 秒${stageLabel} · `);
      resultMeta.append(costLine);
      resultCostEl = { runId: record.runId, el: costLine.lastElementChild };
      appendShapeCheckMeta(resultMeta, record);
      resultMeta.append(el('div', null, '运行目录：'));
      resultMeta.append(el('code', null, `runs/${record.runId}/`));
    } else {
      resultMeta.append(el('div', null, `失败：${record.error || '未知错误'}`));
    }
    if (data.budget) {
      state.budget = data.budget;
      renderHeader();
    }
    state.resultRunId = data.resultUrl && record.status === 'succeeded' ? record.runId : undefined;
    resultOotd.hidden = !state.resultRunId;
    resultShapeBusy = false;
    resultShapeMessage = '';
    resultShapeMessageError = false;
    resultShapeRunId = state.resultRunId && record.provider === 'relay' && state.shapeCheck?.available
      ? record.runId
      : undefined;
    renderResultShapeAction();
  }

  resultImg.addEventListener('click', (event) => {
    if (!resultImg.src) return;
    // 结果图包在 target="_blank" 的链接里：只开灯箱，不要同时打开新标签页。
    event.preventDefault();
    openLightbox(resultImg.src);
  });

  // ---------- 一套多拍 / OOTD 画册 ----------

  const ootdModal = $('ootd-modal');
  let ootdPollTimer = null;
  let ootdSelected = new Set();
  let ootdSelectedBatch = '';
  let ootdBusy = false;

  function stopOotdPolling() {
    if (ootdPollTimer) clearTimeout(ootdPollTimer);
    ootdPollTimer = null;
  }

  /**
   * 多拍任务结束后刷新源结果的消费显示：结果区若正显示该源图就就地更新消费节点，
   * 同时把状态里的历史项换成带最新派生费用的版本（历史卡片由 markHistoryStale 负责刷新）。
   */
  async function refreshDerivedCost(runId) {
    if (!runId) return;
    try {
      const response = await apiFetch(`/api/history/${encodeURIComponent(runId)}`);
      if (!response.ok) return;
      const data = await response.json().catch(() => ({}));
      const item = data.item;
      if (!item) return;
      const index = state.history.findIndex((entry) => entry.runId === runId);
      if (index >= 0) state.history[index] = item;
      if (resultCostEl && resultCostEl.runId === runId && state.resultRunId === runId) {
        const cost = derivedCostLabel(item);
        resultCostEl.el.textContent = cost.text;
        if (cost.title) resultCostEl.el.title = cost.title;
        else resultCostEl.el.removeAttribute('title');
      }
    } catch {
      // 消费刷新失败不影响多拍结果，下次刷新页面会带上最新值。
    }
  }

  function ootdStatusLabel(status) {
    if (status === 'succeeded') return '已完成';
    if (status === 'failed') return '失败';
    if (status === 'running') return '生成中…';
    if (status === 'cancelled') return '已取消';
    return '等待中';
  }

  function resetOotdSelection(set) {
    if (!set || set.mode !== 'plan') {
      ootdSelected = new Set();
      ootdSelectedBatch = '';
      return;
    }
    if ((set.planBatchId || '') !== ootdSelectedBatch) {
      ootdSelected = new Set();
      ootdSelectedBatch = set.planBatchId || '';
    }
    const valid = new Set((set.proposals || []).map((plan) => plan.id));
    for (const id of [...ootdSelected]) {
      if (!valid.has(id)) ootdSelected.delete(id);
    }
  }

  function renderOotdProposals(set, options) {
    const { locked, busy } = options;
    const proposalsEl = $('ootd-proposals');
    const replanBtn = $('ootd-replan');
    const renderBtn = $('ootd-render');
    const selectStatus = $('ootd-select-status');
    proposalsEl.textContent = '';
    const shots = set.shots || [];
    const selectedCount = [...ootdSelected].length;
    for (const plan of set.proposals || []) {
      const selected = locked
        ? shots.some((shot) => shot.planId === plan.id)
        : ootdSelected.has(plan.id);
      const card = el('label', `ootd-proposal${selected ? ' is-selected' : ''}${locked ? ' is-locked' : ''}`);
      const head = el('div', 'ootd-proposal-head');
      const checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected;
      checkbox.disabled = locked || busy;
      checkbox.addEventListener('change', () => {
        if (locked || busy) return;
        if (checkbox.checked) ootdSelected.add(plan.id);
        else ootdSelected.delete(plan.id);
        renderOotd();
      });
      head.append(checkbox, el('span', 'ootd-proposal-title', plan.title), el('span', 'ootd-proposal-label', plan.labelEn));
      card.append(head);
      const meta = el('dl', 'ootd-proposal-meta');
      const rows = [
        ['场景', plan.scene],
        ['姿势', plan.pose],
        ['景别', plan.composition?.framing],
        ['人物占比', plan.composition?.subjectScale],
        ['机位', plan.composition?.cameraAngle],
        ['构图', plan.composition?.lensLook],
        ['光线', plan.lighting],
      ];
      for (const [name, value] of rows) {
        if (!value) continue;
        meta.append(el('dt', null, name), el('dd', null, value));
      }
      card.append(meta);
      const details = el('details', 'ootd-proposal-prompt');
      details.append(el('summary', null, '查看生图提示词'));
      details.append(el('p', null, plan.prompt));
      card.append(details);
      proposalsEl.append(card);
    }
    replanBtn.hidden = locked;
    replanBtn.disabled = busy;
    renderBtn.hidden = locked;
    if (locked) {
      selectStatus.textContent = '已开始生成，本次方案和选择已锁定；失败项可点“重试未完成”。';
      renderBtn.disabled = true;
      return;
    }
    renderBtn.disabled = busy || selectedCount < 2 || selectedCount > 4;
    renderBtn.textContent = `开始生成（${selectedCount} 张）`;
    if (busy) selectStatus.textContent = '正在处理…';
    else if (selectedCount < 2) selectStatus.textContent = '请至少选择 2 张拍摄方案';
    else selectStatus.textContent = `已选 ${selectedCount} 张`;
  }

  // ---------- 精灵动图：逐张生成，格内悬停/点播（canvas 切格播放） ----------
  const ootdSpritePlayers = new Set();
  const ootdSpriteImages = new Map();
  let ootdSpriteSyncBound = false;

  function stopOotdSpritePlayers() {
    for (const player of [...ootdSpritePlayers]) player.destroy();
  }

  function syncOotdSpritePlayers() {
    for (const player of [...ootdSpritePlayers]) player.sync();
  }

  function bindOotdSpriteGlobalSync() {
    if (ootdSpriteSyncBound) return;
    ootdSpriteSyncBound = true;
    document.addEventListener('visibilitychange', syncOotdSpritePlayers);
    if (typeof MutationObserver === 'function') {
      new MutationObserver(syncOotdSpritePlayers).observe(ootdModal, { attributes: true, attributeFilter: ['hidden'] });
    }
  }

  function loadOotdSpriteImage(url) {
    let entry = ootdSpriteImages.get(url);
    if (entry) return entry;
    const image = new Image();
    const next = { image, state: 'loading', promise: null };
    next.promise = new Promise((resolve, reject) => {
      image.onload = () => {
        next.state = 'loaded';
        resolve(image);
      };
      image.onerror = () => {
        next.state = 'error';
        reject(new Error('load failed'));
      };
    });
    next.promise.catch(() => {});
    image.src = url;
    ootdSpriteImages.set(url, next);
    return next;
  }

  function createOotdSpritePlayer(cell, canvas, toggleButton, meta, url) {
    const cols = Math.max(1, Number(meta.cols) || 1);
    const rows = Math.max(1, Number(meta.rows) || 1);
    const frames = cols * rows;
    const frameMs = Math.max(40, Number(meta.frameMs) || 220);
    const imageEntry = loadOotdSpriteImage(url);
    const image = imageEntry.image;
    const ctx = canvas.getContext('2d');
    let loaded = false;
    let failed = false;
    let manualOn = false;
    let hoverOn = false;
    let frame = 0;
    let acc = 0;
    let raf = 0;
    let lastTs = 0;

    const draw = () => {
      if (!loaded || !ctx) return;
      const col = frame % cols;
      const row = Math.floor(frame / cols) % rows;
      const sx = Math.floor((col * image.naturalWidth) / cols);
      const sw = Math.floor(((col + 1) * image.naturalWidth) / cols) - sx;
      const sy = Math.floor((row * image.naturalHeight) / rows);
      const sh = Math.floor(((row + 1) * image.naturalHeight) / rows) - sy;
      if (sw <= 0 || sh <= 0) return;
      ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    };

    const isActive = () => loaded && !failed
      && (manualOn || hoverOn) && !document.hidden && !ootdModal.hidden;

    const tick = (ts) => {
      raf = 0;
      if (!isActive()) return;
      if (!lastTs) lastTs = ts;
      acc += ts - lastTs;
      lastTs = ts;
      if (acc >= frameMs) {
        const steps = Math.floor(acc / frameMs);
        acc -= steps * frameMs;
        frame = (frame + steps) % frames;
        draw();
      }
      raf = requestAnimationFrame(tick);
    };

    const sync = () => {
      const active = isActive();
      if (active) {
        if (!raf) {
          lastTs = 0;
          draw();
          raf = requestAnimationFrame(tick);
        }
        canvas.hidden = false;
        cell.classList.add('is-sprite-playing');
      } else {
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
        canvas.hidden = true;
        cell.classList.remove('is-sprite-playing');
      }
      if (toggleButton) {
        toggleButton.textContent = manualOn ? '看静图' : '播放动图';
        toggleButton.setAttribute('aria-pressed', manualOn ? 'true' : 'false');
      }
    };

    const failLoad = () => {
      failed = true;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      canvas.hidden = true;
      cell.classList.add('is-sprite-error');
      if (toggleButton) toggleButton.disabled = true;
      const note = el('div', 'ootd-sprite-load-error', '灵动图加载失败，可重新生成');
      const media = cell.querySelector('.ootd-cell-media');
      (media || cell).append(note);
    };

    imageEntry.promise.then(() => {
      loaded = true;
      canvas.width = Math.max(1, Math.floor(image.naturalWidth / cols));
      canvas.height = Math.max(1, Math.floor(image.naturalHeight / rows));
      frame = 0;
      draw();
      sync();
    }, failLoad);

    const player = {
      sync,
      destroy() {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        ootdSpritePlayers.delete(player);
      },
      toggleManual() {
        if (failed) return;
        manualOn = !manualOn;
        if (manualOn) frame = 0;
        sync();
      },
      setHover(next) {
        const value = Boolean(next);
        if (value === hoverOn) return;
        hoverOn = value;
        if (hoverOn) frame = 0;
        sync();
      },
    };
    bindOotdSpriteGlobalSync();
    ootdSpritePlayers.add(player);
    return player;
  }

  function renderOotd() {
    stopOotdSpritePlayers();
    const grid = $('ootd-grid');
    const note = $('ootd-note');
    const retryBtn = $('ootd-retry');
    const download = $('ootd-download');
    const statusEl = $('ootd-status');
    const preview = $('ootd-card-preview');
    const previewImg = $('ootd-card-img');
    const animPreview = $('ootd-anim-preview');
    const animImg = $('ootd-anim-img');
    const animDownload = $('ootd-anim-download');
    const sourcePreview = $('ootd-source-preview');
    const sourceImg = $('ootd-source-img');
    const planActions = $('ootd-plan-actions');
    const planBtn = $('ootd-plan-btn');
    const analysis = $('ootd-analysis');
    const proposalsSection = $('ootd-proposals-section');
    const sizeEl = $('ootd-size');
    const set = state.ootdSet;

    resetOotdSelection(set);
    grid.textContent = '';
    grid.hidden = true;
    if (sizeEl) {
      sizeEl.hidden = !(set && set.imageSize);
      sizeEl.textContent = set && set.imageSize
        ? `出图尺寸：${imageSizeLabel(set.imageSize)}（创建多拍时锁定）`
        : '';
    }
    sourcePreview.hidden = true;
    planActions.hidden = true;
    analysis.hidden = true;
    proposalsSection.hidden = true;
    retryBtn.hidden = true;
    download.hidden = true;
    download.removeAttribute('href');
    preview.hidden = true;
    previewImg.removeAttribute('src');
    animPreview.hidden = true;
    animImg.removeAttribute('src');
    animDownload.hidden = true;
    animDownload.removeAttribute('href');
    statusEl.textContent = '';
    if (!set) {
      if (!note.textContent) note.hidden = true;
      return;
    }
    note.hidden = true;

    const planMode = set.mode === 'plan';
    const planningActive = Boolean(
      set.job?.operation === 'plan' && (set.active || set.job?.status === 'running'),
    );
    const hasShots = (set.shots || []).length > 0;

    if (planMode) {
      if (!hasShots) {
        sourcePreview.hidden = false;
        sourceImg.src = thumbUrl(set.sourceUrl);
        sourceImg.onclick = () => openLightbox(set.sourceUrl);
      }
      if (set.analysis) {
        analysis.hidden = false;
        analysis.textContent = `AI 穿搭分析：${set.analysis}`;
      }
      if (!hasShots && (set.proposals || []).length === 0) {
        planActions.hidden = false;
        planBtn.disabled = planningActive || ootdBusy;
        if (planningActive) {
          note.hidden = false;
          note.textContent = 'AI 正在看这套穿搭，生成 4 个拍摄方案…';
        } else if (set.job?.status === 'failed' && set.job?.error) {
          note.hidden = false;
          note.textContent = `方案生成失败：${set.job.error}`;
        }
      } else if (!hasShots) {
        proposalsSection.hidden = false;
        renderOotdProposals(set, { locked: false, busy: planningActive || ootdBusy });
        if (planningActive) {
          note.hidden = false;
          note.textContent = 'AI 正在重新分析这套穿搭，旧方案暂时保留…';
        } else if (set.job?.status === 'failed' && set.job?.error) {
          note.hidden = false;
          note.textContent = `换一批方案失败：${set.job.error}；可以继续使用下面的旧方案，或再试一次。`;
        }
      } else {
        proposalsSection.hidden = false;
        renderOotdProposals(set, { locked: true, busy: false });
      }
    }

    if (!hasShots) return;

    grid.hidden = false;
    const spriteJob = set.job?.operation === 'sprite' ? set.job : null;
    const spriteActive = Boolean(spriteJob && (set.active || spriteJob.status === 'running'));
    const spriteCost = Number(set.costs?.spriteCny);
    const spriteCostText = Number.isFinite(spriteCost) && spriteCost > 0 ? `（${moneyFine(spriteCost)}）` : '';
    const panels = [
      { key: 'source', label: '原图', url: set.sourceUrl, status: 'succeeded' },
      ...set.shots.map((shot) => ({
        key: shot.planId || shot.sceneId,
        slot: shot.slot,
        label: shot.title || shot.labelEn || '多拍',
        url: shot.url,
        status: shot.status,
        error: shot.error,
        sprite: shot.sprite,
        spriteUrl: shot.spriteUrl,
        spriteDownloadUrl: shot.spriteDownloadUrl,
        spriteGifDownloadUrl: shot.spriteGifDownloadUrl,
      })),
    ];
    for (const panel of panels) {
      const cell = el('div', `ootd-cell is-${panel.status}`);
      cell.append(el('div', 'ootd-cell-label', panel.label));
      const shotSlot = panel.slot;
      const spriteJobForSlot = shotSlot && spriteJob && spriteJob.slot === shotSlot ? spriteJob : null;
      const slotSpriteRunning = Boolean(spriteJobForSlot && spriteActive);
      const slotSpriteFailed = Boolean(spriteJobForSlot && !spriteActive && spriteJobForSlot.status === 'failed');
      if (panel.url) {
        const img = el('img');
        img.src = thumbUrl(panel.url);
        img.alt = panel.label;
        img.addEventListener('click', () => openLightbox(panel.url));
        if (shotSlot) {
          const media = el('div', 'ootd-cell-media');
          media.append(img);
          if (slotSpriteRunning) {
            const overlay = el('div', 'ootd-sprite-overlay');
            overlay.append(el('div', 'spinner'));
            overlay.append(el('span', null, 'AI 正在生成 6 格灵动图…'));
            media.append(overlay);
          }
          if (panel.sprite && panel.spriteUrl) {
            cell.classList.add('has-sprite');
            media.append(el('div', 'ootd-sprite-badge', '灵动图'));
            const canvas = el('canvas', 'ootd-sprite-canvas');
            canvas.hidden = true;
            canvas.setAttribute('role', 'img');
            canvas.setAttribute('aria-label', `${panel.label}灵动图（6 帧换姿势循环）`);
            media.append(canvas);
            const actions = el('div', 'ootd-cell-actions');
            const toggleButton = el('button', 'ootd-sprite-toggle', '播放动图');
            toggleButton.type = 'button';
            toggleButton.disabled = slotSpriteRunning;
            toggleButton.addEventListener('click', () => {
              if (cell._spritePlayer) cell._spritePlayer.toggleManual();
            });
            const regen = el('button', 'ootd-sprite-regen', '重新生成');
            regen.type = 'button';
            regen.disabled = spriteActive || ootdBusy;
            regen.title = `重新调用 1 次图像模型生成灵动图${spriteCostText ? `（约 ${moneyFine(spriteCost)}）` : ''}`;
            regen.addEventListener('click', () => void requestOotdShotSprite(shotSlot));
            const download = el('a', 'ootd-sprite-download', '下载动图');
            download.href = panel.spriteGifDownloadUrl || panel.spriteUrl;
            download.download = '';
            download.title = '下载 6 帧循环 GIF 动图';
            actions.append(toggleButton, regen, download);
            cell.append(media, actions);
            if (slotSpriteFailed && spriteJobForSlot?.error) {
              cell.append(el('div', 'ootd-cell-error', `生成失败：${spriteJobForSlot.error}`));
            }
            const spriteUrl = `${panel.spriteUrl}?v=${encodeURIComponent(panel.sprite.generatedAt || '')}`;
            cell._spritePlayer = createOotdSpritePlayer(cell, canvas, toggleButton, panel.sprite, spriteUrl);
            const canHoverPlay = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
              && window.matchMedia?.('(hover: hover)').matches;
            if (canHoverPlay) {
              cell.addEventListener('pointerenter', () => {
                if (!slotSpriteRunning) cell._spritePlayer?.setHover(true);
              });
              cell.addEventListener('pointerleave', () => cell._spritePlayer?.setHover(false));
            }
          } else {
            cell.append(media);
            const actions = el('div', 'ootd-cell-actions');
            const generate = el(
              'button',
              'ootd-sprite-generate',
              slotSpriteRunning ? '生成中…' : slotSpriteFailed ? '重试生成' : `生成动图${spriteCostText}`,
            );
            generate.type = 'button';
            generate.disabled = spriteActive || ootdBusy;
            generate.title = spriteActive && !slotSpriteRunning
              ? '这个搭配集正在处理，等它完成后再试'
              : `只对这张场景图调用 1 次图像模型，生成 6 格精灵图${spriteCostText ? `（约 ${moneyFine(spriteCost)}）` : ''}`;
            generate.addEventListener('click', () => void requestOotdShotSprite(shotSlot));
            actions.append(generate);
            cell.append(actions);
            if (slotSpriteFailed && spriteJobForSlot?.error) {
              cell.append(el('div', 'ootd-cell-error', `生成失败：${spriteJobForSlot.error}`));
            }
          }
        } else {
          cell.append(img);
          cell.append(el('div', 'ootd-cell-status', '已完成'));
        }
      } else {
        const placeholder = el('div', 'ootd-placeholder');
        if (panel.status === 'waiting' || panel.status === 'running') placeholder.append(el('div', 'spinner'));
        placeholder.append(el('span', null, ootdStatusLabel(panel.status)));
        cell.append(placeholder);
      }
      if (panel.status === 'failed') {
        cell.append(el('div', 'ootd-cell-error', panel.error || '生成失败'));
      }
      grid.append(cell);
    }
    const shotsActive = Boolean(set.active && !spriteActive);
    const shots = set.shots || [];
    const doneCount = shots.filter((shot) => shot.status === 'succeeded').length;
    const failedCount = shots.filter((shot) => shot.status === 'failed' || shot.status === 'cancelled').length;
    if (shotsActive) statusEl.textContent = `正在生成 ${doneCount}/${shots.length} 张…`;
    else if (set.job?.status === 'succeeded') statusEl.textContent = `已生成 ${shots.length} 张，画册已完成`;
    else if (failedCount > 0) statusEl.textContent = `已完成 ${doneCount}/${shots.length} 张，${failedCount} 张失败`;
    else statusEl.textContent = '';
    retryBtn.hidden = shotsActive || failedCount === 0;
    if (set.cardUrl) {
      preview.hidden = false;
      previewImg.src = withImageWidth(
        `${set.cardUrl}?v=${encodeURIComponent(set.updatedAt || '')}`,
        640,
      );
      download.href = set.cardDownloadUrl;
      download.hidden = false;
      if (set.cardAnimUrl) {
        animPreview.hidden = false;
        animImg.src = `${set.cardAnimUrl}?v=${encodeURIComponent(set.updatedAt || '')}`;
        animDownload.href = set.cardAnimDownloadUrl;
        animDownload.hidden = false;
      }
    } else {
      preview.hidden = true;
      previewImg.removeAttribute('src');
      download.hidden = true;
      download.removeAttribute('href');
    }
  }

  function ensureOotdPolling() {
    const set = state.ootdSet;
    if (!set || !(set.active || set.job?.status === 'running')) {
      stopOotdPolling();
      return;
    }
    if (ootdPollTimer) return;
    ootdPollTimer = setTimeout(() => {
      ootdPollTimer = null;
      void pollOotd();
    }, 1500);
  }

  async function pollOotd() {
    const current = state.ootdSet;
    if (!current) return;
    // 弹窗关了也继续轮询正在跑的多拍，只是不渲染弹窗：结束后才能及时刷新源结果的消费。
    const wasActive = Boolean(current.active || current.job?.status === 'running');
    try {
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(current.id)}`);
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.set && state.ootdSet?.id === current.id) {
        state.ootdSet = data.set;
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        const stillActive = Boolean(data.set.active || data.set.job?.status === 'running');
        if (wasActive && !stillActive) {
          // 方案分析或多拍刚结束（含失败/重试）：费用有变化，刷新源结果区与历史卡片。
          void refreshDerivedCost(data.set.sourceRunId);
          markHistoryStale();
        }
        if (!ootdModal.hidden) renderOotd();
      }
    } catch {
      // 网络抖动：下一次轮询再试。
    }
    ensureOotdPolling();
  }

  async function openOotdForRun(runId) {
    if (!runId) return;
    stopOotdPolling();
    state.ootdSet = undefined;
    ootdSelected = new Set();
    ootdSelectedBatch = '';
    ootdBusy = false;
    setFormError('ootd-error', '');
    const note = $('ootd-note');
    note.hidden = false;
    note.textContent = '正在打开多拍…';
    renderOotd();
    openModalEl(ootdModal);
    try {
      const response = await apiFetch('/api/looksets/ootd', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 一套多拍暂时固定 2K · 2:3，不再把试衣所选的尺寸带进多拍。
        body: JSON.stringify({ sourceRunId: runId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.ootdSet = data.set;
      renderOotd();
      ensureOotdPolling();
    } catch (error) {
      note.textContent = '';
      note.hidden = true;
      setFormError('ootd-error', error instanceof Error ? error.message : String(error));
      renderOotd();
    }
  }

  async function requestOotdPlan() {
    const set = state.ootdSet;
    if (!set || ootdBusy) return;
    ootdBusy = true;
    setFormError('ootd-error', '');
    renderOotd();
    try {
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/plan`, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.ootdSet = data.set;
      ensureOotdPolling();
    } catch (error) {
      setFormError('ootd-error', error instanceof Error ? error.message : String(error));
    } finally {
      ootdBusy = false;
      renderOotd();
    }
  }

  /** 只对某一张场景图生成精灵动图：1 次付费生图，默认不调用。 */
  async function requestOotdShotSprite(slot) {
    const set = state.ootdSet;
    if (!set || !slot || ootdBusy) return;
    ootdBusy = true;
    setFormError('ootd-error', '');
    renderOotd();
    try {
      const response = await apiFetch(
        `/api/looksets/${encodeURIComponent(set.id)}/shots/${encodeURIComponent(slot)}/sprite`,
        { method: 'POST' },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.ootdSet = data.set;
      ensureOotdPolling();
    } catch (error) {
      setFormError('ootd-error', error instanceof Error ? error.message : String(error));
    } finally {
      ootdBusy = false;
      renderOotd();
    }
  }

  async function renderOotdSelection() {
    const set = state.ootdSet;
    if (!set || ootdBusy || ootdSelected.size < 2 || ootdSelected.size > 4) return;
    ootdBusy = true;
    setFormError('ootd-error', '');
    renderOotd();
    try {
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planIds: [...ootdSelected] }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.ootdSet = data.set;
      ensureOotdPolling();
    } catch (error) {
      setFormError('ootd-error', error instanceof Error ? error.message : String(error));
    } finally {
      ootdBusy = false;
      renderOotd();
    }
  }

  if (resultOotd) {
    resultOotd.addEventListener('click', () => {
      void openOotdForRun(state.resultRunId);
    });
  }

  if (resultShapeRepair) {
    resultShapeRepair.addEventListener('click', () => {
      void repairResultShape();
    });
  }

  $('ootd-plan-btn').addEventListener('click', () => {
    void requestOotdPlan();
  });
  $('ootd-replan').addEventListener('click', () => {
    void requestOotdPlan();
  });
  $('ootd-render').addEventListener('click', () => {
    void renderOotdSelection();
  });

  $('ootd-retry').addEventListener('click', async () => {
    const set = state.ootdSet;
    if (!set || set.active) return;
    const retryBtn = $('ootd-retry');
    setFormError('ootd-error', '');
    retryBtn.disabled = true;
    try {
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/retry`, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.ootdSet = data.set;
      renderOotd();
      ensureOotdPolling();
    } catch (error) {
      setFormError('ootd-error', error instanceof Error ? error.message : String(error));
    } finally {
      retryBtn.disabled = false;
    }
  });

  const ootdPreviewImg = $('ootd-card-img');
  if (ootdPreviewImg) {
    ootdPreviewImg.addEventListener('click', () => {
      if (ootdPreviewImg.src) openLightbox(ootdPreviewImg.src);
    });
  }

  // ---------- 买前试搭 ----------

  /** 进入买前试搭视图时正在恢复上次搭配集，避免来回切换时重复请求。 */
  let prebuyRestoring = false;
  let prebuyPollTimer = null;
  let prebuyBusy = false;
  let prebuyBusyKind = '';
  /** 待识别的候选衣服本地草稿 { dataUrl, filename, startedAt }；点“开始识别”才上传。 */
  let prebuyDraft;
  let prebuyDraftSeq = 0;
  let prebuyRecognizeTicker = null;
  /** 买前试搭里尚未提交的模特/姿势选择；同一搭配集轮询时保留，避免被服务端旧值覆盖。 */
  let prebuyChoice;

  function stopPrebuyRecognizeTicker() {
    if (prebuyRecognizeTicker) clearInterval(prebuyRecognizeTicker);
    prebuyRecognizeTicker = null;
  }

  function prebuyRecognizeStatusText() {
    const seconds = Math.max(0, Math.floor((Date.now() - (prebuyDraft?.startedAt || Date.now())) / 1000));
    return `正在识别候选衣服，已等待 ${seconds} 秒…`;
  }

  /** 只更新“开始识别”下方的计时状态，供识别中每秒刷新。 */
  function renderPrebuyRecognizeStatus() {
    const statusEl = $('prebuy-recognize-status');
    if (!statusEl) return;
    statusEl.textContent = '';
    if (!(prebuyBusy && prebuyBusyKind === 'recognize')) {
      statusEl.hidden = true;
      return;
    }
    const spinner = el('span', 'spinner inline');
    spinner.setAttribute('aria-hidden', 'true');
    statusEl.append(spinner, el('span', null, prebuyRecognizeStatusText()));
    statusEl.hidden = false;
  }

  function startPrebuyRecognizeTicker() {
    stopPrebuyRecognizeTicker();
    prebuyRecognizeTicker = setInterval(() => {
      renderPrebuyRecognizeStatus();
    }, 1000);
  }

  /** 候选衣服本地预览与“开始识别”按钮，风格对齐照片导入；每次重渲染都要调用，不能只靠 DOM 状态。 */
  function renderPrebuyDraft() {
    const preview = $('prebuy-preview');
    const nameEl = $('prebuy-file-name');
    const recognizeBtn = $('prebuy-recognize');
    const fileInput = $('prebuy-file');
    const recognizing = prebuyBusy && prebuyBusyKind === 'recognize';
    if (preview) {
      preview.textContent = '';
      preview.hidden = !prebuyDraft;
      if (prebuyDraft) {
        const img = el('img');
        img.src = prebuyDraft.dataUrl;
        img.alt = '候选衣服预览';
        preview.append(img);
      }
    }
    if (nameEl) nameEl.textContent = prebuyDraft?.filename || '';
    if (recognizeBtn) {
      recognizeBtn.disabled = prebuyBusy || !prebuyDraft;
      recognizeBtn.textContent = recognizing ? '识别中…' : '开始识别';
      recognizeBtn.classList.toggle('is-loading', recognizing);
    }
    if (fileInput) fileInput.disabled = prebuyBusy;
    renderPrebuyRecognizeStatus();
  }

  function stopPrebuyPolling() {
    if (prebuyPollTimer) clearTimeout(prebuyPollTimer);
    prebuyPollTimer = null;
  }

  function prebuyStatusLabel(status) {
    if (status === 'succeeded') return '已完成';
    if (status === 'failed') return '失败';
    if (status === 'running') return '试衣中…';
    if (status === 'cancelled') return '已取消';
    return '等待中';
  }

  // 「仅试穿候选」（candidate-only）不算正式试衣：不锁定候选信息，也不阻止重新生成搭配建议。
  const CANDIDATE_ONLY_PROPOSAL_ID = 'candidate-only';

  function prebuyLocked(set) {
    return Boolean(
      set &&
        (set.active ||
          set.job?.status === 'running' ||
          (set.looks && set.looks.some((look) => look.proposalId !== CANDIDATE_ONLY_PROPOSAL_ID))),
    );
  }

  function prebuySelectedImageUrl(set) {
    const candidates = Array.isArray(set?.candidates) ? set.candidates : [];
    const selected = candidates.find((item) => item.selected)
      || candidates.find((item) => item.id === set?.selectedCandidateId);
    return selected?.imageUrl || set?.candidateUrl || '';
  }

  function prebuyCandidateDisplayName(item) {
    const sub = subcategoryOf(item?.subcategory);
    return [item?.color, sub?.name || '待填写品类'].filter(Boolean).join(' · ');
  }

  function prebuyModelChoices() {
    const withPoses = state.models.filter((model) => model.poses && model.poses.length > 0);
    return withPoses.length > 0 ? withPoses : state.models;
  }

  function ensurePrebuyChoice(set = state.prebuySet) {
    if (!set) {
      prebuyChoice = undefined;
      return undefined;
    }
    if (!prebuyChoice || prebuyChoice.setId !== set.id) {
      prebuyChoice = { setId: set.id, modelId: set.modelId || '', poseId: set.poseId || '' };
    }
    return prebuyChoice;
  }

  function markPrebuyPoseSelected(poseId) {
    const strip = $('prebuy-pose-strip');
    const poseInput = $('prebuy-pose');
    if (poseInput) poseInput.value = poseId || '';
    if (!strip) return;
    for (const item of strip.children) {
      const button = item.querySelector('.pose-pick');
      if (!button) continue;
      const selected = Boolean(poseId) && button.dataset.poseId === poseId;
      item.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }

  function selectPrebuyPose(poseId) {
    const strip = $('prebuy-pose-strip');
    const available = strip && [...strip.querySelectorAll('.pose-pick')].some((button) => button.dataset.poseId === poseId);
    if (!available) return;
    markPrebuyPoseSelected(poseId);
    const choice = ensurePrebuyChoice();
    if (choice) {
      choice.modelId = $('prebuy-model')?.value || '';
      choice.poseId = poseId;
    }
    syncPrebuyTryCandidateButton(state.prebuySet);
  }

  function fillPrebuyPoses(set) {
    const modelSelect = $('prebuy-model');
    const strip = $('prebuy-pose-strip');
    if (!strip) return;
    const choice = ensurePrebuyChoice();
    const model = state.models.find((item) => item.id === modelSelect?.value);
    const poses = model?.poses ?? [];
    let wanted = '';
    if (choice && choice.modelId === model?.id && poses.some((pose) => pose.id === choice.poseId)) {
      wanted = choice.poseId;
    } else if (set && set.modelId === model?.id && poses.some((pose) => pose.id === set.poseId)) {
      wanted = set.poseId;
    } else {
      wanted = selectedPose(model)?.id || poses[0]?.id || '';
    }
    if (choice) {
      choice.modelId = model?.id || '';
      choice.poseId = wanted;
    }

    const signature = model
      ? JSON.stringify([model.id, poses.map((pose) => [pose.id, pose.mediaUrl, pose.label, pose.customPrompt || ''])])
      : '';
    if (strip.dataset.signature !== signature) {
      const listState = captureListState(strip);
      strip.textContent = '';
      for (const pose of poses) {
        const item = el('div', 'pose-item');
        const pick = el('button', 'pose-pick');
        pick.type = 'button';
        pick.dataset.poseId = pose.id;
        pick.dataset.focusKey = `prebuy-pose:${model.id}:${pose.id}`;
        pick.setAttribute('aria-pressed', String(pose.id === wanted));
        const img = el('img');
        img.src = pose.mediaUrl;
        img.alt = '';
        img.loading = 'lazy';
        const caption = el('span', 'pose-label', pose.label);
        if (pose.customPrompt) {
          caption.title = pose.customPrompt;
          pick.title = pose.customPrompt;
        }
        pick.append(img, caption);
        pick.addEventListener('click', () => {
          if (prebuyBusy || prebuyLocked(state.prebuySet)) return;
          selectPrebuyPose(pose.id);
        });
        item.classList.toggle('selected', pose.id === wanted);
        item.append(pick);
        strip.append(item);
      }
      strip.dataset.signature = signature;
      restoreListState(strip, listState);
    }
    markPrebuyPoseSelected(wanted);
  }

  function syncPrebuyModelGenderNote(model) {
    const note = $('prebuy-model-gender-note');
    if (!note) return;
    const male = model?.gender === 'male';
    note.hidden = !male;
    note.textContent = male
      ? '已选男模特：搭配建议不会推荐裙装、高跟鞋、丝袜、发饰等女款单品；候选衣服本身照常保留。'
      : '';
  }

  function syncPrebuyPoseControls(model) {
    const strip = $('prebuy-pose-strip');
    const empty = $('prebuy-pose-empty');
    const hasPoses = Boolean(model?.poses?.length > 0);
    const disabled = prebuyLocked(state.prebuySet) || prebuyBusy || !hasPoses;
    if (strip) {
      strip.hidden = !hasPoses;
      for (const button of strip.querySelectorAll('.pose-pick')) button.disabled = disabled;
    }
    if (empty) empty.hidden = hasPoses;
  }

  function fillPrebuyModels(set) {
    const select = $('prebuy-model');
    const models = prebuyModelChoices();
    const choice = ensurePrebuyChoice(set);
    select.textContent = '';
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = model.name;
      select.append(option);
    }
    const hasModel = (id) => Boolean(id) && models.some((model) => model.id === id);
    const wanted = [choice?.modelId, set?.modelId, state.personId, models[0]?.id].find(hasModel) || '';
    select.value = wanted;
    if (choice && choice.modelId !== wanted) {
      choice.modelId = wanted;
      choice.poseId = '';
    }
    fillPrebuyPoses(set);
  }

  function renderPrebuyCandidates(set, locked) {
    const field = $('prebuy-candidates-field');
    const list = $('prebuy-candidates');
    const legend = $('prebuy-candidates-legend');
    const note = $('prebuy-candidates-note');
    if (!field || !list || !legend || !note) return;
    const candidates = Array.isArray(set?.candidates) ? set.candidates : [];
    const multiple = candidates.length > 1;
    field.hidden = !multiple;
    if (!multiple) {
      list.textContent = '';
      note.hidden = true;
      note.textContent = '';
      return;
    }
    legend.textContent = `照片里识别到 ${candidates.length} 件可选单品，请选择 1 件作为候选`;
    list.textContent = '';
    for (const item of candidates) {
      const selected = Boolean(item.selected);
      const disabled = locked || prebuyBusy;
      const card = el(
        'label',
        `prebuy-candidate-card${selected ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`,
      );
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'prebuy-candidate';
      input.value = item.id;
      input.checked = selected;
      input.disabled = disabled;
      input.dataset.focusKey = `prebuy-candidate:${item.id}`;
      input.addEventListener('change', () => {
        if (input.checked) switchPrebuyCandidate(item.id);
      });
      const thumb = el('div', 'prebuy-candidate-thumb');
      if (item.imageUrl) {
        const img = el('img');
        img.src = thumbUrl(item.imageUrl);
        img.alt = prebuyCandidateDisplayName(item);
        img.loading = 'lazy';
        thumb.append(img);
      } else {
        thumb.textContent = '无图';
      }
      card.append(input, thumb, el('span', 'prebuy-candidate-name', prebuyCandidateDisplayName(item)));
      if (selected) card.append(el('span', 'prebuy-candidate-badge', '当前候选'));
      list.append(card);
    }
    const hasResults = Boolean(
      (set.proposals && set.proposals.length)
      || (set.looks && set.looks.length)
      || set.savedWardrobe,
    );
    const noteText = state.prebuySwitchNote
      || (hasResults && !locked ? '切换候选会清空已生成的搭配建议、试衣结果和临时衣柜关联。' : '');
    note.hidden = !noteText;
    note.textContent = noteText;
    note.classList.toggle('is-warn', Boolean(state.prebuySwitchNote));
  }

  function renderPrebuyProposals(set) {
    const container = $('prebuy-proposals');
    container.textContent = '';
    const proposals = set.proposals || [];
    const candidate = set.candidate || {};
    const candidateSub = subcategoryOf(candidate.subcategory);
    const candidateParts = ['候选', candidateSub?.name || '衣服'];
    if (candidate.color) candidateParts.push(candidate.color);
    if (candidate.pattern) candidateParts.push(candidate.pattern);
    proposals.forEach((proposal, index) => {
      const card = el('div', 'prebuy-proposal');
      const head = el('div', 'prebuy-proposal-head');
      head.append(el('strong', 'prebuy-proposal-title', proposal.title || `搭配 ${index + 1}`));
      head.append(
        el(
          'span',
          `badge ${proposal.source === 'model' ? 'prebuy-ai' : 'prebuy-rules'}`,
          proposal.source === 'model' ? 'AI 建议' : '基础搭配建议',
        ),
      );
      card.append(head);
      if (proposal.reason) card.append(el('p', 'prebuy-proposal-reason', proposal.reason));
      const items = el('div', 'prebuy-proposal-items');
      const candidateItem = el('div', 'prebuy-item prebuy-item-candidate');
      const candidateImg = el('img');
      candidateImg.src = thumbUrl(prebuySelectedImageUrl(set));
      candidateImg.alt = '候选衣服';
      candidateImg.loading = 'lazy';
      candidateItem.append(candidateImg, el('span', 'prebuy-item-name', candidateParts.join(' · ')));
      items.append(candidateItem);
      for (const entry of proposal.items || []) {
        const item = el('div', `prebuy-item${entry.missing ? ' is-missing' : ''}`);
        if (entry.image) {
          const img = el('img');
          img.src = thumbUrl(entry.image);
          img.alt = entry.name || '';
          img.loading = 'lazy';
          item.append(img);
        } else {
          item.append(el('div', 'prebuy-item-placeholder', '缺'));
        }
        const label = entry.missing
          ? '已不在衣柜'
          : [entry.name || entry.itemId, entry.variantLabel].filter(Boolean).join(' · ');
        item.append(el('span', 'prebuy-item-name', label));
        items.append(item);
      }
      card.append(items);
      container.append(card);
    });
  }

  function renderPrebuyLooks(set) {
    const container = $('prebuy-looks');
    container.textContent = '';
    const proposals = set.proposals || [];
    const looks = set.looks || [];
    for (const look of looks) {
      const proposal = proposals.find((item) => item.id === look.proposalId);
      const label = proposal?.title
        || (look.proposalId === CANDIDATE_ONLY_PROPOSAL_ID ? '仅试穿候选' : look.slot);
      const cell = el('div', `ootd-cell is-${look.status}`);
      cell.append(el('div', 'ootd-cell-label', label));
      if (look.url) {
        const img = el('img');
        img.src = thumbUrl(look.url);
        img.alt = label;
        img.addEventListener('click', () => openLightbox(look.url));
        cell.append(img);
        cell.append(el('div', 'ootd-cell-status', '已完成'));
      } else {
        const placeholder = el('div', 'ootd-placeholder');
        if (look.status === 'waiting' || look.status === 'running') placeholder.append(el('div', 'spinner'));
        placeholder.append(el('span', null, prebuyStatusLabel(look.status)));
        cell.append(placeholder);
      }
      if (look.status === 'failed' || look.status === 'cancelled') {
        cell.append(el('div', 'ootd-cell-error', look.error || '试衣失败'));
      }
      container.append(cell);
    }
  }

  function renderPrebuy() {
    const set = state.prebuySet;
    const empty = $('prebuy-empty');
    const body = $('prebuy-body');
    const newBtn = $('prebuy-new');
    renderPrebuyDraft();
    newBtn.disabled = prebuyBusy;
    newBtn.hidden = !set && !prebuyDraft;
    if (!set) {
      empty.textContent = prebuyBusy && prebuyBusyKind === 'recognize'
        ? '正在识别候选衣服，识别完成后会在这里显示结果。'
        : prebuyBusy
          ? (state.prebuyBusyLabel || '正在加载…')
          : '先选择候选衣服或模特图片，再点“开始识别”。';
      empty.hidden = false;
      body.hidden = true;
      return;
    }
    empty.hidden = true;
    body.hidden = false;

    const locked = prebuyLocked(set);
    const candidate = set.candidate || {};
    renderPrebuyCandidates(set, locked);
    const subSelect = $('prebuy-subcategory');
    fillSubcategorySelect(subSelect, { placeholder: '请选择细分品类', selected: candidate.subcategory || '' });
    subSelect.disabled = locked || prebuyBusy;
    const sub = subcategoryOf(subSelect.value);
    $('prebuy-category').textContent = sub ? (sub.groupName || sub.name) : '—';

    const colorInput = $('prebuy-color');
    const patternInput = $('prebuy-pattern');
    if (document.activeElement !== colorInput) colorInput.value = candidate.color || '';
    if (document.activeElement !== patternInput) patternInput.value = candidate.pattern || '';
    colorInput.disabled = locked || prebuyBusy;
    patternInput.disabled = locked || prebuyBusy;

    const modelSelect = $('prebuy-model');
    const poseStrip = $('prebuy-pose-strip');
    const focusInPoses = Boolean(poseStrip && document.activeElement && poseStrip.contains(document.activeElement));
    if (document.activeElement !== modelSelect && !focusInPoses) {
      fillPrebuyModels(set);
    }
    const model = state.models.find((item) => item.id === modelSelect.value);
    modelSelect.disabled = locked || prebuyBusy || prebuyModelChoices().length === 0;
    syncPrebuyPoseControls(model);
    syncPrebuyModelGenderNote(model);

    const candidateImg = $('prebuy-candidate-img');
    candidateImg.src = thumbUrl(prebuySelectedImageUrl(set));

    const note = $('prebuy-recognition-note');
    note.classList.remove('is-warn');
    const candidateCount = Array.isArray(set.candidates) && set.candidates.length > 0
      ? set.candidates.length
      : 1;
    if (prebuyBusy && prebuyBusyKind === 'recognize') {
      note.textContent = '正在识别候选衣服，可能需要几十秒…';
    } else if (prebuyBusy && prebuyBusyKind === 'switch') {
      note.textContent = '正在切换候选衣服…';
    } else if (prebuyBusy && prebuyBusyKind === 'propose') {
      note.textContent = '正在生成搭配建议…';
    } else if (set.recognition?.status === 'succeeded' && candidateCount > 1) {
      note.textContent = `从照片识别出 ${candidateCount} 件可选单品，请选择 1 件作为候选；可手动修改下面的品类、颜色和图案。`;
    } else if (candidate.source === 'vision' && set.recognition?.status === 'succeeded') {
      note.textContent = '已自动识别候选衣服，可手动修改下面的品类、颜色和图案。';
    } else if (set.recognition?.status === 'skipped') {
      note.classList.add('is-warn');
      note.textContent = `${set.recognition.error || '视觉模型未配置'}，请手动选择品类并填写颜色。`;
    } else if (set.recognition?.status === 'failed') {
      note.classList.add('is-warn');
      note.textContent = `自动识别失败${set.recognition.error ? `（${set.recognition.error}）` : ''}，请手动选择品类并填写颜色。`;
    } else {
      note.textContent = '请确认候选衣服的品类、颜色和图案。';
    }

    $('prebuy-lock-note').hidden = !locked;
    const proposeBtn = $('prebuy-propose');
    proposeBtn.hidden = locked;
    proposeBtn.disabled = prebuyBusy || !subSelect.value;
    $('prebuy-propose-status').textContent = prebuyBusy && prebuyBusyKind === 'propose' ? '正在生成搭配建议…' : '';

    const saveBtn = $('prebuy-save-wardrobe');
    const saveStatus = $('prebuy-save-status');
    const savedWardrobe = set.savedWardrobe;
    const saving = prebuyBusy && prebuyBusyKind === 'saveWardrobe';
    const subValid = Boolean(subSelect.value && subcategoryOf(subSelect.value));
    if (saveBtn) {
      const permanent = savedWardrobe?.status === 'permanent';
      saveBtn.disabled = prebuyBusy || !subValid || permanent;
      saveBtn.textContent = saving
        ? '正在加入…'
        : permanent
          ? '已在我的衣柜'
          : savedWardrobe?.status === 'temporary'
            ? '更新临时衣柜'
            : savedWardrobe?.status === 'missing'
              ? '重新加入临时衣柜'
              : '加入临时衣柜';
    }
    if (saveStatus) {
      if (saving) saveStatus.textContent = '正在加入临时衣柜…';
      else if (savedWardrobe?.status === 'permanent') saveStatus.textContent = '这件衣服已在“我的衣柜”里';
      else if (savedWardrobe?.status === 'temporary') {
        const expiry = savedWardrobe.expiresAt ? formatWardrobeExpiry(savedWardrobe.expiresAt) : '';
        saveStatus.textContent = `已加入临时衣柜${expiry ? `，${expiry}` : '，保留 7 天'}`;
      } else if (savedWardrobe?.status === 'missing') {
        saveStatus.textContent = '之前的临时衣柜单品已失效，可重新加入';
      } else if (!subValid) saveStatus.textContent = '选择细分品类后可加入临时衣柜';
      else saveStatus.textContent = '保留 7 天，可用于普通试衣';
    }

    const proposals = set.proposals || [];
    const looks = set.looks || [];
    const proposalIds = new Set(proposals.map((proposal) => proposal.id));
    const proposalLooks = looks.filter((look) => proposalIds.has(look.proposalId));
    const proposalStarted = proposalLooks.length > 0;
    $('prebuy-proposals-section').hidden = proposals.length === 0;
    const proposalsStatus = $('prebuy-proposals-status');
    if (state.prebuyWarning) {
      proposalsStatus.textContent = state.prebuyWarning;
      proposalsStatus.classList.add('is-warn');
    } else {
      proposalsStatus.classList.remove('is-warn');
      proposalsStatus.textContent = proposals.length > 0
        ? (proposalStarted ? '搭配已锁定' : '不满意可重新生成')
        : '';
    }
    renderPrebuyProposals(set);

    $('prebuy-looks-section').hidden = looks.length === 0;
    renderPrebuyLooks(set);

    const active = Boolean(set.active || set.job?.status === 'running');
    const inProgressCount = looks.filter((look) => look.status === 'waiting' || look.status === 'running').length;
    const doneCount = looks.filter((look) => look.status === 'succeeded').length;
    const failedCount = looks.filter((look) => look.status === 'failed' || look.status === 'cancelled').length;
    const looksStatus = $('prebuy-looks-status');
    if (active) looksStatus.textContent = inProgressCount > 0
      ? `正在试衣 ${doneCount}/${looks.length}…`
      : '正在试衣…';
    else if (looks.length > 0 && doneCount === looks.length) {
      looksStatus.textContent = `已完成 ${doneCount} 张试衣`;
    } else if (failedCount > 0) looksStatus.textContent = `已完成 ${doneCount}/${looks.length}，${failedCount} 张失败`;
    else looksStatus.textContent = '';

    const pendingLooks = proposals.filter((proposal) => {
      const look = looks.find((item) => item.proposalId === proposal.id);
      return !look || look.status !== 'succeeded' || !look.url;
    });
    const renderBtn = $('prebuy-render');
    const canRender = proposals.length > 0
      && pendingLooks.length > 0
      && !active
      && !prebuyBusy
      && prebuyModelChoices().length > 0;
    renderBtn.hidden = !canRender;
    renderBtn.disabled = !canRender;
    renderBtn.textContent = proposalStarted ? '重试未完成' : '开始试衣';
    const renderStatus = $('prebuy-render-status');
    if (prebuyBusy && prebuyBusyKind === 'render') renderStatus.textContent = '正在提交试衣…';
    else if (active) renderStatus.textContent = '后台正在同时生成试衣，切换页面不会中断';
    else if (failedCount > 0) renderStatus.textContent = `有 ${failedCount} 张未完成，已完成的不会重跑`;
    else if (proposals.length > 0 && prebuyModelChoices().length === 0) renderStatus.textContent = '还没有可用模特，请先在“试衣”页导入模特';
    else renderStatus.textContent = '';

    // 「仅试穿候选」始终可用：不依赖搭配建议失败，也不清除已生成的搭配结果。
    syncPrebuyTryCandidateButton(set);
  }

  function syncPrebuyTryCandidateButton(set) {
    const tryCandidateBtn = $('prebuy-try-candidate');
    const tryCandidateStatus = $('prebuy-try-candidate-status');
    if (!tryCandidateBtn) return;
    if (!set) {
      tryCandidateBtn.hidden = true;
      tryCandidateBtn.disabled = true;
      if (tryCandidateStatus) tryCandidateStatus.textContent = '';
      return;
    }
    const locked = prebuyLocked(set);
    const candidate = set.candidate || {};
    const looks = set.looks || [];
    const candidateLook = looks.find((look) => look.proposalId === CANDIDATE_ONLY_PROPOSAL_ID);
    const subSelect = $('prebuy-subcategory');
    const colorInput = $('prebuy-color');
    const patternInput = $('prebuy-pattern');
    const modelSelect = $('prebuy-model');
    const poseInput = $('prebuy-pose');
    const subValid = Boolean(subSelect?.value && subcategoryOf(subSelect.value));
    const active = Boolean(set.active || set.job?.status === 'running');
    const draftChanged = !locked && (
      (subSelect?.value || '') !== (candidate.subcategory || '')
      || (colorInput?.value || '').trim() !== (candidate.color || '')
      || (patternInput?.value || '').trim() !== (candidate.pattern || '')
      || (modelSelect?.value || '') !== (set.modelId || '')
      || (poseInput?.value || '') !== (set.poseId || '')
    );
    const candidateSucceeded = candidateLook?.status === 'succeeded' && Boolean(candidateLook.url);
    const candidateCurrent = candidateSucceeded && !draftChanged;
    const modelAvailable = locked
      ? Boolean(set.modelId) && state.models.some((item) => item.id === set.modelId)
      : prebuyModelChoices().length > 0 && Boolean(modelSelect?.value);
    const canTryCandidate = !candidateCurrent
      && subValid
      && modelAvailable
      && !active
      && !prebuyBusy;
    tryCandidateBtn.hidden = candidateCurrent;
    tryCandidateBtn.disabled = !canTryCandidate;
    tryCandidateBtn.textContent = candidateLook
      && !candidateCurrent
      && candidateLook.status !== 'waiting'
      && candidateLook.status !== 'running'
      ? '重试试穿候选'
      : '仅试穿候选';
    if (!tryCandidateStatus) return;
    if (prebuyBusy && prebuyBusyKind === 'render') tryCandidateStatus.textContent = '正在提交试衣…';
    else if (active && candidateLook && (candidateLook.status === 'waiting' || candidateLook.status === 'running')) {
      tryCandidateStatus.textContent = '后台正在生成，切换页面不会中断';
    } else if (!subValid) tryCandidateStatus.textContent = '选择细分品类后可试穿候选';
    else if (!modelAvailable && !candidateCurrent) {
      tryCandidateStatus.textContent = '还没有可用模特，请先在“试衣”页导入模特';
    } else tryCandidateStatus.textContent = '';
  }

  function ensurePrebuyPolling() {
    const set = state.prebuySet;
    if (!set || !(set.active || set.job?.status === 'running')) {
      stopPrebuyPolling();
      return;
    }
    if (prebuyPollTimer) return;
    prebuyPollTimer = setTimeout(() => {
      prebuyPollTimer = null;
      void pollPrebuy();
    }, 1500);
  }

  async function pollPrebuy() {
    const current = state.prebuySet;
    if (!current) return;
    // 买前试搭是独立视图：切到别的页面也要继续轮询，任务在后台照常推进。
    try {
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(current.id)}`);
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.set && state.prebuySet?.id === current.id) {
        const wasActive = Boolean(current.active || current.job?.status === 'running');
        state.prebuySet = data.set;
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        renderPrebuy();
        if (wasActive && !(data.set.active || data.set.job?.status === 'running')) {
          markHistoryStale();
        }
      }
    } catch {
      // 网络抖动：下一次轮询再试。
    }
    ensurePrebuyPolling();
  }

  async function refreshPrebuySet() {
    const current = state.prebuySet;
    if (!current) return;
    try {
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(current.id)}`);
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.set && state.prebuySet?.id === current.id) {
        state.prebuySet = data.set;
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        renderPrebuy();
      }
    } catch {
      // 忽略：继续轮询或展示已有数据。
    }
  }

  /** 进入 #/prebuy 视图时调用：恢复上次的搭配集；识别 / 生图进行中只重绘，不打断。 */
  async function openPrebuyView() {
    setFormError('prebuy-error', '');
    state.prebuySwitchNote = '';
    if (state.prebuySet) {
      renderPrebuy();
      await refreshPrebuySet();
      ensurePrebuyPolling();
      return;
    }
    if (prebuyBusy) {
      renderPrebuy();
      return;
    }
    if (prebuyRestoring) return;
    prebuyRestoring = true;
    prebuyBusy = true;
    state.prebuyBusyLabel = '正在恢复上次的买前试搭…';
    renderPrebuy();
    try {
      const response = await apiFetch('/api/looksets?kind=prebuy');
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      const sets = Array.isArray(data.sets) ? data.sets : [];
      state.prebuySet = sets[0];
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
    } catch (error) {
      setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
    } finally {
      prebuyRestoring = false;
      prebuyBusy = false;
      state.prebuyBusyLabel = '';
      renderPrebuy();
      ensurePrebuyPolling();
    }
  }

  const prebuyCandidateImg = $('prebuy-candidate-img');
  if (prebuyCandidateImg) {
    prebuyCandidateImg.addEventListener('click', () => {
      const url = prebuySelectedImageUrl(state.prebuySet);
      if (url) openLightbox(url);
    });
  }

  const prebuyFileInput = $('prebuy-file');
  if (prebuyFileInput) {
    prebuyFileInput.addEventListener('change', async (event) => {
      const input = event.target;
      const file = input.files && input.files[0];
      if (!file) return;
      input.value = '';
      setFormError('prebuy-error', '');
      const seq = ++prebuyDraftSeq;
      try {
        // 选图只做本地预览，点“开始识别”才会上传并调用视觉模型。
        const dataUrl = await readImageForUpload(file, 1600);
        if (seq !== prebuyDraftSeq) return;
        prebuyDraft = { dataUrl, filename: file.name, startedAt: 0 };
        renderPrebuy();
      } catch (error) {
        if (seq !== prebuyDraftSeq) return;
        setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
      }
    });
  }

  const prebuyRecognizeBtn = $('prebuy-recognize');
  if (prebuyRecognizeBtn) {
    prebuyRecognizeBtn.addEventListener('click', async () => {
      const draft = prebuyDraft;
      if (!draft || prebuyBusy) return;
      setFormError('prebuy-error', '');
      prebuyBusy = true;
      prebuyBusyKind = 'recognize';
      draft.startedAt = Date.now();
      startPrebuyRecognizeTicker();
      renderPrebuy();
      try {
        const response = await apiFetch('/api/looksets/prebuy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl: draft.dataUrl }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        state.prebuySet = data.set;
        state.prebuyWarning = '';
        state.prebuySwitchNote = '';
        prebuyDraft = undefined;
      } catch (error) {
        // 失败时保留草稿和预览，直接再点“开始识别”即可重试，不用重新选图。
        setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
      } finally {
        stopPrebuyRecognizeTicker();
        prebuyBusy = false;
        prebuyBusyKind = '';
        renderPrebuy();
      }
    });
  }

  const prebuyNewBtn = $('prebuy-new');
  if (prebuyNewBtn) {
    prebuyNewBtn.addEventListener('click', () => {
      if (prebuyBusy) return;
      stopPrebuyPolling();
      stopPrebuyRecognizeTicker();
      prebuyDraft = undefined;
      prebuyDraftSeq += 1;
      state.prebuySet = undefined;
      state.prebuyWarning = '';
      state.prebuySwitchNote = '';
      setFormError('prebuy-error', '');
      renderPrebuy();
    });
  }

  const prebuySubSelect = $('prebuy-subcategory');
  if (prebuySubSelect) {
    prebuySubSelect.addEventListener('change', () => {
      const sub = subcategoryOf(prebuySubSelect.value);
      $('prebuy-category').textContent = sub ? (sub.groupName || sub.name) : '—';
      const proposeBtn = $('prebuy-propose');
      if (!prebuyLocked(state.prebuySet)) proposeBtn.disabled = prebuyBusy || !prebuySubSelect.value;
      syncPrebuyTryCandidateButton(state.prebuySet);
    });
  }

  const prebuyModelSelect = $('prebuy-model');
  if (prebuyModelSelect) {
    prebuyModelSelect.addEventListener('change', () => {
      const choice = ensurePrebuyChoice();
      if (choice) {
        choice.modelId = prebuyModelSelect.value;
        choice.poseId = '';
      }
      fillPrebuyPoses(undefined);
      syncPrebuyModelGenderNote(state.models.find((item) => item.id === prebuyModelSelect.value));
      syncPrebuyTryCandidateButton(state.prebuySet);
    });
  }

  for (const id of ['prebuy-color', 'prebuy-pattern']) {
    const input = $(id);
    if (input) input.addEventListener('input', () => syncPrebuyTryCandidateButton(state.prebuySet));
  }

  function readPrebuyDraft() {
    return {
      subcategory: $('prebuy-subcategory').value,
      color: $('prebuy-color').value.trim(),
      pattern: $('prebuy-pattern').value.trim(),
      modelId: $('prebuy-model').value || '',
      poseId: $('prebuy-pose').value || '',
    };
  }

  async function patchPrebuyFields(setId, draft) {
    if (!draft.subcategory) throw new Error('请先选择候选衣服的细分品类');
    const response = await apiFetch(`/api/looksets/${encodeURIComponent(setId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (data.budget) {
      state.budget = data.budget;
      renderHeader();
    }
    return data.set;
  }

  async function switchPrebuyCandidate(targetId) {
    const set = state.prebuySet;
    if (!set || prebuyBusy || prebuyLocked(set)) {
      renderPrebuy();
      return;
    }
    const candidates = Array.isArray(set.candidates) ? set.candidates : [];
    const currentId = set.selectedCandidateId
      || candidates.find((item) => item.selected)?.id
      || candidates[0]?.id;
    if (!targetId || targetId === currentId) return;
    const hadResults = Boolean(
      (set.proposals && set.proposals.length)
      || (set.looks && set.looks.length)
      || set.savedWardrobe,
    );
    // 点卡片会先移走输入框焦点；进入忙碌渲染前先读取表单，避免未提交修改被重置。
    const draft = readPrebuyDraft();
    setFormError('prebuy-error', '');
    state.prebuySwitchNote = '';
    prebuyBusy = true;
    prebuyBusyKind = 'switch';
    renderPrebuy();
    try {
      const candidate = set.candidate || {};
      const dirty = Boolean(draft.subcategory) && (
        draft.subcategory !== (candidate.subcategory || '')
        || draft.color !== (candidate.color || '')
        || draft.pattern !== (candidate.pattern || '')
      );
      if (dirty) {
        state.prebuySet = await patchPrebuyFields(set.id, draft);
      }
      const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ selectedCandidateId: targetId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.budget) {
        state.budget = data.budget;
        renderHeader();
      }
      state.prebuySet = data.set;
      state.prebuyWarning = '';
      state.prebuySwitchNote = hadResults
        ? '已切换候选，原搭配建议、试衣结果和临时衣柜关联已清空。'
        : '';
    } catch (error) {
      setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
    } finally {
      prebuyBusy = false;
      prebuyBusyKind = '';
      renderPrebuy();
    }
  }

  const prebuyProposeBtn = $('prebuy-propose');
  if (prebuyProposeBtn) {
    prebuyProposeBtn.addEventListener('click', async () => {
      const set = state.prebuySet;
      if (!set || prebuyBusy) return;
      const draft = readPrebuyDraft();
      setFormError('prebuy-error', '');
      prebuyBusy = true;
      prebuyBusyKind = 'propose';
      state.prebuyWarning = '';
      renderPrebuy();
      try {
        state.prebuySet = await patchPrebuyFields(set.id, draft);
        const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/proposals`, { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          // 衣柜不足的 422 会带回带 proposalsError 的最新 set，保留错误提示和已填条件。
          if (data.set) state.prebuySet = data.set;
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        state.prebuySet = data.set;
        state.prebuyWarning = typeof data.warning === 'string' ? data.warning : '';
      } catch (error) {
        setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
      } finally {
        prebuyBusy = false;
        prebuyBusyKind = '';
        renderPrebuy();
      }
    });
  }

  const prebuySaveBtn = $('prebuy-save-wardrobe');
  if (prebuySaveBtn) {
    prebuySaveBtn.addEventListener('click', async () => {
      const set = state.prebuySet;
      if (!set || prebuyBusy) return;
      const draft = readPrebuyDraft();
      if (!draft.subcategory) {
        setFormError('prebuy-error', '请先选择候选衣服的细分品类');
        return;
      }
      setFormError('prebuy-error', '');
      prebuyBusy = true;
      prebuyBusyKind = 'saveWardrobe';
      renderPrebuy();
      try {
        // 未锁定时把表单里还没提交的品类/颜色/图案先写回 set，再让服务端按它存衣柜。
        if (!prebuyLocked(set)) state.prebuySet = await patchPrebuyFields(set.id, draft);
        const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/wardrobe`, { method: 'POST' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        state.prebuySet = data.set;
        if (data.item) {
          if (data.created) addWardrobeItemToState(data.item, data.counts);
          else applyWardrobeItemUpdate(data.item, data.counts);
          renderGarments();
          renderWardrobe();
          renderCombo();
          updateStart();
        } else if (data.counts) {
          applyWardrobeCounts(data.counts);
        }
      } catch (error) {
        setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
      } finally {
        prebuyBusy = false;
        prebuyBusyKind = '';
        renderPrebuy();
      }
    });
  }

  const prebuyRenderBtn = $('prebuy-render');
  if (prebuyRenderBtn) {
    prebuyRenderBtn.addEventListener('click', async () => {
      const set = state.prebuySet;
      if (!set || prebuyBusy) return;
      const proposals = set.proposals || [];
      const proposalStarted = (set.looks || []).some((look) => proposals.some((proposal) => proposal.id === look.proposalId));
      const body = proposalStarted
        ? {}
        : { modelId: $('prebuy-model').value || '', poseId: $('prebuy-pose').value || '' };
      setFormError('prebuy-error', '');
      prebuyBusy = true;
      prebuyBusyKind = 'render';
      renderPrebuy();
      try {
        const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/render`, {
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
        state.prebuySet = data.set;
      } catch (error) {
        setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
      } finally {
        prebuyBusy = false;
        prebuyBusyKind = '';
        renderPrebuy();
        ensurePrebuyPolling();
      }
    });
  }

  const prebuyTryCandidateBtn = $('prebuy-try-candidate');
  if (prebuyTryCandidateBtn) {
    prebuyTryCandidateBtn.addEventListener('click', async () => {
      const set = state.prebuySet;
      if (!set || prebuyBusy) return;
      const draft = readPrebuyDraft();
      const locked = prebuyLocked(set);
      setFormError('prebuy-error', '');
      prebuyBusy = true;
      prebuyBusyKind = 'render';
      renderPrebuy();
      try {
        if (!locked) state.prebuySet = await patchPrebuyFields(set.id, draft);
        const response = await apiFetch(`/api/looksets/${encodeURIComponent(set.id)}/render`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(locked
            ? { candidateOnly: true }
            : {
                candidateOnly: true,
                modelId: draft.modelId,
                poseId: draft.poseId,
              }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        if (data.budget) {
          state.budget = data.budget;
          renderHeader();
        }
        state.prebuySet = data.set;
      } catch (error) {
        setFormError('prebuy-error', error instanceof Error ? error.message : String(error));
      } finally {
        prebuyBusy = false;
        prebuyBusyKind = '';
        renderPrebuy();
        ensurePrebuyPolling();
      }
    });
  }

  // ---------- 历史结果 ----------

  const historyBatchToggleBtn = $('history-batch-toggle');
  const historyBatchDeleteBtn = $('history-batch-delete');
  /** 正在提交单条删除的 runId（按钮禁用防重复点击）与批量删除锁。 */
  const historyDeleting = new Set();
  let historyBulkBusy = false;

  function historyStatusOf(item) {
    return item.status === 'succeeded' ? 'ok' : 'fail';
  }

  /** 当前状态筛选下已加载的历史条目：渲染、全选、批量删除共用同一份口径。 */
  function visibleHistoryItems() {
    return state.history.filter(
      (item) => state.historyFilter === 'all' || historyStatusOf(item) === state.historyFilter,
    );
  }

  /** 剔除已不在已加载列表里的选中项（筛选重载或刷新后）。 */
  function pruneHistorySelection() {
    if (state.historyBatchIds.size === 0) return;
    const loaded = new Set(state.history.map((item) => item.runId));
    for (const id of [...state.historyBatchIds]) {
      if (!loaded.has(id)) state.historyBatchIds.delete(id);
    }
  }

  function clearHistorySelection() {
    if (state.historyBatchIds.size > 0) state.historyBatchIds.clear();
  }

  function toggleHistorySelection(runId) {
    if (historyBulkBusy) return;
    if (state.historyBatchIds.has(runId)) state.historyBatchIds.delete(runId);
    else state.historyBatchIds.add(runId);
    setHistoryError('');
    renderHistory();
  }

  function renderHistoryFilters() {
    if (!historyFiltersEl) return;
    // 总数来自服务端（当前模特/时间筛选下），不再用已加载的一页来统计。
    const counts = state.historyCounts ?? { all: 0, ok: 0, fail: 0 };
    historyFiltersEl.textContent = '';
    const defs = [
      ['all', `全部 ${counts.all}`],
      ['ok', `成功 ${counts.ok}`],
      ['fail', `失败 ${counts.fail}`],
    ];
    for (const [key, label] of defs) {
      const chip = el('button', `chip${state.historyFilter === key ? ' active' : ''}`, label);
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(state.historyFilter === key));
      chip.addEventListener('click', () => {
        if (state.historyFilter === key) return;
        state.historyFilter = key;
        // 状态筛选在服务端生效，切换后重新拉第一页，避免只过滤已加载的那页。
        clearHistorySelection();
        renderHistoryFilters();
        syncHistoryToolbar();
        void loadHistory();
      });
      historyFiltersEl.append(chip);
    }
  }

  function renderHistory() {
    const listState = captureListState(historyEl);
    pruneHistorySelection();
    renderHistoryFilters();
    renderHistoryBatchBar();
    const more = $('history-more');
    if (more) more.hidden = !state.historyHasMore;
    historyEl.textContent = '';
    if (state.history.length === 0) {
      historyEl.append(
        el(
          'p',
          'history-empty',
          hasHistoryFilter() ? '没有符合筛选条件的记录。' : '还没有记录。跑一次试衣后会出现在这里。',
        ),
      );
      return;
    }
    const items = visibleHistoryItems();
    if (items.length === 0) {
      historyEl.append(el('p', 'history-empty', '没有符合筛选条件的记录。'));
      return;
    }
    const batch = state.historyBatchMode;
    for (const item of items) {
      const card = el('div', 'history-item');
      if (batch) {
        // 批量管理：整卡切换选中，单条操作（放大、下载、一套多拍、删除）不渲染。
        card.classList.add('batch-mode');
        const selected = state.historyBatchIds.has(item.runId);
        card.classList.toggle('batch-selected', selected);
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.className = 'batch-check';
        check.checked = selected;
        check.disabled = historyBulkBusy;
        check.dataset.focusKey = `history-batch:${item.runId}`;
        check.setAttribute('aria-label', `选择 ${item.caseId || item.runId}`);
        check.addEventListener('click', (event) => event.stopPropagation());
        check.addEventListener('change', () => {
          if (historyBulkBusy) {
            renderHistory();
            return;
          }
          if (check.checked) state.historyBatchIds.add(item.runId);
          else state.historyBatchIds.delete(item.runId);
          setHistoryError('');
          renderHistory();
        });
        card.append(check);
      }
      if (item.resultUrl) {
        const img = el('img');
        img.src = thumbUrl(item.resultUrl);
        img.alt = item.caseId;
        img.loading = 'lazy';
        if (!batch) {
          img.tabIndex = 0;
          img.setAttribute('role', 'button');
          img.setAttribute('aria-label', `放大查看 ${item.caseId}`);
          img.addEventListener('click', () => openLightbox(item.resultUrl));
          img.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              openLightbox(item.resultUrl);
            }
          });
        }
        card.append(img);
      }
      const meta = el('div', 'history-meta');
      const succeeded = item.status === 'succeeded';
      const status = el('span', succeeded ? 'ok' : 'fail', succeeded ? '成功' : '失败');
      meta.append(el('div', null, item.caseId), status);
      if (item.personName) meta.append(el('div', 'history-person muted', item.personName));
      const when = formatDateTime(item.startedAt);
      if (when && when !== '—') meta.append(el('div', 'history-time muted', when));
      const provider = item.provider ? ` · ${item.provider}` : '';
      const stageLabel = item.stageCount > 1 ? ` · 分 ${item.stageCount} 步` : '';
      meta.append(costNode(item, ` ${(item.durationMs / 1000).toFixed(1)}s${provider}${stageLabel} · `));
      if (!succeeded && item.error) {
        const text = String(item.error);
        const errLine = el('div', 'history-error', `失败原因：${text.length > 40 ? `${text.slice(0, 40)}…` : text}`);
        errLine.title = text;
        meta.append(errLine);
      }
      if (item.resultUrl && !batch) {
        const download = el('a', 'history-download', '下载原图');
        download.href = item.downloadUrl ?? `${item.resultUrl}?download=1`;
        download.setAttribute('download', '');
        download.title = '下载完整分辨率的原图';
        meta.append(download);
        if (succeeded) {
          const ootdBtn = el('button', 'history-ootd', '一套多拍');
          ootdBtn.type = 'button';
          ootdBtn.title = '用这次结果让 AI 分析穿搭，生成 4 个拍摄方案，选 2–4 张后生成并合成画册';
          ootdBtn.addEventListener('click', () => {
            void openOotdForRun(item.runId);
          });
          meta.append(ootdBtn);
        }
      }
      if (!batch) {
        const deleteBtn = el('button', 'history-delete', '删除');
        deleteBtn.type = 'button';
        deleteBtn.title = '删除这条历史记录（结果图和多拍画册也会一起删除）';
        deleteBtn.disabled = historyDeleting.has(item.runId);
        deleteBtn.addEventListener('click', () => {
          void deleteHistoryItem(item);
        });
        meta.append(deleteBtn);
      }
      card.append(meta);
      if (batch) {
        card.addEventListener('click', () => toggleHistorySelection(item.runId));
      }
      historyEl.append(card);
    }
    restoreListState(historyEl, listState);
  }

  const HISTORY_PAGE_SIZE = 20;
  const HISTORY_BATCH_DELETE_MAX = 500;
  let historySeq = 0;
  let historySearchTimer;

  /** 日期输入（YYYY-MM-DD，本地日期）→ ISO；end 为 true 时取当天 23:59:59.999。 */
  function historyDateToIso(value, end) {
    if (!value) return '';
    const time = end ? `${value}T23:59:59.999` : `${value}T00:00:00.000`;
    const date = new Date(time);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }

  /** 筛选条件是否生效（用于显示「清除筛选」）。 */
  function hasHistoryFilter() {
    return Boolean(state.historyPerson || state.historyFrom || state.historyTo || state.historyFilter !== 'all');
  }

  function syncHistoryToolbar() {
    const reset = $('history-reset');
    if (reset) reset.hidden = !hasHistoryFilter();
  }

  /** 把当前筛选（模特/日期/状态）写进查询参数；status 只在拉列表时带上，删除接口的筛选只决定返回的 counts。 */
  function appendHistoryFilterParams(params, withStatus) {
    if (state.historyPerson) params.set('person', state.historyPerson);
    const from = historyDateToIso(state.historyFrom, false);
    const to = historyDateToIso(state.historyTo, true);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (withStatus) {
      if (state.historyFilter === 'ok') params.set('status', 'succeeded');
      else if (state.historyFilter === 'fail') params.set('status', 'failed');
    }
    return params;
  }

  /** 历史批量管理条：批量模式下显示；全选只作用于当前筛选下已加载的条目。 */
  function renderHistoryBatchBar() {
    const bar = $('history-batch-bar');
    const toggle = historyBatchToggleBtn;
    if (bar) bar.hidden = !state.historyBatchMode;
    if (toggle) {
      toggle.textContent = state.historyBatchMode ? '退出批量' : '批量管理';
      toggle.classList.toggle('active', state.historyBatchMode);
      toggle.setAttribute('aria-pressed', String(state.historyBatchMode));
      toggle.disabled = historyBulkBusy;
    }
    const selectAll = $('history-batch-select-all');
    const countEl = $('history-batch-count');
    const deleteBtn = historyBatchDeleteBtn;
    if (!selectAll || !countEl || !deleteBtn) return;
    const visible = visibleHistoryItems();
    const selectedVisible = visible.filter((item) => state.historyBatchIds.has(item.runId)).length;
    selectAll.disabled = historyBulkBusy || visible.length === 0;
    selectAll.checked = visible.length > 0 && selectedVisible === visible.length;
    selectAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
    const count = state.historyBatchIds.size;
    countEl.textContent = `已选 ${count} 条`;
    deleteBtn.disabled = historyBulkBusy || count === 0;
    deleteBtn.textContent = count > 0 ? `删除选中（${count}）` : '删除选中';
  }

  function setHistoryError(message) {
    setFormError('history-error', message);
  }

  /** 删除成功后把结果区从被删记录上移开：换回剩余最近一张成功图，没有就收起。 */
  function releaseResultFromDeletedRuns(runIds) {
    if (!state.resultRunId || !runIds.includes(state.resultRunId)) return;
    state.resultRunId = undefined;
    resultOotd.hidden = true;
    resultEl.hidden = true;
    resultDownload.hidden = true;
    resultDownload.removeAttribute('href');
    resultImg.removeAttribute('src');
    void restoreLatestResult();
  }

  /** 本地移掉已删记录并同步服务端返回的计数（传 null 表示计数未知，交给调用方重新拉取）。 */
  function applyHistoryRemoval(runIds, counts) {
    const removed = new Set(runIds);
    state.history = state.history.filter((item) => !removed.has(item.runId));
    if (counts) state.historyCounts = normalizeHistoryCounts(counts);
    releaseResultFromDeletedRuns(runIds);
    renderHistory();
  }

  /** 删除一条历史结果：结果图、记录文件以及由它生成的多拍画册都会一起删除。 */
  async function deleteHistoryItem(item) {
    if (historyDeleting.has(item.runId)) return;
    const label = item.caseId || item.runId;
    if (!window.confirm(`确定删除历史记录“${label}”？\n结果图和相关文件、以及由它生成的多拍画册都会一起从本机删除，删除后不可恢复。`)) return;
    historyDeleting.add(item.runId);
    setHistoryError('');
    renderHistory();
    try {
      const query = appendHistoryFilterParams(new URLSearchParams(), false).toString();
      const response = await apiFetch(`/api/history/${encodeURIComponent(item.runId)}${query ? `?${query}` : ''}`, {
        method: 'DELETE',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || `删除失败 HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      applyHistoryRemoval([item.runId], data.counts);
      if (srStatus) srStatus.textContent = '已删除这条历史记录。';
    } catch (error) {
      if (error && error.status === 404) {
        // 已经被删掉（别的标签页或保留期清理）：本地也移掉并重新同步列表。
        applyHistoryRemoval([item.runId], null);
        setHistoryError('这条记录已经不存在，列表已刷新。');
        void loadHistory();
      } else {
        setHistoryError(`删除失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      historyDeleting.delete(item.runId);
      renderHistory();
    }
  }

  /** 批量删除勾选的历史结果：只删选中的 runId，URL 上的筛选只用于返回当前筛选的计数。 */
  async function deleteHistorySelected() {
    if (historyBulkBusy) return;
    const visibleIds = new Set(visibleHistoryItems().map((item) => item.runId));
    const ids = [...state.historyBatchIds].filter((id) => visibleIds.has(id));
    if (ids.length === 0) return;
    if (ids.length > HISTORY_BATCH_DELETE_MAX) {
      setHistoryError(`一次最多删除 ${HISTORY_BATCH_DELETE_MAX} 条历史记录，请减少选择。`);
      return;
    }
    if (
      !window.confirm(
        `确定删除选中的 ${ids.length} 条历史记录？\n结果图和相关文件、以及由它们生成的多拍画册都会一起从本机删除，删除后不可恢复。`,
      )
    ) {
      return;
    }
    historyBulkBusy = true;
    setHistoryError('');
    renderHistory();
    try {
      const query = appendHistoryFilterParams(new URLSearchParams(), false).toString();
      const response = await apiFetch(`/api/history/batch-delete${query ? `?${query}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `删除失败 HTTP ${response.status}`);
      const deletedRunIds = Array.isArray(data.deletedRunIds) ? data.deletedRunIds : [];
      state.historyBatchIds.clear();
      applyHistoryRemoval(deletedRunIds, data.counts);
      if (srStatus) srStatus.textContent = `已删除 ${deletedRunIds.length} 条历史记录。`;
      if (deletedRunIds.length < ids.length) {
        setHistoryError('部分选中的记录已经不存在，列表已刷新。');
        void loadHistory();
      }
    } catch (error) {
      setHistoryError(`删除失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      historyBulkBusy = false;
      renderHistory();
    }
  }

  /** 服务端返回的 { all, ok, fail }；缺失或异常时归零。 */
  function normalizeHistoryCounts(raw) {
    const counts = raw && typeof raw === 'object' ? raw : {};
    return {
      all: Number(counts.all) || 0,
      ok: Number(counts.ok) || 0,
      fail: Number(counts.fail) || 0,
    };
  }

  /** 分页加载历史：append=false 重新拉第一页，否则用末条 (startedAt, runId) 作游标。 */
  async function loadHistory(append = false) {
    if (!append) clearHistorySelection();
    const seq = ++historySeq;
    const params = new URLSearchParams();
    params.set('limit', String(HISTORY_PAGE_SIZE));
    // 模特与时间范围交给服务端过滤，保证总数与分页都基于全部记录。
    appendHistoryFilterParams(params, true);
    if (append) {
      const last = state.history[state.history.length - 1];
      if (last) {
        params.set('beforeStartedAt', last.startedAt);
        params.set('beforeRunId', last.runId);
      }
    }
    const more = $('history-more');
    if (more) more.disabled = true;
    try {
      const response = await apiFetch(`/api/history?${params.toString()}`);
      if (seq !== historySeq) return;
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `加载历史失败 HTTP ${response.status}`);
      const incoming = Array.isArray(data.items) ? data.items : [];
      const seen = new Set(append ? state.history.map((item) => item.runId) : []);
      const merged = append ? [...state.history] : [];
      for (const item of incoming) {
        if (seen.has(item.runId)) continue;
        seen.add(item.runId);
        merged.push(item);
      }
      state.history = merged;
      state.historyHasMore = Boolean(data.hasMore);
      state.historyCounts = normalizeHistoryCounts(data.counts);
      renderHistory();
    } catch (error) {
      if (seq !== historySeq) return;
      if (historyFiltersEl) historyFiltersEl.textContent = '';
      historyEl.textContent = '';
      const row = el('p', 'history-empty', `历史加载失败：${error instanceof Error ? error.message : String(error)}，`);
      const retry = el('button', 'chip', '点击重试');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        void loadHistory(append);
      });
      row.append(retry);
      historyEl.append(row);
    } finally {
      if (seq === historySeq && more) more.disabled = false;
    }
  }

  async function refreshHistory() {
    try {
      const response = await apiFetch('/api/bootstrap');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      state.budget = data.budget;
      renderHeader();
      if (hasHistoryFilter()) {
        // bootstrap 给的是未筛选的第一页；有筛选条件时按当前条件重新拉取。
        void loadHistory();
        return;
      }
      clearHistorySelection();
      state.history = Array.isArray(data.history) ? data.history : [];
      state.historyHasMore = Boolean(data.historyHasMore);
      state.historyCounts = normalizeHistoryCounts(data.historyCounts);
      renderHistory();
    } catch {
      // 刷新失败不再静默：在历史区给出可点击重试的一行提示。
      if (historyFiltersEl) historyFiltersEl.textContent = '';
      historyEl.textContent = '';
      const row = el('p', 'history-empty', '历史刷新失败，');
      const retry = el('button', 'chip', '点击重试');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        void refreshHistory();
      });
      row.append(retry);
      historyEl.append(row);
    }
  }

  /** 后台跑完任务后标记历史待刷新：作品页正在看且没翻过页就立刻刷，翻过页就等下次进入作品页。 */
  function markHistoryStale() {
    state.historyStale = true;
    if (activeView === 'works' && state.history.length <= HISTORY_PAGE_SIZE) {
      state.historyStale = false;
      void refreshHistory();
    }
  }

  const historyMoreBtn = $('history-more');
  if (historyMoreBtn) {
    historyMoreBtn.addEventListener('click', () => {
      void loadHistory(true);
    });
  }

  if (historyBatchToggleBtn) {
    historyBatchToggleBtn.addEventListener('click', () => {
      if (historyBulkBusy) return;
      state.historyBatchMode = !state.historyBatchMode;
      state.historyBatchIds.clear();
      setHistoryError('');
      renderHistory();
    });
  }

  const historyBatchSelectAllEl = $('history-batch-select-all');
  if (historyBatchSelectAllEl) {
    historyBatchSelectAllEl.addEventListener('change', (event) => {
      if (historyBulkBusy) {
        renderHistory();
        return;
      }
      const visible = visibleHistoryItems();
      if (event.target.checked) {
        for (const item of visible) state.historyBatchIds.add(item.runId);
      } else {
        for (const item of visible) state.historyBatchIds.delete(item.runId);
      }
      setHistoryError('');
      renderHistory();
    });
  }

  if (historyBatchDeleteBtn) {
    historyBatchDeleteBtn.addEventListener('click', () => {
      void deleteHistorySelected();
    });
  }

  // 模特关键词输入：防抖后重新拉第一页（服务端过滤，总数也随筛选变化）。
  const historySearchEl = $('history-search');
  if (historySearchEl) {
    historySearchEl.addEventListener('input', (event) => {
      state.historyPerson = event.target.value.trim();
      syncHistoryToolbar();
      clearTimeout(historySearchTimer);
      historySearchTimer = setTimeout(() => {
        clearHistorySelection();
        void loadHistory();
      }, 250);
    });
  }

  // 时间范围：选择即生效；开始晚于结束时提示并清空开始日期。
  for (const [id, key] of [['history-from', 'historyFrom'], ['history-to', 'historyTo']]) {
    const input = $(id);
    if (!input) continue;
    input.addEventListener('change', () => {
      state[key] = input.value;
      if (state.historyFrom && state.historyTo && state.historyFrom > state.historyTo) {
        showError('开始日期不能晚于结束日期');
        state.historyFrom = '';
        const fromEl = $('history-from');
        if (fromEl) fromEl.value = '';
        syncHistoryToolbar();
        return;
      }
      clearHistorySelection();
      syncHistoryToolbar();
      void loadHistory();
    });
  }

  const historyResetBtn = $('history-reset');
  if (historyResetBtn) {
    historyResetBtn.addEventListener('click', () => {
      state.historyPerson = '';
      state.historyFrom = '';
      state.historyTo = '';
      state.historyFilter = 'all';
      for (const id of ['history-search', 'history-from', 'history-to']) {
        const input = $(id);
        if (input) input.value = '';
      }
      clearHistorySelection();
      syncHistoryToolbar();
      void loadHistory();
    });
  }

  // ---------- 中转模型设置 ----------

  const relaySettingsModal = $('relay-settings-modal');
  const relaySettingsForm = $('relay-settings-form');
  const relaySettingsError = $('relay-settings-error');
  const relaySettingsHintLocal = $('relay-settings-hint').innerHTML;
  /** 生图 / 视觉模型列表编辑器（见 relayModelEditors）：各自的 entries 为草稿，original 为打开/读取配置时的快照。 */
  /** 出图尺寸目录草稿与打开弹窗时的快照（用于只提交改动过的 imageSize）。 */
  let relaySettingsImageSize = undefined;
  let relaySettingsImageSizeOriginal = undefined;
  /** 已保存配置列表与当前回填来源；读取只回填表单，不会直接应用。 */
  let relayProfiles = [];
  let relayLoadedProfile = null;
  let relayProfilesReady = false;
  let relayProfilesLoading = false;
  let relayProfilesBusy = false;
  let relayProfilesRequestSeq = 0;
  /** 视觉 AK 草稿：点“改用生图 AK”后置 true，保存时发送 clearVisionApiKey，避免留空误清独立 Key。 */
  let relayVisionUseImageKey = false;
  /** 与服务端 settings.ts 保持一致（客户端先校验，服务端仍是最终权威）。 */
  const RELAY_MODEL_MAX_LENGTH = 100;
  const RELAY_MODELS_MAX_COUNT = 20;
  const RELAY_PROFILE_PATH = '/api/settings/relay/profiles';
  const RELAY_PROFILE_NAME_MAX_LENGTH = 40;
  const RELAY_PROFILES_MAX_COUNT = 20;

  /** 弹窗内的模型 tab；单独查询，避免被主页面 .tab 逻辑（global selector）接管。 */
  const relayModelTabs = [...document.querySelectorAll('.relay-model-tab')];

  function relayModelTabName(tab) {
    return tab && tab.id === 'relay-model-tab-vision' ? 'vision' : 'image';
  }

  function activateRelayModelTab(name, options = {}) {
    const target = name === 'vision' ? 'vision' : 'image';
    for (const tab of relayModelTabs) {
      const active = relayModelTabName(tab) === target;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      const panel = $(tab.getAttribute('aria-controls'));
      if (panel) panel.hidden = !active;
    }
    if (options.focus) {
      const activeTab = relayModelTabs.find((tab) => relayModelTabName(tab) === target);
      if (activeTab) activeTab.focus();
    }
  }

  function focusRelayImageModel() {
    activateRelayModelTab('image');
    $('relay-settings-model').focus();
  }

  const RELAY_PROTOCOLS = ['media', 'gemini', 'openai-images', 'openai-images-sync'];
  const RELAY_VISION_PROTOCOLS = ['openai-chat', 'gemini'];

  function isRelayProtocolValue(value) {
    return value === 'media' || value === 'gemini' || value === 'openai-images' || value === 'openai-images-sync';
  }

  function isVisionProtocolValue(value) {
    return value === 'openai-chat' || value === 'gemini';
  }

  function relayProtocolLabel(protocol) {
    if (protocol === 'gemini') return 'Gemini';
    if (protocol === 'openai-images') return 'Images 异步';
    if (protocol === 'openai-images-sync') return 'Images 同步';
    return '媒体';
  }

  function relayProtocolName(protocol) {
    if (protocol === 'gemini') return 'Gemini 接口';
    if (protocol === 'openai-images') return 'OpenAI Images 异步接口';
    if (protocol === 'openai-images-sync') return 'OpenAI Images 同步接口';
    return '中转媒体接口';
  }

  function visionProtocolLabel(protocol) {
    return protocol === 'gemini' ? 'Gemini' : 'OpenAI Chat';
  }

  function visionProtocolName(protocol) {
    return protocol === 'gemini' ? 'Gemini 接口' : 'OpenAI Chat 接口';
  }

  /** 兼容旧服务端/旧缓存返回的字符串条目：按模型名推断协议。 */
  function normalizeRelayModelEntry(item) {
    if (typeof item === 'string') {
      return { model: item, protocol: /banana/i.test(item) ? 'gemini' : 'media' };
    }
    if (item && typeof item === 'object' && typeof item.model === 'string') {
      const protocol = isRelayProtocolValue(item.protocol)
        ? item.protocol
        : (/banana/i.test(item.model) ? 'gemini' : 'media');
      return { model: item.model, protocol };
    }
    return null;
  }

  /** 视觉条目缺省协议一律 openai-chat，不按模型名推断；旧服务端字符串条目也如此。 */
  function normalizeVisionModelEntry(item) {
    if (typeof item === 'string') {
      return item ? { model: item, protocol: 'openai-chat' } : null;
    }
    if (item && typeof item === 'object' && typeof item.model === 'string' && item.model) {
      const protocol = isVisionProtocolValue(item.protocol) ? item.protocol : 'openai-chat';
      return { model: item.model, protocol };
    }
    return null;
  }

  /** 读取生图接口协议下拉的当前值（只接受已知协议，其他回退 media）。 */
  function readProtocolSelect(id) {
    const raw = $(id).value;
    return isRelayProtocolValue(raw) ? raw : 'media';
  }

  /** 读取视觉接口协议下拉的当前值（只接受已知协议，其他回退 openai-chat）。 */
  function readVisionProtocolSelect() {
    const raw = $('relay-settings-vision-protocol').value;
    return isVisionProtocolValue(raw) ? raw : 'openai-chat';
  }

  function cloneRelayModelEntries(entries) {
    return entries.map((entry) => ({ model: entry.model, protocol: entry.protocol }));
  }

  function normalizeEditorProtocol(spec, value) {
    return spec.protocols.includes(value) ? value : spec.defaultProtocol;
  }

  function nextEditorProtocol(spec, protocol) {
    const index = spec.protocols.indexOf(protocol);
    return spec.protocols[(index + 1) % spec.protocols.length];
  }

  const relayImageModelEditor = {
    protocols: RELAY_PROTOCOLS,
    defaultProtocol: 'media',
    allowEmpty: false,
    allowOffOption: false,
    listTitle: 'AI 模型列表',
    overrideKey: 'modelsOverride',
    modelSelectId: 'relay-settings-model',
    protocolSelectId: 'relay-settings-protocol',
    protocolHintId: 'relay-settings-protocol-hint',
    chipsId: 'relay-settings-models',
    addInputId: 'relay-settings-model-add',
    addProtocolId: 'relay-settings-model-add-protocol',
    addButtonId: 'relay-settings-model-add-btn',
    resetButtonId: 'relay-settings-models-reset',
    protocolLabel: relayProtocolLabel,
    protocolName: relayProtocolName,
    updateHint: updateRelayProtocolHint,
    entries: [],
    original: [],
  };

  const relayVisionModelEditor = {
    protocols: RELAY_VISION_PROTOCOLS,
    defaultProtocol: 'openai-chat',
    allowEmpty: true,
    allowOffOption: true,
    offLabel: '关闭视觉（不使用）',
    emptyListMessage: '视觉模型列表为空：可选择上方的“关闭视觉（不使用）”，或在下方添加模型。',
    listTitle: '视觉模型列表',
    overrideKey: 'visionModelsOverride',
    modelSelectId: 'relay-settings-vision-model',
    protocolSelectId: 'relay-settings-vision-protocol',
    protocolHintId: 'relay-settings-vision-protocol-hint',
    chipsId: 'relay-settings-vision-models',
    addInputId: 'relay-settings-vision-model-add',
    addProtocolId: 'relay-settings-vision-model-add-protocol',
    addButtonId: 'relay-settings-vision-model-add-btn',
    resetButtonId: 'relay-settings-vision-models-reset',
    protocolLabel: visionProtocolLabel,
    protocolName: visionProtocolName,
    updateHint: updateVisionProtocolHint,
    entries: [],
    original: [],
  };

  const relayModelEditors = {
    image: relayImageModelEditor,
    vision: relayVisionModelEditor,
  };

  function editorModelsChanged(spec) {
    if (spec.entries.length !== spec.original.length) return true;
    return spec.entries.some((entry, index) => {
      const original = spec.original[index];
      return !original || entry.model !== original.model || entry.protocol !== original.protocol;
    });
  }

  function relayModelsChanged() {
    return editorModelsChanged(relayImageModelEditor);
  }

  function visionModelsChanged() {
    return editorModelsChanged(relayVisionModelEditor);
  }

  function selectedEditorEntry(spec) {
    const chosen = $(spec.modelSelectId).value;
    return spec.entries.find((entry) => entry.model === chosen);
  }

  function syncProtocolSelectToSelectedModel(spec) {
    const entry = selectedEditorEntry(spec);
    if (entry) $(spec.protocolSelectId).value = entry.protocol;
  }

  /**
   * 重建模型下拉与 chip 列表；options.syncProtocol 为 true 时把接口协议下拉同步为所选条目的协议。
   * 生图下拉不允许空值（自动选第一项）；视觉下拉首项固定为“关闭视觉”，选中值为空时保持关闭。
   */
  function renderRelayModelEditor(spec, selected, options = {}) {
    const select = $(spec.modelSelectId);
    const chosen = selected ?? select.value;
    select.textContent = '';
    if (spec.allowOffOption) {
      const off = document.createElement('option');
      off.value = '';
      off.textContent = spec.offLabel;
      select.append(off);
    }
    for (const entry of spec.entries) {
      const option = document.createElement('option');
      option.value = entry.model;
      option.textContent = `${entry.model} · ${spec.protocolLabel(entry.protocol)}`;
      select.append(option);
    }
    if (spec.allowOffOption) {
      if (chosen && spec.entries.some((entry) => entry.model === chosen)) select.value = chosen;
      else select.value = '';
    } else if (chosen && spec.entries.some((entry) => entry.model === chosen)) {
      select.value = chosen;
    } else if (spec.entries.length > 0) {
      select.value = spec.entries[0].model;
    }
    if (options.syncProtocol) syncProtocolSelectToSelectedModel(spec);

    const chips = $(spec.chipsId);
    chips.textContent = '';
    if (spec.entries.length === 0 && spec.emptyListMessage) {
      chips.append(el('span', 'settings-field-hint', spec.emptyListMessage));
    }
    for (const entry of spec.entries) {
      const chip = el('span', 'relay-model-chip');
      chip.append(el('span', 'relay-model-name', entry.model));
      const protocolBtn = el('button', 'relay-model-protocol', spec.protocolLabel(entry.protocol));
      protocolBtn.type = 'button';
      for (const protocol of spec.protocols) {
        protocolBtn.classList.toggle(protocol, entry.protocol === protocol);
      }
      protocolBtn.title = `点击切换接口协议（${spec.protocols.map(spec.protocolName).join(' → ')}）`;
      protocolBtn.setAttribute('aria-label', `切换模型 ${entry.model} 的接口协议，当前${spec.protocolLabel(entry.protocol)}`);
      protocolBtn.addEventListener('click', () => {
        const nextProtocol = nextEditorProtocol(spec, entry.protocol);
        const wasSelected = select.value === entry.model;
        spec.entries = spec.entries.map((item) =>
          item.model === entry.model ? { ...item, protocol: nextProtocol } : item);
        showRelaySettingsError('');
        renderRelayModelEditor(spec, select.value, { syncProtocol: wasSelected });
      });
      chip.append(protocolBtn);
      const remove = el('button', 'relay-model-remove', '×');
      remove.type = 'button';
      remove.setAttribute('aria-label', `移除模型 ${entry.model}`);
      remove.addEventListener('click', () => {
        if (!spec.allowEmpty && spec.entries.length <= 1) {
          showRelaySettingsError('至少保留一个可选模型');
          return;
        }
        const wasSelected = select.value === entry.model;
        spec.entries = spec.entries.filter((item) => item.model !== entry.model);
        showRelaySettingsError('');
        if (!wasSelected) {
          renderRelayModelEditor(spec, select.value);
        } else if (spec.entries.length > 0) {
          renderRelayModelEditor(spec, spec.entries[0].model, { syncProtocol: true });
        } else {
          renderRelayModelEditor(spec, '', { syncProtocol: false });
        }
      });
      chip.append(remove);
      chips.append(chip);
    }
    $(spec.resetButtonId).hidden = !state.relay?.[spec.overrideKey];
    spec.updateHint();
  }

  /** 当前模型与接口协议不匹配（banana 系列 + 中转媒体接口、或与列表标注不一致）时给出醒目提醒。 */
  function updateRelayProtocolHint() {
    const hint = $('relay-settings-protocol-hint');
    if (!hint) return;
    const protocol = $('relay-settings-protocol').value;
    const model = $('relay-settings-model').value;
    const entry = relayImageModelEditor.entries.find((item) => item.model === model);
    const isBanana = /banana/i.test(model);
    const mismatch = Boolean(entry && entry.protocol !== protocol);
    hint.classList.toggle('warning', mismatch || (isBanana && protocol === 'media'));
    if (mismatch) {
      const entryLabel = relayProtocolName(entry.protocol);
      const selectLabel = relayProtocolName(protocol);
      hint.textContent = `列表里 ${model} 标注为${entryLabel}，当前协议下拉为${selectLabel}；可点该模型的协议标签或重新选择模型同步。`;
    } else if (isBanana && protocol === 'media') {
      hint.textContent = `当前模型 ${model} 属于 banana 系列，中转媒体接口可能不支持，请确认是否应选择 Gemini generateContent 接口（可点该模型的协议标签切换）。`;
    } else if (isBanana) {
      hint.textContent = `当前模型 ${model} 将调用 /v1beta/models/${model}:generateContent（x-goog-api-key），不使用版本参数。普通用户选择该模型时也按列表条目的协议调用。`;
    } else if (protocol === 'openai-images') {
      hint.textContent = `当前模型 ${model} 将调用 /v1/images/edits/async（OpenAI Images 异步接口，multipart 上传参考图），再轮询 /v1/images/tasks/{id} 取结果，不传版本参数。普通用户选择其他模型时按各模型条目自己的协议调用。`;
    } else if (protocol === 'openai-images-sync') {
      hint.textContent = `当前模型 ${model} 将调用标准同步 OpenAI Images 接口：有参考图 POST /v1/images/edits（multipart），纯文生图 POST /v1/images/generations（JSON），等待同步响应直接取 data[0] 图片，不轮询 /v1/images/tasks/{id}，不传版本参数。普通用户选择其他模型时按各模型条目自己的协议调用。`;
    } else {
      hint.textContent = '当前默认模型使用此协议；普通用户选择其他模型时按各模型条目自己的协议调用。banana 系列（如 banana-3）选 Gemini 接口；tt-image 等选默认的中转媒体接口；SSSAiCode 等网关的 gpt-image 系列选 OpenAI Images 异步接口，必安等标准同步网关选 OpenAI Images 同步接口。';
    }
  }

  /** 视觉协议提示：关闭状态、协议与列表标注不一致、OpenAI Chat / Gemini 端点说明。 */
  function updateVisionProtocolHint() {
    const hint = $('relay-settings-vision-protocol-hint');
    if (!hint) return;
    const protocol = readVisionProtocolSelect();
    const model = $('relay-settings-vision-model').value;
    const entry = relayVisionModelEditor.entries.find((item) => item.model === model);
    const mismatch = Boolean(entry && entry.protocol !== protocol);
    hint.classList.toggle('warning', mismatch);
    if (mismatch) {
      const entryLabel = visionProtocolName(entry.protocol);
      const selectLabel = visionProtocolName(protocol);
      hint.textContent = `列表里 ${model} 标注为${entryLabel}，当前协议下拉为${selectLabel}；可点该模型的协议标签或重新选择模型同步。`;
    } else if (!model) {
      hint.textContent = '视觉模型已关闭（当前不会发起视觉请求）；下方列表与协议会保留，重新选择模型后生效。';
    } else if (protocol === 'gemini') {
      hint.textContent = `当前视觉模型 ${model} 将调用 /v1beta/models/${model}:generateContent（x-goog-api-key 鉴权），流式请求使用 :streamGenerateContent?alt=sse；协议按列表条目自己的设置调用。`;
    } else {
      hint.textContent = `当前视觉模型 ${model} 将调用 /v1/chat/completions（Bearer 鉴权）；协议按列表条目自己的设置调用，旧的 gemini 模型默认仍走此协议。`;
    }
  }

  function addRelayModelEntry(spec) {
    const input = $(spec.addInputId);
    const protocolSelect = $(spec.addProtocolId);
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
    if (spec.entries.some((entry) => entry.model === raw)) {
      showRelaySettingsError(`${spec.listTitle}里已有 ${raw}`);
      return;
    }
    if (spec.entries.length >= RELAY_MODELS_MAX_COUNT) {
      showRelaySettingsError(`${spec.listTitle}最多 ${RELAY_MODELS_MAX_COUNT} 个模型`);
      return;
    }
    const protocol = normalizeEditorProtocol(spec, protocolSelect.value);
    spec.entries = [...spec.entries, { model: raw, protocol }];
    input.value = '';
    protocolSelect.value = spec.defaultProtocol;
    showRelaySettingsError('');
    renderRelayModelEditor(spec, $(spec.modelSelectId).value);
  }

  function handleEditorProtocolSelectChange(spec) {
    const protocol = normalizeEditorProtocol(spec, $(spec.protocolSelectId).value);
    const model = $(spec.modelSelectId).value;
    if (model) {
      spec.entries = spec.entries.map((entry) =>
        entry.model === model ? { ...entry, protocol } : entry);
      renderRelayModelEditor(spec, model);
    } else {
      spec.updateHint();
    }
  }

  function handleEditorModelSelectChange(spec) {
    syncProtocolSelectToSelectedModel(spec);
    spec.updateHint();
  }

  function showRelaySettingsError(message) {
    relaySettingsError.textContent = message;
    relaySettingsError.hidden = !message;
  }

  function relayProfileSummary(profile) {
    const keyLabel = profile.keyConfigured
      ? (profile.keyHint ? ` · ${profile.keyHint}` : ' · 已配置 Key')
      : ' · 无 Key';
    return `${profile.name}${keyLabel}`;
  }

  function setRelayProfileStatus(message, warning = false) {
    const node = $('relay-profile-status');
    node.textContent = message || '';
    node.hidden = !message;
    node.classList.toggle('warning', Boolean(message) && warning);
  }

  function setRelayLoadedProfile(profile) {
    relayLoadedProfile = profile
      ? {
        id: profile.id,
        name: profile.name,
        keyConfigured: Boolean(profile.keyConfigured),
        keyHint: profile.keyHint,
        visionKeyConfigured: Boolean(profile.visionKeyConfigured),
        visionKeyHint: profile.visionKeyHint,
      }
      : null;
  }

  function syncRelayProfileButtons() {
    const hasSelected = relayProfilesReady && Boolean($('relay-profile-select').value);
    $('relay-profile-select').disabled = relayProfilesBusy || !relayProfilesReady;
    $('relay-profile-load').disabled = relayProfilesBusy || !hasSelected;
    $('relay-profile-delete').disabled = relayProfilesBusy || !hasSelected;
    $('relay-profile-name').disabled = relayProfilesBusy || !relayProfilesReady;
    $('relay-profile-save').disabled = relayProfilesBusy || !relayProfilesReady;
  }

  function renderRelayProfiles(preferredId) {
    const select = $('relay-profile-select');
    const target = preferredId !== undefined ? preferredId : select.value;
    select.textContent = '';
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = !relayProfilesReady
      ? (relayProfilesLoading ? '正在读取配置…' : '暂无可用配置')
      : (relayProfiles.length > 0 ? '选择已保存的配置' : '暂无已保存配置');
    select.append(placeholder);
    if (relayProfilesReady) {
      for (const profile of relayProfiles) {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = relayProfileSummary(profile);
        select.append(option);
      }
    }
    if (target && relayProfiles.some((profile) => profile.id === target)) select.value = target;
    syncRelayProfileButtons();
  }

  async function loadRelayProfiles(preferredId) {
    const seq = ++relayProfilesRequestSeq;
    relayProfilesLoading = true;
    renderRelayProfiles();
    try {
      const response = await apiFetch(RELAY_PROFILE_PATH);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `读取配置列表失败 HTTP ${response.status}`);
      if (seq !== relayProfilesRequestSeq) return false;
      relayProfiles = Array.isArray(data.profiles)
        ? data.profiles.filter((profile) => profile && typeof profile.id === 'string' && typeof profile.name === 'string')
        : [];
      relayProfilesReady = true;
      relayProfilesLoading = false;
      if (relayLoadedProfile && !relayProfiles.some((profile) => profile.id === relayLoadedProfile.id)) {
        setRelayLoadedProfile(null);
        resetRelayVisionKeyDraft();
        updateRelayKeyHintForForm();
        setRelayProfileStatus('当前读取的配置已被删除，表单内容保留；留空保存将保持当前生效的 Key。', true);
      }
      const target = preferredId !== undefined ? preferredId : relayLoadedProfile?.id;
      renderRelayProfiles(target);
      return true;
    } catch (error) {
      if (seq !== relayProfilesRequestSeq) return false;
      relayProfiles = [];
      relayProfilesReady = false;
      relayProfilesLoading = false;
      renderRelayProfiles();
      setRelayProfileStatus(
        `读取已保存配置失败：${error instanceof Error ? error.message : String(error)}`,
        true,
      );
      return false;
    }
  }

  function updateRelayKeyHintForForm() {
    const keyInput = $('relay-settings-key');
    const hint = $('relay-settings-key-hint');
    if (relayLoadedProfile) {
      const suffix = relayLoadedProfile.keyHint ? `（${relayLoadedProfile.keyHint}）` : '';
      if (relayLoadedProfile.keyConfigured) {
        keyInput.placeholder = '留空沿用该配置的 Key';
        hint.textContent =
          `配置“${relayLoadedProfile.name}”包含 Key${suffix}；留空并点“保存”时使用该 Key，输入新 Key 可替换。`;
      } else {
        keyInput.placeholder = '配置不带 Key，留空保持当前 Key';
        hint.textContent = `配置“${relayLoadedProfile.name}”未保存 Key；留空保存时保持当前生效的 Key。`;
      }
      return;
    }
    const relay = state.relay;
    keyInput.placeholder = relay?.keyConfigured ? '已配置，留空保持不变' : '未配置，填写中转 API Key';
    hint.textContent = relay?.keyConfigured
      ? `已配置${relay.keyHint ? `（${relay.keyHint}）` : ''}，留空保持不变。`
      : '未配置；填写后保存，下一次试衣立即生效。';
  }

  function updateRelayVisionKeyHint() {
    const hint = $('relay-settings-vision-key-hint');
    const input = $('relay-settings-vision-key');
    const useImageKeyButton = $('relay-settings-vision-use-image-key');
    const entered = input.value.trim();
    const profileHasDedicated = Boolean(relayLoadedProfile?.visionKeyConfigured);
    const activeHasDedicated = Boolean(state.relay?.visionKeyConfigured);
    const hasDedicated = profileHasDedicated || activeHasDedicated;

    if (!hasDedicated) relayVisionUseImageKey = false;
    if (entered) relayVisionUseImageKey = false;
    useImageKeyButton.hidden = !hasDedicated;
    useImageKeyButton.setAttribute('aria-pressed', relayVisionUseImageKey ? 'true' : 'false');
    useImageKeyButton.title = relayVisionUseImageKey
      ? '再次点击取消改用生图 AK（保存后生效）'
      : '保存后视觉请求改用生图 AK';
    hint.classList.toggle('warning', relayVisionUseImageKey);

    if (relayVisionUseImageKey) {
      input.placeholder = '输入新 Key 可撤销改用生图 AK';
      hint.textContent =
        '已标记改用生图 AK：保存后将清除独立视觉 Key，视觉请求改用生图模型的 API Key。再次点击可取消；直接输入新 Key 也会取消。';
      return;
    }
    if (entered) {
      input.placeholder = '输入新的视觉模型 API Key';
      hint.textContent = '将使用输入的新 Key；保存后仅视觉请求使用它。留空保存则保持当前设置。';
      return;
    }
    const profileName = relayLoadedProfile?.name ?? '';
    const profileHint = relayLoadedProfile?.visionKeyHint ? `（${relayLoadedProfile.visionKeyHint}）` : '';
    const activeHint = state.relay?.visionKeyHint ? `（${state.relay.visionKeyHint}）` : '';
    if (relayLoadedProfile) {
      if (profileHasDedicated) {
        input.placeholder = '留空沿用该配置的视觉 Key';
        hint.textContent =
          `配置“${profileName}”包含独立视觉 Key${profileHint}；留空并保存时沿用该 Key，输入新 Key 可替换，或点“改用生图 AK”。`;
      } else if (activeHasDedicated) {
        input.placeholder = '留空保持当前视觉 Key';
        hint.textContent =
          `配置“${profileName}”未带独立视觉 Key；留空保存时保持当前生效的独立视觉 Key${activeHint}，输入新 Key 可替换，或点“改用生图 AK”。`;
      } else {
        input.placeholder = '留空沿用生图 AK';
        hint.textContent =
          `配置“${profileName}”未带独立视觉 Key，当前也没有独立视觉 Key；留空保存时视觉请求沿用生图 AK，输入新 Key 后仅视觉请求使用它。`;
      }
      return;
    }
    if (activeHasDedicated) {
      input.placeholder = '已配置，留空保持不变';
      hint.textContent =
        `已配置独立视觉 Key${activeHint}；留空保持不变，输入新 Key 可替换，或点“改用生图 AK”。`;
    } else {
      input.placeholder = '留空沿用生图 AK';
      hint.textContent = '尚未单独配置独立视觉 Key；留空保存时视觉请求沿用生图模型的 API Key，输入新 Key 后仅视觉请求使用它。';
    }
  }

  /** 表单里的视觉 Key 指令：输入新 Key 优先，其次是“改用生图 AK”标记，再其次是沿用已读取配置的独立 Key。 */
  function buildRelayVisionKeyPayload() {
    const entered = $('relay-settings-vision-key').value.trim();
    if (entered) return { visionApiKey: entered };
    if (relayVisionUseImageKey) return { clearVisionApiKey: true };
    if (relayLoadedProfile?.visionKeyConfigured) {
      return { visionApiKeyFromProfileId: relayLoadedProfile.id };
    }
    return {};
  }

  /** 清空视觉 AK 草稿（输入与“改用生图 AK”标记），并刷新提示；调用前应已更新 relayLoadedProfile / state.relay。 */
  function resetRelayVisionKeyDraft() {
    relayVisionUseImageKey = false;
    $('relay-settings-vision-key').value = '';
    setVisionKeyVisible(false);
    updateRelayVisionKeyHint();
  }

  /**
   * 初始化视觉模型编辑器：当前模型非空时保证在列表里且协议对齐；关闭时保留候选列表。
   * options.resetOriginal 为 true 时同时把打开时的服务端快照写入 original（读取配置回填时不写，保持“相对当前生效配置是否有改动”的判断）。
   */
  function applyVisionModelEditorState(rawChoices, currentModel, protocol, options = {}) {
    const choices = (Array.isArray(rawChoices) ? rawChoices : [])
      .map(normalizeVisionModelEntry)
      .filter(Boolean);
    if (currentModel) {
      const existing = choices.find((entry) => entry.model === currentModel);
      if (existing) existing.protocol = protocol;
      else choices.unshift({ model: currentModel, protocol });
    }
    relayVisionModelEditor.entries = cloneRelayModelEntries(choices);
    if (options.resetOriginal) relayVisionModelEditor.original = cloneRelayModelEntries(choices);
    $('relay-settings-vision-model-add').value = '';
    $('relay-settings-vision-model-add-protocol').value = 'openai-chat';
    $('relay-settings-vision-protocol').value = protocol;
    renderRelayModelEditor(relayVisionModelEditor, currentModel);
  }

  function applyRelayProfileToForm(profile) {
    $('relay-settings-base-url').value = profile.baseUrl ?? '';
    const protocol = isRelayProtocolValue(profile.protocol) ? profile.protocol : 'media';
    const modelChoices = (Array.isArray(profile.models) ? profile.models : [])
      .map(normalizeRelayModelEntry)
      .filter(Boolean);
    const selected = profile.model
      ? modelChoices.find((entry) => entry.model === profile.model)
      : undefined;
    if (profile.model && selected) selected.protocol = protocol;
    else if (profile.model) modelChoices.unshift({ model: profile.model, protocol });
    relayImageModelEditor.entries = cloneRelayModelEntries(modelChoices);
    $('relay-settings-model-add').value = '';
    $('relay-settings-model-add-protocol').value = 'media';
    renderRelayModelEditor(relayImageModelEditor, profile.model, { syncProtocol: true });
    const version = profile.version === 'flare' ||
      profile.version === 'sunburst' ||
      profile.version === 'standard' ||
      profile.version === 'highspeed'
      ? profile.version
      : 'auto';
    $('relay-settings-version').value = version;
    const visionModel = typeof profile.visionModel === 'string' ? profile.visionModel.trim() : '';
    const profileVisionChoices = (Array.isArray(profile.visionModels) ? profile.visionModels : [])
      .map(normalizeVisionModelEntry)
      .filter(Boolean);
    let visionProtocol = isVisionProtocolValue(profile.visionProtocol) ? profile.visionProtocol : undefined;
    if (!visionProtocol && visionModel) {
      const modelEntry = profileVisionChoices.find((entry) => entry.model === visionModel);
      if (modelEntry) visionProtocol = modelEntry.protocol;
    }
    applyVisionModelEditorState(profile.visionModels, visionModel, visionProtocol ?? 'openai-chat');
    $('relay-settings-vision-base-url').value =
      typeof profile.visionBaseUrl === 'string' ? profile.visionBaseUrl : '';
    $('relay-settings-shape-check').checked = Boolean(profile.shapeCheck);
  }

  async function loadSelectedRelayProfile() {
    const id = $('relay-profile-select').value;
    if (!id) {
      showRelaySettingsError('请先选择一套已保存配置');
      return;
    }
    relayProfilesBusy = true;
    syncRelayProfileButtons();
    showRelaySettingsError('');
    try {
      const response = await apiFetch(`${RELAY_PROFILE_PATH}/${encodeURIComponent(id)}`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `读取配置失败 HTTP ${response.status}`);
      const profile = data.profile;
      if (!profile || typeof profile.id !== 'string') throw new Error('服务端没有返回配置内容');
      applyRelayProfileToForm(profile);
      setRelayLoadedProfile(profile);
      setKeyVisible(false);
      $('relay-settings-key').value = '';
      resetRelayVisionKeyDraft();
      activateRelayModelTab('image');
      $('relay-profile-name').value = profile.name;
      updateRelayKeyHintForForm();
      setRelayProfileStatus(`当前表单来自配置“${profile.name}”（尚未生效，点击“保存”应用）`);
      renderRelayProfiles(profile.id);
    } catch (error) {
      showRelaySettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      relayProfilesBusy = false;
      syncRelayProfileButtons();
    }
  }

  async function saveCurrentFormAsProfile() {
    if (!relayProfilesReady) {
      showRelaySettingsError('配置列表尚未读取成功，请稍后再试');
      return;
    }
    if (relayProfilesBusy) return;
    const nameInput = $('relay-profile-name');
    const name = nameInput.value.trim();
    if (!name) {
      showRelaySettingsError('请填写配置名称');
      nameInput.focus();
      return;
    }
    if (name.length > RELAY_PROFILE_NAME_MAX_LENGTH) {
      showRelaySettingsError(`配置名称不能超过 ${RELAY_PROFILE_NAME_MAX_LENGTH} 个字符`);
      return;
    }
    const model = $('relay-settings-model').value;
    if (!model) {
      showRelaySettingsError('请先添加并选择一个模型');
      focusRelayImageModel();
      return;
    }
    const existing = relayProfiles.find(
      (profile) => typeof profile.name === 'string' && profile.name.trim().toLowerCase() === name.toLowerCase(),
    );
    if (existing && !window.confirm(`已存在同名配置“${existing.name}”，覆盖保存？`)) return;
    if (!existing && relayProfiles.length >= RELAY_PROFILES_MAX_COUNT) {
      showRelaySettingsError(`最多保存 ${RELAY_PROFILES_MAX_COUNT} 套配置`);
      return;
    }

    const payload = {
      name,
      baseUrl: $('relay-settings-base-url').value.trim(),
      model,
      protocol: readProtocolSelect('relay-settings-protocol'),
      version: $('relay-settings-version').value,
      models: cloneRelayModelEntries(relayImageModelEditor.entries),
      visionModel: $('relay-settings-vision-model').value.trim(),
      visionProtocol: readVisionProtocolSelect(),
      visionModels: cloneRelayModelEntries(relayVisionModelEditor.entries),
      visionBaseUrl: $('relay-settings-vision-base-url').value.trim(),
      shapeCheck: $('relay-settings-shape-check').checked,
    };
    const apiKey = $('relay-settings-key').value.trim();
    if (apiKey) payload.apiKey = apiKey;
    else if (relayLoadedProfile?.keyConfigured) payload.apiKeyFromProfileId = relayLoadedProfile.id;
    Object.assign(payload, buildRelayVisionKeyPayload());

    relayProfilesBusy = true;
    syncRelayProfileButtons();
    showRelaySettingsError('');
    try {
      const url = existing
        ? `${RELAY_PROFILE_PATH}/${encodeURIComponent(existing.id)}`
        : RELAY_PROFILE_PATH;
      const response = await apiFetch(url, {
        method: existing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `保存配置失败 HTTP ${response.status}`);
      const profile = data.profile;
      if (!profile || typeof profile.id !== 'string') throw new Error('服务端没有返回保存后的配置');
      if (existing) {
        const index = relayProfiles.findIndex((item) => item.id === profile.id);
        if (index >= 0) relayProfiles[index] = profile;
        else relayProfiles.push(profile);
      } else {
        relayProfiles.push(profile);
      }
      setRelayLoadedProfile(profile);
      nameInput.value = profile.name;
      $('relay-settings-key').value = '';
      setKeyVisible(false);
      resetRelayVisionKeyDraft();
      updateRelayKeyHintForForm();
      setRelayProfileStatus(`已保存配置“${profile.name}”；尚未应用，点击“保存”生效。`);
      renderRelayProfiles(profile.id);
    } catch (error) {
      showRelaySettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      relayProfilesBusy = false;
      syncRelayProfileButtons();
    }
  }

  async function deleteSelectedRelayProfile() {
    if (relayProfilesBusy) return;
    const id = $('relay-profile-select').value;
    const profile = relayProfiles.find((item) => item.id === id);
    if (!profile) return;
    if (!window.confirm(`删除已保存配置“${profile.name}”？其中的 API Key（含独立视觉 Key）也会删除，当前生效配置不受影响。`)) return;
    relayProfilesBusy = true;
    syncRelayProfileButtons();
    showRelaySettingsError('');
    try {
      const response = await apiFetch(`${RELAY_PROFILE_PATH}/${encodeURIComponent(profile.id)}`, {
        method: 'DELETE',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `删除配置失败 HTTP ${response.status}`);
      relayProfiles = relayProfiles.filter((item) => item.id !== profile.id);
      const wasLoaded = relayLoadedProfile?.id === profile.id;
      if (wasLoaded) {
        setRelayLoadedProfile(null);
        resetRelayVisionKeyDraft();
        updateRelayKeyHintForForm();
        setRelayProfileStatus(`已删除配置“${profile.name}”；表单内容保留，留空保存将保持当前生效的 Key。`);
      } else if (relayLoadedProfile) {
        setRelayProfileStatus(
          `已删除配置“${profile.name}”。当前表单仍来自配置“${relayLoadedProfile.name}”（尚未生效）。`,
        );
      } else {
        setRelayProfileStatus(`已删除配置“${profile.name}”。`);
      }
      renderRelayProfiles('');
    } catch (error) {
      showRelaySettingsError(error instanceof Error ? error.message : String(error));
    } finally {
      relayProfilesBusy = false;
      syncRelayProfileButtons();
    }
  }

  function applyRelayPayload(relay) {
    if (!relay) return;
    state.relay = relay;
    syncImageSizeChoice();
    renderImageSizePicker();
    syncComboOptions();
    // 管理员/本机模式的 relay 载荷带 visionConfigured；普通用户的公开载荷不含，沿用 bootstrap.vision。
    if (typeof relay.visionConfigured === 'boolean') {
      state.vision = { available: relay.visionConfigured, model: relay.visionModel || undefined };
    }
    if (typeof relay.shapeCheck === 'boolean') {
      state.shapeCheck = { available: relay.shapeCheck && Boolean(relay.visionConfigured) };
    }
    renderHeader();
  }

  function syncRelaySettingsButtons() {
    const relay = state.relay;
    $('relay-settings-save').disabled = false;
    $('relay-settings-clear-key').disabled = !relay?.keyConfigured;
    $('relay-settings-reset').disabled = !relay?.overrideActive;
  }

  /** 切换 Key 输入框的明文 / 掩码；只影响正在输入的内容，已保存的 Key 仍只显示尾号。 */
  function setKeyFieldVisible(inputId, toggleId, visible, label) {
    const keyInput = $(inputId);
    const toggle = $(toggleId);
    if (!keyInput || !toggle) return;
    keyInput.type = visible ? 'text' : 'password';
    toggle.textContent = visible ? '隐藏' : '显示';
    toggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
    toggle.setAttribute('aria-label', `${visible ? '隐藏' : '显示'}${label}`);
  }

  function setKeyVisible(visible) {
    setKeyFieldVisible('relay-settings-key', 'relay-settings-key-toggle', visible, ' API Key');
  }

  function setVisionKeyVisible(visible) {
    setKeyFieldVisible('relay-settings-vision-key', 'relay-settings-vision-key-toggle', visible, '视觉模型 API Key');
  }

  function cloneSizeCatalog(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /** 设置弹窗的尺寸目录：启用列表 + 内置支持列表（用于把停用的选项也画出来供重新启用）。 */
  function relaySizeEditorCatalog(relay) {
    const raw = relay && relay.imageSize;
    if (!raw || !raw.default || !Array.isArray(raw.resolutions) || !Array.isArray(raw.aspectRatios)) return undefined;
    const supportedResolutions = Array.isArray(raw.supportedResolutions) && raw.supportedResolutions.length > 0
      ? raw.supportedResolutions
      : raw.resolutions;
    const supportedAspectRatios = Array.isArray(raw.supportedAspectRatios) && raw.supportedAspectRatios.length > 0
      ? raw.supportedAspectRatios
      : raw.aspectRatios;
    return {
      default: { resolution: raw.default.resolution, aspectRatio: raw.default.aspectRatio },
      resolutions: [...raw.resolutions],
      aspectRatios: [...raw.aspectRatios],
      supportedResolutions: [...supportedResolutions],
      supportedAspectRatios: [...supportedAspectRatios],
    };
  }

  function initRelaySizeEditor(relay) {
    const editor = $('relay-settings-size-editor');
    const catalog = relaySizeEditorCatalog(relay);
    editor.hidden = !catalog;
    relaySettingsImageSize = catalog ? cloneSizeCatalog(catalog) : undefined;
    relaySettingsImageSizeOriginal = catalog ? cloneSizeCatalog(catalog) : undefined;
    $('relay-settings-size-reset').hidden = !catalog || !relay?.imageSizeOverride;
    if (catalog) renderRelaySizeEditor();
  }

  function relaySizeChanged() {
    if (!relaySettingsImageSize) return false;
    return JSON.stringify(relaySettingsImageSize) !== JSON.stringify(relaySettingsImageSizeOriginal);
  }

  function renderRelaySizeEditor() {
    const draft = relaySettingsImageSize;
    if (!draft) return;

    // 默认值必须在启用列表里；去掉当前默认项时把默认换到剩余第一项。
    if (!draft.resolutions.includes(draft.default.resolution)) draft.default.resolution = draft.resolutions[0];
    if (!draft.aspectRatios.includes(draft.default.aspectRatio)) draft.default.aspectRatio = draft.aspectRatios[0];

    const fillSelect = (selectId, listKey, defaultKey) => {
      const select = $(selectId);
      select.textContent = '';
      for (const item of draft[listKey]) {
        const option = el('option', null, item);
        option.value = item;
        select.append(option);
      }
      select.value = draft.default[defaultKey];
    };
    fillSelect('relay-settings-size-default-resolution', 'resolutions', 'resolution');
    fillSelect('relay-settings-size-default-aspect', 'aspectRatios', 'aspectRatio');

    const renderChips = (wrapId, listKey, supportedKey) => {
      const wrap = $(wrapId);
      wrap.textContent = '';
      for (const value of draft[supportedKey]) {
        const active = draft[listKey].includes(value);
        const chip = el('button', 'chip', value);
        chip.type = 'button';
        chip.classList.toggle('active', active);
        chip.setAttribute('aria-pressed', String(active));
        chip.title = active ? '点击停用' : '点击启用';
        chip.addEventListener('click', () => {
          const list = draft[listKey];
          if (list.includes(value)) {
            if (list.length === 1) return;
            draft[listKey] = list.filter((item) => item !== value);
          } else {
            draft[listKey] = draft[supportedKey].filter((item) => item === value || list.includes(item));
          }
          renderRelaySizeEditor();
        });
        wrap.append(chip);
      }
    };
    renderChips('relay-settings-size-resolutions', 'resolutions', 'supportedResolutions');
    renderChips('relay-settings-size-aspects', 'aspectRatios', 'supportedAspectRatios');
  }

  function openRelaySettings() {
    const relay = state.relay;
    const keyInput = $('relay-settings-key');
    const hosted = state.hosted;
    if (hosted) {
      $('relay-settings-hint').textContent =
        '当前生效配置保存在服务器数据库，所有账号共享生效；已保存的多套配置也存数据库，仅管理员可见。保存后下一次试衣或生成姿势立即使用新配置，Key 不回显明文。';
      $('relay-settings-reset').textContent = '恢复 .env 默认';
    } else {
      $('relay-settings-hint').innerHTML = relaySettingsHintLocal;
      $('relay-settings-reset').textContent = '恢复 .env 配置';
    }
    relayLoadedProfile = null;
    relayProfiles = [];
    relayProfilesReady = false;
    relayProfilesLoading = true;
    relayProfilesBusy = false;
    relayProfilesRequestSeq += 1;
    activateRelayModelTab('image');
    $('relay-profile-name').value = '';
    setRelayProfileStatus('');
    setKeyVisible(false);
    keyInput.value = '';
    updateRelayKeyHintForForm();
    resetRelayVisionKeyDraft();
    $('relay-settings-base-url').value = relay?.baseUrl ?? '';
    const currentProtocol = isRelayProtocolValue(relay?.protocol) ? relay.protocol : 'media';
    $('relay-settings-protocol').value = currentProtocol;
    const rawChoices = Array.isArray(relay?.models) ? relay.models : [];
    const modelChoices = rawChoices.map(normalizeRelayModelEntry).filter(Boolean);
    if (relay?.model && !modelChoices.some((entry) => entry.model === relay.model)) {
      modelChoices.unshift({ model: relay.model, protocol: currentProtocol });
    }
    relayImageModelEditor.entries = cloneRelayModelEntries(modelChoices);
    relayImageModelEditor.original = cloneRelayModelEntries(modelChoices);
    $('relay-settings-model-add').value = '';
    $('relay-settings-model-add-protocol').value = 'media';
    renderRelayModelEditor(relayImageModelEditor, relay?.model);
    $('relay-settings-version').value = relay?.versionOverride ? relay.version : 'auto';
    const visionProtocol = isVisionProtocolValue(relay?.visionProtocol) ? relay.visionProtocol : 'openai-chat';
    const visionModel = typeof relay?.visionModel === 'string' ? relay.visionModel : '';
    applyVisionModelEditorState(relay?.visionModels, visionModel, visionProtocol, { resetOriginal: true });
    $('relay-settings-vision-base-url').value = relay?.visionBaseUrl ?? '';
    $('relay-settings-shape-check').checked = Boolean(relay?.shapeCheck);
    initRelaySizeEditor(relay);
    renderRelayProfiles('');
    showRelaySettingsError('');
    syncRelaySettingsButtons();
    openModalEl(relaySettingsModal);
    keyInput.focus();
    void loadRelayProfiles();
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
  $('relay-profile-load').addEventListener('click', () => {
    void loadSelectedRelayProfile();
  });
  $('relay-profile-save').addEventListener('click', () => {
    void saveCurrentFormAsProfile();
  });
  $('relay-profile-delete').addEventListener('click', () => {
    void deleteSelectedRelayProfile();
  });
  $('relay-profile-select').addEventListener('change', syncRelayProfileButtons);
  $('relay-profile-name').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    void saveCurrentFormAsProfile();
  });
  for (const tab of relayModelTabs) {
    tab.tabIndex = tab.classList.contains('active') ? 0 : -1;
    tab.addEventListener('click', () => activateRelayModelTab(relayModelTabName(tab)));
    tab.addEventListener('keydown', (event) => {
      const index = relayModelTabs.indexOf(tab);
      if (index < 0) return;
      let nextIndex;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % relayModelTabs.length;
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + relayModelTabs.length) % relayModelTabs.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = relayModelTabs.length - 1;
      else return;
      event.preventDefault();
      const next = relayModelTabs[nextIndex];
      activateRelayModelTab(relayModelTabName(next), { focus: true });
    });
  }
  $('relay-model-select').addEventListener('change', () => {
    void saveUserModel();
  });
  for (const spec of Object.values(relayModelEditors)) {
    $(spec.modelSelectId).addEventListener('change', () => handleEditorModelSelectChange(spec));
    $(spec.protocolSelectId).addEventListener('change', () => handleEditorProtocolSelectChange(spec));
    $(spec.addButtonId).addEventListener('click', () => addRelayModelEntry(spec));
    $(spec.addInputId).addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      addRelayModelEntry(spec);
    });
  }

  $('relay-settings-key-toggle').addEventListener('click', () => {
    setKeyVisible($('relay-settings-key').type === 'password');
  });

  $('relay-settings-vision-key-toggle').addEventListener('click', () => {
    setVisionKeyVisible($('relay-settings-vision-key').type === 'password');
  });

  $('relay-settings-vision-use-image-key').addEventListener('click', () => {
    relayVisionUseImageKey = !relayVisionUseImageKey;
    if (relayVisionUseImageKey) {
      $('relay-settings-vision-key').value = '';
      setVisionKeyVisible(false);
    }
    updateRelayVisionKeyHint();
  });

  $('relay-settings-vision-key').addEventListener('input', () => {
    if ($('relay-settings-vision-key').value.trim()) relayVisionUseImageKey = false;
    updateRelayVisionKeyHint();
  });

  $('relay-settings-models-reset').addEventListener('click', async () => {
    if (!window.confirm('把 AI 模型列表恢复为默认列表？其他中转设置保持不变。')) return;
    if (await saveRelaySettings('PUT', { models: [] })) openRelaySettings();
  });

  $('relay-settings-vision-models-reset').addEventListener('click', async () => {
    if (!window.confirm('把视觉模型列表恢复为 .env 默认列表？当前视觉模型与其他中转设置保持不变。')) return;
    if (await saveRelaySettings('PUT', { visionModels: null })) openRelaySettings();
  });

  $('relay-settings-size-default-resolution').addEventListener('change', (event) => {
    if (!relaySettingsImageSize) return;
    const value = event.target.value;
    if (relaySettingsImageSize.resolutions.includes(value)) relaySettingsImageSize.default.resolution = value;
  });
  $('relay-settings-size-default-aspect').addEventListener('change', (event) => {
    if (!relaySettingsImageSize) return;
    const value = event.target.value;
    if (relaySettingsImageSize.aspectRatios.includes(value)) relaySettingsImageSize.default.aspectRatio = value;
  });
  $('relay-settings-size-reset').addEventListener('click', async () => {
    if (!window.confirm('把出图尺寸恢复为 .env / 内置默认目录？其他中转设置保持不变。')) return;
    if (await saveRelaySettings('PUT', { imageSize: null })) openRelaySettings();
  });

  relaySettingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const apiKey = $('relay-settings-key').value.trim();
    const model = $('relay-settings-model').value;
    if (!model) {
      showRelaySettingsError('请先添加并选择一个模型');
      focusRelayImageModel();
      return;
    }
    const protocol = readProtocolSelect('relay-settings-protocol');
    const payload = {
      baseUrl: $('relay-settings-base-url').value.trim(),
      model,
      protocol,
      version: $('relay-settings-version').value,
      // 选择“关闭视觉”时提交 null 显式关闭（压过 .env）；全站共享，仅管理员可改。
      visionModel: $('relay-settings-vision-model').value.trim() || null,
      visionProtocol: readVisionProtocolSelect(),
      // 留空表示视觉请求沿用当前中转地址。
      visionBaseUrl: $('relay-settings-vision-base-url').value.trim(),
      shapeCheck: $('relay-settings-shape-check').checked,
    };
    // 只有改动过 AI 模型列表才提交 models，避免仅改其他字段时写入多余的覆盖。
    if (relayModelsChanged()) payload.models = cloneRelayModelEntries(relayImageModelEditor.entries);
    // 视觉列表同理；删空时提交 []，恢复默认列表走单独的 visionModels: null。
    if (visionModelsChanged()) payload.visionModels = cloneRelayModelEntries(relayVisionModelEditor.entries);
    // 同理：只有改动过尺寸目录才提交 imageSize，读取配置后直接保存不会覆盖全局尺寸。
    if (relaySizeChanged()) {
      payload.imageSize = {
        default: relaySettingsImageSize.default,
        resolutions: relaySettingsImageSize.resolutions,
        aspectRatios: relaySettingsImageSize.aspectRatios,
      };
    }
    // Key 留空表示保持原值；若表单来自带 Key 的已保存配置，则用该配置的 Key。
    if (apiKey) payload.apiKey = apiKey;
    else if (relayLoadedProfile?.keyConfigured) payload.apiKeyFromProfileId = relayLoadedProfile.id;
    Object.assign(payload, buildRelayVisionKeyPayload());
    if (!(await saveRelaySettings('PUT', payload))) return;
    closeModalEl(relaySettingsModal);
  });

  $('relay-settings-clear-key').addEventListener('click', async () => {
    const message = state.hosted
      ? '清除共享中转 API Key 后，服务器 .env 里的 Key 也不会再使用，所有账号的试衣和生成姿势都会被拒绝；未配置独立视觉 Key 时视觉功能也会不可用。确定清除？'
      : '清除中转 API Key 后，.env 里的 Key 也不会再使用，试衣和生成姿势会被拒绝；未配置独立视觉 Key 时视觉功能也会不可用。确定清除？';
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
    openModalEl(adminModal);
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

  const ADMIN_RUNS_PAGE_SIZE = 20;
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

  function adminRunKindLabel(kind) {
    if (kind === 'pose') return '姿势';
    if (kind === 'vision') return '视觉识别';
    if (kind === 'garment') return '单品图';
    if (kind === 'shot') return '多拍';
    if (kind === 'sprite') return '精灵图';
    if (kind === 'shape') return '版型核对';
    return '试衣';
  }

  function renderAdminRuns() {
    const list = $('admin-runs-list');
    list.textContent = '';
    const runs = state.adminRuns;
    $('admin-runs-summary').textContent = runs.length === 0
      ? '共 0 条匹配记录'
      : `共 ${state.adminRunsMatched} 条匹配记录 · 合计花费 ${moneyFine(state.adminRunsSpend)}`;
    if (runs.length === 0) {
      list.append(el('p', 'hint', '没有匹配的生图记录。'));
      return;
    }
    for (const run of runs) {
      const row = el('div', 'admin-run');
      const thumb = el('div', 'admin-run-thumb');
      if (run.resultUrl) {
        const img = el('img');
        img.src = thumbUrl(run.resultUrl);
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
        el('span', 'tag', adminRunKindLabel(run.kind)),
        el('span', statusClass, adminRunsStatusLabel(run.status)),
      );
      info.append(title);
      const modelLine = [run.model || '—', run.version].filter(Boolean).join(' · ');
      const meta = [
        formatDateTime(run.startedAt),
        modelLine,
        run.durationMs === undefined || run.durationMs === null ? null : `${(run.durationMs / 1000).toFixed(1)}s`,
        costLabel(run.estimatedCostCny, run.actualCostCny),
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
    openModalEl(adminRunsModal);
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

  // ---------- 颜色候选与选择器 ----------

  const DEFAULT_COLOR_OPTIONS = [
    '黑色', '白色', '灰色', '米白色', '米色', '杏色', '卡其色', '棕色', '咖啡色',
    '藏青色', '深蓝色', '蓝色', '浅蓝色', '牛仔蓝', '绿色', '军绿色', '红色',
    '酒红色', '粉色', '黄色', '紫色', '橙色', '银色', '金色', '花色', '条纹',
  ];

  const colorInput = $('import-color');
  const colorCombo = $('color-combo');
  const colorPicker = $('color-picker');
  const colorPickerPanel = $('color-picker-panel');
  const colorPickerList = $('color-picker-list');
  const colorPickerEmpty = $('color-picker-empty');
  const colorPickerSearch = $('color-picker-search');
  const colorPickerToggle = $('color-picker-toggle');
  const colorPickerClose = $('color-picker-close');
  const colorPickerBackdrop = $('color-picker-backdrop');
  const colorPickerSheetQuery = window.matchMedia('(max-width: 640px), (hover: none) and (pointer: coarse)');

  let colorOptions = [];
  let colorPickerOpen = false;
  let colorPickerMode = 'desktop';
  let colorPickerEntries = [];
  let colorPickerHighlight = -1;
  let colorPickerQuery = '';
  let colorPickerReturnFocus = null;
  let colorPickerSuppressOpen = false;

  function isColorPickerOpen() {
    return colorPickerOpen;
  }

  function colorPickerUsesSheet() {
    return colorPickerSheetQuery.matches;
  }

  /** 颜色候选：内置颜色 + 全量衣柜颜色 + 已加载条目颜色 + 当前输入值，去空格去重。 */
  function colorPickerCandidates() {
    const seen = new Set();
    const list = [];
    const append = (value) => {
      const color = typeof value === 'string' ? value.trim() : '';
      if (!color || seen.has(color)) return;
      seen.add(color);
      list.push(color);
    };
    for (const value of DEFAULT_COLOR_OPTIONS) append(value);
    for (const scope of ['permanent', 'temporary']) {
      const view = wardrobeView(scope);
      for (const value of view.colors) append(value);
      for (const item of view.items) append(item?.color);
    }
    append(colorInput.value);
    return list;
  }

  function syncColorOptions() {
    colorOptions = colorPickerCandidates();
    if (colorPickerOpen) renderColorPicker();
  }

  function renderColorPicker() {
    const query = colorPickerQuery.trim();
    const lower = query.toLowerCase();
    const matches = colorOptions.filter((color) => !lower || color.toLowerCase().includes(lower));
    const entries = matches.map((value) => ({ value, custom: false }));
    if (colorPickerMode === 'sheet' && query && !matches.some((value) => value.toLowerCase() === lower)) {
      entries.unshift({ value: query, custom: true });
    }
    colorPickerEntries = entries;
    if (colorPickerHighlight >= entries.length) colorPickerHighlight = entries.length - 1;

    const current = colorInput.value.trim();
    colorPickerList.textContent = '';
    entries.forEach((entry, index) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.id = `color-picker-option-${index}`;
      option.className = entry.custom ? 'color-picker-option is-custom' : 'color-picker-option';
      option.setAttribute('role', 'option');
      option.dataset.value = entry.value;
      const selected = !entry.custom && entry.value === current;
      option.setAttribute('aria-selected', selected ? 'true' : 'false');
      option.append(el('span', 'color-picker-option-label', entry.custom ? `使用「${entry.value}」` : entry.value));
      if (selected) option.append(el('span', 'color-picker-option-check', '已选'));
      if (index === colorPickerHighlight) option.classList.add('is-highlighted');
      // 防止点候选时输入框失焦，桌面端浮层会因此跟着关闭。
      option.addEventListener('mousedown', (event) => event.preventDefault());
      option.addEventListener('click', () => selectColor(entry.value));
      colorPickerList.append(option);
    });

    const empty = entries.length === 0;
    colorPickerList.hidden = empty;
    colorPickerEmpty.hidden = !empty;
    updateColorPickerActiveDescendant();
  }

  function updateColorPickerActiveDescendant() {
    if (colorPickerMode === 'desktop' && colorPickerOpen && colorPickerHighlight >= 0 && colorPickerHighlight < colorPickerEntries.length) {
      colorInput.setAttribute('aria-activedescendant', `color-picker-option-${colorPickerHighlight}`);
    } else {
      colorInput.removeAttribute('aria-activedescendant');
    }
  }

  function setColorPickerHighlight(index) {
    const count = colorPickerEntries.length;
    colorPickerHighlight = count ? Math.max(0, Math.min(count - 1, index)) : -1;
    [...colorPickerList.children].forEach((node, i) => {
      node.classList.toggle('is-highlighted', i === colorPickerHighlight);
    });
    updateColorPickerActiveDescendant();
    const active = colorPickerList.children[colorPickerHighlight];
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
  }

  function positionColorPicker() {
    if (!colorPickerOpen) return;
    if (colorPickerMode === 'sheet') {
      const viewport = window.visualViewport;
      if (!viewport) {
        colorPickerPanel.style.bottom = '';
        colorPickerPanel.style.maxHeight = '';
        return;
      }
      // 软键盘弹起时把面板抬到键盘上方，并限制在可见区域高度内。
      const offset = Math.max(0, Math.round(window.innerHeight - (viewport.offsetTop + viewport.height)));
      colorPickerPanel.style.bottom = `${offset}px`;
      colorPickerPanel.style.maxHeight = `${Math.max(160, Math.round(viewport.height * 0.7))}px`;
      return;
    }
    const rect = colorCombo.getBoundingClientRect();
    const gap = 4;
    const margin = 8;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(rect.width, viewportWidth - margin * 2);
    colorPickerPanel.style.width = `${width}px`;
    colorPickerPanel.style.left = `${Math.max(margin, Math.min(rect.left, viewportWidth - width - margin))}px`;
    colorPickerPanel.style.bottom = '';
    colorPickerPanel.style.maxHeight = '';
    const naturalHeight = colorPickerPanel.offsetHeight;
    const below = viewportHeight - rect.bottom - gap - margin;
    const above = rect.top - gap - margin;
    const cap = Math.min(320, Math.round(viewportHeight * 0.5));
    if (below >= naturalHeight || below >= above) {
      colorPickerPanel.style.top = `${rect.bottom + gap}px`;
      colorPickerPanel.style.maxHeight = `${Math.min(cap, Math.max(120, below))}px`;
    } else {
      const height = Math.min(naturalHeight, Math.max(120, above));
      colorPickerPanel.style.top = `${Math.max(margin, rect.top - gap - height)}px`;
      colorPickerPanel.style.maxHeight = `${Math.min(cap, Math.max(120, above))}px`;
    }
  }

  function focusWithoutReopen(node) {
    if (!node || typeof node.focus !== 'function') return;
    colorPickerSuppressOpen = true;
    try {
      node.focus({ preventScroll: true });
    } finally {
      colorPickerSuppressOpen = false;
    }
  }

  function openColorPicker(options = {}) {
    if (colorPickerOpen) return;
    const sheet = colorPickerUsesSheet();
    colorPickerMode = sheet ? 'sheet' : 'desktop';
    colorPickerReturnFocus = options.returnFocus ?? document.activeElement;
    colorPickerQuery = options.query ?? '';
    colorPickerSearch.value = colorPickerQuery;
    colorPickerHighlight = -1;
    colorPickerEntries = [];
    colorOptions = colorPickerCandidates();
    colorPickerOpen = true;
    colorPicker.hidden = false;
    // 桌面端是锚定在输入框下的下拉浮层，不算模态；手机上才是需要锁背景的底部弹层。
    if (sheet) pushOverlay(colorPicker);
    colorPickerToggle.setAttribute('aria-expanded', 'true');
    if (sheet) {
      colorInput.removeAttribute('role');
      colorInput.removeAttribute('aria-expanded');
      colorInput.removeAttribute('aria-controls');
      colorInput.removeAttribute('aria-autocomplete');
      colorInput.removeAttribute('aria-activedescendant');
    } else {
      colorInput.setAttribute('role', 'combobox');
      colorInput.setAttribute('aria-expanded', 'true');
      colorInput.setAttribute('aria-controls', 'color-picker-list');
      colorInput.setAttribute('aria-autocomplete', 'list');
    }
    renderColorPicker();
    positionColorPicker();
    if (sheet) {
      // 不自动聚焦搜索框，避免软键盘立刻顶起盖住候选。
      focusWithoutReopen(colorPickerClose);
    }
  }

  function closeColorPicker(options = {}) {
    if (!colorPickerOpen) return;
    const mode = colorPickerMode;
    const returnFocus = options.focus ?? colorPickerReturnFocus;
    colorPickerOpen = false;
    colorPicker.hidden = true;
    if (mode === 'sheet') popOverlay(colorPicker);
    colorPickerToggle.setAttribute('aria-expanded', 'false');
    colorInput.removeAttribute('role');
    colorInput.removeAttribute('aria-expanded');
    colorInput.removeAttribute('aria-controls');
    colorInput.removeAttribute('aria-autocomplete');
    colorInput.removeAttribute('aria-activedescendant');
    colorPickerQuery = '';
    colorPickerHighlight = -1;
    colorPickerEntries = [];
    colorPickerList.textContent = '';
    colorPickerList.hidden = false;
    colorPickerSearch.value = '';
    colorPickerEmpty.hidden = true;
    colorPickerPanel.style.left = '';
    colorPickerPanel.style.top = '';
    colorPickerPanel.style.width = '';
    colorPickerPanel.style.bottom = '';
    colorPickerPanel.style.maxHeight = '';
    colorPickerReturnFocus = null;
    if (mode === 'sheet') colorPickerSearch.blur?.();
    if (options.restoreFocus !== false && mode === 'sheet') focusWithoutReopen(returnFocus);
  }

  function selectColor(value) {
    colorInput.value = String(value ?? '').trim().slice(0, 40);
    const wasSheet = colorPickerMode === 'sheet';
    const toggle = colorPickerToggle;
    closeColorPicker({ restoreFocus: false });
    if (wasSheet) focusWithoutReopen(toggle);
    else focusWithoutReopen(colorInput);
    colorOptions = colorPickerCandidates();
  }

  colorInput.addEventListener('focus', () => {
    if (colorPickerSuppressOpen || colorPickerOpen || colorPickerUsesSheet()) return;
    openColorPicker({ returnFocus: colorInput });
  });

  colorInput.addEventListener('click', () => {
    if (colorPickerSuppressOpen || colorPickerOpen || colorPickerUsesSheet()) return;
    openColorPicker({ returnFocus: colorInput });
  });

  colorInput.addEventListener('input', () => {
    if (colorPickerUsesSheet()) return;
    if (!colorPickerOpen) {
      openColorPicker({ returnFocus: colorInput, query: colorInput.value });
      return;
    }
    colorPickerQuery = colorInput.value;
    colorPickerHighlight = colorPickerQuery.trim() ? 0 : -1;
    renderColorPicker();
  });

  colorInput.addEventListener('keydown', (event) => {
    if (colorPickerUsesSheet()) return;
    if (!colorPickerOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        openColorPicker({ returnFocus: colorInput });
      }
      return;
    }
    const count = colorPickerEntries.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!count) return;
      if (event.key === 'ArrowDown') {
        setColorPickerHighlight(colorPickerHighlight < count - 1 ? colorPickerHighlight + 1 : 0);
      } else {
        setColorPickerHighlight(colorPickerHighlight > 0 ? colorPickerHighlight - 1 : count - 1);
      }
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (count) setColorPickerHighlight(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      if (count) setColorPickerHighlight(count - 1);
    } else if (event.key === 'Enter') {
      const entry = colorPickerEntries[colorPickerHighlight];
      if (entry) {
        event.preventDefault();
        selectColor(entry.value);
      }
    } else if (event.key === 'Tab') {
      closeColorPicker({ restoreFocus: false });
    }
  });

  colorPickerToggle.addEventListener('click', () => {
    if (colorPickerOpen) {
      closeColorPicker({ restoreFocus: false });
      return;
    }
    openColorPicker({ returnFocus: colorPickerToggle, query: '' });
    if (colorPickerMode === 'desktop') focusWithoutReopen(colorInput);
  });

  colorPickerClose.addEventListener('click', () => closeColorPicker());
  colorPickerBackdrop.addEventListener('click', () => closeColorPicker());

  colorPickerSearch.addEventListener('input', () => {
    colorPickerQuery = colorPickerSearch.value;
    colorPickerHighlight = colorPickerQuery.trim() ? 0 : -1;
    renderColorPicker();
  });

  colorPickerSearch.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    const entry = colorPickerEntries[colorPickerHighlight] ?? colorPickerEntries[0];
    if (!entry) return;
    event.preventDefault();
    selectColor(entry.value);
  });

  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!colorPickerOpen || colorPickerMode !== 'desktop') return;
      const target = event.target;
      if (target instanceof Node && (colorCombo.contains(target) || colorPickerPanel.contains(target))) return;
      closeColorPicker({ restoreFocus: false });
    },
    true,
  );

  window.addEventListener('resize', () => {
    if (!colorPickerOpen) return;
    if (colorPickerUsesSheet() !== (colorPickerMode === 'sheet')) {
      closeColorPicker({ restoreFocus: false });
      return;
    }
    positionColorPicker();
  });

  importModal.addEventListener(
    'scroll',
    () => {
      if (colorPickerOpen && colorPickerMode === 'desktop') positionColorPicker();
    },
    { passive: true },
  );

  if (window.visualViewport) {
    const reposition = () => {
      if (colorPickerOpen && colorPickerMode === 'sheet') positionColorPicker();
    };
    window.visualViewport.addEventListener('resize', reposition);
    window.visualViewport.addEventListener('scroll', reposition);
  }

  const SELECTION_STORAGE_PREFIX = 'fr.tryon.selection.v1:';

  function selectionStorageKey() {
    return `${SELECTION_STORAGE_PREFIX}${state.me?.id ?? 'local'}`;
  }

  /** 把当前组合写入本地快照，刷新后恢复；无痕模式或配额不足时静默忽略。 */
  function persistSelectionSnapshot() {
    try {
      const selectionOrder = selectionEntries()
        .filter((entry) => entry.kind === 'builtin' || entry.kind === 'wardrobe')
        .map((entry) => ({ kind: entry.kind, id: entry.id }));
      const snapshot = {
        version: 1,
        personId: state.personId ?? null,
        poseByModel: state.poseByModel,
        selectionOrder,
        wardrobeVariantChoice: Object.fromEntries(state.wardrobeVariantChoice),
        layerOverrides: Object.fromEntries(state.layerOverrides),
        outerwearWear: Object.fromEntries(state.outerwearWear),
        bagCarry: Object.fromEntries(state.bagCarry),
        scarfWear: Object.fromEntries(state.scarfWear),
        tieWear: Object.fromEntries(state.tieWear),
        fitAdjustments: Object.fromEntries(state.fitAdjustments),
        resolvedLayers: Object.fromEntries(state.resolvedLayers),
        imageSize: state.imageSizeChoice ?? null,
      };
      window.localStorage.setItem(selectionStorageKey(), JSON.stringify(snapshot));
    } catch {
      // 本地存储不可用不影响当前操作。
    }
  }

  function readSelectionSnapshot() {
    try {
      const raw = window.localStorage.getItem(selectionStorageKey());
      if (!raw) return undefined;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  /** 已选单品可能不在 bootstrap 第一页；按 id 补拉，404/失败返回 undefined。 */
  async function fetchWardrobeItem(id) {
    try {
      const response = await apiFetch(`/api/wardrobe/${encodeURIComponent(id)}`);
      if (!response.ok) return undefined;
      const data = await response.json().catch(() => ({}));
      return data.item && data.item.id === id ? data.item : undefined;
    } catch {
      return undefined;
    }
  }

  function isPlainRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  /**
   * 启动时恢复上次已选组合：模特/姿势、内置与衣柜单品、配色、层次和穿法。
   * 失效或缺失的条目静默跳过，按现有槽位/层次规则重新校验，不弹确认框。
   */
  async function restoreSelection() {
    try {
      const saved = readSelectionSnapshot();
      if (!saved) return;

      // 出图尺寸：只恢复当前配置目录里仍然有效的显式选择；否则跟随配置默认。
      const savedImageSize = saved.imageSize;
      const sizeCatalog = imageSizeCatalog();
      state.imageSizeChoice = isImageSizeInCatalog(savedImageSize, sizeCatalog) ? savedImageSize : undefined;

      // 模特与各模特选中的姿势：只恢复仍存在的模特和有效姿势。
      const savedPoses = isPlainRecord(saved.poseByModel) ? saved.poseByModel : {};
      for (const [modelId, poseId] of Object.entries(savedPoses)) {
        if (typeof poseId !== 'string') continue;
        const model = state.models.find((item) => item.id === modelId);
        if (model && model.poses.some((pose) => pose.id === poseId)) {
          state.poseByModel[modelId] = poseId;
        }
      }
      if (typeof saved.personId === 'string' && state.models.some((model) => model.id === saved.personId)) {
        state.personId = saved.personId;
      }

      const savedOrder = Array.isArray(saved.selectionOrder) ? saved.selectionOrder : [];
      const order = savedOrder
        .filter((entry) => entry && (entry.kind === 'builtin' || entry.kind === 'wardrobe') && typeof entry.id === 'string');

      // 衣柜单品不在 bootstrap 第一页时按 id 补拉进索引。
      const missingWardrobeIds = [
        ...new Set(
          order
            .filter((entry) => entry.kind === 'wardrobe' && !state.wardrobeIndex.has(entry.id))
            .map((entry) => entry.id),
        ),
      ];
      if (missingWardrobeIds.length > 0) {
        await Promise.all(
          missingWardrobeIds.map(async (id) => {
            const item = await fetchWardrobeItem(id);
            if (item) state.wardrobeIndex.set(id, item);
          }),
        );
      }

      const savedOverrides = isPlainRecord(saved.layerOverrides) ? saved.layerOverrides : {};
      const savedResolved = isPlainRecord(saved.resolvedLayers) ? saved.resolvedLayers : {};
      // 按原选择顺序重放，复用槽位冲突与上装层次编排；冲突或超限时保留先恢复的。
      for (const entry of order) {
        let category;
        let attributes;
        let key;
        if (entry.kind === 'builtin') {
          const garment = state.garments.find((item) => item.id === entry.id);
          if (!garment || state.garmentIds.has(entry.id)) continue;
          category = garment.category;
          attributes = garment.garmentAttributes;
          key = `builtin:${entry.id}`;
        } else {
          const item = state.wardrobeIndex.get(entry.id);
          if (!item || state.wardrobeIds.has(entry.id)) continue;
          category = categoryOfWardrobeItem(item);
          attributes = item.garmentAttributes;
          key = `wardrobe:${entry.id}`;
        }
        const savedFixed = savedOverrides[key];
        const savedPrev = savedResolved[key];
        const plan = planSelectionAddition(category, attributes, key, {
          ...(savedPrev === 0 || savedPrev === 1 || savedPrev === 2 ? { previous: savedPrev } : {}),
          ...(savedFixed === 0 || savedFixed === 1 || savedFixed === 2 ? { fixed: savedFixed } : {}),
        });
        if (!plan || plan.blocked || plan.victims.length > 0) continue;
        if (totalGarments() >= state.maxGarments) continue;
        if (entry.kind === 'builtin') state.garmentIds.add(entry.id);
        else state.wardrobeIds.add(entry.id);
        if (plan.placement) applyLayerPlacement(plan.placement);
        if (savedFixed === 0 || savedFixed === 1 || savedFixed === 2) state.layerOverrides.set(key, savedFixed);
        if (savedPrev === 0 || savedPrev === 1 || savedPrev === 2) state.resolvedLayers.set(key, savedPrev);
      }

      // 配色选择：仅已选衣柜条目且配色仍存在。
      const savedVariants = isPlainRecord(saved.wardrobeVariantChoice) ? saved.wardrobeVariantChoice : {};
      for (const [itemId, variantId] of Object.entries(savedVariants)) {
        if (!state.wardrobeIds.has(itemId) || typeof variantId !== 'string') continue;
        const item = wardrobeItemById(itemId);
        if (item && variantsOfItem(item).some((variant) => variant.id === variantId)) {
          state.wardrobeVariantChoice.set(itemId, variantId);
        }
      }

      // 本次搭配选项：先写入，随后 cleanupLayerState 和 render* 会清掉失效项。
      const allowedWear = new Set(OUTERWEAR_WEAR_OPTIONS.map(([value]) => value));
      const savedWear = isPlainRecord(saved.outerwearWear) ? saved.outerwearWear : {};
      for (const [key, style] of Object.entries(savedWear)) {
        if (typeof style === 'string' && allowedWear.has(style)) state.outerwearWear.set(key, style);
      }
      const allowedCarry = new Set(BAG_CARRY_OPTIONS.map(([value]) => value).filter(Boolean));
      const savedCarry = isPlainRecord(saved.bagCarry) ? saved.bagCarry : {};
      for (const [key, style] of Object.entries(savedCarry)) {
        if (typeof style === 'string' && allowedCarry.has(style)) state.bagCarry.set(key, style);
      }
      const allowedScarfWear = new Set(SCARF_WEAR_OPTIONS.map(([value]) => value));
      const savedScarfWear = isPlainRecord(saved.scarfWear) ? saved.scarfWear : {};
      for (const [key, style] of Object.entries(savedScarfWear)) {
        if (typeof style === 'string' && allowedScarfWear.has(style)) state.scarfWear.set(key, style);
      }
      const allowedTieWear = new Set(TIE_WEAR_OPTIONS.map(([value]) => value));
      const savedTieWear = isPlainRecord(saved.tieWear) ? saved.tieWear : {};
      for (const [key, style] of Object.entries(savedTieWear)) {
        if (typeof style === 'string' && allowedTieWear.has(style)) state.tieWear.set(key, style);
      }
      const savedFitAdjustments = isPlainRecord(saved.fitAdjustments) ? saved.fitAdjustments : {};
      for (const [key, raw] of Object.entries(savedFitAdjustments)) {
        if (!isPlainRecord(raw)) continue;
        const adjustment = {};
        if (Number.isInteger(raw.fit) && raw.fit !== 0 && Math.abs(raw.fit) <= 2) adjustment.fit = raw.fit;
        if (Number.isInteger(raw.length) && raw.length !== 0 && Math.abs(raw.length) <= 1) adjustment.length = raw.length;
        if (Number.isInteger(raw.sleeve) && raw.sleeve !== 0 && Math.abs(raw.sleeve) <= 1) adjustment.sleeve = raw.sleeve;
        if (Object.keys(adjustment).length > 0) state.fitAdjustments.set(key, adjustment);
      }

      cleanupLayerState();
      const upper = selectedUpperEntries();
      if (upper.length > 0) {
        applyLayerPlacement(layerPlanner.solve(buildUpperPlannerItems(upper)) ?? {});
      }
    } catch {
      // 快照损坏或恢复失败时按空选择启动。
    }
  }

  let booting = false;

  function showBootError(message) {
    const banner = $('boot-error');
    const text = $('boot-error-text');
    if (text) text.textContent = message;
    if (banner) banner.hidden = false;
    const modelLine = $('model-line');
    if (modelLine) modelLine.textContent = '读取配置失败';
  }

  function clearBootError() {
    const banner = $('boot-error');
    if (banner) banner.hidden = true;
  }

  // ---------- 使用指引：首次进入每个一级视图时弹一次 + 标题旁「? 怎么用」 ----------

  /** 指引文案与页面按钮文字一一对应；改按钮名时同步改这里。 */
  const GUIDE_CONTENT = {
    tryon: {
      title: '怎么用「试衣」',
      intro: '选好模特和衣服，三步就能看到上身效果。',
      steps: [
        { title: '选模特', body: '点「+ 导入模特」上传一张真人全身照或建模图（精灵图、三视图只要看清头部和上半身）。选中模特后，可在下方点缩略图换姿势，也可以生成新姿势、优化面部细节。' },
        { title: '选衣服', body: '在 02「选择衣服」里从「内置样图」「我的衣柜」「临时衣柜」里挑选，也可以点「临时上传衣服图」临时试一件（不存入衣柜）。可选件数以页面提示为准。' },
        { title: '调整搭配', body: '在 03 查看已选组合；需要时展开「搭配选项」，设置本次的配色 / 图案、穿着层次、外套穿法、包包携带方式等。点「清空」可以重选。' },
        { title: '开始试衣', body: '点「开始试衣」，通常 30–90 秒完成，最长约 7 分钟。生成期间可以切换到其他页面，任务会在后台继续。' },
        { title: '看结果', body: '成功后右侧「试衣结果」可「下载原图」，或点「一套多拍」生成 OOTD 画册与动态图；结果同时收进「作品」，保留最近 3 个月。' },
      ],
    },
    wardrobe: {
      title: '怎么用「衣柜」',
      intro: '把衣服收进来、管起来，再拿去试衣。',
      steps: [
        { title: '导入衣服', body: '点「导入衣服」，选好品类并上传正面图（必填，背面图和细节图可选）。同一款的不同颜色或图案可点「+ 添加配色 / 图案」加为多个配色，保存后进入「我的衣柜」。' },
        { title: '从照片导入', body: '点「从照片导入」上传穿搭照或单件衣服照，识别出的单品会逐件列出，由你确认后再加入衣柜；识别结果出来后也可以直接点「换一张」重新选照片。' },
        { title: '查找与整理', body: '用搜索框找品牌、型号、颜色或备注，用分类标签筛选；卡片上可以查看详情、编辑或删除；「批量管理」可以一次勾选多件删除。' },
        { title: '临时衣柜', body: '临时衣柜的衣服保留 7 天，到期自动清理；在衣服详情里点「存到我的衣柜」可提前转为永久。买前试搭加入的候选衣服也会先放在这里。' },
        { title: '拿去试衣', body: '切到「试衣」页，在 02「选择衣服」里点「我的衣柜」或「临时衣柜」挑选，再点「开始试衣」。' },
      ],
    },
    works: {
      title: '怎么用「作品」',
      intro: '这里收着你试过的每一套，也提醒你及时把喜欢的图带走。',
      steps: [
        { title: '自动收集', body: '每次试衣和买前试搭的结果都会留在这里，只保留最近 3 个月；想留的图请及时「下载原图」。' },
        { title: '筛选查找', body: '可按模特名搜索、按日期范围筛选，或用状态标签筛选；点「清除筛选」恢复全部。' },
        { title: '放大与再创作', body: '点图片可放大查看；卡片上可以下载原图，也可以对成功的结果点「一套多拍」生成 OOTD 画册和动态画册。' },
        { title: '整理记录', body: '点「批量管理」勾选多条后删除，也可以单条删除。删除会连带结果文件和多拍画册一起清理，无法恢复。' },
      ],
    },
    prebuy: {
      title: '怎么用「买前试搭」',
      intro: '先试后买：用一件还没买的衣服（或模特图里的一件），配出 1 套再上身看效果。',
      steps: [
        { title: '选候选衣', body: '点「选择衣服图或模特图」上传照片，再点「开始识别」。单件衣服会直接识别；模特图里穿着的多件单品都会识别出来，但只能选 1 件作为本次候选，其它结果不会加入衣柜。选中的候选会自动填好品类、颜色和图案，也可以手动修改。' },
        { title: '选模特和姿势', body: '选好「试衣模特」和「姿势」。如果提示这个模特还没有姿势，先去「试衣」页生成。' },
        { title: '生成搭配建议', body: '点「生成 1 套搭配建议」，系统只从「我的衣柜」（不含临时衣柜）里配 1 套方案。选男模特时会自动跳过裙装、高跟鞋、丝袜、发饰等女款单品，候选衣服本身不受影响；自定义模特的性别在导入时按照片自动识别，也可在模特卡片上修改。开始试衣前，不满意可以重新生成。' },
        { title: '开始试衣', body: '点「开始试衣」生成试穿图，切换页面不会中断，回来继续看。也可以随时点「仅试穿候选」，只试候选这一件。开始正式试衣后不能再切换候选。' },
        { title: '保存与换一件', body: '候选衣服默认只用于本次试搭；想之后在「试衣」里继续用，点「加入临时衣柜」保留 7 天。其它识别出的单品不会自动保存。想换一件点「换一件」，结果可在「作品」查看和下载。' },
      ],
    },
  };

  const GUIDE_STORAGE_PREFIX = 'fr.guide.v1:';

  function guideStorageKey() {
    return `${GUIDE_STORAGE_PREFIX}${state.me?.id ?? 'local'}`;
  }

  function emptyGuideState() {
    return { version: 1, seen: {}, neverAsk: false };
  }

  /** 解析本地记录；坏数据一律按“未看过”处理，不抛错。 */
  function parseGuideState(raw) {
    if (!raw) return emptyGuideState();
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return emptyGuideState();
      const seen = {};
      if (parsed.seen && typeof parsed.seen === 'object') {
        for (const view of Object.keys(GUIDE_CONTENT)) {
          if (parsed.seen[view] === true) seen[view] = true;
        }
      }
      return { version: 1, seen, neverAsk: parsed.neverAsk === true };
    } catch {
      return emptyGuideState();
    }
  }

  /** 内存副本按 storage key 缓存：localStorage 不可用时本会话仍不重复弹。 */
  let guideStateCache = null;

  function readGuideState() {
    const key = guideStorageKey();
    if (guideStateCache && guideStateCache.key === key) return guideStateCache.state;
    let raw = null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      raw = null;
    }
    const parsed = parseGuideState(raw);
    guideStateCache = { key, state: parsed };
    return parsed;
  }

  function writeGuideState(next) {
    guideStateCache = { key: guideStorageKey(), state: next };
    try {
      window.localStorage.setItem(guideStateCache.key, JSON.stringify(next));
    } catch {
      // 无痕模式或配额不足：静默忽略，本会话内仍然生效。
    }
  }

  function markGuideSeen(view) {
    const current = readGuideState();
    if (current.seen[view] === true) return;
    writeGuideState({ ...current, seen: { ...current.seen, [view]: true } });
  }

  function suppressAllGuides() {
    const current = readGuideState();
    if (current.neverAsk) return;
    writeGuideState({ ...current, neverAsk: true });
  }

  function shouldAutoShowGuide(guideState, view) {
    return !guideState.neverAsk && guideState.seen[view] !== true;
  }

  const guideModal = $('guide-modal');
  const guideTitle = $('guide-title');
  const guideIntro = $('guide-intro');
  const guideSteps = $('guide-steps');
  const guideNever = $('guide-never');

  function guideTriggerFor(view) {
    return document.querySelector(`[data-guide="${view}"]`);
  }

  function renderGuide(view) {
    const content = GUIDE_CONTENT[view];
    if (!content || !guideTitle || !guideIntro || !guideSteps) return;
    guideTitle.textContent = content.title;
    guideIntro.textContent = content.intro;
    guideSteps.replaceChildren();
    content.steps.forEach((step, index) => {
      const item = el('li', 'guide-step');
      const number = el('span', 'step-no', String(index + 1).padStart(2, '0'));
      number.setAttribute('aria-hidden', 'true');
      const body = el('div', 'guide-step-body-wrap');
      body.append(el('h3', 'guide-step-title', step.title), el('p', 'guide-step-body', step.body));
      item.append(number, body);
      guideSteps.append(item);
    });
  }

  function openGuide(view, trigger) {
    if (!guideModal || !GUIDE_CONTENT[view] || !guideModal.hidden) return;
    renderGuide(view);
    openModalEl(guideModal);
    // 关闭后焦点回到触发按钮；首次自动弹出没有真实触发元素时也回到标题旁的按钮。
    const fallback = trigger ?? guideTriggerFor(view);
    if (fallback) modalReturnFocus.set(guideModal, fallback);
    markGuideSeen(view);
  }

  function maybeAutoShowGuide(view) {
    if (!appReady || !GUIDE_CONTENT[view]) return;
    if (isAnyOverlayOpen()) return;
    if (document.body.classList.contains('auth-locked')) return;
    const bootError = $('boot-error');
    if (bootError && !bootError.hidden) return;
    if (!shouldAutoShowGuide(readGuideState(), view)) return;
    openGuide(view);
  }

  for (const button of document.querySelectorAll('[data-guide]')) {
    button.addEventListener('click', () => {
      openGuide(button.dataset.guide, button);
    });
  }
  if (guideNever) {
    guideNever.addEventListener('click', () => {
      suppressAllGuides();
      closeModalEl(guideModal);
    });
  }

// ---------- 桌宠：个人令牌、动作表生成与皮肤下载 ----------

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
    if (activeView !== 'pet') return;
    if (!petState.skins.some((skin) => skin.status === 'running')) return;
    petPollTimer = window.setTimeout(async () => {
      petPollTimer = 0;
      if (activeView !== 'pet') return;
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
    setFormError('pet-error', '');
    $('pet-generate-status').textContent = '';
    syncPetGenerateButton();
    void loadPetTokens();
    void loadPetShots();
    void loadPetSkins();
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

  // ---------- 视图路由：试衣 / 衣柜 / 作品 / 买前试搭 / 桌宠 ----------

  const VIEWS = ['tryon', 'wardrobe', 'works', 'prebuy', 'pet'];
  const VIEW_DEFAULT = 'tryon';
  const viewSections = new Map(VIEWS.map((view) => [view, $(`view-${view}`)]));
  const viewNavItems = new Map(VIEWS.map((view) => [view, $(`nav-${view}`)]));
  /** 当前显示的视图；undefined 表示还没初始化路由。 */
  let activeView;
  /** bootstrap 成功后才允许视图进入时拉数据（买前试搭恢复、衣柜刷新）。 */
  let appReady = false;
  /** 在别的视图里跑完试衣后，给「试衣」导航加个新结果标记。 */
  let tryonNews = false;
  const savedViewScroll = new Map();

  function readViewFromHash(hash) {
    const raw = String(hash || '').replace(/^#\/?/, '');
    const view = raw.split(/[/?]/)[0];
    return VIEWS.includes(view) ? view : undefined;
  }

  function replaceHashForView(view) {
    const target = `#/${view}`;
    if (window.location.hash !== target) history.replaceState(null, '', target);
  }

  function markTryonNews() {
    if (tryonNews) return;
    tryonNews = true;
    const nav = viewNavItems.get('tryon');
    if (nav) nav.classList.add('has-news');
  }

  function clearTryonNews() {
    if (!tryonNews) return;
    tryonNews = false;
    const nav = viewNavItems.get('tryon');
    if (nav) nav.classList.remove('has-news');
  }

  function syncViewNav() {
    for (const view of VIEWS) {
      const nav = viewNavItems.get(view);
      if (!nav) continue;
      const active = view === activeView;
      nav.classList.toggle('active', active);
      if (active) nav.setAttribute('aria-current', 'page');
      else nav.removeAttribute('aria-current');
    }
  }

  /** 进入视图时补齐“只在可见时才成立”的工作：重新测量、按需刷新数据、恢复轮询。 */
  function enterView(view, options = {}) {
    const { initial = false } = options;
    if (view === 'tryon') {
      clearTryonNews();
      // 隐藏时量出的组合条宽度为 0，切回来重新量一次才能正确显示「+N / 展开全部」。
      scheduleComboOverflowMeasure();
      return;
    }
    if (view === 'wardrobe') {
      clearTimeout(wardrobeSearchTimer);
      syncWardrobeScopeUI();
      if (appReady && !initial) {
        // 进入衣柜时同步一次：7 天到期、买前试搭加入的临时衣服都能看到。
        const current = wardrobeView(state.wardrobeScope);
        current.loading = true;
        renderWardrobe();
        void loadWardrobe(true);
      }
      return;
    }
    if (view === 'works') {
      if (state.historyStale) {
        state.historyStale = false;
        void refreshHistory();
      }
      return;
    }
    if (view === 'prebuy') {
      if (appReady) void openPrebuyView();
      return;
    }
    if (view === 'pet') {
      if (appReady) enterPetView();
    }
  }

  function activateView(view, options = {}) {
    const { initial = false, focus = true } = options;
    const next = VIEWS.includes(view) ? view : VIEW_DEFAULT;
    const previous = activeView;
    if (previous === next) return;
    const overlayOpen = isAnyOverlayOpen();
    if (previous && !overlayOpen) savedViewScroll.set(previous, window.scrollY);
    if (previous === 'tryon') closeComboPopovers();
    if (previous === 'pet') stopPetViewWork();
    if (previous === 'wardrobe' && state.batchMode) {
      state.batchMode = false;
      state.batchIds.clear();
      renderBatchBar();
      renderWardrobe();
    }
    for (const [name, section] of viewSections) {
      if (section) section.hidden = name !== next;
    }
    activeView = next;
    syncViewNav();
    if (focus && !overlayOpen) {
      const section = viewSections.get(next);
      if (section && typeof section.focus === 'function') section.focus({ preventScroll: true });
    }
    if (!overlayOpen) {
      const top = savedViewScroll.get(next) ?? 0;
      if (window.scrollY !== top) window.scrollTo(0, top);
    }
    enterView(next, { initial });
    maybeAutoShowGuide(next);
  }

  function initViewRouter() {
    const initial = readViewFromHash(window.location.hash) ?? VIEW_DEFAULT;
    replaceHashForView(initial);
    activateView(initial, { focus: false, initial: true });
    window.addEventListener('hashchange', () => {
      const view = readViewFromHash(window.location.hash);
      if (!view) {
        replaceHashForView(VIEW_DEFAULT);
        activateView(VIEW_DEFAULT);
        return;
      }
      activateView(view);
    });
    for (const nav of viewNavItems.values()) {
      if (!nav) continue;
      nav.addEventListener('click', () => {
        const view = nav.dataset.view;
        if (view !== activeView) return;
        // 再点一次当前导航项：回到本页顶部。
        savedViewScroll.set(view, 0);
        window.scrollTo(0, 0);
      });
    }
  }

  async function boot() {
    if (booting) return;
    booting = true;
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
      state.attributeFieldsByCategory = data.catalog.attributeFieldsByCategory ?? {};
      state.sockLayering = data.catalog.sockLayering ?? { lengths: [], defaultLengths: {} };
      state.accessoryCategories = new Set(
        state.taxonomy
          .filter((group) => group.accessory)
          .flatMap((group) => group.subcategories.map((sub) => sub.category)),
      );
      state.maxGarments = data.catalog.maxGarments ?? 3;
      const wardrobePayload = data.wardrobe ?? {};
      const wardrobeItems = Array.isArray(wardrobePayload) ? wardrobePayload : (wardrobePayload.items ?? []);
      const permanentView = emptyWardrobeView();
      permanentView.items = wardrobeItems;
      permanentView.total = Number(wardrobePayload.total) || wardrobeItems.length;
      permanentView.matched = Number(wardrobePayload.matched) || wardrobeItems.length;
      permanentView.hasMore = Boolean(wardrobePayload.hasMore);
      permanentView.colors = Array.isArray(wardrobePayload.colors) ? wardrobePayload.colors : [];
      state.wardrobeViews = { permanent: permanentView, temporary: emptyWardrobeView() };
      state.wardrobeScope = 'permanent';
      state.wardrobeIndex = new Map(wardrobeItems.map((item) => [item.id, item]));
      const counts = wardrobePayload.counts ?? {};
      state.wardrobeCounts = {
        permanent: Number.isFinite(Number(counts.permanent)) ? Math.max(0, Number(counts.permanent)) : permanentView.total,
        temporary: Number.isFinite(Number(counts.temporary)) ? Math.max(0, Number(counts.temporary)) : 0,
      };
      state.relay = data.relay;
      state.vision = data.vision && typeof data.vision === 'object'
        ? { available: Boolean(data.vision.available), model: data.vision.model || undefined }
        : { available: false };
      state.shapeCheck = data.shapeCheck && typeof data.shapeCheck === 'object'
        ? { available: Boolean(data.shapeCheck.available) }
        : { available: false };
      state.budget = data.budget;
      applyPoseJobs(data.poseJobs ?? []);
      applyPhotoImportJob(data.photoImport ?? null);
      if (data.me) state.me = data.me;
      applyHostedVisibility();
      hideAuthGate();
      await restoreSelection();

      syncColorOptions();
      fillSubcategorySelect($('upload-subcategory'), { placeholder: '请选择衣服品类' });
      fillImportGroups();
      clearBootError();
      clearError();
      renderHeader();
      renderModels();
      renderPoses();
      renderGarments();
      renderWardrobeFilters();
      renderWardrobe();
      renderUpload();
      renderProductImport();
      renderCombo();
      state.history = Array.isArray(data.history) ? data.history : [];
      state.historyHasMore = Boolean(data.historyHasMore);
      state.historyCounts = normalizeHistoryCounts(data.historyCounts);
      renderHistory();
      syncHistoryToolbar();
      updateStart();
      ensurePosePolling();
      // 后台试衣任务：进行中的恢复进度并继续轮询，刚完成的直接显示结果。
      resultViewSeq += 1;
      applyTryonJobs(Array.isArray(data.tryonJobs) ? data.tryonJobs : []);
      const latestJob = latestTryonJob();
      if (latestJob && latestJob.status !== 'running') {
        finishTryonJob(latestJob, { refresh: false, restored: true });
      }
      // 没有最新任务的成功图（无任务、任务失败或仍在运行）时，用历史里最近一张成功图占位。
      if (!hasDisplayableResult(latestJob)) void restoreLatestResult();
      ensureTryonPolling();
      appReady = true;
      enterView(activeView, { initial: true });
      maybeAutoShowGuide(activeView);
    } catch (error) {
      // 右栏底部的 #error 在手机上要滚很远才看得到，启动失败改用顶部横幅 + 重试。
      showBootError(`读取配置失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      booting = false;
    }
  }

  const bootRetry = $('boot-retry');
  if (bootRetry) {
    bootRetry.addEventListener('click', () => {
      clearBootError();
      void boot();
    });
  }

  initViewRouter();
  boot();
})();
