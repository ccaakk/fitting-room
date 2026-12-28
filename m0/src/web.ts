// Web 入口只做装配与对外导出；具体实现按方向拆在 ./web/ 下：
//   core.ts       共享类型、常量、HTTP 基础能力与运行时状态
//   validation.ts 请求解析、试衣选择与业务校验、提示词用例构建
//   routes/       按领域拆分的业务路由与处理器（route() 在 routes/index.ts）
//   auth.ts       登录会话、管理员与按用户作用域
//   hosting.ts    请求入口、静态资源、错误响应、服务启动
import { join, resolve } from 'node:path';
import { ROOT } from './config.ts';
import { main } from './web/hosting.ts';

export {
  WEB_HOST,
  WEB_PORT,
  WEB_DIR,
  UPLOADS_DIR,
  LOOKSETS_DIR,
  WebError,
  resultDownloadFilename,
} from './web/core.ts';
export type { HostedConfig, ServerDeps } from './web/core.ts';
export {
  buildTryonCase,
  decodeUploadDataUrl,
  parseTryonSelection,
} from './web/validation.ts';
export type { BuiltTryon, TryonSelection } from './web/validation.ts';
export { createPreviewServer } from './web/hosting.ts';

// 只有直接运行 src/web.ts 时才启动服务；被测试 import 时只导出函数。
if (process.argv[1] && resolve(process.argv[1]) === resolve(join(ROOT, 'src/web.ts'))) {
  main().catch((error) => {
    console.error(`启动失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
