# 试衣间网页端（多用户托管版）镜像：Node 24 LTS + tsx 直接运行 TypeScript。
# 构建：docker compose build（或 docker build -t fitting-room .）
FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

# 先装依赖，利用层缓存；tsx 在 dependencies 里，--omit=dev 之后仍能运行 src/server.ts。
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# 画册和版型蓝图用 SVG 文本渲染标签，slim 镜像默认没有字体，不装会显示成方框/缺字。
# fonts-dejavu-core 覆盖画册用到的全部拉丁字符和 ·（画册标签刻意不用中文）。
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core \
  && fc-cache -f \
  && rm -rf /var/lib/apt/lists/*

# 只带运行时需要的文件；.env、settings.local.json、本机数据都不进镜像（见 .dockerignore）。
COPY tsconfig.json assets.json ./
COPY src ./src
COPY scripts ./scripts
COPY web ./web
COPY fixtures ./fixtures

# 数据目录（SQLite + 每用户图片）挂卷；容器内以 node 用户（uid 1000）运行。
RUN mkdir -p /data && chown node:node /data
USER node

ENV DATA_DIR=/data \
    PORT=8787 \
    HOST=0.0.0.0

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "node_modules/tsx/dist/cli.mjs", "src/server.ts"]
