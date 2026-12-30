import { activePetActionJob, type PetActionJobSnapshot } from './action-jobs.ts';
import type { AtlasDraftSummary } from './atlas/draft.ts';
import { ATLAS_APPEND_ACTION_NAMES, PET_ATLAS_MAX_ROWS, type PetAtlasTrack } from './atlas/layout.ts';
import type { PetSkinRecord } from './skins.ts';

/** 还能追加的动作名：未生成过的追加动作，按图集剩余行容量截断；非成品图集返回空。 */
export function appendableActionNames(record: PetSkinRecord): string[] {
  if (record.status !== 'succeeded') return [];
  if (record.renderKind !== 'atlas' || record.render?.kind !== 'atlas') return [];
  const tracks: Record<string, PetAtlasTrack> = record.render.tracks ?? {};
  const maxRow = Object.values(tracks).reduce((max, track) => Math.max(max, track.row), -1);
  const capacity = Math.max(0, PET_ATLAS_MAX_ROWS - (maxRow + 1));
  return ATLAS_APPEND_ACTION_NAMES.filter((name) => !record.actions[name]?.length).slice(0, capacity);
}

/** 在途追加动作的轻量快照（不带 skin 大字段），供列表/详情展示进度与续看。 */
export function actionJobSummary(job: PetActionJobSnapshot): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    jobId: job.jobId,
    actions: [...job.actions],
    status: job.status,
    progress: { ...job.progress },
  };
  if (job.message) summary.message = job.message;
  return summary;
}

/**
 * 给成品皮肤 payload 补上网页端需要的追加动作实时状态：
 * 在途 actionJob（追加中自动刷新/续看进度）与 appendableActions（可追加按钮）。
 * 只挂在列表/详情输出上，生图任务快照里的 skin 仍走 petSkinPayload，避免带出过期 actionJob。
 */
export function attachActionLiveState(
  payload: Record<string, unknown>,
  petsDir: string,
  record: PetSkinRecord,
): Record<string, unknown> {
  if (record.status !== 'succeeded') return payload;
  const next: Record<string, unknown> = { ...payload };
  const job = activePetActionJob(petsDir, record.id);
  if (job) next.actionJob = actionJobSummary(job);
  const appendable = appendableActionNames(record);
  if (appendable.length > 0) next.appendableActions = appendable;
  return next;
}

/** 桌宠皮肤接口的 JSON 输出形状：成品皮肤在基础字段上追加帧、原图、图集与 zip 下载地址。 */
export function petSkinPayload(record: PetSkinRecord, draft?: AtlasDraftSummary): Record<string, unknown> {
  const sourceKind = record.sourceKind ?? 'lookset-shot';
  const sourceLabel = record.sourceLabel ?? record.slotLabel ?? record.slot ?? '桌宠';
  const base: Record<string, unknown> = {
    id: record.id,
    displayName: record.displayName,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.setId ? { setId: record.setId } : {}),
    ...(record.slot ? { slot: record.slot } : {}),
    slotLabel: record.slotLabel ?? sourceLabel,
    sourceKind,
    sourceLabel,
    sourceRunId: record.sourceRunId,
    frameKeys: record.frameKeys,
    idleCycle: record.idleCycle,
    actions: record.actions,
    actionStepsMs: record.actionStepsMs,
    ...(record.renderKind ? { renderKind: record.renderKind } : {}),
    ...(record.render ? { render: record.render } : {}),
  };
  if (record.finishedAt) base.finishedAt = record.finishedAt;
  if (record.error) base.error = record.error;
  if (record.failedActions !== undefined) base.failedActions = record.failedActions;
  if (record.retryable) base.retryable = true;
  if (record.runId) base.runId = record.runId;
  if (record.estimatedCostCny !== undefined) base.estimatedCostCny = record.estimatedCostCny;
  if (record.actualCostCny !== undefined) base.actualCostCny = record.actualCostCny;
  if (record.bundleBytes !== undefined) base.bundleBytes = record.bundleBytes;
  if (record.bundleSha256) base.bundleSha256 = record.bundleSha256;
  if (draft) base.draft = { readyCount: draft.readyCount, totalCount: draft.totalCount, allReady: draft.allReady };
  if (record.status === 'succeeded') {
    base.previewUrl = `/api/pet/skins/${record.id}/preview`;
    base.thumbUrl = `/api/pet/skins/${record.id}/preview?w=320`;
    base.frameUrls = Object.fromEntries(
      record.frameKeys.map((key) => [key, `/media/pet/${record.id}/${encodeURIComponent(key)}`]),
    );
    base.sourceUrl = `/media/pet/${record.id}/source`;
    if (record.render?.kind === 'atlas') {
      base.atlasUrls = {
        manifest: `/media/pet/${record.id}/${encodeURIComponent(record.render.manifest)}`,
        atlas: `/media/pet/${record.id}/${encodeURIComponent(record.render.atlas)}`,
        files: Object.fromEntries(
          record.render.files.map((name) => [name, `/media/pet/${record.id}/${encodeURIComponent(name)}`]),
        ),
      };
    }
    base.bundleUrl = `/api/pet/skins/${record.id}/bundle`;
  }
  return base;
}
