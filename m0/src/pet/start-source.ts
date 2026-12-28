import { readFileSync } from 'node:fs';
import { isLookSetId, isShotSlot } from '../looksets.ts';
import type { OotdIdentityReference } from '../ootd.ts';
import { PetHttpError } from './http-error.ts';
import type { PetServicePort } from './routes.ts';
import {
  petHistoryLabel,
  petHistoryResultFile,
  petResultMime,
  type PetLooksetShotSource,
  type PetSourcesPort,
} from './sources.ts';

/** 把服务端口接成来源模块需要的惰性回调；lookSets 只在真正列出来源时触发。 */
export function petSourcesPortOf(port: PetServicePort): PetSourcesPort {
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

export interface PetSkinSource {
  sourceKind: 'history' | 'lookset-shot';
  sourceRunId: string;
  sourceLabel: string;
  setIdForRecord?: string;
  slot: string;
  shotBytes: Buffer;
  shotMime: string;
  identity?: OotdIdentityReference;
}

/** 解析桌宠生成请求的来源：一张历史结果图或一张已完成的多拍造型图。 */
export async function resolvePetSkinSource(port: PetServicePort, body: Record<string, unknown>): Promise<PetSkinSource> {
  const runIdRaw = typeof body.runId === 'string' ? body.runId.trim() : '';
  const setId = typeof body.setId === 'string' ? body.setId.trim() : '';
  const slotRaw = typeof body.slot === 'string' ? body.slot.trim() : '';
  if (runIdRaw && (setId || slotRaw)) throw new PetHttpError('只能选择一张来源图片', 400);

  if (runIdRaw) {
    const resultRecord = port.getRunRecord(runIdRaw);
    if (!resultRecord || resultRecord.kind !== 'tryon') throw new PetHttpError('结果图不存在', 404);
    if (resultRecord.status !== 'succeeded') throw new PetHttpError('这张历史结果还没生成成功', 409);
    const filePath = petHistoryResultFile(petSourcesPortOf(port), resultRecord);
    if (!filePath) throw new PetHttpError('结果图文件不存在', 409);
    let shotBytes: Buffer;
    try {
      shotBytes = readFileSync(filePath);
    } catch {
      throw new PetHttpError('结果图文件不存在', 409);
    }
    const identity = await port.resolvePersonIdentity(resultRecord.personId);
    return {
      sourceKind: 'history',
      sourceRunId: resultRecord.runId,
      sourceLabel: petHistoryLabel(resultRecord),
      slot: 'history',
      shotBytes,
      shotMime: petResultMime(filePath),
      ...(identity ? { identity } : {}),
    };
  }

  if (!setId || !isLookSetId(setId)) throw new PetHttpError('请选择一套搭配造型', 400);
  if (!slotRaw || !isShotSlot(slotRaw)) throw new PetHttpError('造型图不存在', 404);
  const store = port.lookSets();
  const set = store.get(setId);
  if (!set || set.kind !== 'ootd') throw new PetHttpError('搭配集不存在', 404);
  const shot = set.shots.find((item) => item.slot === slotRaw);
  if (!shot) throw new PetHttpError('造型图不存在', 404);
  if (shot.status !== 'succeeded' || !store.hasSlot(set.id, shot.slot)) {
    throw new PetHttpError('请先完成这张造型图', 409);
  }
  const shotBytes = readFileSync(store.slotPath(set.id, shot.slot));
  const sourceLabel = port.shotTitle(set, shot);
  const identity = await port.resolveOotdIdentity(set);
  return {
    sourceKind: 'lookset-shot',
    sourceRunId: set.sourceRunId,
    sourceLabel,
    setIdForRecord: set.id,
    slot: shot.slot,
    shotBytes,
    shotMime: 'image/jpeg',
    ...(identity ? { identity } : {}),
  };
}
