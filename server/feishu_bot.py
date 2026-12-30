#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
跨店点单飞书长连接查账机器人桥接脚本（免 HTTPS 公网域名）
依赖：lark-oapi（官方 SDK，使用 lark.ws.Client 长连接订阅 im.message.receive_v1）
运行方式：
  python3 feishu_bot.py
读取配置：
  - 同目录 config.json       （获取 wsPort 与 adminToken / authToken）
  - 同目录 data/report_config.json（获取 feishu_app_id 与 feishu_app_secret）
支持老板私聊指令：
  绑定 / 今日 / 昨日 / 本月 / 上月 / 推送测试 / 帮助
"""

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import OrderedDict

try:
    import lark_oapi as lark
    from lark_oapi.api.im.v1 import (
        CreateMessageRequest,
        CreateMessageRequestBody,
        ReplyMessageRequest,
        ReplyMessageRequestBody,
    )
except ImportError:
    print("缺少依赖 lark-oapi，请先执行: pip install lark-oapi", file=sys.stderr)
    sys.exit(1)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
DATA_CONFIG_PATH = os.path.join(BASE_DIR, "data", "config.json")
LOOPBACK_SECRET_PATH = os.path.join(BASE_DIR, "data", ".loopback_secret")
REPORT_CONFIG_PATH = os.path.join(BASE_DIR, "data", "report_config.json")

# 消息幂等去重缓存（最多 500 条）
SEEN_MSG_IDS = OrderedDict()
MAX_SEEN_IDS = 500


def log(level, msg):
    ts = time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(time.time() + 8 * 3600))
    print(f"[{ts}] [{level}] {msg}", flush=True)


def load_json(path):
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def get_server_access():
    # 优先读取同目录 config.json，缺失文件或字段时自动回退读取 data/config.json（兼容零配置启动）
    data_cfg = load_json(DATA_CONFIG_PATH)
    cfg = load_json(CONFIG_PATH) if os.path.exists(CONFIG_PATH) else {}
    merged = dict(data_cfg)
    merged.update({k: v for k, v in cfg.items() if v is not None and v != ""})
    port = int(os.environ.get("RELAY_WS_PORT") or merged.get("wsPort") or 8080)
    admin_tok = (
        os.environ.get("RELAY_ADMIN_TOKEN")
        or merged.get("adminToken")
        or os.environ.get("RELAY_TOKEN")
        or merged.get("authToken")
        or ""
    ).strip()
    return f"http://127.0.0.1:{port}", admin_tok


def get_loopback_secret():
    env_sec = (os.environ.get("RELAY_LOOPBACK_SECRET") or "").strip()
    if env_sec:
        return env_sec
    if not os.path.exists(LOOPBACK_SECRET_PATH):
        return ""
    try:
        with open(LOOPBACK_SECRET_PATH, "r", encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def get_feishu_creds():
    rcfg = load_json(REPORT_CONFIG_PATH)
    app_id = (os.environ.get("FEISHU_APP_ID") or rcfg.get("feishu_app_id") or "").strip()
    app_secret = (os.environ.get("FEISHU_APP_SECRET") or rcfg.get("feishu_app_secret") or "").strip()
    return app_id, app_secret


def call_relay_api(path, payload):
    base_url, admin_tok = get_server_access()
    url = base_url + path
    body = json.dumps(payload or {}, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "x-auth-token": admin_tok,
    }
    loopback_secret = get_loopback_secret()
    if loopback_secret:
        headers["x-loopback-secret"] = loopback_secret
    req = urllib.request.Request(
        url,
        data=body,
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="ignore")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, {"ok": False, "error": raw or f"HTTP {exc.code}"}
    except Exception as exc:
        return 0, {"ok": False, "error": str(exc)}


def mark_msg_seen(msg_id):
    if not msg_id:
        return False
    if msg_id in SEEN_MSG_IDS:
        return True
    SEEN_MSG_IDS[msg_id] = True
    while len(SEEN_MSG_IDS) > MAX_SEEN_IDS:
        SEEN_MSG_IDS.popitem(last=False)
    return False


def normalize_command(raw_text):
    text = re.sub(r"@_user_\d+", "", raw_text or "").strip()
    return re.sub(r"\s+", " ", text)


def handle_command(open_id, cmd):
    clean = (cmd or "").strip()
    lower = clean.lower()
    if lower in ("帮助", "help", "?", "？", "菜单"):
        return (
            "可用指令：\n"
            "• 绑定 — 绑定当前飞书账号为老板接收号\n"
            "• 商户 — 查看全部合作商户在线/暂停状态与抽成标准\n"
            "• 今日 / 今天 — 查看全店今日实时对账快报（含分商户明细）\n"
            "• 昨日 / 昨天 — 查看全店昨日对账日报\n"
            "• 周报 / 近7日 — 查看全店近 7 日对账周报\n"
            "• 本月 — 查看全店本月累计对账\n"
            "• 上月 — 查看全店上月结账对账单\n"
            "• 按商户单查 — 直接发商户名查本月，或发「今日 商户名」「昨日 商户名」「周报 商户名」「本月 商户名」「上月 商户名」\n"
            "• 推送测试 — 向老板通道发送一条测试日报"
        )

    if lower == "绑定":
        status, res = call_relay_api("/api/admin/feishu/bind-boss", {"open_id": open_id})
        if status == 200 and res.get("ok"):
            if res.get("already_bound_same"):
                return "当前飞书账号已绑定为老板查账与日报接收号，可直接发送「今日」或「商户」查询。"
            return "绑定成功！后续每日对账单将自动私聊推送至此账号。\n可立即发送「今日」「周报」或「商户」查看。"
        return f"绑定失败：{res.get('error', '请检查中转服务是否正常运行')}"

    if lower in ("商户", "商户列表", "合作商户", "商家", "店铺", "merchants"):
        status, res = call_relay_api(
            "/api/admin/daily-report/query",
            {"preset": "merchants", "open_id": open_id},
        )
        if status == 200 and res.get("ok"):
            return res.get("text") or "暂无合作商户"
        return res.get("error") or "查询失败，请先发送「绑定」完成老板账号绑定。"

    if lower in ("推送测试", "测试推送", "测试"):
        status, res = call_relay_api(
            "/api/admin/daily-report/test",
            {"only_boss": True, "open_id": open_id},
        )
        if status == 200 and res.get("ok"):
            return "已触发测试日报推送，请稍候查收。"
        return f"测试推送未成功：{res.get('error', '请检查飞书推送配置')}"

    # 查询类指令严格校验已绑定老板 open_id，支持全店与「周期 + 商户名」单查
    preset_map = {
        "今日": "today",
        "今天": "today",
        "today": "today",
        "昨日": "yesterday",
        "昨天": "yesterday",
        "yesterday": "yesterday",
        "周报": "week",
        "近7日": "week",
        "近7天": "week",
        "本周": "week",
        "week": "week",
        "本月": "month",
        "month": "month",
        "上月": "last_month",
        "last_month": "last_month",
    }
    if lower in preset_map:
        status, res = call_relay_api(
            "/api/admin/daily-report/query",
            {"preset": preset_map[lower], "open_id": open_id},
        )
        if status == 200 and res.get("ok"):
            return res.get("text") or "暂无对账数据"
        return res.get("error") or "查询失败，请先发送「绑定」完成老板账号绑定。"

    # 支持「今日 某商户」「今日某商户」「周报 某商户」等组合单查
    for kw in sorted(preset_map.keys(), key=len, reverse=True):
        if lower.startswith(kw) and len(clean) > len(kw):
            merchant_q = clean[len(kw):].strip()
            if merchant_q and len(merchant_q) <= 30:
                status, res = call_relay_api(
                    "/api/admin/daily-report/query",
                    {"preset": preset_map[kw], "merchant": merchant_q, "open_id": open_id},
                )
                if status == 200 and res.get("ok"):
                    return res.get("text") or "暂无对账数据"
                return res.get("error") or "查询失败，请发送「商户」查看可查商户。"

    # 直接发送商户名或 ID（默认查询该商户本月累计对账）
    if clean and len(clean) <= 30:
        status, res = call_relay_api(
            "/api/admin/daily-report/query",
            {"preset": "month", "merchant": clean, "open_id": open_id},
        )
        if status == 200 and res.get("ok"):
            return res.get("text") or "暂无对账数据"
        return res.get("error") or "未识别的指令。发送「帮助」查看可用指令。"

    return "未识别的指令。发送「帮助」查看可用指令（绑定 / 商户 / 今日 / 昨日 / 周报 / 本月 / 上月）。"


def reply_message(client, message_id, open_id, text):
    content = json.dumps({"text": text}, ensure_ascii=False)
    try:
        req = (
            ReplyMessageRequest.builder()
            .message_id(message_id)
            .request_body(
                ReplyMessageRequestBody.builder()
                .msg_type("text")
                .content(content)
                .build()
            )
            .build()
        )
        resp = client.im.v1.message.reply(req)
        if resp.success():
            return
        log("WARN", f"回复消息失败(code={resp.code} msg={resp.msg})，尝试私聊直发")
    except Exception as exc:
        log("WARN", f"回复消息异常: {exc}，尝试私聊直发")

    try:
        req = (
            CreateMessageRequest.builder()
            .receive_id_type("open_id")
            .request_body(
                CreateMessageRequestBody.builder()
                .receive_id(open_id)
                .msg_type("text")
                .content(content)
                .build()
            )
            .build()
        )
        client.im.v1.message.create(req)
    except Exception as exc:
        log("ERROR", f"私聊兜底发送异常: {exc}")


def main():
    app_id, app_secret = get_feishu_creds()
    if not app_id or not app_secret:
        log("ERROR", "未配置 feishu_app_id 或 feishu_app_secret，请先在 data/report_config.json 或环境变量中配置后重启。")
        sys.exit(2)

    api_client = lark.Client.builder().app_id(app_id).app_secret(app_secret).build()

    def on_message_receive(data):
        try:
            event = data.event
            msg = event.message
            sender = event.sender
            msg_id = getattr(msg, "message_id", "")
            if mark_msg_seen(msg_id):
                return
            if getattr(msg, "message_type", "") != "text":
                return
            sender_id = getattr(sender, "sender_id", None)
            open_id = getattr(sender_id, "open_id", "") if sender_id else ""
            if not open_id:
                return
            raw_content = json.loads(getattr(msg, "content", "{}") or "{}")
            cmd = normalize_command(raw_content.get("text", ""))
            log("INFO", f"收到消息 msg_id={msg_id} cmd={cmd[:30]}")
            reply_text = handle_command(open_id, cmd)
            reply_message(api_client, msg_id, open_id, reply_text)
        except Exception as exc:
            log("ERROR", f"处理消息异常: {exc}")

    event_handler = (
        lark.EventDispatcherHandler.builder("", "")
        .register_p2_im_message_receive_v1(on_message_receive)
        .build()
    )

    ws_client = lark.ws.Client(
        app_id,
        app_secret,
        event_handler=event_handler,
        log_level=lark.LogLevel.INFO,
    )
    log("INFO", f"启动飞书长连接查账机器人: app_id={app_id[:8]}***")
    ws_client.start()


if __name__ == "__main__":
    main()
