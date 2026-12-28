import type { AppConfig } from '../../config.ts';
import { RunBlockedError } from '../../run-service.ts';
import { assertPetMatteReady } from '../matte.ts';
import type { PetAtlasVisionFn } from './qa.ts';
import type { PetAtlasExecutor, PetMatteFn } from './rows.ts';

/** 图集单项与合成复核的测试注入点；缺省走真实 relay、内部抠图与视觉模型。 */
export interface PetAtlasRuntime {
  execute?: PetAtlasExecutor;
  matte?: PetMatteFn;
  vision?: PetAtlasVisionFn | false;
}

/** 生成前的环境检查：生图 Key 必填；使用内部 matte 兜底时还要求配置 MATTE_URL。 */
export function assertPetAtlasReady(config: AppConfig, options: { matte?: boolean } = {}): void {
  if (!config.relay.apiKey) {
    throw new RunBlockedError('生成桌宠图集需要生图 Key：请配置 RELAY_API_KEY 或 SAMPLE_API_KEY');
  }
  if (options.matte !== false) assertPetMatteReady();
}
