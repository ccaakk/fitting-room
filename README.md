# M0 云端试衣验证

这是独立于正式 App 的 TypeScript 验证工程：样图通过**外部中转的 OpenAI 兼容 images 接口**生成，试衣默认走**同一中转的多参考图能力**（`tt-image-2.5`），百炼 OutfitAnyone-Plus / Aidge 作为可选对比通道，最后记录效果、耗时和费用。它不是生产后端。

图片以本地文件为准。中转通道直接读取本地模特图和衣服图，转成 Base64 data URL 放进请求，**不需要 OSS、不需要百炼 Key、不需要公网地址**。试衣和生图共用同一个中转 Key（`RELAY_API_KEY` 缺省回退到 `SAMPLE_API_KEY`）。

当前状态：8 张样图候选已生成、筛选并入库；中转 4 个试衣用例已真实跑通（单件上装/下装、连衣裙、上装+下装），结果和费用见 `runs/report.md`。另外提供本机预览页 `npm run preview`：可以看已有结果、选模特和姿势、用内置样图或自己的衣柜试衣；可以把一张自己的全身照导入成模特，再按需生成其他姿势；衣柜支持品类细分、品牌型号等表单和搜索。

## 界面截图

以下为线上托管版的实际界面（管理员视角）。

### 登录页

独立账号 + 登录，首次登录会强制改密；不做公开注册。

![登录页](docs/screenshots/login.png)

### 试衣

左侧按「01 选择模特 → 02 选择衣服 → 03 确认组合」组一套，右侧显示试衣结果；支持内置样图、我的衣柜、临时衣柜和临时上传。

![试衣](docs/screenshots/tryon.png)

### 衣柜

我的衣柜 / 临时衣柜分开管理，支持品类筛选、搜索、批量管理、导入衣服与从照片导入。

![衣柜](docs/screenshots/wardrobe.png)

### 作品

历史结果按时间倒序展示，支持按模特名搜索、日期筛选、批量管理，点图可放大查看与下载原图。

![作品](docs/screenshots/works.png)

### 买前试搭

上传衣服图或模特图后自动识别单品，从衣柜里配出一套并试穿，帮你在下单前看搭配效果。

![买前试搭](docs/screenshots/prebuy.png)

### 桌宠

把试衣结果或一套多拍造型图生成 8 列 × 9 行动作图集，打包成 momoyu 可直接加载的桌宠皮肤。

![桌宠](docs/screenshots/pet.png)

## 目录

```text
src/cli.ts                       命令行入口
src/web.ts                       本机预览服务（只监听 127.0.0.1）
src/product-import/              商品链接解析（已停用，代码保留）：白名单链接、受限下载、平台适配器、主图规范化和 30 分钟临时资产
src/run-service.ts               试衣前的凭证检查与执行，CLI 和预览页共用
src/settings.ts                  中转设置覆盖（本地模式写 settings.local.json；托管模式写数据库全局设置）
src/relay-profiles.ts            已保存的模型设置配置（本机写 relay-profiles.local.json；托管写数据库 app_settings）
src/models.ts                    模特库：内置模特、自定义模特、姿势存储和图片路径校验
src/model-presets.ts             可生成的姿势预设和英文提示词
src/pose-gen.ts                  姿势生成：请求体、提交轮询、费用记录和运行目录
src/wardrobe.ts                  衣服品类表、衣柜条目存储和图片路径校验
src/ootd-anim.ts                 一套多拍动态画册：原图 + 多拍图合成循环动态 WebP（纯本地合成，不计费）
src/pet/                         桌宠：皮肤存取/打包、来源收集、离线导出、动作表生成与 HTTP 路由
web/                             预览页静态文件（index.html / app.js / style.css）
web/pet/                         桌宠视图前端逻辑与样式（pet.js / pet.css）
src/sample-prompts.ts            6 个样图单元、提示词、尺寸和检查项
src/sample-gen.ts                样图生成、候选保存、promote 入库
src/providers/openai-images.ts   外部中转生图适配器
src/image-prep.ts                图片统一为 JPG 和指定尺寸；上传图规范化为 JPEG
src/providers/relay-media.ts     中转 tt-image-2.5 试衣：Base64 内联、异步提交与轮询
src/providers/bailian.ts         百炼 OutfitAnyone-Plus 异步提交与轮询（可选）
src/providers/aidge.ts           Aidge AiTryOn 同步调用（可选）
src/dashscope-temp.ts            百炼本地样图临时上传（无需自己的 OSS，可选）
src/oss.ts                       可选：仅 Aidge 本地样图用的 OSS 上传与短时签名 URL
src/runner.ts                    选择图片交付方式、执行试衣、下载结果、保存脱敏记录
src/ledger.ts                    试衣和生图共用的保守花费账本
src/db.ts                        SQLite 打开、PRAGMA、迁移和事务（node:sqlite）
src/auth.ts                      密码哈希（scrypt）、会话 Cookie、登录限速
src/users.ts                     用户管理与一次性临时密码
src/run-store.ts                 runs 表：调用前预留、月度配额检查、调用后结算
src/user-data.ts                 按用户的数据目录与模特/衣柜持久化
src/server.ts                    托管网页端入口（多用户；只监听 127.0.0.1:8787）
scripts/create-admin.ts          创建管理员账号并打印一次性初始密码
scripts/import-legacy.ts         把旧本机数据导入到某个用户名下（可重复执行）
scripts/pet/                     桌宠脚本：离线导出（export-pet-skin.ts / matte_pet_frames.py）
deploy/                          托管部署示例：Caddyfile、systemd 单元
deploy/matte/                    内部抠图服务（桌宠动作表素材抠图）
src/report.ts                    生成 runs/report.md
cases/                           11 个试衣用例（4 中转 + 4 百炼 + 3 Aidge）
assets.json                      正式样图路径或公网 URL
fixtures/_generated/             生图候选和选择记录（生成后出现）
fixtures/models/poses.json       内置模特的备用姿势登记；只列人工筛选过的文件
models/                          本机我的模特：library.json + images/<id>/source.jpg 和生成姿势
wardrobe/                        本机衣柜：items.json + images/<id>/{front,back,detail-N}.jpg
runs/                            每次运行的输入、脱敏请求、响应、结果、报告
runs/uploads/                    预览页临时上传的衣服图（只在本机，试衣时 Base64 内联发给中转）
```

## 开始前准备

1. 复制配置模板并填写。密钥只放在本机 `.env`，不要发到聊天或提交到仓库：

   ```bash
   cp .env.example .env
   ```

2. **外部中转生图（只用于生成样图）**：
   - `SAMPLE_API_BASE_URL`：中转根地址、`/v1` 地址或完整 `/images/generations` 地址均可。根地址会自动补 `/v1/images/generations`。
   - `SAMPLE_API_KEY`：中转 Key。
   - `SAMPLE_GEN_MODEL`：模型名，例如 `gpt-image-1`；也可以用 `gen-samples --model <name>` 临时覆盖。
   - `SAMPLE_UNIT_COST_CNY`：按你的中转账单填写每张图的人民币单价；不填会拒绝真实调用。支持 `${VAR}` 引用，例如 `${BAILIAN_UNIT_COST_CNY}` 会让生图单价跟随该配置。
   - 所选模型必须支持 `size: 1024x1024` 和 `size: 1024x1536`，返回 `data[0].b64_json` 或 `data[0].url` 均可。
3. **试衣与图片交付**：
   - 中转（默认，推荐）：直接复用 `SAMPLE_API_KEY`；也可单独填 `RELAY_API_KEY`。模型默认 `tt-image-2.5`，可用 `RELAY_TRYON_MODEL` 或 `RELAY_VERSION` 调整（版本按模型家族生效：tt-image 用 `flare` / `sunburst`，minimax 用 `standard` / `highspeed` 默认 `standard`，banana 不传）；接口协议默认 `media`（`/v1/media/generate` 异步任务），可用 `RELAY_PROTOCOL=gemini` 切到 Gemini 兼容的 `/v1beta/models/{model}:generateContent`（`x-goog-api-key`，同步返回图片，banana 系列模型如 `banana-3` 用这个接口），或 `RELAY_PROTOCOL=openai-images` 走 OpenAI Images 异步接口（有参考图时 `/v1/images/edits/async` multipart 提交，纯文生图 `/v1/images/generations/async`，再轮询 `/v1/images/tasks/{id}`；例如 SSSAiCode 节点：中转地址填 `https://node-hk.sssaiapi.com/api/v1`，Key 需在控制台勾「生图专用」分组，模型 `gpt-image-2.6-flare` / `gpt-image-2.6-sunburst` 自行配置；该网关单图通常约 20~30 秒到 1~2 分钟，轮询超时按 `M0_POLL_TIMEOUT_MS` 调整），或 `RELAY_PROTOCOL=openai-images-sync` 走标准同步 OpenAI Images 接口（有参考图 `POST /v1/images/edits` multipart，纯文生图 `POST /v1/images/generations` JSON，同步等待响应直接取 `data[0].b64_json` / `data[0].url`，不轮询；例如必安生图站：`RELAY_BASE_URL=https://bian.bbroot.com`、模型 `gpt-image-2.6-sunburst` 自行配置）。`RELAY_UNIT_COST_CNY` 只用于非 banana 模型的保守估算，默认 ¥0.05/次；banana 系列拿不到实际扣费，固定按 ¥0.20/次预估。中转的 Key、地址、模型（下拉选择）、接口协议和版本也可以在预览页右上角“模型设置”里改，保存到本机 `settings.local.json`，覆盖 `.env` 的 `RELAY_*` 字段，不用重启。
   - 百炼（可选）：北京地域 API Key，填 `DASHSCOPE_API_KEY`。本地样图自动走百炼临时存储，无需配置 OSS。
   - OSS（可选）：只有运行 Aidge 本地样图用例时才需要。华北 2（北京）Bucket，填 `OSS_BUCKET`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`；不跑 Aidge 可全部留空。
   - Aidge（可选）：已开通并拿到 API Key 时填 `AIDGE_API_KEY`；未开通就跳过 `aidge-*` 用例。若没有 OSS，也可把对应样图改成公网 HTTPS URL。
## 使用顺序

### 本机预览页（先看效果）

```bash
npm run preview                      # 启动后打开 http://127.0.0.1:5173
```

- 只监听 `127.0.0.1`，不需要登录，也不对公网开放；按 `Ctrl+C` 停止。端口被占用时用 `M0_WEB_PORT=5174 npm run preview` 换端口。
- 打开即可看到 `runs/` 里已有的试衣结果，不产生费用。
- **模型设置**：顶栏右上角“模型设置”用「生图模型 / 视觉模型」两个 tab 组织连接配置：生图 tab 依次填写 API Key、中转地址，从下拉选择模型和“接口协议”，再维护 AI 模型列表；视觉 tab 依次填写视觉模型 API Key、视觉模型地址，从下拉选择视觉模型（含“关闭视觉（不使用）”）、视觉接口协议，再维护视觉模型列表；版本与出图尺寸仍在 tab 区块外。生图接口协议可选（`中转媒体接口`：`/v1/media/generate` 异步任务；`Gemini generateContent 接口`：`/v1beta/models/{model}:generateContent`，用 `x-goog-api-key` 鉴权、同步返回图片，banana 系列如 `banana-3` 选这个；`OpenAI Images 异步接口`：`/v1/images/edits/async` multipart（文生图 `/v1/images/generations/async`）提交 + `/v1/images/tasks/{id}` 轮询，SSSAiCode 等网关的 gpt-image 系列选这个；`OpenAI Images 同步接口`：标准同步 `/v1/images/edits` multipart（纯文生图 `/v1/images/generations` JSON），直接取 `data[0]` 图片、不轮询，必安等标准同步网关选这个），并选择版本（`自动` / `flare` / `sunburst`，只有 tt-image 系列 + 中转媒体接口使用；模型名含 banana 而协议仍选中转媒体接口时弹窗会提醒）。设置保存在本机 `settings.local.json`（已 gitignore），优先级高于 `.env` 的 `RELAY_*` 配置，保存后下一次试衣或生成姿势立即生效，命令行同样读取这份覆盖。模型下拉的选项来自“AI 模型列表（全站可选）”：默认是 `tt-image-2.5`（媒体）、`tt-image-3`（媒体）、`banana-3`（Gemini），每个条目带自己的接口协议，可在弹窗里用输入框和协议下拉添加（最多 20 个、不能有空白字符、同名会去重，旧版字符串列表会自动按名称推断协议），点条目上的协议标签（`媒体` / `Gemini` / `Images 异步` / `Images 同步`，点击按 媒体 → Gemini → Images 异步 → Images 同步 循环）可切换该模型协议，点 × 移除，点“保存”后生效；当前模型不在列表里时会按当前协议自动补到下拉最前面；自定义后可用“恢复默认列表”清掉列表覆盖（当前模型与其他中转设置保持不变）。切换模型或协议时弹窗会把“接口协议”下拉与所选条目的协议同步。Key 输入框留空表示保持已保存的 Key，输入框旁的“显示 / 隐藏”按钮可切换正在输入的 Key 明文 / 掩码（默认掩码，每次打开弹窗都恢复掩码）；保存后只显示是否已配置和尾号，不回显已保存的明文；“清除 Key”会连 `.env` 里的 Key 一起停用（试衣会被拒绝，直到重新填写）；“恢复 .env 配置”删除本机覆盖文件。视觉 tab 的“视觉模型 API Key”规则：留空保存保持现状（已有独立视觉 Key 则保留，没有则沿用生图模型的 API Key），输入新 Key 替换；存在独立视觉 Key 时可点“改用生图 AK”标记、保存时清除独立 Key；读取带独立 Key 的已保存配置后留空保存会沿用该配置的视觉 Key。视觉 tab 的“视觉模型地址（可选）”留空时视觉请求沿用生图模型的中转地址，填写后仅视觉请求改用该地址，出图仍用中转地址。视觉 tab 的“视觉模型”下拉来自“视觉模型列表（仅管理员可选）”：列表可添加/删除（最多 20 个、可删空）、点协议标签在 `OpenAI Chat` ↔ `Gemini` 间循环，选中“关闭视觉（不使用）”会显式关闭视觉（即使 `.env` 配置了 `RELAY_VISION_MODEL` 也保持关闭），“恢复默认列表”会清空自定义列表覆盖、回退 `.env` 里的视觉模型单条；视觉接口协议不按模型名推断，旧的 `gemini-*` 模型默认仍走 `OpenAI Chat`。视觉模型全站共享、仅管理员可改。弹窗顶部还支持“已保存配置”：可把当前表单（地址、模型/协议/版本、模型列表、视觉模型/协议/视觉模型列表、视觉模型地址和各自 API Key）另存为命名配置（最多 20 套，名称不区分大小写去重），保存在独立的本机 `relay-profiles.local.json`（已 gitignore）；选一套点“读取”只会回填表单、不会立即生效，确认后再点“保存”才应用。读取带 Key 的配置后，Key 留空保存会使用该配置自己的 Key，输入新 Key 则替换；配置不带 Key 时留空保持当前生效 Key；新建配置时未填 Key 会复制当前生效 Key（包括 `.env` 的 Key）。同名“保存为配置”会先确认覆盖；“恢复 .env 配置”和“清除 Key”不会删除已保存配置；读取后配置若已被删除，保存时会提示重新读取。弹窗里还可设置“出图尺寸（试衣）”：默认分辨率与画幅、启用的分辨率（1K/2K/4K）与常用画幅（9:16、2:3、1:1、16:9 等），页面“开始试衣”按钮旁据此提供两级选择（先选分辨率再选画幅）；等价环境变量为 `RELAY_IMAGE_RESOLUTIONS`、`RELAY_IMAGE_ASPECT_RATIOS`、`RELAY_IMAGE_DEFAULT_RESOLUTION`、`RELAY_IMAGE_DEFAULT_ASPECT_RATIO`，默认 1K/2K/4K × 常用画幅、2K + 2:3；视觉 tab 还提供“试衣后核对版型，必要时自动修补一次”开关（默认关闭；等价环境变量 `RELAY_SHAPE_CHECK=true`）：开启后在最后一步试衣结果上额外调用 1 次视觉模型核对版型，发现不一致时最多再调用 1 次生图修补，额外费用计入本次试衣并纳入月度额度；未配置视觉模型或选择关闭视觉时不生效。只影响网页试衣（一套多拍暂时固定 2K · 2:3，不受这里影响），动作生成与服装重生成保持原尺寸；`openai-images` 异步协议忽略分辨率并按画幅映射到 1024/1536 三档；`openai-images-sync` 同步协议按所选分辨率（1K/2K/4K）换算具体宽高（如 4K 16:9 → `3840x2160`）并随请求传 `image_resolution`，4K 需给网关密钥开通高分辨率权限（必安为 `POST /v1/images/high-resolution`），否则返回 403。
- **模特与姿势**：内置男女模特和自己导入的模特都按“模特 → 姿势”选择，试衣用选中的姿势图。点“导入模特”填名字并上传一张全身照（主体人物从头部到脚部能完整辨认，正面或背面均可；发梢/鞋底贴边、长裤长裙遮脚、手插兜、多人同框、镜中倒影、背景路人都不影响，光线均匀，JPEG/PNG/WebP ≤10MB）。提交时会调用视觉模型做从宽的全身校验：只拦截明显不是全身照的照片（无人、半身、缺头、画面在小腿/脚踝以上截断），校验计一次视觉模型费用并计入账本；校验不通过、无法确认，或视觉模型未配置/额度不足时提示原因并阻断导入，不保存照片和模特。校验通过后同一次结果还会用于自动保存面部细节。
  - **不勾选“生成棚拍套图”**（默认）：保存后原图立刻能当“原图”姿势试衣，不自动生成棚拍套图；导入前的全身校验仍会产生一次视觉模型费用。
  - **勾选“生成棚拍套图”**：保存后自动依次生成 6 张白底姿势（白底标准正面、正面自然站姿、侧身 45°、自然行走、单手叉腰、重心偏一侧），服装统一换成纯白圆领 T 恤、深色直筒长裤和白鞋，背景换成纯白棚拍；上传原图只作为生成参考，不显示在姿势里。费用为 6 × `RELAY_UNIT_COST_CNY`（当前 ¥0.30），逐张记账，失败的那张可以单独重试。还没有生成出第一张时，卡片显示“等待生成”，不能用来试衣。
  - **保真关键词（可选）**：导入时可以填写最多 200 字的补充要求，或点快捷词（不要改动脸型和五官、不要美颜磨皮、不要瘦脸瘦身、保持真实身材比例、保持原本肤色和年龄感）。保存后会附加到该模特每次生成姿势的提示词末尾，棚拍和原图模式都会带上；提示词本身也内置了锁定脸型五官、真实身材比例和禁止美颜磨皮的约束。通用编辑模型仍不能保证完全像本人，生成后请先看效果。
- **生成姿势**：选中自己的模特后点“生成新姿势”，按需勾选姿势预设。棚拍模特提供 6 个棚拍预设（始终使用白底 + 统一基础装的提示词），原图模特沿用原来的 5 个预设（保持原服装和背景，只改站姿）；自定义动作（含照片识别出的动作提示词）可描述身体朝向、手部与手指、腿部重心、头部视线和表情等细节，写了表情时生成会按描述调整表情，没写表情则保持原图表情（内置预设始终锁定原图表情）。由照片识别动作生成自定义姿势时，还会把识别照片中的主体人物裁图作为姿势参考图（Image 2）一起发给模型，只参考姿势与表情，不复制参考照里的脸、发型、服装、配饰、背景和道具；改动文字描述后不再附带参考图。弹窗显示本次张数和预计费用，确认后提交为服务端后台任务立即返回，逐张生成并写进模特库，每张单独计费、单独失败重试；弹窗可以随时关掉，模特卡片显示“生成中 x/y”，刷新或重开页面会通过 `GET /api/pose-jobs` / bootstrap 恢复进度和已完成的结果，生成中删除模特会取消任务；同一预设已生成时需先删掉旧图再重生成。每张都从上传的原始全身照单独生成；提示词在末尾固定附带一段锁脸指令（保留原图的脸型和五官、禁止美颜瘦脸），尽量让单次生成就保住身份。中转模型是通用编辑模型，不能保证完全像本人，生成后请先看效果。生成图保存在本机 `models/`，原图不可删但棚拍模式不展示；删除自定义模特会连同私有原图和姿势一起删除。内置模特的备用姿势不由页面生成，见下方命令行。
  - **从手机导入姿势照片**：在“生成新姿势”弹窗里选图并导入，提交时同样调用视觉模型做从宽的主体全身校验（主体人物从头部到脚部能辨认即可，允许贴边、遮脚、多人、镜面反射、背面）；通过后才保存为新姿势，计一次视觉模型费用并计入账本。校验不通过、无法确认或视觉模型未配置/额度不足时提示原因，不写姿势文件、不占每个模特 20 张的导入照片配额（数量上限在付费校验前先检查）。导入不改动原始全身照，也不替代已有姿势。
- 用**内置样图**或**我的衣柜**组合试衣；单品照合计最多 9 件（配饰也算 1 件），不包含姿势人物图、版型蓝图和身份原图；中转参考图总计最多 16 张（姿势 1 + 单品最多 9 + 每件有版型属性的衣服/裤子/鞋一张蓝图 + 身份原图 1；鞋只有填了「鞋跟高度 / 靴筒高度」才出蓝图，袜子、首饰、帽子、围巾、领带、包不出蓝图；整套造型（戏服 / Cosplay）是一整身 look，不出蓝图、也没有单件版型属性，形状完全由参考图决定，整身保留从头饰/假发到鞋袜；整套造型的参考图是无人穿着的整套单品图（没有头、手和身体；若参考图里仍带人物，试衣提示词要求只取造型、绝不复制其头、手、身体、皮肤或裸腿），试衣提示词要求人物的手臂、手腕和双手只来自人物图、保持原位完整可见（五指齐全），整套的裙摆、荷叶边、袖子、披风等必须绕开双手，不能盖住或吞掉手）。试衣默认只调用一次出图，生成后版型核对默认关闭；可在“模型设置”的视觉 tab 勾选“试衣后核对版型，必要时自动修补一次”或设 `RELAY_SHAPE_CHECK=true` 开启，开启后只在最后一步结果上额外调用 1 次视觉核对、必要时最多 1 次生图修补，费用计入本次试衣和月度额度。已成功的试衣结果还可在结果页点“核对并修正版型”手动触发（`POST /api/history/:runId/shape-repair`），按同一套核对/修补规则执行并记一条独立的 `shape` 运行记录（额外费用计入月度额度，不重复计入源记录）；修补成功前会把原结果备份为结果目录里的 `result-before-shape-repair.jpg` 再覆盖原结果，核对通过不改图。连衣裙可搭配配饰、袜子和鞋，不能和上装/下装混选；选了袜子但没选鞋时默认不穿鞋（提示词要求脱掉 Image 1 的原鞋，脚上只剩所选袜子/袜类），其他情况保留模特照里的鞋，选了鞋时按所选鞋替换；整套造型和整套搭配自带鞋，不触发脱鞋。
- **衣柜**：点“导入衣服”填品类（上装/下装/连衣裙/鞋，以及帽子、包、眼镜、围巾、领带、袜子、首饰等配饰；含 T恤、衬衫、牛仔裤、棒球帽、太阳镜等细分）、品牌、型号、颜色、购买链接、备注；正面图必填，背面图和细节图可选（细节最多 4 张）。衣柜支持按关键词搜索和按大类、细分品类两级筛选（均由服务端过滤：选中大类后可在下一行继续选该大类下的细分品类，如 T恤、运动鞋、丝袜；接口用 `category` 传大类 id、`subcategory` 传细分 id，两者可单独传也可同时传），列表最新在前、每页 10 条，底部“加载更多”分页加载；卡片“详情”可看正背面和细节图、删除条目。
  - **批量管理**：点工具栏“批量管理”进入批量模式，此时点击卡片或勾选框只切换批量选择，不影响试衣已选的衣服；可“全选已加载”（只针对当前已加载的条目，未加载的需先点“加载更多”），搜索词、大类或细分品类筛选变化会清空本次批量选择。点“删除选中”并确认后一次删除多件，条目和对应图片目录一起删除。再点“退出批量”恢复普通的试衣选择。
  - **编辑单条**：卡片“编辑”按钮或详情弹窗里的“编辑衣服”可修改品类、品牌、型号、颜色、购买链接和备注；图片区可替换正面图（正面图必填、只能替换不能删除）、新增/替换/移除背面图、逐张替换/移除或继续添加细节图（最多 4 张）。改动只在点“保存修改”后生效；保存失败会保留弹窗里的字段和图片草稿。替换后的图片地址带 `updatedAt` 版本参数，保存后缩略图和详情会刷新为新图。若把已选中的衣服改成连衣裙，会自动清掉其他冲突的试衣选择（保留已选配饰、袜子和鞋）。
  - **从照片导入与遮挡补全**：识别会先要求视觉模型输出画面主体（顶层 `subject`：`person` 主要人物 / `garment` 展出的单件衣物或一套平铺衣物 / `none`，带主体范围和简短描述），只保留主体上的单品；落在主体范围之外的物品（背景里的路人、挂放的其他衣物、镜子/照片/屏幕里的衣服等）会被忽略并在导入弹窗里提示。主体为单件衣物、没有人物时，衣柜正面图也会裁到主体范围（主体框接近整图时仍用整张原图；人物穿搭照只有一件时仍用整张原图）。照片识别会把被遮挡的内搭单独列出，重生成单品图时按可见部分补全。识别会要求视觉模型先输出腿部核查结果（`legwearCheck`：腿是否露出、是否穿着丝袜/袜类），并在模型判断腿部穿着袜类却没把它列成单品时，在导入弹窗里提示人工核对是否漏了袜类（肉色丝袜最易漏）。围巾、领带等配饰会盖住上身/下身：被遮挡的外套和下装（裤/裙）只有看到自身结构证据（领子/门襟/袖子/下摆、腰头/门襟/裤腿等）才列为候选，证据不足的直接跳过并在弹窗里提示；强确认的被遮挡外套/下装重生成时，提示词会点名遮挡物，并按该品类的标准结构模板补全。整套造型（戏服 / Cosplay，含由普通单品组成的 cosplay 如 JK 制服、女仆装、汉服风造型）识别为一条 `costume`，包含衣服、鞋袜、头饰、首饰（耳环、项链、手链、戒指、胸针）、发饰和假发等全部可见部件，bbox 从假发/头饰顶部一直到鞋底（盖住假发和首饰），包和眼镜仍单独列出；整套造型照片不列袜类单品、也不算漏袜类，但仍如实报告 `legwearCheck`：光腿、磨皮、光滑或涂装腿写 `hosiery` 为 `none`，造型里明确穿着袜类时写对应袜类 id；识别出的「裸腿 / 穿着袜类」结论以 `legsBare` 附在整套造型候选上，传给它重生成单品图的提示词——裸腿时要求把腿随人物身体一起移除、不得画出腿/人台腿/白丝袜，穿着袜类时只保留穿着的袜类本身且长度止于原图位置（踝袜、中筒、及膝、过膝袜、大腿袜、连裤袜不拉长不缩短，袜口以上的裸腿不画）；腿上的饰品（袜带/吊袜带、腿环、大腿绑带、脚链/脚环、腿带或丝带）属于造型，单独保留在原来的位置，不画腿和皮肤；试衣时这些腿部饰品会戴到模特腿上同一高度。整套造型只能另搭包和眼镜。
  - **围巾 / 领带尺寸与穿法**：围巾 / 披肩有「围巾长度」（自然垂挂时末端到颈/胸/腰/髋/膝/脚踝/地面）和「围巾宽度」（窄/中/宽/超大）；领带有「领带宽度」（细/标准/宽）和「领带长度」（带尖在腰上/到腰头/过腰头）。这些是衣柜属性，照片识别会自动填、表单可改，会写进单品图重生成和试衣提示词（围巾长度以自然垂挂为基准，绕圈/打结/披肩只缩短可见垂长）。怎么戴属于单次试衣选项：底栏「搭配选项」里围巾可选垂挂 / 绕颈一圈 / 颈前打结 / 当披肩披（披肩细分默认当披肩披），领带可选标准系法 / 松开领口；不写进衣柜。围巾永远在最外层（压在外套之上），领带在衬衫之上、外套和围巾之下，外层扣上时自然被遮住。
- **本次版型微调**：底栏的搭配选项里有“版型微调”分组，只列出本次选中且可调版型的单品：上装/外套可调松紧（-2..+2）、衣长（-1..+1）、袖长（-1..+1），下装可调松紧、长度，连衣裙可调松紧、长度、袖长；点 +/− 步进，归零即恢复原样。调整只对本次试衣生效、不写回衣柜，随选择快照保留。衣柜单品有版型属性时只改本次用例副本的属性（直接反映到版型蓝图、提示词和核对目标）；内置样图、上传图或没有版型属性的单品改以相对指令覆盖参考图的版型比例并跳过蓝图；历史备注会记录本次调整摘要。
- **一套多拍与动态画册**：试衣成功后点「一套多拍」打开 OOTD 画册（可用 AI 生成 4 个拍摄方案再选 2–4 张，旧数据沿用固定三场景）。多拍图和原图完成会拼成静态画册；同时可在本地合成循环播放的动态 WebP（原图 + 各张多拍图，每张停顿 1.2 秒、0.3 秒淡入淡出，画面 540×810，无限循环），弹窗里预览并下载 `ootd-<id>.webp`。动图首次预览或下载时在服务端生成并缓存到搭配集目录，不调用模型、不记费用账本、不占配额；没配好或失败的方案不出动图。
- 也可以临时上传一张衣服图（JPEG/PNG/WebP，≤10MB），不存衣柜，只用于本次试衣。
- **粘贴商品链接取主图（已停用）**：该功能已从界面移除、后台默认不启用（代码保留在 `src/product-import/`，恢复步骤见 `src/web.ts` 的 `productImportEnabled`）。如需商品主图，请保存图片后使用上面的手动上传。
- 上传和衣柜图片都会自动转 JPEG、长边 ≤2048；衣柜图存本机 `wardrobe/`，试衣时只把正面图按 Base64 内联发给中转。
- 每次点击都记入同一套账本：调用前按 `RELAY_UNIT_COST_CNY`（默认 ¥0.05）预估占位，media 协议拿到中转返回的 `cost` 后改记实际扣费（退款按 `refunded_amount` 扣减；gemini 出图协议或失败无响应时回退预估；视觉 Gemini 的 `usageMetadata` 不含金额，也按预估）；导入模特/姿势照片前的视觉校验和衣柜照片识别按视觉模型预估费用记入同一账本（不合格或失败已发生的调用也照常记账）。只记录不设上限。顶栏显示账本累计花费。
- 视觉模型（页面“模型设置”的「视觉模型」tab，或环境变量 `RELAY_VISION_MODEL` / `RELAY_VISION_PROTOCOL`）是衣柜照片导入、导入模特和导入姿势照片前全身校验的必要配置；留空或选择“关闭视觉（不使用）”时这些导入都会拒绝并提示先配置。视觉模型 Key、地址、接口协议和模型列表可在同一弹窗的视觉 tab 分别填写：未填写独立 Key 时视觉请求沿用中转 API Key，填写后仅视觉请求使用该 Key；地址留空时沿用中转地址，填写后仅视觉请求改用该地址，出图仍用中转地址；协议可选 OpenAI Chat（默认）或 Gemini；已保存配置会一并快照这些字段。
- 预览页只调用中转 `RELAY_TRYON_MODEL`，不涉及百炼 Key 或 OSS。

### 托管网页端（多用户）

`npm run preview` 是不用登录的本机工具；`npm run serve` 是给几个熟人一起用的托管入口：独立账号 + 登录，每人各自的模特、衣柜、历史放在 `DATA_DIR` 下的 SQLite 和按用户分的图片目录里。中转 Key / 中转地址 / 模型默认取自服务端环境变量；管理员登录后可在右上角“模型设置”修改：模型从下拉选择，接口协议可选“中转媒体接口”（`/v1/media/generate`）或“Gemini generateContent 接口”（`/v1beta/models/{model}:generateContent`，banana 系列如 `banana-3` 用后者），管理员可在“生图模型”tab 维护“AI 模型列表”（每条带自己的协议，默认 `tt-image-2.5`（媒体）、`tt-image-3`（媒体）、`banana-3`（Gemini），可增删和切换协议，最多 20 个），在“视觉模型”tab 维护视觉模型列表与 `OpenAI Chat` / `Gemini` 协议切换并可显式关闭视觉，保存到 `DATA_DIR/fr.sqlite` 的 `app_settings` 表，立即对所有账号共享生效。管理员自己始终使用“模型设置”里的全局默认模型与协议；普通用户看不到“模型设置”，但页面顶部会出现“AI 模型”下拉框，可从管理员配置的列表里选择自己后续试衣/姿势使用的模型（选择哪个模型就用该条目自带的协议），选择按账号保存在 SQLite 的 `users.preferred_model`（启动时自动迁移），换浏览器/设备仍记得，未选择或所选模型被管理员移除时回退管理员当前全局默认；下拉里也有“跟随管理员默认”选项可清除自己的偏好。普通用户只拿到可选模型名与自己的选择，拿不到接口协议、Key/地址或完整列表配置。“模型设置”顶部还支持管理员保存多套命名配置（最多 20 套，表单快照含模型/协议/版本/模型列表、视觉模型/视觉协议/视觉模型列表与其地址、以及各自的 API Key（含可选独立视觉 Key），存在 `app_settings` 的 `relay_profiles` 行，仅在服务端保存；接口只返回是否配置和尾号，不进入普通用户的 bootstrap 或公开响应；视觉地址留空时视觉请求沿用该配置的中转地址）；读取配置只回填表单，点“保存”才应用，留空 Key 时可使用该配置自己的 Key；恢复 `.env` 不删除已保存配置。不做公开注册、SSO、找回密码。

1. **本机试跑**（http 调试必须关闭 Secure Cookie）：

   ```bash
   DATA_DIR=./data-dev COOKIE_SECURE=0 npm run create-admin -- admin   # 打印一次性初始密码
   DATA_DIR=./data-dev COOKIE_SECURE=0 npm run serve                   # http://127.0.0.1:8787
   ```

   首次登录会强制修改密码；管理员在页面右上角“用户管理”里建号（生成一次性临时密码）、重置密码、禁用/启用、设每人月度花费上限（留空为不限）。每次试衣、生成姿势以及导入模特/姿势照片前的视觉校验前会先检查该用户当月花费，超限直接拒绝，不会调用厂商；调用前按预估预留，结算后有实际扣费的按实际回写（没有实际值的保守按预估计入）。结果页的手动版型核对同样先按最坏估算检查额度（超限返回 403）、调用前预留并按实际核对/修补费用结算为独立的 `shape` 记录。
   管理员右上角“生图记录”可查看全部用户的试衣/姿势生成记录（`runs` 表）：支持按用户名、任务 ID、模型、错误信息、摘要关键词搜索，按类型（试衣/姿势）和状态（成功/失败/进行中）筛选，分页加载，并可预览/下载任意用户的结果图（`GET /api/admin/runs`、`GET /api/admin/runs/:runId/result`，仅管理员可访问）。

2. **旧本机数据归到管理员名下**（可选，可重复执行，旧目录不动）：

   ```bash
   DATA_DIR=./data npm run import-legacy -- admin
   ```

   默认从 `m0/` 顶层的 `models/`、`wardrobe/`、`runs/` 导入；`--legacy-dir <dir>` 可换来源。导入的模特、衣柜和账本记录归该用户名下，保留原 ID，已存在的跳过。

3. **生产部署（Docker，推荐）**：按 `deploy/DEPLOY.md` 一步步做——`docker compose up -d` 起 `app`（Node 服务，只 `expose 8787`，不映射公网）和 `caddy`（80/443 自动 HTTPS），配置放 `deploy/fitting.env`（`APP_ORIGIN`、`RELAY_API_KEY` 等），数据在命名卷里，用 `deploy/backup.sh` 备份。裸机部署仍可用 `deploy/fitting-room.service` + `deploy/Caddyfile`：服务器上填好 `.env`（`RELAY_API_KEY` 等厂商变量、`DATA_DIR`、`APP_ORIGIN=https://你的域名`、`COOKIE_SECURE=1`、`TRUST_PROXY=1`），服务默认只监听 `127.0.0.1:8787`（可用 `HOST` 覆盖），前面用 Caddy 反代 HTTPS。数据目录权限保持 0700，定期备份 `DATA_DIR/fr.sqlite` 和 `DATA_DIR/users/`；备份前先用 SQLite 的 `backup()` / `VACUUM INTO` 或先停服务，不要直接拷贝正在写入的 WAL 文件。

4. **安全注意**：
   - 中转 Key 来自服务器环境文件（建议权限 0600），或管理员在网页“模型设置”里保存的共享设置（明文存在 `DATA_DIR/fr.sqlite` 的 `app_settings` 表里，权限与备份文件按同等敏感级别保管，备份脚本要限制访问权限）；不进日志、不进接口响应（接口只返回是否已配置与尾号）。“已保存配置”也会明文保存各自的 Key（本机 `relay-profiles.local.json`，托管 `app_settings` 的 `relay_profiles` 行），按相同敏感级别保管；接口只返回是否已配置与尾号，仅管理员可访问。开发机上曾经明文存过 Key 的 `.env` / `settings.local.json` / `relay-profiles.local.json` 上线前请换新 Key，且不要复制进仓库或新的数据目录。
   - 登录失败按“用户名 + 来源 IP”限速 5 次/15 分钟，同一来源 IP 跨用户名的失败合计 20 次/15 分钟也会被拦；放在 Caddy/nginx 后面时必须设 `TRUST_PROXY=1`（按 `X-Forwarded-For` 最右一项计来源 IP），否则所有访客都被当成回环地址，一个人输错就能把别人也锁住。Cookie `fr_session` 为 `HttpOnly; SameSite=Lax`（生产加 `Secure`），30 天绝对过期；退出、禁用、改密、管理员重置都会让该用户会话失效。
   - 所有响应带 `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: frame-ancestors 'none'`；用户照片、结果图和静态页均为 `Cache-Control: private, no-store`，不留在共享缓存里。
   - 所有非 GET 请求要求 `X-FR-Client: web` 头，配置了 `APP_ORIGIN` 时还要求 `Origin` 一致。
   - 托管入口不读取 `settings.local.json`；即便文件存在也不会生效。托管模式的中转设置存在数据库，本地预览 / 命令行仍只读 `settings.local.json`、不读数据库。管理员保存的共享设置通过进程内配置立即生效，服务请保持单进程运行（不要对同一 `DATA_DIR` 同时起多个 app 进程；已保存配置也按单进程从数据库读改写）。
   - 管理员可把中转地址改成任意 http(s) 地址，服务随后会向该地址发起请求；管理员还能看到所有用户的生图记录和结果图——只把管理员权限授予可信的人，生产上建议配合出站网络白名单。

### 命令行流程

```bash
npm test
npm run m0 -- gen-samples            # 干跑：8 张候选、费用预估，不调用云端
```

确认模型和费用后，先只生成一张验证中转和响应解析：

```bash
npm run m0 -- gen-samples top-tee --execute
```

成功后生成剩余候选：

```bash
npm run m0 -- gen-samples --execute
# 也可以指定模型
npm run m0 -- gen-samples --model gpt-image-1 --execute
```

候选保存在 `fixtures/_generated/<unitId>/candidate-<n>.jpg`。人工检查通过后，用下面的命令复制到正式样图路径并写入 `fixtures/_generated/selection.json`：

```bash
npm run m0 -- promote-sample top-tee 1
```

不重新生成已有候选；需要额外候选时用 `--force`，新候选会追加编号，不覆盖旧候选：

```bash
npm run m0 -- gen-samples female-front --force --execute
```

样图就绪后继续试衣验证。默认先跑中转用例（不需要百炼 Key、不需要 OSS）：

```bash
npm run m0 -- doctor                 # 检查凭证和 11 个用例是否就绪，不调用云端
npm run m0 -- plan                   # 全部用例预估合计 ¥3.40
npm run m0 -- run relay-single-top --execute
npm run m0 -- run relay-single-bottom relay-dress relay-outfit --execute
```

需要对比专用试衣模型时再跑百炼 / Aidge（各自需要 Key；Aidge 本地样图还需要 OSS 或公网 URL）：

```bash
npm run m0 -- run bailian-single-top bailian-single-bottom bailian-dress bailian-outfit --execute
npm run m0 -- run aidge-single-top aidge-outfit-two-images aidge-outfit-composite --execute
npm run m0 -- report                 # 汇总为 runs/report.md
```

## 导出 momoyu 桌宠皮肤

已有 OOTD 精灵图（3 列×2 行的六格方图）时，可以在本机导出成 momoyu 可直接加载的皮肤。导出只做切帧、本地抠图和排版，**不调用生图/视觉接口、不写账本和 run 记录**。

先准备一次本地抠图环境（模型首次使用时下载）：

```bash
python -m pip install "rembg[cpu]"
```

然后导出；`--slug` 是 momoyu 皮肤目录名，只能用字母、数字、点、下划线和短横线：

```bash
npm run pet-skin -- <精灵图.png> --slug my-look --name "今日造型" --out ./pet-skins/my-look
# 用指定 Python 环境时：
npm run pet-skin -- <精灵图.png> --slug my-look --out ./pet-skins/my-look --python /path/to/python
```

导出会取六格中的第 1、2、6 格做三帧自然待机（基础站姿、重心变化、手放下），从基础帧派生呼吸/按压/跳跃，不生成额外图片。把整个输出目录复制到 momoyu 的 `assets/pets/<slug>/`，重启或刷新皮肤列表后选择对应显示名即可。桌宠播放动画、点击和拖拽都在本地完成，不产生请求。

## 在线生成桌宠动作表（托管版）

托管版网页新增「桌宠」Tab：从该用户全部可用的历史结果（试衣结果图）和已完成的一套多拍造型图中选一张 → 生成 8 列×5 行的多动作动作表（待机 4 帧 + 挥手 / 跳跃 / 向左跑 / 向右跑 / 忙碌 / 等待 / 张望 / 沮丧 8 个 momoyu 标准动作共 36 帧，合计 40 帧，1 次生图请求）→ 服务器本地 `matte` 服务抠图并打包成 momoyu 皮肤 zip（`DATA_DIR/users/<uid>/pets/<skinId>/` + `bundle.zip`）。桌宠端在 momoyu 设置里填服务器地址和个人令牌（`/api/pet-tokens` 生成，明文只显示一次）后，可刷新列表、下载并换装；刷新/下载/离线播放不调用生图或视觉接口。

- 服务端需要内部 `matte` 服务（`deploy/matte/`，compose 里只暴露 8790，不发布到宿主机），`app` 通过 `MATTE_URL=http://matte:8790` 调用；未配置时生成接口明确报错，不产出坏皮肤。
- 部署与验证步骤见 [deploy/DEPLOY.md](m0/deploy/DEPLOY.md)「桌宠皮肤与内部抠图服务（可选）」。
- 桌宠端用法见 momoyu 仓库 `README.md`「试衣间桌宠（可选）」。`GET /api/pet/skins` 的每套成品皮肤带 `previewUrl`（`/api/pet/skins/<id>/preview`，返回待机首帧 `idle_0.png` 全身图），momoyu 刷新列表时带同一个 Bearer 令牌读取并作为缩略图展示，方便换装前对照选择；另有 `thumbUrl`（`preview?w=320`）返回小尺寸 JPEG 缩略图并长缓存，试衣间网页皮肤卡片默认只加载它（点击「播放动作」才加载图集）。皮肤列表按 `createdAt` 倒序分页：`GET /api/pet/skins?limit=10&offset=0`，默认每页 10 条、单页最多 100 条，响应在 `skins` 之外带 `total` / `hasMore` / `offset`（`budget` / `atlasPlan` 不变），momoyu 需按 `hasMore` 逐页拉取才能拿到全部皮肤。

## 样图单元

| 单元 | 候选数 | 尺寸 | 正式输出 |
| --- | ---: | --- | --- |
| `female-front` | 2 | 1024×1536 | `fixtures/models/female-front.jpg` |
| `male-front` | 2 | 1024×1536 | `fixtures/models/male-front.jpg` |
| `top-tee` | 1 | 1024×1024 | `fixtures/garments/top-tee.jpg` |
| `bottom-jeans` | 1 | 1024×1024 | `fixtures/garments/bottom-jeans.jpg` |
| `dress` | 1 | 1024×1024 | `fixtures/garments/dress.jpg` |
| `outfit-top-bottom-shoes` | 1 | 1024×1024 | `fixtures/garments/outfit-top-bottom-shoes.jpg` |

共 8 张候选，生图费用 = 8 × `SAMPLE_UNIT_COST_CNY`。也可以不使用生图命令，直接按 `fixtures/README.md` 手动放入正式样图。

### 给内置模特补备用姿势

和自定义模特用同一套姿势生成逻辑，但先出候选、人工筛选后再入库：

```bash
npm run m0 -- gen-poses --model female side-45 walking   # 干跑，只显示姿势和费用
npm run m0 -- gen-poses --model female --execute          # 生成全部 5 个预设候选，默认干跑需显式加
```

候选在 `fixtures/_generated/model-poses/<modelId>/<presetId>/`，每次调用按 `RELAY_UNIT_COST_CNY` 计入同一账本。看过后把选中的图复制到 `fixtures/models/`，再按下面的格式登记到 `fixtures/models/poses.json`；未登记或文件不存在的候选不会出现在页面。

```json
{
  "modelFemale": [
    { "presetId": "side-45", "file": "fixtures/models/female-side-45.jpg" }
  ]
}
```

`modelId` 用 `modelFemale` 或 `modelMale`，`presetId` 取自 `src/model-presets.ts`；登记文件必须放在 `fixtures/models/` 下。

## 试衣用例与预估

| 用例 | 目的 | 预估费用 |
| --- | --- | ---: |
| `relay-single-top` | 中转单件上装：通用编辑模型能否保脸、保姿势并贴合衣服 | ¥0.05 |
| `relay-single-bottom` | 中转单件下装：上装是否被改动、裤型是否贴合 | ¥0.05 |
| `relay-dress` | 中转连衣裙：整件替换，腿部和鞋子是否自然 | ¥0.05 |
| `relay-outfit` | 中转上装 + 下装：多参考图融合的整套搭配 | ¥0.05 |
| `bailian-single-top` | 单件上装基线，检查保脸与姿态（可选对比） | ¥0.50 |
| `bailian-single-bottom` | 单件下装，检查上装是否被随机替换（可选对比） | ¥0.50 |
| `bailian-dress` | 连衣裙只传 `top_garment_url` 的路径（可选对比） | ¥0.50 |
| `bailian-outfit` | 上装 + 下装两张图组合（可选对比） | ¥0.50 |
| `aidge-single-top` | 与百炼同图对比单件效果 | ¥0.40 |
| `aidge-outfit-two-images` | 两张商品图、两件的多图多件 | ¥0.40 |
| `aidge-outfit-composite` | 一张图三件（上装/下装/鞋） | ¥0.40 |

## 接口边界

- **视觉模型请求**：衣柜识别、模特/姿势照片校验、方案分析、买前试搭建议等视觉调用按视觉接口协议分发。`openai-chat`（默认）`POST {视觉模型地址或中转地址}/v1/chat/completions`，Bearer 鉴权；`gemini` 非流式 `POST {地址}/v1beta/models/{model}:generateContent`、流式 `:streamGenerateContent?alt=sse`，`x-goog-api-key` 鉴权（Key 优先使用独立视觉 Key，未设置时沿用中转 Key；地址留空沿用中转地址，失败不回退图像地址）。Gemini 请求把 OpenAI 风格 `messages` 映射为 `contents` / `inlineData` / `generationConfig`（JSON mode 映射为 `responseMimeType`，被拒时去掉重试）；流式跳过 `thought` 文本，以正常 `finishReason` 或 EOF 判定结束，未收到任何真实文本前可回退非流式；`usageMetadata` 不含金额，账本按视觉预估费用记账。
- **外部中转生图**：`POST {SAMPLE_API_BASE_URL}/images/generations`，Bearer 鉴权，请求体 `{ model, prompt, size, n: 1 }`，不传 `response_format`。响应兼容 `b64_json` 和 `url`，图片立即下载并转成 JPG；不保存 Base64 原文，也不依赖中转图片 URL 的过期时间。
- **中转试衣（openai-images 协议）**：有参考图时 `POST {RELAY_BASE_URL}/v1/images/edits/async`，Bearer 鉴权，`multipart/form-data` 字段 `model`、`prompt`、`size`（按纵横比映射为 `1024x1024` / `1024x1536` / `1536x1024`）、`n: 1`、`image`（单张）或 `image[]`（多张，顺序同提示词的 Image 1/2…；单张 ≤10MB、合计 ≤30MB）；纯文生图才走 `POST /v1/images/generations/async`（JSON `{ model, prompt, size, n }`）。响应 `{ id: "imgtask_…", status: "queued" }`，随后轮询 `GET /v1/images/tasks/{id}`（间隔不低于 5 秒，默认总超时 300 秒），终态 `status: "succeeded"` 时从 `images[0].url` 取结果图（也兼容 `b64_json`）；实测 SSSAiCode 网关终态不返回扣费字段，账本按 `RELAY_UNIT_COST_CNY` 估算。`runs/request.json` 同样只保留 Base64 摘要。
- **中转试衣（openai-images-sync 协议）**：标准同步 OpenAI Images。有参考图时 `POST {RELAY_BASE_URL}/v1/images/edits`，`multipart/form-data` 字段 `model`、`prompt`、`size`、`image`（单张）或 `image[]`（多张）；纯文生图 `POST {RELAY_BASE_URL}/v1/images/generations`（JSON `{ model, prompt, size }`，不传 `n`）；Bearer 鉴权，单次请求超时取 `max(180 秒, M0_POLL_TIMEOUT_MS)`。响应直接在 `data[0].b64_json` 或 `data[0].url` 返回结果图，不读 task id、不轮询、不重试；无图片则报错并附中转错误信息。网关不返回扣费字段时账本按 `RELAY_UNIT_COST_CNY` 估算。
- **中转试衣（relay，media 协议）**：`POST {RELAY_BASE_URL}/v1/media/generate`，Bearer 鉴权，请求体 `{ model, prompt, params: { images: [dataUrl...], version, aspect_ratio, resolution, quality } }`；人物图是第 1 张，单品照顺序排在后面，最多 9 件；每件衣服/裤子/鞋（上装、外套、下装、连衣裙，以及填了「鞋跟高度 / 靴筒高度」的鞋）各自的版型蓝图紧跟在所有单品照之后、身份原图之前；服装蓝图是正面人体示意图，鞋的蓝图是侧视鞋轮廓配浅灰腿/地面参考线，标出鞋头、鞋底厚度、鞋跟高度和靴筒高度；袜子、首饰、帽子、围巾、领带、包不出蓝图，中转参考图总计最多 16 张（姿势 1 + 单品最多 9 + 蓝图 + 身份原图 1，蓝图名额按 16 张上限滚动计算）。衣柜条目会按“细分 + 颜色”生成英文描述写进提示词，例如 `Image 2: a black T-shirt.`。提示词要求每件衣服的颜色/图案以各自参考图为准、被替换的旧衣服彻底移除，避免原照片里的旧衣服残留透色（不生成棚拍套图、直接用原照片试衣时尤其明显）。生成后版型核对与自动修补默认关闭（试衣固定 1 次出图），可在“模型设置”的视觉 tab 勾选开启（等价 `RELAY_SHAPE_CHECK=true`）；开启后按最坏情况（1 次视觉 + 至多 1 次修补）计入预留与月度额度，结算按实际核对/修补费用累加。结果页的手动“核对并修正版型”走 `POST /api/history/:runId/shape-repair`，只对成功的 relay 试衣结果可用，单独预留并按结果结算为一条 `kind: "shape"` 记录，不写入历史列表。返回 `task_id` 后轮询 `GET /v1/media/status?task_id=...`（间隔不低于 5 秒），按 `state` / `is_final` / `result_url` 取结果，并记录 `cost`、`refunded`、`channel_group`。本地图片不落第三方存储，只内联进请求体；`runs/request.json` 只保存 `data:image/jpeg;base64,<N bytes>` 摘要。`tt-image-2.5` 是通用图像编辑模型而非专用试衣模型，保真度需看实际结果。
- **百炼本地图片**：先 `GET {DASHSCOPE_BASE_URL}/uploads?action=getPolicy&model=aitryon-plus` 取上传凭证，再 `multipart/form-data` POST 到 `upload_host`，得到 `oss://` 临时 URL；调用试衣时带 `X-DashScope-OssResourceResolve: enable`。临时 URL 48 小时有效，上传和试衣必须使用同一模型（`aitryon-plus`）且属于同一账号。全程只由本机主动发起 HTTPS 请求，不需要服务器暴露公网端口。
- **百炼**：`POST /services/aigc/image2image/image-synthesis`，Header 带 `X-DashScope-Async: enable`；轮询 `GET /tasks/{task_id}`。入参是 `person_image_url`、`top_garment_url`、`bottom_garment_url`，`restore_face` 控制保留人脸，`resolution` 支持 `-1/1024/1280`。每张衣服图只能是平铺单件；上装+下装是两张独立图。
- **Aidge**：同步 `POST` 到 `aidge.cn-beijing.aliyuncs.com`，Bearer API Key，业务参数走 query。本次只验证 `Resolution=1K` 同步调用；2K 仅异步单件可用，不在此工具范围。标准版 `ClothImageUrl` 最多 2 张图，每张图可含多件，单次最多 6 件；`ClothType` 按类别列表传入。Aidge 没有接入临时上传，本地样图需要 OSS 签名 URL 或公网 HTTPS URL。

## 记录与安全

- 生图每次尝试写入 `runs/samples/<runId>/`：`request.json`、`response.json`、`summary.json`；成功候选写入 `fixtures/_generated/<unitId>/candidate-<n>.jpg` 和同名 JSON。
- 试衣每次执行写入 `runs/<caseId>-<时间>/`：`case.json`、`request.json`、`response.json`、`result.*`、`summary.json`。
- 姿势生成每次尝试写入 `runs/pose-<modelId>-<时间>-<后缀>/`：`request.json`（Base64 只留字节数）、`response.json`、`summary.json`、成功时的 `result.jpg`；`kind: "pose"` 记录同样写入账本，失败也按 `RELAY_UNIT_COST_CNY` 计入，不进入试衣报告。
- 保存的 URL 会去掉签名查询串，请求头和鉴权信息不会落盘；控制台只打印凭证是否已配置，不打印值。百炼临时上传返回的 `policy`、`Signature` 和临时 AccessKey 只保存在内存，不写入 `runs/`。
- `runs/ledger.jsonl` 同时记录样图、试衣、姿势/衣柜/多拍等运行和手动版型核对（`kind: "shape"`）：有实际扣费（中转返回的 `cost`）就记实际值，拿不到时记预估；无退款信息的失败调用保守计入。只记账，不设金额上限。
- 本机预览页的 `POST /api/tryon` 与 CLI 共用凭证检查；上传图保存到 `runs/uploads/`，衣柜图保存到 `wardrobe/`，模特原图和生成姿势保存到 `models/`，`runs/request.json` 里同样只保留 `data:image/jpeg;base64,<N bytes>` 摘要，不落 Base64 原文。媒体接口只允许预览目录里的固定资源 ID、衣柜登记过的图片槽位、模特库登记过的姿势和 `runs/` 内的结果文件。自定义模特照片只存本机；棚拍模式的上传原图是私有参考文件，不登记成姿势，也不会通过媒体接口暴露。试衣或生成姿势时会按现有流程以 Base64 内联发给中转，不落第三方存储。
- 衣柜数据只在本机：`wardrobe/items.json` 存品牌型号等字段，`wardrobe/images/<id>/` 存正面、背面和细节图；购买链接只保存不抓取。`wardrobe/`、`runs/`、`.env`、`settings.local.json` 已加入 `.gitignore`。中转 Key 在 `settings.local.json` 里是明文（和 `.env` 一样只存本机）；预览页和接口只返回是否已配置与尾号，不返回完整 Key。`result.*` 和候选图是云端生成图，演示前需人工检查质量和合规性。
- 商品链接解析（已停用，代码保留）只访问淘宝/天猫、京东白名单商品页和白名单图片 CDN（`.alicdn.com` / `.taobaocdn.com` / `.360buyimg.com`），下载前校验所有解析地址必须是公网地址并固定使用校验通过的 IP（防 SSRF 和 DNS 重绑定）；不携带用户 Cookie，不绕过验证码，只返回站内图片地址，不暴露外链和完整来源 URL。临时主图按归属用户隔离、30 分钟过期自动清理，不保存商品页 HTML 或原始外链。
