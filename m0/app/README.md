# 试衣间 Android App

独立的安卓 App 版本（包名 `com.fittingroom.app`，应用名“试衣间”）：界面和业务逻辑在设备上的 WebView 里运行，不启动本地 HTTP 服务，也不需要配套后端。中转 Key 保存在 Android Keystore 保护的存储里，中转请求和结果下载由原生插件完成。

## 功能

- 试衣：内置样图、衣柜衣服、临时上传图；一次最多 3 件，连衣裙不能和其他衣服混选。
- 衣柜：导入、详情、编辑、删除、批量删除，品类细分、搜索和过滤。
- 模特与姿势：内置模特、导入自己的全身照（原图或棚拍套图）、逐张生成姿势、删除姿势。
- 模型设置：HTTPS 中转根地址、模型名、flare/sunburst 版本、API Key（只显示是否已配置和尾号）。
- 历史与花费估算：每次尝试记录状态、预估费用、结果图；长任务落盘，回到前台或重启后继续查询已有 `task_id` 的任务。
- 结果分享：调用系统分享面板，把结果图存成文件或发给其他应用。

首版不包含：真正的后台完成通知、直接调相机、直接写入相册、桌面数据导入导出、照片加密、并发任务或取消、iOS。

## 目录

```text
src/core/              ← 位于 m0/src/core，命令行和 App 共用的纯规则
src/services/          应用服务：试衣、姿势、衣柜、模特、设置、任务、历史、账本
src/ports/             存储、图片、密钥与中转接口
src/adapters/          Capacitor 文件/原生中转/Canvas 图片；浏览器内存存储与假中转
src/ui/app.js          页面交互
src/bridge.ts          页面到应用服务的入口
src/main.ts            启动、前台恢复与返回键
public/fixtures/       白名单内置模特和衣服图
android/               Capacitor Android 工程和 RelayBridgePlugin
tests/                 服务层单元测试与浏览器冒烟脚本
```

## 安全与数据设计

- **Key**：`setKey` 用 Android Keystore 的 AES-GCM 密钥加密后存入 App 私有 `SharedPreferences`；界面和设置文件只拿得到“是否已配置/尾号”。Keystore 密钥失效时清除坏数据并要求重新填写。
- **中转与下载**：`RelayBridgePlugin` 校验只允许 HTTPS；只读取 `filesDir/media/` 下受管图片或 APK 内的 `public/fixtures/` 内置图；请求体和鉴权只在原生层组装。提交/查询不跟随重定向，避免把鉴权带到其他地址。结果下载不带鉴权，只允许公网 HTTPS 地址，限制 10MB，按真实图片类型落成最终扩展名。
- **本地数据**：全部在 App 私有目录；JSON 记录用临时文件替换写，图片用不可变文件名。启动时清理没有记录引用的图片、未完成下载的残留和临时上传。
- **备份**：`allowBackup=false`，并通过 `dataExtractionRules` 关闭 Android 12+ 的云备份和换机迁移。
- **任务**：提交前先落盘“准备提交”，拿到 `task_id` 立即落盘；提交响应丢失或轮询超时标为“结果未知，可能已计费”，不会自动重提。回到前台或重启后只继续查询已有 `task_id` 的任务。费用按每次尝试的预估累计，每条只记一次。
- **离线/浏览器开发模式**：`npm run dev` 使用内存存储和假中转（不会联网、不花钱），刷新页面即清空，仅用于看界面和流程。

## 开发与测试

需要 Node 24（当前用 24.14.0）和 npm。

```bash
cd m0/app
npm install
npm run dev          # 浏览器开发模式，默认 http://127.0.0.1:5173
npm test             # 服务层单元测试（含任务状态机、账本、清理）
npm run build        # 类型检查 + Vite 构建到 dist/
node tests/ui-smoke.mjs   # 可选：需要先启动 dev server，并用 Playwright 驱动本机 Edge
```

浏览器冒烟脚本默认访问 `http://127.0.0.1:5174`；端口被占用时用 `npm run dev -- --port 5174`，或修改脚本里的地址。脚本会检查无 Key 报错、设置保存、假中转试衣、历史展示和衣柜真实图片导入。

共享规则和命令行不回归：

```bash
cd m0
npm test             # 命令行原有测试
npm run typecheck
```

## 构建 Android 包

环境要求：

- JDK 21（完整 JDK，需要 `jlink`；仅有 JRE 不够）
- Android SDK：platform `android-37.0`（compileSdk 37）、build-tools `37.0.0`、platform-tools
- Gradle 由 `android/gradlew` 自动下载（9.8.2）；首次构建需要网络

```bash
cd m0/app
export JAVA_HOME=/path/to/jdk-21
export ANDROID_HOME=/path/to/android-sdk
export ANDROID_SDK_ROOT="$ANDROID_HOME"

npm run android:debug     # 同步 Web 资源并生成 android/app/build/outputs/apk/debug/app-debug.apk
npm run android:release   # 正式签名包：android/app/build/outputs/apk/release/app-release.apk
```

也可以先 `npm run cap:sync`，再在 `android/` 里执行 `./gradlew.bat assembleDebug` 或 `./gradlew.bat assembleRelease`。

### 正式签名

正式包使用本机 gitignore 的 `android/keystore.properties`，仓库不保存密钥或密码。没有该文件时 release 构建会直接报错。

`keystore.properties` 格式（路径可以是绝对路径）：

```properties
storeFile=D:/path/outside/repo/fitting-room-release.jks
storePassword=...
keyAlias=fittingroom
keyPassword=...
```

生成新密钥的参考命令（PKCS12，RSA 4096；密码请自行生成并妥善保存）：

```bash
keytool -genkeypair -v \
  -keystore /path/outside/repo/fitting-room-release.jks \
  -storetype PKCS12 -alias fittingroom \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -storepass '<storePassword>' -keypass '<keyPassword>' \
  -dname "CN=Fitting Room, OU=Android, O=Fitting Room, L=Local, ST=Local, C=CN"
```

**务必备份密钥文件和 `keystore.properties`。** 后续版本必须用同一签名密钥才能覆盖安装并保留手机上的数据；密钥丢失后只能卸载重装（会清空本机衣柜、模特和历史）。不要把密钥、`keystore.properties` 或包含它们的压缩包提交到仓库。

### 版本号

在 `android/app/build.gradle` 里修改 `versionCode`（每次发版递增）和 `versionName`。

## 验证状态

- 已验证：命令行测试、App 服务层测试、TypeScript 类型检查、Vite 构建、Capacitor 同步、debug/release Gradle 构建、release APK 签名（v2）、APK 权限和包内容检查。
- 未在真机或模拟器上运行：Keystore 实际读写、系统相册选择、系统分享、返回键/键盘/安全区、切后台与进程被杀后的恢复、真实中转付费调用，都需要装到安卓设备后验证。真实付费调用前请确认 Key 和余额。
