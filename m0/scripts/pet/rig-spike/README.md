# 桌宠 2.5D 原型（Phase 0 + Phase 1）

验证「固定全身骨架模板 + 每套 OOTD 拆层贴图 + 运行时实时驱动」能不能撑住拟人度，并验证
「多次 AI 生图选片 → 视觉锚点自动拆层 → 表情变体 → 自动套模板」的素材生产链路。
不接正式接口、不写账本、不替换现有桌宠链路。

## 跑起来

在 `m0/` 下起一个静态服务器（页面要 fetch 模板和贴图，直接双击 `file://` 不行）：

```bash
cd m0
python -m http.server 8765 --bind 127.0.0.1
```

浏览器打开 <http://127.0.0.1:8765/scripts/pet/rig-spike/index.html>（默认 `tee-jeans`）。
换皮肤：`?skin=navy-dress` 或 `?skin=ai-dress`；AI 皮肤可直接预览表情：
`?skin=ai-dress&expression=smile`、`?skin=ai-dress&expression=surprised`。

能做的交互：

- 移动鼠标：视线跟随（眼珠 + 头 + 身体轻微转动）；
- 自动随机眨眼、呼吸、重心轻晃；
- 点头顶：挥手一次，播完自动回待机；
- 点身体其他位置：点头反应；
- 拖拽：身体倾斜、手臂/头物理滞后，松手落地回弹；裙装额外有裙摆弹簧滞后；
- 右下按钮：挥手 / 跳跃 / 切换浅深背景 / 复位；带表情包的皮肤多一个「表情」循环切换按钮。

裁切和验收用的 URL 调试参数（正常打开不需要）：

```text
?skin=ai-dress          选皮肤（默认 tee-jeans）
?expression=smile       初始表情（没有该表情时回落到 neutral）
?dark=1                 深色背景
?gaze=0.8,-0.3          固定视线方向
?blink=1                固定闭眼
?action=waving&clipAt=700  固定动作和动作时间，方便截图对比
?tilt=-10&root=36,-24   固定拖拽姿态
```

## Phase 1：多次 AI 生图 → 自动拆层/表情 → 自动套模板

### 生成（生图 + 视觉打分/锚点 + 表情变体）

Key 放在 `m0/settings.local.json`（`.env` 里仍为空），脚本走与 `src/cli.ts` 相同的
`RelaySettingsStore` + `applyRelaySettings` 加载逻辑，只打印 Key 是否存在、模型和协议，绝不打印 Key。
在 `m0/` 下运行：

```bash
npx tsx scripts/pet/rig-spike/phase1_generate.ts --candidates 3 --expressions smile,surprised
```

默认参考图 `runs/web-kp0ewj-20261226T183928-152/result.png`，可用 `--source` 覆盖；
`--budget` 或 `PET_PHASE1_BUDGET_CNY` 控制预估费用上限（默认 ¥5）。
支持 `--protocol media|openai-images`；本次中转的 `openai-images` 异步端点 `/v1/images/edits/async`
返回 404，脚本在内存里自动回退到 `media` 协议重试一次并把回退记录写入 summary 的 `protocolFallbacks`，
不会修改 `settings.local.json`。

本次运行 `phase1/run-20261228T093901-549/`（`phase1/latest.json` 指向它）：

| 项目 | 结果 |
| --- | --- |
| 生图次数 | 5 次（3 张候选 + 2 张表情），全部成功，实际生图耗时合计 174.5s，整轮含视觉 253.0s |
| 生图费用 | 模型 `tt-image-2.6`，预估 ¥0.05/次共 ¥0.25；实际接口返回合计 **¥0.1217** |
| 视觉调用 | 模型 `TT-6.3-astra`，4 次（3 候选打分 + 1 几何锚点），预估 ¥0.20；接口未返回实际费用 |
| 候选打分 | #1 49/50 入选（仅「手指细节略模糊」扣 1 分）；#2 49/50（手指弯曲不自然）；#3 48/50（指尖贴近裙面、手指弯曲生硬） |
| 几何锚点 | `dress` 连衣裙 1 份，`_fallbacks: []`，无兜底字段 |
| 表情变体 | `smile`、`surprised` 均生成成功并通过像素差对齐检查（shift `[0,0]`，脸外平均差 4.12/3.88，脸内平均差 16.46/15.60） |
| 协议回退 | 1 次：`candidate-1` 先按配置 `openai-images` 调 `/v1/images/edits/async` 404，回退 `media` 后成功 |

产物：`phase1/run-*/candidates/candidate-*/result.png`、`selected/rig-plate.png`、`selected/geometry.json`、
`expressions/*/result.png`、`vision/scores.json`、脱敏的 `request.json`/`response.json`、`summary.json`。

### 自动拆层与表情对齐

```bash
python scripts/pet/rig-spike/auto_fit.py
```

读取 `phase1/latest.json` 的运行目录（也可 `--run <目录>`，皮肤默认 `ai-dress`，可 `--skin`/`--name`），
复用 `build_assets.py` 的 GrabCut/边缘外扩/裙摆重建/裙下补腿等公共函数；不再写任何按图手工多边形：

- 人物 alpha：长边缩到 1536 后一次 GrabCut + 轮廓细化；额外清理 GrabCut 误并进前景的手臂—躯干缝隙背景
  （与外部连通、接近逐行背景色且低彩度的像素，清后再向外扩 2px 去抗锯齿浅边）。
- 部件遮罩：全部由视觉归一化锚点 + alpha 推导——头/发按 `headBox`/`faceBox`/`neck` 收口；双臂按
  肩→肘→腕→手折线走廊与躯干边界求交，肘部拆上下臂；裙装在 `waist`→`hem` 区间按 alpha + 布色重建逐行
  轮廓、鲁棒二次拟合、62% 处拆裙身/下摆，并按 `legsBox` 取小腿压暗上拉填裙下。
- 眼睛：视觉中心为粗定位，局部窗口内用比周围皮肤更暗的像素做质心修正，椭圆眼层 + 头部眼睛区 inpaint。
- 表情：用脸框外扩区外的像素差检查表情图是否改动了身体/未对齐（可选小位移对齐）；通过后用同一套头部/
  眼睛遮罩和同一变换生成 `expr/head_*`、`expr/eye_l_*`、`expr/eye_r_*`。

本次自动拆层结果（`phase1/run-20261228T093901-549/auto_fit_report.json`）：

| 项目 | 结果 |
| --- | --- |
| 皮肤 | `ai-dress`（AI 藏青连衣裙），自动写入 `assets/ai-dress/` 并合并进 `assets/skins.json` |
| 部件 | 10 张默认贴图 + 6 张表情贴图；部件面积 head 42192 / arm_l 27737 / arm_r 26780 / skirt 175935 |
| 自动识别 | 裙装 seam 画布 `[240.7, 376.3]`，主布色 RGB `[28,35,61]`；眼睛修正后画布中心 `[229.6,89.5]`、`[252.7,89.5]` |
| 表情 | `smile`、`surprised` 均通过并写入 `rig.json` 的 `expressions`；无拒绝项 |
| 人工修边 | `manual_touchups: []`（0 次）；无按图多边形/锚点手改。开发中做过 2 次通用算法修正：眼睛最小半径（视觉返回的半径偏小）+ 手臂缝隙背景清理 |
| 耗时 | 自动拆层本机约半分钟；过程中生成 `debug/auto_fit_overlay_ai-dress.png` 和 `debug/parts_preview_ai-dress.png` |

### Phase 1 验收记录

| 门槛 | 结果 | 说明 |
| --- | --- | --- |
| 多次生图选片链路跑通 | 通过 | 3 张候选全部生成并自动打分，入选 #1（49/50）；每张请求/响应/费用落盘 |
| 表情素材跑通并切换显示 | 通过 | 2 个表情通过像素差对齐检查，原型里可切 `smile`/`surprised`，非法表情回落 `neutral`；深/浅背景下均无漂移 |
| 自动套模板（无按图多边形） | 通过 | `ai-dress` 自动产出并加载，裙身/下摆/双臂/头/眼睛完整；挥手手臂无大块残留，拖拽裙摆弹簧有效 |
| 原两套皮肤无回归 | 通过 | `build_assets.py` 重建后 `skins.json` 仍保留 `ai-dress`；三套皮肤冒烟共 66 项全过，headless Chrome 约 75fps |
| 记录齐全 | 通过 | 生图 5 次 / 视觉 4 次 / 耗时 / 预估与实际费用 / 人工修边 0 均写入 `summary.json`、`auto_fit_report.json` 与本 README |

已知 Phase 1 限制：

- 自动拆层的手臂走廊来自锚点估算，手臂与裙面贴合较紧时仍会有很细的背景缝隙；挥手时肩部与躯干交界处
  仍能看出层叠顺序的硬边，后续需要遮挡补全或按姿态生成手臂贴图。
- 缝隙清理和布色阈值对浅色/白色上衣没有逐套验证；本次只验证了深色连衣裙。
- 表情只替换头部与双眼贴图，没有眉毛/嘴型独立骨骼；`surprised`/`smile` 依赖表情图本身与原图严格对齐（本次 shift 为 0）。
- 自动拆层脚本 `auto_fit.py` 目前仍是单文件，后续可按几何/遮罩/表情对齐拆分。

## Phase 0：现有 OOTD 样片手工拆层

素材来自仓库里已有的两套 OOTD 成片（0 次 AI 生图）：白 T 牛仔裤
`runs/web-j73g5w-20261226T184051-559/result.png` 和藏青连衣裙
`runs/web-kp0ewj-20261226T183928-152/result.png`。部件边界是写死在脚本里的手工多边形；
透明只做一次 GrabCut：

```bash
cd m0
python scripts/pet/rig-spike/build_assets.py
```

产出在 `scripts/pet/rig-spike/assets/`：

- `skins.json`：皮肤清单（默认皮肤 + 三套皮肤入口；按 id 合并，重建 Phase 0 两套不会抹掉 `ai-dress`）；
- `tee-jeans/`：`body/head/左右上臂/左右前臂/左右眼` 8 张 480×640 PNG + `rig.json`；
- `navy-dress/`：同样 8 张 + `skirt.png` 裙身层 + `skirt_hem.png` 下摆层 + `rig.json`（共 10 张）；
- `ai-dress/`：Phase 1 自动拆层产出的 10 张默认贴图 + `expr/` 6 张表情贴图 + 带 `face`/`expressions` 的 `rig.json`。

透明只有一次 GrabCut，之后对轮廓带做 trimap 二次细化、轻微内收，再把内侧纯前景颜色向外扩，
用来压掉深色桌面上的灰白描边；头部底下的 body 补全也改用头发深色做底，避免头部贴图半透明边缘透灰。
裙装素材做了额外处理：裙摆层按深色裙布逐行重建轮廓（去掉搭在裙面的手形凸起、补掉手洞），
再从裙腰下 62% 处拆成裙身 + 下摆两段（下摆段保留少量重叠）做次级摆动；
原裙摆区域在 body 层补成深色裙里 + 下段压暗拉伸的小腿，避免裙摆摆开时露透明洞或露出静止原裙摆。
模板本身在 `m0/scripts/pet/rig-spike/pet-rig-template/template.json`（骨架、部件层级、面部参数、物理链、动作曲线）；
`skirt`、`skirt_hem` 骨骼/部件/物理链都是可选扩展，没有裙摆贴图的皮肤会自动跳过。

## 冒烟测试

先起上面的静态服务器，再跑（需要本机 Chrome；可用 `CHROME` / `PET_URL` / `PET_SKINS` / `CDP_PORT` 覆盖）：

```bash
cd m0
node scripts/pet/rig-spike/smoke_test.mjs
```

默认依次跑 `tee-jeans`、`navy-dress`、`ai-dress`（也可 `PET_SKINS=ai-dress` 只跑一套）。
覆盖：加载与皮肤切换、裙摆/下摆部件存在性、可用表情列表、视线跟随、挥手并自动回待机、拖拽倾斜/手臂滞后/
松手回正、点头顶挥手、点身体反应、眨眼、表情切换与非法表情回落、帧率；裙装额外检查拖拽时裙身和下摆弹簧
明显偏离 0、松手后回落，裤装检查不驱动裙摆。当前 19 项裤装 + 22 项裙装 + 25 项 AI 裙装共 66 项全部通过；
headless Chrome（GPU 开启）里约 75fps。

## Phase 0 验收记录

| 门槛 | 结果 | 说明 |
| --- | --- | --- |
| 一眼认出是这套 OOTD | 通过 | 白 T + 牛仔裤、藏青连衣裙 + 白鞋两套都能一眼认出；连衣裙换装后裙型、花纹、鞋都完整 |
| 关节转动/拖拽不露洞、不撕裂 | 基本通过 | 两套挥手/拖拽均无透明洞、无静止原裙摆重影；连衣裙拆成裙身+下摆两段，拖拽时裙身和大下摆有先后滞后，摆开露出深色裙里+下段腿；右臂袖口仍有轻微白缝 |
| 视线/眨眼/拖拽有活人感 | 部分通过 | 眼珠/头/身体跟随、随机眨眼、拖拽手臂/裙身/下摆滞后、落地回弹都生效；眼神幅度较克制 |
| 模板吃下裙装和上衣+裤装 | 通过 | 同一份 `template.json`，裙装多两根可选 `skirt`/`skirt_hem` 骨/部件/弹簧；裤装皮肤不驱动裙摆，原有用例无回归 |
| 深色背景边缘不发灰 | 基本通过 | 轮廓带 trimap 细化 + 内收 + 边缘颜色外扩，头部底图用头发深色补全；头发/肩膀/腿/鞋的灰白描边明显减轻，只剩很细的柔边 |
| 素材生产时间可接受 | 通过（Phase 1 补验） | Phase 0 手工拆层 0 次生图；Phase 1 已实测多次 AI 生图 + 自动拆层链路，见上 |

## 文件

- `phase1_generate.ts`（+ `phase1_utils.ts` / `phase1_geometry.ts` / `phase1_prompts.ts`）：Phase 1 生图/选片/几何锚点/表情编排、预算与费用记录。
- `auto_fit.py`：Phase 1 自动拆层、眼睛修正、表情对齐与 `ai-dress` 资产输出。
- `build_assets.py`：Phase 0 两套样图 → 拆层 PNG + 各自 `rig.json` + 合并 `skins.json`（GrabCut + 手工多边形 + 预乘 alpha 缩放）。
- `assets/skins.json`、`assets/<skin>/rig.json`：皮肤清单、关节/面部参数、贴图与表情清单；引用固定模板。
- `phase1/`：每次生成的候选、选中底图、几何锚点、表情、脱敏请求/响应、`summary.json`、`latest.json`。
- `rig-render.js`：Canvas 渲染、世界变换、每皮肤面部参数、表情贴图加载与切换、URL 调试参数。
- `index.html` / `style.css` / `app.js`：无依赖的 Canvas 2D 原型（多皮肤加载、骨骼变换、表情参数、弹簧物理、动作混合；`app.js` 只留接线）。
- `smoke_test.mjs`：CDP 驱动的真浏览器交互测试（三套皮肤）。
- `debug/`：坐标参考图、自动拆层 overlay/部件预览、深色背景与冒烟测试截图，可删除。