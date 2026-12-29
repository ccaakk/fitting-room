/**
 * 向右跑拆成 4 张单帧（A1/B1/A2/B2）分别生成、分别重试；
 * 这里只放 slot 名称与草稿 key 映射，不依赖其他图集模块，避免循环引用。
 */
export const RUNNING_ROW_ACTION = 'running-right';

export const RUNNING_SLOT_NAMES = ['A1', 'B1', 'A2', 'B2'] as const;

export type RunningSlotName = (typeof RUNNING_SLOT_NAMES)[number];

const RUNNING_SLOT_KEY_PREFIX = `${RUNNING_ROW_ACTION}:`;

export function runningSlotDraftKey(name: RunningSlotName): string {
  return `${RUNNING_SLOT_KEY_PREFIX}${name}`;
}

export function isRunningSlotName(value: string): value is RunningSlotName {
  return (RUNNING_SLOT_NAMES as readonly string[]).includes(value);
}

export function parseRunningSlotDraftKey(key: string): RunningSlotName | undefined {
  if (!key.startsWith(RUNNING_SLOT_KEY_PREFIX)) return undefined;
  const name = key.slice(RUNNING_SLOT_KEY_PREFIX.length);
  return isRunningSlotName(name) ? name : undefined;
}

export function isRunningSlotDraftKey(key: string): boolean {
  return parseRunningSlotDraftKey(key) !== undefined;
}
