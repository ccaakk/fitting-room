import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_ACTIONS } from './layout.ts';
import {
  parseRunningSlotDraftKey,
  RUNNING_ROW_ACTION,
  RUNNING_SLOT_NAMES,
  runningSlotDraftKey,
} from './running-slots.ts';
import {
  atlasPreviewVersion,
  loadAtlasBase,
  loadAtlasRow,
  loadAtlasRowProblems,
  loadRunningSlot,
  loadRunningSlots,
  readyAtlasActions,
  readyRunningSlots,
} from './work.ts';

/** 弹窗 12 项：标准底图 + 7 个普通动作行 + 向右跑 4 张单帧（running-left 由 running-right 镜像派生）。 */
export const ATLAS_DRAFT_BASE = 'base';
export const ATLAS_DRAFT_RUNNING_SLOT_KEYS: readonly string[] = RUNNING_SLOT_NAMES.map(runningSlotDraftKey);
export const ATLAS_DRAFT_ITEMS: readonly string[] = [
  ATLAS_DRAFT_BASE,
  ...ATLAS_GENERATED_ACTIONS.flatMap((action) =>
    action === RUNNING_ROW_ACTION ? ATLAS_DRAFT_RUNNING_SLOT_KEYS : [action],
  ),
];

export type AtlasDraftItemStatus = 'pending' | 'ready' | 'failed';

export interface AtlasDraftItem {
  key: string;
  status: AtlasDraftItemStatus;
  problems?: string[];
  previewUrl?: string;
}

export interface AtlasDraftState {
  items: AtlasDraftItem[];
  mirrored: Array<{ key: string; mirrorOf: string }>;
  allReady: boolean;
  readyCount: number;
  totalCount: number;
}

export interface AtlasDraftSummary {
  readyCount: number;
  totalCount: number;
  allReady: boolean;
}

export function isAtlasDraftItemKey(key: string): boolean {
  return (
    key === ATLAS_DRAFT_BASE ||
    parseRunningSlotDraftKey(key) !== undefined ||
    ATLAS_GENERATED_ACTIONS.includes(key)
  );
}

function previewUrlOf(skinId: string | undefined, key: string, ready: boolean, workDir: string): string | undefined {
  if (!ready || !skinId) return undefined;
  const version = atlasPreviewVersion(workDir, key);
  if (version === undefined) return undefined;
  return `/api/pet/skins/${encodeURIComponent(skinId)}/items/${encodeURIComponent(key)}/preview?v=${version}`;
}

function draftItem(
  workDir: string,
  skinId: string | undefined,
  key: string,
  ready: boolean,
): AtlasDraftItem {
  const previewUrl = previewUrlOf(skinId, key, ready, workDir);
  if (ready) return { key, status: 'ready', ...(previewUrl ? { previewUrl } : {}) };
  const problems = loadAtlasRowProblems(workDir, key);
  if (problems && problems.length > 0) return { key, status: 'failed', problems };
  return { key, status: 'pending' };
}

/** 从 work 产物与 failed.json 推导 12 项状态；缺帧、坏帧都退回 pending/failed。 */
export async function loadAtlasDraft(workDir: string, skinId?: string): Promise<AtlasDraftState> {
  const items: AtlasDraftItem[] = [];
  for (const key of ATLAS_DRAFT_ITEMS) {
    const ready = await isAtlasDraftItemReady(workDir, key);
    items.push(draftItem(workDir, skinId, key, ready));
  }
  const readyCount = items.filter((item) => item.status === 'ready').length;
  const mirrored = PET_ATLAS_ACTIONS
    .filter((action) => action.mirrorOf)
    .map((action) => ({ key: action.name, mirrorOf: action.mirrorOf! }));
  return {
    items,
    mirrored,
    readyCount,
    totalCount: items.length,
    allReady: readyCount === items.length,
  };
}

/** 列表/卡片用的轻量摘要：只检查底图、普通动作行文件和跑步单帧文件存在，不做图片质检。 */
export function atlasDraftSummary(workDir: string): AtlasDraftSummary {
  const readyActions = readyAtlasActions(workDir).filter((action) => action !== RUNNING_ROW_ACTION).length;
  const readyCount = (loadAtlasBase(workDir) ? 1 : 0) + readyActions + readyRunningSlots(workDir).length;
  const totalCount = ATLAS_DRAFT_ITEMS.length;
  return { readyCount, totalCount, allReady: readyCount === totalCount };
}

export async function isAtlasDraftItemReady(workDir: string, key: string): Promise<boolean> {
  if (key === ATLAS_DRAFT_BASE) return Boolean(loadAtlasBase(workDir));
  const slot = parseRunningSlotDraftKey(key);
  if (slot) return Boolean(await loadRunningSlot(workDir, slot));
  if (key === RUNNING_ROW_ACTION) return Boolean(await loadRunningSlots(workDir));
  if (!ATLAS_GENERATED_ACTIONS.includes(key)) return false;
  return Boolean(await loadAtlasRow(workDir, key));
}
