#!/usr/bin/env bash
# 备份试衣间网页端的数据：在 m0/ 目录下运行（docker compose 要能找到 docker-compose.yml）。
#   ./deploy/backup.sh
# 产物在宿主机 ./backups/：fr-<UTC时间>.sqlite 和 users-<UTC时间>/（有用户数据时）；
# 容器内和宿主机上都只保留最近一段时间的备份（容器内 14 份、宿主机 14 天）。
set -euo pipefail

cd "$(dirname "$0")/.."

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="backups"
BACKUP_NAME="fr-${STAMP}.sqlite"
KEEP=14

mkdir -p "$BACKUP_DIR"

# 在 app 容器里用 SQLite 的 VACUUM INTO 导出一致性快照，不直接拷正在写入的 WAL 库。
docker compose exec -T app node --input-type=module -e "
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
mkdirSync('/data/backups', { recursive: true });
const db = new DatabaseSync('/data/fr.sqlite');
db.exec(\"VACUUM INTO '/data/backups/${BACKUP_NAME}'\");
db.close();
" >/dev/null

docker compose cp "app:/data/backups/${BACKUP_NAME}" "${BACKUP_DIR}/${BACKUP_NAME}"

# 模特/衣柜/结果图片；还没有用户数据时跳过。
if docker compose exec -T app test -d /data/users; then
  USERS_NAME="users-${STAMP}"
  docker compose cp app:/data/users "${BACKUP_DIR}/${USERS_NAME}"
fi

# 清理容器内超过份数的旧 sqlite 备份。
docker compose exec -T app node --input-type=module -e "
import { readdirSync, rmSync } from 'node:fs';
const files = readdirSync('/data/backups')
  .filter((name) => name.startsWith('fr-') && name.endsWith('.sqlite'))
  .sort();
for (const old of files.slice(0, Math.max(0, files.length - ${KEEP}))) {
  rmSync('/data/backups/' + old, { force: true });
}
" >/dev/null

# 清理宿主机上超过 14 天的旧备份。
find "$BACKUP_DIR" -maxdepth 1 -name 'fr-*.sqlite' -mtime +14 -delete 2>/dev/null || true
find "$BACKUP_DIR" -maxdepth 1 -name 'users-*' -mtime +14 -exec rm -rf {} + 2>/dev/null || true

echo "备份完成：$(pwd)/${BACKUP_DIR}/${BACKUP_NAME}"
