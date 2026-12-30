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
DATA_ITEMS=()
for name in orders.jsonl rules.json config.json report_config.json daily_report_state.json ai_config.json settlements.json; do
  if [ -f "${DATA_DIR}/${name}" ]; then
    DATA_ITEMS+=("${name}")
  fi
done
for arch in "${DATA_DIR}"/orders_archive_*.jsonl; do
  if [ -f "$arch" ]; then
    DATA_ITEMS+=("$(basename "$arch")")
  fi
done

TAR_ARGS=()
if [ ${#DATA_ITEMS[@]} -gt 0 ]; then
  TAR_ARGS+=("-C" "$DATA_DIR" "${DATA_ITEMS[@]}")
fi
if [ -f "${APP_DIR}/config.json" ]; then
  TAR_ARGS+=("-C" "$APP_DIR" "config.json")
fi

if [ ${#TAR_ARGS[@]} -eq 0 ]; then
  echo "暂无可备份的数据文件"
  exit 0
fi

ARCHIVE_FILE="${BACKUP_DIR}/relay-data-${STAMP}.tar.gz"
tar -czf "$ARCHIVE_FILE" "${TAR_ARGS[@]}"
chmod 600 "$ARCHIVE_FILE"
find "$BACKUP_DIR" -name 'relay-data-*.tar.gz' -mtime +"$RETAIN_DAYS" -delete
echo "备份完成: ${ARCHIVE_FILE}"
