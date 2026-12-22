import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { Share } from '@capacitor/share';
import type { FittingRoomService } from './services/app-service.ts';
import type { RelaySettingsPatch } from './ports/relay.ts';
import type { BootstrapView, TryonInput } from './types.ts';
import { AppError } from './util.ts';

let service: FittingRoomService | undefined;

export function setService(next: FittingRoomService): void {
  service = next;
}

function requireService(): FittingRoomService {
  if (!service) throw new AppError('应用尚未初始化', 503);
  return service;
}

/** 页面唯一的业务入口：不经过 HTTP，不接触密钥。 */
export const api = {
  bootstrap(): Promise<BootstrapView> {
    return requireService().bootstrap();
  },
  refreshHistory() {
    return requireService().historyAndBudget();
  },
  tryon(input: TryonInput) {
    return requireService().tryon(input);
  },
  importModel(input: { name: string; dataUrl: string; studio?: boolean; preservePrompt?: string }) {
    return requireService().importModel(input);
  },
  deleteModel(id: string) {
    return requireService().deleteModel(id);
  },
  generatePose(modelId: string, presetId: string) {
    return requireService().generatePose(modelId, presetId);
  },
  deletePose(modelId: string, poseId: string) {
    return requireService().deletePose(modelId, poseId);
  },
  addWardrobe(body: unknown) {
    return requireService().addWardrobe(body as Parameters<FittingRoomService['addWardrobe']>[0]);
  },
  updateWardrobe(id: string, body: unknown) {
    return requireService().updateWardrobe(id, body as Parameters<FittingRoomService['updateWardrobe']>[1]);
  },
  deleteWardrobe(id: string) {
    return requireService().deleteWardrobe(id);
  },
  batchDeleteWardrobe(ids: string[]) {
    return requireService().batchDeleteWardrobe(ids);
  },
  saveRelaySettings(patch: RelaySettingsPatch) {
    return requireService().saveRelaySettings(patch);
  },
  resetRelaySettings() {
    return requireService().resetRelaySettings();
  },
  resumePending() {
    return requireService().resumePending();
  },
  async shareResult(runId: string): Promise<void> {
    const shared = await requireService().shareResult(runId);
    if (Capacitor.isNativePlatform()) {
      await Share.share({ title: '试衣结果', dialogTitle: '保存或分享结果图', files: [shared.uri] });
      return;
    }
    // 浏览器开发模式没有系统分享，另开标签页展示原图。
    window.open(shared.uri, '_blank', 'noopener');
  },
  async openExternal(url: string): Promise<void> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AppError('链接格式不正确');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new AppError('只能打开 http(s) 链接');
    if (Capacitor.isNativePlatform()) await Browser.open({ url: parsed.href });
    else window.open(parsed.href, '_blank', 'noopener,noreferrer');
  },
};
