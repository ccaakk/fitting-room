import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import './style.css';
import './ui/app.js';
import { CapacitorFileStore, MemoryFileStore } from './adapters/files.ts';
import { CanvasImageProcessor } from './adapters/canvas-image.ts';
import { FakeRelayTransport, NativeRelayTransport } from './adapters/relay.ts';
import { setService } from './bridge.ts';
import { FittingRoomService } from './services/app-service.ts';
import type { FileStore } from './ports/files.ts';
import type { RelayTransport } from './ports/relay.ts';

interface UiBridge {
  start(): Promise<void>;
  refreshFromJobs(): Promise<void>;
  handleBack(): boolean;
}

function ui(): UiBridge {
  const bridge = (window as unknown as { __fittingRoomUi?: UiBridge }).__fittingRoomUi;
  if (!bridge) throw new Error('界面未加载');
  return bridge;
}

async function start(): Promise<void> {
  const native = Capacitor.isNativePlatform();
  let files: FileStore;
  let relay: RelayTransport;

  if (native) {
    const store = new CapacitorFileStore();
    await store.init();
    files = store;
    relay = new NativeRelayTransport();
  } else {
    const store = new MemoryFileStore();
    files = store;
    relay = new FakeRelayTransport(store);
  }

  const service = new FittingRoomService(files, relay, new CanvasImageProcessor(), {
    pollIntervalMs: native ? 5000 : 600,
  });
  setService(service);

  let refreshTimer: number | undefined;
  service.setAttemptsChangedListener(() => {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      void ui().refreshFromJobs();
    }, 300);
  });

  await ui().start();
  void service.resumePending().then((count) => {
    if (count > 0) void ui().refreshFromJobs();
  });

  if (native) {
    await CapacitorApp.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) return;
      void service.resumePending().then((count) => {
        if (count > 0) void ui().refreshFromJobs();
      });
    });
    await CapacitorApp.addListener('backButton', () => {
      if (!ui().handleBack()) void CapacitorApp.exitApp();
    });
  }
}

void start().catch((error) => {
  console.error(error);
  const app = document.querySelector('#models');
  if (app) app.textContent = `应用启动失败：${error instanceof Error ? error.message : String(error)}`;
});
