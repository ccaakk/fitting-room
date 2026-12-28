import type { ImageSize } from '../../sizes.ts';

/**
 * 一张 8 列 × 5 行动作表（40 格）：待机 4 帧 + momoyu 标准 8 个动作
 * （挥手 / 跳跃 / 向左跑 / 向右跑 / 忙碌 / 等待 / 张望 / 沮丧），只调用 1 次生图。
 * 抠图走内部 matte 服务（本地 rembg），不产生外部生图/视觉请求。
 */
export const PET_ACTION_COLS = 8;
export const PET_ACTION_ROWS = 5;
export const PET_ACTION_CELLS = PET_ACTION_COLS * PET_ACTION_ROWS;
/** 归一化后的整表尺寸：8×5 格、每格 250×400（1:1 方图）。 */
export const PET_ACTION_SHEET_W = 2000;
export const PET_ACTION_SHEET_H = 2000;
export const PET_ACTION_CELL_W = PET_ACTION_SHEET_W / PET_ACTION_COLS;
export const PET_ACTION_CELL_H = PET_ACTION_SHEET_H / PET_ACTION_ROWS;
export const PET_ACTION_SHEET_SIZE: ImageSize = { resolution: '2K', aspectRatio: '1:1' };
export const PET_ACTION_RECIPE = 'pet-action-sheet-v2';

export const PET_ACTIONS = [
  {
    name: 'idle',
    frames: [
      'relaxed neutral standing pose facing the camera, arms relaxed at the sides',
      'weight shifts onto one leg, shoulders relax, head turns very slightly toward the camera',
      'subtle head tilt and a small relaxed shift of the hips, hands stay at the sides',
      'returns smoothly to the starting neutral standing pose',
    ],
  },
  {
    name: 'waving',
    frames: [
      'raises one hand to shoulder height, palm open toward the camera, starting a friendly wave',
      'waves the raised hand outward to one side with a small smile',
      'waves the raised hand inward to the other side, still smiling',
      'lowers the hand back toward the neutral standing pose',
    ],
  },
  {
    name: 'jumping',
    frames: [
      'slight crouch preparing to jump, knees bent and arms drawn back a little',
      'pushes off the ground, body rising with arms lifting outward',
      'airborne at the top of a small joyful jump, legs slightly tucked and arms up',
      'soft landing with bent knees, returning toward the neutral stance',
    ],
  },
  {
    name: 'run_left',
    frames: [
      "turns the body toward the viewer's left and starts a run, front knee lifting and arms bent in a running posture, facing and moving left",
      "mid-stride running toward the viewer's left in profile, one leg driving forward and the opposite arm swinging forward",
      'pushes off the ground running left, trailing leg extended behind and arms in a lively running swing',
      "lands on the next foot still running toward the viewer's left, knees bent and arms swinging, ready to repeat",
    ],
  },
  {
    name: 'run_right',
    frames: [
      "turns the body toward the viewer's right and starts a run, front knee lifting and arms bent in a running posture, facing and moving right",
      "mid-stride running toward the viewer's right in profile, one leg driving forward and the opposite arm swinging forward",
      'pushes off the ground running right, trailing leg extended behind and arms in a lively running swing',
      "lands on the next foot still running toward the viewer's right, knees bent and arms swinging, ready to repeat",
    ],
  },
  {
    name: 'running',
    frames: [
      'leans slightly forward with a brisk, busy posture, elbows bent and hands moving quickly as if handling tasks, focused determined expression',
      'takes a quick hurried step in place, hands busy at chest height as if typing or sorting several things at once, brow slightly furrowed',
      'keeps bustling on the spot with a small quick step, arms bent and working quickly, looking down at the task',
      'busy motion winds down slightly, still leaning forward with hands moving, returning toward the standing pose',
    ],
  },
  {
    name: 'waiting',
    frames: [
      'looks slightly to one side with a patient, expectant expression, arms relaxed',
      'turns the gaze to the other side as if waiting for someone, hands still relaxed',
      'one hand rests on the hip while looking toward the camera with a calm smile',
      'returns to the neutral standing pose',
    ],
  },
  {
    name: 'review',
    frames: [
      'leans slightly forward and looks off to one side with curious, watchful eyes, one hand raised near the brow as if shading the eyes',
      'turns the head and gaze to the other side, scanning the distance with the same hand still near the brow, alert expression',
      'stands tall and looks around toward the other side with an attentive, curious expression, hands relaxing',
      'returns to a calm standing pose looking ahead',
    ],
  },
  {
    name: 'failed',
    frames: [
      'shoulders drop and the head tilts down, mouth turning down in a disappointed frown, arms hanging limply at the sides',
      'slumps forward slightly with a heavy sigh, hands hanging, eyes lowered and brows raised in a sad expression',
      'shakes the head slowly side to side with a defeated look, shoulders hunched and arms loose',
      'looks up briefly as if hoping for something, still worried and downcast',
      'sags again with a deep sigh, head lowering and arms limp, expression sad and tired',
      'gives a small dejected shrug with palms turned up briefly, shoulders raised and brow furrowed',
      'slowly straightens up from the slump, still looking downcast and weary',
      'returns toward the neutral standing pose with a sad, tired expression',
    ],
  },
] as const;

export type PetActionName = (typeof PET_ACTIONS)[number]['name'];

export const ACTION_STEPS: Record<string, number> = {
  waving: 150,
  jumping: 110,
  run_left: 90,
  run_right: 90,
  running: 90,
  waiting: 180,
  review: 180,
  failed: 160,
};

export interface PetActionRowBlock {
  name: PetActionName;
  frames: number;
}

/**
 * 格子布局：每个 4 帧动作占半行（左半 = 列 1-4、右半 = 列 5-8），
 * 最后一行是 8 帧的 failed；行内从左到右、行间从上到下依次对应格号。
 */
export const PET_ACTION_LAYOUT: readonly (readonly PetActionRowBlock[])[] = [
  [{ name: 'idle', frames: 4 }, { name: 'waving', frames: 4 }],
  [{ name: 'jumping', frames: 4 }, { name: 'run_left', frames: 4 }],
  [{ name: 'run_right', frames: 4 }, { name: 'running', frames: 4 }],
  [{ name: 'waiting', frames: 4 }, { name: 'review', frames: 4 }],
  [{ name: 'failed', frames: 8 }],
];

export interface PetActionCellPlan {
  /** 0 起始的格子序号（行优先）。 */
  index: number;
  key: string;
  name: PetActionName;
  frame: number;
}

export function actionDefinition(name: PetActionName): (typeof PET_ACTIONS)[number] {
  const def = PET_ACTIONS.find((item) => item.name === name);
  if (!def) throw new Error(`未定义桌宠动作：${name}`);
  return def;
}

function buildCellPlan(): PetActionCellPlan[] {
  const plan: PetActionCellPlan[] = [];
  PET_ACTION_LAYOUT.forEach((blocks, row) => {
    let col = 0;
    for (const block of blocks) {
      const def = actionDefinition(block.name);
      if (def.frames.length !== block.frames) {
        throw new Error(`动作 ${block.name} 的布局帧数和描述不一致`);
      }
      for (let frame = 0; frame < block.frames; frame += 1) {
        if (col >= PET_ACTION_COLS) throw new Error(`第 ${row + 1} 行格子超出 ${PET_ACTION_COLS} 列`);
        const index = row * PET_ACTION_COLS + col;
        plan.push({ index, key: `${block.name}_${frame}`, name: block.name, frame });
        col += 1;
      }
    }
    if (col !== PET_ACTION_COLS) throw new Error(`第 ${row + 1} 行格子数不是 ${PET_ACTION_COLS}`);
  });
  if (plan.length !== PET_ACTION_CELLS) throw new Error('动作表布局格子总数不正确');
  return plan;
}

/** 40 格 → 帧键的映射（行优先，行内按动作块顺序）。 */
export const PET_ACTION_CELL_PLAN: readonly PetActionCellPlan[] = buildCellPlan();