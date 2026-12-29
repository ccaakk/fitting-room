import type { AppConfig } from '../../config.ts';
import type { ProviderRunResult } from '../../types.ts';

export type PetAtlasExecutor = (config: AppConfig, body: Record<string, unknown>) => Promise<ProviderRunResult>;
export type PetMatteFn = (png: Buffer) => Promise<Buffer>;

export interface AtlasCostTracker {
  add(usage: unknown): void;
  total(): number | undefined;
}

export interface AtlasBaseImage {
  bytes: Buffer;
  mime: string;
}

export interface AtlasRowTask {
  action: string;
  base: AtlasBaseImage;
  config: AppConfig;
  execute: PetAtlasExecutor;
  matte: PetMatteFn;
  runDir: string;
  costs: AtlasCostTracker;
  /** 视觉 QA 要求修补时，首次尝试就带上问题说明。 */
  initialProblems?: readonly string[];
}

export interface AtlasRowResult {
  action: string;
  frames: Buffer[];
  attempts: number;
}

/** 动作行重试耗尽后的错误，附带最后一次质检/生成问题清单。 */
export class AtlasRowError extends Error {
  readonly action: string;
  readonly problems: string[];

  constructor(message: string, action: string, problems: string[]) {
    super(message);
    this.name = 'AtlasRowError';
    this.action = action;
    this.problems = [...problems];
  }
}
