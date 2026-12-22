import {
  GARMENT_TAXONOMY,
  categoryOfSubcategory,
  describeGarmentDetail,
  findSubcategory,
  wardrobeDisplayName,
  type GarmentCategory,
} from '../../../src/core/catalog.ts';
import { POSE_PRESETS, findPosePreset } from '../../../src/core/presets.ts';
import { POSE_ASPECT_RATIO, POSE_RESOLUTION, buildPosePrompt } from '../../../src/core/pose-prompt.ts';
import {
  RELAY_DEFAULT_BASE_URL,
  RELAY_DEFAULT_MODEL,
  RELAY_DEFAULT_UNIT_COST_CNY,
  RELAY_MAX_GARMENTS,
  buildRelayParamsSpec,
  buildTryonPrompt,
  extractRelayTaskId,
  isAllowedResultUrl,
  parseRelayStatus,
  resolveRelayVersion,
  shouldRetryRelayPoll,
  type RelayGarmentSpec,
} from '../../../src/core/relay.ts';
import {
  normalizeRelayBaseUrl,
  normalizeRelayModel,
  validateRelayApiKey,
} from '../../../src/core/relay-config.ts';
import type { FileStore } from '../ports/files.ts';
import type { ImageProcessor, NormalizedImage } from '../ports/images.ts';
import type { RelayImageRef, RelaySettingsPatch, RelaySettingsValues, RelayTransport } from '../ports/relay.ts';
import type {
  AttemptRecord,
  BootstrapView,
  BudgetView,
  HistoryItemView,
  ModelStyle,
  ModelView,
  PoseView,
  RelayAttemptInput,
  RelayView,
  StoredModel,
  StoredPose,
  StoredSettings,
  StoredWardrobeItem,
  TryonInput,
  WardrobeSlot,
  WardrobeView,
} from '../types.ts';
import {
  AppError,
  errorMessage,
  newId,
  nowIso,
} from '../util.ts';

const MODELS_FILE = 'models.json';
const WARDROBE_FILE = 'wardrobe.json';
const SETTINGS_FILE = 'settings.json';
const ATTEMPTS_DIR = 'attempts';
const RESULTS_DIR = 'media/results';
const UPLOADS_DIR = 'media/uploads';
const WARDROBE_DIR = 'media/wardrobe';
const MODELS_DIR = 'media/models';

const BUILTIN_MODELS = [
  { id: 'modelFemale', name: '女模特', filePrefix: 'female' },
  { id: 'modelMale', name: '男模特', filePrefix: 'male' },
] as const;

const BUILTIN_POSE_PRESETS = ['relaxed-front', 'side-45', 'walking', 'hand-hip', 'weight-shift'];
const BUILTIN_GARMENTS = [
  { id: 'topTee', file: 'top-tee.jpg', name: '白色 T 恤', note: '上装 · T恤', category: 'tops', subcategory: 'tshirt' },
  { id: 'bottomJeans', file: 'bottom-jeans.jpg', name: '牛仔裤', note: '下装 · 牛仔裤', category: 'bottoms', subcategory: 'jeans' },
  { id: 'dress', file: 'dress.jpg', name: '藏青连衣裙', note: '连衣裙', category: 'dresses', subcategory: 'dress' },
  { id: 'outfitTopBottomShoes', file: 'outfit-top-bottom-shoes.jpg', name: '整套搭配', note: '上装 + 下装 + 鞋', category: 'tops_and_bottoms' },
] as const;

const MAX_GARMENTS = RELAY_MAX_GARMENTS;
const MAX_TEXT = 200;
const MAX_NOTES = 1000;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_POLL_TIMEOUT_MS = 300_000;
const SUBMIT_TIMEOUT_MS = 90_000;
const STATUS_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export interface ServiceOptions {
  unitCostCny?: number;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  now?: () => number;
  onAttemptsChanged?: () => void;
}

export class FittingRoomService {
  private activeJobs = new Map<string, Promise<AttemptRecord>>();
  private orphansCleaned = false;
  private readonly unitCostCny: number;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly now: () => number;
  private onAttemptsChanged?: () => void;

  constructor(
    private readonly files: FileStore,
    private readonly relay: RelayTransport,
    private readonly images: ImageProcessor,
    options: ServiceOptions = {},
  ) {
    this.unitCostCny = options.unitCostCny ?? RELAY_DEFAULT_UNIT_COST_CNY;
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.onAttemptsChanged = options.onAttemptsChanged;
  }

  setAttemptsChangedListener(listener: (() => void) | undefined): void {
    this.onAttemptsChanged = listener;
  }

  // ---------- 读取与保存 ----------

  private async readJson<T>(path: string, fallback: T): Promise<T> {
    const text = await this.files.readText(path);
    if (!text) return fallback;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new AppError(`本机数据 ${path} 已损坏，无法读取`, 500);
    }
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    await this.files.writeText(path, `${JSON.stringify(value, null, 2)}\n`);
  }

  private async loadCustomModels(): Promise<StoredModel[]> {
    const parsed = await this.readJson<unknown>(MODELS_FILE, []);
    return Array.isArray(parsed) ? parsed.filter(isStoredModel) : [];
  }

  private async saveCustomModels(models: StoredModel[]): Promise<void> {
    await this.writeJson(MODELS_FILE, models.filter((model) => !model.builtin));
  }

  private builtinModels(): StoredModel[] {
    return BUILTIN_MODELS.map((def) => {
      const poses: StoredPose[] = [
        {
          id: 'front',
          presetId: 'front',
          label: '正面站姿',
          file: `fixtures/models/${def.filePrefix}-front.jpg`,
          source: true,
          generated: false,
        },
        ...BUILTIN_POSE_PRESETS.map((presetId) => ({
          id: presetId,
          presetId,
          label: findPosePreset(presetId)?.name ?? presetId,
          file: `fixtures/models/${def.filePrefix}-${presetId}.jpg`,
          source: false,
          generated: false,
        })),
      ];
      return {
        id: def.id,
        name: def.name,
        builtin: true,
        style: 'studio',
        referenceFile: `fixtures/models/${def.filePrefix}-front.jpg`,
        sourcePoseId: 'front',
        preservePrompt: '',
        poses,
      };
    });
  }

  private async allModels(): Promise<StoredModel[]> {
    return [...this.builtinModels(), ...(await this.loadCustomModels())];
  }

  private async loadWardrobe(): Promise<StoredWardrobeItem[]> {
    const parsed = await this.readJson<unknown>(WARDROBE_FILE, []);
    return Array.isArray(parsed) ? parsed.filter(isStoredWardrobe) : [];
  }

  private async saveWardrobe(items: StoredWardrobeItem[]): Promise<void> {
    await this.writeJson(WARDROBE_FILE, items);
  }

  private async loadSettings(): Promise<StoredSettings> {
    const parsed = await this.readJson<unknown>(SETTINGS_FILE, {});
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const raw = parsed as Record<string, unknown>;
    const out: StoredSettings = {};
    if (typeof raw.baseUrl === 'string' && raw.baseUrl) out.baseUrl = raw.baseUrl;
    if (typeof raw.model === 'string' && raw.model) out.model = raw.model;
    if (raw.version === 'flare' || raw.version === 'sunburst') out.version = raw.version;
    return out;
  }

  private async effectiveRelay(): Promise<{ baseUrl: string; model: string; version: 'flare' | 'sunburst'; settings: StoredSettings }> {
    const settings = await this.loadSettings();
    const model = settings.model ?? RELAY_DEFAULT_MODEL;
    return {
      baseUrl: settings.baseUrl ?? RELAY_DEFAULT_BASE_URL,
      model,
      version: resolveRelayVersion(settings.version, model),
      settings,
    };
  }

  async relayView(): Promise<RelayView> {
    const relay = await this.effectiveRelay();
    const key = await this.relay.keyStatus();
    return {
      model: relay.model,
      version: relay.version,
      baseUrl: relay.baseUrl,
      keyConfigured: key.keyConfigured,
      keyHint: key.keyHint,
      unitCostCny: this.unitCostCny,
      overrideActive: Object.keys(relay.settings).length > 0,
      versionOverride: Boolean(relay.settings.version),
    };
  }

  // ---------- 展示对象 ----------

  private poseMediaUrl(pose: StoredPose): string {
    return pose.file.startsWith('fixtures/')
      ? `./${pose.file}`
      : this.files.displayUrl(pose.file);
  }

  private poseView(pose: StoredPose): PoseView {
    return {
      id: pose.id,
      presetId: pose.presetId,
      label: pose.label,
      source: pose.source,
      generated: pose.generated,
      createdAt: pose.createdAt,
      mediaUrl: this.poseMediaUrl(pose),
    };
  }

  private modelView(model: StoredModel): ModelView {
    return {
      id: model.id,
      name: model.name,
      builtin: model.builtin,
      style: model.style,
      sourcePoseId: model.sourcePoseId,
      preservePrompt: model.preservePrompt,
      createdAt: model.createdAt,
      poses: model.poses.map((pose) => this.poseView(pose)),
    };
  }

  private wardrobeView(item: StoredWardrobeItem): WardrobeView {
    const images: Record<string, string> = {};
    for (const [slot, path] of Object.entries(item.images)) {
      if (path) images[slot] = this.files.displayUrl(path);
    }
    return {
      id: item.id,
      category: item.category,
      subcategory: item.subcategory,
      subcategoryName: findSubcategory(item.subcategory)?.name,
      brand: item.brand,
      model: item.model,
      color: item.color,
      link: item.link,
      notes: item.notes,
      name: wardrobeDisplayName(item),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      images,
    };
  }

  private historyView(record: AttemptRecord): HistoryItemView {
    const terminal = record.status === 'succeeded' || record.status === 'failed' || record.status === 'unknown';
    const viewStatus: HistoryItemView['status'] = record.status === 'succeeded'
      ? 'succeeded'
      : record.status === 'unknown' || !terminal
        ? 'unknown'
        : 'failed';
    const running = !terminal;
    return {
      runId: record.id,
      caseId: record.title,
      provider: 'relay',
      mode: record.mode,
      status: viewStatus,
      durationMs: running ? Math.max(0, this.now() - record.startedAtMs) : record.durationMs,
      estimatedCostCny: record.estimateCny,
      startedAt: record.createdAt,
      resultUrl: record.resultFile ? this.files.displayUrl(record.resultFile) : undefined,
      downloadUrl: record.resultFile ? this.files.displayUrl(record.resultFile) : undefined,
      error: running ? '正在查询结果…' : record.error,
      notes: record.notes,
      kind: record.kind,
    };
  }

  private budget(attempts: AttemptRecord[]): BudgetView {
    const reservedCny = attempts.reduce((sum, item) => sum + (item.costRecorded ? item.estimateCny : 0), 0);
    return { reservedCny: Math.round(reservedCny * 1000) / 1000 };
  }

  private async loadAttempts(): Promise<AttemptRecord[]> {
    const files = await this.files.list(ATTEMPTS_DIR);
    const out: AttemptRecord[] = [];
    for (const file of files.filter((path) => path.endsWith('.json'))) {
      const text = await this.files.readText(file);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as AttemptRecord;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.status === 'string') out.push(parsed);
      } catch {
        // 单条损坏不拖垮整个历史列表。
      }
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  private async saveAttempt(record: AttemptRecord): Promise<void> {
    await this.writeJson(`${ATTEMPTS_DIR}/${record.id}.json`, record);
    this.onAttemptsChanged?.();
  }

  // ---------- bootstrap ----------

  /**
   * 启动时清掉没有记录引用的图片和上次上传残留。
   * 只跑一次；未结束任务可能正在写入的结果文件按任务 id 保留。
   */
  private async cleanupOrphans(): Promise<void> {
    if (this.orphansCleaned) return;
    this.orphansCleaned = true;
    try {
      const [attempts, models, wardrobe] = await Promise.all([
        this.loadAttempts(),
        this.loadCustomModels(),
        this.loadWardrobe(),
      ]);
      const keep = new Set<string>();
      const activeStems = new Set<string>();
      for (const attempt of attempts) {
        if (attempt.resultFile) keep.add(attempt.resultFile);
        if (attempt.status !== 'succeeded' && attempt.status !== 'failed' && attempt.status !== 'unknown') {
          activeStems.add(attempt.id);
        }
      }
      for (const model of models) {
        keep.add(model.referenceFile);
        for (const pose of model.poses) keep.add(pose.file);
      }
      for (const item of wardrobe) {
        for (const path of Object.values(item.images)) if (path) keep.add(path);
      }
      for (const path of await this.files.list(UPLOADS_DIR)) {
        await this.files.deleteFile(path).catch(() => undefined);
      }
      for (const dir of [RESULTS_DIR, MODELS_DIR, WARDROBE_DIR]) {
        for (const path of await this.files.list(dir)) {
          if (keep.has(path)) continue;
          if (dir === RESULTS_DIR) {
            const name = path.slice(path.lastIndexOf('/') + 1);
            const stem = name.split('.')[0] ?? '';
            if (activeStems.has(stem)) continue;
          }
          await this.files.deleteFile(path).catch(() => undefined);
        }
      }
    } catch {
      // 清理失败不影响启动和已有数据。
    }
  }

  async bootstrap(): Promise<BootstrapView> {
    await this.cleanupOrphans();
    const [models, wardrobe, relay] = await Promise.all([
      this.allModels(),
      this.loadWardrobe(),
      this.relayView(),
    ]);
    const attempts = await this.loadAttempts();
    return {
      catalog: {
        models: models.map((model) => this.modelView(model)),
        presets: POSE_PRESETS,
        persons: BUILTIN_MODELS.map((model) => ({
          id: model.id,
          name: model.name,
          note: '固定全身正面',
          mediaUrl: `./fixtures/models/${model.filePrefix}-front.jpg`,
        })),
        garments: BUILTIN_GARMENTS.map((garment) => ({
          id: garment.id,
          name: garment.name,
          note: garment.note,
          category: garment.category,
          subcategory: 'subcategory' in garment ? garment.subcategory : undefined,
          mediaUrl: `./fixtures/garments/${garment.file}`,
        })),
        taxonomy: GARMENT_TAXONOMY,
        maxGarments: MAX_GARMENTS,
        assetReady: Object.fromEntries([...BUILTIN_MODELS, ...BUILTIN_GARMENTS].map((item) => [item.id, true])),
      },
      wardrobe: wardrobe.map((item) => this.wardrobeView(item)),
      relay,
      budget: this.budget(attempts),
      history: attempts.slice(0, 60).map((record) => this.historyView(record)),
    };
  }

  async historyAndBudget(): Promise<{ history: HistoryItemView[]; budget: BudgetView }> {
    const attempts = await this.loadAttempts();
    return { history: attempts.slice(0, 60).map((record) => this.historyView(record)), budget: this.budget(attempts) };
  }

  // ---------- 中转设置 ----------

  async saveRelaySettings(patch: RelaySettingsPatch): Promise<{ relay: RelayView; budget: BudgetView }> {
    const settings = await this.loadSettings();
    if (patch.clearApiKey) {
      await this.relay.clearKey();
    } else if (patch.apiKey !== undefined && patch.apiKey.trim()) {
      let key: string;
      try {
        key = validateRelayApiKey(patch.apiKey);
      } catch (error) {
        throw new AppError(errorMessage(error));
      }
      await this.relay.setKey(key);
    }

    if (patch.baseUrl !== undefined) {
      if (patch.baseUrl.trim()) {
        try {
          settings.baseUrl = normalizeRelayBaseUrl(patch.baseUrl, { httpsOnly: true });
        } catch (error) {
          throw new AppError(errorMessage(error));
        }
      } else {
        delete settings.baseUrl;
      }
    }
    if (patch.model !== undefined) {
      if (patch.model.trim()) {
        try {
          settings.model = normalizeRelayModel(patch.model);
        } catch (error) {
          throw new AppError(errorMessage(error));
        }
      } else {
        delete settings.model;
      }
    }
    if (patch.version !== undefined) {
      if (patch.version === '' || (patch.version as string) === 'auto') delete settings.version;
      else if (patch.version === 'flare' || patch.version === 'sunburst') settings.version = patch.version;
      else throw new AppError('中转版本只支持自动、flare 或 sunburst');
    }
    await this.writeJson(SETTINGS_FILE, settings);
    const attempts = await this.loadAttempts();
    return { relay: await this.relayView(), budget: this.budget(attempts) };
  }

  async resetRelaySettings(): Promise<{ relay: RelayView; budget: BudgetView }> {
    await this.writeJson(SETTINGS_FILE, {});
    const attempts = await this.loadAttempts();
    return { relay: await this.relayView(), budget: this.budget(attempts) };
  }

  // ---------- 模特 ----------

  async importModel(input: { name: string; dataUrl: string; studio?: boolean; preservePrompt?: string }): Promise<{ model: ModelView }> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) throw new AppError('请填写模特名字');
    if (name.length > 30) throw new AppError('模特名字不能超过 30 个字符');
    const preservePrompt = typeof input.preservePrompt === 'string' ? input.preservePrompt.trim() : '';
    if (preservePrompt.length > MAX_TEXT) throw new AppError(`保真补充关键词不能超过 ${MAX_TEXT} 个字符`);
    const style: ModelStyle = input.studio === true ? 'studio' : 'original';
    if (!input.dataUrl) throw new AppError('请上传一张全身照');

    const normalized = await this.images.normalizeDataUrl(input.dataUrl, { maxEdge: 2048 });
    const id = newId('md');
    const sourceFile = `${MODELS_DIR}/${id}/source.jpg`;
    await this.files.writeBytes(sourceFile, normalized.bytes, normalized.mime);
    const createdAt = nowIso();
    const model: StoredModel = {
      id,
      name,
      builtin: false,
      style,
      createdAt,
      referenceFile: sourceFile,
      sourcePoseId: style === 'studio' ? '' : 'source',
      preservePrompt,
      poses: style === 'studio'
        ? []
        : [{ id: 'source', presetId: 'source', label: '原图', file: sourceFile, createdAt, source: true, generated: false }],
    };
    const custom = await this.loadCustomModels();
    custom.push(model);
    await this.saveCustomModels(custom);
    return { model: this.modelView(model) };
  }

  async deleteModel(modelId: string): Promise<{ ok: true }> {
    const custom = await this.loadCustomModels();
    const model = custom.find((entry) => entry.id === modelId);
    if (!model) {
      const builtin = this.builtinModels().some((entry) => entry.id === modelId);
      throw new AppError(builtin ? '内置模特不能删除' : '模特库里没有这个模特', builtin ? 409 : 404);
    }
    await this.saveCustomModels(custom.filter((entry) => entry.id !== modelId));
    await this.files.deleteDirectory(`${MODELS_DIR}/${modelId}`);
    return { ok: true };
  }

  async deletePose(modelId: string, poseId: string): Promise<{ ok: true; sourcePoseId: string }> {
    const custom = await this.loadCustomModels();
    const model = custom.find((entry) => entry.id === modelId);
    if (!model) {
      const builtin = this.builtinModels().some((entry) => entry.id === modelId);
      throw new AppError(builtin ? '内置模特的姿势不能删除' : '模特库里没有这个模特', builtin ? 409 : 404);
    }
    const index = model.poses.findIndex((pose) => pose.id === poseId);
    if (index < 0) throw new AppError('找不到这个姿势', 404);
    const pose = model.poses[index]!;
    if (pose.source) throw new AppError('原始照片不能删除，可以删除整个模特', 409);
    model.poses.splice(index, 1);
    if (model.sourcePoseId === poseId) {
      model.sourcePoseId = model.poses.find((p) => p.presetId === 'studio-front')?.id
        ?? model.poses.find((p) => p.source)?.id
        ?? model.poses[0]?.id
        ?? '';
    }
    await this.saveCustomModels(custom);
    // 姿势图继续作为历史记录保留；这里只解除引用。
    return { ok: true, sourcePoseId: model.sourcePoseId };
  }

  async generatePose(modelId: string, presetId: string): Promise<{
    pose: PoseView;
    sourcePoseId: string;
    record: HistoryItemView;
    budget: BudgetView;
  }> {
    const preset = findPosePreset(presetId);
    if (!preset) throw new AppError('请选择有效的姿势预设');
    const custom = await this.loadCustomModels();
    const model = custom.find((entry) => entry.id === modelId);
    if (!model) {
      const builtin = this.builtinModels().some((entry) => entry.id === modelId);
      throw new AppError(builtin ? '内置模特不能在这里生成姿势' : '模特库里没有这个模特', builtin ? 409 : 404);
    }
    if (preset.studioOnly && model.style !== 'studio') {
      throw new AppError('这个姿势只适用于勾选“生成棚拍套图”的模特');
    }
    if (model.poses.some((pose) => pose.presetId === presetId)) {
      throw new AppError('这个姿势已经生成过了，删掉旧图后可以重新生成', 409);
    }
    if (!(await this.files.exists(model.referenceFile))) {
      throw new AppError('原始全身照不存在，无法生成姿势', 404);
    }
    const key = await this.relay.keyStatus();
    if (!key.keyConfigured) throw new AppError('请先在右上角“模型设置”里填写中转 API Key');

    const poseId = newId('pose');
    const attempt = await this.startRelayAttempt({
      kind: 'pose',
      title: `姿势 · ${model.name} · ${preset.name}`,
      mode: 'pose',
      notes: `${model.name} · ${preset.name}`,
      personRef: { kind: 'file', path: model.referenceFile },
      garmentRefs: [],
      prompt: buildPosePrompt(preset, model.style, model.preservePrompt),
      aspectRatio: POSE_ASPECT_RATIO,
      resolution: POSE_RESOLUTION,
      pose: { modelId, poseId, presetId, label: preset.name },
    });

    if (attempt.status !== 'succeeded') {
      const message = attempt.status === 'unknown'
        ? (attempt.error ?? '结果未知，可能已计费')
        : (attempt.error ?? '没有返回图片');
      const error = new AppError(`生成失败：${message}`, 502);
      throw error;
    }

    const updated = (await this.loadCustomModels()).find((entry) => entry.id === modelId);
    const pose = updated?.poses.find((entry) => entry.id === poseId);
    if (!updated || !pose) throw new AppError('模特已删除，生成结果保留在历史记录里', 409);
    const attempts = await this.loadAttempts();
    return {
      pose: this.poseView(pose),
      sourcePoseId: updated.sourcePoseId,
      record: this.historyView(attempt),
      budget: this.budget(attempts),
    };
  }

  // ---------- 衣柜 ----------

  async addWardrobe(input: {
    subcategory: string;
    brand?: string;
    model?: string;
    color?: string;
    link?: string;
    notes?: string;
    images?: { front?: string; back?: string; details?: string[] };
  }): Promise<{ item: WardrobeView }> {
    const subcategory = findSubcategory(input.subcategory);
    if (!subcategory) throw new AppError('请选择有效的衣服品类');
    if (!input.images?.front) throw new AppError('必须上传正面图');
    const details = (input.images.details ?? []).filter(Boolean).slice(0, 4);
    if (details.length > 4) throw new AppError('细节图最多 4 张');

    const id = newId('wd');
    const metadata = normalizeWardrobeFields(input);
    const images: Partial<Record<WardrobeSlot, string>> = {};
    try {
      images.front = await this.writeWardrobeSlot(id, 'front', input.images.front);
      if (input.images.back) images.back = await this.writeWardrobeSlot(id, 'back', input.images.back);
      for (let i = 0; i < details.length; i++) {
        images[`detail-${i + 1}`] = await this.writeWardrobeSlot(id, `detail-${i + 1}`, details[i]!);
      }
    } catch (error) {
      await this.files.deleteDirectory(`${WARDROBE_DIR}/${id}`);
      throw error;
    }
    const item: StoredWardrobeItem = {
      id,
      category: subcategory.category,
      subcategory: subcategory.id,
      ...metadata,
      images,
      createdAt: nowIso(),
    };
    const items = await this.loadWardrobe();
    items.unshift(item);
    await this.saveWardrobe(items);
    return { item: this.wardrobeView(item) };
  }

  private async writeWardrobeSlot(id: string, slot: WardrobeSlot, dataUrl: string): Promise<string> {
    const normalized = await this.images.normalizeDataUrl(dataUrl, { maxEdge: 2048 });
    const path = `${WARDROBE_DIR}/${id}/${slot}-${newId('img')}.jpg`;
    await this.files.writeBytes(path, normalized.bytes, normalized.mime);
    return path;
  }

  async updateWardrobe(id: string, patch: {
    subcategory?: string;
    brand?: string;
    model?: string;
    color?: string;
    link?: string;
    notes?: string;
    images?: Record<string, string | null | undefined>;
  }): Promise<{ item: WardrobeView }> {
    const items = await this.loadWardrobe();
    const index = items.findIndex((entry) => entry.id === id);
    if (index < 0) throw new AppError('衣柜里没有这件衣服', 404);
    const item = items[index]!;
    if (patch.subcategory !== undefined) {
      const subcategory = findSubcategory(patch.subcategory);
      if (!subcategory) throw new AppError('请选择有效的衣服品类');
      item.subcategory = subcategory.id;
      item.category = subcategory.category;
    }
    Object.assign(item, await normalizeWardrobeFields({ ...item, ...patch }));

    const oldFiles: string[] = [];
    if (patch.images) {
      for (const [slot, value] of Object.entries(patch.images)) {
        if (slot !== 'front' && slot !== 'back' && !/^detail-[1-4]$/.test(slot)) {
          throw new AppError(`未知的图片槽位：${slot}`);
        }
        if (value === undefined) continue;
        if (value === null) {
          if (slot === 'front') throw new AppError('正面图不能删除，只能替换');
          if (item.images[slot as WardrobeSlot]) oldFiles.push(item.images[slot as WardrobeSlot]!);
          delete item.images[slot as WardrobeSlot];
          continue;
        }
        const file = await this.writeWardrobeSlot(id, slot as WardrobeSlot, value);
        if (item.images[slot as WardrobeSlot]) oldFiles.push(item.images[slot as WardrobeSlot]!);
        item.images[slot as WardrobeSlot] = file;
      }
      const detailSlots = Object.keys(item.images).filter((slot) => slot.startsWith('detail-')).sort();
      if (detailSlots.length > 4) throw new AppError('细节图最多 4 张');
    }
    item.updatedAt = nowIso();
    items[index] = item;
    await this.saveWardrobe(items);
    for (const old of oldFiles) {
      if (!Object.values(item.images).includes(old)) await this.files.deleteFile(old);
    }
    return { item: this.wardrobeView(item) };
  }

  async deleteWardrobe(id: string): Promise<{ ok: true }> {
    const items = await this.loadWardrobe();
    const next = items.filter((entry) => entry.id !== id);
    if (next.length === items.length) throw new AppError('衣柜里没有这件衣服', 404);
    await this.saveWardrobe(next);
    await this.files.deleteDirectory(`${WARDROBE_DIR}/${id}`);
    return { ok: true };
  }

  async batchDeleteWardrobe(ids: string[]): Promise<{ deleted: string[]; missing: string[] }> {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
    if (unique.length === 0) throw new AppError('请选择要删除的衣服');
    if (unique.length > 500) throw new AppError('一次最多删除 500 件');
    const items = await this.loadWardrobe();
    const existing = new Set(items.map((item) => item.id));
    const deleted = unique.filter((id) => existing.has(id));
    await this.saveWardrobe(items.filter((item) => !unique.includes(item.id)));
    for (const id of deleted) await this.files.deleteDirectory(`${WARDROBE_DIR}/${id}`);
    return { deleted, missing: unique.filter((id) => !existing.has(id)) };
  }

  // ---------- 试衣 ----------

  async tryon(input: TryonInput, upload?: { dataUrl: string; filename?: string; subcategory: string }): Promise<{
    record: HistoryItemView;
    resultUrl?: string;
    downloadUrl?: string;
    budget: BudgetView;
  }> {
    const models = await this.allModels();
    const model = models.find((entry) => entry.id === input.personId);
    if (!model) throw new AppError('请选择一个有效的模特');
    const poseId = input.poseId && model.poses.some((pose) => pose.id === input.poseId) ? input.poseId : model.sourcePoseId;
    const pose = model.poses.find((entry) => entry.id === poseId);
    if (!pose) throw new AppError('请选择模特的一个姿势');
    const personRef = this.poseRef(model, pose);

    const wardrobe = await this.loadWardrobe();
    const garmentIds = Array.isArray(input.garmentIds) ? input.garmentIds : [];
    const wardrobeIds = Array.isArray(input.wardrobeIds) ? input.wardrobeIds : [];
    const uploadSpec = input.upload ?? upload;
    const total = garmentIds.length + wardrobeIds.length + (uploadSpec ? 1 : 0);
    if (total < 1) throw new AppError('请至少选择一件衣服');
    if (total > MAX_GARMENTS) throw new AppError(`一次最多试 ${MAX_GARMENTS} 件衣服`);

    const garmentRefs: RelayImageRef[] = [];
    const garmentSpecs: RelayGarmentSpec[] = [];
    const labels: string[] = [];
    let dressCount = 0;

    for (const id of garmentIds) {
      const garment = BUILTIN_GARMENTS.find((entry) => entry.id === id);
      if (!garment) throw new AppError(`没有这张内置衣服图：${id}`);
      garmentRefs.push({ kind: 'asset', path: `public/fixtures/garments/${garment.file}` });
      garmentSpecs.push({
        categories: [garment.category],
        detail: 'subcategory' in garment ? describeGarmentDetail(garment.subcategory) : undefined,
      });
      labels.push(garment.name);
      if (garment.category === 'dresses') dressCount += 1;
    }
    for (const id of wardrobeIds) {
      const item = wardrobe.find((entry) => entry.id === id);
      if (!item) throw new AppError(`衣柜里没有这件衣服：${id}`);
      const front = item.images.front;
      if (!front || !(await this.files.exists(front))) throw new AppError('衣柜里有衣服缺少正面图');
      garmentRefs.push({ kind: 'file', path: front });
      garmentSpecs.push({ categories: [item.category], detail: describeGarmentDetail(item.subcategory, item.color) });
      labels.push(wardrobeDisplayName(item));
      if (item.category === 'dresses') dressCount += 1;
    }

    let uploadFile: string | undefined;
    if (uploadSpec) {
      const subcategory = findSubcategory(uploadSpec.subcategory);
      if (!subcategory) throw new AppError('请选择上传衣服的品类');
      const normalized = await this.images.normalizeDataUrl(uploadSpec.dataUrl, { maxEdge: 2048 });
      uploadFile = `${UPLOADS_DIR}/${newId('upload')}.jpg`;
      await this.files.writeBytes(uploadFile, normalized.bytes, normalized.mime);
      garmentRefs.push({ kind: 'file', path: uploadFile });
      garmentSpecs.push({ categories: [subcategory.category], detail: describeGarmentDetail(subcategory.id) });
      labels.push(`上传图片（${subcategory.name}）`);
      if (subcategory.category === 'dresses') dressCount += 1;
    }

    if (dressCount > 0 && total > 1) {
      if (uploadFile) await this.files.deleteFile(uploadFile);
      throw new AppError('连衣裙不能和其他衣服一起试');
    }
    if (dressCount > 1) {
      if (uploadFile) await this.files.deleteFile(uploadFile);
      throw new AppError('连衣裙只能选一件');
    }

    const notes = `${model.name}（${pose.label}） + ${labels.join(' + ')}`;
    const title = `试衣 · ${labels.join(' + ')}`;
    try {
      const attempt = await this.startRelayAttempt({
        kind: 'tryon',
        title,
        mode: total === 1 ? 'single' : 'outfit',
        notes,
        personRef,
        garmentRefs,
        prompt: buildTryonPrompt(garmentSpecs),
        aspectRatio: '2:3',
        resolution: '1K',
      });
      const attempts = await this.loadAttempts();
      return {
        record: this.historyView(attempt),
        resultUrl: attempt.resultFile ? this.files.displayUrl(attempt.resultFile) : undefined,
        downloadUrl: attempt.resultFile ? this.files.displayUrl(attempt.resultFile) : undefined,
        budget: this.budget(attempts),
      };
    } finally {
      if (uploadFile) await this.files.deleteFile(uploadFile).catch(() => undefined);
    }
  }

  private poseRef(model: StoredModel, pose: StoredPose): RelayImageRef {
    if (model.builtin) return { kind: 'asset', path: `public/${pose.file}` };
    return { kind: 'file', path: pose.file };
  }

  // ---------- 中转任务 ----------

  private async startRelayAttempt(input: RelayAttemptInput): Promise<AttemptRecord> {
    const key = await this.relay.keyStatus();
    if (!key.keyConfigured) throw new AppError('请先在右上角“模型设置”里填写中转 API Key');
    const relay = await this.effectiveRelay();
    const startedAtMs = this.now();
    const attempt: AttemptRecord = {
      id: newId('run'),
      kind: input.kind,
      title: input.title,
      mode: input.mode,
      status: 'submitting',
      createdAt: new Date(startedAtMs).toISOString(),
      updatedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      durationMs: 0,
      estimateCny: this.unitCostCny,
      costRecorded: true,
      baseUrl: relay.baseUrl,
      model: relay.model,
      notes: input.notes,
      pose: input.pose
        ? {
          modelId: input.pose.modelId,
          poseId: input.pose.poseId,
          presetId: input.pose.presetId,
          label: input.pose.label,
        }
        : undefined,
    };
    await this.saveAttempt(attempt);

    const spec = buildRelayParamsSpec({
      model: relay.model,
      prompt: input.prompt,
      version: relay.version,
      aspectRatio: input.aspectRatio,
      resolution: input.resolution,
    });

    let submitResult;
    try {
      submitResult = await this.relay.submit({
        baseUrl: relay.baseUrl,
        spec,
        images: [input.personRef, ...input.garmentRefs],
        timeoutMs: SUBMIT_TIMEOUT_MS,
      });
    } catch (error) {
      return this.markAttempt(attempt, 'unknown', `提交响应丢失，结果未知，可能已计费：${errorMessage(error)}`);
    }

    if (!submitResult.ok) {
      const unknown = submitResult.status === 0 || submitResult.status === 408 || submitResult.status === 429 || submitResult.status >= 500;
      return this.markAttempt(
        attempt,
        unknown ? 'unknown' : 'failed',
        `${unknown ? '提交结果未知，可能已计费' : '提交失败'} HTTP ${submitResult.status}：${snippet(submitResult.bodyText)}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(submitResult.bodyText);
    } catch {
      return this.markAttempt(attempt, 'unknown', '中转返回了无法解析的响应，结果未知，可能已计费');
    }

    let taskId: string;
    try {
      taskId = extractRelayTaskId(parsed);
    } catch (error) {
      const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
      const rejected = record?.code !== undefined && Number(record.code) !== 200;
      return this.markAttempt(attempt, rejected ? 'failed' : 'unknown', `${rejected ? '' : '提交结果未知，可能已计费：'}${errorMessage(error)}`);
    }

    const polling: AttemptRecord = {
      ...attempt,
      status: 'polling',
      providerTaskId: taskId,
      updatedAt: nowIso(),
    };
    await this.saveAttempt(polling);
    return this.pollAttempt(polling.id, { immediate: false });
  }

  private async markAttempt(record: AttemptRecord, status: AttemptRecord['status'], error?: string): Promise<AttemptRecord> {
    const finished = this.now();
    const next: AttemptRecord = {
      ...record,
      status,
      error,
      updatedAt: new Date(finished).toISOString(),
      finishedAtMs: finished,
      durationMs: Math.max(0, finished - record.startedAtMs),
    };
    await this.saveAttempt(next);
    return next;
  }

  private async pollAttempt(attemptId: string, options: { immediate: boolean }): Promise<AttemptRecord> {
    const running = this.activeJobs.get(attemptId);
    if (running) return running;
    const job = this.pollLoop(attemptId, options.immediate).finally(() => {
      this.activeJobs.delete(attemptId);
    });
    this.activeJobs.set(attemptId, job);
    return job;
  }

  private async pollLoop(attemptId: string, immediate: boolean): Promise<AttemptRecord> {
    let record = await this.findAttempt(attemptId);
    if (!record) throw new AppError('任务记录不存在', 404);
    if (record.status === 'succeeded' || record.status === 'failed' || record.status === 'unknown') return record;
    if (!record.providerTaskId) {
      return this.markAttempt(record, 'unknown', '提交中断，结果未知，可能已计费');
    }
    const taskId = record.providerTaskId;

    const deadline = record.startedAtMs + this.pollTimeoutMs;
    let first = true;
    let lastPollError = '';
    while (true) {
      if (!(first && immediate)) {
        if (this.now() >= deadline) {
          return this.markAttempt(record, 'unknown', lastPollError || `等待超时，任务可能仍在处理，结果未知，可能已计费`);
        }
        await sleep(Math.max(1, this.pollIntervalMs));
      }
      first = false;

      let response;
      try {
        response = await this.relay.status({ baseUrl: record.baseUrl, taskId, timeoutMs: STATUS_TIMEOUT_MS });
      } catch (error) {
        lastPollError = `查询中断：${errorMessage(error)}`;
        continue;
      }
      if (!response.ok) {
        if (shouldRetryRelayPoll(response.status) || response.status === 0) {
          lastPollError = `查询失败 HTTP ${response.status}`;
          continue;
        }
        return this.markAttempt(record, 'failed', `查询失败 HTTP ${response.status}：${snippet(response.bodyText)}`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(response.bodyText);
      } catch {
        lastPollError = '查询返回了无法解析的响应';
        continue;
      }
      const status = parseRelayStatus(parsed);
      record = { ...record, durationMs: Math.max(0, this.now() - record.startedAtMs), updatedAt: nowIso() };
      if (!status.isFinal) {
        await this.saveAttempt(record);
        continue;
      }

      record = {
        ...record,
        actualCostCny: status.cost,
        refunded: status.refunded,
      };
      if (status.state === 'success' && status.resultUrl) {
        const result = await this.downloadResult(record, status.resultUrl);
        if (!result.ok) {
          lastPollError = result.error ?? '下载结果失败';
          await this.saveAttempt(record);
          continue;
        }
        record = {
          ...record,
          status: 'succeeded',
          resultFile: result.path,
          resultMime: result.contentType,
          error: undefined,
        };
        await this.finalizePoseRecord(record);
        return this.markAttempt(record, 'succeeded');
      }
      return this.markAttempt(
        record,
        'failed',
        status.error ?? (status.state === 'success' ? '任务成功但响应中没有结果图片 URL' : `任务状态 ${status.state}`),
      );
    }
  }

  private async downloadResult(record: AttemptRecord, url: string): Promise<{ ok: boolean; path?: string; contentType?: string; error?: string }> {
    if (!isAllowedResultUrl(url)) return { ok: false, error: '中转返回的结果图片地址不是安全的外部 HTTPS 地址' };
    const dest = `${RESULTS_DIR}/${record.id}.img`;
    await this.saveAttempt({ ...record, status: 'downloading', updatedAt: nowIso() });
    let result;
    try {
      result = await this.relay.download({ url, dest, timeoutMs: DOWNLOAD_TIMEOUT_MS });
    } catch (error) {
      return { ok: false, error: `下载结果失败：${errorMessage(error)}` };
    }
    if (!result.ok || !result.path) return { ok: false, error: result.error ?? '下载结果失败' };
    const finalPath = `${RESULTS_DIR}/${record.id}.${extensionFor(result.contentType)}`;
    if (finalPath !== result.path) {
      const base64 = await this.files.readBase64(result.path);
      if (base64 == null) return { ok: false, error: '下载的结果文件不存在' };
      await this.files.writeBytes(finalPath, base64ToBytes(base64), result.contentType ?? 'image/jpeg');
      await this.files.deleteFile(result.path);
    }
    return { ok: true, path: finalPath, contentType: result.contentType };
  }

  /** 姿势成功后把结果挂到模特库里；可重复执行，进程被杀后恢复也不会重复添加。 */
  private async finalizePoseRecord(record: AttemptRecord): Promise<void> {
    if (record.kind !== 'pose' || !record.pose || !record.resultFile) return;
    const custom = await this.loadCustomModels();
    const model = custom.find((entry) => entry.id === record.pose!.modelId);
    if (!model) {
      record.notes = `${record.notes ?? ''}（模特已删除，结果仅保留在历史里）`.trim();
      return;
    }
    if (model.poses.some((pose) => pose.id === record.pose!.poseId)) return;
    if (model.poses.some((pose) => pose.presetId === record.pose!.presetId)) return;
    const pose: StoredPose = {
      id: record.pose.poseId,
      presetId: record.pose.presetId,
      label: record.pose.label,
      file: record.resultFile,
      createdAt: nowIso(),
      source: false,
      generated: true,
    };
    model.poses.push(pose);
    if (model.style === 'studio' && (pose.presetId === 'studio-front' || !model.sourcePoseId)) {
      model.sourcePoseId = pose.id;
    }
    await this.saveCustomModels(custom);
  }

  private async findAttempt(attemptId: string): Promise<AttemptRecord | undefined> {
    const text = await this.files.readText(`${ATTEMPTS_DIR}/${attemptId}.json`);
    if (!text) return undefined;
    try {
      return JSON.parse(text) as AttemptRecord;
    } catch {
      return undefined;
    }
  }

  /**
   * 回到前台/重启后继续查询未完成任务。
   * 提交过程中被杀的任务无法安全重试，标为结果未知；已有 task_id 的继续查询。
   */
  async resumePending(): Promise<number> {
    const attempts = await this.loadAttempts();
    const pending = attempts.filter((item) => item.status === 'submitting' || item.status === 'polling' || item.status === 'downloading');
    let resumed = 0;
    for (const item of pending) {
      if (this.activeJobs.has(item.id)) continue;
      if (item.status === 'submitting') {
        await this.markAttempt(item, 'unknown', '提交中断，结果未知，可能已计费');
        continue;
      }
      resumed += 1;
      void this.pollAttempt(item.id, { immediate: true })
        .catch(() => undefined)
        .finally(() => this.onAttemptsChanged?.());
    }
    return resumed;
  }

  async shareResult(runId: string): Promise<{ uri: string; filename: string }> {
    const record = await this.findAttempt(runId);
    if (!record?.resultFile) throw new AppError('这条记录没有可分享的图片', 404);
    const uri = await this.files.fileUri(record.resultFile);
    return { uri, filename: `tryon-${runId.replace(/[^A-Za-z0-9_-]/g, '_')}.${extensionFor(record.resultMime)}` };
  }
}

function normalizeWardrobeFields(input: {
  brand?: string;
  model?: string;
  color?: string;
  link?: string;
  notes?: string;
}): { brand?: string; model?: string; color?: string; link?: string; notes?: string } {
  const clean = (value: unknown, max: number): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!text) return undefined;
    if (text.length > max) throw new AppError(`字段不能超过 ${max} 个字符`);
    return text;
  };
  const link = clean(input.link, 500);
  if (link) {
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new AppError('购买链接不是合法 URL');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new AppError('购买链接只支持 http(s)');
  }
  return {
    brand: clean(input.brand, MAX_TEXT),
    model: clean(input.model, MAX_TEXT),
    color: clean(input.color, MAX_TEXT),
    link,
    notes: clean(input.notes, MAX_NOTES),
  };
}

function isStoredModel(value: unknown): value is StoredModel {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.id === 'string' && typeof raw.name === 'string' && Array.isArray(raw.poses);
}

function isStoredWardrobe(value: unknown): value is StoredWardrobeItem {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.id === 'string' && typeof raw.subcategory === 'string' && Boolean(raw.images);
}

function snippet(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > 180 ? `${compact.slice(0, 180)}…` : compact;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function extensionFor(contentType: string | undefined): string {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('png')) return 'png';
  if (type.includes('webp')) return 'webp';
  return 'jpg';
}
