# 试衣间网页端 · Docker 部署手册

把多用户托管版部署到一台 Linux 服务器上：`app` 容器跑 Node 服务（只监听容器内 `8787`，不映射公网），`caddy` 容器负责 80/443 和自动 HTTPS，数据存在 Docker 命名卷 `fitting-data` 里（SQLite `fr.sqlite` + 按用户分的图片目录）。

下面所有命令都在服务器的 `m0/` 目录里执行。示例路径按 `/opt/fitting-room/m0` 写，放别处就替换。

## 0. 准备

- Linux 服务器，装了 Docker Engine 和 `docker compose` 插件（`docker compose version` 能打印版本）。宿主机**不需要**装 Node。
- 一个域名，DNS 的 A 记录指向服务器公网 IP；防火墙 / 安全组放行 **80 和 443**（申请证书和 HTTPS 都要用）。服务器在中国大陆云上时域名还必须已 **ICP 备案**（在云厂商备案控制台办理，不是在域名注册商处；香港/境外服务器不需要），否则 80/443 会被云厂商阻断——腾讯云对未备案域名的 HTTPS 直接重置连接，换端口同样阻断。
- 代码放到服务器，二选一：
  - **git**（二选一分支）：
    ```bash
    sudo mkdir -p /opt/fitting-room && sudo chown "$USER" /opt/fitting-room
    git clone <你的仓库地址> /opt/fitting-room
    cd /opt/fitting-room && git checkout feat/web-multiuser   # 已合并到 main 的话用 main
    cd m0
    ```
  - **打包上传**（本地开发机执行，不带 `.env`、数据和 `node_modules`）：
    ```bash
    # 本地 m0 目录下：
    git archive --format=tar.gz -o /tmp/fitting-m0.tar.gz HEAD
    scp /tmp/fitting-m0.tar.gz user@服务器:/tmp/
    # 服务器上：
    sudo mkdir -p /opt/fitting-room/m0 && sudo chown -R "$USER" /opt/fitting-room
    tar -xzf /tmp/fitting-m0.tar.gz -C /opt/fitting-room/m0
    cd /opt/fitting-room/m0
    ```

> 服务器上**不要**放 `m0/.env`。托管服务的配置统一走 `deploy/fitting.env`；`src/config.ts` 会自动加载 `m0/.env`（如果存在），两处混着放容易配错，而且开发机的旧 Key 不应带到服务器。

## 1. 配置

```bash
cp deploy/fitting.env.example deploy/fitting.env
chmod 600 deploy/fitting.env
```

编辑 `deploy/fitting.env`：

- `APP_ORIGIN=https://你的域名`（https，不带路径；必须和浏览器访问的地址完全一致，否则非 GET 请求会返回 403）
- `RELAY_API_KEY=新的中转 Key`（**换新 Key**，不要用开发机上曾经明文落盘的旧 Key）
- 其余 `RELAY_*` 按需保留或修改

仓库里只提交模板 `deploy/Caddyfile.compose.example`，实际使用的 `deploy/Caddyfile.compose` 已在 `.gitignore` 里（各部署自己的站点地址不进仓库）：

```bash
cp deploy/Caddyfile.compose.example deploy/Caddyfile.compose
```

`deploy/Caddyfile.compose` 的站点地址要和 `APP_ORIGIN` 一致：模板里是未备案过渡用的 IP + HTTPS 配置（见下）；用域名时把站点地址、`default_sni` 换成你的域名并删掉 `tls` 块：

```bash
nano deploy/Caddyfile.compose
```

`DATA_DIR`、`PORT`、`HOST=0.0.0.0`、`COOKIE_SECURE=1`、`TRUST_PROXY=1` 已经写在 `docker-compose.yml` 里，不用在 `fitting.env` 重复。

### 未备案期间：临时改用 IP + HTTPS

腾讯云对未备案域名按 Host / SNI 匹配阻断（80 跳阻断页、443 直接 RST），但裸 IP 流量不拦，所以备案下来之前可以先用服务器公网 IP 提供 HTTPS。模板 `deploy/Caddyfile.compose.example` 就是这套 IP 配置（站点地址和全局 `default_sni` 写的是占位符 `<服务器公网IP>`、`tls` 里 `profile shortlived`），复制成 `deploy/Caddyfile.compose` 后把两处 `<服务器公网IP>` 改成自己的公网 IP：

- 要求 Caddy **≥ 2.10**（`docker-compose.yml` 已钉 `caddy:2.10`，首次升级先 `docker compose pull caddy`）；Let's Encrypt 的 IP 证书只能走 HTTP-01，80 端口必须公网可达。
- IP 证书免费、约 6 天有效，Caddy 在剩约 48 小时时自动续期，不需要手动操作，也不要手动删证书目录。
- 不要改成只开 80 的纯 HTTP：浏览器（尤其手机）会把裸 IP 地址自动升级成 `https://`，443 没开就报「连接被拒绝」。
- `deploy/fitting.env` 里 `APP_ORIGIN` 同步改成 `https://<服务器公网 IP>`，`COOKIE_SECURE=1` 不变。
- 改完 `docker compose up -d --force-recreate caddy app`（Caddyfile 是 bind mount，`up -d` 不会重建 caddy）。
- 服务器 IP 换了要同步改 `Caddyfile.compose` 的站点地址和 `default_sni`、以及 `APP_ORIGIN`。

ICP 备案通过后切回域名：`Caddyfile.compose` 站点地址和 `default_sni` 换回 `fitexample.top` 并删掉 `tls` 块，`APP_ORIGIN` 改回 `https://fitexample.top`，再 `docker compose up -d --force-recreate caddy app`。

## 2. 构建并启动

```bash
docker compose build
docker compose up -d
docker compose ps
```

- `app`、`matte` 状态应在约 30 秒内变成 `healthy`（镜像自带健康检查，分别打 `/healthz`）。`matte` 是内部抠图服务：构建镜像时会装 `rembg[cpu]` 并把 `u2net_human_seg` 模型下载进镜像 / `matte-models` 卷（首次构建较慢，约多几分钟），运行期不再联网；只在 compose 内部网络暴露 `8790`，不发布到宿主机。构建默认用清华 PyPI 镜像（`--build-arg PIP_INDEX_URL=https://pypi.org/simple` 可改回官方源），模型下载先试 GitHub 发布地址、失败自动回退 `hf-mirror.com` 并校验官方 MD5。
- `caddy` 会立即开始申请 HTTPS 证书（仓库默认是未备案 IP 的 IP 证书；用域名配置时申请域名证书）。
- 看日志确认启动信息（不打印 Key 明文）：

  ```bash
  docker compose logs app
  ```

  正常会看到「试衣间网页端已启动：http://0.0.0.0:8787」「中转 Key：已配置」「提示：正在监听 0.0.0.0（非回环）…」；如果看到「PORT / HOST / APP_ORIGIN / COOKIE_SECURE / TRUST_PROXY」相关的报错，按第 9 节处理。

## 3. 创建管理员

```bash
docker compose run --rm app node node_modules/tsx/dist/cli.mjs scripts/create-admin.ts admin
```

会打印一行「一次性初始密码」，只显示这一次，记下来。首次登录会强制修改密码。

> 必须用 `docker compose run`（它继承 `DATA_DIR=/data` 和 `fitting-data` 卷）。不要用 `docker run` 另起容器，那样数据库写不到服务用的卷里。

## 4. （可选）导入本机旧数据

想把本机 `m0/models/`、`m0/wardrobe/`、`m0/runs/` 里的模特、衣柜和账本记录归到 `admin` 名下：

1. 从开发机把三个目录传上去（不要传 `.env`、`settings.local.json`、`node_modules`）：
   ```bash
   rsync -av --exclude '_generated' m0/models m0/wardrobe m0/runs user@服务器:/opt/fitting-room/m0/legacy/
   ```
2. 服务器上让容器里的 `node` 用户可读，然后导入（可重复执行，已存在的跳过）：
   ```bash
   chmod -R a+rX legacy
   docker compose run --rm -v "$PWD/legacy:/legacy:ro" app \
     node node_modules/tsx/dist/cli.mjs scripts/import-legacy.ts admin --legacy-dir /legacy
   ```

## 5. 验证

```bash
curl -s https://你的域名/healthz
# → {"ok":true}

curl -sI https://你的域名/ | grep -iE 'HTTP/|x-content-type-options|content-security-policy'
# → 200，带 nosniff 和 frame-ancestors 'none'

curl -s -o /dev/null -w '%{http_code}\n' --max-time 3 http://服务器公网IP:8787/healthz
# → 000（连接失败/超时）：8787 没有被映射到公网，这是预期结果
```

浏览器打开 `https://你的域名`（未备案 IP + HTTPS 过渡期换成 `https://<服务器公网 IP>`）：

1. 用 `admin` + 一次性初始密码登录 → 被要求设置新密码 → 保存后进入主页面。
2. 右上角「用户管理」建一个普通账号，记下生成的临时密码；换个浏览器（或无痕窗口）用它登录并改密。
3. 用管理员账号点右上角「模型设置」，填写中转地址和 API Key，从下拉选择管理员全局默认模型并选择「接口协议」（tt-image 选「中转媒体接口」，`banana-3` 等 banana 系列选「Gemini generateContent 接口」，SSSAiCode 等网关的 gpt-image 系列选「OpenAI Images 异步接口」，必安等标准同步网关选「OpenAI Images 同步接口」；可在弹窗里维护“AI 模型列表（全站可选）”，每条模型带自己的协议，默认 `tt-image-2.5`（媒体）、`tt-image-3`（媒体）、`banana-3`（Gemini），可点协议标签循环切换、增删或恢复默认；不上网页改的话继续用 `deploy/fitting.env` 的 `RELAY_*` 作为默认），保存后所有账号共享生效；普通账号看不到「模型设置」，但页面顶部会出现「AI 模型」下拉框，可按账号选择自己使用的模型（换浏览器/重新登录仍记住，选「跟随管理员默认」可清除；管理员移除该模型后会自动回退全局默认）。分别用 admin 与普通账号导入一个模特 / 衣柜条目，选内置模特试衣，确认结果图正常显示；普通账号切换模型后刷新页面确认选择保留；管理员还可在「生图记录」里按用户名/任务 ID/模型/错误搜索所有用户的试衣与姿势记录，并预览、下载结果图。
4. 浏览器开发者工具里看 `fr_session` Cookie 带 `Secure`、`HttpOnly`。

### 桌宠皮肤与内部抠图服务（可选）

网页「桌宠」Tab 已切换为 **8×9 动作图集帧动画**（对齐 OpenAI Codex hatch-pet / DeepSeek dsh-pet 规格）：从该用户全部可用的历史结果（试衣结果图）和已完成的一套多拍造型图中选一张 → 先生成 1 张纯绿色键底图（`#00B140`，正面全身站姿），再逐行生成 8 个动作行（`idle, running-right, waving, jumping, failed, waiting, running, review`，每行 4×2 共 8 格；`running-left` 由 `running-right` 逐帧水平镜像派生）→ 每格色键去背（检测失败回退内部 `matte` 服务）并逐格质检（空帧、触格裁切、多连通域/重影、人物过小）→ 合成 `spritesheet.webp`（1536×1872，单格 192×208）+ `atlas.json`，同时输出兼容 momoyu 的 72 张 480×640 PNG + `pet.json` → 打包到 `DATA_DIR/users/<uid>/pets/<skinId>/` + `bundle.zip` 并登记账本。

- **同步生成与失败重试**：`POST /api/pet/skins` 同步等待整个图集生成完成后才返回（成功直接是 `succeeded`，失败返回 `failed` 皮肤与 `error`/`failedActions`/`retryable`），网页端按钮保持「生成中…」并提示约 5–10 分钟，不再依赖轮询（刷新页面时若任务仍在跑会继续轮询恢复）。生成中的皮肤禁止删除/重试（409）。失败时底图与已完成动作行的抠图帧保留在 `DATA_DIR/users/<uid>/pets/<skinId>/work/`，可在卡片点「重试失败动作」调用 `POST /api/pet/skins/<skinId>/retry` 只补跑缺失底图/动作行（复用已完成行与上次失败原因），成功写入成品后自动清理 `work/`。同步接口需要反代放宽超时，`deploy/Caddyfile.compose` 已配置 `transport http` 的 15 分钟读/写/响应头超时；更新 Caddyfile 后要 `docker compose up -d --force-recreate caddy` 生效。
- **费用与调用次数**：典型 12 次生图（底图 1 + 7 个普通动作行 + 跑步右向 4 张单帧）+ 视觉复核 1 次（仅配置 `RELAY_VISION_MODEL` 时，不算生图）；底图失败自动重试 1 次，单行质检失败只重试该行（每行最多 1 次），最坏 24 次生图。失败后点重试只按缺失的底图/动作行重新预留和累计费用。预估按 12 次生图 + 1 次视觉费用展示，实际按每次调用 usage 累加。
- **视觉复核（可选）**：生成后拼 `qa/contact-sheet.png` 调视觉模型检查身份漂移/多肢/方向/裁切；不通过只重生成被点名的动作行并再复核一次。未配置 `RELAY_VISION_MODEL` 时自动跳过并记录在 `qa/report.json`。
- **旧 2.5D 骨骼生成已停用**：`POST /api/pet/skins` 传 `render: "rig"` 会返回 400「2.5D 骨骼生成已停用，请使用动作图集」；线上旧 `rigfit` 部署不再是生成链路依赖，可下线。历史上已生成的旧 rig 皮肤记录仍可列出/删除（标记「2.5D 骨骼（旧）」），但不再提供网页端骨骼预览。
- **排查目录**：每次生成在 `runs/<runId>/` 下落盘 `base/result.png`、`<action>/result.png`、`result.png`（合成图集）、`spritesheet.webp`、`atlas-summary.json`、`qa/report.json`、`summary.json`，可按动作行直接定位哪一帧/哪一行被质检拒绝；失败后可重试的皮肤额外保留 `pets/<skinId>/work/`（`base.png`、`rows/<action>/0..7.png`、`failed.json`），成品成功后自动删除。

验证：

```bash
# matte 只在内部网络：宿主机直连应失败（预期）
curl -s -o /dev/null -w '%{http_code}
' --max-time 3 http://服务器公网IP:8790/healthz
# → 000；容器内健康检查正常：docker compose ps 里 matte 为 healthy
docker compose logs matte | tail -5
# → [matte] model ready / listening on 0.0.0.0:8790

# 没带个人令牌访问桌宠接口应被拒绝（401）
curl -s -o /dev/null -w '%{http_code}
' https://你的域名/api/pet/skins
# → 401
```

浏览器登录后在「桌宠」Tab：

1. 「接入信息」里生成个人令牌（明文只显示一次，站内只保存 SHA-256 哈希；撤销后立即 401）。
2. 「生成桌宠动作图集」选一张历史结果或一套多拍造型图 → 生成：请求同步等待典型 12 次生图 + 1 次视觉复核（约 5–10 分钟，逐行生成、色键抠图质检、打包）；成功后卡片出现「动作图集（8×9）」，网页按轨道表切帧播放 9 个动作（待机/向右跑/向左跑/挥手/跳跃/沮丧/等待/忙碌/张望），`spritesheet.webp` 加载失败时回退 `idle_0.png`。若某行动作最终失败，卡片列出缺失动作并提供「重试失败动作」，只补跑缺失部分；确认反代/浏览器等待超过 5 分钟不中断（见 `Caddyfile.compose` 超时配置）。
3. 「下载 zip」可拿到 `bundle.zip`（含 `pet.json`、72 帧 PNG、`mini.png`、`atlas.json`、`spritesheet.webp`）；桌宠端（momoyu 设置 →「试衣间桌宠（可选）」）填服务器地址 + 个人令牌 →「测试连接」→「刷新皮肤列表」→「下载并换装」。列表里的成品皮肤带 `previewUrl`（需带同一 Bearer 令牌读取，返回待机首帧全身图），momoyu 可用它在换装前展示缩略图。`GET /api/pet/skins` 默认每页 10 条（`limit` 最大 100，配 `offset`），响应带 `total` / `hasMore` / `offset`：momoyu 皮肤超过 10 套时要按 `hasMore` 继续翻页，否则只拿到最新的一页。
4. 确认账本按实际生图调用累加（典型 12 次）；刷新列表 / 下载皮肤 / 桌宠离线播放动画不产生 AI 或生图请求。
5. 若生成报「抠图服务未配置」或 502：检查 `docker-compose.yml` 里 `app` 的 `MATTE_URL: http://matte:8790`、`matte` 是否 healthy（`docker compose logs matte`）；`MATTE_URL` 由 compose 固定写入，不需要在 `fitting.env` 里重复。`matte` 请求串行执行，多个生成任务同时进行时会排队，不会抢内存。若生图 Key 缺失，接口直接返回 400「生成桌宠图集需要生图 Key」。

`pet_tokens` 表由迁移 `012_pet_tokens.sql` 自动创建（升级时随 `docker compose up -d` 执行，无需手动步骤）；令牌无法恢复，遗失只能撤销重建。

## 6. 备份与恢复

手动跑一次备份（在 `m0/` 下）：

```bash
./deploy/backup.sh
# → backups/fr-<UTC时间>.sqlite 和 backups/users-<UTC时间>/
```

脚本会在 app 容器里用 SQLite 的 `VACUUM INTO` 导出一致性快照，再用 `docker compose cp` 把快照和 `users/` 图片目录拷到宿主机 `backups/`，并清理旧备份。

定时备份（每天 03:17，日志写到 `/var/log`）：

```bash
crontab -e
# 加一行：
17 3 * * * cd /opt/fitting-room/m0 && ./deploy/backup.sh >> /var/log/fitting-backup.log 2>&1
```

（`/var/log/fitting-backup.log` 需要当前用户可写，或用 `sudo crontab -e`。）

生成记录保留期：app 进程每天 03:30（容器内是 UTC）自动清理 3 个月前的试衣/姿势记录——删 `runs` 表里的行、对应用户 `runs/<runId>/` 目录（结果图、请求/响应等）和 `runs/uploads/` 里过期的临时上传图；启动后也会先清一次。模特、衣柜和姿势库不受影响。每次清理在 `docker compose logs app` 里留一行 `[retention] …` 汇总；页面「历史结果」区有对应提示。备份体积会随之受控，不需要额外配置。

恢复：

```bash
docker compose stop app
docker compose cp backups/fr-<时间>.sqlite app:/data/fr.sqlite
docker compose cp backups/users-<时间>/. app:/data/users
# 修正文件属主（容器里服务以 node 用户运行）并删掉旧的 WAL/SHM，避免和新库不一致：
docker compose run --rm --entrypoint sh app -c 'chown -R node:node /data && rm -f /data/fr.sqlite-wal /data/fr.sqlite-shm'
docker compose start app
```

`docker compose cp` 需要 `app` 容器存在（`stop` 之后容器还在即可）；如果被删掉了，先 `docker compose up -d --no-start app` 再拷。恢复后用管理员登录检查用户列表和历史是否齐全。

## 7. 升级

```bash
cd /opt/fitting-room && git pull
cd m0
docker compose build app
docker compose up -d
```

数据在命名卷 `fitting-data` 里，重建容器和镜像不影响数据。升级后 `docker compose ps` 等 `app` 变 healthy，再看一眼 `docker compose logs app`。

`deploy/Caddyfile.compose` 不在仓库里，`git pull` 不会动它。如果这次改动涉及模板 `deploy/Caddyfile.compose.example`，把模板里的变化手动合到自己的 `deploy/Caddyfile.compose`。改完 Caddyfile 后 `docker compose up -d` 不会重建 `caddy`（文件是 bind mount，内容变化不进 compose 的 config-hash），必须显式重新加载：

```bash
docker compose up -d --force-recreate caddy   # 或 docker compose restart caddy
```

改完用 `curl -sI https://你的域名 | grep -i alt-svc` 确认没有 `h3`。

## 8. 安全清单

- `deploy/fitting.env` 权限 600，且没被提交到仓库（`.gitignore` 已忽略）。
- 上线前已换新 `RELAY_API_KEY`；服务器上没有从开发机拷来的 `.env` / `settings.local.json` 旧 Key。若管理员在网页保存过中转 Key，它会明文存在于 `DATA_DIR/fr.sqlite`（`app_settings` 表）及其备份里，按与环境文件同等的敏感级别保管。
- `docker-compose.yml` 里 `app` 只有 `expose: 8787`，没有 `ports`；8787 只有容器网络内的 caddy 能访问。`matte` 同样只 `expose: 8790`，不发布到宿主机；它不做鉴权，绝不能直接暴露公网。
- 桌宠个人令牌只以 SHA-256 存在于 `pet_tokens` 表，明文只在创建时显示一次；`/api/pet/*` 只认 `Authorization: Bearer`，令牌不能访问其他接口（来源列表 `GET /api/pet/sources` 仅允许网页 Cookie 会话，令牌访问返回 404）；桌宠客户端只通过 HTTPS 访问并拒绝跨源跳转。
- `APP_ORIGIN` 与 `deploy/Caddyfile.compose` 的站点地址一致；`TRUST_PROXY=1`、`COOKIE_SECURE=1` 保持开启（未备案 IP + HTTPS 过渡期也是 1）。
- 定时备份已配置，并且实际恢复演练过一次。
- 镜像里不含 `.env`、`settings.local.json`、本机数据（`.dockerignore` 已排除）。

## 9. 排障

| 现象 | 排查 |
|---|---|
| `docker compose up -d` 报 80/443 端口占用 | `sudo ss -ltnp \| grep -E ':80\|:443'` 找到占用者（常见是宿主机已有 nginx/caddy），停掉它或改用那个反代转发到本 compose |
| 浏览器证书错误 / 502 | `docker compose logs caddy`：多半是 DNS 未生效、80/443 被防火墙挡、或 `Caddyfile.compose` 域名写错。证书申请需要域名先解析到本机且 80 可达 |
| 本机能打开、手机/外部设备打不开，Caddy 无日志 | 先在公网查 DNS：`nslookup 域名 223.5.5.5`，看 A 记录是否存在且指向服务器公网 IP。开发机 hosts 里写死过域名会掩盖「公网没有 A 记录」，此时只有本机能打开、其他设备解析不到自然没有请求到 Caddy；去域名 DNS 控制台补 `A @ → 服务器公网 IP`，生效后删掉 hosts 那条再验证。注意这里可能叠两层：DNS 补好后还要看下一条「未备案阻断」 |
| 域名公网解析正常，但所有设备 HTTPS 都连不上（`curl -v https://域名` 显示连上 443 后被 `Connection was reset`），HTTP 80 还能到 Caddy | 多半是大陆云服务器上的域名未 ICP 备案被云厂商阻断：腾讯云对未备案域名的 HTTPS 在 TLS 握手阶段直接 RST、不跳提示页，80 返回阻断页或被阻断，换非标准端口同样阻断。实测阻断按请求里的 **Host / SNI 域名**匹配：`curl -H "Host: 域名" http://IP/` 得到阻断页，`http://IP/`（Host=IP）和 TLS 直连 IP 能到 Caddy（只是没 IP 证书握手失败）。去云厂商备案控制台查/提交备案（接入商是云厂商，不是域名注册商），审核通过前不可用；临时可走「IP + HTTPS」（见第 1 节，免费 IP 证书，需 Caddy ≥ 2.10 + `default_sni` + `shortlived`），或迁香港/境外服务器（不需要备案，改 DNS 的 A 记录即可，同一套 compose 直接用）或换已备案域名（同时改 `APP_ORIGIN` 和 `Caddyfile.compose`）。非标端口要在安全组另开，且带域名 Host 仍会被拦 |
| iPhone 打不开，提示「已丢失网络连接」 | iOS 上所有浏览器共用 WebKit，先看 `docker compose logs -f caddy`（Caddyfile 已开 `log`）：完全没有新请求 → 流量没到 Caddy，查 `dig +short AAAA 域名` 是否是无效的 IPv6 记录（`curl -6 -sI https://域名` 验证），以及服务器在国内云时域名是否已备案（未备案会被网络层重置）；有 200 请求但 iPhone 仍报错 → 多半是 HTTP/3：`curl -sI https://域名 \| grep -i alt-svc` 不应出现 `h3`，两个 Caddyfile 已用 `protocols h1 h2` 关闭；若确实要开 HTTP/3，`docker-compose.yml` 的 caddy `ports` 加 `"443:443/udp"` 并放行安全组 UDP 443，否则保持关闭 |
| `app` 一直不 healthy | `docker compose logs app`：环境变量校验报错（`PORT` / `HOST` 无效、`APP_ORIGIN` 非法、`COOKIE_SECURE`/`TRUST_PROXY` 不是 1/0/true/false）；或者容器起不来（端口冲突） |
| 登录后所有操作 403「请求来源校验失败」 | `APP_ORIGIN` 和浏览器地址不一致（比如少了 `www.`、用了 http、或带端口）——改成一致后 `docker compose up -d` 重启 app |
| `create-admin` 报数据库/权限错误 | 确认用的是 `docker compose run --rm app …`，不是 `docker run`；`docker compose exec app ls -la /data` 看 /data 属于 node 用户 |
| 试衣提示「中转 Key 未配置」 | 管理员登录后在右上角「模型设置」查看并填写 Key（共享设置里明确清空 Key 会屏蔽 `deploy/fitting.env` 的 `RELAY_API_KEY`，可点「恢复 .env 默认」）；或检查 `deploy/fitting.env` 里 `RELAY_API_KEY` 是否为空，改完 `docker compose up -d` 让 app 重建生效，再看 `docker compose logs app` |
| 明明有 `m0/.env` 却配置不生效 | 删掉服务器上的 `m0/.env`：它会被 `src/config.ts` 自动加载，也会被 `docker compose` 当作变量插值文件读取，容易和 `deploy/fitting.env` 冲突 |
| 登录被限速 429 | 同一用户名 5 次/15 分钟、或同一 IP 20 次/15 分钟失败后会短暂锁定；确认 `TRUST_PROXY=1`（否则所有人被当成同一个 IP），等 15 分钟或 `docker compose restart app` 清空内存计数 |
