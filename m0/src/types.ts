import type {
  BagCarryStyle,
  GarmentAttributes,
  OuterwearWearStyle,
  ScarfWearStyle,
  TieWearStyle,
} from './garment-attributes.ts';
import type { ImageSize } from './sizes.ts';
import type { FitAdjustment } from './garment-fit-adjust.ts';

export type ProviderName = 'bailian' | 'aidge' | 'relay';

/** 模特性别：用于买前试搭推荐时排除不适合的女款/男款单品；未设置表示不按性别筛选。 */
export type ModelGender = 'female' | 'male';

export function isModelGender(value: unknown): value is ModelGender {
  return value === 'female' || value === 'male';
}

export type Category =
  | 'tops'
  | 'outwear'
  | 'bottoms'
  | 'dresses'
  | 'costume'
  | 'tops_and_bottoms'
  | 'socks'
  | 'shoes'
  | 'hats'
  | 'earrings'
  | 'necklaces'
  | 'bracelets'
  | 'rings'
  | 'brooches'
  | 'hair-accessories'
  | 'wigs'
  | 'scarves'
  | 'ties'
  | 'bags'
  | 'glasses';

export interface InlineAsset {
  url: string;
}

export type AssetRef = string | InlineAsset;

export interface AssetDefinition {
  file?: string;
  url?: string;
  note?: string;
}

export type AssetMap = Record<string, AssetDefinition>;

/** One garment image. Aidge allows one image to contain several items, hence categories[]. */
export interface GarmentImageSpec {
  asset: AssetRef;
  categories: Category[];
  /** 衣柜细分 id，例如 socks / stockings / tights；内置与上传条目有细分时也会带上。 */
  subcategory?: string;
  label?: string;
  /** 试衣提示词里的英文描述，例如 "a black T-shirt"；目前只有 relay 使用。 */
  detail?: string;
  /** 真实版型、层次、遮挡属性；衣柜条目带，内置/上传衣服没有。 */
  garmentAttributes?: GarmentAttributes;
  /** 本次试衣的外套穿着方式；只对 outwear 单品有效。 */
  wearStyle?: OuterwearWearStyle;
  /** 本次试衣的包包携带方式；只对 bags 单品有效。 */
  carryStyle?: BagCarryStyle;
  /** 本次试衣的围巾 / 披肩穿法；只对 scarves 单品有效。 */
  scarfWear?: ScarfWearStyle;
  /** 本次试衣的领带系法；只对 ties 单品有效。 */
  tieWear?: TieWearStyle;
  /** 衣柜没有对应版型属性时的本次相对版型微调，提示词据此覆盖参考图比例。 */
  fitAdjustmentOverrides?: FitAdjustment;
}

export interface CaseOptions {
  model?: string;
  restoreFace?: boolean;
  /** Bailian: -1 (original size), 1024, or 1280. */
  resolution?: number;
  aidgeMode?: 'lite' | 'plus';
  aidgeResolution?: '1K' | '2K';
  quality?: 'low' | 'high';
  ratio?: '1:1' | '2:3' | '3:4' | '9:16';
  tryonType?: 'singletryon' | 'multitryon';
  /** Relay: model override, output aspect ratio, and version. */
  relayModel?: string;
  relayAspectRatio?: string;
  relayVersion?: 'flare' | 'sunburst';
  relayResolution?: '1K' | '2K' | '4K';
  /** 模特的保真补充关键词（导入模特时填写），试衣时与姿势生成一样附在锁脸后缀之前。 */
  preservePrompt?: string;
  /**
   * 多步试衣时把完整选择的判断带到每一步：整单选了袜子且没有鞋 / 整套造型 / 整套搭配，
   * 默认不穿鞋（脱掉 Image 1 的鞋）。未写时按本步单品推断。
   */
  socksWithoutShoes?: boolean;
  /**
   * 身份参考图已裁成头肩照：只提供五官，不提供体型、姿势、头部角度和表情。
   * 未写或 false 时身份参考图是完整原始全身照（体型比例仍参考它）。
   */
  identityHeadshot?: boolean;
}

export interface TestCase {
  id: string;
  provider: ProviderName;
  mode: 'single' | 'outfit';
  person: AssetRef;
  /** 网页试衣选中的模特 id 与名称；CLI 用例没有，历史结果只对带模特信息的记录支持按模特筛选。 */
  personId?: string;
  personName?: string;
  /** 网页试衣选中的姿势不是原图时，附在最后一张图的同一人原始全身照，只作身份参考。 */
  identityReference?: AssetRef;
  garmentImages: GarmentImageSpec[];
  options?: CaseOptions;
  notes?: string;
}

export type RunStatus = 'succeeded' | 'failed';

/** 托管模式 runs 表里的状态：reserved 表示已预留额度、调用尚未结束。 */
export type StoredRunStatus = RunStatus | 'reserved';

/** 从 runs 表读出的记录：预留中/中断的尝试没有完整 summary，只保证这几个基础字段。 */
export type StoredRunRecord = Omit<RunRecord, 'kind' | 'status'> & {
  kind?: RunKind;
  status: StoredRunStatus;
};

/** 一次付费调用的类型：试衣、姿势生成、照片视觉解析、单品图重生成、OOTD 多拍、OOTD 精灵动图、手动版型核对修正。 */
export type RunKind = 'tryon' | 'pose' | 'vision' | 'garment' | 'shot' | 'sprite' | 'shape';

export interface ProviderRunResult {
  status: RunStatus;
  providerTaskId?: string;
  resultUrl?: string;
  submitLatencyMs?: number;
  totalLatencyMs: number;
  rawSubmit?: unknown;
  rawFinal?: unknown;
  usage?: unknown;
  error?: string;
}

export interface TryonStageSummary {
  /** 1-based 步骤序号。 */
  index: number;
  garmentLabels: string[];
  status: RunStatus;
  estimatedCostCny: number;
  actualCostCny?: number;
  durationMs: number;
  providerTaskId?: string;
  error?: string;
  blueprintUsed?: boolean;
}

export interface RunRecord {
  kind?: 'tryon';
  runId: string;
  caseId: string;
  /** 网页试衣选中的模特 id 与名称；写进 summary_json，供历史结果按模特筛选与展示。 */
  personId?: string;
  personName?: string;
  provider: ProviderName;
  mode: 'single' | 'outfit';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  estimatedCostCny: number;
  /** 中转返回的实际扣费（元）；没有时（gemini 协议等）由 estimatedCostCny 兜底。 */
  actualCostCny?: number;
  providerTaskId?: string;
  resultFile?: string;
  error?: string;
  estimatedSummary: string;
  notes?: string;
  /** 本次是否把版型蓝图作为参考图发给模型。 */
  blueprintUsed?: boolean;
  /** 蓝图因图片数量上限没放进去时的原因。 */
  blueprintSkipped?: string;
  /** 多步试衣的总步数；单步记录没有该字段。 */
  stageCount?: number;
  /** 多步试衣每一步的费用/耗时摘要；不含图片。 */
  stages?: TryonStageSummary[];
  /** 生成后用视觉模型核对版型的结果；未启用/无法判断时可能没有。 */
  shapeCheck?: ShapeCheckSummary;
  /** 按校验差异做的一次定向修补；没触发时没有。 */
  shapeRepair?: ShapeRepairSummary;
  /** 本次试衣实际使用的出图尺寸；老记录或非 relay 记录没有。 */
  imageSize?: ImageSize;
}

export interface ShapeCheckSummary {
  status: 'pass' | 'mismatch' | 'unverifiable';
  checkedFields: string[];
  unverifiableFields?: string[];
  mismatches: Array<{ field: string; expected: string; observed: string; label?: string }>;
  reason?: string;
  costCny?: number;
}

export interface ShapeRepairSummary {
  attempted: boolean;
  status: 'succeeded' | 'failed' | 'skipped';
  fields: string[];
  error?: string;
  costCny?: number;
}

/** 姿势生成一次尝试的记录；和试衣记录共用账本。 */
export interface PoseRunRecord {
  kind: 'pose';
  runId: string;
  modelId: string;
  presetId: string;
  /** 记录当时使用的生成风格，便于区分保留原图和白底棚拍。 */
  style?: 'original' | 'studio';
  provider: 'relay';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  estimatedCostCny: number;
  /** 中转返回的实际扣费（元）；没有时（gemini 协议等）由 estimatedCostCny 兜底。 */
  actualCostCny?: number;
  providerTaskId?: string;
  resultFile?: string;
  error?: string;
  estimatedSummary: string;
}

/** OOTD 多拍一次场景生成的记录；独立于模特姿势库，和试衣记录共用账本。 */
export interface ShotRunRecord {
  kind: 'shot';
  runId: string;
  sourceRunId: string;
  sceneId: string;
  label?: string;
  provider: 'relay';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  estimatedCostCny: number;
  /** 中转返回的实际扣费（元）；没有时由 estimatedCostCny 兜底。 */
  actualCostCny?: number;
  providerTaskId?: string;
  resultFile?: string;
  error?: string;
  estimatedSummary: string;
}

/** OOTD 某张多拍图的精灵动图一次生成尝试；和试衣记录共用账本。 */
export interface OotdSpriteRunRecord {
  kind: 'sprite';
  runId: string;
  sourceRunId: string;
  /** 所属搭配集；旧数据或外部调用可能没有。 */
  setId?: string;
  /** 目标多拍图槽位（如 shot-1 / shot-street）。 */
  slot: string;
  label: string;
  provider: 'relay';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  estimatedCostCny: number;
  /** 中转返回的实际扣费（元）；没有时由 estimatedCostCny 兜底。 */
  actualCostCny?: number;
  providerTaskId?: string;
  resultFile?: string;
  error?: string;
  estimatedSummary: string;
  cols: number;
  rows: number;
  width?: number;
  height?: number;
}

/** 照片解析 / 单品图重生成一次尝试的记录；和试衣记录共用账本。 */
export interface WardrobeRunRecord {
  kind: 'vision' | 'garment';
  runId: string;
  provider: 'relay';
  model: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  estimatedCostCny: number;
  /** 中转返回的实际扣费（元）；没有时由 estimatedCostCny 兜底。 */
  actualCostCny?: number;
  providerTaskId?: string;
  error?: string;
  estimatedSummary: string;
  /** 视觉解析识别到的单品数。 */
  itemCount?: number;
  /** 单品图重生成的品类和颜色。 */
  subcategory?: string;
  color?: string;
  blueprintUsed?: boolean;
  shapeCheck?: ShapeCheckSummary;
  shapeRepair?: ShapeRepairSummary;
}

/** 手动“核对并修正版型”一次尝试的记录；额外费用记在本记录上，不重复计入源试衣记录。 */
export interface ShapeRunRecord {
  kind: 'shape';
  runId: string;
  sourceRunId: string;
  provider: 'relay';
  model: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RunStatus;
  estimatedCostCny: number;
  /** 视觉核对 + 修补实际扣费（元）；没有时由 estimatedCostCny 兜底。 */
  actualCostCny?: number;
  error?: string;
  estimatedSummary: string;
  shapeCheck?: ShapeCheckSummary;
  shapeRepair?: ShapeRepairSummary;
}
