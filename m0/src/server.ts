import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAssets } from './assets.ts';
import { LoginLimiter } from './auth.ts';
import { loadConfig, relayEstimateCostCny, ROOT } from './config.ts';
import { openDb } from './db.ts';
import { DEFAULT_DAILY_AT, pruneExpiredRuns, startDailySchedule } from './retention.ts';
import { markInterruptedRuns } from './run-store.ts';
import { applyRelaySettings, DbRelaySettingsStore } from './settings.ts';
import { DbRelayProfileStore } from './relay-profiles.ts';
import { createUserWardrobeStore } from './user-data.ts';
import { createPreviewServer, WEB_HOST } from './web.ts';
import { pruneExpiredTemporaryWardrobe, WardrobeStoreRegistry } from './wardrobe-registry.ts';

/** 托管网页端默认端口；由环境变量 PORT 覆盖。 */
export const HOSTED_PORT = 8787;

export interface HostedEnv {
  dataDir: string;
  port: number;
  /** 监听地址；默认只监听回环 127.0.0.1，容器里由 HOST=0.0.0.0 覆盖。 */
  host: string;
  appOrigin?: string;
  cookieSecure: boolean;
  trustProxy: boolean;
}

function readBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  const value = (raw ?? (fallback ? '1' : '0')).trim().toLowerCase();
  if (!['0', '1', 'true', 'false'].includes(value)) {
    throw new Error(`${name} 只接受 1/0/true/false`);
  }
  return value === '1' || value === 'true';
}

/** 读取托管模式环境变量：DATA_DIR、PORT、HOST、APP_ORIGIN、COOKIE_SECURE、TRUST_PROXY。 */
export function readHostedEnv(env: NodeJS.ProcessEnv = process.env): HostedEnv {
  const dataDir = resolve(env.DATA_DIR?.trim() || join(ROOT, 'data'));
  const portRaw = (env.PORT?.trim() || String(HOSTED_PORT));
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('PORT 必须是 1-65535 的整数');
  }
  const host = env.HOST?.trim() || WEB_HOST;
  if (/:\/\/|\/|\s/.test(host)) {
    throw new Error('HOST 无效：只填监听地址（例如 0.0.0.0），不要带协议、路径或空白');
  }

  let appOrigin: string | undefined;
  const originRaw = env.APP_ORIGIN?.trim();
  if (originRaw) {
    let parsed: URL;
    try {
      parsed = new URL(originRaw);
    } catch {
      throw new Error('APP_ORIGIN 不是合法 URL，例如 https://fitexample.top');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('APP_ORIGIN 只支持 http:// 或 https://');
    }
    appOrigin = parsed.origin;
  }

  // 默认 Secure（生产 HTTPS）；只有显式写 0/false 才关闭，供本机 http 调试。
  const cookieSecure = readBoolean(env.COOKIE_SECURE, true, 'COOKIE_SECURE');
  // 默认不信任 X-Forwarded-For；放在 Caddy/nginx 后面时设 TRUST_PROXY=1，登录限速才按真实客户端 IP 计。
  const trustProxy = readBoolean(env.TRUST_PROXY, false, 'TRUST_PROXY');

  return { dataDir, port, host, appOrigin, cookieSecure, trustProxy };
}

async function main(): Promise<void> {
  const hostedEnv = readHostedEnv();
  const config = loadConfig();
  const assets = loadAssets();
  const db = openDb(join(hostedEnv.dataDir, 'fr.sqlite'));
  const interrupted = markInterruptedRuns(db);
  // .env 解析结果作为默认值；管理员在网页“模型设置”保存的共享设置存数据库，覆盖默认值并立即生效。
  const settings = new DbRelaySettingsStore(db, { ...config.relay });
  applyRelaySettings(config, settings);
  const relayProfiles = new DbRelayProfileStore(db);
  // Web 请求和每日清理必须共用同一份每用户衣柜快照，避免清理结果被后续保存写回。
  const wardrobeStores = new WardrobeStoreRegistry((userId) =>
    createUserWardrobeStore(db, hostedEnv.dataDir, userId),
  );
  const server = createPreviewServer({
    config,
    assets,
    settings,
    relayProfiles,
    wardrobeStores,
    hosted: {
      db,
      dataDir: hostedEnv.dataDir,
      cookieSecure: hostedEnv.cookieSecure,
      appOrigin: hostedEnv.appOrigin,
      trustProxy: hostedEnv.trustProxy,
      limiter: new LoginLimiter(),
    },
  });
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`启动失败：端口 ${hostedEnv.port} 已被占用，请用 PORT 换一个端口。`);
    } else {
      console.error(`启动失败：${error.message}`);
    }
    process.exitCode = 1;
  });
  server.listen(hostedEnv.port, hostedEnv.host, () => {
    console.log(`试衣间网页端已启动：http://${hostedEnv.host}:${hostedEnv.port}`);
    console.log(`数据目录：${hostedEnv.dataDir}`);
    // 生成记录和临时衣柜各自独立清理：启动后先跑一次，之后每天定时运行，一项失败不影响另一项。
    startDailySchedule({
      log: (line) => console.log(line),
      run: () => {
        try {
          pruneExpiredRuns(db, hostedEnv.dataDir, { log: (line) => console.log(line) });
        } catch (error) {
          console.log(`[retention] 清理任务异常：${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          const result = pruneExpiredTemporaryWardrobe(db, wardrobeStores, {
            log: (line) => console.log(line),
          });
          console.log(
            `[wardrobe-retention] 清理到期临时单品：users=${result.usersChecked} items=${result.itemsDeleted} errors=${result.errors}`,
          );
        } catch (error) {
          console.log(`[wardrobe-retention] 清理任务异常：${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
    console.log(
      `定时清理：每天 ${String(DEFAULT_DAILY_AT.hour).padStart(2, '0')}:${String(DEFAULT_DAILY_AT.minute).padStart(2, '0')} 删除 3 个月前的生成记录和 7 天前到期的临时衣柜单品（模特、长期衣柜不受影响）。`,
    );
    console.log(`试衣模型：${config.relay.model} · ${config.relay.protocol} · ${config.relay.version} · 每次预估 ¥${relayEstimateCostCny(config.relay).toFixed(2)}`);
    console.log(`中转地址：${config.relay.baseUrl ? '已配置' : '未配置（AI 调用会被拒绝）'}`);
    console.log(`中转 Key：${config.relay.apiKey ? '已配置' : '未配置（试衣会被拒绝）'}`);
    if (interrupted > 0) console.log(`启动时把 ${interrupted} 条中断的预留标记为 interrupted。`);
    if (!hostedEnv.cookieSecure) console.log('警告：COOKIE_SECURE 已关闭，仅限本机 http 调试，不要用于线上。');
    if (!hostedEnv.appOrigin) console.log('提示：未设置 APP_ORIGIN，非 GET 请求只校验 X-FR-Client 头；反代上线时请设置站点地址。');
    if (hostedEnv.trustProxy) console.log('登录限速按 X-Forwarded-For 最右一项识别来源 IP（TRUST_PROXY=1）。');
    if (hostedEnv.host !== WEB_HOST) {
      console.log(`提示：正在监听 ${hostedEnv.host}（非回环）；请确认前面有反向代理且该端口未直接暴露公网。`);
    } else {
      console.log('只监听 127.0.0.1；生产环境请用 Caddy/nginx 反代 HTTPS。按 Ctrl+C 停止。');
    }
  });
}

// 只有直接运行 src/server.ts 时才启动服务；被测试 import 时只导出函数。
if (process.argv[1] && resolve(process.argv[1]) === resolve(join(ROOT, 'src/server.ts'))) {
  main().catch((error) => {
    console.error(`启动失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
