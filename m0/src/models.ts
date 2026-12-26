import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadAssets } from './assets.ts';
import { ROOT } from './config.ts';
import { cropFaceDetail, normalizeFaceDetailBox, normalizeUploadImage, type NormalizedImageBox } from './image-prep.ts';
import { findPosePreset, IMPORTED_POSE_PRESET_ID, type PosePreset } from './model-presets.ts';
import type { AssetMap, ModelGender } from './types.ts';
import { isModelGender } from './types.ts';

export const MODELS_DIR = join(ROOT, 'models');
export const MODEL_IMAGES_DIR = join(MODELS_DIR, 'images');
export const BUILTIN_POSES_FILE = join(ROOT, 'fixtures', 'models', 'poses.json');
export const BUILTIN_MODELS_DIR = join(ROOT, 'fixtures', 'models');
/** 每个自定义模特单独保存的面部细节图与归一化框选记录。 */
const SOURCE_FACE_DETAIL_FILE = 'source-face.jpg';
const SOURCE_FACE_DETAIL_META_FILE = 'source-face.json';

/** 内置模板：正面图仍登记在 assets.json，额外姿势登记在 fixtures/models/poses.json。 */
export const BUILTIN_MODEL_DEFS = [
  { id: 'modelFemale', name: '女模特', gender: 'female' },
  { id: 'modelMale', name: '男模特', gender: 'male' },
] as const satisfies ReadonlyArray<{ id: string; name: string; gender: ModelGender }>;

export interface ModelPose {
  id: string;
  /** 生成时使用的姿势预设；内置正面图和导入原图是 `front` / `source`，自定义动作为 `custom`，手机导入照片为 `imported`。 */
  presetId: string;
  label: string;
  /** 相对 m0 的路径；测试临时目录可能落在 m0 外，所以用绝对路径。 */
  file: string;
  createdAt?: string;
  /** 导入的原始全身照，不可删除。 */
  source: boolean;
  /** 由姿势生成流程产出（区别于随项目提供的内置图和手机导入的照片）。 */
  generated: boolean;
  /** 自定义动作的完整文字描述；仅 presetId === 'custom' 时存在。 */
  customPrompt?: string;
}

/** 每个模特最多导入多少张照片姿势。 */
export const MAX_IMPORTED_POSES_PER_MODEL = 20;

/** original：保留原照片背景和服装；studio：白底棚拍、统一基础装，只展示生成图。 */
export type ModelStyle = 'original' | 'studio';

export const MAX_PRESERVE_PROMPT_LENGTH = 200;

export interface ModelProfile {
  id: string;
  name: string;
  builtin: boolean;
  style: ModelStyle;
  /** 性别：买前试搭推荐时用来排除不适合的单品；未设置表示不按性别筛选。 */
  gender?: ModelGender;
  createdAt?: string;
  /** 上传原图的私有路径：只给生成流程读取，不登记成姿势，也不通过媒体路由暴露。 */
  referenceFile: string;
  /** 默认姿势；棚拍模特在还没生成出白底正面时为空字符串。 */
  sourcePoseId: string;
  /** 导入时填写的保真补充关键词，生成姿势时附加到提示词里。 */
  preservePrompt: string;
  poses: ModelPose[];
}

export interface SourceFaceDetail {
  /** 已保存的面部细节图绝对路径。 */
  file: string;
  /** 归一化到 0-1000 的裁剪框。 */
  box: NormalizedImageBox;
}

interface BuiltinPoseEntry {
  presetId: string;
  file: string;
}

type BuiltinPoseManifest = Record<string, BuiltinPoseEntry[]>;

export class ModelError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ModelError';
    this.status = status;
  }
}

function toRootRelative(absolute: string): string {
  const root = resolve(ROOT) + sep;
  return absolute.startsWith(root) ? absolute.slice(root.length).replaceAll('\\', '/') : absolute;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, path);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 校验并整理导入表单；名字必填、最长 30 字。 */
export function normalizeModelName(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ModelError('模特信息必须是对象');
  const value = (raw as Record<string, unknown>).name;
  if (typeof value !== 'string') throw new ModelError('请填写模特名字');
  const name = value.trim();
  if (!name) throw new ModelError('请填写模特名字');
  if (name.length > 30) throw new ModelError('模特名字不能超过 30 个字符');
  return name;
}

/** 读取旧数据时清洗性别：只保留合法的女/男，其它值丢弃且不抛错。 */
export function sanitizeModelGender(raw: unknown): ModelGender | undefined {
  return isModelGender(raw) ? raw : undefined;
}

/**
 * 表单/接口传入的性别：女/男（去空白、忽略大小写）；空串、null、auto、unknown 视为未设置；
 * 其它值视为非法输入。
 */
export function normalizeModelGender(raw: unknown): ModelGender | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new ModelError('性别只能选择女或男');
  const value = raw.trim().toLowerCase();
  if (!value || value === 'auto' || value === 'unknown') return undefined;
  if (isModelGender(value)) return value;
  throw new ModelError('性别只能选择女或男');
}

export function modelGenderOf(model: ModelProfile | undefined): ModelGender | undefined {
  return sanitizeModelGender(model?.gender);
}

/** 保真补充关键词可选；去掉首尾空白并限制长度。 */
export function normalizePreservePrompt(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new ModelError('保真补充关键词必须是文本');
  const text = raw.trim();
  if (text.length > MAX_PRESERVE_PROMPT_LENGTH) {
    throw new ModelError(`保真补充关键词不能超过 ${MAX_PRESERVE_PROMPT_LENGTH} 个字符`);
  }
  return text;
}

/** 导入照片数量上限；AI 生成的自定义姿势不受此限制。 */
export function assertImportedQuota(model: ModelProfile): void {
  const count = model.poses.filter((pose) => pose.presetId === IMPORTED_POSE_PRESET_ID).length;
  if (count >= MAX_IMPORTED_POSES_PER_MODEL) {
    throw new ModelError(`每个模特最多导入 ${MAX_IMPORTED_POSES_PER_MODEL} 张照片，可先删除不用的导入姿势`, 409);
  }
}

/** 导入照片的展示标签：取现有最大编号 +1，删掉中间的也不会重名。 */
function nextImportedPoseLabel(model: ModelProfile): string {
  let max = 0;
  for (const pose of model.poses) {
    if (pose.presetId !== IMPORTED_POSE_PRESET_ID) continue;
    const match = /^导入照片 (\d+)$/.exec(pose.label);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `导入照片 ${max + 1}`;
}

function loadBuiltinManifest(file: string): BuiltinPoseManifest {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('fixtures/models/poses.json 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('fixtures/models/poses.json 必须是 { 模特 id: 姿势数组 } 对象');
  }
  return parsed as BuiltinPoseManifest;
}

/** 自定义模特元数据的落盘方式：本地模式是 models/library.json，托管模式按用户写 SQLite。 */
export interface ModelPersistence {
  loadCustom(): ModelProfile[];
  saveCustom(models: ModelProfile[]): void;
}

/**
 * 内置 + 自定义模特库。内置模特只读；自定义模特元数据走 persistence（缺省是 models/ 下的 JSON），
 * 图片始终落在 dir/images 下，按登记项解析。
 */
export class ModelStore {
  private custom: ModelProfile[] = [];
  private builtins: ModelProfile[] = [];

  constructor(
    readonly dir: string = MODELS_DIR,
    assets: AssetMap = loadAssets(),
    builtinManifestFile: string | null = BUILTIN_POSES_FILE,
    private readonly persistence?: ModelPersistence,
  ) {
    this.builtins = this.loadBuiltins(assets, builtinManifestFile);
    this.custom = persistence ? persistence.loadCustom() : this.loadCustom();
  }

  private get libraryFile(): string {
    return join(this.dir, 'library.json');
  }

  private get imagesDir(): string {
    return join(this.dir, 'images');
  }

  private loadBuiltins(assets: AssetMap, manifestFile: string | null): ModelProfile[] {
    const manifest = manifestFile ? loadBuiltinManifest(manifestFile) : {};
    const models: ModelProfile[] = [];

    for (const def of BUILTIN_MODEL_DEFS) {
      const source = assets[def.id];
      if (!source?.file || !isFile(resolve(ROOT, source.file))) continue;
      const poses: ModelPose[] = [
        {
          id: 'front',
          presetId: 'front',
          label: '正面站姿',
          file: source.file,
          source: true,
          generated: false,
        },
      ];
      const entries = Array.isArray(manifest[def.id]) ? manifest[def.id]! : [];
      for (const entry of entries) {
        if (!entry || typeof entry.presetId !== 'string' || typeof entry.file !== 'string') continue;
        const preset = findPosePreset(entry.presetId);
        if (!preset || poses.some((pose) => pose.id === preset.id)) continue;
        const absolute = resolve(ROOT, entry.file);
        if (!isInside(BUILTIN_MODELS_DIR, absolute) || !isFile(absolute)) continue;
        poses.push({
          id: preset.id,
          presetId: preset.id,
          label: preset.name,
          file: toRootRelative(absolute),
          source: false,
          generated: false,
        });
      }
      models.push({
        id: def.id,
        name: def.name,
        builtin: true,
        style: 'studio',
        gender: def.gender,
        referenceFile: source.file,
        sourcePoseId: 'front',
        preservePrompt: '',
        poses,
      });
    }
    return models;
  }

  private loadCustom(): ModelProfile[] {
    if (!existsSync(this.libraryFile)) return [];
    const parsed = JSON.parse(readFileSync(this.libraryFile, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) throw new Error('models/library.json 必须是数组');
    return (parsed as ModelProfile[]).map((model) => {
      const poses = Array.isArray(model.poses) ? model.poses : [];
      // 旧记录没有 style / referenceFile：按原图模式处理，生成依据仍是原图姿势文件。
      const style: ModelStyle = model.style === 'studio' ? 'studio' : 'original';
      const sourcePose = poses.find((pose) => pose.source);
      const referenceFile = typeof model.referenceFile === 'string' && model.referenceFile
        ? model.referenceFile
        : sourcePose?.file ?? '';
      const gender = sanitizeModelGender(model.gender);
      const { gender: _rawGender, ...rest } = model;
      return {
        ...rest,
        ...(gender ? { gender } : {}),
        builtin: false,
        style,
        referenceFile,
        sourcePoseId: typeof model.sourcePoseId === 'string' ? model.sourcePoseId : '',
        preservePrompt: typeof model.preservePrompt === 'string' ? model.preservePrompt : '',
        poses,
      };
    });
  }

  private saveCustom(): void {
    if (this.persistence) {
      this.persistence.saveCustom(this.custom);
      return;
    }
    writeJsonAtomic(this.libraryFile, this.custom);
  }

  list(): ModelProfile[] {
    return [...this.builtins.map((model) => ({ ...model, poses: [...model.poses] })), ...this.custom.map((model) => ({ ...model, poses: [...model.poses] }))];
  }

  get(id: string): ModelProfile | undefined {
    return this.builtins.find((model) => model.id === id) ?? this.custom.find((model) => model.id === id);
  }

  /** 不传 poseId 时回退到原图，兼容旧请求。 */
  getPose(modelId: string, poseId?: string): ModelPose | undefined {
    const model = this.get(modelId);
    if (!model) return undefined;
    const wanted = poseId ?? model.sourcePoseId;
    return model.poses.find((pose) => pose.id === wanted);
  }

  /** 只解析登记过的姿势，且图片路径必须落在允许的目录内。 */
  resolveImage(modelId: string, poseId: string): string | undefined {
    const model = this.get(modelId);
    const pose = this.getPose(modelId, poseId);
    if (!model || !pose) return undefined;
    const absolute = resolve(ROOT, pose.file);
    const allowedRoot = model.builtin ? BUILTIN_MODELS_DIR : this.imagesDir;
    if (!isInside(allowedRoot, absolute) || !isFile(absolute)) return undefined;
    return absolute;
  }

  /** 只解析模特的原图参考（私有文件），生成姿势时使用；不要求它现在是一个可见姿势。 */
  resolveReference(modelId: string): string | undefined {
    const model = this.get(modelId);
    if (!model?.referenceFile) return undefined;
    const absolute = resolve(ROOT, model.referenceFile);
    const allowedRoot = model.builtin ? BUILTIN_MODELS_DIR : this.imagesDir;
    if (!isInside(allowedRoot, absolute) || !isFile(absolute)) return undefined;
    return absolute;
  }

  /** 读取已保存的面部细节图和框选记录；坏文件或未保存过按不存在处理。 */
  getSourceFaceDetail(modelId: string): SourceFaceDetail | undefined {
    const model = this.get(modelId);
    if (!model || model.builtin) return undefined;
    const modelDir = join(this.imagesDir, model.id);
    const file = join(modelDir, SOURCE_FACE_DETAIL_FILE);
    const metaFile = join(modelDir, SOURCE_FACE_DETAIL_META_FILE);
    if (!isInside(this.imagesDir, file) || !isFile(file) || !isFile(metaFile)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(metaFile, 'utf8'));
    } catch {
      return undefined;
    }
    const box = normalizeFaceDetailBox(
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).box
        : undefined,
    );
    return box ? { file, box } : undefined;
  }

  hasSourceFaceDetail(modelId: string): boolean {
    return Boolean(this.getSourceFaceDetail(modelId));
  }

  resolveSourceFaceDetail(modelId: string): string | undefined {
    return this.getSourceFaceDetail(modelId)?.file;
  }

  /** 按归一化框从原始全身照裁出面部细节并保存；写入失败保留旧文件。 */
  async saveSourceFaceDetail(modelId: string, rawBox: unknown): Promise<SourceFaceDetail> {
    const model = this.get(modelId);
    if (!model) throw new ModelError('找不到这个模特', 404);
    if (model.builtin) throw new ModelError('内置模特不能在本机修改，请用命令行生成候选后登记', 409);
    const box = normalizeFaceDetailBox(rawBox);
    if (!box) throw new ModelError('请框选面部区域');
    const sourceFile = this.resolveReference(modelId);
    if (!sourceFile) throw new ModelError('找不到这个模特的原图', 404);
    let sourceImage: Buffer;
    try {
      sourceImage = readFileSync(sourceFile);
    } catch {
      throw new ModelError('找不到这个模特的原图', 404);
    }
    let cropped: Buffer;
    try {
      cropped = await cropFaceDetail(sourceImage, box);
    } catch (error) {
      throw new ModelError((error as Error).message || '裁切面部细节失败');
    }
    const modelDir = join(this.imagesDir, model.id);
    mkdirSync(modelDir, { recursive: true });
    const file = join(modelDir, SOURCE_FACE_DETAIL_FILE);
    const metaFile = join(modelDir, SOURCE_FACE_DETAIL_META_FILE);
    const suffix = `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const faceTemp = `${file}${suffix}`;
    const metaTemp = `${metaFile}${suffix}`;
    try {
      writeFileSync(faceTemp, cropped);
      writeFileSync(metaTemp, `${JSON.stringify({ box }, null, 2)}\n`, 'utf8');
      renameSync(faceTemp, file);
      renameSync(metaTemp, metaFile);
    } catch {
      rmSync(faceTemp, { force: true });
      rmSync(metaTemp, { force: true });
      throw new ModelError('保存面部细节失败', 500);
    }
    return { file, box };
  }

  /** 校验并规范化原图，写入 models/images/<id>/source.jpg。 */
  async add(
    input: unknown,
    sourceImage: Buffer,
    options: { style?: ModelStyle; preservePrompt?: unknown; faceDetailBox?: unknown; gender?: unknown } = {},
  ): Promise<ModelProfile> {
    const name = normalizeModelName(input);
    const preservePrompt = normalizePreservePrompt(options.preservePrompt);
    const gender = normalizeModelGender(options.gender);
    const style = options.style ?? 'original';
    if (style !== 'original' && style !== 'studio') throw new ModelError('未知的模特风格');
    if (!sourceImage || sourceImage.length === 0) throw new ModelError('请上传一张全身照');

    let normalized: Buffer;
    try {
      normalized = await normalizeUploadImage(sourceImage);
    } catch (error) {
      throw new ModelError((error as Error).message);
    }

    const id = `md-${Math.random().toString(36).slice(2, 10)}`;
    const modelDir = join(this.imagesDir, id);
    mkdirSync(modelDir, { recursive: true });
    const absolute = join(modelDir, 'source.jpg');
    try {
      writeFileSync(absolute, normalized);
    } catch (error) {
      rmSync(modelDir, { recursive: true, force: true });
      throw error;
    }

    const createdAt = new Date().toISOString();
    const file = toRootRelative(absolute);
    const model: ModelProfile = {
      id,
      name,
      builtin: false,
      style,
      ...(gender ? { gender } : {}),
      createdAt,
      referenceFile: file,
      // 棚拍套图全部要生成：上传原图只作参考，不先塞一个“原图”姿势占位。
      sourcePoseId: style === 'studio' ? '' : 'source',
      preservePrompt,
      poses: style === 'studio'
        ? []
        : [
            {
              id: 'source',
              presetId: 'source',
              label: '原图',
              file,
              createdAt,
              source: true,
              generated: false,
            },
          ],
    };
    this.custom.push(model);
    this.saveCustom();
    if (options.faceDetailBox !== undefined) {
      try {
        await this.saveSourceFaceDetail(id, options.faceDetailBox);
      } catch {
        // 自动面部细节是尽力而为：裁切失败不阻断导入，前端会提示手动优化。
      }
    }
    return model;
  }

  /** 自定义模特是否已经生成过某个姿势预设。 */
  hasPreset(modelId: string, presetId: string): boolean {
    return Boolean(this.get(modelId)?.poses.some((pose) => pose.presetId === presetId));
  }

  /**
   * 保存一张已经规范化好的生成图。调用方负责在付费前检查内置/重复预设；
   * 这里再兜底一次，避免写坏模特目录。
   */
  addGeneratedPose(modelId: string, presetId: string, bytes: Buffer): ModelPose {
    const model = this.get(modelId);
    if (!model) throw new ModelError('找不到这个模特', 404);
    if (model.builtin) throw new ModelError('内置模特不能在本机修改，请用命令行生成候选后登记', 409);
    const preset = findPosePreset(presetId);
    if (!preset) throw new ModelError('没有这个姿势预设');
    if (preset.studioOnly && model.style !== 'studio') {
      throw new ModelError('这个姿势只适用于勾选“生成棚拍套图”的模特');
    }
    if (model.poses.some((pose) => pose.presetId === presetId)) {
      throw new ModelError('这个姿势已经生成过了，删掉旧图后可以重新生成', 409);
    }
    return this.addPose(model, preset, bytes);
  }

  /**
   * 保存一张自定义动作生成的图。与内置预设不同：
   * 不做预设校验、不做 studioOnly 限制、不去重（同一描述可多次生成以便挑效果）。
   */
  addCustomPose(modelId: string, preset: PosePreset, bytes: Buffer, customPrompt: string): ModelPose {
    const model = this.get(modelId);
    if (!model) throw new ModelError('找不到这个模特', 404);
    if (model.builtin) throw new ModelError('内置模特不能在本机修改，请用命令行生成候选后登记', 409);
    return this.addPose(model, preset, bytes, customPrompt);
  }

  /**
   * 把用户从手机导入的照片直接登记为一个姿势（不调用 AI）。
   * 图片规范化是异步的，完成后重新取一次模特，避免期间被删后在已删除目录里写文件。
   */
  async addImportedPose(modelId: string, bytes: Buffer): Promise<ModelPose> {
    const before = this.get(modelId);
    if (!before) throw new ModelError('找不到这个模特', 404);
    if (before.builtin) throw new ModelError('内置模特不能在本机修改，请用命令行生成候选后登记', 409);
    if (!bytes || bytes.length === 0) throw new ModelError('请选择一张照片');
    assertImportedQuota(before);

    let normalized: Buffer;
    try {
      normalized = await normalizeUploadImage(bytes);
    } catch (error) {
      throw new ModelError((error as Error).message);
    }

    const model = this.get(modelId);
    if (!model) throw new ModelError('这个模特已被删除', 404);
    if (model.builtin) throw new ModelError('内置模特不能在本机修改，请用命令行生成候选后登记', 409);
    assertImportedQuota(model);

    const { poseId, file } = this.writePoseFile(model, normalized);
    const pose: ModelPose = {
      id: poseId,
      presetId: IMPORTED_POSE_PRESET_ID,
      label: nextImportedPoseLabel(model),
      file,
      createdAt: new Date().toISOString(),
      source: false,
      generated: false,
    };
    model.poses.push(pose);
    // 只补空：原图模特始终有 source，已有白底正面的棚拍模特也不变。
    if (!model.sourcePoseId) model.sourcePoseId = pose.id;
    this.saveCustom();
    return pose;
  }

  /** 写一张姿势图到模特目录，返回姿势 id 与相对路径；AI 姿势和导入照片共用。 */
  private writePoseFile(model: ModelProfile, bytes: Buffer): { poseId: string; file: string } {
    const poseId = `pose-${Math.random().toString(36).slice(2, 10)}`;
    const modelDir = join(this.imagesDir, model.id);
    mkdirSync(modelDir, { recursive: true });
    const absolute = join(modelDir, `${poseId}.jpg`);
    writeFileSync(absolute, bytes);
    return { poseId, file: toRootRelative(absolute) };
  }

  /** addGeneratedPose / addCustomPose 共用：写文件、登记姿势、维护默认姿势。 */
  private addPose(model: ModelProfile, preset: PosePreset, bytes: Buffer, customPrompt?: string): ModelPose {
    if (!bytes || bytes.length === 0) throw new ModelError('生成的图片为空', 502);

    const { poseId, file } = this.writePoseFile(model, bytes);
    const pose: ModelPose = {
      id: poseId,
      presetId: preset.id,
      label: preset.name,
      file,
      createdAt: new Date().toISOString(),
      source: false,
      generated: true,
      ...(customPrompt ? { customPrompt } : {}),
    };
    model.poses.push(pose);
    if (model.style === 'studio' && (preset.id === 'studio-front' || !model.sourcePoseId)) {
      model.sourcePoseId = pose.id;
    }
    this.saveCustom();
    return pose;
  }

  removePose(modelId: string, poseId: string): boolean {
    const model = this.get(modelId);
    if (!model) return false;
    if (model.builtin) throw new ModelError('内置模特的姿势不能在本机删除', 409);
    const index = model.poses.findIndex((pose) => pose.id === poseId);
    if (index < 0) return false;
    const pose = model.poses[index]!;
    if (pose.source) throw new ModelError('原始照片不能删除，可以删除整个模特', 409);
    model.poses.splice(index, 1);
    if (model.sourcePoseId === poseId) {
      const fallback =
        model.poses.find((item) => item.presetId === 'studio-front') ??
        model.poses.find((item) => item.presetId === 'front') ??
        model.poses.find((item) => item.source) ??
        model.poses[0];
      model.sourcePoseId = fallback?.id ?? '';
    }
    this.saveCustom();
    const absolute = resolve(ROOT, pose.file);
    if (isInside(this.imagesDir, absolute)) rmSync(absolute, { force: true });
    return true;
  }

  /** 设置或清除自定义模特的性别；raw 为空/auto/unknown 时清除。内置模特不可修改。 */
  setGender(modelId: string, raw: unknown): ModelProfile {
    const model = this.get(modelId);
    if (!model) throw new ModelError('找不到这个模特', 404);
    if (model.builtin) throw new ModelError('内置模特不能在本机修改，请用命令行生成候选后登记', 409);
    const gender = normalizeModelGender(raw);
    if (gender) model.gender = gender;
    else delete model.gender;
    this.saveCustom();
    return model;
  }

  remove(modelId: string): boolean {
    const model = this.get(modelId);
    if (!model) return false;
    if (model.builtin) throw new ModelError('内置模特不能删除', 409);
    this.custom = this.custom.filter((item) => item.id !== modelId);
    this.saveCustom();
    rmSync(join(this.imagesDir, modelId), { recursive: true, force: true });
    return true;
  }
}

/** 测试用：清空临时模特目录。 */
export function resetModelsDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'images'), { recursive: true });
}
