/**
 * 桌宠精灵图集布局（对齐 OpenAI Codex hatch-pet / DeepSeek dsh-pet 的 8×9 规格）：
 * 8 列 × 9 行、单格 192×208、整图 1536×1872，每行一个动作、每行 8 帧。
 * 行序固定：idle, running-right, running-left, waving, jumping, failed, waiting, running, review。
 */
export const PET_ATLAS_COLS = 8;
export const PET_ATLAS_ROWS = 9;
export const PET_ATLAS_FRAMES = 8;
export const PET_ATLAS_CELL_W = 192;
export const PET_ATLAS_CELL_H = 208;
export const PET_ATLAS_W = PET_ATLAS_COLS * PET_ATLAS_CELL_W;
export const PET_ATLAS_H = PET_ATLAS_ROWS * PET_ATLAS_CELL_H;

/** 单个动作行生图：3:2 横图，4 列 × 2 行共 8 格，单格 512×684（3:4）。 */
export const PET_ATLAS_ROW_COLS = 4;
export const PET_ATLAS_ROW_ROWS = 2;
export const PET_ATLAS_ROW_W = 2048;
export const PET_ATLAS_ROW_H = 1368;
export const PET_ATLAS_ROW_CELL_W = PET_ATLAS_ROW_W / PET_ATLAS_ROW_COLS;
export const PET_ATLAS_ROW_CELL_H = PET_ATLAS_ROW_H / PET_ATLAS_ROW_ROWS;

export interface PetAtlasAction {
  /** 图集行名（对齐 Codex / dsh-pet 的轨道名）。 */
  name: string;
  /** momoyu 桌面端动作键；idle 单独进 idle_cycle，其余进 actions。 */
  momoyuName: string;
  /** 8 帧姿态描述，按从左到右顺序。 */
  frames: readonly string[];
  stepMs: number;
  loop: boolean;
  /** 该行不由生图产出，而是镜像另一行（逐帧水平翻转）。 */
  mirrorOf?: string;
}

export const PET_ATLAS_ACTIONS: readonly PetAtlasAction[] = [
  {
    name: 'idle',
    momoyuName: 'idle',
    stepMs: 240,
    loop: true,
    frames: [
      'relaxed neutral standing pose facing the camera, arms relaxed at the sides, looking straight ahead',
      'starts to breathe in, shoulders lifting very slightly, weight settling onto both feet',
      'chest expands with the breath, head lifting a tiny amount, arms still relaxed',
      'begins to exhale, shoulders easing down, a gentle blink',
      'weight shifts subtly onto one leg, hips barely swaying, hands stay at the sides',
      'head tilts a very small amount toward the camera, relaxed half-smile',
      'weight shifts back toward center, shoulders settling, calm gaze forward',
      'returns smoothly to the starting neutral standing pose, completing the loop',
    ],
  },
  {
    name: 'running-right',
    momoyuName: 'run_right',
    stepMs: 90,
    loop: true,
    frames: [
      "Pose A in a front three-quarter running view toward the viewer's right: right leg bent forward, left arm forward, right arm back, short compact step under the body",
      'Pose B, the opposite of Pose A, same front three-quarter view: left leg bent forward, right arm swinging forward across the front of the torso, left arm back behind the hip (partly hidden by the body is fine), short compact step',
      "Pose A again, front three-quarter view toward the viewer's right: right leg bent under the body, left arm forward, right arm back, short compact step",
      'Pose B again, same front three-quarter view: left leg bent under the body, right arm forward across the front of the torso, left arm back behind the hip (partly hidden by the body is fine), short compact step',
      "Pose A again, supporting, front three-quarter view: right leg bent under the hips, left arm forward, right arm back, short compact step",
      'Pose B again, supporting, same front three-quarter view: left leg bent under the hips, right arm forward across the front of the torso, left arm back behind the hip (partly hidden by the body is fine), short compact step',
      "Pose A again, pushing off close under the body, front three-quarter view: right leg bent, left arm forward, right arm back, short compact step",
      'Pose B again, pushing off close under the body, same front three-quarter view: left leg bent, right arm forward across the front of the torso, left arm back behind the hip (partly hidden by the body is fine), short compact step, ready to loop',
    ],
  },
  {
    name: 'running-left',
    momoyuName: 'run_left',
    stepMs: 90,
    loop: true,
    mirrorOf: 'running-right',
    frames: [
      "Pose A in a front three-quarter running view toward the viewer's left: left leg bent forward, right arm forward, left arm back, short compact step under the body",
      'Pose B, the opposite of Pose A, same front three-quarter view: right leg bent forward, left arm swinging forward across the front of the torso, right arm back behind the hip (partly hidden by the body is fine), short compact step',
      "Pose A again, front three-quarter view toward the viewer's left: left leg bent under the body, right arm forward, left arm back, short compact step",
      'Pose B again, same front three-quarter view: right leg bent under the body, left arm forward across the front of the torso, right arm back behind the hip (partly hidden by the body is fine), short compact step',
      "Pose A again, supporting, front three-quarter view: left leg bent under the hips, right arm forward, left arm back, short compact step",
      'Pose B again, supporting, same front three-quarter view: right leg bent under the hips, left arm forward across the front of the torso, right arm back behind the hip (partly hidden by the body is fine), short compact step',
      "Pose A again, pushing off close under the body, front three-quarter view: left leg bent, right arm forward, left arm back, short compact step",
      'Pose B again, pushing off close under the body, same front three-quarter view: right leg bent, left arm forward across the front of the torso, right arm back behind the hip (partly hidden by the body is fine), short compact step, ready to loop',
    ],
  },
  {
    name: 'waving',
    momoyuName: 'waving',
    stepMs: 150,
    loop: false,
    frames: [
      'neutral standing pose with one arm starting to lift, hand beginning to rise toward shoulder height',
      'raises the hand up beside the head, palm open toward the camera, starting a friendly wave',
      'waves the raised hand outward to one side, small smile, other arm relaxed',
      'waves the raised hand back toward the head, wrist tilted, still smiling',
      'waves the raised hand outward again with a lively wrist motion',
      'waves the raised hand inward once more, shoulder relaxed and face cheerful',
      'starts lowering the raised hand back down toward the side, smile easing',
      'returns smoothly to the neutral standing pose with both arms relaxed at the sides',
    ],
  },
  {
    name: 'jumping',
    momoyuName: 'jumping',
    stepMs: 110,
    loop: false,
    frames: [
      'neutral standing pose, about to prepare a jump',
      'slight crouch preparing to jump, knees bent and arms drawn back a little',
      'deepens the crouch, body compressing, arms swinging back',
      'pushes off the ground, body rising with arms lifting outward',
      'airborne at the top of a small joyful jump, legs slightly tucked and arms up',
      'starts to descend with arms still raised, legs extending toward the ground',
      'soft landing with bent knees, arms coming down, returning toward the stance',
      'straightens up from the landing into the neutral standing pose',
    ],
  },
  {
    name: 'failed',
    momoyuName: 'failed',
    stepMs: 160,
    loop: false,
    frames: [
      'shoulders drop and the head tilts down, mouth turning down in a disappointed frown, arms hanging limply',
      'slumps forward slightly with a heavy sigh, hands hanging, eyes lowered and brows raised',
      'shakes the head slowly toward one side with a defeated look, shoulders hunched',
      'shakes the head toward the other side, arms loose, expression downcast',
      'looks up briefly as if hoping for something, still worried and sad',
      'sags again with a deep sigh, head lowering and arms limp, expression tired',
      'gives a small dejected shrug with palms turned up briefly, brow furrowed',
      'slowly straightens back toward the neutral standing pose, still a little weary',
    ],
  },
  {
    name: 'waiting',
    momoyuName: 'waiting',
    stepMs: 180,
    loop: true,
    frames: [
      'neutral standing pose, then glances slightly to one side with a patient, expectant expression',
      'keeps looking to that side, head tilted a little, arms relaxed',
      'turns the gaze slowly toward the camera, calm and attentive',
      'turns the gaze to the other side as if waiting for someone, hands still relaxed',
      'shifts weight onto one leg, one hand resting lightly near the hip',
      'looks back toward the camera with a calm, patient smile',
      'relaxes the stance, both arms at the sides, gaze forward again',
      'returns to the neutral starting pose, completing the loop',
    ],
  },
  {
    name: 'running',
    momoyuName: 'running',
    stepMs: 90,
    loop: true,
    frames: [
      'leans slightly forward with a brisk, busy posture, elbows bent and hands moving quickly as if handling tasks, focused expression',
      'hands busy at chest height as if typing or sorting several things at once, brow slightly furrowed',
      'takes a quick hurried step in place, arms working quickly, looking down at the task',
      'leans further into the task, hands moving fast, shoulders slightly raised',
      'straightens a little while still bustling, eyes scanning side to side',
      'quick small step again, hands busy at chest height, determined look',
      'busy motion winds down slightly, still leaning forward with hands moving',
      'returns toward the busy starting pose, completing the loop',
    ],
  },
  {
    name: 'review',
    momoyuName: 'review',
    stepMs: 180,
    loop: false,
    frames: [
      'neutral standing pose, then leans slightly forward and looks off to one side with curious, watchful eyes',
      'raises one hand near the brow as if shading the eyes, scanning the distance',
      'turns the head and gaze slightly further to one side, alert expression',
      'turns the head and gaze toward the other side, hand still near the brow',
      'stands a little taller and scans the other direction with an attentive look',
      'lowers the hand slowly, still glancing around curiously',
      'faces forward again, curious expression easing into a calm look',
      'returns to a calm neutral standing pose looking straight ahead',
    ],
  },
];

/** 需要调用生图的动作行（running-left 由 running-right 镜像派生）。 */
export const ATLAS_GENERATED_ACTIONS: readonly string[] = PET_ATLAS_ACTIONS
  .filter((action) => !action.mirrorOf)
  .map((action) => action.name);

export function atlasAction(name: string): PetAtlasAction {
  const action = PET_ATLAS_ACTIONS.find((item) => item.name === name);
  if (!action) throw new Error(`未定义图集动作：${name}`);
  return action;
}

/** 动作语义的唯一来源：生图提示词与视觉质检提示词共用，避免两边口径漂移。 */
export function atlasActionSemantics(name: string): string {
  switch (name) {
    case 'waving':
      return 'show the wave through the arm and hand pose only, keeping the raised hand no wider than the head and well away from cell borders, with no wave lines or motion marks';
    case 'jumping':
      return 'show vertical motion through body position only, with no shadow, dust or ground effects';
    case 'running-right':
      return "the character is shown in a front three-quarter running view toward the viewer's right: the character runs to the right, the chest and the front of the torso are partly visible to the camera, and the face and gaze point right, with short, compact bent-knee strides kept small inside the cell and the leading leg switching on every cell: in odd-numbered cells (1, 3, 5, 7) the character's right leg (the near leg) leads with the left arm (the far arm) forward, and in even-numbered cells (2, 4, 6, 8) the character's left leg (the far leg) leads with the right arm (the near arm) swinging forward across the front of the torso while the left arm (the far arm) is pulled back behind the hip. The leading leg and forward arm must swap between every pair of consecutive cells, with the two hands never both in front of the torso; the trailing arm may be partly hidden behind the hip. Camera distance, viewing angle, figure size and foot line stay identical across all eight cells, with no long extended lunges";
    case 'running-left':
      return "the character is shown in a front three-quarter running view toward the viewer's left: the character runs to the left, the chest and the front of the torso are partly visible to the camera, and the face and gaze point left, with short, compact bent-knee strides kept small inside the cell and the leading leg switching on every cell: in odd-numbered cells (1, 3, 5, 7) the character's left leg (the near leg) leads with the right arm (the far arm) forward, and in even-numbered cells (2, 4, 6, 8) the character's right leg (the far leg) leads with the left arm (the near arm) swinging forward across the front of the torso while the right arm (the far arm) is pulled back behind the hip. The leading leg and forward arm must swap between every pair of consecutive cells, with the two hands never both in front of the torso; the trailing arm may be partly hidden behind the hip. Camera distance, viewing angle, figure size and foot line stay identical across all eight cells, with no long extended lunges";
    case 'running':
      return 'this is not literal running, show active task work, processing, thinking, scanning or busy focused effort, with quick small steps in place and busy hands at chest height; legs mostly straight and close together, with no large running stride or arm swing, are expected and acceptable';
    case 'review':
      return 'show a curious and watchful look through gentle head turns, gaze and one compact hand held close to the brow with the elbow tucked near the body, keeping the whole pose well inside the cell; scanning and watching are enough and no props are required';
    case 'failed':
      return 'show a disappointed, sad and tired expression through posture, lowered head and shoulders; do not add floating symbols';
    case 'waiting':
      return 'show a patient, expectant look through small shifts of weight, gaze and a gentle head tilt';
    default:
      return 'show quiet idle breathing and subtle weight shifts with a calm neutral expression';
  }
}

/** momoyu 兼容包的帧键：run_right_0 … idle_7。 */
export function atlasFrameKey(actionName: string, frame: number): string {
  const action = atlasAction(actionName);
  if (!Number.isInteger(frame) || frame < 0 || frame >= PET_ATLAS_FRAMES) {
    throw new Error(`帧序号越界：${actionName}#${frame}`);
  }
  return `${action.momoyuName}_${frame}`;
}

export interface AtlasCellRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 第 row 行、第 col 帧在图集中的像素矩形（行 0 为 idle）。 */
export function atlasCellRect(row: number, col: number): AtlasCellRect {
  if (!Number.isInteger(row) || row < 0 || row >= PET_ATLAS_ROWS) {
    throw new Error(`图集行号越界：${row}`);
  }
  if (!Number.isInteger(col) || col < 0 || col >= PET_ATLAS_COLS) {
    throw new Error(`图集列号越界：${col}`);
  }
  return {
    left: col * PET_ATLAS_CELL_W,
    top: row * PET_ATLAS_CELL_H,
    width: PET_ATLAS_CELL_W,
    height: PET_ATLAS_CELL_H,
  };
}

export interface PetAtlasTrack {
  row: number;
  frames: number;
  stepMs: number;
  loop: boolean;
}

/** 写进 atlas.json 的轨道表：动作名 → 行号/帧数/步进/是否循环。 */
export function petAtlasTracks(): Record<string, PetAtlasTrack> {
  const tracks: Record<string, PetAtlasTrack> = {};
  PET_ATLAS_ACTIONS.forEach((action, row) => {
    tracks[action.name] = {
      row,
      frames: PET_ATLAS_FRAMES,
      stepMs: action.stepMs,
      loop: action.loop,
    };
  });
  return tracks;
}
