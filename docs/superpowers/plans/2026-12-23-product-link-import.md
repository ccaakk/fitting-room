# Product Link Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让用户在试衣网页粘贴淘宝/天猫、京东商品链接或手机分享文案，服务端拉取并规范化商品主图，用户勾选一张后直接进入现有试衣流程；手机端与电脑端共用响应式界面。

**Architecture:** 服务端新增 `src/product-import/`：链接提取与域名白名单 → 原生 `http/https` 受限下载（逐跳 DNS/IP/重定向校验）→ 平台适配器提取主图 → sharp 规范化并存入 30 分钟临时资产。`POST /api/tryon` 的 `upload` 增加 `{ assetId, subcategory }` 形态，复用现有校验和 `normalizeUploadImage()`。前端在上传卡内新增粘贴框、候选缩略图单选和错误兜底，复用同一个上传应用函数。

**Tech Stack:** Node >=22.13 ESM TypeScript、`node:http`、`node:dns`、`node:net`、`sharp`、原生 HTML/CSS/JS、`tsx --test`、`node:test`。

**Spec:** `C:\Users\admin\.claude\plans\validated-zooming-cupcake.md`；本文件把已批准方案拆成可执行任务。

## Global Constraints

- 首版平台：淘宝/天猫（`taobao`）+ 京东（`jd`）。
- 服务端直连，不绕过登录/验证码，不携带用户 Cookie；失败必须带手动上传提示。
- 镜像：`npm run typecheck` 与 `npm test` 必须通过；不新增运行依赖。
- 白名单严格：入口域名精确枚举；图片 CDN 只允许 `.alicdn.com` / `.taobaocdn.com` / `.360buyimg.com`；拒绝用户信息、非常规端口、IP 字面量、私网/回环/链路本地/CGNAT/保留地址以及 HTTPS→HTTP 降级。
- 导入资产 30 分钟过期，仅归属创建者；跨用户/不存在统一 404，过期 410。
- 首版单选，占现有唯一上传位，计 1 件衣服；不改变 3 件上限、连衣裙互斥、下游 provider 协议。
- 手机端输入框字号 ≥16px、触控目标 ≥44px、无横向溢出。

## Review Focus

- 粘贴整段手机分享文案（含标题、短链、口令、标点/表情）：必须提取白名单内的第一个商品链接，不误抓其他文本。
- 商品页重定向或 DNS 解析到内网/回环/伪造域名：第一次请求即拒绝，重定向到违规目标时不得发出第二次连接。
- 淘宝/京东返回登录页、验证页、风控页或纯 JS 空壳：必须区分 `UPSTREAM_BLOCKED` / `PARSE_FAILED` 并提示手动上传，不能返回空候选的“成功”。
- 已有 3 件衣服时再次上传/选图替换当前上传位：应允许替换，不应误报“最多 3 件”。
- 导入资产在解析后过期才提交试衣：返回 410，前端清掉已选导入图并提示重新解析，不创建半成品运行记录。

---

### Task 1: 链接提取与域名白名单

**Files:**
- Create: `m0/src/product-import/errors.ts`
- Create: `m0/src/product-import/links.ts`
- Test: `m0/tests/product-import-links.test.ts`

**Interfaces:**
- Produces: `ProductPlatform = 'taobao' | 'jd'`
- Produces: `class ProductImportError extends Error { status: number; code: string; fallback?: 'manual'; retryAfter?: number }`
- Produces: `extractProductLink(text: string): { url: URL; platform: ProductPlatform }`
- Produces: `platformForHost(hostname: string): ProductPlatform | undefined`
- Produces: `canonicalEntryUrl(url: URL, platform: ProductPlatform): URL`（京东商品页统一改写到 `https://item.m.jd.com/product/<sku>.html`）

- [ ] **Step 1: Write failing tests** in `tests/product-import-links.test.ts`
  - 断言完整分享文案 `【淘宝】…… https://m.tb.cn/h.abc123 CZ0001` 提取 `m.tb.cn`、`taobao`。
  - 断言 `https://item.jd.com/100012043978.html` 规范化为 `https://item.m.jd.com/product/100012043978.html`。
  - 断言 `http://m.tb.cn/x`、`//detail.tmall.com/item.htm?id=1`、无协议 `item.jd.com/123.html` 可解析。
  - 断言仿冒域名 `item.jd.com.evil.test`、`eviljd.com`、用户信息 `https://item.jd.com@evil.test/`、端口 `:8443`、IP 字面量、`example.com` 抛出 `ProductImportError`，错误码分别为 `UNSUPPORTED_PLATFORM`（前两者）、`INVALID_LINK`（其余）。
- [ ] **Step 2: Run test to verify it fails**
  - `cd m0 && npx tsx --test tests/product-import-links.test.ts` → FAIL（模块不存在）。
- [ ] **Step 3: Implement**
  - `errors.ts`：构造器 `(code, status, message, options?: { fallback?: 'manual'; retryAfter?: number })`，设置 `name = 'ProductImportError'`。
  - `links.ts`：入口白名单精确主机：淘宝/天猫 `item.taobao.com`、`detail.tmall.com`、`detail.m.tmall.com`、`h5.m.taobao.com`、`m.tb.cn`、`e.tb.cn`；京东 `item.jd.com`、`item.m.jd.com`、`u.jd.com`、`3.cn`。登录跳转主机（`login.taobao.com`、`login.m.taobao.com`、`passport.tmall.com`、`passport.jd.com`、`plogin.m.jd.com`）只允许作为重定向目标并识别为 blocked，不可作为用户入口。解析 URL 时拒绝 `username/password`、非默认端口、`net.isIP(hostname)`；提取文本时按空白/中英文标点切分，去尾部标点；多个链接取第一个白名单链接；有链接但均非白名单 → `UNSUPPORTED_PLATFORM`，无链接 → `INVALID_LINK`。
  - 京东 SKU 提取规则：`/product/(\d+)\.html` 或 `/(\d+)\.html`；规范化 URL 仅保留 path，不带查询参数。
- [ ] **Step 4: Run test to verify it passes** → PASS；`npm run typecheck` 通过。
- [ ] **Step 5: Commit** `git add m0/src/product-import/errors.ts m0/src/product-import/links.ts m0/tests/product-import-links.test.ts && git commit -m "feat: extract and validate product links"`

---

### Task 2: 受限 HTTP 下载与 SSRF 防护

**Files:**
- Create: `m0/src/product-import/safe-fetch.ts`
- Test: `m0/tests/product-import-safe-fetch.test.ts`

**Interfaces:**
- Produces: `isPublicAddress(address: string): boolean`
- Produces: `hostAllowed(hostname: string, allowed: readonly string[]): boolean`（`.example.com` 表示后缀匹配，其余精确匹配）
- Produces: `class SafeFetcher { constructor(options: { resolve?: (host: string) => Promise<ResolvedAddress[]>; send?: SendRequest; maxRedirects?: number }); fetch(url: URL, options: { allowedHosts: readonly string[]; maxBytes: number; timeoutMs: number; headers?: Record<string, string> }): Promise<{ finalUrl: URL; status: number; headers: IncomingHttpHeaders; body: Buffer }> }`
- Produces default browser headers: `User-Agent` Chrome 系桌面 UA、`Accept-Language: zh-CN,zh;q=0.9`、`Accept-Encoding: identity`。

- [ ] **Step 1: Write failing tests**
  - `isPublicAddress`：`93.184.216.34`、`2606:2800:220:1:248:1893:25c8:1946` 为 true；`0.0.0.0`、`10.0.0.1`、`100.64.0.1`、`127.0.0.1`、`169.254.169.254`、`172.16.0.1`、`192.168.1.1`、`224.0.0.1`、`255.255.255.255`、`::1`、`::`、`fc00::1`、`fe80::1`、`ff02::1`、`::ffff:127.0.0.1`、`::ffff:10.0.0.1` 为 false。
  - 注入 `resolve` + `send`：解析到私网地址时 `fetch` 拒绝且 `send` 调用次数为 0；解析到公网时传给 `send` 的 `lookup` 回调返回该固定地址。
  - 正常 200 返回 body；跨主机重定向、重定向到私网、HTTPS→HTTP 降级、超过 `maxRedirects` 都拒绝；重定向后不再调用 `send`。
  - 响应 body 超过 `maxBytes`、超时、出现 `content-encoding: gzip` 时分别抛出对应 `ProductImportError`（`FETCH_TIMEOUT` 等）。
  - `hostAllowed` 拒绝 `evil-jd.com` 对 `.jd.com` 的匹配，接受 `img13.360buyimg.com` 对 `.360buyimg.com`。
- [ ] **Step 2: Run test to verify it fails** → FAIL。
- [ ] **Step 3: Implement**
  - `isPublicAddress` 用 `net.isIP` 分流，覆盖上方测试地址段与 IPv4 映射地址。
  - `fetch` 逐跳：解析并校验所有地址（任一不合格整次拒绝）→ 生成 pinned `lookup` → 调用 `send` → 处理 301/302/303/307/308，解析 `Location`，检查 host/协议/跳数后再循环；最终 URL 用于适配器和 Referer。
  - 默认 `send` 用 `http.request` / `https.request`，`agent: false`，`lookup` 用 pinned；响应流累计字节超过 `maxBytes` 立即 `destroy` 并拒绝；超时销毁请求并抛 `FETCH_TIMEOUT`；非 identity 的 `content-encoding` 拒绝。
  - 主机不允许/私网目标 → `ProductImportError('INVALID_LINK', 400, '这个链接不受支持')`；`maxBytes` 超限 → `PARSE_FAILED` 422（图片下载由调用方归为 `IMAGE_UNUSABLE`）。
- [ ] **Step 4: Run test to verify it passes** → PASS。
- [ ] **Step 5: Commit** `git add m0/src/product-import/safe-fetch.ts m0/tests/product-import-safe-fetch.test.ts && git commit -m "feat: add SSRF-safe product page fetcher"`

---

### Task 3: 淘宝/京东页面适配器

**Files:**
- Create: `m0/src/product-import/adapters/common.ts`
- Create: `m0/src/product-import/adapters/taobao.ts`
- Create: `m0/src/product-import/adapters/jd.ts`
- Test: `m0/tests/product-import-adapters.test.ts`
- Fixtures: `m0/tests/fixtures/product-import/{taobao-jsonld,taobao-embedded,taobao-login,jd-mobile,jd-blocked,jd-empty}.html`

**Interfaces:**
- Produces: `interface AdapterResult { status: 'ok' | 'blocked' | 'not_found' | 'empty'; title?: string; images: string[] }`
- Produces: `parseTaobaoPage(html: string, pageUrl: URL): AdapterResult`
- Produces: `parseJdPage(html: string, pageUrl: URL): AdapterResult`
- Produces: `parsePlatformPage(platform: ProductPlatform, html: string, pageUrl: URL): AdapterResult`

- [ ] **Step 1: Create minimal sanitized fixtures**（不复制完整真实页面或跟踪参数）
  - `taobao-jsonld.html`：JSON-LD `Product`（`name`、`image` 数组，`//img.alicdn.com/...` 与 `http://img.alicdn.com/...` 各一）。
  - `taobao-embedded.html`：无 JSON-LD，脚本里含 `"imageUrl":"//img.alicdn.com/..."` 与 `"images":[...]` 重复图、一张非白名单 CDN 图。
  - `taobao-login.html`：标题“登录”，含 `login.taobao.com`、`x5secdata`。
  - `jd-mobile.html`：标题含商品名，脚本含 `"item": {"image":["jfs/...jpg", "jfs/...jpg"]}`、`"product":{"skuName":"...","imageurl":"jfs/...jpg"}`，另含无关 `jdphoto` 小图标。
  - `jd-blocked.html`：含“安全验证”“请完成验证”。
  - `jd-empty.html`：正常标题但无 jfs 图片。
- [ ] **Step 2: Write failing tests** 断言：
  - 淘宝 JSON-LD 提取 title 与 2 张 `https://img.alicdn.com/...`，http 升级为 https。
  - 淘宝 embedded 去重、过滤非白名单、最多 8 张。
  - 淘宝 login → `blocked`。
  - 京东 mobile 优先 `item.image` 顺序，`jfs/` 规范化为 `https://img13.360buyimg.com/n1/jfs/...jpg`，过滤 `jdphoto`，标题取自 `skuName`/`<title>`。
  - 京东 blocked → `blocked`；empty → `empty`。
- [ ] **Step 3: Implement**
  - `common.ts`：`decodeHtmlEntities`、`unescapeJsString`、`extractTitle`、`classifyBlockedOrMissing`、`normalizeImageUrl(raw, pageUrl, allowedCdnSuffixes)`、`dedupeAndLimit`、`extractJsonLdProduct`、`extractQuotedField`；阻止标记包括 `login.taobao.com`、`login.m.taobao.com`、`x5secdata`、`_____tmd_____`、`安全验证`、`请完成验证`、`访问受限`、`passport.jd.com`、`plogin.m.jd.com`；下架标记 `商品不存在|已下架|宝贝不存在`。
  - 淘宝：JSON-LD → `imageUrl`/`images` 内嵌字段 → `img` 的 `data-src/src` 中含白名单 CDN → 页面文本中的白名单 CDN URL 兜底；先 blocked/not_found 判定。真实页面返回登录页时稳定得到 `blocked`。
  - 京东：先 blocked/not_found；解析 `"item": {... "image":[...]}` 的 JSON 数组（用括号匹配截取，失败继续其他字段）；`product.imageurl` 兜底；再从 `<img ... jfs/...>` 提取；`jfs/` → `https://img13.360buyimg.com/n1/jfs/...jpg`，已有 `*.360buyimg.com` URL 保留并升级 https；标题取 `product.skuName` 后 `<title>`（去掉 `-京东` 后缀）。
- [ ] **Step 4: Run tests** `npx tsx --test tests/product-import-adapters.test.ts` → PASS。
- [ ] **Step 5: Commit** `git add m0/src/product-import/adapters m0/tests/fixtures/product-import m0/tests/product-import-adapters.test.ts && git commit -m "feat: parse Taobao and JD product main images"`

---

### Task 4: 主图规范化与临时资产存储

**Files:**
- Create: `m0/src/product-import/images.ts`
- Create: `m0/src/product-import/store.ts`
- Test: `m0/tests/product-import-store.test.ts`

**Interfaces:**
- Produces: `interface ProcessedProductImage { full: Buffer; thumb: Buffer; width: number; height: number; hash: string }`
- Produces: `processProductImage(input: Buffer): Promise<ProcessedProductImage>`（sharp 限制 40MP、拒绝 SVG/GIF/动图/损坏数据，自动旋转、白底、长边 ≤2048 JPEG q88；缩略图长边 480；hash 为 full JPEG 的 sha256）
- Produces: `class ProductImportStore { constructor(rootDir: string, options?: { ttlMs?: number; now?: () => number }); create(owner: string, platform: ProductPlatform, title: string, images: ProcessedProductImage[]): StoredImport; lookup(owner: string, importId: string): { meta: StoredImport; expired: boolean } | undefined; readImage(owner: string, importId: string, imageId: string, size: 'full' | 'thumb'): Buffer; resolveForTryon(owner: string, assetId: string): Buffer; cleanup(): number }`

- [ ] **Step 1: Write failing tests**
  - `processProductImage`：正常 PNG → JPEG、尺寸正确、缩略图 ≤480；透明图变白底；损坏数据/非图片/GIF 抛错；EXIF 旋转后宽高交换（用 sharp `withMetadata({ orientation: 6 })` 生成测试图）。
  - Store：`create` 后按 owner 读取成功；其他 owner `lookup` 返回 undefined；`readImage` 读 thumb/full；`resolveForTryon(owner, 'pi_xxx:im_1')` 返回主图；非法 assetId/路径穿越抛 `IMPORT_NOT_FOUND`。
  - 注入 `now` 前进 31 分钟后 `lookup` 返回 `{ expired: true }`，`readImage`/`resolveForTryon` 抛 `IMPORT_EXPIRED`；`cleanup()` 删除过期目录且保留未过期目录；新 `ProductImportStore` 实例能读取已有未过期导入（重启恢复）。
- [ ] **Step 2: Run test to verify it fails** → FAIL。
- [ ] **Step 3: Implement**
  - `images.ts` 用 `sharp(input, { limitInputPixels: 40_000_000, animated: false })`，`metadata()` 检查 `format` 为 jpeg/png/webp 且无 `pages > 1`；`rotate()`、`resize(2048 inside)`、`flatten('#fff')`、`jpeg({ quality: 88, mozjpeg: true })`；缩略图从 full 再 `resize(480)`；`hash = createHash('sha256').update(full).digest('hex')`。
  - `store.ts` 目录结构 `<rootDir>/<importId>/manifest.json`、`im_1.jpg`、`im_1.thumb.jpg`；importId `pi_${randomBytes(8).toString('hex')}`；manifest 存 `{ id, owner, platform, title, createdAt, expiresAt, images:[{id,width,height}] }`；严格正则校验 id；`lookup` 读 manifest 并比较 owner；过期返回 `{meta, expired:true}` 不删除（交给 cleanup）；`cleanup` 扫描子目录读 manifest，过期/损坏删除；`create` 先写文件后写 manifest。
- [ ] **Step 4: Run test to verify it passes** → PASS。
- [ ] **Step 5: Commit** `git add m0/src/product-import/images.ts m0/src/product-import/store.ts m0/tests/product-import-store.test.ts && git commit -m "feat: normalize and store short-lived product images"`

---

### Task 5: 导入编排服务与限流

**Files:**
- Create: `m0/src/product-import/service.ts`
- Test: `m0/tests/product-import-service.test.ts`

**Interfaces:**
- Produces: `interface ProductImportServiceLike { importText(owner: string, text: string): Promise<ProductImportResponse>; getImage(owner: string, importId: string, imageId: string, size?: string): Buffer; resolveForTryon(owner: string, assetId: string): Buffer }`
- Produces: `class ProductImportService implements ProductImportServiceLike { constructor(options: ProductImportServiceOptions); importText(...); getImage(...); resolveForTryon(...); cleanup(): void }`
- Produces response: `{ id, platform, title, expiresAt, candidates: [{ id, imageUrl, thumbUrl, width, height }] }`
- Test-injection hooks: `pageFetcher`, `imageFetcher`, `adapters`（默认真实 `SafeFetcher` + 平台适配器）。

- [ ] **Step 1: Write failing tests**
  - 成功路径：假 `pageFetcher` 返回 JD fixture HTML，假 `imageFetcher` 返回两张不同颜色的 PNG；断言响应 candidates 为站内地址、顺序保持、临时 store 可读；重复同图内容只保留一张。
  - 淘宝登录页 → `UPSTREAM_BLOCKED` 502、`fallback: 'manual'`、中文提示含“手动上传”。
  - 无可用链接 → `INVALID_LINK`；商品页 404 → `PRODUCT_NOT_FOUND`；空页面 → `PARSE_FAILED`；图片全部损坏 → `IMAGE_UNUSABLE` 且 `fallback: 'manual'`。
  - 限流：注入 `maxPerWindow: 2, windowMs: 60_000`，第 3 次抛 `RATE_LIMITED` 429 且 `retryAfter > 0`。
  - 客户端设置页超时映射 `FETCH_TIMEOUT` 504。
- [ ] **Step 2: Run test to verify it fails** → FAIL。
- [ ] **Step 3: Implement**
  - `importText`：限流 → `extractProductLink` → 入口 fetch（`safeFetcher.fetch`，`allowedHosts` 含入口+登录跳转主机，`maxBytes: 2MB`，`timeoutMs: 15s`，无需 Cookie）→ 若京东最终落 `item.jd.com` 且有 SKU，则再请求 `canonicalEntryUrl` 移动页 → HTTP 404/410 → `PRODUCT_NOT_FOUND`；403/429/5xx → `UPSTREAM_BLOCKED`；非 HTML → `PARSE_FAILED` → 适配器 → blocked/not_found/empty 映射错误 → 候选限 8 → 逐张 `imageFetcher`（带商品页 Referer，限制白名单图片主机、`maxBytes: 15MB`）→ `processProductImage` 按 hash 去重 → 至少一张成功否则 `IMAGE_UNUSABLE` → `store.create` → 返回站内 URL。
  - 默认 `imageFetcher` 使用 `SafeFetcher`（allowedHosts `['.360buyimg.com', '.alicdn.com', '.taobaocdn.com']`），校验 `content-type` 以 `image/` 开头。
  - 同 owner 同链接并发合并（Map<key, Promise> 完成后删除）；并发信号量限制 2。
  - `getImage` 处理 `size === 'thumb'`，否则 full；`resolveForTryon` 直接委托 store。错误消息只给用户下一步动作，日志不输出分享文案/完整 URL。
- [ ] **Step 4: Run test to verify it passes** → PASS。
- [ ] **Step 5: Commit** `git add m0/src/product-import/service.ts m0/tests/product-import-service.test.ts && git commit -m "feat: orchestrate product image import service"`

---

### Task 6: 路由接入与试衣 `assetId`

**Files:**
- Modify: `m0/src/web.ts`
- Modify: `m0/tests/web.test.ts`
- Modify: `m0/tests/web-hosted.test.ts`

**Interfaces:**
- `ServerDeps` 新增可选 `productImports?: ProductImportServiceLike | false`
- `POST /api/product-imports` `{ text }` → 200 导入响应
- `GET /api/product-imports/:importId/images/:imageId?size=thumb` → JPEG（`Cache-Control: private, max-age=1800`、`X-Content-Type-Options: nosniff`）
- `buildTryonCase(selection, assets, wardrobe?, models?, uploadsDir?, productImports?, owner?)`
- `ProductImportError` 在 `sendError` 中输出 `{ code, error, fallback?, retryAfter? }` 和 `Retry-After` 头。

- [ ] **Step 1: Write failing tests**
  - `parseTryonSelection`：`upload: { assetId: 'pi_x:im_1', subcategory: 'tshirt' }` 通过；`dataUrl` 与 `assetId` 同时存在 → 400；两者都无 → 400；`assetId` 占 1 件并仍受 3 件上限与连衣裙互斥约束。
  - 预览服务注入假 `productImports`：`POST /api/product-imports` 返回假响应；`GET .../images/...` 返回 JPEG 与私有缓存头；未知资产 404；假服务抛 `IMPORT_EXPIRED` → 410。
  - 托管服务：未登录访问新接口 401；缺 `X-FR-Client` POST 403；用户 A 的 `assetId` 被用户 B 提交时假服务按 owner 拒绝 404；带 `assetId` 的试衣请求传给假 `execute` 的资产文件是规范化 JPEG，且旧 `dataUrl` 路径回归通过。
  - `buildTryonCase` 使用 fake resolver 返回的 JPEG 落盘并注册 `assets`，返回 `uploadFile`。
- [ ] **Step 2: Run test to verify it fails** → FAIL。
- [ ] **Step 3: Implement**
  - `UploadPayload` 改为 `{ dataUrl?: string; assetId?: string; filename?: string; subcategory: string }`；`parseTryonSelection` 校验 `hasDataUrl !== hasAssetId`，保留旧错误文案；`category`/total 计算不变。
  - `buildTryonCase` 上传分支：`assetId` 时必须传 `productImports` 否则 410 `IMPORT_EXPIRED`；`raw = productImports.resolveForTryon(owner, assetId)`，文件名 `link-import.jpg`，之后完全走现有 `normalizeUploadImage` + 保存逻辑；dataUrl 分支不变。
  - `createPreviewServer`：未注入 `productImports` 时按 `PRODUCT_IMPORT_ENABLED`（默认开）创建默认服务，store 根目录为 `hosted ? join(hosted.dataDir, 'product-imports') : join(RUNS_DIR, 'product-imports')`；关闭时置 `false`。
  - `web.ts` 中 `ownerKey(deps) = deps.currentUser ? user:<id> : 'local'`；路由放 `route()` 内（托管鉴权之后）；`handleProductImport` 读取 `text`（字符串、≤4000 字）；`handleProductImportImage` 直接 `res.writeHead(200, ...)` 写字节；新错误在 `sendError` 处理。启动/每次导入前调用 `cleanup()`。
- [ ] **Step 4: Run tests** `npm test` 全部通过，`npm run typecheck` 通过。
- [ ] **Step 5: Commit** `git add m0/src/web.ts m0/tests/web.test.ts m0/tests/web-hosted.test.ts && git commit -m "feat: expose product import APIs and asset uploads"`

---

### Task 7: 前端粘贴、单选与响应式适配

**Files:**
- Modify: `m0/web/index.html`
- Modify: `m0/web/app.js`
- Modify: `m0/web/style.css`

**Interfaces:**
- DOM ids: `#product-link-input`（textarea）、`#product-link-fetch`、`#product-link-status`、`#product-link-results`
- State: `state.productImport = { loading, seq, result, error }`；`state.upload` 为 `{ kind: 'file', dataUrl, filename, subcategory }` 或 `{ kind: 'import', assetId, previewUrl, filename, subcategory }`
- Shared helper: `applyUploadSelection(next)` 统一品类校验、连衣裙互斥、名额检查（替换已存在上传位时用 `totalGarments() - 1` 计算）。

- [ ] **Step 1: Add markup** in upload block
  - 上传卡顶部新增 `.product-link-import`：label、textarea（`rows=2`、`autocomplete=off`、`autocapitalize=off`、`autocorrect=off`、`spellcheck=false`）、按钮“解析主图”、状态区 `role=status aria-live=polite`、候选结果区；保留紧邻的手动 `#upload-input` 上传入口与现有品类下拉、移除按钮。
- [ ] **Step 2: Refactor upload state/composer**
  - `renderUpload()`/`renderCombo()` 使用 `uploadPreviewSrc(upload)`；提交序列化按 `kind` 输出 `assetId` 或 `dataUrl`；tryon 错误若有 `code` 且为 `IMPORT_EXPIRED`/`IMPORT_NOT_FOUND` 且当前是导入图 → 清 `state.upload`、渲染、提示“解析结果已过期，请重新解析或手动上传”。
  - 文件上传改为 `applyUploadSelection({kind:'file', dataUrl,...})`；保留 MIME/10MB 校验。
- [ ] **Step 3: Implement link import UI flow**
  - `fetchProductImages()`：空文本提示；`seq` 防竞态；loading 禁用按钮；`apiFetch('/api/product-imports', POST JSON {text})`；失败显示 `data.error` 并保留手动上传；成功清旧错误并渲染候选。
  - 候选渲染为 `<button type="button" class="product-image-card">`，内含 `img`（`thumbUrl`、`loading=lazy`）、序号/选中勾选标记；点击时若未选品类则 `showError('请先选择衣服品类')` 并聚焦 `#upload-subcategory`（不清结果）；否则 `applyUploadSelection({kind:'import', assetId: `${result.id}:${candidate.id}`, previewUrl: candidate.thumbUrl, filename: ..., subcategory})`，再重渲染候选以标出选中项。
  - 重新解析不主动删除已选上传图，只有用户点新候选才替换。
- [ ] **Step 4: Responsive CSS**
  - `.product-link-import` 与现有搜索/输入框风格一致；textarea 桌面 14px、`@media (max-width:700px)` 16px、`width:100%`、`min-height:72px`、`resize:vertical`；按钮/下拉框移动端 `min-height:44px`；候选网格 `grid-template-columns: repeat(auto-fill, minmax(104px, 1fr))`、手机 `repeat(3, minmax(0, 1fr))`；卡片 `min-height:44px`、方形缩略图 `aspect-ratio:1`、`object-fit:cover`；选中态边框 + `::after` 勾选标记；标题两行截断；状态/错误 `overflow-wrap:anywhere`；`:focus-visible` 可见焦点。
- [ ] **Step 5: Verify**
  - `cd m0 && npm run typecheck && npm test`。
  - 启动 `npm run preview`，用 webapp-testing/Playwright 拦截 `/api/product-imports` 返回模拟响应，在桌面与 390px 手机视口检查：粘贴文案、解析成功/失败、勾选替换、未选品类提示、候选选中态、无横向溢出、手动上传仍可用；再对真实京东链接做一次人工冒烟（若当前网络能取到）。失败路径必须出现手动上传提示。
- [ ] **Step 6: Commit** `git add m0/web/index.html m0/web/app.js m0/web/style.css && git commit -m "feat: add product link import UI for desktop and mobile"`

---

### Task 8: 配置与文档收尾

**Files:**
- Modify: `m0/.env.example`
- Modify: `m0/deploy/fitting.env.example`
- Modify: `m0/README.md`

- [ ] **Step 1: Document `PRODUCT_IMPORT_ENABLED`**（默认开启；`0` 关闭后接口返回手动上传提示，手动上传不受影响）。
- [ ] **Step 2: README 补充使用说明与边界**：粘贴淘宝/天猫/京东链接或分享文案 → 解析 → 点选主图 → 开始试衣；淘宝/京东可能触发验证，此时提示手动保存主图上传；导入图 30 分钟有效且不存衣柜。
- [ ] **Step 3: Final verification**：`cd m0 && npm run typecheck && npm test`；`git status --short` 确认无意外文件；如可行，用 preview 做一次人工链接冒烟并记录结果。
- [ ] **Step 4: Commit** `git add m0/.env.example m0/deploy/fitting.env.example m0/README.md && git commit -m "docs: document product link image import"`

## Self-Review

- 规格覆盖：后端链接提取、SSRF、平台适配器、图片规范化、临时资产、限流、新接口、试衣 `assetId`、前端单选与响应式、配置文档均有对应任务；未含多图、第三方 API、持久化等非目标。
- 类型一致性：`ProductPlatform`、`ProductImportError`、`AdapterResult`、`ProcessedProductImage`、`ProductImportStore`、`ProductImportServiceLike`、`UploadPayload` 跨任务名称与字段一致；`ServerDeps.productImports` 允许 `false` 需要在 web.ts 类型与测试中保持一致。
- 关键边界：替换上传位时名额计算、过期资产 410、登录/风控页分类、重定向后不再请求均在对应任务测试中固定。
