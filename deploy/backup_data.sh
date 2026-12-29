#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/cross_store_relay}"
BACKUP_DIR="${BACKUP_DIR:-${APP_DIR}/backups}"
DATA_DIR="${APP_DIR}/data"
RETAIN_DAYS="${RETAIN_DAYS:-30}"

mkdir -p "$BACKUP_DIR"

if [ ! -d "$DATA_DIR" ]; then
  echo "数据目录不存在: $DATA_DIR"
  exit 0
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
FILES=()
[ -f "${DATA_DIR}/orders.jsonl" ] && FILES+=("orders.jsonl")
[ -f "${DATA_DIR}/rules.json" ] && FILES+=("rules.json")

if [ ${#FILES[@]} -eq 0 ]; then
  echo "暂无可备份的数据文件"
  exit 0
fi

tar -czf "${BACKUP_DIR}/relay-data-${STAMP}.tar.gz" -C "$DATA_DIR" "${FILES[@]}"
find "$BACKUP_DIR" -name 'relay-data-*.tar.gz' -mtime +"$RETAIN_DAYS" -delete
echo "备份完成: ${BACKUP_DIR}/relay-data-${STAMP}.tar.gz"
