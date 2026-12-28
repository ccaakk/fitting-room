import type { RelayConfig } from '../../config.ts';
import type { OotdIdentityReference, OotdSource } from '../../ootd.ts';
import { buildPoseStyleRequest, composePrompt, REAL_PHOTO_LINES } from '../../pose-gen.ts';
import {
  actionDefinition,
  PET_ACTION_COLS,
  PET_ACTION_LAYOUT,
  PET_ACTION_SHEET_SIZE,
  type PetActionName,
} from './layout.ts';

const PET_ACTION_SUBJECT_LINES = [
  'Every one of the forty cells must contain exactly one full-body person, photorealistic with natural hands, fingers, legs and feet.',
  'No extra people, no duplicated limbs, no extra fingers, no missing limbs; every body part and every shadow must stay inside its own cell and never cross into a neighbouring cell.',
  'There must be no borders, frames, gutters, white separators, grid lines, divider lines, numbers, labels, captions, arrows, text, logos, watermarks or collage decorations anywhere in the image.',
];

const PET_ACTION_GEOMETRY_LINES = [
  'Edit Image 1. Turn Image 1 into ONE single photographic action sheet (a contact sheet) of exactly forty photographs arranged in 8 equal-width columns and 5 equal-height rows, filling the whole square 1:1 image edge to edge with no outer margin. Each cell is a vertical portrait photograph, and the forty cells sit directly next to each other. Read the cells left to right, top row first, then the next row.',
  'All forty cells show the exact same person and the exact same outfit: keep the hairstyle, hair colour, face, body proportions, clothing, shoes, accessories, layering, colours, patterns, logos and fabric details exactly as shown in Image 1. Do not add, remove, replace, recolour or restyle any garment, shoe or accessory.',
  'All forty cells use the same camera position, lens, distance, lighting and colour grade. Use a clean, plain, evenly lit seamless studio backdrop in every cell, with no props, furniture, scenery, walls with shadows or other objects, so each figure can be cleanly cut out. Keep the subject centred, full body from head to toe with a little headroom and the same subject scale in every cell.',
];

const PET_ACTION_LAYOUT_INTRO =
  'The poses are arranged in two action blocks per row: the left half (columns 1-4) is one four-frame action and the right half (columns 5-8) is the next four-frame action; Row 5 is one continuous eight-frame FAILED sequence across all eight columns. Do not draw any lines between cells; the cells are separated only by the poses. Every figure stays in place and centred in its own cell; the running actions show the direction of travel through body orientation and leg and arm motion rather than by moving across the cell.';

function actionSummary(name: PetActionName, startCell: number): string {
  return actionDefinition(name).frames
    .map((frame, i) => `cell ${startCell + i}: ${frame}`)
    .join('; ');
}

function buildActionLine(): string {
  const rows = PET_ACTION_LAYOUT.map((blocks, row) => {
    const rowStart = row * PET_ACTION_COLS + 1;
    const rowEnd = rowStart + PET_ACTION_COLS - 1;
    if (blocks.length === 1 && blocks[0]!.frames === PET_ACTION_COLS) {
      const block = blocks[0]!;
      return `Row ${row + 1} (cells ${rowStart}-${rowEnd}) = ${block.name.toUpperCase()}: ${actionSummary(block.name, rowStart)}.`;
    }
    let next = rowStart;
    const parts = blocks.map((block, blockIndex) => {
      const start = next;
      next += block.frames;
      const label = blockIndex === 0 ? 'left half' : 'right half';
      return `${label} (cells ${start}-${start + block.frames - 1}) = ${block.name.toUpperCase()}: ${actionSummary(block.name, start)}`;
    });
    return `Row ${row + 1} (cells ${rowStart}-${rowEnd}): ${parts.join('; ')}.`;
  });
  return [
    PET_ACTION_LAYOUT_INTRO,
    ...rows,
    'Within one action only the pose, hands and a slight natural change of expression may change between cells.',
  ].join(' ');
}

const PET_ACTION_FACE_SUFFIX_BASE =
  'All forty cells show the exact same person and the exact same face; the facial features in every cell must match Image 1. This image must remain one 8-column × 5-row grid of exactly forty equal vertical portrait photographs with no borders, no grid lines, no gutters, no numbers and no text.';

const PET_ACTION_IDENTITY_LINES = [
  'Image 2 is a close-up facial-detail reference of the same person, supplied as a facial-features reference only — not a body, pose, hair, outfit or scene reference. Use Image 2 only for the facial features — face shape, facial structure, freckles, moles, skin texture, age and skin tone. Never take its pose, head angle, gaze, expression, hairstyle, hair colour, body, limbs, clothing, outfit, accessories, framing, lighting or background from Image 2.',
  "Every one of the forty cells must show the same face with facial features faithful to Image 2; the head angle, gaze and expression in each cell follow that cell's action. Never swap or blend faces between cells.",
];

export function buildPetActionSheetPrompt(identity?: OotdIdentityReference): string {
  const lines = [
    PET_ACTION_GEOMETRY_LINES[0]!,
    PET_ACTION_GEOMETRY_LINES[1]!,
    ...(identity ? PET_ACTION_IDENTITY_LINES : []),
    PET_ACTION_GEOMETRY_LINES[2]!,
    buildActionLine(),
    ...REAL_PHOTO_LINES,
  ];
  const faceSuffix = identity
    ? 'All forty cells show the exact same person and the exact same face; the facial features in every cell must match Image 2 and stay consistent with Image 1. This image must remain one 8-column × 5-row grid of exactly forty equal vertical portrait photographs with no borders, no grid lines, no gutters, no numbers and no text.'
    : PET_ACTION_FACE_SUFFIX_BASE;
  return composePrompt(lines, '', faceSuffix, PET_ACTION_SUBJECT_LINES);
}

/** Image 1 = 所选造型图；Image 2 = 模特面部细节（可选）。 */
export function buildPetActionSheetRequest(
  shot: OotdSource,
  config: RelayConfig,
  identity?: OotdIdentityReference,
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildPetActionSheetPrompt(identity),
    [
      { image: shot, label: 'scene' },
      ...(identity ? [{ image: identity, label: 'identity' }] : []),
    ],
    config,
    PET_ACTION_SHEET_SIZE,
  );
}