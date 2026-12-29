import type { RelayConfig } from '../config.ts';
import {
  PET_SKIN_CANVAS,
  PET_SKIN_CANVAS_HIRES,
  PET_SKIN_WINDOW,
  type PetSkinCanvasSpec,
} from './frame.ts';

/**
 * 桌宠母版画布与生图尺寸规格（纯逻辑，不依赖 sharp）：
 * - resolvePetCanvas：按中转协议与 petHires 开关选 480×640 或 960×1280 母版
 * - rowGenerationSpec：动作行的生图分辨率（2K/4K）与条带/单格尺寸
 * - canonicalCellSize / canvasWindowScale：合成与追加动作共用的换算
 */

/** 支持 4K 出图的中转协议（openai-images 异步协议不支持 4K）。 */
export const PET_HIRES_PROTOCOLS: readonly string[] = ['gemini', 'media', 'openai-images-sync'];

/** 4K 动作行条带：4 列 × 2 行，单格 1024×1368（3:4）。 */
export const PET_ATLAS_ROW_W_HIRES = 4096;
export const PET_ATLAS_ROW_H_HIRES = 2736;
export const PET_ATLAS_ROW_CELL_W_HIRES = 1024;
export const PET_ATLAS_ROW_CELL_H_HIRES = 1368;

/** 标准 2K 动作行条带与单格尺寸（与 atlas/layout.ts 常量一致）。 */
export const PET_ATLAS_ROW_W_STD = 2048;
export const PET_ATLAS_ROW_H_STD = 1368;
export const PET_ATLAS_ROW_CELL_W_STD = 512;
export const PET_ATLAS_ROW_CELL_H_STD = 684;

export type PetRowResolution = '2K' | '4K';

export interface PetRowGenerationSpec {
  resolution: PetRowResolution;
  stripW: number;
  stripH: number;
  cellW: number;
  cellH: number;
}

export function petHiresSupported(protocol: string): boolean {
  return PET_HIRES_PROTOCOLS.includes(protocol);
}

export function isHiresCanvas(canvas: PetSkinCanvasSpec): boolean {
  return canvas.w > PET_SKIN_CANVAS.w;
}

/** 画布与 240×320 窗口的像素比例（480 母版为 2，960 母版为 4）。 */
export function canvasWindowScale(canvas: PetSkinCanvasSpec): number {
  return canvas.w / PET_SKIN_WINDOW.w;
}

/** 按中转协议与 petHires（缺省视为开启）选母版画布；协议不支持 4K 时回退 480×640。 */
export function resolvePetCanvas(relay: Pick<RelayConfig, 'protocol' | 'petHires'>): PetSkinCanvasSpec {
  if (relay.petHires === false) return PET_SKIN_CANVAS;
  return petHiresSupported(relay.protocol) ? PET_SKIN_CANVAS_HIRES : PET_SKIN_CANVAS;
}

/** 某母版对应的动作行生图规格：960 母版用 4K 条带（1024×1368 单格），480 母版用 2K。 */
export function rowGenerationSpec(canvas: PetSkinCanvasSpec): PetRowGenerationSpec {
  if (isHiresCanvas(canvas)) {
    return {
      resolution: '4K',
      stripW: PET_ATLAS_ROW_W_HIRES,
      stripH: PET_ATLAS_ROW_H_HIRES,
      cellW: PET_ATLAS_ROW_CELL_W_HIRES,
      cellH: PET_ATLAS_ROW_CELL_H_HIRES,
    };
  }
  return {
    resolution: '2K',
    stripW: PET_ATLAS_ROW_W_STD,
    stripH: PET_ATLAS_ROW_H_STD,
    cellW: PET_ATLAS_ROW_CELL_W_STD,
    cellH: PET_ATLAS_ROW_CELL_H_STD,
  };
}