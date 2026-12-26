/** 可生成的姿势预设。`prompt` 只描述姿势本身，身份/服装/背景约束由 pose-gen.ts 统一追加。 */
export interface PosePreset {
  id: string;
  /** 页面展示名。 */
  name: string;
  /** 一句话说明，弹窗里显示。 */
  note: string;
  /** 英文姿势指令，写进生图提示词。 */
  prompt: string;
  /** 只给勾选“生成棚拍套图”的模特使用；普通模特保留原背景，不提供这个预设。 */
  studioOnly?: boolean;
  /** 用户在网页上自定义的动作描述（不是内置预设）。 */
  custom?: boolean;
  /** 自定义动作的展示标签（如照片识别出的中文动作名）；未提供时由原文截断得到。 */
  customLabel?: string;
}

export const POSE_PRESETS: PosePreset[] = [
  {
    id: 'studio-front',
    name: '白底标准正面',
    note: '正对镜头，双脚略分，双臂自然下垂',
    studioOnly: true,
    prompt: 'Stand upright facing the camera in a clean, symmetrical catalog pose, feet slightly apart and both feet fully visible, arms hanging straight and relaxed at the sides, shoulders level, neutral relaxed expression.',
  },
  {
    id: 'relaxed-front',
    name: '正面自然站姿',
    note: '面向镜头，双脚自然分开，手臂放松',
    prompt: 'Stand naturally facing the camera, feet slightly apart and both feet fully visible, arms relaxed at the sides, weight evenly balanced.',
  },
  {
    id: 'side-45',
    name: '侧身 45°',
    note: '身体侧转约 45°，脸仍朝向镜头',
    prompt: 'Angle the whole body about 45 degrees to one side while turning the head back toward the camera, arms relaxed at the sides, both feet visible.',
  },
  {
    id: 'walking',
    name: '自然行走',
    note: '迈步中的瞬间，手臂自然摆动',
    prompt: 'Take one natural step forward in a relaxed walking pose, one foot slightly ahead of the other, arms swinging naturally, looking toward the camera, both feet fully visible.',
  },
  {
    id: 'hand-hip',
    name: '单手叉腰',
    note: '一只手放在腰侧，重心落在一条腿上',
    prompt: 'Place one hand lightly on the hip with the elbow out, let the other arm hang relaxed, shift the weight onto one leg, both feet visible.',
  },
  {
    id: 'weight-shift',
    name: '重心偏一侧',
    note: '重心放在一条腿上，另一条腿微微放松',
    prompt: 'Shift the body weight onto one leg with the hip slightly out, the other knee gently relaxed, shoulders loose and arms hanging naturally, both feet visible.',
  },
];

export function findPosePreset(id: string): PosePreset | undefined {
  return POSE_PRESETS.find((preset) => preset.id === id);
}

/** 自定义动作描述的最大长度（字符）；前端 POSE_CUSTOM_MAX 与 index.html 的 maxlength 需同步。 */
export const MAX_CUSTOM_POSE_PROMPT_LENGTH = 500;

/** 自定义动作在存储里的统一 presetId。 */
export const CUSTOM_POSE_PRESET_ID = 'custom';

/**
 * 用户直接从手机导入的照片姿势在存储里的 presetId。
 * 故意不放进 POSE_PRESETS：findPosePreset 查不到它，AI 生成/任务接口不会接受它，也不占用预设去重。
 */
export const IMPORTED_POSE_PRESET_ID = 'imported';

/** 外部传入的自定义动作标签最大长度（如照片识别出的中文动作名）。 */
export const MAX_CUSTOM_POSE_LABEL_LENGTH = 20;

function normalizeLabelText(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

/**
 * 把用户在网页上输入的动作描述包成一个伪预设，交给和内置预设相同的生成流程。
 * label 可选：提供时作为展示标签（截断到 20 字，不报错）；未提供时沿用原文前 12 字 + 省略号。
 * 空描述或超长抛中文错误，由调用方转成 4xx。
 */
export function makeCustomPosePreset(raw: string, label?: string): PosePreset {
  const text = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('请填写自定义动作描述');
  if (text.length > MAX_CUSTOM_POSE_PROMPT_LENGTH) {
    throw new Error(`自定义动作描述不能超过 ${MAX_CUSTOM_POSE_PROMPT_LENGTH} 个字符`);
  }
  const supplied = normalizeLabelText(label).slice(0, MAX_CUSTOM_POSE_LABEL_LENGTH);
  const display = supplied || (text.length > 12 ? `${text.slice(0, 12)}…` : text);
  return {
    id: CUSTOM_POSE_PRESET_ID,
    name: `自定义：${display}`,
    note: text,
    prompt: text,
    custom: true,
    ...(supplied ? { customLabel: supplied } : {}),
  };
}
