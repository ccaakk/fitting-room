import { join } from 'node:path';
import { describeError } from '../http.ts';
import { removeAtlasWork, hasAtlasWork } from './atlas/work.ts';
import { runPetAtlas, type PetAtlasInput } from './atlas/run.ts';
import type { PetServicePort } from './routes.ts';
import { completePetSkin, failPetSkin, getPetSkin, petSkinDir, type PetSkinRecord } from './skins.ts';
import type { PetSkinSource } from './start-source.ts';

export interface GeneratePetAtlasInput {
  port: PetServicePort;
  petsDir: string;
  id: string;
  displayName: string;
  source: PetSkinSource;
}

export function petSkinWorkDir(petsDir: string, id: string): string {
  return join(petSkinDir(petsDir, id), 'work');
}

/**
 * 同步执行一次桌宠图集生成并落成皮肤记录：成功写入成品并清理 work 进度；
 * 失败保留 work 进度（标记 retryable/failedActions），返回最终皮肤状态而不抛错。
 */
export async function runAtlasForSkin(input: GeneratePetAtlasInput): Promise<PetSkinRecord> {
  const { port, petsDir, id, displayName, source } = input;
  const workDir = petSkinWorkDir(petsDir, id);
  const generate = port.generatePetAtlas ?? runPetAtlas;
  const atlasInput: PetAtlasInput = {
    sourceRunId: source.sourceRunId,
    ...(source.setIdForRecord ? { setId: source.setIdForRecord } : {}),
    slot: source.slot,
    slotLabel: source.sourceLabel,
    shot: { bytes: source.shotBytes, mime: source.shotMime },
    ...(source.identity ? { identity: source.identity } : {}),
    config: port.config,
    skinId: id,
    displayName,
    ...(port.runsDir ? { runsDir: port.runsDir } : {}),
    ...(port.recorder ? { recorder: port.recorder } : {}),
    workDir,
  };
  try {
    const outcome = await generate(atlasInput);
    if (outcome.record.status !== 'succeeded' || !outcome.skin) {
      const message = outcome.record.error || '桌宠图集生成失败';
      const failed = failPetSkin(petsDir, id, message, {
        ...(outcome.failedActions !== undefined ? { failedActions: outcome.failedActions } : {}),
        retryable: hasAtlasWork(workDir),
      });
      return getPetSkin(petsDir, id) ?? failed!;
    }
    const completed = completePetSkin(petsDir, id, {
      manifest: outcome.skin.manifest,
      files: outcome.skin.files,
      ...(outcome.atlasPng ? { sourceSheetPng: outcome.atlasPng } : {}),
      runId: outcome.record.runId,
      estimatedCostCny: outcome.record.estimatedCostCny,
      actualCostCny: outcome.record.actualCostCny,
    });
    removeAtlasWork(workDir);
    return getPetSkin(petsDir, id) ?? completed;
  } catch (error) {
    const failed = failPetSkin(petsDir, id, describeError(error), { retryable: hasAtlasWork(workDir) });
    return getPetSkin(petsDir, id) ?? failed!;
  }
}
