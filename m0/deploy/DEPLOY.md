# 试衣间网页端 · Docker 部署手册

把多用户托管版部署到一台 Linux 服务器上：`app` 容器跑 Node 服务（只监听容器内 `8787`，不映射公网），`caddy` 容器负责 80/443 和自动 HTTPS，数据存在 Docker 命名卷 `fitting-data` 里（SQLite `fr.sqlite` + 按用户分的图片目录）。

下面所有命令都在服务器的 `m0/` 目录里执行。示例路径按 `/opt/fitting-room/m0` 写，放别处就替换。

## 0. 准备

- Linux 服务器，装了 Docker Engine 和 `docker compose` 插件（`docker compose version` 能打印版本）。宿主机**不需要**装 Node。
- 一个域名，DNS 的 A 记录指向服务器公网 IP；防火墙 / 安全组放行 **80 和 443**（申请证书和 HTTPS 都要用）。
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

再把 `deploy/Caddyfile.compose` 里的 `fitexample.top` 换成同一个域名：

```bash
nano deploy/Caddyfile.compose
```

`DATA_DIR`、`PORT`、`HOST=0.0.0.0`、`COOKIE_SECURE=1`、`TRUST_PROXY=1` 已经写在 `docker-compose.yml` 里，不用在 `fitting.env` 重复。

## 2. 构建并启动

```bash
docker compose build
docker compose up -d
docker compose ps
```

- `app` 状态应在约 30 秒内变成 `healthy`（镜像自带健康检查，打 `/healthz`）。
- `caddy` 会立即开始申请 HTTPS 证书。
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

浏览器打开 `https://你的域名`：

1. 用 `admin` + 一次性初始密码登录 → 被要求设置新密码 → 保存后进入主页面。
2. 右上角「用户管理」建一个普通账号，记下生成的临时密码；换个浏览器（或无痕窗口）用它登录并改密。
3. 用管理员账号点右上角「模型设置」，填写中转地址和 API Key，从下拉选择管理员全局默认模型并选择「接口协议」（tt-image 选「中转媒体接口」，`banana-3` 等 banana 系列选「Gemini generateContent 接口」；可在弹窗里维护“AI 模型列表（全站可选）”，每条模型带自己的协议，默认 `tt-image-2.5`（媒体）、`tt-image-3`（媒体）、`banana-3`（Gemini），可点协议标签切换、增删或恢复默认；不上网页改的话继续用 `deploy/fitting.env` 的 `RELAY_*` 作为默认），保存后所有账号共享生效；普通账号看不到「模型设置」，但页面顶部会出现「AI 模型」下拉框，可按账号选择自己使用的模型（换浏览器/重新登录仍记住，选「跟随管理员默认」可清除；管理员移除该模型后会自动回退全局默认）。分别用 admin 与普通账号导入一个模特 / 衣柜条目，选内置模特试衣，确认结果图正常显示；普通账号切换模型后刷新页面确认选择保留；管理员还可在「生图记录」里按用户名/任务 ID/模型/错误搜索所有用户的试衣与姿势记录，并预览、下载结果图。
4. 浏览器开发者工具里看 `fr_session` Cookie 带 `Secure`、`HttpOnly`。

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

## 8. 安全清单

- `deploy/fitting.env` 权限 600，且没被提交到仓库（`.gitignore` 已忽略）。
- 上线前已换新 `RELAY_API_KEY`；服务器上没有从开发机拷来的 `.env` / `settings.local.json` 旧 Key。若管理员在网页保存过中转 Key，它会明文存在于 `DATA_DIR/fr.sqlite`（`app_settings` 表）及其备份里，按与环境文件同等的敏感级别保管。
- `docker-compose.yml` 里 `app` 只有 `expose: 8787`，没有 `ports`；8787 只有容器网络内的 caddy 能访问。
- `APP_ORIGIN` 与 `deploy/Caddyfile.compose` 的域名一致；`TRUST_PROXY=1`、`COOKIE_SECURE=1` 保持开启。
- 定时备份已配置，并且实际恢复演练过一次。
- 镜像里不含 `.env`、`settings.local.json`、本机数据（`.dockerignore` 已排除）。

## 9. 排障

| 现象 | 排查 |
|---|---|
| `docker compose up -d` 报 80/443 端口占用 | `sudo ss -ltnp \| grep -E ':80\|:443'` 找到占用者（常见是宿主机已有 nginx/caddy），停掉它或改用那个反代转发到本 compose |
| 浏览器证书错误 / 502 | `docker compose logs caddy`：多半是 DNS 未生效、80/443 被防火墙挡、或 `Caddyfile.compose` 域名写错。证书申请需要域名先解析到本机且 80 可达 |
| iPhone 打不开，提示「已丢失网络连接」 | iOS 上所有浏览器共用 WebKit，先看 `docker compose logs -f caddy`（Caddyfile 已开 `log`）：完全没有新请求 → 流量没到 Caddy，查 `dig +short AAAA 域名` 是否是无效的 IPv6 记录（`curl -6 -sI https://域名` 验证），以及服务器在国内云时域名是否已备案（未备案会被网络层重置）；有 200 请求但 iPhone 仍报错 → 多半是 HTTP/3：`curl -sI https://域名 \| grep -i alt-svc` 不应出现 `h3`，两个 Caddyfile 已用 `protocols h1 h2` 关闭；若确实要开 HTTP/3，`docker-compose.yml` 的 caddy `ports` 加 `"443:443/udp"` 并放行安全组 UDP 443，否则保持关闭 |
| `app` 一直不 healthy | `docker compose logs app`：环境变量校验报错（`PORT` / `HOST` 无效、`APP_ORIGIN` 非法、`COOKIE_SECURE`/`TRUST_PROXY` 不是 1/0/true/false）；或者容器起不来（端口冲突） |
| 登录后所有操作 403「请求来源校验失败」 | `APP_ORIGIN` 和浏览器地址不一致（比如少了 `www.`、用了 http、或带端口）——改成一致后 `docker compose up -d` 重启 app |
| `create-admin` 报数据库/权限错误 | 确认用的是 `docker compose run --rm app …`，不是 `docker run`；`docker compose exec app ls -la /data` 看 /data 属于 node 用户 |
| 试衣提示「中转 Key 未配置」 | 管理员登录后在右上角「模型设置」查看并填写 Key（共享设置里明确清空 Key 会屏蔽 `deploy/fitting.env` 的 `RELAY_API_KEY`，可点「恢复 .env 默认」）；或检查 `deploy/fitting.env` 里 `RELAY_API_KEY` 是否为空，改完 `docker compose up -d` 让 app 重建生效，再看 `docker compose logs app` |
| 明明有 `m0/.env` 却配置不生效 | 删掉服务器上的 `m0/.env`：它会被 `src/config.ts` 自动加载，也会被 `docker compose` 当作变量插值文件读取，容易和 `deploy/fitting.env` 冲突 |
| 登录被限速 429 | 同一用户名 5 次/15 分钟、或同一 IP 20 次/15 分钟失败后会短暂锁定；确认 `TRUST_PROXY=1`（否则所有人被当成同一个 IP），等 15 分钟或 `docker compose restart app` 清空内存计数 |
