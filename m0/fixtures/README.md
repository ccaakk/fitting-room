# M0 样图说明

默认**不需要你自备图片**：运行 `npm run m0 -- gen-samples`，通过外部中转生成候选，再检查并入库。手动放图仍然支持。

## 方式一：生成样图（推荐）

```bash
npm run m0 -- gen-samples                     # 看单元、张数和预估费用
npm run m0 -- gen-samples top-tee --execute   # 先验证一张
npm run m0 -- gen-samples --execute           # 生成剩余候选
```

- 候选保存在 `fixtures/_generated/<unitId>/candidate-<n>.jpg`，附带同名 JSON，记录模型和提示词。
- 检查合格后执行 `npm run m0 -- promote-sample <unitId> <candidateIndex>`，复制到正式路径并写入 `fixtures/_generated/selection.json`。
- 已满足候选数量的单元会自动跳过；加 `--force` 才会追加新候选，不会覆盖旧候选。
- 提示词、尺寸和检查项在 `src/sample-prompts.ts`；模型由 `SAMPLE_GEN_MODEL` 或 `--model` 决定。

## 方式二：手动放图

把以下 6 个文件放到对应路径，也可以把 `assets.json` 里的 `file` 换成公网 `url`。公网 URL 必须能被阿里云访问且不能过期，M0 建议用本地文件 + OSS 签名 URL。

```text
fixtures/models/male-front.jpg
fixtures/models/female-front.jpg
fixtures/garments/top-tee.jpg
fixtures/garments/bottom-jeans.jpg
fixtures/garments/dress.jpg
fixtures/garments/outfit-top-bottom-shoes.jpg
```

## 正式样图要求

### 人物图

- 各 1 张，明确成年人，有明确使用授权或合成人物；不要用明星、公众人物或未成年人。
- 全身正面站立，单人、双手双脚完整，无遮挡，背景干净，光线均匀。
- 1024 × 1536（2:3），JPG 或 PNG，5 MB 以内，边长不超过 2049。
- 这张图是后续固定模特的候选取材，尽量不要用自拍、半身照、多人合影或夸张姿势。

### 内置模特的备用姿势

用 `npm run m0 -- gen-poses --model female --execute`（或 `male`）从现有正面图生成候选，默认输出到 `fixtures/_generated/model-poses/<modelId>/<presetId>/`。人工检查后，把选中的图复制到 `fixtures/models/`，再登记到 `fixtures/models/poses.json`（格式见根目录 README）。命令行补图沿用原图模式提示词：要求与人物图一致，单人、头脚完整、2:3、JPG，并且看起来是同一个人、同一套衣服和同一个背景，只是站姿不同。未登记的候选不会出现在预览页。页面里勾选“生成棚拍套图”导入的自定义模特则相反：始终从上传原图重新生成白底、统一基础装的 6 张棚拍姿势，不保留原服装和背景，也不展示上传原图。

### 单件衣服图

- `top-tee.jpg`：单件上装；`bottom-jeans.jpg`：单件下装；`dress.jpg`：单件连衣裙。
- 平铺或挂拍、正面、整件完整可见，背景干净偏白，少留白；不要有人穿在身上，不要有其他衣物、包、鞋、文字、水印或价格牌。
- 1024 × 1024，JPG 或 PNG，5 MB 以内。

### 整套图

- `outfit-top-bottom-shoes.jpg`：一件上装、一条下装、一双鞋分开摆在同一张图里，互不遮挡，全部完整可见。
- 用来测试 Aidge 的“一张图多件”能力，`ClothType` 会传 `tops,bottoms,shoes`。
- 1024 × 1024、纯白或干净背景、无人物和文字。

## 放好后检查

```bash
npm run m0 -- doctor
npm run m0 -- plan
```

预期看到 7 个试衣用例全部“就绪”；试衣预估合计 ¥3.20。任何“缺少文件”或“未就绪”都会阻止真实试衣调用。
