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
