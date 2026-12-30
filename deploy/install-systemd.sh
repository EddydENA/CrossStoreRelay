#!/usr/bin/env bash
set -euo pipefail

# Ubuntu / Debian 一键部署脚本：安装 systemd 守护服务 + 每日 04:05 自动备份任务
# 用法：sudo bash deploy/install-systemd.sh

APP_DIR="${APP_DIR:-/opt/cross_store_relay}"
SERVICE_NAME="cross-store-relay"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "请使用 root 权限运行: sudo bash deploy/install-systemd.sh"
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 node，请先安装 Node.js >= 14"
  exit 1
fi

mkdir -p "${APP_DIR}/public" "${APP_DIR}/data" "${APP_DIR}/backups"
cp -f "${REPO_ROOT}/server/server.js" "${APP_DIR}/server.js"
cp -f "${REPO_ROOT}/server/wav_synth.js" "${APP_DIR}/wav_synth.js"
cp -f "${REPO_ROOT}/server/daily_report.js" "${APP_DIR}/daily_report.js"
cp -f "${REPO_ROOT}/server/ai_assistant.js" "${APP_DIR}/ai_assistant.js"
cp -f "${REPO_ROOT}/server/xlsx_export.js" "${APP_DIR}/xlsx_export.js"
cp -f "${REPO_ROOT}/server/feishu_bot.py" "${APP_DIR}/feishu_bot.py"
cp -f "${REPO_ROOT}/server/package.json" "${APP_DIR}/package.json"
cp -f "${REPO_ROOT}/server/public/admin.html" "${APP_DIR}/public/admin.html"
cp -f "${REPO_ROOT}/server/public/desk.html" "${APP_DIR}/public/desk.html"
cp -f "${REPO_ROOT}/server/public/merchant.html" "${APP_DIR}/public/merchant.html"
cp -f "${REPO_ROOT}/server/public/menu.html" "${APP_DIR}/public/menu.html"
cp -f "${REPO_ROOT}/server/config.example.json" "${APP_DIR}/config.example.json"
cp -f "${REPO_ROOT}/deploy/backup_data.sh" "${APP_DIR}/backup_data.sh"
chmod 700 "${APP_DIR}/backup_data.sh"

if [ ! -f "${APP_DIR}/config.json" ]; then
  ADMIN_TOK="adm_$(openssl rand -hex 12)"
  FRONT_TOK="frt_$(openssl rand -hex 12)"
  cat > "${APP_DIR}/config.json" << EOF
{
  "host": "0.0.0.0",
  "wsPort": 8080,
  "wssPort": 0,
  "tlsCertPath": "",
  "tlsKeyPath": "",
  "brandName": "跨店点单",
  "authToken": "${FRONT_TOK}",
  "adminToken": "${ADMIN_TOK}",
  "merchantTokens": {},
  "sourceStoreNames": {
    "store_front_01": "示例前台门店"
  },
  "heartbeatTimeoutMs": 45000,
  "heartbeatCheckIntervalMs": 10000,
  "maxCachedOrders": 50000,
  "stores": []
}
EOF
  chmod 600 "${APP_DIR}/config.json"
  echo "=========================================="
  echo "已生成随机密钥（请妥善保存，仅显示一次）："
  echo "  老板总控密钥 (adminToken): ${ADMIN_TOK}"
  echo "  前台接入密钥 (authToken) : ${FRONT_TOK}"
  echo "=========================================="
fi

NODE_BIN="$(command -v node)"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" << EOF
[Unit]
Description=CrossStoreRelay WebSocket Server
After=network.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=always
RestartSec=3
MemoryMax=512M
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

cat > "/etc/cron.d/${SERVICE_NAME}-backup" << EOF
5 4 * * * root ${APP_DIR}/backup_data.sh >/dev/null 2>&1
EOF
chmod 644 "/etc/cron.d/${SERVICE_NAME}-backup"

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"
sleep 2
systemctl status "${SERVICE_NAME}" --no-pager -l
echo "部署完成！健康检查: curl http://127.0.0.1:8080/health"
