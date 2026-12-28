import type { RelayConfig } from '../../config.ts';
import type { OotdIdentityReference } from '../../ootd.ts';
import { buildPoseStyleRequest, REAL_PHOTO_LINES } from '../../pose-gen.ts';
import { type PetAtlasAction, atlasAction, PET_ATLAS_FRAMES } from './layout.ts';

/** 生图使用的纯色键背景（绿幕），抠图时按这个颜色距离去背。 */
export const PET_ATLAS_KEY_COLOR = '#00B140';

const BASE_SUBJECT_LINES = [
  'The whole figure must be complete and natural: photorealistic face and body, natural hands with five fingers, natural legs and feet, no extra limbs, no missing limbs, no duplicated body parts.',
  'There must be no text, no numbers, no labels, no captions, no logos, no watermarks, no borders and no frames anywhere in the image.',
];

const BASE_IDENTITY_LINES = [
  'Image 2 is a close-up facial-detail reference of the same person, supplied as a facial-features reference only — not a body, pose, hairstyle, outfit or scene reference. Use Image 2 only for the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone. Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2.',
];

/**
 * 标准底图：从来源图编辑出正面全身、双臂微离躯干、色键纯色背景的规范站姿，
 * 之后所有动作行都以它为 Image 1 锁定身份与服装。
 */
export function buildAtlasBasePrompt(identity?: OotdIdentityReference): string {
  return [
    'Edit Image 1 into ONE canonical full-body reference photograph of the exact same person wearing the exact same outfit.',
    'The person stands facing the camera in a neutral front-facing standing pose, arms slightly away from the torso with hands relaxed at the sides, legs together and feet fully visible.',
    'Show the complete figure from head to toe, centred in the frame, with a little headroom above the hair and a little space below the feet; the figure must fill most of the image height.',
    'Use a solid flat chroma background of exact colour ' + PET_ATLAS_KEY_COLOR + ' edge to edge, evenly lit, with no gradient, no vignette, no floor, no horizon, no shadow cast on the background and no props or scenery.',
    'Keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories, layering, colours, patterns and fabric details exactly as shown in Image 1. Do not add, remove, replace, recolour or restyle any garment, shoe or accessory.',
    'Use clean, even studio lighting with natural skin and fabric textures.',
    ...(identity ? BASE_IDENTITY_LINES : []),
    ...REAL_PHOTO_LINES,
    ...BASE_SUBJECT_LINES,
  ].join('\n');
}

const ROW_FRAMING_LINES = [
  'Edit Image 1. Turn Image 1 into ONE single photographic action strip of exactly eight photographs arranged in 4 equal-width columns and 2 equal-height rows; the grid fills the whole 3:2 landscape image edge to edge with no outer margin. Each cell is a vertical portrait photograph, and the eight cells sit directly next to each other. Read the cells left to right, top row first, then the bottom row.',
  'All eight cells show the exact same person and the exact same outfit as Image 1: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories, layering, colours, patterns, logos and fabric details exactly unchanged. Do not add, remove, replace, recolour or restyle anything.',
  'All eight cells use the same camera position, lens, distance, lighting and scale as Image 1. Keep the subject centred and the complete figure from head to toe inside every cell at the same scale and on the same foot line, fully visible in each cell. If needed, draw each figure slightly smaller than in Image 1 so the whole action stays comfortably inside its cell.',
  'Inside every cell keep a generous, completely empty chroma-green safety margin on all four sides: the figure should occupy roughly 70–75% of the cell height and stay inside the central 80% of the cell, with clear green space above the hair, below the feet and on both sides. Hair, hands, elbows, knees, feet, shoes and clothing must never touch, cross or approach any cell border, even in leaning, waving, running or review poses.',
  'Every cell uses a solid flat chroma-key background of exact colour ' + PET_ATLAS_KEY_COLOR + ', identical to Image 1, with no gradient, no floor line, no shadow cast on the background, no props and no scenery.',
  'There must be no borders, no frames, no gutters, no grid lines, no divider lines, no text, no numbers, no labels, no logos and no watermarks anywhere in the image.',
  'Each figure must stay entirely inside its own cell: no body part may touch or cross a cell border, no figure is cropped by a cell edge, and nothing from one cell may appear in a neighbouring cell.',
  'Keep anatomy natural in every cell: no extra limbs, no duplicated arms or legs, no extra fingers, no missing limbs, no swapped faces.',
  'Effects are strictly limited: no shadows, no glow, no motion lines, no afterimages, no speed lines, no blur, no dust, no sparks, no floating icons or symbols, no speech bubbles, no props that are not part of the character.',
];

function actionSemantics(name: string): string {
  switch (name) {
    case 'waving':
      return 'show the wave through the arm and hand pose only, keeping the raised hand no wider than the head and well away from cell borders, with no wave lines or motion marks';
    case 'jumping':
      return 'show vertical motion through body position only, with no shadow, dust or ground effects';
    case 'running-right':
      return "the character must face and travel toward the viewer's right, with a clearly alternating running stride and opposite arm swing while keeping the stride compact inside the cell";
    case 'running':
      return 'this is not literal running, show active task work, processing, thinking, scanning or busy focused effort';
    case 'review':
      return 'show a curious and watchful look through gentle head turns, gaze and one compact hand held close to the brow with the elbow tucked near the body, keeping the whole pose well inside the cell; do not add props';
    case 'failed':
      return 'show a disappointed, sad and tired expression through posture, lowered head and shoulders; do not add floating symbols';
    case 'waiting':
      return 'show a patient, expectant look through small shifts of weight, gaze and a gentle head tilt';
    default:
      return 'show quiet idle breathing and subtle weight shifts with a calm neutral expression';
  }
}

function actionSummary(action: PetAtlasAction): string {
  const tail = action.loop
    ? 'The eight poses must progress smoothly and the last pose should lead naturally back to the first for a clean loop.'
    : 'The eight poses must progress smoothly from the neutral pose and finish settled in a natural end pose.';
  return `${action.name.toUpperCase()}: ${actionSemantics(action.name)}. ${tail}`;
}

function cellLines(action: PetAtlasAction): string[] {
  const rows = ['top row', 'bottom row'];
  return action.frames.map((frame, index) => {
    const row = rows[Math.floor(index / 4)];
    const col = (index % 4) + 1;
    return `Cell ${index + 1} (${row}, column ${col}): ${frame}.`;
  });
}

export interface AtlasRowPromptOptions {
  retry?: number;
  problems?: readonly string[];
}

/** 单个动作行：4×2 共 8 格，Image 1 为标准底图。 */
export function buildAtlasRowPrompt(actionName: string, options: AtlasRowPromptOptions = {}): string {
  const action = atlasAction(actionName);
  if (action.mirrorOf) throw new Error(`动作 ${actionName} 由 ${action.mirrorOf} 镜像派生，不单独生成`);
  if (action.frames.length !== PET_ATLAS_FRAMES) {
    throw new Error(`动作 ${action.name} 的帧描述数量应为 ${PET_ATLAS_FRAMES}`);
  }
  const lines = [
    ...ROW_FRAMING_LINES,
    actionSummary(action),
    ...cellLines(action),
    'Within one action only the pose, hands, head angle and a slight natural change of expression may change between cells; the identity, outfit, scale and background must stay identical.',
    ...REAL_PHOTO_LINES,
  ];
  if (options.retry && options.retry > 0 && options.problems && options.problems.length > 0) {
    lines.push(
      'Leave a wider empty green margin around every figure; redraw any cell where hair, hands, feet, clothing or other body parts touched or came close to a cell border, keeping the full figure smaller and centred inside its cell with clear green space on all four sides.',
      `The previous attempt was rejected: ${options.problems.join('; ')}. Fix these problems in this attempt.`,
    );
  }
  return lines.join('\n');
}

/** 底图请求：Image 1 = 来源图，Image 2 = 可选面部细节；2K 2:3。 */
export function buildAtlasBaseRequest(
  shot: { bytes: Buffer; mime: string },
  relay: RelayConfig,
  identity?: OotdIdentityReference,
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildAtlasBasePrompt(identity),
    [
      { image: shot, label: 'scene' },
      ...(identity ? [{ image: identity, label: 'identity' }] : []),
    ],
    relay,
    { resolution: '2K', aspectRatio: '2:3' },
  );
}

/** 动作行请求：Image 1 = 标准底图；2K 3:2（4 列 × 2 行每格约 3:4）。 */
export function buildAtlasRowRequest(
  actionName: string,
  base: { bytes: Buffer; mime: string },
  relay: RelayConfig,
  options: AtlasRowPromptOptions = {},
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildAtlasRowPrompt(actionName, options),
    [{ image: base, label: 'source' }],
    relay,
    { resolution: '2K', aspectRatio: '3:2' },
  );
}
