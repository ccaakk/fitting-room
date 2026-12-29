import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describeError } from '../../http.ts';
import { analyzeAlpha } from '../frame.ts';
import { buildPoseStyleRequest, downloadGenerated } from '../../pose-gen.ts';
import { rowGenerationSpec } from '../canvas.ts';
import type { ProviderRunResult } from '../../types.ts';
import { assessAtlasCell, cutoutAtlasCell } from './chroma.ts';
import { PET_ATLAS_ROW_CELL_H, PET_ATLAS_ROW_CELL_W } from './layout.ts';
import { PET_ATLAS_MAX_ROW_RETRIES } from './plan.ts';
import { PET_ATLAS_KEY_COLOR } from './prompt.ts';
import { AtlasRowError, type AtlasRowResult, type AtlasRowTask } from './row-types.ts';
import { RUNNING_ROW_ACTION, type RunningSlotName } from './running-slots.ts';

/**
 * 跑步右向行改为“单帧姿势生成 + 代码交替拼接”：
 * 图像模型只负责把一张单帧画对，8 格的 A/B 交替由这里固定拼装，不再让模型数格子。
 */

type RunningPoseKind = 'A' | 'B';

interface RunningPoseSlot {
  name: RunningSlotName;
  kind: RunningPoseKind;
  variant: 1 | 2;
}

const RUNNING_POSE_SLOTS: readonly RunningPoseSlot[] = [
  { name: 'A1', kind: 'A', variant: 1 },
  { name: 'B1', kind: 'B', variant: 1 },
  { name: 'A2', kind: 'A', variant: 2 },
  { name: 'B2', kind: 'B', variant: 2 },
];

export function runningPoseSlot(name: RunningSlotName): RunningPoseSlot {
  const slot = RUNNING_POSE_SLOTS.find((item) => item.name === name);
  if (!slot) throw new Error(`未知的跑步单帧：${name}`);
  return slot;
}

const COMMON_LINES = [
  'Edit Image 1 into ONE full-body photograph of the same person wearing the same outfit, in a single running pose.',
  "Show the complete figure from head to toe, centred in the frame with clear empty space above the hair, below the feet and on both sides. The person runs toward the viewer's right in a front three-quarter view: the chest and the front of the torso are partly visible to the camera at about 30–45 degrees (not a back view, not a flat side profile), and the face and gaze point right.",
  'Keep the hairstyle, hair colour, face, body proportions, clothing, shoes and accessories exactly as in Image 1.',
  `Use a solid flat chroma background of exact colour ${PET_ATLAS_KEY_COLOR} edge to edge, evenly lit, with no gradient, no shadow cast on the background, no props and no scenery.`,
  'No text, no numbers, no labels, no borders, no frames, no motion lines, no glow, no blur, no extra limbs and no duplicated body parts.',
];

const POSE_LINES: Record<RunningPoseKind, string> = {
  A: "Pose A: the character's right leg is the leading leg — its foot is planted forward under the body on the viewer's left side of the image; the character's left leg is the trailing leg — its foot is lifted behind the body on the viewer's right side. The character's left arm is the forward arm — bent in front of the chest on the viewer's right side; the character's right arm is the trailing arm — hanging back behind the hip on the viewer's left side. The forward arm is clearly visible in front of the torso; the trailing arm stays behind the hip — partly hidden by the body is fine and it must never be brought forward. The two hands must never both be in front of the torso. Keep the step short and compact with bent knees and both feet under the hips, no extended lunge.",
  B: "Pose B: the character's left leg is the leading leg — its foot is planted forward under the body on the viewer's right side of the image; the character's right leg is the trailing leg — its foot is lifted behind the body on the viewer's left side. The character's right arm is the forward arm — bent in front of the chest on the viewer's left side; the character's left arm is the trailing arm — hanging back behind the hip on the viewer's right side. The forward arm is clearly visible in front of the torso; the trailing arm stays behind the hip — partly hidden by the body is fine and it must never be brought forward. The two hands must never both be in front of the torso. Keep the step short and compact with bent knees and both feet under the hips, no extended lunge.",
};

const VARIANT_2_LINE =
  'This is a slightly different phase of the same running stride: keep the same arm and leg sides, with the knees a little more bent and the feet a little closer together.';

export function buildRunningPosePrompt(
  slot: { kind: RunningPoseKind; variant: 1 | 2 },
  problems: readonly string[] = [],
): string {
  const lines = [...COMMON_LINES, POSE_LINES[slot.kind]];
  if (slot.variant === 2) lines.push(VARIANT_2_LINE);
  if (problems.length > 0) {
    lines.push(`The previous attempt was rejected: ${problems.join('; ')}. Fix these problems in this attempt.`);
  }
  return lines.join('\n');
}

export function buildRunningPoseRequest(
  slot: { kind: RunningPoseKind; variant: 1 | 2 },
  base: { bytes: Buffer; mime: string },
  relay: AtlasRowTask['config']['relay'],
  problems: readonly string[] = [],
  options: { resolution?: '2K' | '4K' } = {},
): Record<string, unknown> {
  return buildPoseStyleRequest(
    buildRunningPosePrompt(slot, problems),
    [{ image: base, label: 'source' }],
    relay,
    { resolution: options.resolution ?? '2K', aspectRatio: '2:3' },
  );
}

/** 把四张单帧统一到同一比例和脚底基线，避免 A/B 之间人物忽大忽小或上下跳；单格尺寸随母版变化。 */
export async function normalizeRunningFrames(
  frames: readonly Buffer[],
  cellW: number = PET_ATLAS_ROW_CELL_W,
  cellH: number = PET_ATLAS_ROW_CELL_H,
): Promise<Buffer[]> {
  const analyses = await Promise.all(frames.map((frame) => analyzeAlpha(frame)));
  const maxWidth = Math.max(...analyses.map((item) => item.bbox.right - item.bbox.left));
  const maxHeight = Math.max(...analyses.map((item) => item.bbox.bottom - item.bbox.top));
  const scale = Math.min(
    (cellH * 0.74) / maxHeight,
    (cellW * 0.8) / maxWidth,
  );
  const baselineY = Math.round(cellH * 0.9);
  const result: Buffer[] = [];
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index]!;
    const analysis = analyses[index]!;
    const pad = 2;
    const left = Math.max(0, analysis.bbox.left - pad);
    const top = Math.max(0, analysis.bbox.top - pad);
    const right = Math.min(analysis.width, analysis.bbox.right + pad);
    const bottom = Math.min(analysis.height, analysis.bbox.bottom + pad);
    const width = right - left;
    const height = bottom - top;
    const scaledWidth = Math.max(1, Math.round(width * scale));
    const scaledHeight = Math.max(1, Math.round(height * scale));
    const resized = await sharp(frame)
      .extract({ left, top, width, height })
      .resize({ width: scaledWidth, height: scaledHeight, fit: 'fill' })
      .png()
      .toBuffer();
    const leftOnCanvas = Math.round((cellW - scaledWidth) / 2);
    const topOnCanvas = baselineY - scaledHeight;
    result.push(
      await sharp({
        create: {
          width: cellW,
          height: cellH,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([{ input: resized, left: leftOnCanvas, top: topOnCanvas }])
        .png()
        .toBuffer(),
    );
  }
  return result;
}

/** 固定交替顺序：A1, B1, A2, B2, A1, B1, A2, B2。 */
export function assembleRunningRow(frames: readonly [Buffer, Buffer, Buffer, Buffer]): Buffer[] {
  const [a1, b1, a2, b2] = frames;
  return [a1, b1, a2, b2, a1, b1, a2, b2];
}

async function executeSafely(
  execute: AtlasRowTask['execute'],
  config: AtlasRowTask['config'],
  body: Record<string, unknown>,
): Promise<ProviderRunResult> {
  try {
    return await execute(config, body);
  } catch (error) {
    return { status: 'failed', totalLatencyMs: 0, error: describeError(error) };
  }
}

/** 生成一张跑步单帧并抠图质检；失败时只重试这一张，不牵连其他帧。 */
export async function generateRunningSlot(
  task: AtlasRowTask,
  slotName: RunningSlotName,
): Promise<{ png: Buffer; attempts: number }> {
  const { config } = task;
  const slot = runningPoseSlot(slotName);
  const spec = task.canvas ? rowGenerationSpec(task.canvas) : undefined;
  const dir = join(task.runDir, RUNNING_ROW_ACTION);
  mkdirSync(dir, { recursive: true });
  const maxAttempts = 1 + PET_ATLAS_MAX_ROW_RETRIES;
  let lastProblems: string[] = [];

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const attemptDir = join(dir, `attempt-${attempt + 1}`);
    mkdirSync(attemptDir, { recursive: true });
    const promptProblems = attempt === 0 ? (task.initialProblems ?? []) : lastProblems;
    const body = buildRunningPoseRequest(
      slot,
      task.base,
      config.relay,
      promptProblems,
      spec ? { resolution: spec.resolution } : {},
    );
    writeFileSync(join(attemptDir, `${slot.name}.prompt.txt`), `${buildRunningPosePrompt(slot, promptProblems)}\n`, 'utf8');
    const result = await executeSafely(task.execute, config, body);
    task.costs.add(result.usage);
    if (result.status !== 'succeeded' || !result.resultUrl) {
      lastProblems = [
        result.status !== 'succeeded'
          ? (result.error ?? `generation failed (${result.status})`)
          : 'generation returned no result url',
      ];
      continue;
    }
    try {
      const bytes = await downloadGenerated(result.resultUrl);
      writeFileSync(join(attemptDir, `${slot.name}.png`), bytes);
      const cut = await cutoutAtlasCell(bytes, { matte: task.matte });
      if (!cut.assessment.ok) {
        lastProblems = cut.assessment.problems.length > 0 ? cut.assessment.problems : ['cutout assessment failed'];
        continue;
      }
      writeFileSync(join(attemptDir, `${slot.name}-cutout.png`), cut.png);
      return { png: cut.png, attempts: attempt + 1 };
    } catch (error) {
      lastProblems = [describeError(error)];
    }
  }

  throw new AtlasRowError(
    `跑步单帧 ${slot.name} 质检不通过：${lastProblems.join('；')}（已尝试 ${maxAttempts} 次）`,
    RUNNING_ROW_ACTION,
    lastProblems.map((problem) => `${slot.name}: ${problem}`),
  );
}

async function buildRunningRowFromSlots(
  slots: readonly [Buffer, Buffer, Buffer, Buffer],
  cellW: number = PET_ATLAS_ROW_CELL_W,
  cellH: number = PET_ATLAS_ROW_CELL_H,
): Promise<{ frames?: Buffer[]; problems: string[] }> {
  try {
    const normalized = await normalizeRunningFrames(slots, cellW, cellH);
    const problems: string[] = [];
    for (let index = 0; index < normalized.length; index += 1) {
      const assessment = await assessAtlasCell(normalized[index]!);
      if (!assessment.ok) {
        problems.push(`normalized ${RUNNING_POSE_SLOTS[index]!.name}: ${assessment.problems.join('；')}`);
      }
    }
    if (problems.length > 0) return { problems };
    return { frames: assembleRunningRow(normalized as [Buffer, Buffer, Buffer, Buffer]), problems: [] };
  } catch (error) {
    return { problems: [`frame normalization failed: ${describeError(error)}`] };
  }
}

/** 4 张单帧统一比例/脚底基线并校验后按固定顺序拼成 8 帧；校验失败返回 undefined。 */
export async function assembleRunningSlots(
  slots: readonly [Buffer, Buffer, Buffer, Buffer],
  cellW?: number,
  cellH?: number,
): Promise<Buffer[] | undefined> {
  const built = await buildRunningRowFromSlots(slots, cellW, cellH);
  return built.frames;
}

export async function generateRunningAtlasRow(task: AtlasRowTask): Promise<AtlasRowResult> {
  const spec = task.canvas ? rowGenerationSpec(task.canvas) : undefined;
  const slots: Buffer[] = [];
  let attempts = 1;
  for (const slot of RUNNING_POSE_SLOTS) {
    const generated = await generateRunningSlot(task, slot.name);
    slots.push(generated.png);
    attempts = Math.max(attempts, generated.attempts);
  }
  const built = await buildRunningRowFromSlots(
    slots as [Buffer, Buffer, Buffer, Buffer],
    spec?.cellW,
    spec?.cellH,
  );
  if (!built.frames) {
    throw new AtlasRowError(
      `动作 ${RUNNING_ROW_ACTION} 质检不通过：${built.problems.join('；')}`,
      RUNNING_ROW_ACTION,
      built.problems,
    );
  }
  return { action: RUNNING_ROW_ACTION, frames: built.frames, attempts };
}
