import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractJsonRecord, wantsJsonModeRetry } from './chat-json.ts';
import { hasVisionBaseUrl, resolveVisionApiKey, visionEstimateCostCny, type AppConfig } from './config.ts';
import { asRecord, describeError, redactUrlsDeep, redactUrlsInText } from './http.ts';
import { appendLedger, ensureRunsDir, RUNS_DIR } from './ledger.ts';
import {
  OOTD_PLAN_COUNT,
  shotSlotForPlan,
  type OotdPlanComposition,
  type OotdPlanShot,
} from './looksets.ts';
import { actualRelayCost, toDataUrl } from './providers/relay-media.ts';
import {
  buildVisionChatBody,
  runChatCompletion,
  sanitizeChatRequest,
  type ChatCompletionResult,
} from './providers/relay-vision.ts';
import type { RunRecorder } from './run-store.ts';
import type { WardrobeRunRecord } from './types.ts';

const TITLE_MAX = 30;
const TEXT_FIELD_MAX = 200;
const COMPOSITION_FIELD_MAX = 120;
const COMPOSITION_FIELD_MAX_PROMPT = 1200;
const ANALYSIS_MAX = 300;
const LABEL_MAX = 12;

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeVisionRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `vision-${stamp}-${suffix}`;
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value
    .trim()
    .replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function cleanLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const label = value.trim().toUpperCase().replace(/\s+/g, ' ');
  if (!label || label.length > LABEL_MAX) return undefined;
  if (!/^[A-Z0-9]+(?:[ -][A-Z0-9]+)*$/.test(label)) return undefined;
  return label;
}

function cleanEnglishPrompt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const prompt = value
    .trim()
    .replace(/\s+/g, ' ');
  if (prompt.length < 40 || prompt.length > COMPOSITION_FIELD_MAX_PROMPT) return undefined;
  if (!/^[\x20-\x7e]+$/.test(prompt)) return undefined;
  return prompt;
}

/** 视觉模型生成的 4 个拍摄方案提示词：只决定场景、姿势、构图与光线。 */
export function buildOotdPlanPrompt(): string {
  return [
    '你是时尚摄影指导。看 Image 1 里这套已经穿好的完整穿搭，分析它的风格、色彩、廓形、材质、层次、鞋子和关键细节，然后为它设计 4 个彼此有明显区别的穿搭大片拍摄方案。',
    '每个方案只决定照片怎么拍：场景与背景、模特姿势与表情、景别/取景范围、模特在画面中的大小与位置、机位与拍摄角度、镜头感与构图、光线与色调。景别、人物占比和构图完全由你根据这套穿搭来决定，不要套用固定模板。',
    '硬性限制：画面始终只有一个人；人物身份、脸、发型、肤色、身材比例和整套服装、鞋子、配饰必须与 Image 1 完全一致，不换装、不增减衣物、不改颜色图案、不加新的配饰或手持道具。构图要保证这套穿搭仍然是画面主体并且清晰可辨。',
    '4 个方案要在场景、景别、人物占比、机位、姿势和光线上有明显差异，适合同一套穿搭的 4 张不同照片。',
    '只返回一个 JSON 对象，不要 Markdown 围栏，不要解释文字，结构必须严格如下：',
    '{"analysis":"一句中文穿搭分析（可选）","proposals":[{"title":"中文短标题","labelEn":"拉丁大写短标签","scene":"中文场景描述","pose":"中文姿势描述","composition":{"framing":"中文景别与取景","subjectScale":"中文人物在画面中的大小与位置","cameraAngle":"中文机位与角度","lensLook":"中文镜头感与构图"},"lighting":"中文光线与色调","prompt":"英文摄影说明"}]}',
    '要求：proposals 必须恰好 4 项；title、scene、pose、lighting 和各 composition 字段必须是非空中文并简洁；labelEn 是 1–12 位大写拉丁字母/数字/空格/连字符，4 个互不重复；prompt 是给图像生成模型的一整段英文摄影说明，只描述场景、姿势、景别、人物占比与位置、机位、构图、光线和摄影质感，不得要求换装、加人、加道具或加配饰，必须是单行可打印 ASCII 英文。',
  ].join('\n');
}

export type OotdPlanParseResult =
  | { ok: true; proposals: OotdPlanShot[]; analysis?: string }
  | { ok: false; error: string };

export function parseOotdPlan(text: string): OotdPlanParseResult {
  const extracted = extractJsonRecord(text);
  if (!extracted.ok) return { ok: false, error: extracted.error };
  const record = extracted.record;
  const rawProposals = Array.isArray(record.proposals) ? record.proposals : undefined;
  if (!rawProposals || rawProposals.length !== OOTD_PLAN_COUNT) {
    return { ok: false, error: `拍摄方案必须恰好 ${OOTD_PLAN_COUNT} 个` };
  }

  const proposals: OotdPlanShot[] = [];
  const labels = new Set<string>();
  const titles = new Set<string>();
  for (let index = 0; index < rawProposals.length; index += 1) {
    const raw = asRecord(rawProposals[index]);
    if (!raw) return { ok: false, error: `第 ${index + 1} 个方案格式无效` };
    const title = cleanText(raw.title, TITLE_MAX);
    const labelEn = cleanLabel(raw.labelEn);
    const scene = cleanText(raw.scene, TEXT_FIELD_MAX);
    const pose = cleanText(raw.pose, TEXT_FIELD_MAX);
    const lighting = cleanText(raw.lighting, TEXT_FIELD_MAX);
    const rawComposition = asRecord(raw.composition);
    if (!title || !labelEn || !scene || !pose || !lighting || !rawComposition) {
      return { ok: false, error: `第 ${index + 1} 个方案缺少必要字段或格式无效` };
    }
    const composition: OotdPlanComposition = {
      framing: cleanText(rawComposition.framing, COMPOSITION_FIELD_MAX) ?? '',
      subjectScale: cleanText(rawComposition.subjectScale, COMPOSITION_FIELD_MAX) ?? '',
      cameraAngle: cleanText(rawComposition.cameraAngle, COMPOSITION_FIELD_MAX) ?? '',
      lensLook: cleanText(rawComposition.lensLook, COMPOSITION_FIELD_MAX) ?? '',
    };
    if (!composition.framing || !composition.subjectScale || !composition.cameraAngle || !composition.lensLook) {
      return { ok: false, error: `第 ${index + 1} 个方案的构图字段不完整` };
    }
    const prompt = cleanEnglishPrompt(raw.prompt);
    if (!prompt) return { ok: false, error: `第 ${index + 1} 个方案的英文摄影说明无效` };
    if (labels.has(labelEn)) return { ok: false, error: `方案短标签重复：${labelEn}` };
    if (titles.has(title)) return { ok: false, error: `方案标题重复：${title}` };
    labels.add(labelEn);
    titles.add(title);
    proposals.push({
      id: `plan-${index + 1}`,
      slot: shotSlotForPlan(index),
      title,
      labelEn,
      scene,
      pose,
      composition,
      lighting,
      prompt,
    });
  }

  const analysis = cleanText(record.analysis, ANALYSIS_MAX);
  return { ok: true, proposals, ...(analysis ? { analysis } : {}) };
}

export interface OotdPlanSource {
  bytes: Buffer;
  mime: string;
}

export type OotdPlanExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ChatCompletionResult>;

export interface OotdPlanInput {
  source: OotdPlanSource;
  config: AppConfig;
  execute?: OotdPlanExecutor;
  runsDir?: string;
  recordLedger?: (record: WardrobeRunRecord) => void;
  recorder?: RunRecorder;
}

export interface OotdPlanOutcome {
  proposals: OotdPlanShot[];
  analysis?: string;
  record?: WardrobeRunRecord;
  error?: string;
}

/** 调视觉模型分析穿搭并生成 4 个拍摄方案；失败时返回错误，不降级成固定场景。 */
export async function generateOotdPlan(input: OotdPlanInput): Promise<OotdPlanOutcome> {
  const { config } = input;
  const visionModel = config.relay.visionModel?.trim();
  if (!visionModel || !resolveVisionApiKey(config.relay) || !hasVisionBaseUrl(config.relay)) {
    return { proposals: [], error: '未配置视觉模型或地址，无法分析穿搭生成拍摄方案' };
  }

  const estimatedCostCny = visionEstimateCostCny(config.relay);
  const runId = makeVisionRunId();
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  input.recorder?.reserve({
    runId,
    kind: 'vision',
    provider: 'relay',
    model: visionModel,
    unitCostCny: estimatedCostCny,
    estimatedCostCny,
    startedAt,
  });

  const runsRoot = input.runsDir ?? RUNS_DIR;
  if (input.runsDir) mkdirSync(runsRoot, { recursive: true });
  else ensureRunsDir();
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const prompt = buildOotdPlanPrompt();
  const imageDataUrl = toDataUrl(input.source.bytes, input.source.mime);
  const execute = input.execute ?? runChatCompletion;
  let result: ChatCompletionResult = { status: 'failed', totalLatencyMs: 0, error: '未执行' };
  let parsed: OotdPlanParseResult = { ok: false, error: '未执行' };

  try {
    let body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl });
    writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
    result = await execute(config, body);
    if (wantsJsonModeRetry(result)) {
      body = buildVisionChatBody({ model: visionModel, prompt, imageDataUrl, jsonMode: false });
      writeJson(join(runDir, 'request.json'), sanitizeChatRequest(body));
      result = await execute(config, body);
    }
    if (result.status === 'succeeded') {
      parsed = parseOotdPlan(result.content ?? '');
      if (!parsed.ok) result = { ...result, status: 'failed', error: parsed.error };
    }
  } catch (error) {
    result = { status: 'failed', totalLatencyMs: Date.now() - startedAtMs, error: describeError(error) };
  }

  const error = result.error ? redactUrlsInText(result.error) : undefined;
  writeJson(
    join(runDir, 'response.json'),
    redactUrlsDeep({
      providerTaskId: result.providerTaskId,
      status: result.status,
      usage: result.usage,
      error,
      raw: result.rawFinal ?? result.rawSubmit,
    }),
  );

  const proposals = parsed.ok ? parsed.proposals : [];
  const record: WardrobeRunRecord = {
    kind: 'vision',
    runId,
    provider: 'relay',
    model: visionModel,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAtMs,
    status: result.status,
    estimatedCostCny,
    actualCostCny: actualRelayCost(result.usage),
    providerTaskId: result.providerTaskId,
    error,
    estimatedSummary: `OOTD 拍摄方案 ${proposals.length} 个 · ${visionModel}`,
    itemCount: proposals.length,
  };
  writeJson(join(runDir, 'summary.json'), record);
  if (input.recorder) input.recorder.settle(record);
  else (input.recordLedger ?? appendLedger)(record);

  if (!parsed.ok) {
    return { proposals: [], record, error: `${error ?? parsed.error}` };
  }
  return {
    proposals: parsed.proposals,
    ...(parsed.analysis ? { analysis: parsed.analysis } : {}),
    record,
  };
}
