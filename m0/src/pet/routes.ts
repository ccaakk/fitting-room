import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../config.ts';
import { RUNS_DIR } from '../ledger.ts';
import { type LookSetStore, type OotdSet } from '../looksets.ts';
import type { OotdIdentityReference } from '../ootd.ts';
import type { ListRunsOptions, RunRecorder } from '../run-store.ts';
import type { StoredRunRecord } from '../types.ts';
import { petAtlasPlanInfo } from './atlas/plan.ts';
import type { PetAtlasRuntime } from './atlas/runtime.ts';
import {
  createPetDraft,
  finalizePetDraft,
  generatePetDraftItem,
  getPetDraft,
  hasActiveAtlasDraft,
  openPetDraft,
  petSkinPayloadWithDraft,
  sendPetDraftPreview,
} from './draft-routes.ts';
import { getPetSkinActionJob, startPetSkinActions } from './action-routes.ts';
import { hasActivePetActionJob } from './action-jobs.ts';
import { PetHttpError } from './http-error.ts';
import { isPetSkinId } from './ids.ts';
import {
  deletePetSkin,
  getPetSkin,
  listPetSkins,
  petSkinBundlePath,
  petSkinMediaPath,
} from './skins.ts';
import { sendPetSkinPreview } from './preview-route.ts';
import { parsePetSourcesQuery, petSourcesPage } from './sources.ts';
import { parsePetSkinsQuery, petSkinsPage, type PetSkinsQuery } from './skins-page.ts';
import { petSourcesPortOf } from './start-source.ts';

/** 桌宠路由的传输端口：由 web.ts 绑定真实的请求/响应 helper。 */
export interface PetHttpContext {
  method: string;
  path: string;
  url: URL;
  readJsonObject(): Promise<Record<string, unknown>>;
  sendJson(status: number, body: unknown, extraHeaders?: Record<string, string>): void;
  sendText(status: number, text: string): void;
  sendFile(filePath: string, options: { noStore?: boolean; cacheControl?: string }): void;
  sendZip(filePath: string, downloadFilename: string): void;
}

/** 桌宠路由的服务端口：由 web.ts 绑定当前请求（本地或按用户作用域）的存储、任务表和额度。 */
export interface PetServicePort {
  config: AppConfig;
  petsDir?: string;
  runsDir?: string;
  recorder?: RunRecorder;
  listRuns?: (query?: ListRunsOptions) => StoredRunRecord[];
  loadLocalRecords: () => StoredRunRecord[];
  safeRunFile: (filePath: string, runsRoot?: string) => string | undefined;
  getRunRecord: (runId: string) => StoredRunRecord | undefined;
  lookSets: () => LookSetStore;
  budget: () => { reservedCny: number };
  assertQuota: (count: number) => void;
  shotTitle: (set: OotdSet, shot: OotdSet['shots'][number]) => string;
  resolvePersonIdentity: (personId: string | undefined) => Promise<OotdIdentityReference | undefined>;
  resolveOotdIdentity: (set: OotdSet) => Promise<OotdIdentityReference | undefined>;
  /** 测试时注入的图集运行时替身；缺省走真实 relay、内部抠图与视觉模型。 */
  atlasRuntime?: PetAtlasRuntime;
}

/** 桌宠皮肤的本地默认目录（托管模式用 DATA_DIR/users/<id>/pets）。 */
function petSkinsDirOf(port: Pick<PetServicePort, 'petsDir'>): string {
  return port.petsDir ?? join(RUNS_DIR, 'pets');
}

function decodeSkinId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PetHttpError('桌宠皮肤不存在', 404);
  }
}

function decodeItemKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PetHttpError('没有这个资源', 404);
  }
}

function mutationForbidden(ctx: PetHttpContext, options: { allowMutations: boolean }): boolean {
  if (options.allowMutations) return false;
  ctx.sendJson(403, { error: '桌宠令牌只能查看和下载皮肤，不能生成桌宠' });
  return true;
}

/** 皮肤列表分页响应：列表、删除后返回与 Bearer 端共用同一形状（含 budget/atlasPlan）。 */
function petSkinsPagePayload(port: PetServicePort, petsDir: string, query: PetSkinsQuery): Record<string, unknown> {
  const page = petSkinsPage(listPetSkins(petsDir), query);
  return {
    skins: page.records.map((record) => petSkinPayloadWithDraft(petsDir, record)),
    total: page.total,
    hasMore: page.hasMore,
    offset: page.offset,
    budget: port.budget(),
    atlasPlan: petAtlasPlanInfo(port.config.relay),
  };
}

/**
 * 桌宠皮肤接口：Cookie 网页端可用全部方法；Bearer 令牌端只允许查询、预览、下载，
 * 以及唯一放行的写入接口 POST /api/pet/skins/:id/actions（追加动作计入令牌用户额度）。
 */
export async function routePetSkins(
  ctx: PetHttpContext,
  port: PetServicePort,
  options: { allowMutations: boolean; allowActions?: boolean },
): Promise<void> {
  const method = ctx.method;
  const path = ctx.path;
  const petsDir = petSkinsDirOf(port);
  const readMethod = method === 'GET' || method === 'HEAD';

  if (path === '/api/pet/skins') {
    if (readMethod) {
      ctx.sendJson(200, petSkinsPagePayload(port, petsDir, parsePetSkinsQuery(ctx.url)));
      return;
    }
    if (method === 'POST') {
      if (mutationForbidden(ctx, options)) return;
      await createPetDraft(ctx, port, petsDir);
      return;
    }
    ctx.sendJson(405, { error: '不支持的请求方法' });
    return;
  }

  const bundleMatch = /^\/api\/pet\/skins\/([^/]+)\/bundle$/.exec(path);
  if (bundleMatch && readMethod) {
    const id = decodeSkinId(bundleMatch[1]!);
    const bundlePath = petSkinBundlePath(petsDir, id);
    if (!bundlePath) throw new PetHttpError('桌宠皮肤还没生成好或不存在', 404);
    ctx.sendZip(bundlePath, `fitting-${id}.zip`);
    return;
  }

  const draftMatch = /^\/api\/pet\/skins\/([^/]+)\/draft$/.exec(path);
  if (draftMatch) {
    const id = decodeSkinId(draftMatch[1]!);
    if (readMethod) {
      await getPetDraft(ctx, port, petsDir, id);
      return;
    }
    if (method === 'POST') {
      if (mutationForbidden(ctx, options)) return;
      await openPetDraft(ctx, port, petsDir, id);
      return;
    }
    ctx.sendJson(405, { error: '不支持的请求方法' });
    return;
  }

  const skinPreviewMatch = /^\/api\/pet\/skins\/([^/]+)\/preview$/.exec(path);
  if (skinPreviewMatch) {
    if (!readMethod) {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    await sendPetSkinPreview(ctx, petsDir, decodeSkinId(skinPreviewMatch[1]!));
    return;
  }

  const previewMatch = /^\/api\/pet\/skins\/([^/]+)\/items\/([^/]+)\/preview$/.exec(path);
  if (previewMatch) {
    if (!readMethod) {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    const id = decodeSkinId(previewMatch[1]!);
    const key = decodeItemKey(previewMatch[2]!);
    await sendPetDraftPreview(ctx, port, petsDir, id, key);
    return;
  }

  const itemGenerateMatch = /^\/api\/pet\/skins\/([^/]+)\/items\/([^/]+)$/.exec(path);
  if (itemGenerateMatch) {
    if (method !== 'POST') {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    if (mutationForbidden(ctx, options)) return;
    const id = decodeSkinId(itemGenerateMatch[1]!);
    const key = decodeItemKey(itemGenerateMatch[2]!);
    await generatePetDraftItem(ctx, port, petsDir, id, key);
    return;
  }

  const finalizeMatch = /^\/api\/pet\/skins\/([^/]+)\/finalize$/.exec(path);
  if (finalizeMatch) {
    if (method !== 'POST') {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    if (mutationForbidden(ctx, options)) return;
    const id = decodeSkinId(finalizeMatch[1]!);
    await finalizePetDraft(ctx, port, petsDir, id);
    return;
  }

  const actionsMatch = /^\/api\/pet\/skins\/([^/]+)\/actions$/.exec(path);
  if (actionsMatch) {
    if (method !== 'POST') {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    if (!options.allowMutations && !options.allowActions) {
      mutationForbidden(ctx, options);
      return;
    }
    await startPetSkinActions(ctx, port, petsDir, decodeSkinId(actionsMatch[1]!));
    return;
  }

  const actionJobMatch = /^\/api\/pet\/skins\/([^/]+)\/action-jobs\/([^/]+)$/.exec(path);
  if (actionJobMatch) {
    if (!readMethod) {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    const id = decodeSkinId(actionJobMatch[1]!);
    let jobId: string;
    try {
      jobId = decodeURIComponent(actionJobMatch[2]!);
    } catch {
      throw new PetHttpError('没有这个动作生成任务', 404);
    }
    getPetSkinActionJob(ctx, petsDir, id, jobId);
    return;
  }

  const itemMatch = /^\/api\/pet\/skins\/([^/]+)$/.exec(path);
  if (!itemMatch) {
    ctx.sendJson(404, { error: '没有这个接口' });
    return;
  }
  const id = decodeSkinId(itemMatch[1]!);
  if (readMethod) {
    const record = getPetSkin(petsDir, id);
    if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
    ctx.sendJson(200, {
      skin: petSkinPayloadWithDraft(petsDir, record),
      budget: port.budget(),
      atlasPlan: petAtlasPlanInfo(port.config.relay),
    });
    return;
  }
  if (method === 'DELETE' && options.allowMutations) {
    const query = parsePetSkinsQuery(ctx.url);
    if (!isPetSkinId(id)) throw new PetHttpError('桌宠皮肤不存在', 404);
    const record = getPetSkin(petsDir, id);
    if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
    if (record.status === 'running' || hasActiveAtlasDraft(petsDir, id) || hasActivePetActionJob(petsDir, id)) {
      throw new PetHttpError('这个桌宠皮肤正在生成，等它完成后再删', 409);
    }
    if (!deletePetSkin(petsDir, id)) throw new PetHttpError('桌宠皮肤不存在', 404);
    ctx.sendJson(200, petSkinsPagePayload(port, petsDir, query));
    return;
  }
  ctx.sendJson(method === 'DELETE' ? 403 : 405, { error: '不支持的请求方法' });
}

/** 桌宠个人令牌专用路由：只开放 /api/pet/skins*（列表、详情、预览、bundle 下载与追加动作；其它写入一律 403）。 */
export async function routePetBearer(ctx: PetHttpContext, port: PetServicePort): Promise<void> {
  if (ctx.path === '/api/pet/skins' || ctx.path.startsWith('/api/pet/skins/')) {
    await routePetSkins(ctx, port, { allowMutations: false, allowActions: true });
    return;
  }
  ctx.sendJson(404, { error: '没有这个接口' });
}

/** 桌宠来源列表/搜索/分页接口。 */
export async function routePetSources(ctx: PetHttpContext, port: PetServicePort): Promise<void> {
  if (ctx.method !== 'GET' && ctx.method !== 'HEAD') {
    ctx.sendJson(405, { error: '不支持的请求方法' });
    return;
  }
  ctx.sendJson(200, petSourcesPage(petSourcesPortOf(port), parsePetSourcesQuery(ctx.url)));
}

/** 桌宠皮肤的帧/预览图媒体。 */
export async function routePetMedia(ctx: PetHttpContext, port: PetServicePort): Promise<void> {
  const rest = ctx.path.slice('/media/pet/'.length);
  const match = /^([^/]+)\/([^/]+)$/.exec(rest);
  if (!match) {
    ctx.sendText(404, '没有这个资源');
    return;
  }
  let petId: string;
  let petKey: string;
  try {
    petId = decodeURIComponent(match[1]!);
    petKey = decodeURIComponent(match[2]!);
  } catch {
    ctx.sendText(404, '没有这个资源');
    return;
  }
  const mediaPath = petSkinMediaPath(petSkinsDirOf(port), petId, petKey);
  if (!mediaPath) {
    ctx.sendText(404, '没有这个资源');
    return;
  }
  if (mediaPath.endsWith('.json')) {
    try {
      ctx.sendJson(200, JSON.parse(readFileSync(mediaPath, 'utf8')));
    } catch {
      ctx.sendText(404, '没有这个资源');
    }
    return;
  }
  ctx.sendFile(mediaPath, { noStore: true });
}
