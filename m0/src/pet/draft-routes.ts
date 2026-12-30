import { describeError } from '../http.ts';
import { ATLAS_DRAFT_BASE, atlasDraftSummary, isAtlasDraftItemKey, isAtlasDraftItemReady, loadAtlasDraft, type AtlasDraftSummary } from './atlas/draft.ts';
import { finalizeAtlas } from './atlas/finalize.ts';
import { generateAtlasItem, type GenerateAtlasItemOutcome } from './atlas/item-run.ts';
import { buildPetAtlasPlan, petAtlasPlanInfo } from './atlas/plan.ts';
import { assertPetAtlasReady } from './atlas/runtime.ts';
import { ensureAtlasPreview, ensureAtlasWork, hasAtlasWork, loadAtlasBase } from './atlas/work.ts';
import { PetHttpError } from './http-error.ts';
import { newPetSkinId } from './ids.ts';
import { attachActionLiveState, petSkinPayload } from './presenter.ts';
import type { PetHttpContext, PetServicePort } from './routes.ts';
import {
  createPetSkin,
  failPetSkin,
  getPetSkin,
  markPetSkinPreparing,
  markPetSkinRunning,
  normalizePetSkinDisplayName,
  petSkinWorkDir,
  type PetSkinRecord,
} from './skins.ts';
import { resolvePetSkinSource, type PetSkinSource } from './start-source.ts';

/** 进程内同皮肤同项的 Promise 合并锁；单项与 finalize 互斥，只覆盖请求生命周期。 */
const itemLocks = new Map<string, Promise<GenerateAtlasItemOutcome>>();
const finalizeLocks = new Set<string>();

function skinKeyOf(petsDir: string, id: string): string {
  return `${petsDir}\0${id}`;
}

function hasActiveItemLocks(petsDir: string, id: string): boolean {
  const prefix = `${skinKeyOf(petsDir, id)}\0item\0`;
  for (const key of itemLocks.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/** DELETE 前检查：该皮肤是否有在途单项或 finalize 锁。 */
export function hasActiveAtlasDraft(petsDir: string, id: string): boolean {
  return hasActiveItemLocks(petsDir, id) || finalizeLocks.has(skinKeyOf(petsDir, id));
}

function mergeItem(lockKey: string, run: () => Promise<GenerateAtlasItemOutcome>): Promise<GenerateAtlasItemOutcome> {
  const existing = itemLocks.get(lockKey);
  if (existing) return existing;
  const raw = Promise.resolve().then(run);
  let tracked: Promise<GenerateAtlasItemOutcome>;
  tracked = raw.finally(() => {
    if (itemLocks.get(lockKey) === tracked) itemLocks.delete(lockKey);
  });
  itemLocks.set(lockKey, tracked);
  return tracked;
}

/** 列表/详情输出：草稿或可续跑的旧失败皮肤附带 work 进度摘要。 */
export function petSkinPayloadWithDraft(petsDir: string, record: PetSkinRecord): Record<string, unknown> {
  const needsDraft = record.status === 'preparing' || (record.status === 'failed' && record.retryable === true);
  const payload = petSkinPayload(record, needsDraft ? atlasDraftSummary(petSkinWorkDir(petsDir, record.id)) : undefined);
  return attachActionLiveState(payload, petsDir, record);
}

async function draftResponse(port: PetServicePort, petsDir: string, record: PetSkinRecord): Promise<Record<string, unknown>> {
  const workDir = petSkinWorkDir(petsDir, record.id);
  const draft = await loadAtlasDraft(workDir, record.id);
  const summary: AtlasDraftSummary = {
    readyCount: draft.readyCount,
    totalCount: draft.totalCount,
    allReady: draft.allReady,
  };
  return {
    skin: petSkinPayload(record, summary),
    draft,
    budget: port.budget(),
    atlasPlan: petAtlasPlanInfo(port.config.relay),
  };
}

function sourceBodyForRecord(record: PetSkinRecord): Record<string, unknown> {
  return (record.sourceKind ?? 'lookset-shot') === 'history'
    ? { runId: record.sourceRunId }
    : { setId: record.setId, slot: record.slot };
}

function slotOf(record: PetSkinRecord): string {
  return record.slot ?? 'history';
}

function slotLabelOf(record: PetSkinRecord): string {
  return record.slotLabel ?? record.sourceLabel ?? slotOf(record);
}

/** 创建草稿：校验来源/环境/额度后只写 preparing 皮肤与空 work，不生图。 */
export async function createPetDraft(ctx: PetHttpContext, port: PetServicePort, petsDir: string): Promise<void> {
  const body = await ctx.readJsonObject();
  if (body.render === 'rig') throw new PetHttpError('2.5D 骨骼生成已停用，请使用动作图集', 400);
  if (body.render !== undefined && body.render !== 'atlas') throw new PetHttpError('不支持的渲染类型', 400);
  const source = await resolvePetSkinSource(port, body);
  assertPetAtlasReady(port.config, { matte: !port.atlasRuntime?.matte });
  port.assertQuota(1);
  const id = newPetSkinId();
  const displayName = normalizePetSkinDisplayName(body.displayName, `${source.sourceLabel} 桌宠`);
  const plan = buildPetAtlasPlan(port.config.relay);
  createPetSkin(petsDir, {
    id,
    displayName,
    sourceRunId: source.sourceRunId,
    sourceKind: source.sourceKind,
    sourceLabel: source.sourceLabel,
    ...(source.setIdForRecord ? { setId: source.setIdForRecord, slot: source.slot, slotLabel: source.sourceLabel } : {}),
    estimatedCostCny: plan.estimatedCostCny,
  });
  ensureAtlasWork(petSkinWorkDir(petsDir, id));
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  ctx.sendJson(200, await draftResponse(port, petsDir, record));
}

/** 打开/恢复草稿：旧 failed+work 升级 preparing，preparing 幂等，已完成/无进度拒绝。 */
export async function openPetDraft(ctx: PetHttpContext, port: PetServicePort, petsDir: string, id: string): Promise<void> {
  let record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  if (record.status === 'succeeded') throw new PetHttpError('这个桌宠皮肤已经生成成功', 409);
  if (record.status === 'running') throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再继续', 409);
  const workDir = petSkinWorkDir(petsDir, id);
  if (record.status === 'failed') {
    if (record.retryable !== true || !hasAtlasWork(workDir)) {
      throw new PetHttpError('没有可重试的生成进度，请重新生成', 409);
    }
    record = markPetSkinPreparing(petsDir, id) ?? getPetSkin(petsDir, id) ?? record;
  }
  ensureAtlasWork(workDir);
  ctx.sendJson(200, await draftResponse(port, petsDir, record));
}

/** 查询草稿进度。 */
export async function getPetDraft(ctx: PetHttpContext, port: PetServicePort, petsDir: string, id: string): Promise<void> {
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  if (record.status === 'succeeded') throw new PetHttpError('这个桌宠皮肤已经生成成功', 409);
  if (record.status === 'running') throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再继续', 409);
  if (record.status === 'failed' && (record.retryable !== true || !hasAtlasWork(petSkinWorkDir(petsDir, id)))) {
    throw new PetHttpError('没有可重试的生成进度，请重新生成', 409);
  }
  ctx.sendJson(200, await draftResponse(port, petsDir, record));
}

/** 生成或重试 12 项中的单项（含跑步单帧）；失败作为业务结果 200 返回，由 draft 标出问题。 */
export async function generatePetDraftItem(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
  id: string,
  key: string,
): Promise<void> {
  if (!isAtlasDraftItemKey(key)) throw new PetHttpError('不支持的图集生成项', 400);
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  if (record.status === 'succeeded') throw new PetHttpError('这个桌宠皮肤已经生成成功', 409);
  if (record.status === 'running') throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再生成', 409);
  if (record.status === 'failed') throw new PetHttpError('请先继续草稿后再生成缺失项', 409);
  const skinKey = skinKeyOf(petsDir, id);
  if (finalizeLocks.has(skinKey)) throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再生成', 409);
  const lockKey = `${skinKey}\0item\0${key}`;
  await mergeItem(lockKey, async () => {
    if (finalizeLocks.has(skinKey)) throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再生成', 409);
    const current = getPetSkin(petsDir, id);
    if (!current) throw new PetHttpError('桌宠皮肤不存在', 404);
    if (current.status !== 'preparing') throw new PetHttpError('这个桌宠皮肤当前无法生成单项', 409);
    const workDir = petSkinWorkDir(petsDir, id);
    ensureAtlasWork(workDir);
    if (await isAtlasDraftItemReady(workDir, key)) {
      return { itemKey: key, ok: true, cached: true };
    }
    if (key !== ATLAS_DRAFT_BASE && !loadAtlasBase(workDir)) {
      throw new PetHttpError('标准底图尚未生成，请先生成标准底图', 409);
    }
    assertPetAtlasReady(port.config, { matte: !port.atlasRuntime?.matte });
    port.assertQuota(1);
    let source: PetSkinSource | undefined;
    if (key === ATLAS_DRAFT_BASE) {
      source = await resolvePetSkinSource(port, sourceBodyForRecord(current));
    }
    return generateAtlasItem({
      skinId: id,
      displayName: current.displayName,
      itemKey: key,
      workDir,
      petsDir,
      sourceRunId: current.sourceRunId,
      ...(current.setId ? { setId: current.setId } : {}),
      slot: slotOf(current),
      slotLabel: slotLabelOf(current),
      ...(source ? { source } : {}),
      config: port.config,
      ...(port.runsDir ? { runsDir: port.runsDir } : {}),
      ...(port.atlasRuntime?.execute ? { execute: port.atlasRuntime.execute } : {}),
      ...(port.atlasRuntime?.matte ? { matte: port.atlasRuntime.matte } : {}),
      ...(port.recorder ? { recorder: port.recorder } : {}),
    });
  });
  const latest = getPetSkin(petsDir, id);
  if (!latest) throw new PetHttpError('桌宠皮肤不存在', 404);
  ctx.sendJson(200, await draftResponse(port, petsDir, latest));
}

/** 读取单项缩略图：只认白名单 key，按需生成并缓存到 work/previews。 */
export async function sendPetDraftPreview(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
  id: string,
  key: string,
): Promise<void> {
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('没有这个资源', 404);
  if (!isAtlasDraftItemKey(key)) throw new PetHttpError('没有这个资源', 404);
  const previewPath = await ensureAtlasPreview(petSkinWorkDir(petsDir, id), key);
  if (!previewPath) throw new PetHttpError('没有这个资源', 404);
  ctx.sendFile(previewPath, { noStore: true });
}

/** 下一步：12 项齐全后合成、打包并视觉复核；复核点名失败退回草稿弹窗不自动重生成。 */
export async function finalizePetDraft(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
  id: string,
): Promise<void> {
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  if (record.status === 'succeeded') throw new PetHttpError('这个桌宠皮肤已经生成成功', 409);
  if (record.status === 'running') throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再继续', 409);
  if (record.status === 'failed') throw new PetHttpError('请先继续草稿生成缺失项', 409);
  const skinKey = skinKeyOf(petsDir, id);
  if (finalizeLocks.has(skinKey)) throw new PetHttpError('这个桌宠皮肤正在合成，等它完成后再继续', 409);
  const workDir = petSkinWorkDir(petsDir, id);
  const draft = await loadAtlasDraft(workDir, id);
  if (!draft.allReady) {
    const summary: AtlasDraftSummary = {
      readyCount: draft.readyCount,
      totalCount: draft.totalCount,
      allReady: draft.allReady,
    };
    ctx.sendJson(409, {
      error: '还有未完成的生成项，请先重试失败项',
      skin: petSkinPayload(record, summary),
      draft,
      budget: port.budget(),
      atlasPlan: petAtlasPlanInfo(port.config.relay),
    });
    return;
  }
  if (hasActiveItemLocks(petsDir, id) || finalizeLocks.has(skinKey)) {
    throw new PetHttpError('还有生成项在途，请等它完成后再下一步', 409);
  }
  assertPetAtlasReady(port.config, { matte: !port.atlasRuntime?.matte });
  port.assertQuota(1);
  finalizeLocks.add(skinKey);
  try {
    markPetSkinRunning(petsDir, id);
    const outcome = await finalizeAtlas({
      skinId: id,
      displayName: record.displayName,
      workDir,
      petsDir,
      sourceRunId: record.sourceRunId,
      ...(record.setId ? { setId: record.setId } : {}),
      slot: slotOf(record),
      slotLabel: slotLabelOf(record),
      config: port.config,
      ...(port.runsDir ? { runsDir: port.runsDir } : {}),
      ...(port.atlasRuntime?.vision !== undefined ? { vision: port.atlasRuntime.vision } : {}),
      ...(port.recorder ? { recorder: port.recorder } : {}),
    });
    if (outcome.status === 'succeeded') {
      const done = getPetSkin(petsDir, id) ?? record;
      ctx.sendJson(200, {
        skin: petSkinPayload(done),
        budget: port.budget(),
        atlasPlan: petAtlasPlanInfo(port.config.relay),
      });
      return;
    }
    if (outcome.status === 'qa-failed') {
      const prepared = markPetSkinPreparing(petsDir, id) ?? getPetSkin(petsDir, id) ?? record;
      const response = await draftResponse(port, petsDir, prepared);
      ctx.sendJson(200, {
        ...response,
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.failedItems ? { failedItems: outcome.failedItems } : {}),
      });
      return;
    }
    failPetSkin(petsDir, id, outcome.error ?? '桌宠图集生成失败', { retryable: hasAtlasWork(workDir) });
    const failed = getPetSkin(petsDir, id) ?? record;
    ctx.sendJson(200, {
      skin: petSkinPayload(failed, undefined),
      budget: port.budget(),
      atlasPlan: petAtlasPlanInfo(port.config.relay),
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  } catch (error) {
    const message = describeError(error);
    failPetSkin(petsDir, id, message, { retryable: hasAtlasWork(workDir) });
    const failed = getPetSkin(petsDir, id) ?? record;
    ctx.sendJson(200, {
      skin: petSkinPayload(failed, undefined),
      budget: port.budget(),
      atlasPlan: petAtlasPlanInfo(port.config.relay),
      error: message,
    });
  } finally {
    finalizeLocks.delete(skinKey);
  }
}
