import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RUNS_DIR } from '../ledger.ts';
import { runRelayRequest } from '../providers/relay-media.ts';
import { findPetActionJob, findPetActionJobByRequest, startPetActionJob, type PetActionJobSnapshot } from './action-jobs.ts';
import { appendActionsToAtlas } from './append-actions.ts';
import { ATLAS_APPEND_ACTION_NAMES, ATLAS_APPEND_LABELS, PET_ATLAS_MAX_ROWS } from './atlas/layout.ts';
import { createCostTracker } from './atlas/rows.ts';
import { assertPetAtlasReady } from './atlas/runtime.ts';
import { PetHttpError } from './http-error.ts';
import { mattePetPng } from './matte.ts';
import { petSkinPayload } from './presenter.ts';
import type { PetHttpContext, PetServicePort } from './routes.ts';
import { getPetSkin, petSkinBasePath } from './skins.ts';

/** 客户端轮询间隔建议（毫秒）：每个动作行生图需数十秒。 */
const ACTION_JOB_POLL_AFTER_MS = 2000;
const PROMPT_MAX_CHARS = 500;
const REQUEST_ID_MAX_CHARS = 64;

function makeActionRunId(skinId: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '-').replace('Z', '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return `petact-${skinId.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}-${suffix}`;
}

function parseRequestId(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new PetHttpError('缺少 requestId', 400);
  if (text.length > REQUEST_ID_MAX_CHARS) {
    throw new PetHttpError(`requestId 过长（最多 ${REQUEST_ID_MAX_CHARS} 个字符）`, 400);
  }
  return text;
}

function parseActions(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new PetHttpError('actions 必须是非空数组', 400);
  const actions: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !ATLAS_APPEND_ACTION_NAMES.includes(entry)) {
      throw new PetHttpError(
        `不支持的动作：${String(entry)}（可选：${ATLAS_APPEND_ACTION_NAMES.join('、')}）`,
        400,
      );
    }
    if (!actions.includes(entry)) actions.push(entry);
  }
  return actions;
}

function parsePrompt(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new PetHttpError('prompt 必须是字符串', 400);
  const text = raw.trim().slice(0, PROMPT_MAX_CHARS);
  return text || undefined;
}

function sendAccepted(ctx: PetHttpContext, job: PetActionJobSnapshot, requestId: string): void {
  ctx.sendJson(202, {
    jobId: job.jobId,
    skinId: job.skinId,
    actions: [...job.actions],
    requestId,
    status: job.status,
    pollAfterMs: ACTION_JOB_POLL_AFTER_MS,
    progress: { ...job.progress },
    ...(job.message ? { message: job.message } : {}),
  });
}

/**
 * POST /api/pet/skins/:id/actions：给已生成成功的图集皮肤追加动作（dance/eat/sleep）。
 * requestId 幂等：重复提交返回同一任务；同皮肤在途任务只允许一个，其它请求 409。
 */
export async function startPetSkinActions(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
  id: string,
): Promise<void> {
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  const body = await ctx.readJsonObject();
  const requestId = parseRequestId(body.requestId);
  const actions = parseActions(body.actions);
  const prompt = parsePrompt(body.prompt);

  // 幂等重放优先于「动作已存在」检查：网络重试同一个 requestId 要拿到原来的任务。
  const existing = findPetActionJobByRequest(petsDir, id, requestId);
  if (existing) {
    sendAccepted(ctx, existing, requestId);
    return;
  }
  if (record.status !== 'succeeded') {
    throw new PetHttpError('这个桌宠皮肤还没生成成功，请先完成生成后再追加动作', 409);
  }
  if (record.render?.kind !== 'atlas' || record.renderKind !== 'atlas') {
    throw new PetHttpError('只有图集皮肤支持追加动作', 409);
  }
  if (!petSkinBasePath(petsDir, id)) {
    throw new PetHttpError('这个桌宠皮肤缺少标准底图（较旧版本生成），请重新生成后再追加动作', 409);
  }
  for (const name of actions) {
    if (record.actions[name]?.length) {
      throw new PetHttpError(`这个桌宠皮肤已经有「${ATLAS_APPEND_LABELS[name] ?? name}」动作了`, 409);
    }
  }
  const tracks = record.render.tracks ?? {};
  const lastRow = Object.values(tracks).reduce((max, track) => Math.max(max, track.row), -1);
  if (lastRow + 1 + actions.length > PET_ATLAS_MAX_ROWS) {
    throw new PetHttpError(`动作数量已达上限（图集最多 ${PET_ATLAS_MAX_ROWS} 行）`, 409);
  }
  assertPetAtlasReady(port.config, { matte: !port.atlasRuntime?.matte });
  port.assertQuota(actions.length);

  const runsRoot = port.runsDir ?? RUNS_DIR;
  mkdirSync(runsRoot, { recursive: true });
  const runDir = join(runsRoot, makeActionRunId(id));
  mkdirSync(runDir, { recursive: true });
  const outcome = startPetActionJob({
    petsDir,
    skinId: id,
    actions,
    requestId,
    run: async (report) => {
      const current = getPetSkin(petsDir, id);
      if (!current) throw new Error('桌宠皮肤不存在');
      const result = await appendActionsToAtlas({
        petsDir,
        skinId: id,
        record: current,
        actions,
        ...(prompt ? { prompt } : {}),
        config: port.config,
        runsDir: runDir,
        execute: port.atlasRuntime?.execute ?? runRelayRequest,
        matte: port.atlasRuntime?.matte ?? ((png: Buffer) => mattePetPng(png)),
        costs: createCostTracker(),
        onProgress: report,
      });
      return {
        bundleSha256: result.bundleSha256,
        bundleBytes: result.bundleBytes,
        skin: petSkinPayload(result.record),
      };
    },
  });
  if (outcome.status === 'busy') {
    throw new PetHttpError('这个桌宠皮肤正在生成动作，等它完成后再试', 409);
  }
  sendAccepted(ctx, outcome.job, requestId);
}

/** GET /api/pet/skins/:id/action-jobs/:jobId：查询追加动作后台任务快照（成功时附最新皮肤 payload）。 */
export function getPetSkinActionJob(
  ctx: PetHttpContext,
  petsDir: string,
  id: string,
  jobId: string,
): void {
  const job = findPetActionJob(petsDir, id, jobId);
  if (!job) throw new PetHttpError('没有这个动作生成任务', 404);
  ctx.sendJson(200, job);
}