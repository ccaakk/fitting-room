# 桌宠来源分页与搜索 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 桌宠候选图接口支持服务端搜索与分页，桌宠 Tab 改为搜索框 + 每页 20 张「加载更多」。

**Architecture:** `GET /api/pet/sources` 在现有全量合并结果上增加 `q`、`limit`、`offset`，返回 `{ sources, total, hasMore, offset }`；前端只维护已加载列表，搜索/刷新从第一页重新加载，「加载更多」追加下一页。

**Tech Stack:** Node.js + TypeScript（`m0/src/web.ts`）、原生前端 JS（`m0/web/app.js`）、`node:test`。

**Spec:** 本次对话中用户确认的方案（搜索范围：模特名、标题、来源标签；每页 20；防抖；保留选中项）。

## Global Constraints

- 来源仍包含全部成功的历史结果与全部已完成的一套多拍造型图。
- 搜索和分页都在服务端完成，不改变生成接口 `POST /api/pet/skins`。
- 默认每页 20 条，`limit` 最大 100，`q` 最长 100 字符。
- `/api/pet/sources` 仅 Cookie/本地路由可用，Bearer 访问仍 404。

## Review Focus

- 搜索与分页组合：`q` 过滤后再计算 `total/hasMore/offset`，不能先分页再搜索。
- `offset` 超出总数或非法值：返回空 `sources`、`hasMore=false`，不报 500。
- 快速连续输入搜索词：旧请求晚返回不能覆盖新结果（前端请求序号保护）。
- 已选中的图片：搜索变化后仍在结果里则保留选中，不在则清空；加载更多不影响选中。
- 历史结果与一套多拍同名/同词命中：搜索同时覆盖两类来源（模特名、标题、标签、案例）。

---

### Task 1: 服务端分页与搜索

**Files:**
- Modify: `m0/src/web.ts`（`petSourcesPayload`、`/api/pet/sources` 路由）
- Test: `m0/tests/pet-web.test.ts`

**Interfaces:**
- Produces:
  - `parsePetSourcesQuery(url: URL): { q: string; limit: number; offset: number }`
  - `petSourcesPage(deps: ServerDeps, query: { q: string; limit: number; offset: number }): { sources: Record<string, unknown>[]; total: number; hasMore: boolean; offset: number }`
  - `GET /api/pet/sources` 响应 `{ sources, total, hasMore, offset }`

- [ ] **Step 1: 写失败测试**

在 `tests/pet-web.test.ts` 追加/调整：
- 65 条历史结果测试改为 `limit=20` 翻页收集（offset 0/20/40/60），断言每页 `total=65`、前三页 `hasMore=true`、最后一页 `hasMore=false` 且并集 65 条。
- 搜索测试：历史结果设 `personName: 'Alice'`，一套多拍 shot 标题命中 `q=拍摄方案 1`；断言 `q=alice` 只含该历史结果，`q=拍摄方案 1` 只含 `shot-1`，`q=不存在` 返回空且 `total=0`；`q` 与 `offset/limit` 组合正确。
- 非法 `limit/offset`（如 `offset=-1`、`limit=999`）被安全钳制/默认，不 500。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd m0 && npx tsx --test tests/pet-web.test.ts`
Expected: 分页/搜索断言失败（当前返回全量且无 `total`）。

- [ ] **Step 3: 实现**

- 把 `petSourcesPayload` 拆成内部全量列表（保留 `personName`、`slotLabel`、历史记录的 `caseId/personId` 等可搜索字段）+ `petSourcesPage`。
- 按 `q` 对合并字段做小写 includes 过滤；过滤后排序、截取 `offset..offset+limit`；计算 `total` 与 `hasMore`。
- 路由读取 `url.searchParams`：`q` trim + 截断 100；`limit` 默认 20、范围 1..100；`offset` 默认 0、非负整数。
- 返回 `{ sources, total, hasMore, offset }`。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd m0 && npx tsx --test tests/pet-web.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add m0/src/web.ts m0/tests/pet-web.test.ts
git commit -m "桌宠来源接口支持搜索与分页"
```

---

### Task 2: 桌宠 Tab 搜索框与加载更多

**Files:**
- Modify: `m0/web/app.js`、`m0/web/index.html`、`m0/web/style.css`
- Test: `m0/tests/pet-web.test.ts`（可补充响应契约断言；前端行为以语法检查 + 手工验证）

**Interfaces:**
- Consumes: Task 1 的 `GET /api/pet/sources?q=&limit=&offset=` 响应 `{ sources, total, hasMore, offset }`。
- Produces: `loadPetShots({ append?: boolean } = {})`；搜索框 `#pet-sources-search`；加载更多按钮 `#pet-shots-more`。

- [ ] **Step 1: 更新页面结构**

`web/index.html` 在候选图网格上方加搜索输入框（placeholder「搜索模特名或标题」），网格下方加「加载更多」按钮与数量提示；`style.css` 补搜索栏样式。

- [ ] **Step 2: 更新前端加载逻辑**

- `petState` 增加 `sourcesQuery`、`sourcesOffset`、`sourcesTotal`、`sourcesHasMore`、`sourcesLoading`、`sourcesSeq`。
- `loadPetShots({ append })` 请求 `/api/pet/sources?q=...&limit=20&offset=...`；append 时追加并更新 offset，否则替换并从 offset=0 开始；按 `sourcesSeq` 丢弃过期响应。
- 输入框 250ms 防抖触发非 append 重载；刷新按钮保留当前搜索词重载第一页。
- 选中项按 `key` 保留：新结果（非 append）不含已选项时清空；append 不清空。
- 网格空状态区分「没有匹配的图片」和「还没有可用的图片」；更新按钮显隐/禁用。

- [ ] **Step 3: 验证**

Run: `cd m0 && node --check web/app.js && npm run typecheck && npx tsx --test tests/pet-web.test.ts`
Expected: 语法/类型/接口测试全部通过。

- [ ] **Step 4: 手工验证**

`npm run preview`：桌宠 Tab 输入关键词能过滤历史结果与一套多拍；清空恢复；加载更多追加；选中图片后翻页/搜索状态符合预期；生成仍能提交。

- [ ] **Step 5: Commit**

```bash
git add m0/web/app.js m0/web/index.html m0/web/style.css
git commit -m "桌宠 Tab 支持搜索与加载更多"
```