import {
  relayEstimateCostCny,
  resolveVisionApiKey,
  visionEstimateCostCny,
  type RelayConfig,
} from '../../config.ts';
import { ATLAS_GENERATED_ACTIONS } from './layout.ts';

/** 单个动作行质检不过时最多重试的次数（只重生成该行）。视觉 QA 修补也受该额度约束。 */
export const PET_ATLAS_MAX_ROW_RETRIES = 1;
/** 标准底图生成失败时最多自动重试的次数。 */
export const PET_ATLAS_MAX_BASE_RETRIES = 1;
/** 生成完成后视觉模型 contact sheet 复核次数（不含修补后的二次复核）。 */
export const PET_ATLAS_VISION_CALLS = 1;
/** 跑步右向行改为 A1/B1/A2/B2 四张单帧生成，再由代码交替拼成 8 格。 */
export const PET_ATLAS_RUNNING_FRAME_CALLS = 4;

export interface PetAtlasPlan {
  /** 本次实际需要生成的标准底图调用数（新建为 1，续跑已有底图为 0）。 */
  baseCalls: number;
  maxBaseRetries: number;
  /** 含底图重试的最坏底图调用数。 */
  maxBaseCalls: number;
  /** 本次需要单独生图的动作行数（running-left 由 running-right 镜像派生）。 */
  rowCalls: number;
  /** 典型生图次数：底图 + 动作行。 */
  imageCalls: number;
  /** 最坏生图次数：底图与各行分别计入重试。 */
  maxImageCalls: number;
  maxRowRetries: number;
  /** 视觉模型复核次数（不算生图）。 */
  visionCalls: number;
  estimatedCostCny: number;
}

export interface PetAtlasPlanInfo extends PetAtlasPlan {
  available: boolean;
  reason?: string;
  visionQa: boolean;
}

export interface PetAtlasPlanOverrides {
  baseCalls?: number;
  rowCalls?: number;
  /** 本次要生成的跑步右向行数（0 或 1）；不传时只有整套 8 行默认算 1 行。 */
  runningRowCalls?: number;
  visionCalls?: number;
}

export function buildPetAtlasPlan(relay: RelayConfig, overrides: PetAtlasPlanOverrides = {}): PetAtlasPlan {
  const baseCalls = overrides.baseCalls ?? 1;
  const rowCalls = overrides.rowCalls ?? ATLAS_GENERATED_ACTIONS.length;
  const runningRowCalls = overrides.runningRowCalls ?? (overrides.rowCalls === undefined ? 1 : 0);
  const regularRowCalls = Math.max(0, rowCalls - runningRowCalls);
  const runningFrameCalls = runningRowCalls * PET_ATLAS_RUNNING_FRAME_CALLS;
  const maxBaseRetries = PET_ATLAS_MAX_BASE_RETRIES;
  const maxBaseCalls = baseCalls * (1 + maxBaseRetries);
  const imageCalls = baseCalls + regularRowCalls + runningFrameCalls;
  const maxImageCalls = maxBaseCalls + (regularRowCalls + runningFrameCalls) * (1 + PET_ATLAS_MAX_ROW_RETRIES);
  const visionCalls = overrides.visionCalls ?? PET_ATLAS_VISION_CALLS;
  const estimatedCostCny = Math.round(
    (imageCalls * relayEstimateCostCny(relay) + visionCalls * visionEstimateCostCny(relay)) * 10000,
  ) / 10000;
  return {
    baseCalls,
    maxBaseRetries,
    maxBaseCalls,
    rowCalls,
    imageCalls,
    maxImageCalls,
    maxRowRetries: PET_ATLAS_MAX_ROW_RETRIES,
    visionCalls,
    estimatedCostCny,
  };
}

/** 桌宠接口返回给网页端的计划信息：是否可用、默认费用与最坏调用次数。 */
export function petAtlasPlanInfo(relay: RelayConfig): PetAtlasPlanInfo {
  const plan = buildPetAtlasPlan(relay);
  const visionQa = Boolean(relay.visionModel?.trim() && resolveVisionApiKey(relay));
  if (!relay.apiKey) {
    return {
      ...plan,
      available: false,
      visionQa,
      reason: '生成桌宠图集需要生图 Key：请配置 RELAY_API_KEY 或 SAMPLE_API_KEY',
    };
  }
  return { ...plan, available: true, visionQa };
}
