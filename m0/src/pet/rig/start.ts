import { describeError } from '../../http.ts';
import { LookSetJobConflictError } from '../../lookset-jobs.ts';
import { PetHttpError } from '../http-error.ts';
import { newPetSkinId } from '../ids.ts';
import { petSkinPayload } from '../presenter.ts';
import type { PetHttpContext, PetServicePort } from '../routes.ts';
import {
  completePetSkin,
  createPetSkin,
  failPetSkin,
  getPetSkin,
  normalizePetSkinDisplayName,
} from '../skins.ts';
import type { PetSkinSource } from '../start-source.ts';
import { buildPetRigPlan, type PetRigPlan } from './plan.ts';
import { assertPetRigRunReady, runPetRig } from './run.ts';
import { petRigPlanInfo } from './worker-client.ts';

/** 从一张来源图启动 2.5D 骨骼桌宠后台任务：plan 估费/配额 → 生成 + 拆层 → 打包落盘。 */
export async function createPetRigSkinFromSource(
  ctx: PetHttpContext,
  port: PetServicePort,
  petsDir: string,
  body: Record<string, unknown>,
  source: PetSkinSource,
): Promise<void> {
  let plan: PetRigPlan;
  try {
    plan = buildPetRigPlan(port.config.relay, {
      candidates: body.candidates,
      expressions: body.expressions,
      budgetCny: body.budgetCny,
    });
  } catch (error) {
    throw new PetHttpError(describeError(error), 400);
  }
  assertPetRigRunReady(port.config, { autoFit: !port.generatePetRig });
  port.assertQuota(plan.imageCalls);
  const id = newPetSkinId();
  const displayName = normalizePetSkinDisplayName(body.displayName, `${source.sourceLabel} 2.5D 桌宠`);
  const record = createPetSkin(petsDir, {
    id,
    displayName,
    sourceRunId: source.sourceRunId,
    sourceKind: source.sourceKind,
    sourceLabel: source.sourceLabel,
    ...(source.setIdForRecord ? { setId: source.setIdForRecord, slot: source.slot, slotLabel: source.sourceLabel } : {}),
    renderKind: 'rig',
  });

  const runner = async (): Promise<{ runId: string }> => {
    try {
      const generate = port.generatePetRig ?? runPetRig;
      const outcome = await generate({
        sourceRunId: source.sourceRunId,
        ...(source.setIdForRecord ? { setId: source.setIdForRecord } : {}),
        slot: source.slot,
        slotLabel: source.sourceLabel,
        shot: { bytes: source.shotBytes, mime: source.shotMime },
        config: port.config,
        skinId: id,
        displayName,
        plan,
        ...(port.runsDir ? { runsDir: port.runsDir } : {}),
        ...(port.recorder ? { recorder: port.recorder } : {}),
      });
      if (outcome.record.status !== 'succeeded' || !outcome.skin) {
        const message = outcome.record.error || '2.5D 桌宠生成失败';
        failPetSkin(petsDir, id, message);
        throw new Error(message);
      }
      completePetSkin(petsDir, id, {
        manifest: outcome.skin.manifest,
        files: outcome.skin.files,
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
    port.looksetJobs().start(port.jobOwner, id, 'sprite', [source.slot], runner, { concurrency: 1 });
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
    rigPlan: petRigPlanInfo(port.config.relay),
  });
}
