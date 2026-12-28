import {
  relayEstimateCostCny,
  resolveVisionApiKey,
  visionEstimateCostCny,
  type RelayConfig,
} from '../../config.ts';
import { ATLAS_GENERATED_ACTIONS } from './layout.ts';

/** 单个动作行质检不过时最多重试的次数（只重生成该行）。视觉 QA 修补也受该额度约束。 */
export const PET_ATLAS_MAX_ROW_RETRIES = 1;
/** 生成完成后视觉模型 contact sheet 复核次数（不含修补后的二次复核）。 */
export const PET_ATLAS_VISION_CALLS = 1;

export interface PetAtlasPlan {
  /** 标准底图调用数（固定 1 次）。 */
  baseCalls: number;
  /** 需要单独生图的动作行数（running-left 由 running-right 镜像派生）。 */
  rowCalls: number;
  /** 典型生图次数：底图 + 8 行。 */
  imageCalls: number;
  /** 最坏生图次数：每行最多重试 maxRowRetries 次。 */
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

export function buildPetAtlasPlan(relay: RelayConfig): PetAtlasPlan {
  const baseCalls = 1;
  const rowCalls = ATLAS_GENERATED_ACTIONS.length;
  const imageCalls = baseCalls + rowCalls;
  const maxImageCalls = imageCalls + rowCalls * PET_ATLAS_MAX_ROW_RETRIES;
  const visionCalls = PET_ATLAS_VISION_CALLS;
  const estimatedCostCny = Math.round(
    (imageCalls * relayEstimateCostCny(relay) + visionCalls * visionEstimateCostCny(relay)) * 10000,
  ) / 10000;
  return {
    baseCalls,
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
