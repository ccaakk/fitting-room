import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { describeError } from '../http.ts';
import { RUNS_DIR } from '../ledger.ts';
import { LookSetJobConflictError, type LookSetJobRegistry } from '../lookset-jobs.ts';
import { isLookSetId, isShotSlot, type LookSetStore, type OotdSet } from '../looksets.ts';
import type { OotdIdentityReference } from '../ootd.ts';
import type { ListRunsOptions, RunRecorder } from '../run-store.ts';
import type { StoredRunRecord } from '../types.ts';
import {
  assertPetActionSheetReady,
  runPetActionSheet,
  type PetActionSheetInput,
  type PetActionSheetOutcome,
} from './action-sheet/run.ts';
import { PetHttpError } from './http-error.ts';
import { isPetSkinId, newPetSkinId } from './ids.ts';
import { petSkinPayload } from './presenter.ts';
import {
  completePetSkin,
  createPetSkin,
  deletePetSkin,
  failPetSkin,
  getPetSkin,
  listPetSkins,
  normalizePetSkinDisplayName,
  petSkinBundlePath,
  petSkinMediaPath,
} from './skins.ts';
import {
  parsePetSourcesQuery,
  petHistoryLabel,
  petHistoryResultFile,
  petResultMime,
  petSourcesPage,
  type PetLooksetShotSource,
  type PetSourcesPort,
} from './sources.ts';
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
  looksetJobs: () => LookSetJobRegistry;
  /** 桌宠生成任务在共享任务表里的 owner 命名空间，避免和搭配集任务冲突。 */
  jobOwner: string;
  budget: () => { reservedCny: number };
  assertQuota: (count: number) => void;
  shotTitle: (set: OotdSet, shot: OotdSet['shots'][number]) => string;
  resolvePersonIdentity: (personId: string | undefined) => Promise<OotdIdentityReference | undefined>;
  resolveOotdIdentity: (set: OotdSet) => Promise<OotdIdentityReference | undefined>;
  /** 测试时注入假生成函数；缺省走真实 runPetActionSheet。 */
  generatePetActionSheet?: (input: PetActionSheetInput) => Promise<PetActionSheetOutcome>;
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

/** 把服务端口接成来源模块需要的惰性回调；lookSets 只在真正列出来源时触发。 */
function sourcesPortOf(port: PetServicePort): PetSourcesPort {
  return {
    ...(port.runsDir ? { runsDir: port.runsDir } : {}),
    ...(port.listRuns ? { listRuns: port.listRuns } : {}),
    loadLocalRecords: port.loadLocalRecords,
    safeRunFile: port.safeRunFile,
    listLooksetShots: () => {
      const store = port.lookSets();
      const shots: PetLooksetShotSource[] = [];
      for (const set of store.list('ootd')) {
        if (set.kind !== 'ootd') continue;
        for (const shot of set.shots) {
          if (shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) continue;
          shots.push({
            setId: set.id,
            slot: shot.slot,
            slotLabel: port.shotTitle(set, shot),
            sourceRunId: set.sourceRunId,
            createdAt: set.createdAt,
            ...(set.personName !== undefined ? { personName: set.personName } : {}),
            ...(set.personId !== undefined ? { personId: set.personId } : {}),
          });
        }
      }
      return shots;
    },
  };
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

/** 从一张历史结果或已完成的多拍造型图启动桌宠动作表任务：1 次生图，后台抠图并打包。 */
async function createPetSkinFromSource(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
): Promise<void> {
  const body = await ctx.readJsonObject();
  const runIdRaw = typeof body.runId === 'string' ? body.runId.trim() : '';
  const setId = typeof body.setId === 'string' ? body.setId.trim() : '';
  const slotRaw = typeof body.slot === 'string' ? body.slot.trim() : '';
  if (runIdRaw && (setId || slotRaw)) throw new PetHttpError('只能选择一张来源图片', 400);

  let sourceKind: 'history' | 'lookset-shot';
  let sourceRunId: string;
  let sourceLabel: string;
  let setIdForRecord: string | undefined;
  let slot: string;
  let shotBytes: Buffer;
  let shotMime: string;
  let identity: OotdIdentityReference | undefined;

  if (runIdRaw) {
    const resultRecord = port.getRunRecord(runIdRaw);
    if (!resultRecord || resultRecord.kind !== 'tryon') throw new PetHttpError('结果图不存在', 404);
    if (resultRecord.status !== 'succeeded') throw new PetHttpError('这张历史结果还没生成成功', 409);
    const filePath = petHistoryResultFile(sourcesPortOf(port), resultRecord);
    if (!filePath) throw new PetHttpError('结果图文件不存在', 409);
    try {
      shotBytes = readFileSync(filePath);
    } catch {
      throw new PetHttpError('结果图文件不存在', 409);
    }
    sourceKind = 'history';
    sourceRunId = resultRecord.runId;
    sourceLabel = petHistoryLabel(resultRecord);
    slot = 'history';
    shotMime = petResultMime(filePath);
    identity = await port.resolvePersonIdentity(resultRecord.personId);
  } else {
    if (!setId || !isLookSetId(setId)) throw new PetHttpError('请选择一套搭配造型');
    if (!slotRaw || !isShotSlot(slotRaw)) throw new PetHttpError('造型图不存在', 404);
    const store = port.lookSets();
    const set = store.get(setId);
    if (!set || set.kind !== 'ootd') throw new PetHttpError('搭配集不存在', 404);
    const shot = set.shots.find((item) => item.slot === slotRaw);
    if (!shot) throw new PetHttpError('造型图不存在', 404);
    if (shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) {
      throw new PetHttpError('请先完成这张造型图', 409);
    }
    shotBytes = readFileSync(store.slotPath(set.id, shot.slot));
    sourceKind = 'lookset-shot';
    sourceRunId = set.sourceRunId;
    sourceLabel = port.shotTitle(set, shot);
    setIdForRecord = set.id;
    slot = shot.slot;
    shotMime = 'image/jpeg';
    identity = await port.resolveOotdIdentity(set);
  }

  const needsMatte = !port.generatePetActionSheet;
  assertPetActionSheetReady(port.config, { matte: needsMatte });
  port.assertQuota(1);
  const id = newPetSkinId();
  const displayName = normalizePetSkinDisplayName(body.displayName, `${sourceLabel} 桌宠`);
  const record = createPetSkin(petsDir, {
    id,
    displayName,
    sourceRunId,
    sourceKind,
    sourceLabel,
    ...(setIdForRecord ? { setId: setIdForRecord, slot, slotLabel: sourceLabel } : {}),
  });

  const runner = async (): Promise<{ runId: string }> => {
    try {
      const generate = port.generatePetActionSheet ?? runPetActionSheet;
      const outcome = await generate({
        sourceRunId,
        ...(setIdForRecord ? { setId: setIdForRecord } : {}),
        slot,
        slotLabel: sourceLabel,
        shot: { bytes: shotBytes, mime: shotMime },
        ...(identity ? { identity } : {}),
        config: port.config,
        skinId: id,
        displayName,
        ...(port.runsDir ? { runsDir: port.runsDir } : {}),
        ...(port.recorder ? { recorder: port.recorder } : {}),
      });
      if (outcome.record.status !== 'succeeded' || !outcome.skin) {
        const message = outcome.record.error || '桌宠动作表生成失败';
        failPetSkin(petsDir, id, message);
        throw new Error(message);
      }
      completePetSkin(petsDir, id, {
        manifest: outcome.skin.manifest,
        files: outcome.skin.files,
        ...(outcome.sheetPng ? { sourceSheetPng: outcome.sheetPng } : {}),
        runId: outcome.record.runId,
        estimatedCostCny: outcome.record.estimatedCostCny,
        actualCostCny: outcome.record.actualCostCny,
      });
      return { runId: outcome.record.runId };
    } catch (error) {
      failPetSkin(petsDir, id, describeError(error));
      throw error;
    }
  };

  try {
    port.looksetJobs().start(port.jobOwner, id, 'sprite', [slot], runner, { concurrency: 1 });
  } catch (error) {
    if (error instanceof LookSetJobConflictError) {
      failPetSkin(petsDir, id, '任务启动冲突，请重试');
      throw new PetHttpError(error.message, 409);
    }
    throw error;
  }
  ctx.sendJson(200, {
    skin: petSkinPayload(getPetSkin(petsDir, id) ?? record),
    budget: port.budget(),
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
    ctx.sendJson(200, { skin: petSkinPayload(record), budget: port.budget() });
    return;
  }
  if (method === 'DELETE' && options.allowMutations) {
    if (!isPetSkinId(id)) throw new PetHttpError('桌宠皮肤不存在', 404);
    if (port.looksetJobs().isActive(port.jobOwner, id)) {
      throw new PetHttpError('这个桌宠皮肤正在生成，等它完成后再删', 409);
    }
    if (!deletePetSkin(petsDir, id)) throw new PetHttpError('桌宠皮肤不存在', 404);
    ctx.sendJson(200, {
      skins: listPetSkins(petsDir).map(petSkinPayload),
      budget: port.budget(),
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
  ctx.sendJson(200, petSourcesPage(sourcesPortOf(port), parsePetSourcesQuery(ctx.url)));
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
  ctx.sendFile(mediaPath, { noStore: true });
}