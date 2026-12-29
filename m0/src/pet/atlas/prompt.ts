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

const ROW_FRAMING_LINES = [
  'Edit Image 1. Turn Image 1 into ONE single photographic action strip of exactly eight photographs arranged in 4 equal-width columns and 2 equal-height rows; the grid fills the whole 3:2 landscape image edge to edge with no outer margin. Each cell is a vertical portrait photograph, and the eight cells sit directly next to each other. Read the cells left to right, top row first, then the bottom row.',
  'All eight cells show the exact same person and the exact same outfit as Image 1: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories, layering, colours, patterns, logos and fabric details exactly unchanged. Do not add, remove, replace, recolour or restyle anything.',
  'All eight cells use the same camera position, lens, distance, lighting and scale as Image 1. Keep the subject centred and the complete figure from head to toe inside every cell at the same scale and on the same foot line, fully visible in each cell. If needed, draw each figure slightly smaller than in Image 1 so the whole action stays comfortably inside its cell.',
  'Inside every cell keep a generous, completely empty chroma-green safety margin on all four sides: the figure should occupy roughly 70–75% of the cell height and stay inside the central 80% of the cell, with clear green space above the hair, below the feet and on both sides. Hair, hands, elbows, knees, feet, shoes and clothing must never touch, cross or approach any cell border, even in leaning, waving, running or review poses.',
  'Every cell uses a solid flat chroma-key background of exact colour ' + PET_ATLAS_KEY_COLOR + ', identical to Image 1, with no gradient, no floor line, no shadow cast on the background, no props and no scenery.',
  'Keep the chroma green strictly behind the figure: no green rim light, glow, reflection, spill or bright green fringe on the person. Keep shoe soles, heels, hair, hands and clothing edges clean and free of green pixels, and do not add green items that are not already part of Image 1.',
  'There must be no borders, no frames, no gutters, no grid lines, no divider lines, no text, no numbers, no labels, no logos and no watermarks anywhere in the image.',
  'Each figure must stay entirely inside its own cell: no body part may touch or cross a cell border, no figure is cropped by a cell edge, and nothing from one cell may appear in a neighbouring cell.',
  'Keep anatomy natural in every cell: no extra limbs, no duplicated arms or legs, no extra fingers, no missing limbs, no swapped faces.',
  'Effects are strictly limited: no shadows, no glow, no motion lines, no afterimages, no speed lines, no blur, no dust, no sparks, no floating icons or symbols, no speech bubbles, no props that are not part of the character.',
];

function runningStrideRule(actionName: string): string | undefined {
  if (actionName === 'running-right') {
    return "STRIDE PATTERN for this row: draw the eight cells strictly A, B, A, B, A, B, A, B. Pose A has the right leg bent forward with the left arm forward and the right arm back; pose B is the exact opposite, with the left leg bent forward, the right arm swinging forward across the front of the torso, and the left arm pulled back behind the hip — the left arm must not stay forward. Use a front three-quarter running view toward the viewer's right: the character runs to the right, the chest and the front of the torso are partly visible to the camera at about 30–45 degrees (not a back view and not a flat side profile), and the face and gaze point right. Every cell keeps the same viewing angle, camera distance, figure size and foot line from cell 1 to cell 8; do not zoom, reframe or change angle. Every step is short and compact with bent knees and both feet under the hips — no extended lunges. Never draw two consecutive cells with the same pose. On every pose B cell the right arm swings forward in front of the torso while the left arm stays behind the hip; the trailing left arm may be partly hidden by the body and must never be brought forward to keep it visible. Both hands must never be in front of the torso at the same time.";
  }
  if (actionName === 'running-left') {
    return "STRIDE PATTERN for this row: draw the eight cells strictly A, B, A, B, A, B, A, B. Pose A has the left leg bent forward with the right arm forward and the left arm back; pose B is the exact opposite, with the right leg bent forward, the left arm swinging forward across the front of the torso, and the right arm pulled back behind the hip — the right arm must not stay forward. Use a front three-quarter running view toward the viewer's left: the character runs to the left, the chest and the front of the torso are partly visible to the camera at about 30–45 degrees (not a back view and not a flat side profile), and the face and gaze point left. Every cell keeps the same viewing angle, camera distance, figure size and foot line from cell 1 to cell 8; do not zoom, reframe or change angle. Every step is short and compact with bent knees and both feet under the hips — no extended lunges. Never draw two consecutive cells with the same pose. On every pose B cell the left arm swings forward in front of the torso while the right arm stays behind the hip; the trailing right arm may be partly hidden by the body and must never be brought forward to keep it visible. Both hands must never be in front of the torso at the same time.";
  }
  return undefined;
}

const RUNNING_STRIDE_FINAL_CHECK = 'Final check before finishing: the eight cells must read A, B, A, B, A, B, A, B. Cell 1 and cell 2 must show opposite legs and opposite arms; every neighboring pair must swap both the leading leg and the forward arm. In every cell the two hands must never both be in front of the torso; on every B cell the trailing arm must stay behind the hip, partly hidden by the body if needed, and must never be moved forward to keep it visible. Every cell must use the front three-quarter running view toward the required direction, keep the same viewing angle, camera distance, figure size and foot line, and stay short and compact with bent knees and feet under the body. Redraw any cell that faces the camera straight on, turns its back to the camera, changes scale or angle, extends the stride, or repeats the previous pose.';

function actionSummary(action: PetAtlasAction): string {
  const semantics = action.name === 'running-right'
    ? "front three-quarter running view toward the viewer's right, strictly alternating pose A (right leg forward, left arm forward, right arm back) and pose B (left leg forward, right arm forward across the torso, left arm back behind the hip) with short compact bent-knee steps"
    : action.name === 'running-left'
      ? "front three-quarter running view toward the viewer's left, strictly alternating pose A (left leg forward, right arm forward, left arm back) and pose B (right leg forward, left arm forward across the torso, right arm back behind the hip) with short compact bent-knee steps"
      : atlasActionSemantics(action.name);
  const tail = action.loop
    ? 'The eight poses must progress smoothly and the last pose should lead naturally back to the first for a clean loop.'
    : 'The eight poses must progress smoothly from the neutral pose and finish settled in a natural end pose.';
  return `${action.name.toUpperCase()}: ${semantics}. ${tail}`;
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
  /** 追加动作时可选的用户补充要求（中文或英文一句话），限长 500 字。 */
  extraPrompt?: string;
  /** 动作行生图分辨率：480 母版用 2K，960 母版用 4K。 */
  resolution?: '2K' | '4K';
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
  const retryProblems = options.retry && options.retry > 0 && options.problems && options.problems.length > 0
    ? retryProblemsForAction(action.name, options.problems)
    : [];
  if (retryProblems.length > 0) {
    lines.push(
      'Leave a wider empty green margin around every figure; redraw any cell where hair, hands, feet, clothing or other body parts touched or came close to a cell border, keeping the full figure smaller and centred inside its cell with clear green space on all four sides.',
      `The previous attempt was rejected: ${retryProblems.join('; ')}. Fix these problems in this attempt.`,
    );
  }
  const extra = typeof options.extraPrompt === 'string' ? options.extraPrompt.trim().slice(0, 500) : '';
  if (extra) lines.push(`Additional direction from the user: ${extra}`);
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
    { resolution: options.resolution ?? '2K', aspectRatio: '3:2' },
  );
}
