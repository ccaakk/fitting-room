import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { RUNS_DIR } from '../ledger.ts';
import { type LookSetStore, type OotdSet } from '../looksets.ts';
import type { OotdIdentityReference } from '../ootd.ts';
import type { ListRunsOptions, RunRecorder } from '../run-store.ts';
import type { StoredRunRecord } from '../types.ts';
import { petAtlasPlanInfo } from './atlas/plan.ts';
import { assertPetAtlasReady, type PetAtlasInput, type PetAtlasOutcome } from './atlas/run.ts';
import { hasAtlasWork } from './atlas/work.ts';
import { petSkinWorkDir, runAtlasForSkin } from './generate.ts';
import { PetHttpError } from './http-error.ts';
import { isPetSkinId, newPetSkinId } from './ids.ts';
import { petSkinPayload } from './presenter.ts';
import {
  createPetSkin,
  deletePetSkin,
  getPetSkin,
  listPetSkins,
  markPetSkinRunning,
  normalizePetSkinDisplayName,
  petSkinBundlePath,
  petSkinMediaPath,
} from './skins.ts';
import { parsePetSourcesQuery, petSourcesPage } from './sources.ts';
import { petSourcesPortOf, resolvePetSkinSource } from './start-source.ts';
import { createPetToken, listPetTokens, revokePetToken } from './tokens.ts';

/** 桌宠路由的传输端口：由 web.ts 绑定真实的请求/响应 helper。 */
export interface PetHttpContext {
  method: string;
  path: string;
  url: URL;
  readJsonObject(): Promise<Record<string, unknown>>;
  sendJson(status: number, body: unknown, extraHeaders?: Record<string, string>): void;
  sendText(status: number, text: string): void;
  sendFile(filePath: string, options: { noStore?: boolean }): void;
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
  /** 测试时注入假生成函数；缺省走真实 runPetAtlas。 */
  generatePetAtlas?: (input: PetAtlasInput) => Promise<PetAtlasOutcome>;
}

export interface PetTokenPort {
  db: Db;
  userId: number;
  appOrigin?: string;
}

/** 桌宠皮肤的本地默认目录（托管模式用 DATA_DIR/users/<id>/pets）。 */
function petSkinsDirOf(port: Pick<PetServicePort, 'petsDir'>): string {
  return port.petsDir ?? join(RUNS_DIR, 'pets');
}

/** 托管网页端的个人令牌管理：仅在登录 Cookie 分支调用，依赖数据库。 */
export async function routePetTokens(ctx: PetHttpContext, port: PetTokenPort): Promise<void> {
  const method = ctx.method;
  if (ctx.path === '/api/pet-tokens') {
    if (method === 'GET') {
      ctx.sendJson(200, {
        tokens: listPetTokens(port.db, port.userId),
        serverUrl: port.appOrigin ?? '',
      });
      return;
    }
    if (method === 'POST') {
      const body = await ctx.readJsonObject();
      const created = createPetToken(port.db, port.userId, body.name);
      ctx.sendJson(200, {
        token: created.token,
        summary: created.summary,
        tokens: listPetTokens(port.db, port.userId),
        serverUrl: port.appOrigin ?? '',
      });
      return;
    }
    ctx.sendJson(405, { error: '不支持的请求方法' });
    return;
  }
  const match = /^\/api\/pet-tokens\/([^/]+)$/.exec(ctx.path);
  if (match && method === 'DELETE') {
    let id: string;
    try {
      id = decodeURIComponent(match[1]!);
    } catch {
      throw new PetHttpError('令牌不存在', 404);
    }
    if (!revokePetToken(port.db, port.userId, id)) throw new PetHttpError('令牌不存在或已撤销', 404);
    ctx.sendJson(200, { tokens: listPetTokens(port.db, port.userId) });
    return;
  }
  ctx.sendJson(405, { error: '不支持的请求方法' });
}

/** 从一张历史结果或已完成的多拍造型图同步生成桌宠图集（典型 9 次生图 + 1 次视觉复核）。 */
async function createPetSkinFromSource(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
): Promise<void> {
  const body = await ctx.readJsonObject();
  if (body.render === 'rig') {
    throw new PetHttpError('2.5D 骨骼生成已停用，请使用动作图集', 400);
  }
  if (body.render !== undefined && body.render !== 'atlas') {
    throw new PetHttpError('不支持的渲染类型', 400);
  }
  const source = await resolvePetSkinSource(port, body);
  const { sourceKind, sourceRunId, sourceLabel, setIdForRecord, slot } = source;
  const needsMatte = !port.generatePetAtlas;
  assertPetAtlasReady(port.config, { matte: needsMatte });
  port.assertQuota(1);
  const id = newPetSkinId();
  const displayName = normalizePetSkinDisplayName(body.displayName, `${sourceLabel} 桌宠`);
  createPetSkin(petsDir, {
    id,
    displayName,
    sourceRunId,
    sourceKind,
    sourceLabel,
    ...(setIdForRecord ? { setId: setIdForRecord, slot, slotLabel: sourceLabel } : {}),
  });
  const finalRecord = await runAtlasForSkin({ port, petsDir, id, displayName, source });
  ctx.sendJson(200, {
    skin: petSkinPayload(finalRecord),
    budget: port.budget(),
    atlasPlan: petAtlasPlanInfo(port.config.relay),
    ...(finalRecord.status === 'failed' && finalRecord.error ? { error: finalRecord.error } : {}),
  });
}

/** 重试失败皮肤的缺失动作行：复用 work 里的底图与已完成行，只补跑缺失部分。 */
async function retryPetSkinFromSavedWork(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
  id: string,
): Promise<void> {
  const record = getPetSkin(petsDir, id);
  if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
  if (record.status === 'running') {
    throw new PetHttpError('这个桌宠皮肤正在生成，等它完成后再重试', 409);
  }
  if (record.status === 'succeeded') {
    throw new PetHttpError('这个桌宠皮肤已经生成成功', 409);
  }
  if (record.retryable !== true || !hasAtlasWork(petSkinWorkDir(petsDir, id))) {
    throw new PetHttpError('没有可重试的生成进度，请重新生成', 409);
  }
  const sourceBody: Record<string, unknown> = (record.sourceKind ?? 'lookset-shot') === 'history'
    ? { runId: record.sourceRunId }
    : { setId: record.setId, slot: record.slot };
  const source = await resolvePetSkinSource(port, sourceBody);
  assertPetAtlasReady(port.config, { matte: !port.generatePetAtlas });
  port.assertQuota(1);
  if (!markPetSkinRunning(petsDir, id)) throw new PetHttpError('桌宠皮肤不存在', 404);
  const finalRecord = await runAtlasForSkin({
    port,
    petsDir,
    id,
    displayName: record.displayName,
    source,
  });
  ctx.sendJson(200, {
    skin: petSkinPayload(finalRecord),
    budget: port.budget(),
    atlasPlan: petAtlasPlanInfo(port.config.relay),
    ...(finalRecord.status === 'failed' && finalRecord.error ? { error: finalRecord.error } : {}),
  });
}

/**
 * 桌宠皮肤接口：Cookie 网页端可用全部方法；Bearer 令牌端只允许查询和下载。
 */
export async function routePetSkins(
  ctx: PetHttpContext,
  port: PetServicePort,
  options: { allowMutations: boolean },
): Promise<void> {
  const method = ctx.method;
  const path = ctx.path;
  const petsDir = petSkinsDirOf(port);

  if (path === '/api/pet/skins') {
    if (method === 'GET' || method === 'HEAD') {
      ctx.sendJson(200, {
        skins: listPetSkins(petsDir).map(petSkinPayload),
        budget: port.budget(),
        atlasPlan: petAtlasPlanInfo(port.config.relay),
      });
      return;
    }
    if (method === 'POST' && options.allowMutations) {
      await createPetSkinFromSource(ctx, port, petsDir);
      return;
    }
    ctx.sendJson(method === 'POST' ? 403 : 405, { error: '不支持的请求方法' });
    return;
  }

  const bundleMatch = /^\/api\/pet\/skins\/([^/]+)\/bundle$/.exec(path);
  if (bundleMatch && (method === 'GET' || method === 'HEAD')) {
    let id: string;
    try {
      id = decodeURIComponent(bundleMatch[1]!);
    } catch {
      throw new PetHttpError('桌宠皮肤不存在', 404);
    }
    const bundlePath = petSkinBundlePath(petsDir, id);
    if (!bundlePath) throw new PetHttpError('桌宠皮肤还没生成好或不存在', 404);
    ctx.sendZip(bundlePath, `fitting-${id}.zip`);
    return;
  }

  const retryMatch = /^\/api\/pet\/skins\/([^/]+)\/retry$/.exec(path);
  if (retryMatch) {
    if (method !== 'POST') {
      ctx.sendJson(405, { error: '不支持的请求方法' });
      return;
    }
    if (!options.allowMutations) {
      ctx.sendJson(403, { error: '桌宠令牌只能查看和下载皮肤，不能重试生成' });
      return;
    }
    let id: string;
    try {
      id = decodeURIComponent(retryMatch[1]!);
    } catch {
      throw new PetHttpError('桌宠皮肤不存在', 404);
    }
    await retryPetSkinFromSavedWork(ctx, port, petsDir, id);
    return;
  }

  const itemMatch = /^\/api\/pet\/skins\/([^/]+)$/.exec(path);
  if (!itemMatch) {
    ctx.sendJson(404, { error: '没有这个接口' });
    return;
  }
  let id: string;
  try {
    id = decodeURIComponent(itemMatch[1]!);
  } catch {
    throw new PetHttpError('桌宠皮肤不存在', 404);
  }
  if (method === 'GET' || method === 'HEAD') {
    const record = getPetSkin(petsDir, id);
    if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
    ctx.sendJson(200, { skin: petSkinPayload(record), budget: port.budget(), atlasPlan: petAtlasPlanInfo(port.config.relay) });
    return;
  }
  if (method === 'DELETE' && options.allowMutations) {
    if (!isPetSkinId(id)) throw new PetHttpError('桌宠皮肤不存在', 404);
    const record = getPetSkin(petsDir, id);
    if (!record) throw new PetHttpError('桌宠皮肤不存在', 404);
    if (record.status === 'running') {
      throw new PetHttpError('这个桌宠皮肤正在生成，等它完成后再删', 409);
    }
    if (!deletePetSkin(petsDir, id)) throw new PetHttpError('桌宠皮肤不存在', 404);
    ctx.sendJson(200, {
      skins: listPetSkins(petsDir).map(petSkinPayload),
      budget: port.budget(),
      atlasPlan: petAtlasPlanInfo(port.config.relay),
    });
    return;
  }
  ctx.sendJson(method === 'DELETE' ? 403 : 405, { error: '不支持的请求方法' });
}

/** 桌宠个人令牌专用路由：只开放 /api/pet/skins*（列表、详情、bundle 下载；写入类方法一律 403）。 */
export async function routePetBearer(ctx: PetHttpContext, port: PetServicePort): Promise<void> {
  if (ctx.path === '/api/pet/skins' || ctx.path.startsWith('/api/pet/skins/')) {
    await routePetSkins(ctx, port, { allowMutations: false });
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