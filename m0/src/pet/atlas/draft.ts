import { ATLAS_GENERATED_ACTIONS, PET_ATLAS_ACTIONS } from './layout.ts';
import {
  atlasPreviewVersion,
  loadAtlasBase,
  loadAtlasRow,
  loadAtlasRowProblems,
  readyAtlasActions,
} from './work.ts';

/** 弹窗九项：标准底图 + 8 个实际生图动作行（running-left 由 running-right 镜像派生）。 */
export const ATLAS_DRAFT_BASE = 'base';
export const ATLAS_DRAFT_ITEMS: readonly string[] = [ATLAS_DRAFT_BASE, ...ATLAS_GENERATED_ACTIONS];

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
  return key === ATLAS_DRAFT_BASE || ATLAS_GENERATED_ACTIONS.includes(key);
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

/** 从 work 产物与 failed.json 推导九项状态；缺帧、坏帧都退回 pending/failed。 */
export async function loadAtlasDraft(workDir: string, skinId?: string): Promise<AtlasDraftState> {
  const baseReady = Boolean(loadAtlasBase(workDir));
  const items: AtlasDraftItem[] = [draftItem(workDir, skinId, ATLAS_DRAFT_BASE, baseReady)];
  for (const action of ATLAS_GENERATED_ACTIONS) {
    const frames = await loadAtlasRow(workDir, action);
    items.push(draftItem(workDir, skinId, action, Boolean(frames)));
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

/** 列表/卡片用的轻量摘要：只检查底图和每行帧文件存在，不做逐帧图片质检。 */
export function atlasDraftSummary(workDir: string): AtlasDraftSummary {
  const readyCount = (loadAtlasBase(workDir) ? 1 : 0) + readyAtlasActions(workDir).length;
  const totalCount = ATLAS_DRAFT_ITEMS.length;
  return { readyCount, totalCount, allReady: readyCount === totalCount };
}

export async function isAtlasDraftItemReady(workDir: string, key: string): Promise<boolean> {
  if (key === ATLAS_DRAFT_BASE) return Boolean(loadAtlasBase(workDir));
  if (!ATLAS_GENERATED_ACTIONS.includes(key)) return false;
  return Boolean(await loadAtlasRow(workDir, key));
}
