import type { AtlasDraftSummary } from './atlas/draft.ts';
import type { PetSkinRecord } from './skins.ts';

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
