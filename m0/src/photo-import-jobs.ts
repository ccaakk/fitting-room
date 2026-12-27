import { describeError, redactUrlsInText } from './http.ts';
import { parseGarmentAttributes, type GarmentAttributes } from './garment-attributes.ts';
import {
  GARMENT_TAXONOMY,
  categoryOfSubcategory,
  findSubcategory,
  type WardrobeScope,
} from './wardrobe.ts';
import type { VisionStreamEvent } from './wardrobe-vision-stream.ts';

/** 识别到的动作（参考图单独存资产）。 */
export interface PhotoImportAction {
  label: string;
  prompt: string;
  props: string[];
}

export type PhotoImportParseStatus = 'running' | 'succeeded' | 'failed';
export type PhotoImportGenerationStatus = 'idle' | 'running' | 'succeeded' | 'failed';
export type PhotoImportSaveStatus = 'idle' | 'queued' | 'saving' | 'saved' | 'failed';

export interface PhotoImportGenerationState {
  status: PhotoImportGenerationStatus;
  error?: string;
}

export interface PhotoImportSaveState {
  status: PhotoImportSaveStatus;
  error?: string;
  wardrobeId?: string;
}

export interface PhotoImportCandidateSnapshot {
  id: string;
  index: number;
  subcategory: string;
  category: string;
  color: string;
  garmentAttributes?: GarmentAttributes;
  /** 仅整套造型候选：true 表示照片里腿是裸腿，false 表示造型自带袜类。 */
  legsBare?: boolean;
  cropped: boolean;
  revision: number;
  imageUrl: string;
  generation: PhotoImportGenerationState;
  save: PhotoImportSaveState;
}

export interface PhotoImportSnapshot {
  id: string;
  scope: WardrobeScope;
  fileName: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** 任一后台工作（识别、单品生成、加入衣柜）仍在进行。 */
  active: boolean;
  sourceUrl: string;
  parse: {
    status: PhotoImportParseStatus;
    startedAt: string;
    finishedAt?: string;
    error?: string;
    warnings: string[];
    action: (PhotoImportAction & { referenceUrl?: string }) | null;
  };
  candidates: PhotoImportCandidateSnapshot[];
}

export interface PhotoImportAsset {
  bytes: Buffer;
  contentType: string;
}

export interface PhotoImportGarmentInput {
  image: Buffer;
  subcategory: string;
  color?: string;
  garmentAttributes?: GarmentAttributes;
  /** 仅整套造型：true 表示照片里腿是裸腿，false 表示造型自带袜类。 */
  legsBare?: boolean;
}

export interface PhotoImportWardrobeInput extends PhotoImportGarmentInput {
  scope: WardrobeScope;
}

export interface PhotoImportRunners {
  /** 后台消费识别流；signal 只在任务被清除时中止，与客户端连接无关。 */
  parse: (input: { image: Buffer; signal: AbortSignal }) => AsyncGenerator<VisionStreamEvent, void, void>;
  /** 生成单件单品图，成功返回图片字节，失败抛错。 */
  generateGarment: (input: PhotoImportGarmentInput) => Promise<Buffer>;
  /** 写入衣柜，成功返回新单品 id，失败抛错。 */
  saveWardrobe: (input: PhotoImportWardrobeInput) => Promise<{ id: string }>;
}

export interface PhotoImportStartRequest {
  image: Buffer;
  fileName?: string;
  scope: WardrobeScope;
}

export interface PhotoImportCandidatePatch {
  subcategory?: string;
  category?: string;
  color?: string;
  garmentAttributes?: unknown;
  expectedRevision?: number;
}

export class PhotoImportJobError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'PhotoImportJobError';
    this.status = status;
  }
}

/** 所有后台工作结束后的空闲保留时间；进行中的任务不会过期。 */
export const PHOTO_IMPORT_JOB_RETENTION_MS = 30 * 60_000;

interface InternalAction extends PhotoImportAction {
  referenceAssetId?: string;
}

interface InternalCandidate {
  id: string;
  index: number;
  subcategory: string;
  category: string;
  color: string;
  garmentAttributes?: GarmentAttributes;
  legsBare?: boolean;
  cropped: boolean;
  sourceAssetId: string;
  imageAssetId: string;
  revision: number;
  generation: PhotoImportGenerationState;
  /** 每次开始生成或输入变化都会递增；完成时 token 不一致就丢弃结果。 */
  attempt: number;
  save: PhotoImportSaveState;
}

interface InternalJob {
  id: string;
  ownerKey: string;
  scope: WardrobeScope;
  fileName: string;
  createdAt: string;
  touchedAt: number;
  version: number;
  sourceAssetId: string;
  assetSeq: number;
  candidateSeq: number;
  assets: Map<string, PhotoImportAsset>;
  parse: {
    status: PhotoImportParseStatus;
    startedAt: string;
    finishedAt?: string;
    error?: string;
    warnings: string[];
    action?: InternalAction;
  };
  candidates: InternalCandidate[];
  abort: AbortController;
  disposed: boolean;
  saveChain: Promise<void>;
  runners: PhotoImportRunners;
}

interface PhotoImportEntry {
  job: InternalJob;
}

function normalizeText(value: unknown): string {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function imageContentType(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF') return 'image/webp';
  return 'image/jpeg';
}

function normalizeAction(raw: { label?: unknown; prompt?: unknown; props?: unknown } | null | undefined): PhotoImportAction | undefined {
  if (!raw) return undefined;
  const prompt = normalizeText(raw.prompt);
  if (!prompt) return undefined;
  const label = normalizeText(raw.label) || '照片动作';
  const props: string[] = [];
  if (Array.isArray(raw.props)) {
    for (const item of raw.props) {
      if (props.length >= 3) break;
      const source = item && typeof item === 'object' ? (item as { label?: unknown }).label : item;
      const value = normalizeText(source).slice(0, 12);
      if (value && !props.includes(value)) props.push(value);
    }
  }
  return { label, prompt, props };
}

function assetUrl(jobId: string, assetId: string): string {
  return `/media/photo-import/${encodeURIComponent(jobId)}/${encodeURIComponent(assetId)}`;
}

function isSaveActive(candidate: InternalCandidate): boolean {
  return candidate.save.status === 'queued' || candidate.save.status === 'saving';
}

function isActive(job: InternalJob): boolean {
  return job.parse.status === 'running'
    || job.candidates.some((candidate) =>
      candidate.generation.status === 'running' || isSaveActive(candidate));
}

function hasValidCategoryCandidate(candidate: InternalCandidate): boolean {
  return Boolean(candidate.subcategory && findSubcategory(candidate.subcategory));
}

function sanitizeAttributes(raw: unknown): GarmentAttributes | undefined {
  const parsed = parseGarmentAttributes(raw);
  if (!parsed) return undefined;
  // 推断标记只由服务端在实际生成成功后设置，不能由客户端直接改。
  delete parsed.reconstructed;
  return parsed;
}

/**
 * 内存里的照片导入任务表：每个 owner 只保留一份当前导入。
 * 识别、单品图生成和加入衣柜都在服务端后台执行；图片字节放在任务旁的资产表里，
 * 对外快照只给 URL。进程重启后任务丢失，空闲超过保留期会自动清理。
 */
export class PhotoImportRegistry {
  private readonly currentJobs = new Map<string, PhotoImportEntry>();
  private readonly now: () => number;
  private counter = 0;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  start(ownerKey: string, request: PhotoImportStartRequest, runners: PhotoImportRunners): PhotoImportSnapshot {
    this.pruneOwner(ownerKey);
    if (this.currentJobs.has(ownerKey)) {
      throw new PhotoImportJobError('已有一份照片导入进度，先点“完成”或“换一张”清空后再开始新的导入', 409);
    }
    this.counter += 1;
    const timestamp = this.now();
    const id = `photoimport-${timestamp.toString(36)}-${this.counter.toString(36)}`;
    const job: InternalJob = {
      id,
      ownerKey,
      scope: request.scope,
      fileName: request.fileName || '',
      createdAt: new Date(timestamp).toISOString(),
      touchedAt: timestamp,
      version: 1,
      sourceAssetId: '',
      assetSeq: 0,
      candidateSeq: 0,
      assets: new Map(),
      parse: {
        status: 'running',
        startedAt: new Date(timestamp).toISOString(),
        warnings: [],
      },
      candidates: [],
      abort: new AbortController(),
      disposed: false,
      saveChain: Promise.resolve(),
      runners,
    };
    job.sourceAssetId = this.addAsset(job, request.image);
    const entry: PhotoImportEntry = { job };
    this.currentJobs.set(ownerKey, entry);
    void this.consumeParse(entry);
    return this.snapshotEntry(job);
  }

  /** 当前导入快照（顺带续期，不改版本号）；没有或已过期时返回 null。 */
  current(ownerKey: string): PhotoImportSnapshot | null {
    this.pruneOwner(ownerKey);
    const entry = this.currentJobs.get(ownerKey);
    if (!entry) return null;
    this.renew(entry);
    return this.snapshotEntry(entry.job);
  }

  /** 读取任务图片资产；任务 id 必须等于该 owner 的当前任务，否则一律不可见。 */
  getAsset(ownerKey: string, jobId: string, assetId: string): PhotoImportAsset | undefined {
    this.pruneOwner(ownerKey);
    const entry = this.currentJobs.get(ownerKey);
    if (!entry || entry.job.id !== jobId || entry.job.disposed) return undefined;
    const asset = entry.job.assets.get(assetId);
    if (!asset) return undefined;
    this.renew(entry);
    return asset;
  }

  updateCandidate(
    ownerKey: string,
    jobId: string,
    candidateId: string,
    patch: PhotoImportCandidatePatch,
  ): PhotoImportSnapshot {
    const { entry, candidate } = this.requireCandidate(ownerKey, jobId, candidateId);
    if (candidate.save.status === 'saved' || isSaveActive(candidate)) {
      throw new PhotoImportJobError('这件单品正在加入衣柜或已加入，不能再修改', 409);
    }
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== candidate.revision) {
      throw new PhotoImportJobError('这件单品已被修改，请刷新后重试', 409);
    }

    const previousSubcategory = candidate.subcategory;
    const previousCategory = candidate.category;
    let nextSubcategory = candidate.subcategory;
    let nextCategory = candidate.category;
    if (patch.subcategory !== undefined) {
      const value = typeof patch.subcategory === 'string' ? patch.subcategory.trim() : '';
      if (value && !findSubcategory(value)) throw new PhotoImportJobError('请选择有效的细分品类');
      nextSubcategory = value;
      if (value) nextCategory = categoryOfSubcategory(value);
      else if (patch.category !== undefined) nextCategory = candidate.category;
    }
    if (patch.category !== undefined && !nextSubcategory) {
      const value = typeof patch.category === 'string' ? patch.category.trim() : '';
      if (value && !GARMENT_TAXONOMY.some((group) => group.id === value)) {
        throw new PhotoImportJobError('请选择有效的大类');
      }
      nextCategory = value;
    }

    const nextColor = patch.color !== undefined
      ? (typeof patch.color === 'string' ? patch.color.trim().slice(0, 40) : '')
      : candidate.color;
    let nextAttributes = patch.garmentAttributes !== undefined
      ? sanitizeAttributes(patch.garmentAttributes)
      : candidate.garmentAttributes;

    const categoryChanged = nextSubcategory !== previousSubcategory || nextCategory !== previousCategory;
    if (!categoryChanged && candidate.garmentAttributes?.reconstructed && nextAttributes) {
      // 品类没变时保留服务端记下的“含推断部分”标记。
      nextAttributes = { ...nextAttributes, reconstructed: true };
    }
    const attributesChanged = JSON.stringify(nextAttributes ?? {}) !== JSON.stringify(candidate.garmentAttributes ?? {});
    const inputChanged = categoryChanged || nextColor !== candidate.color || attributesChanged;

    candidate.subcategory = nextSubcategory;
    candidate.category = nextCategory;
    candidate.color = nextColor;
    if (attributesChanged || categoryChanged) {
      candidate.garmentAttributes = nextAttributes;
    }
    if (categoryChanged) {
      // 换品类后旧生成图/推断标记不再可信：切回原始裁剪图。
      candidate.imageAssetId = candidate.sourceAssetId;
      if (candidate.garmentAttributes?.reconstructed) {
        candidate.garmentAttributes = { ...candidate.garmentAttributes };
        delete candidate.garmentAttributes.reconstructed;
      }
    }
    if (inputChanged) {
      candidate.revision += 1;
      // 让正在进行的生成结果失效，界面回到可重新生成状态。
      candidate.attempt += 1;
      candidate.generation = { status: 'idle' };
      if (candidate.save.status === 'failed') candidate.save = { status: 'idle' };
    }
    if (inputChanged || patch.expectedRevision !== undefined) this.touch(entry);
    return this.snapshotEntry(entry.job);
  }

  /** 手动触发某一件单品生成；不自动触发其他候选。 */
  startGarment(ownerKey: string, jobId: string, candidateId: string): PhotoImportSnapshot {
    const { entry, candidate } = this.requireCandidate(ownerKey, jobId, candidateId);
    if (candidate.save.status === 'saved' || isSaveActive(candidate)) {
      throw new PhotoImportJobError('这件单品正在加入衣柜或已加入，不能重新生成', 409);
    }
    if (candidate.generation.status === 'running') {
      throw new PhotoImportJobError('这件单品图正在生成，等它完成后再试', 409);
    }
    if (!hasValidCategoryCandidate(candidate)) {
      throw new PhotoImportJobError('请先为这件单品选择细分品类，再重新生成单品图');
    }
    const input: PhotoImportGarmentInput = {
      image: this.assetBytes(entry, candidate.sourceAssetId),
      subcategory: candidate.subcategory,
      ...(candidate.color ? { color: candidate.color } : {}),
      ...(candidate.garmentAttributes ? { garmentAttributes: { ...candidate.garmentAttributes } } : {}),
      ...(candidate.legsBare !== undefined ? { legsBare: candidate.legsBare } : {}),
    };
    const token = ++candidate.attempt;
    candidate.generation = { status: 'running' };
    this.touch(entry);
    void Promise.resolve()
      .then(() => entry.job.runners.generateGarment(input))
      .then((image) => {
        if (!this.isLiveAttempt(entry, candidate, token)) return;
        if (!Buffer.isBuffer(image) || image.length === 0) {
          candidate.generation = { status: 'failed', error: '生成单品图失败，请重试' };
        } else {
          candidate.imageAssetId = this.addAsset(entry.job, image);
          candidate.generation = { status: 'succeeded' };
          if (candidate.garmentAttributes?.occluded) {
            candidate.garmentAttributes = { ...candidate.garmentAttributes, reconstructed: true };
          }
        }
        this.touch(entry);
      })
      .catch((error: unknown) => {
        if (!this.isLiveAttempt(entry, candidate, token)) return;
        candidate.generation = { status: 'failed', error: redactUrlsInText(describeError(error)) };
        this.touch(entry);
      });
    return this.snapshotEntry(entry.job);
  }

  /** 把某一件加入衣柜：进入任务内串行队列，立即返回；重复请求幂等。 */
  saveCandidate(ownerKey: string, jobId: string, candidateId: string): PhotoImportSnapshot {
    const { entry, candidate } = this.requireCandidate(ownerKey, jobId, candidateId);
    if (candidate.save.status === 'saved' || isSaveActive(candidate)) {
      return this.snapshotEntry(entry.job);
    }
    if (!hasValidCategoryCandidate(candidate)) {
      throw new PhotoImportJobError('请先为这件单品选择细分品类，再加入衣柜');
    }
    if (candidate.generation.status === 'running') {
      throw new PhotoImportJobError('单品图还在生成，请等生成完成后再加入衣柜', 409);
    }
    candidate.save = { status: 'queued' };
    this.touch(entry);
    entry.job.saveChain = entry.job.saveChain
      .catch(() => {})
      .then(async () => {
        if (candidate.save.status !== 'queued' || !this.isLive(entry)) return;
        candidate.save = { status: 'saving' };
        this.touch(entry);
        const input: PhotoImportWardrobeInput = {
          scope: entry.job.scope,
          image: this.assetBytes(entry, candidate.imageAssetId),
          subcategory: candidate.subcategory,
          ...(candidate.color ? { color: candidate.color } : {}),
          ...(candidate.garmentAttributes ? { garmentAttributes: { ...candidate.garmentAttributes } } : {}),
        };
        try {
          const item = await entry.job.runners.saveWardrobe(input);
          if (!this.isLive(entry)) return;
          candidate.save = { status: 'saved', wardrobeId: item.id };
        } catch (error) {
          if (!this.isLive(entry)) return;
          candidate.save = { status: 'failed', error: redactUrlsInText(describeError(error)) };
        }
        this.touch(entry);
      });
    return this.snapshotEntry(entry.job);
  }

  /** 完成/清除当前任务：中止识别并丢弃所有迟到结果；保存队列进行中时拒绝。 */
  dismiss(ownerKey: string, jobId: string): void {
    this.pruneOwner(ownerKey);
    const entry = this.currentJobs.get(ownerKey);
    if (!entry || entry.job.id !== jobId) throw new PhotoImportJobError('没有这份照片导入进度', 404);
    if (entry.job.candidates.some(isSaveActive)) {
      throw new PhotoImportJobError('正在把单品加入衣柜，等它完成后再点完成', 409);
    }
    this.dispose(entry);
  }

  private requireCandidate(ownerKey: string, jobId: string, candidateId: string): {
    entry: PhotoImportEntry;
    candidate: InternalCandidate;
  } {
    this.pruneOwner(ownerKey);
    const entry = this.currentJobs.get(ownerKey);
    if (!entry || entry.job.id !== jobId) throw new PhotoImportJobError('没有这份照片导入进度', 404);
    const candidate = entry.job.candidates.find((item) => item.id === candidateId);
    if (!candidate) throw new PhotoImportJobError('没有这件识别到的单品', 404);
    return { entry, candidate };
  }

  private addAsset(job: InternalJob, bytes: Buffer): string {
    job.assetSeq += 1;
    const assetId = `a${job.assetSeq}`;
    job.assets.set(assetId, { bytes, contentType: imageContentType(bytes) });
    return assetId;
  }

  private assetBytes(entry: PhotoImportEntry, assetId: string): Buffer {
    const asset = entry.job.assets.get(assetId);
    if (!asset) throw new PhotoImportJobError('单品图片已失效，请重新选择照片导入', 409);
    return asset.bytes;
  }

  private isLive(entry: PhotoImportEntry): boolean {
    return !entry.job.disposed && this.currentJobs.get(entry.job.ownerKey) === entry;
  }

  private isLiveAttempt(entry: PhotoImportEntry, candidate: InternalCandidate, token: number): boolean {
    return this.isLive(entry) && candidate.attempt === token;
  }

  private touch(entry: PhotoImportEntry): void {
    const timestamp = this.now();
    entry.job.touchedAt = timestamp;
    entry.job.version += 1;
  }

  /** 只续期保留时间，不改变快照版本；轮询快照和读图都用它。 */
  private renew(entry: PhotoImportEntry): void {
    entry.job.touchedAt = this.now();
  }

  private dispose(entry: PhotoImportEntry): void {
    if (entry.job.disposed) return;
    entry.job.disposed = true;
    entry.job.abort.abort();
    entry.job.assets.clear();
    if (this.currentJobs.get(entry.job.ownerKey) === entry) this.currentJobs.delete(entry.job.ownerKey);
  }

  private pruneOwner(ownerKey: string): void {
    const entry = this.currentJobs.get(ownerKey);
    if (!entry) return;
    if (isActive(entry.job)) return;
    if (this.now() - entry.job.touchedAt <= PHOTO_IMPORT_JOB_RETENTION_MS) return;
    this.dispose(entry);
  }

  private async consumeParse(entry: PhotoImportEntry): Promise<void> {
    const { job } = entry;
    let iterator: AsyncGenerator<VisionStreamEvent, void, void>;
    try {
      iterator = job.runners.parse({ image: this.assetBytes(entry, job.sourceAssetId), signal: job.abort.signal });
    } catch (error) {
      this.failParse(entry, redactUrlsInText(describeError(error)));
      return;
    }
    let terminal = false;
    try {
      for await (const event of iterator) {
        if (!this.isLive(entry) || job.abort.signal.aborted) break;
        if (event.type === 'candidate') {
          if (job.parse.status !== 'running') continue;
          this.appendCandidate(entry, event);
          continue;
        }
        if (event.type === 'done') {
          terminal = true;
          job.parse.status = 'succeeded';
          job.parse.finishedAt = new Date(this.now()).toISOString();
          job.parse.warnings = Array.isArray(event.warnings) ? event.warnings.filter((item) => typeof item === 'string') : [];
          const action = normalizeAction(event.action);
          if (action) {
            const referenceAssetId = event.poseReference && event.poseReference.length > 0
              ? this.addAsset(job, event.poseReference)
              : undefined;
            job.parse.action = { ...action, ...(referenceAssetId ? { referenceAssetId } : {}) };
          } else {
            delete job.parse.action;
          }
          this.touch(entry);
          continue;
        }
        if (event.type === 'error') {
          terminal = true;
          job.parse.status = 'failed';
          job.parse.finishedAt = new Date(this.now()).toISOString();
          job.parse.error = redactUrlsInText(event.error || '照片解析失败，请重试');
          this.touch(entry);
        }
      }
      if (!terminal && this.isLive(entry) && job.parse.status === 'running') {
        this.failParse(entry, '照片解析中断，请重试');
      }
    } catch (error) {
      if (this.isLive(entry) && job.parse.status === 'running' && !job.abort.signal.aborted) {
        this.failParse(entry, redactUrlsInText(describeError(error)));
      }
    }
  }

  private appendCandidate(entry: PhotoImportEntry, event: Extract<VisionStreamEvent, { type: 'candidate' }>): void {
    const { job } = entry;
    const item = event.candidate;
    const image = item.image;
    if (!Buffer.isBuffer(image) || image.length === 0) return;
    job.candidateSeq += 1;
    const sourceAssetId = this.addAsset(job, image);
    const attributes = sanitizeAttributes(item.garmentAttributes);
    const candidate: InternalCandidate = {
      id: `c${job.candidateSeq}`,
      index: Number.isInteger(event.index) ? event.index : job.candidates.length,
      subcategory: typeof item.subcategory === 'string' ? item.subcategory : '',
      category: typeof item.category === 'string' ? item.category : '',
      color: typeof item.color === 'string' ? item.color : '',
      ...(attributes ? { garmentAttributes: attributes } : {}),
      ...(typeof item.legsBare === 'boolean' ? { legsBare: item.legsBare } : {}),
      cropped: Boolean(item.cropped),
      sourceAssetId,
      imageAssetId: sourceAssetId,
      revision: 0,
      generation: { status: 'idle' },
      attempt: 0,
      save: { status: 'idle' },
    };
    job.candidates.push(candidate);
    this.touch(entry);
  }

  private failParse(entry: PhotoImportEntry, message: string): void {
    const { job } = entry;
    if (job.parse.status !== 'running') return;
    job.parse.status = 'failed';
    job.parse.finishedAt = new Date(this.now()).toISOString();
    job.parse.error = message;
    this.touch(entry);
  }

  private snapshotEntry(job: InternalJob): PhotoImportSnapshot {
    const action = job.parse.action;
    const actionSnapshot = action
      ? {
          label: action.label,
          prompt: action.prompt,
          props: [...action.props],
          ...(action.referenceAssetId ? { referenceUrl: assetUrl(job.id, action.referenceAssetId) } : {}),
        }
      : null;
    return structuredClone({
      id: job.id,
      scope: job.scope,
      fileName: job.fileName,
      createdAt: job.createdAt,
      updatedAt: new Date(job.touchedAt).toISOString(),
      version: job.version,
      active: isActive(job),
      sourceUrl: assetUrl(job.id, job.sourceAssetId),
      parse: {
        status: job.parse.status,
        startedAt: job.parse.startedAt,
        ...(job.parse.finishedAt ? { finishedAt: job.parse.finishedAt } : {}),
        ...(job.parse.error ? { error: job.parse.error } : {}),
        warnings: [...job.parse.warnings],
        action: actionSnapshot,
      },
      candidates: job.candidates.map((candidate) => ({
        id: candidate.id,
        index: candidate.index,
        subcategory: candidate.subcategory,
        category: candidate.category,
        color: candidate.color,
        ...(candidate.garmentAttributes ? { garmentAttributes: { ...candidate.garmentAttributes } } : {}),
        ...(candidate.legsBare !== undefined ? { legsBare: candidate.legsBare } : {}),
        cropped: candidate.cropped,
        revision: candidate.revision,
        imageUrl: assetUrl(job.id, candidate.imageAssetId),
        generation: { ...candidate.generation },
        save: { ...candidate.save },
      })),
    });
  }
}