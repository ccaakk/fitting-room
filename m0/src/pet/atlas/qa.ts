import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { extractJsonRecord, wantsJsonModeRetry } from '../../chat-json.ts';
import { resolveVisionApiKey, visionEstimateCostCny, type AppConfig } from '../../config.ts';
import { asRecord, describeError } from '../../http.ts';
import { actualRelayCost, toDataUrl } from '../../providers/relay-media.ts';
import {
  buildVisionChatBody,
  runChatCompletion,
  type ChatCompletionResult,
} from '../../providers/relay-vision.ts';
import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_ACTIONS } from './layout.ts';

const VALID_ACTIONS = new Set(PET_ATLAS_ACTIONS.map((action) => action.name));

export const ATLAS_QA_PROMPT = [
  'You are reviewing a desktop-pet sprite atlas contact sheet that is arranged as 8 columns by 9 rows of equal cells.',
  'Each row is one action with 8 animation frames, read left to right. The row order from top to bottom is:',
  'row 1 idle, row 2 running-right, row 3 running-left, row 4 waving, row 5 jumping, row 6 failed, row 7 waiting, row 8 running, row 9 review.',
  'Check every row for: identity drift (face, hairstyle, body shape or outfit changing between frames or against the other rows), extra or missing limbs, duplicated body parts, figures cut off by a cell edge or spilling into a neighbouring cell, wrong direction (running-right must face and travel to the viewer\'s right, running-left to the viewer\'s left), action not readable from the poses, and leftover chroma-green background or heavy green fringe.',
  'Ignore harmless pixel differences in breathing and weight shift for the idle, waiting and review rows.',
  'Reply with only a JSON object: {"ok": boolean, "problems": string[], "repairRows": string[]}.',
  'List concrete problems in "problems" (one short sentence each, naming the row and cell when possible).',
  'Put in "repairRows" only the row names from this list whose whole row must be regenerated: idle, running-right, waving, jumping, failed, waiting, running, review. Use an empty array when the sheet is fine.',
].join('\n');

export interface AtlasQaVerdict {
  ok: boolean;
  problems: string[];
  repairRows: string[];
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 解析视觉模型返回的图集复核结论；只保留合法的动作行名。 */
export function parseAtlasQaVerdict(text: string): AtlasQaVerdict {
  const parsed = extractJsonRecord(text);
  if (!parsed.ok) throw new Error(`桌宠图集视觉质检结果无法解析：${parsed.error}`);
  const record = parsed.record;
  const repairRows = stringList(record.repairRows).filter((name) => VALID_ACTIONS.has(name));
  return {
    ok: record.ok === true,
    problems: stringList(record.problems),
    repairRows: [...new Set(repairRows)],
  };
}

/** 把透明图集压到中灰底上，方便视觉模型看清轮廓与残留色键。 */
export async function buildAtlasContactSheet(atlasPng: Buffer): Promise<Buffer> {
  return sharp(atlasPng)
    .flatten({ background: { r: 128, g: 128, b: 128 } })
    .png()
    .toBuffer();
}

export interface PetAtlasVisionQaOutcome {
  skipped: boolean;
  verdict?: AtlasQaVerdict;
  error?: string;
  reason?: string;
  costCny?: number;
}

/** 调视觉模型复核 contact sheet；未配置视觉模型时跳过并返回原因。 */
export async function runAtlasVisionQa(
  config: AppConfig,
  contactSheetPng: Buffer,
): Promise<PetAtlasVisionQaOutcome> {
  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel || !resolveVisionApiKey(config.relay)) {
    return { skipped: true, reason: '未配置视觉模型（RELAY_VISION_MODEL），跳过图集视觉质检' };
  }
  const imageDataUrl = toDataUrl(contactSheetPng, 'image/png');
  let body = buildVisionChatBody({ model: visionModel, prompt: ATLAS_QA_PROMPT, imageDataUrl });
  let result: ChatCompletionResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  try {
    result = await runChatCompletion(config, body);
    if (wantsJsonModeRetry(result)) {
      body = buildVisionChatBody({ model: visionModel, prompt: ATLAS_QA_PROMPT, imageDataUrl, jsonMode: false });
      result = await runChatCompletion(config, body);
    }
  } catch (error) {
    return { skipped: false, error: describeError(error) };
  }
  const costCny = result.usage !== undefined ? actualRelayCost(result.usage) : undefined;
  if (result.status !== 'succeeded') {
    return {
      skipped: false,
      error: result.error ?? '视觉模型复核失败',
      ...(costCny !== undefined ? { costCny } : {}),
    };
  }
  try {
    const verdict = parseAtlasQaVerdict(result.content ?? '');
    return { skipped: false, verdict, ...(costCny !== undefined ? { costCny } : {}) };
  } catch (error) {
    return { skipped: false, error: describeError(error), ...(costCny !== undefined ? { costCny } : {}) };
  }
}

export function atlasVisionEstimateCny(config: AppConfig): number {
  return visionEstimateCostCny(config.relay);
}

export function asAtlasVisionOutcome(
  raw: AtlasQaVerdict | PetAtlasVisionQaOutcome,
): PetAtlasVisionQaOutcome {
  const record = asRecord(raw);
  if (record && Array.isArray(record.repairRows)) {
    return { skipped: false, verdict: raw as AtlasQaVerdict };
  }
  return raw as PetAtlasVisionQaOutcome;
}

export type PetAtlasVisionFn = (
  config: AppConfig,
  contactSheetPng: Buffer,
) => Promise<AtlasQaVerdict | PetAtlasVisionQaOutcome>;

export interface QaReport {
  skipped: boolean;
  verdict?: AtlasQaVerdict;
  error?: string;
  reason?: string;
  costCny?: number;
}

export function repairActions(verdict: AtlasQaVerdict): string[] {
  const actions = new Set<string>();
  for (const name of verdict.repairRows) {
    if (name === 'running-left') actions.add('running-right');
    else if (ATLAS_GENERATED_ACTIONS.includes(name)) actions.add(name);
  }
  return [...actions];
}

/** 拼 contact sheet 并调视觉模型复核，报告写入 runDir/qa/report.json；步骤出错记录为 error 不抛出。 */
export async function evaluateAtlasQa(
  visionFn: PetAtlasVisionFn | false | undefined,
  config: AppConfig,
  atlasPng: Buffer,
  runDir: string,
): Promise<QaReport> {
  const qaDir = join(runDir, 'qa');
  mkdirSync(qaDir, { recursive: true });
  if (visionFn === false) {
    const report: QaReport = { skipped: true, reason: '已禁用图集视觉质检' };
    writeFileSync(join(qaDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return report;
  }
  const contactSheet = await buildAtlasContactSheet(atlasPng);
  writeFileSync(join(qaDir, 'contact-sheet.png'), contactSheet);
  let raw: AtlasQaVerdict | PetAtlasVisionQaOutcome;
  try {
    raw = await (visionFn ?? runAtlasVisionQa)(config, contactSheet);
  } catch (error) {
    raw = { skipped: false, error: describeError(error) };
  }
  const outcome = asAtlasVisionOutcome(raw);
  const report: QaReport = {
    skipped: outcome.skipped,
    ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
    ...(outcome.costCny !== undefined ? { costCny: outcome.costCny } : {}),
  };
  writeFileSync(join(qaDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}
