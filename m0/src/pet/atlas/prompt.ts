import type { RelayConfig } from '../../config.ts';
import type { OotdIdentityReference } from '../../ootd.ts';
import { buildPoseStyleRequest, REAL_PHOTO_LINES } from '../../pose-gen.ts';
import {
  type PetAtlasAction,
  atlasAction,
  atlasActionSemantics,
  PET_ATLAS_FRAMES,
} from './layout.ts';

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

const ROW_GRID_LINE = 'Edit Image 1. Turn Image 1 into ONE single photographic action strip of exactly eight photographs arranged in 4 equal-width columns and 2 equal-height rows; the grid fills the whole 3:2 landscape image edge to edge with no outer margin. Each cell is a vertical portrait photograph, and the eight cells sit directly next to each other. Read the cells left to right, top row first, then the bottom row.';
const HALF_GRID_LINE = 'Edit Image 1. Turn Image 1 into ONE single photographic action strip of exactly four photographs arranged in 2 equal-width columns and 2 equal-height rows; the grid fills the whole 3:4 portrait image edge to edge with no outer margin. Each cell is a vertical portrait photograph, and the four cells sit directly next to each other. Read the cells left to right, top row first, then the bottom row.';
const FRAMING_COMMON_LINES = [
  'All cells in the image show the exact same person and the exact same outfit as Image 1: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories, layering, colours, patterns, logos and fabric details exactly unchanged. Do not add, remove, replace, recolour or restyle anything.',
  'All cells use the same camera position, lens, distance, lighting and scale as Image 1. Keep the subject centred and the complete figure from head to toe inside every cell at the same scale and on the same foot line, fully visible in each cell. If needed, draw each figure slightly smaller than in Image 1 so the whole action stays comfortably inside its cell.',
  'Inside every cell keep a generous, completely empty chroma-green safety margin on all four sides: the figure should occupy roughly 70–75% of the cell height and stay inside the central 80% of the cell, with clear green space above the hair, below the feet and on both sides. Hair, hands, elbows, knees, feet, shoes and clothing must never touch, cross or approach any cell border, even in leaning, waving, running or review poses.',
  'Every cell uses a solid flat chroma-key background of exact colour ' + PET_ATLAS_KEY_COLOR + ', identical to Image 1, with no gradient, no floor line, no shadow cast on the background, no props and no scenery.',
  'There must be no borders, no frames, no gutters, no grid lines, no divider lines, no text, no numbers, no labels, no logos and no watermarks anywhere in the image.',
  'Each figure must stay entirely inside its own cell: no body part may touch or cross a cell border, no figure is cropped by a cell edge, and nothing from one cell may appear in a neighbouring cell.',
  'Keep anatomy natural in every cell: no extra limbs, no duplicated arms or legs, no extra fingers, no missing limbs, no swapped faces.',
  'Effects are strictly limited: no shadows, no glow, no motion lines, no afterimages, no speed lines, no blur, no dust, no sparks, no floating icons or symbols, no speech bubbles, no props that are not part of the character.',
];
const ROW_FRAMING_LINES = [ROW_GRID_LINE, ...FRAMING_COMMON_LINES];
const HALF_FRAMING_LINES = [HALF_GRID_LINE, ...FRAMING_COMMON_LINES];

function runningStrideRule(actionName: string): string | undefined {
  if (actionName === 'running-right') {
    return "Running stride rule for this row: cells 1–4 show the first stride led by the character's right leg (the near leg), with the left arm (the far arm) forward and the right arm back. Cells 5–8 show the second stride led by the character's left leg (the far leg), with the right arm (the near arm) forward and the left arm back. The leading leg and the forward arm must both swap between cells 1–4 and cells 5–8; never keep the same leg leading or the same hand forward all the way through the row.";
  }
  if (actionName === 'running-left') {
    return "Running stride rule for this row: cells 1–4 show the first stride led by the character's left leg (the near leg), with the right arm (the far arm) forward and the left arm back. Cells 5–8 show the second stride led by the character's right leg (the far leg), with the left arm (the near arm) forward and the right arm back. The leading leg and the forward arm must both swap between cells 1–4 and cells 5–8; never keep the same leg leading or the same hand forward all the way through the row.";
  }
  return undefined;
}

const RUNNING_STRIDE_FINAL_CHECK = 'Final check before drawing cells 5–8: compare each of cells 5–8 with cells 1–4. Cell 5 must show the opposite leading leg and opposite forward arm from cell 1; cell 6 must differ from cell 2 in the same way. If cells 5–8 would copy the leg positions or arm positions of cells 1–4, redraw them with the legs and arms swapped.';

function actionSummary(action: PetAtlasAction): string {
  const tail = action.loop
    ? 'The eight poses must progress smoothly and the last pose should lead naturally back to the first for a clean loop.'
    : 'The eight poses must progress smoothly from the neutral pose and finish settled in a natural end pose.';
  return `${action.name.toUpperCase()}: ${atlasActionSemantics(action.name)}. ${tail}`;
}

function cellLines(action: PetAtlasAction, columns = 4, start = 0, count = action.frames.length): string[] {
  const rows = ['top row', 'bottom row'];
  const lines: string[] = [];
  for (let index = start; index < start + count; index += 1) {
    const local = index - start;
    const row = rows[Math.floor(local / columns)];
    const col = (local % columns) + 1;
    lines.push(`Cell ${index + 1} (${row}, column ${col}): ${action.frames[index]}.`);
  }
  return lines;
}

export interface AtlasRowPromptOptions {
  retry?: number;
  problems?: readonly string[];
}

const LITERAL_RUNNING_DEMAND_PATTERNS: readonly RegExp[] = [
  /\b(?:no|without|lack(?:s|ing)?|unclear|absent)\b[^.;]*\b(?:running|run|stride|strides|arm\s+swings?)\b/i,
  /\b(?:arm\s+swings?|running|run|stride|strides)\b[^.;]*\b(?:absent|missing|unclear|not\s+(?:visible|clear|shown|present))\b/i,
  /\bnot\b[^.;]*\b(?:running|run|running\s+pose|running\s+stance)\b/i,
  /\binstead\s+of\b[^.;]*\b(?:running|run)\b/i,
  /\balternat(?:e|es|ing|ed)\b[^.;]*\b(?:running|run|stride|strides)\b/i,
  /\b(?:running|run)\s+(?:stride|strides|pose|motion|action)\b/i,
  /\bmore\b[^.;]*\b(?:running|run)\b/i,
  /\blegs?\b[^.;]*\b(?:straight|close\s+together|together|stiff|rigid)\b/i,
];

const ACTUAL_DEFECT_SIGNALS = /\b(?:identity|face|facial|hairstyle|hair|outfit|clothing|clothes|uniform|shoes?|accessor(?:y|ies)|duplicat(?:e|ed|ion|ions)|extra\s+(?:limb|arm|leg|hand|finger|head|foot|feet)|missing\s+(?:limb|arm|leg|hand|finger|head|foot|feet)|(?:limb|arm|leg|hand|finger|head|foot|feet)\b[^.;]*\b(?:missing|duplicated|extra|detached|deformed|distorted)|torn|deform(?:ed|ity)?|distort(?:ed|ion)?|anatom(?:y|ical)|proportion|cut\s+off|cropp(?:ed|ing)|border|edge|spill(?:ing|s)?|neighbou?r(?:ing)?|other\s+cell|green|chroma|fringe|background|blur(?:ry|red)?|smear(?:ed|ing)?|artifact|wrong\s+direction|detach(?:ed|ing)?|disconnect(?:ed)?|floating)\b/i;

/**
 * 旧版质检会按字面跑步要求拒绝“忙碌”行；重试时不要把这种与动作定义直接矛盾的句子
 * 送回生图提示词。只处理 running，含真实缺陷的句子原样保留。
 */
export function retryProblemsForAction(actionName: string, problems: readonly string[]): string[] {
  if (actionName !== 'running') return [...problems];
  return problems.filter((problem) => {
    const demandsLiteralRunning = LITERAL_RUNNING_DEMAND_PATTERNS.some((pattern) => pattern.test(problem));
    return !demandsLiteralRunning || ACTUAL_DEFECT_SIGNALS.test(problem);
  });
}

function pushRetryLines(lines: string[], actionName: string, options: AtlasRowPromptOptions): void {
  const retryProblems = options.retry && options.retry > 0 && options.problems && options.problems.length > 0
    ? retryProblemsForAction(actionName, options.problems)
    : [];
  if (retryProblems.length === 0) return;
  lines.push(
    'Leave a wider empty green margin around every figure; redraw any cell where hair, hands, feet, clothing or other body parts touched or came close to a cell border, keeping the full figure smaller and centred inside its cell with clear green space on all four sides.',
    `The previous attempt was rejected: ${retryProblems.join('; ')}. Fix these problems in this attempt.`,
  );
}

/** 单个动作行：4×2 共 8 格，Image 1 为标准底图。 */
export function buildAtlasRowPrompt(actionName: string, options: AtlasRowPromptOptions = {}): string {
  const action = atlasAction(actionName);
  if (action.mirrorOf) throw new Error(`动作 ${actionName} 由 ${action.mirrorOf} 镜像派生，不单独生成`);
  if (action.frames.length !== PET_ATLAS_FRAMES) {
    throw new Error(`动作 ${action.name} 的帧描述数量应为 ${PET_ATLAS_FRAMES}`);
  }
  const strideRule = runningStrideRule(action.name);
  const lines = [
    ...ROW_FRAMING_LINES,
    actionSummary(action),
    ...(strideRule ? [strideRule] : []),
    ...cellLines(action),
    ...(strideRule ? [RUNNING_STRIDE_FINAL_CHECK] : []),
    'Within one action only the pose, hands, head angle and a slight natural change of expression may change between cells; the identity, outfit, scale and background must stay identical.',
    ...REAL_PHOTO_LINES,
  ];
  pushRetryLines(lines, action.name, options);
  return lines.join('\n');
}

export type AtlasRunningHalf = 'first' | 'second';

const FIRST_HALF_FINAL_CHECK = 'Before finishing, verify all four cells show the same first stride — the right leg leading and the left arm forward — with no cell switching to the other leg or the other arm.';
const SECOND_HALF_FINAL_CHECK = 'Before finishing, compare every cell with the corresponding cell in Image 2. Each cell here must show the opposite leading leg (the left leg) and the opposite forward arm (the right arm) from Image 2. If any cell copies Image 2\'s right-leg lead or left-arm-forward pose, redraw that cell with both limbs swapped.';

/** 字面跑步行拆成前后两张 2×2：第一张 cells 1–4，第二张 cells 5–8 并参考第一张换腿换手。 */
export function buildAtlasRunningHalfPrompt(
  actionName: string,
  half: AtlasRunningHalf,
  options: AtlasRowPromptOptions = {},
): string {
  const action = atlasAction(actionName);
  if (action.name !== 'running-right') {
    throw new Error(`动作 ${actionName} 不支持分半生成，只有 running-right 使用前后半程生图`);
  }
  const start = half === 'first' ? 0 : 4;
  const summary = half === 'first'
    ? "RUNNING-RIGHT — FIRST HALF: the character faces and travels toward the viewer's right. This image contains only cells 1–4, the first stride: the character's right leg (the near leg) leads in every cell, with the left arm (the far arm) forward and the right arm back."
    : "RUNNING-RIGHT — SECOND HALF: the character faces and travels toward the viewer's right. This image contains only cells 5–8, the second stride, which must swap both limbs from the first half: the character's left leg (the far leg) leads in every cell, with the right arm (the near arm) forward and the left arm back.";
  const referenceLines = half === 'second'
    ? [
        'Image 2 is the already-generated first half of this running row, showing cells 1–4 with the right leg leading and the left arm forward. Use Image 2 only to see which leg and arm were leading and to keep the same scale; do not copy its pose.',
        'In this image, every cell 5–8 must show the opposite stride from its matching cell in Image 2: swap the leading leg and the forward arm so the left leg leads and the right arm swings forward. Cell 5 must differ from Image 2\'s cell 1, cell 6 from cell 2, cell 7 from cell 3 and cell 8 from cell 4.',
      ]
    : [];
  const lines = [
    ...HALF_FRAMING_LINES,
    summary,
    ...referenceLines,
    ...cellLines(action, 2, start, 4),
    half === 'first' ? FIRST_HALF_FINAL_CHECK : SECOND_HALF_FINAL_CHECK,
    'Within one action only the pose, hands, head angle and a slight natural change of expression may change between cells; the identity, outfit, scale and background must stay identical.',
    ...REAL_PHOTO_LINES,
  ];
  pushRetryLines(lines, action.name, options);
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

/** 跑步半程请求：第一张只用底图，第二张额外带第一张成品作 Image 2；2K 3:4（2×2 四格）。 */
export function buildAtlasRunningHalfRequest(
  actionName: string,
  half: AtlasRunningHalf,
  base: { bytes: Buffer; mime: string },
  firstHalf: { bytes: Buffer; mime: string } | undefined,
  relay: RelayConfig,
  options: AtlasRowPromptOptions = {},
): Record<string, unknown> {
  if (half === 'second' && !firstHalf) {
    throw new Error('跑步第二半程请求需要第一半程成品作为 Image 2');
  }
  return buildPoseStyleRequest(
    buildAtlasRunningHalfPrompt(actionName, half, options),
    [
      { image: base, label: 'source' },
      ...(firstHalf ? [{ image: firstHalf, label: 'pose-reference' }] : []),
    ],
    relay,
    { resolution: '2K', aspectRatio: '3:4' },
  );
}
