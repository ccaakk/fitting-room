import type { GarmentCategory } from '../../src/core/catalog.ts';
import type { RelayVersion } from '../../src/core/relay.ts';
import type { RelayImageRef } from './ports/relay.ts';

export type ModelStyle = 'original' | 'studio';
export type WardrobeSlot = 'front' | 'back' | `detail-${number}`;

export interface StoredPose {
  id: string;
  presetId: string;
  label: string;
  file: string;
  createdAt?: string;
  source: boolean;
  generated: boolean;
}

export interface StoredModel {
  id: string;
  name: string;
  builtin: boolean;
  style: ModelStyle;
  createdAt?: string;
  referenceFile: string;
  sourcePoseId: string;
  preservePrompt: string;
  poses: StoredPose[];
}

export interface StoredWardrobeItem {
  id: string;
  category: GarmentCategory;
  subcategory: string;
  brand?: string;
  model?: string;
  color?: string;
  link?: string;
  notes?: string;
  images: Partial<Record<WardrobeSlot, string>>;
  createdAt: string;
  updatedAt?: string;
}

export interface StoredSettings {
  baseUrl?: string;
  model?: string;
  version?: RelayVersion;
}

export interface PoseView {
  id: string;
  presetId: string;
  label: string;
  source: boolean;
  generated: boolean;
  createdAt?: string;
  mediaUrl: string;
}

export interface ModelView {
  id: string;
  name: string;
  builtin: boolean;
  style: ModelStyle;
  sourcePoseId: string;
  preservePrompt: string;
  createdAt?: string;
  poses: PoseView[];
}

export interface WardrobeView {
  id: string;
  category: GarmentCategory;
  subcategory: string;
  subcategoryName?: string;
  brand?: string;
  model?: string;
  color?: string;
  link?: string;
  notes?: string;
  name: string;
  createdAt: string;
  updatedAt?: string;
  images: Record<string, string>;
}

export interface RelayView {
  model: string;
  version: RelayVersion;
  baseUrl: string;
  keyConfigured: boolean;
  keyHint?: string;
  unitCostCny: number;
  overrideActive: boolean;
  versionOverride: boolean;
}

export interface BudgetView {
  reservedCny: number;
}

export interface HistoryItemView {
  runId: string;
  caseId: string;
  provider: 'relay';
  mode: 'single' | 'outfit' | 'pose';
  status: 'succeeded' | 'failed' | 'unknown';
  durationMs: number;
  estimatedCostCny: number;
  startedAt: string;
  resultUrl?: string;
  downloadUrl?: string;
  error?: string;
  notes?: string;
  kind?: 'tryon' | 'pose';
}

export type AttemptStatus = 'submitting' | 'polling' | 'downloading' | 'succeeded' | 'failed' | 'unknown';
export type AttemptKind = 'tryon' | 'pose';

export interface AttemptRecord {
  id: string;
  kind: AttemptKind;
  /** 页面上显示的名称；试衣是衣服组合，姿势是“模特 · 姿势”。 */
  title: string;
  mode: 'single' | 'outfit' | 'pose';
  status: AttemptStatus;
  createdAt: string;
  updatedAt: string;
  startedAtMs: number;
  finishedAtMs?: number;
  durationMs: number;
  estimateCny: number;
  costRecorded: boolean;
  actualCostCny?: number;
  refunded?: boolean;
  providerTaskId?: string;
  baseUrl: string;
  model: string;
  error?: string;
  notes?: string;
  resultFile?: string;
  resultMime?: string;
  // 姿势生成成功后的落库参数；finalize 可重复执行。
  pose?: {
    modelId: string;
    poseId: string;
    presetId: string;
    label: string;
    sourcePoseIdResult?: string;
  };
}

export interface BootstrapView {
  catalog: {
    models: ModelView[];
    presets: Array<{ id: string; name: string; note: string; prompt: string; studioOnly?: boolean }>;
    persons: Array<{ id: string; name: string; note: string; mediaUrl: string }>;
    garments: Array<{ id: string; name: string; note: string; category: string; subcategory?: string; mediaUrl: string }>;
    taxonomy: unknown;
    maxGarments: number;
    assetReady: Record<string, boolean>;
  };
  wardrobe: WardrobeView[];
  relay: RelayView;
  budget: BudgetView;
  history: HistoryItemView[];
}

export interface TryonInput {
  personId: string;
  poseId?: string;
  garmentIds: string[];
  wardrobeIds: string[];
  upload?: { dataUrl: string; filename?: string; subcategory: string };
}

export interface DownloadedResult {
  path: string;
  contentType?: string;
}

export interface RelayAttemptInput {
  kind: AttemptKind;
  title: string;
  mode: 'single' | 'outfit' | 'pose';
  notes?: string;
  personRef: RelayImageRef;
  garmentRefs: RelayImageRef[];
  prompt: string;
  aspectRatio: string;
  resolution: string;
  pose?: AttemptRecord['pose'];
}
