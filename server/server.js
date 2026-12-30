/**
 * 跨店轻量级点单中转服务端（含独立网页版老板总控后台 /admin）
 * 基于 Node.js 原生 http/https/crypto 实现完整 RFC 6455 WebSocket 协议，零外部 npm 依赖。
 * 持久化数据：
 *   - data/rules.json   ：合作商户路由规则（增删改实时通过 config_sync 下发至网吧前台）
 *   - data/orders.jsonl ：历史订单流水（重启自动回放，用于老板总控对账与 CSV 导出）
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');
const { buildOrdersXlsxBuffer } = require('./xlsx_export');
const { createDailyReportManager } = require('./daily_report');
const { createAiAssistant } = require('./ai_assistant');
const { getBuiltinWavBuffer } = require('./wav_synth');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const MERCHANT_HTML_PATH = path.join(__dirname, 'public', 'merchant.html');
const ADMIN_HTML_PATH = path.join(__dirname, 'public', 'admin.html');
const DESK_HTML_PATH = path.join(__dirname, 'public', 'desk.html');
const MENU_HTML_PATH = path.join(__dirname, 'public', 'menu.html');
const AUDIO_DIR = path.join(__dirname, 'public', 'audio');
const RULES_PATH = path.join(DATA_DIR, 'rules.json');
const ORDERS_LOG_PATH = path.join(DATA_DIR, 'orders.jsonl');
const REPORT_CONFIG_PATH = path.join(DATA_DIR, 'report_config.json');
const DAILY_REPORT_STATE_PATH = path.join(DATA_DIR, 'daily_report_state.json');
const AI_CONFIG_PATH = path.join(DATA_DIR, 'ai_config.json');
const SETTLEMENTS_PATH = path.join(DATA_DIR, 'settlements.json');
const LOOPBACK_SECRET_PATH = path.join(DATA_DIR, '.loopback_secret');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 512 * 1024;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const AUTH_TIMEOUT_MS = 10000;
const MAX_WS_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
const ORDER_SN_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

// 公网鉴权防暴力猜密钥限流（按 IP + 作用域隔离：同 IP+作用域 5 分钟内连错 10 次锁定 5 分钟）
const AUTH_MAX_FAILURES = 10;
const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_LOCK_MS = 5 * 60 * 1000;
const authFailures = new Map(); // "ip|scope" -> { count, firstAt, lockedUntil }

// 顾客扫码公开接口限流（同 IP 每分钟 60 次查单/菜单，10 次预点单提交）
const publicRateLimits = new Map(); // "ip|kind" -> { count, windowStart }
function checkPublicRateLimit(ip, kind, maxPerMin) {
  const key = `${ip || 'unknown'}|${kind}`;
  const now = Date.now();
  let rec = publicRateLimits.get(key);
  if (!rec || now - rec.windowStart > 60000) {
    rec = { count: 0, windowStart: now };
  }
  rec.count++;
  publicRateLimits.set(key, rec);
  return rec.count <= maxPerMin;
}

/** 恒定时间字符串比对，防止时序侧信道探测密钥 */
function safeTokenEqual(a, b) {
  const sa = String(a === null || a === undefined ? '' : a);
  const sb = String(b === null || b === undefined ? '' : b);
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch (err) {
    return false;
  }
}

function isPrivateOrLoopbackIp(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^::ffff:/, '');
  if (!raw) return false;
  if (raw === '127.0.0.1' || raw === '::1') return true;
  if (/^10\./.test(raw)) return true;
  if (/^192\.168\./.test(raw)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(raw);
  if (m172) {
    const oct = parseInt(m172[1], 10);
    if (oct >= 16 && oct <= 31) return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(raw)) return true;
  return false;
}

function extractFirstIpHeader(val) {
  if (!val) return '';
  const first = String(val).split(',')[0].trim();
  return first.slice(0, 64);
}

/**
 * 安全提取客户端 IP：仅在受信任的反向代理条件下采信 X-Real-IP / X-Forwarded-For，
 * 避免反向代理下全部用户共享 127.0.0.1 导致 429 误封雪崩，同时防止直连场景伪造请求头绕过限流。
 */
function getClientIp(req) {
  const rawIp = (req && req.socket && req.socket.remoteAddress) ? String(req.socket.remoteAddress) : 'unknown';
  const tp = config ? config.trustProxy : 'loopback';
  const canTrust = (tp === 'loopback' && isLoopbackIp(rawIp)) ||
    (tp === true && isPrivateOrLoopbackIp(rawIp));
  if (canTrust && req && req.headers) {
    const xReal = extractFirstIpHeader(req.headers['x-real-ip']);
    if (xReal) return xReal;
    const xff = extractFirstIpHeader(req.headers['x-forwarded-for']);
    if (xff) return xff;
  }
  return rawIp;
}

function makeAuthLimitKey(ip, scope) {
  return `${ip || 'unknown'}|${scope || 'global'}`;
}

function isIpLocked(ip, scope) {
  if (!ip) return 0;
  const key = makeAuthLimitKey(ip, scope);
  const info = authFailures.get(key);
  if (!info || !info.lockedUntil) return 0;
  const now = Date.now();
  if (now >= info.lockedUntil) {
    authFailures.delete(key);
    return 0;
  }
  return Math.max(1, Math.ceil((info.lockedUntil - now) / 1000));
}

function recordAuthFailure(ip, scope) {
  if (!ip) return;
  const key = makeAuthLimitKey(ip, scope);
  const now = Date.now();
  let info = authFailures.get(key);
  if (!info || (info.lockedUntil && now >= info.lockedUntil) || (now - info.firstAt > AUTH_WINDOW_MS)) {
    info = { count: 0, firstAt: now, lockedUntil: 0 };
  }
  info.count++;
  if (info.count >= AUTH_MAX_FAILURES) {
    info.lockedUntil = now + AUTH_LOCK_MS;
    log('WARN', `鉴权连续失败 ${info.count} 次，已自动锁定 5 分钟: ip=${ip} scope=${scope || 'global'}`);
  }
  authFailures.set(key, info);
}

function clearAuthFailure(ip, scope) {
  if (!ip) return;
  const key = makeAuthLimitKey(ip, scope);
  if (authFailures.has(key)) {
    authFailures.delete(key);
  }
}

/** 默认的示例合作商户路由规则（首次启动自动写入 data/rules.json） */
function createDefaultRules() {
  return [
    {
      TargetStoreId: 'merchant_demo',
      MerchantName: '示例商户',
      MatchCategoryIds: [10001],
      MatchCategories: ['示例餐饮', '单人套餐', '小吃'],
      MatchKeywords: [
        '招牌鸡排饭', '香酥鸡块', '黄金薯条', '单人套餐', '小吃'
      ],
      ExcludeKeywords: [
        '免费', '续冰', '续常温水', '纸巾', '拖鞋', '充电', '泡面'
      ],
      DefaultPrepMinutes: 15,
      ShortPrepMinutes: 10,
      ShortPrepKeywords: ['薯条', '小吃', '饮品'],
      CommissionType: 'percent',
      CommissionRate: 0,
      CommissionPerOrderYuan: 0,
      DeliveryMethod: '商户配送'
    }
  ];
}

let autoInitNotice = null;

/** 读取服务端基础配置；若无配置文件且未传入环境变量密钥，自动在 data/config.json 生成随机密钥 */
function loadConfig() {
  let cfg = {
    host: '0.0.0.0',
    wsPort: 8080,
    wssPort: 0,
    tlsCertPath: '',
    tlsKeyPath: '',
    brandName: '跨店点单',
    authToken: '',
    adminToken: '',
    merchantTokens: {},
    sourceStoreNames: {
      store_front_01: '示例前台门店'
    },
    heartbeatTimeoutMs: 45000,
    heartbeatCheckIntervalMs: 10000,
    maxCachedOrders: 200000,
    alertWebhookUrl: '',
    trustProxy: 'loopback',
    frontdeskCancelAcceptedWindowSec: 300,
    enablePublicMenu: true,
    stores: []
  };

  let loadedFromFile = false;
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    cfg = Object.assign(cfg, JSON.parse(raw));
    loadedFromFile = true;
  } else if (fs.existsSync(DATA_CONFIG_PATH)) {
    const raw = fs.readFileSync(DATA_CONFIG_PATH, 'utf8');
    cfg = Object.assign(cfg, JSON.parse(raw));
    loadedFromFile = true;
  }

  if (process.env.RELAY_WS_PORT) cfg.wsPort = parseInt(process.env.RELAY_WS_PORT, 10);
  if (process.env.RELAY_WSS_PORT) cfg.wssPort = parseInt(process.env.RELAY_WSS_PORT, 10);
  if (process.env.RELAY_TOKEN) cfg.authToken = process.env.RELAY_TOKEN;
  if (process.env.RELAY_ADMIN_TOKEN) cfg.adminToken = process.env.RELAY_ADMIN_TOKEN;
  if (process.env.RELAY_HOST) cfg.host = process.env.RELAY_HOST;
  if (process.env.RELAY_BRAND_NAME) cfg.brandName = process.env.RELAY_BRAND_NAME;
  if (process.env.RELAY_ALERT_WEBHOOK_URL) cfg.alertWebhookUrl = process.env.RELAY_ALERT_WEBHOOK_URL;
  if (process.env.RELAY_TRUST_PROXY !== undefined) {
    const tpEnv = String(process.env.RELAY_TRUST_PROXY).trim().toLowerCase();
    if (tpEnv === 'true' || tpEnv === '1') cfg.trustProxy = true;
    else if (tpEnv === 'false' || tpEnv === '0') cfg.trustProxy = false;
    else cfg.trustProxy = 'loopback';
  }
  if (process.env.RELAY_CANCEL_WINDOW_SEC !== undefined) {
    const cw = parseInt(process.env.RELAY_CANCEL_WINDOW_SEC, 10);
    if (Number.isFinite(cw) && cw >= 0) cfg.frontdeskCancelAcceptedWindowSec = cw;
  }
  if (process.env.RELAY_ENABLE_PUBLIC_MENU !== undefined) {
    const pm = String(process.env.RELAY_ENABLE_PUBLIC_MENU).trim().toLowerCase();
    cfg.enablePublicMenu = !(pm === 'false' || pm === '0');
  }

  if (!loadedFromFile && !process.env.RELAY_TOKEN) {
    ensureDataDir();
    cfg.authToken = 'frt_' + crypto.randomBytes(12).toString('hex');
    if (!cfg.adminToken) {
      cfg.adminToken = 'adm_' + crypto.randomBytes(12).toString('hex');
    }
    try {
      fs.writeFileSync(DATA_CONFIG_PATH, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
      autoInitNotice = {
        path: DATA_CONFIG_PATH,
        adminToken: cfg.adminToken,
        authToken: cfg.authToken
      };
    } catch (err) {
      console.error('写入自动初始化配置文件失败:', err.message);
    }
  } else if (!cfg.authToken) {
    cfg.authToken = 'change-me-token';
  }

  // 强制保底 maxCachedOrders >= 200000（尊重显式环境变量覆盖以支持压力/归档测试）
  if (process.env.RELAY_MAX_CACHED_ORDERS) {
    cfg.maxCachedOrders = Math.max(1, parseInt(process.env.RELAY_MAX_CACHED_ORDERS, 10) || 200000);
  } else {
    cfg.maxCachedOrders = Math.max(200000, parseInt(cfg.maxCachedOrders, 10) || 200000);
  }
  if (!cfg.merchantTokens || typeof cfg.merchantTokens !== 'object') {
    cfg.merchantTokens = {};
  }
  return cfg;
}

const config = loadConfig();

/** 初始化或读取本机飞书机器人桥接专用密钥（data/.loopback_secret，chmod 600） */
function loadOrCreateLoopbackSecret() {
  ensureDataDir();
  if (process.env.RELAY_LOOPBACK_SECRET && String(process.env.RELAY_LOOPBACK_SECRET).trim()) {
    return String(process.env.RELAY_LOOPBACK_SECRET).trim();
  }
  try {
    if (fs.existsSync(LOOPBACK_SECRET_PATH)) {
      const saved = fs.readFileSync(LOOPBACK_SECRET_PATH, 'utf8').trim();
      if (saved.length >= 16) return saved;
    }
  } catch (err) {}
  const sec = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(LOOPBACK_SECRET_PATH, sec, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('写入 .loopback_secret 失败:', err.message);
  }
  return sec;
}

const loopbackSecret = loadOrCreateLoopbackSecret();

/** 是否已启用独立老板总控密钥 */
function hasDedicatedAdminToken() {
  return Boolean(config.adminToken && String(config.adminToken).trim());
}

/** 获取生效中的老板总控密钥（若未配置独立 adminToken 则回退 authToken 以兼容旧环境/本地测试） */
function getEffectiveAdminToken() {
  return hasDedicatedAdminToken() ? String(config.adminToken).trim() : String(config.authToken || '').trim();
}

/** 读取指定合作商户的专属密钥（优先取 rules.json 中配置的 MerchantToken） */
function getMerchantTokenForStore(storeId) {
  if (!storeId) return '';
  const rule = currentRules.find((r) => r.TargetStoreId === storeId);
  if (rule && rule.MerchantToken) return String(rule.MerchantToken).trim();
  if (config.merchantTokens && config.merchantTokens[storeId]) {
    return String(config.merchantTokens[storeId]).trim();
  }
  return '';
}

function genMerchantToken() {
  return 'mch_' + crypto.randomBytes(12).toString('hex');
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/** 固定北京时间（UTC+8），彻底脱离操作系统本地时区 */
const BJ_OFFSET_MS = 8 * 3600 * 1000;

function beijingDateFromMs(ms) {
  return new Date(ms + BJ_OFFSET_MS);
}

/** 日志输出（统一北京时间） */
function log(level, msg) {
  const now = beijingDateFromMs(Date.now());
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  const ts = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
  console.log(`[${ts}] [${level}] ${msg}`);
}

function genMsgId() {
  return crypto.randomBytes(16).toString('hex');
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

function formatDateLocal(unixSec) {
  const d = beijingDateFromMs((unixSec || unixNow()) * 1000);
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function formatDateTimeLocal(unixSec) {
  const d = beijingDateFromMs((unixSec || unixNow()) * 1000);
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function buildEnvelope(type, payload, extra) {
  return Object.assign({
    msg_id: genMsgId(),
    type: type,
    store_id: 'server',
    source_store_id: '',
    target_store_id: '',
    role: 'server',
    timestamp: unixNow(),
    payload: payload || {}
  }, extra || {});
}

/** 解析并规范化抽成比例（0~100，保留最多 2 位小数）；非法或空返回 null */
function parseCommissionRate(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(100, num));
  return Math.round(clamped * 100) / 100;
}

/** 规范化抽成方式（percent = 按百分比；per_order = 按每单固定金额；cost_price = 按菜品供货底价差额） */
function normalizeCommissionType(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'per_order') return 'per_order';
  if (s === 'cost_price') return 'cost_price';
  return 'percent';
}

/** 解析非负元金额（0~9999，保留最多 2 位小数）；非法或空返回 null */
function parseNonNegativeYuan(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(9999, num));
  return Math.round(clamped * 100) / 100;
}

/** 规范化约定配送方式（最长 40 字，空值回退默认） */
function normalizeDeliveryMethod(val) {
  const s = String(val === undefined || val === null ? '' : val).trim();
  return s ? s.slice(0, 40) : '商户配送';
}

/** 规范化实时微信新单/停单推送模式（offline | always | off） */
function normalizeRealtimePushMode(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'always' || s === 'off' || s === 'offline') return s;
  return 'offline';
}

/** 规范化商户标准菜品价格库（供 /desk 带价点单、/menu 扫码菜单与 cost_price 供货底价结算使用） */
function normalizeMenuItems(rawArr) {
  if (!Array.isArray(rawArr)) return [];
  const seen = new Set();
  const out = [];
  for (const it of rawArr) {
    if (!it || typeof it !== 'object') continue;
    const name = String(it.name || '').trim().slice(0, 60);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let priceFen = 0;
    if (it.price_fen !== undefined && it.price_fen !== null && it.price_fen !== '') {
      const n = Number(it.price_fen);
      if (Number.isFinite(n) && n >= 0) priceFen = Math.round(n);
    } else if (it.price_yuan !== undefined && it.price_yuan !== null && it.price_yuan !== '') {
      const n = Number(it.price_yuan);
      if (Number.isFinite(n) && n >= 0) priceFen = Math.round(n * 100);
    }
    let costFen = 0;
    if (it.cost_fen !== undefined && it.cost_fen !== null && it.cost_fen !== '') {
      const n = Number(it.cost_fen);
      if (Number.isFinite(n) && n >= 0) costFen = Math.round(n);
    } else if (it.cost_yuan !== undefined && it.cost_yuan !== null && it.cost_yuan !== '') {
      const n = Number(it.cost_yuan);
      if (Number.isFinite(n) && n >= 0) costFen = Math.round(n * 100);
    }
    out.push({
      name,
      price_fen: Math.min(10000000, priceFen),
      cost_fen: Math.min(10000000, costFen)
    });
    if (out.length >= 500) break;
  }
  return out;
}

/** 剥离菜品名后面的口味规格括号 "[...]"，返回基础菜名 */
function extractBaseDishName(itemName) {
  const s = String(itemName || '').trim();
  const idx = s.indexOf('[');
  return idx > 0 ? s.slice(0, idx).trim() : s;
}

/** 判断指定前台门店是否被允许访问该合作商户规则 */
function isRuleAllowedForSourceStore(rule, sourceStoreId) {
  if (!rule) return false;
  const allowed = Array.isArray(rule.AllowedSourceStores) ? rule.AllowedSourceStores : [];
  if (allowed.length === 0) return true;
  const src = String(sourceStoreId || '').trim();
  if (!src) return false;
  return allowed.indexOf(src) >= 0;
}

/** 格式化抽成方式与标准说明 */
function formatCommissionLabel(type, rate, perOrderYuan) {
  const t = normalizeCommissionType(type);
  if (t === 'per_order') {
    return `¥${Number(perOrderYuan || 0).toFixed(2)}/单`;
  }
  if (t === 'cost_price') {
    return '按供货底价差额';
  }
  return `${Number(rate || 0)}%`;
}

/** 解析老板端可选的试算抽成参数 */
function parseOverrideCommissionSpec(searchParams) {
  const rawType = (searchParams.get('commission_type') || '').trim().toLowerCase();
  if (rawType === 'cost_price') {
    return { type: 'cost_price', rate: 0, perOrderYuan: 0 };
  }
  if (rawType === 'per_order') {
    const yuan = parseNonNegativeYuan(searchParams.get('commission_per_order'));
    if (yuan === null) return null;
    return { type: 'per_order', rate: 0, perOrderYuan: yuan };
  }
  if (rawType === 'percent') {
    const rate = parseCommissionRate(searchParams.get('commission_rate'));
    if (rate === null) return null;
    return { type: 'percent', rate: rate, perOrderYuan: 0 };
  }
  // 兼容仅传 commission_rate 的旧试算请求
  const legacyRate = parseCommissionRate(searchParams.get('commission_rate'));
  if (legacyRate !== null) {
    return { type: 'percent', rate: legacyRate, perOrderYuan: 0 };
  }
  return null;
}

/** 规范化商户每日对账推送通道 */
function normalizeDailyPushType(val) {
  const s = String(val || '').trim().toLowerCase();
  return (s === 'wecom' || s === 'pushplus' || s === 'wxpusher' || s === 'webhook') ? s : '';
}

/** 规范化商户专属推送时间（HH:mm 或留空跟随全局） */
function normalizeOptionalPushTime(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return '';
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return '';
  return `${hh < 10 ? '0' + hh : hh}:${mm < 10 ? '0' + mm : mm}`;
}

/** 规范化商户日报账单统计周期（auto | today | yesterday） */
function normalizeDailyPushPeriod(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'today' || s === 'yesterday') return s;
  return 'auto';
}

/** 规范化商户暂停接单模式（'' | 'timed' | 'manual'） */
function normalizePauseMode(val) {
  const s = String(val || '').trim().toLowerCase();
  return (s === 'timed' || s === 'manual') ? s : '';
}

/** 计算指定合作商户当前的暂停/拒绝接单状态 */
function getMerchantPauseState(rule, nowSec) {
  const now = typeof nowSec === 'number' ? nowSec : unixNow();
  if (!rule) {
    return { paused: false, mode: '', until: 0, remaining_sec: 0, reason: '', label: '正常接单' };
  }
  const mode = normalizePauseMode(rule.PauseAcceptMode);
  const until = Math.max(0, parseInt(rule.PauseAcceptUntil, 10) || 0);
  const reason = String(rule.PauseAcceptReason || '').trim().slice(0, 60);
  if (mode === 'manual') {
    return {
      paused: true,
      mode: 'manual',
      until: 0,
      remaining_sec: -1,
      reason: reason || '商户已暂停接单',
      label: '已停止接单（需手动恢复）'
    };
  }
  if (mode === 'timed' && until > now) {
    const bj = beijingDateFromMs(until * 1000);
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    const hm = `${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
    return {
      paused: true,
      mode: 'timed',
      until: until,
      remaining_sec: until - now,
      reason: reason || '高峰期繁忙，暂不接单',
      label: `暂停至 ${hm}（北京时间）`
    };
  }
  return { paused: false, mode: '', until: 0, remaining_sec: 0, reason: '', label: '正常接单' };
}

/** 更新商户暂停/拒绝接单状态并原子落盘、广播给商户端与在线前台 */
function updateMerchantPauseState(storeId, body) {
  const rule = currentRules.find((r) => r.TargetStoreId === storeId);
  if (!rule) {
    return { ok: false, error: `未找到合作商户：${storeId}` };
  }
  const rawMode = String((body && body.mode) || '').trim().toLowerCase();
  const reason = String((body && body.reason) || '').trim().slice(0, 60);
  const now = unixNow();

  if (!rawMode || rawMode === 'open' || rawMode === 'resume' || rawMode === 'none') {
    rule.PauseAcceptMode = '';
    rule.PauseAcceptUntil = 0;
    rule.PauseAcceptReason = '';
  } else if (rawMode === 'manual') {
    rule.PauseAcceptMode = 'manual';
    rule.PauseAcceptUntil = 0;
    rule.PauseAcceptReason = reason || '商户手动暂停接单';
  } else if (rawMode === 'timed') {
    let mins = 0;
    if (body.duration_minutes !== undefined && body.duration_minutes !== '') {
      mins = Number(body.duration_minutes);
    } else if (body.duration_value !== undefined && body.duration_value !== '') {
      const val = Number(body.duration_value);
      const unit = String(body.duration_unit || 'minute').trim().toLowerCase();
      mins = (unit === 'hour' || unit === 'h') ? val * 60 : val;
    }
    if (!Number.isFinite(mins) || mins < 1) {
      return { ok: false, error: '定时暂停时长必须大于或等于 1 分钟' };
    }
    const clampedMins = Math.min(1440, Math.round(mins));
    rule.PauseAcceptMode = 'timed';
    rule.PauseAcceptUntil = now + clampedMins * 60;
    rule.PauseAcceptReason = reason || '高峰期繁忙，暂不接单';
  } else {
    return { ok: false, error: '无效的暂停模式（仅支持 open / timed / manual）' };
  }

  saveRules(currentRules);
  pushMerchantProfiles();
  pushRulesToFrontdesk(null);
  const st = getMerchantPauseState(rule, now);
  log('INFO', `商户接单状态变更: store=${storeId} paused=${st.paused} mode=${st.mode || 'open'} until=${st.until} reason=${st.reason || '-'}`);
  return { ok: true, store_id: storeId, pause_state: st };
}

/** 规范化单条商户路由规则 */
function normalizeRule(r) {
  const toStrArr = (v) => Array.isArray(v)
    ? v.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const toIntArr = (v) => Array.isArray(v)
    ? v.map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  const rawType = r.CommissionType !== undefined ? r.CommissionType : r.commission_type;
  const rawRate = r.CommissionRate !== undefined ? r.CommissionRate : r.commission_rate;
  const rawPer = r.CommissionPerOrderYuan !== undefined ? r.CommissionPerOrderYuan : r.commission_per_order_yuan;
  const rate = parseCommissionRate(rawRate);
  const perOrderYuan = parseNonNegativeYuan(rawPer);

  return {
    TargetStoreId: String(r.TargetStoreId || r.target_store_id || '').trim(),
    MerchantName: String(r.MerchantName || r.merchant_name || '').trim(),
    MatchCategoryIds: toIntArr(r.MatchCategoryIds !== undefined ? r.MatchCategoryIds : r.match_category_ids),
    MatchCategories: toStrArr(r.MatchCategories !== undefined ? r.MatchCategories : r.match_categories),
    MatchKeywords: toStrArr(r.MatchKeywords !== undefined ? r.MatchKeywords : r.match_keywords),
    MenuItems: normalizeMenuItems(r.MenuItems !== undefined ? r.MenuItems : r.menu_items),
    ExcludeKeywords: toStrArr(r.ExcludeKeywords !== undefined ? r.ExcludeKeywords : r.exclude_keywords),
    DisabledItems: Array.from(new Set(toStrArr(r.DisabledItems !== undefined ? r.DisabledItems : r.disabled_items))),
    AllowedSourceStores: Array.from(new Set(toStrArr(r.AllowedSourceStores !== undefined ? r.AllowedSourceStores : r.allowed_source_stores))),
    DefaultPrepMinutes: Math.max(0, parseInt(r.DefaultPrepMinutes !== undefined ? r.DefaultPrepMinutes : (r.default_prep_minutes !== undefined ? r.default_prep_minutes : 15), 10) || 0),
    ShortPrepMinutes: Math.max(0, parseInt(r.ShortPrepMinutes !== undefined ? r.ShortPrepMinutes : (r.short_prep_minutes !== undefined ? r.short_prep_minutes : 10), 10) || 0),
    ShortPrepKeywords: toStrArr(r.ShortPrepKeywords !== undefined ? r.ShortPrepKeywords : r.short_prep_keywords),
    CommissionType: normalizeCommissionType(rawType),
    CommissionRate: rate === null ? 0 : rate,
    CommissionPerOrderYuan: perOrderYuan === null ? 0 : perOrderYuan,
    DeliveryMethod: normalizeDeliveryMethod(r.DeliveryMethod !== undefined ? r.DeliveryMethod : r.delivery_method),
    MerchantToken: String(r.MerchantToken !== undefined ? r.MerchantToken : (r.merchant_token || '')).trim(),
    DailyPushType: normalizeDailyPushType(r.DailyPushType !== undefined ? r.DailyPushType : r.daily_push_type),
    DailyPushTarget: String(r.DailyPushTarget !== undefined ? r.DailyPushTarget : (r.daily_push_target || '')).trim(),
    DailyPushTime: normalizeOptionalPushTime(r.DailyPushTime !== undefined ? r.DailyPushTime : r.daily_push_time),
    DailyPushPeriod: normalizeDailyPushPeriod(r.DailyPushPeriod !== undefined ? r.DailyPushPeriod : r.daily_push_period),
    RealtimePushMode: normalizeRealtimePushMode(r.RealtimePushMode !== undefined ? r.RealtimePushMode : r.realtime_push_mode),
    PauseAcceptMode: normalizePauseMode(r.PauseAcceptMode !== undefined ? r.PauseAcceptMode : r.pause_accept_mode),
    PauseAcceptUntil: Math.max(0, parseInt(r.PauseAcceptUntil !== undefined ? r.PauseAcceptUntil : (r.pause_accept_until || 0), 10) || 0),
    PauseAcceptReason: String(r.PauseAcceptReason !== undefined ? r.PauseAcceptReason : (r.pause_accept_reason || '')).trim().slice(0, 60)
  };
}

/** 加载或初始化 data/rules.json */
function loadRules() {
  ensureDataDir();
  if (!fs.existsSync(RULES_PATH)) {
    const defaults = createDefaultRules();
    fs.writeFileSync(RULES_PATH, JSON.stringify(defaults, null, 2), 'utf8');
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(RULES_PATH, 'utf8'));
    if (Array.isArray(raw)) {
      return raw.map(normalizeRule).filter((x) => x.TargetStoreId && x.MerchantName);
    }
  } catch (err) {
    log('WARN', `读取 rules.json 失败，使用默认规则: ${err.message}`);
  }
  return createDefaultRules();
}

/** 原子写入并强制 fsync 落盘 + 锁定 0600 权限，防止断电损坏或敏感密钥文件权限退化为 644 */
function writeAtomicFsync(filePath, content) {
  const tmpPath = filePath + '.tmp';
  const buf = Buffer.from(content, 'utf8');
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, buf, 0, buf.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmpPath, 0o600); } catch (err) {}
  fs.renameSync(tmpPath, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch (err) {}
}

function saveRules(rules) {
  ensureDataDir();
  writeAtomicFsync(RULES_PATH, JSON.stringify(rules, null, 2));
}

/** 全局状态 */
let nextClientSeq = 1;
const clients = new Map(); // clientId -> ClientSession
const orderCache = new Map(); // orderSn -> { data, sourceStoreId, targetStoreId, status, updatedAt }
const archivedMonths = new Set(); // 已发生归档淘汰的 YYYY-MM 月份集合
const pendingPreorders = new Map(); // preorderId -> 顾客扫码待收款确认预点单（内存态，2小时过期）
const MAX_PENDING_PREORDERS = 200;
let journalLineCount = 0;
let journalAppendFd = null;
let currentRules = loadRules();
let settlementsState = loadSettlements();
let isShuttingDown = false;
const webhookLastSent = new Map(); // key -> timestamp ms（60 秒节流）
const processedMsgAcks = new Map(); // "store:role:msg_id" -> ACK envelope（上限 5000 条幂等缓存）
const MAX_MSG_ACK_CACHE = 5000;

/** 加载或初始化月度结清登记表（data/settlements.json） */
function loadSettlements() {
  ensureDataDir();
  if (!fs.existsSync(SETTLEMENTS_PATH)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(SETTLEMENTS_PATH, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch (err) {
    log('WARN', `读取 settlements.json 失败: ${err.message}`);
  }
  return {};
}

function saveSettlements(obj) {
  ensureDataDir();
  writeAtomicFsync(SETTLEMENTS_PATH, JSON.stringify(obj || {}, null, 2));
}

/** 扫描已存在的 orders_archive_YYYY-MM.jsonl 归档文件 */
function refreshArchivedMonthsIndex() {
  archivedMonths.clear();
  try {
    if (!fs.existsSync(DATA_DIR)) return;
    const files = fs.readdirSync(DATA_DIR);
    for (const f of files) {
      const m = /^orders_archive_(\d{4}-\d{2})\.jsonl$/.exec(f);
      if (m) archivedMonths.add(m[1]);
    }
  } catch (err) {}
}

/** 流式逐行读取 JSONL 文件（64KB 缓冲，避免大文件 readFileSync OOM） */
function forEachJsonlLineSync(filePath, onLine) {
  if (!filePath || !fs.existsSync(filePath)) return 0;
  const CHUNK_SIZE = 64 * 1024;
  const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);
  let leftover = Buffer.alloc(0);
  let lineCount = 0;
  const fd = fs.openSync(filePath, 'r');
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, readBuf, 0, CHUNK_SIZE, null);
      if (bytesRead <= 0) break;
      const combined = leftover.length > 0
        ? Buffer.concat([leftover, readBuf.subarray(0, bytesRead)])
        : readBuf.subarray(0, bytesRead);
      let start = 0;
      let nlIdx = combined.indexOf(0x0a, start);
      while (nlIdx >= 0) {
        const line = combined.subarray(start, nlIdx).toString('utf8').replace(/\r$/, '');
        if (line.trim()) {
          lineCount++;
          onLine(line);
        }
        start = nlIdx + 1;
        nlIdx = combined.indexOf(0x0a, start);
      }
      leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }
    if (leftover.length > 0) {
      const tail = leftover.toString('utf8').replace(/\r$/, '');
      if (tail.trim()) {
        lineCount++;
        onLine(tail);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return lineCount;
}

function getOrderArchivePath(monthStr) {
  return path.join(DATA_DIR, `orders_archive_${monthStr}.jsonl`);
}

function closeJournalAppendFd() {
  if (journalAppendFd !== null) {
    try {
      fs.closeSync(journalAppendFd);
    } catch (e) {}
    journalAppendFd = null;
  }
}

function getIdempotentAck(session, msg) {
  const mid = msg && typeof msg.msg_id === 'string' ? msg.msg_id.trim() : '';
  if (!mid) return null;
  const key = `${session.storeId}:${session.role}:${mid}`;
  return processedMsgAcks.get(key) || null;
}

function saveIdempotentAck(session, msg, ackObj) {
  const mid = msg && typeof msg.msg_id === 'string' ? msg.msg_id.trim() : '';
  if (!mid || !ackObj) return;
  const key = `${session.storeId}:${session.role}:${mid}`;
  if (processedMsgAcks.has(key)) processedMsgAcks.delete(key);
  processedMsgAcks.set(key, ackObj);
  while (processedMsgAcks.size > MAX_MSG_ACK_CACHE) {
    const oldest = processedMsgAcks.keys().next().value;
    processedMsgAcks.delete(oldest);
  }
}

/** 强制校验并规范化菜品明细，由服务端统一重算总价（严防客户端伪造金额） */
function sanitizeOrderItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items: [], computedTotalFen: 0 };
  }
  const items = [];
  let computedTotalFen = 0;
  for (const it of rawItems) {
    if (!it || typeof it !== 'object') continue;
    const name = String(it.name || '').trim().slice(0, 120);
    if (!name) continue;
    const rawAmt = Math.floor(Number(it.amount));
    const amt = Number.isFinite(rawAmt) ? Math.max(1, Math.min(999, rawAmt)) : 1;
    let unitFen = 0;
    if (it.unit_price_fen !== undefined && it.unit_price_fen !== null && it.unit_price_fen !== '') {
      const n = Number(it.unit_price_fen);
      unitFen = Number.isFinite(n) ? Math.max(0, Math.min(10000000, Math.round(n))) : 0;
    } else if (it.unit_price_yuan !== undefined && it.unit_price_yuan !== null && it.unit_price_yuan !== '') {
      const n = Number(it.unit_price_yuan);
      unitFen = Number.isFinite(n) ? Math.max(0, Math.min(10000000, Math.round(n * 100))) : 0;
    }
    computedTotalFen += unitFen * amt;
    items.push({
      goods_id: String(it.goods_id || '').trim().slice(0, 64),
      name: name,
      category_id: Math.max(0, parseInt(it.category_id, 10) || 0),
      category_name: String(it.category_name || '').trim().slice(0, 64),
      amount: amt,
      unit_price_fen: unitFen
    });
  }
  return { items: items, computedTotalFen: computedTotalFen };
}

/** 构造订单时点的商户名称与抽成规则冻结快照 */
function buildCommissionSnapshot(targetStoreId, fallbackMerchantName, snapshotAt) {
  const rule = currentRules.find((r) => r.TargetStoreId === targetStoreId);
  return {
    merchant_name_snapshot: (rule && rule.MerchantName) ? rule.MerchantName : (String(fallbackMerchantName || '').trim() || targetStoreId),
    commission_type_snapshot: rule ? normalizeCommissionType(rule.CommissionType) : 'percent',
    commission_rate_snapshot: rule ? (Number(rule.CommissionRate) || 0) : 0,
    commission_per_order_yuan_snapshot: rule ? (Number(rule.CommissionPerOrderYuan) || 0) : 0,
    commission_snapshot_at: snapshotAt
  };
}

/** 可选 Webhook 掉线/未送达告警（兼容飞书、企业微信、钉钉机器人，零外部依赖） */
function sendWebhookAlert(key, title, text) {
  const rawUrl = String(config.alertWebhookUrl || '').trim();
  if (!rawUrl) return;
  const now = Date.now();
  const last = webhookLastSent.get(key) || 0;
  if (now - last < 60000) return;
  webhookLastSent.set(key, now);

  let target;
  try {
    target = new URL(rawUrl);
  } catch (err) {
    log('WARN', `alertWebhookUrl 格式无效: ${err.message}`);
    return;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return;

  const fullText = `[跨店点单告警] ${title}\n${text}\n时间：${formatDateTimeLocal(unixNow())}（北京时间）`;
  const lower = rawUrl.toLowerCase();
  const payload = (lower.includes('feishu') || lower.includes('lark'))
    ? { msg_type: 'text', content: { text: fullText } }
    : { msgtype: 'text', text: { content: fullText } };
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const lib = target.protocol === 'https:' ? https : http;
  const req = lib.request({
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: target.pathname + target.search,
    method: 'POST',
    timeout: 5000,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length
    }
  }, (res) => {
    res.resume();
    if (res.statusCode >= 400) {
      log('WARN', `Webhook 告警发送返回 HTTP ${res.statusCode} key=${key}`);
    }
  });
  req.on('timeout', () => {
    req.destroy(new Error('Webhook timeout'));
  });
  req.on('error', (err) => {
    log('WARN', `Webhook 告警发送失败 key=${key}: ${err.message}`);
  });
  req.write(body);
  req.end();
}

function upsertOrderCache(orderSn, entry) {
  if (!orderSn) return;
  if (orderCache.has(orderSn)) {
    orderCache.delete(orderSn);
  }
  orderCache.set(orderSn, entry);
  const limit = config.maxCachedOrders || 200000;
  while (orderCache.size > limit) {
    const oldestKey = orderCache.keys().next().value;
    const oldestEntry = orderCache.get(oldestKey);
    orderCache.delete(oldestKey);
    // 将淘汰的终态订单归档到对应月份的归档文件，防止超过内存上限后查账静默少单
    if (oldestEntry && oldestEntry.data && (oldestEntry.status === 'Accepted' || oldestEntry.status === 'Rejected' || oldestEntry.status === 'Cancelled')) {
      try {
        ensureDataDir();
        const mStr = formatDateLocal(oldestEntry.data.created_at || oldestEntry.updatedAt).slice(0, 7);
        appendLineFsync(getOrderArchivePath(mStr), JSON.stringify(oldestEntry));
        archivedMonths.add(mStr);
      } catch (err) {
        log('WARN', `归档淘汰订单失败: sn=${oldestKey} err=${err.message}`);
      }
    }
  }
}

/** 追加单行并强制 fsync 刷入物理磁盘，防断电丢流水 */
function appendLineFsync(filePath, line) {
  const buf = Buffer.from(line + '\n', 'utf8');
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, buf, 0, buf.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 追加订单事件至 data/orders.jsonl 持久化流水（复用追加 FD + fsync 落盘确认） */
function appendOrderJournal(entry) {
  try {
    ensureDataDir();
    const buf = Buffer.from(JSON.stringify(entry) + '\n', 'utf8');
    if (journalAppendFd === null) {
      journalAppendFd = fs.openSync(ORDERS_LOG_PATH, 'a');
    }
    try {
      fs.writeSync(journalAppendFd, buf, 0, buf.length);
      fs.fsyncSync(journalAppendFd);
    } catch (writeErr) {
      closeJournalAppendFd();
      journalAppendFd = fs.openSync(ORDERS_LOG_PATH, 'a');
      fs.writeSync(journalAppendFd, buf, 0, buf.length);
      fs.fsyncSync(journalAppendFd);
    }
    journalLineCount++;
  } catch (err) {
    log('WARN', `写入订单流水失败: ${err.message}`);
  }
}

/** 将当前订单快照原子压缩写回 orders.jsonl，清除冗余中间状态行 */
function compactOrderJournal() {
  try {
    ensureDataDir();
    closeJournalAppendFd();
    const tmpPath = ORDERS_LOG_PATH + '.tmp';
    const fd = fs.openSync(tmpPath, 'w');
    let count = 0;
    try {
      for (const entry of orderCache.values()) {
        const buf = Buffer.from(JSON.stringify(entry) + '\n', 'utf8');
        fs.writeSync(fd, buf, 0, buf.length);
        count++;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, ORDERS_LOG_PATH);
    const oldLines = journalLineCount;
    journalLineCount = count;
    log('INFO', `已完成 orders.jsonl 日志压缩: ${oldLines} 行 -> ${count} 行`);
  } catch (err) {
    log('WARN', `压缩 orders.jsonl 失败: ${err.message}`);
  }
}

/** 合并单条回放记录的终态防倒退逻辑 */
function applyJournalRecordToCache(rec) {
  if (!rec || !rec.data || !rec.data.order_sn) return false;
  const sn = rec.data.order_sn;
  const prev = orderCache.get(sn);
  if (prev) {
    const prevTerminal = prev.status === 'Accepted' || prev.status === 'Rejected' || prev.status === 'Cancelled';
    const nextTerminal = rec.status === 'Accepted' || rec.status === 'Rejected' || rec.status === 'Cancelled';
    if (prevTerminal && !nextTerminal) return false;
    if ((prev.status === 'Rejected' || prev.status === 'Cancelled') && rec.status !== prev.status) {
      // 允许同一终态补充 refund_confirmed_at
      return false;
    }
    if (prev.status === 'Accepted' && rec.status === 'Rejected') return false;
    if (prev.status === 'Accepted' && rec.status === 'Accepted' && prev.data.ready_at && !rec.data.ready_at) {
      rec.data.ready_at = prev.data.ready_at;
    }
    if (prev.data.refund_confirmed_at && !rec.data.refund_confirmed_at) {
      rec.data.refund_confirmed_at = prev.data.refund_confirmed_at;
      rec.data.refund_confirmed_by = prev.data.refund_confirmed_by || '';
    }
  }
  upsertOrderCache(sn, rec);
  return true;
}

/** 服务启动时流式回放历史 orders.jsonl 到内存缓存（含终态防倒退保护与自动 Compaction） */
function loadOrdersFromJournal() {
  ensureDataDir();
  refreshArchivedMonthsIndex();
  if (!fs.existsSync(ORDERS_LOG_PATH)) return;
  try {
    let loaded = 0;
    journalLineCount = forEachJsonlLineSync(ORDERS_LOG_PATH, (line) => {
      try {
        const rec = JSON.parse(line);
        if (applyJournalRecordToCache(rec)) loaded++;
      } catch (e) {
        // 跳过损坏的单行
      }
    });
    log('INFO', `已流式回放 orders.jsonl 共 ${journalLineCount} 行（有效事件 ${loaded} 条），当前缓存订单数=${orderCache.size}，已归档月份=${archivedMonths.size}`);
    if (journalLineCount > Math.max(2000, orderCache.size * 1.8)) {
      compactOrderJournal();
    }
  } catch (err) {
    log('WARN', `加载历史订单流水失败: ${err.message}`);
  }
}

loadOrdersFromJournal();

/** 构造 RFC 6455 服务端发送帧 */
function encodeWsFrame(opcode, dataBuffer) {
  const payload = Buffer.isBuffer(dataBuffer) ? dataBuffer : Buffer.from(dataBuffer || '', 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }

  return Buffer.concat([header, payload]);
}

function isStoreAllowed(storeId) {
  if (!storeId || typeof storeId !== 'string') return false;
  if (!Array.isArray(config.stores) || config.stores.length === 0) return true;
  return config.stores.indexOf(storeId) >= 0;
}

function sendJson(session, obj) {
  if (!session || session.closed || !session.socket || session.socket.destroyed) return false;
  try {
    if (session.socket.writableLength > MAX_WS_BACKPRESSURE_BYTES) {
      log('WARN', `慢消费者背压超限(${session.socket.writableLength}B)，主动断开连接: ${session.id}`);
      closeClient(session, 1009, 'Slow consumer');
      return false;
    }
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
    session.socket.write(frame);
    return true;
  } catch (err) {
    log('WARN', `发送消息给 ${session.id} 失败: ${err.message}`);
    return false;
  }
}

/** 安全截断 UTF-8 字节缓冲，确保不超过 RFC 6455 Close 控制帧 123 字节限制且不切断多字节字符 */
function safeTruncateUtf8(text, maxBytes) {
  let buf = Buffer.from(String(text || ''), 'utf8');
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xC0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end);
}

function closeClient(session, code, reason) {
  if (!session || session.closed) return;
  session.closed = true;
  clients.delete(session.id);

  try {
    const reasonBuf = safeTruncateUtf8(reason || '', 120);
    const body = Buffer.alloc(2 + reasonBuf.length);
    body.writeUInt16BE(code || 1000, 0);
    reasonBuf.copy(body, 2);
    if (!session.socket.destroyed) {
      session.socket.write(encodeWsFrame(0x8, body));
      session.socket.end();
    }
  } catch (err) {
    // 忽略关闭阶段异常
  }

  if (session.authenticated) {
    log('INFO', `客户端下线: ${session.id} store=${session.storeId} role=${session.role} 在线=${clients.size}`);
    if (!isShuttingDown && session.role === 'merchant' && session.storeId) {
      let remaining = 0;
      for (const c of clients.values()) {
        if (c.authenticated && c.role === 'merchant' && c.storeId === session.storeId) {
          remaining++;
        }
      }
      if (remaining === 0) {
        const rule = currentRules.find((r) => r.TargetStoreId === session.storeId);
        const mName = rule ? rule.MerchantName : session.storeId;
        sendWebhookAlert(
          `merchant_down:${session.storeId}`,
          `合作商户离线：${mName}`,
          `商户 ${mName} (${session.storeId}) 已全部断开连接，新订单将无法实时送达。`
        );
      }
    }
  }
}

/** 构造对前台安全的脱敏商户规则（剔除 MerchantToken / DailyPushTarget / MenuItems 底价 cost_fen） */
function sanitizeRuleForFrontdesk(r) {
  const copy = Object.assign({}, r);
  delete copy.MerchantToken;
  delete copy.DailyPushTarget;
  if (Array.isArray(copy.MenuItems)) {
    copy.MenuItems = copy.MenuItems.map((m) => ({
      name: m.name,
      price_fen: Number(m.price_fen || 0)
    }));
  }
  return copy;
}

/** 向指定或全部在线网吧前台下发最新商户路由规则（按前台门店过滤并剔除敏感字段） */
function pushRulesToFrontdesk(targetSession) {
  if (targetSession) {
    const filtered = currentRules
      .filter((r) => isRuleAllowedForSourceStore(r, targetSession.storeId))
      .map(sanitizeRuleForFrontdesk);
    const msg = buildEnvelope('config_sync', { merchant_routes: filtered }, {
      store_id: 'server',
      role: 'server'
    });
    return sendJson(targetSession, msg) ? 1 : 0;
  }

  let count = 0;
  for (const client of clients.values()) {
    if (client.authenticated && client.role === 'frontdesk') {
      const filtered = currentRules
        .filter((r) => isRuleAllowedForSourceStore(r, client.storeId))
        .map(sanitizeRuleForFrontdesk);
      const msg = buildEnvelope('config_sync', { merchant_routes: filtered }, {
        store_id: 'server',
        role: 'server'
      });
      if (sendJson(client, msg)) count++;
    }
  }
  return count;
}

/** 向在线合作商户实时推送最新档案（店名、约定配送方式、抽成标准） */
function pushMerchantProfiles() {
  let count = 0;
  for (const client of clients.values()) {
    if (!client.authenticated || client.role !== 'merchant') continue;
    const rule = currentRules.find((r) => r.TargetStoreId === client.storeId);
    if (!rule) continue;
    const msg = buildEnvelope('merchant_profile_sync', {
      merchant_name: rule.MerchantName || client.storeId,
      delivery_method: normalizeDeliveryMethod(rule.DeliveryMethod),
      commission_label: formatCommissionLabel(rule.CommissionType, rule.CommissionRate, rule.CommissionPerOrderYuan),
      pause_state: getMerchantPauseState(rule)
    }, {
      store_id: 'server',
      target_store_id: client.storeId,
      role: 'server'
    });
    if (sendJson(client, msg)) count++;
  }
  return count;
}

function tryAuthenticate(session, token, storeId, role) {
  const validRole = role === 'frontdesk' || role === 'merchant' || role === 'viewer';
  const authScope = role === 'merchant' ? (`merchant:${storeId || 'unknown'}`) : (role || 'ws');
  const lockedSec = isIpLocked(session.ip, authScope);
  if (lockedSec > 0) {
    sendJson(session, buildEnvelope('auth_error', { reason: `尝试次数过多，请 ${lockedSec} 秒后再试` }));
    log('WARN', `已锁定 IP 尝试连接被拒: ${session.id} ip=${session.ip} scope=${authScope} 剩余=${lockedSec}s`);
    closeClient(session, 1008, 'Too many attempts');
    return false;
  }

  const cleanToken = String(token || '').trim();
  const adminTok = getEffectiveAdminToken();
  const frontTok = String(config.authToken || '').trim();
  const merchTok = getMerchantTokenForStore(storeId);

  if (!isStoreAllowed(storeId)) {
    sendJson(session, buildEnvelope('auth_error', { reason: 'store_id 缺失或未授权' }));
    log('WARN', `鉴权失败(store_id 非法): ${session.id} store=${storeId || ''}`);
    closeClient(session, 1008, 'Invalid store_id');
    return false;
  }
  if (!validRole) {
    sendJson(session, buildEnvelope('auth_error', { reason: 'role 必须是 frontdesk/merchant/viewer' }));
    closeClient(session, 1008, 'Invalid role');
    return false;
  }

  let authorized = false;
  if (cleanToken) {
    if (role === 'frontdesk') {
      // 严禁商户专属密钥冒充网吧前台发单
      authorized = safeTokenEqual(cleanToken, frontTok) || safeTokenEqual(cleanToken, adminTok);
    } else if (role === 'merchant') {
      authorized = isMerchantTokenAllowed(cleanToken, storeId);
    } else if (role === 'viewer') {
      if (hasDedicatedAdminToken() && isRegisteredMerchant(storeId)) {
        // 正式三级密钥模式下，禁止前台密钥以 viewer 身份窃听合作商户订单
        authorized = safeTokenEqual(cleanToken, adminTok) || safeTokenEqual(cleanToken, merchTok);
      } else {
        authorized = safeTokenEqual(cleanToken, adminTok) ||
          safeTokenEqual(cleanToken, frontTok) ||
          safeTokenEqual(cleanToken, merchTok);
      }
    }
  }

  if (!authorized) {
    recordAuthFailure(session.ip, authScope);
    sendJson(session, buildEnvelope('auth_error', { reason: 'Token 无效或无权访问该角色/门店' }));
    log('WARN', `鉴权失败(Token 错误或越权): ${session.id} ip=${session.ip} scope=${authScope} store=${storeId || ''} role=${role}`);
    closeClient(session, 1008, 'Invalid token');
    return false;
  }

  clearAuthFailure(session.ip, authScope);
  session.authenticated = true;
  session.storeId = storeId;
  session.role = role;
  session.lastSeen = Date.now();

  const authOkPayload = {
    client_id: session.id,
    store_id: storeId,
    role: role,
    message: '鉴权成功'
  };
  if (role === 'merchant') {
    const mRule = currentRules.find((r) => r.TargetStoreId === storeId);
    authOkPayload.merchant_name = mRule ? mRule.MerchantName : storeId;
    authOkPayload.delivery_method = normalizeDeliveryMethod(mRule ? mRule.DeliveryMethod : '');
    authOkPayload.pause_state = getMerchantPauseState(mRule);
  }
  sendJson(session, buildEnvelope('auth_ok', authOkPayload));
  log('INFO', `客户端上线: ${session.id} store=${storeId} role=${role} ip=${session.ip} 在线=${clients.size}`);

  // 重连后下发最近订单状态快照
  sendStateSnapshot(session);

  // 网吧前台上线时自动同步云端最新合作商户规则；商户端补发最新档案与暂停状态
  if (role === 'frontdesk') {
    pushRulesToFrontdesk(session);
  } else if (role === 'merchant') {
    pushMerchantProfiles();
  }
  return true;
}

function sendStateSnapshot(session) {
  const list = [];
  for (const entry of orderCache.values()) {
    if (session.role === 'merchant') {
      if (entry.targetStoreId === session.storeId) list.push(entry.data);
    } else {
      if (entry.sourceStoreId === session.storeId || entry.targetStoreId === session.storeId) {
        list.push(entry.data);
      }
    }
  }
  if (list.length > 0) {
    sendJson(session, buildEnvelope('sync_state', { orders: list.slice(-100) }, {
      store_id: 'server',
      target_store_id: session.storeId
    }));
  }
}

function handleMessage(session, text) {
  session.lastSeen = Date.now();
  let msg;
  try {
    msg = JSON.parse(text);
  } catch (err) {
    log('WARN', `收到非法 JSON (${session.id}): ${text.slice(0, 120)}`);
    return;
  }

  if (!msg || typeof msg.type !== 'string') return;

  if (!session.authenticated) {
    if (msg.type === 'auth') {
      const payload = msg.payload || {};
      tryAuthenticate(session, payload.token, msg.store_id, msg.role);
    } else {
      sendJson(session, buildEnvelope('auth_error', { reason: '请先完成鉴权' }));
      closeClient(session, 1008, 'Auth required');
    }
    return;
  }

  switch (msg.type) {
    case 'ping':
      sendJson(session, buildEnvelope('pong', {}, {
        store_id: 'server',
        target_store_id: session.storeId
      }));
      break;

    case 'order_new':
      handleOrderNew(session, msg);
      break;

    case 'order_status_update':
      handleOrderStatusUpdate(session, msg);
      break;

    case 'order_ready':
      handleOrderReady(session, msg);
      break;

    case 'order_cancel':
      handleOrderCancel(session, msg);
      break;

    case 'order_refund_confirm':
      handleOrderRefundConfirm(session, msg);
      break;

    case 'call_alert':
      handleCallAlert(session, msg);
      break;

    case 'merchant_pause_update':
      if (session.role !== 'merchant') {
        log('WARN', `非商户角色尝试修改接单暂停状态被拒绝: ${session.id} role=${session.role}`);
        break;
      }
      {
        const pRes = updateMerchantPauseState(session.storeId, msg.payload || {});
        sendJson(session, buildEnvelope('merchant_pause_ack', Object.assign({
          ref_msg_id: msg.msg_id || ''
        }, pRes), {
          store_id: 'server',
          target_store_id: session.storeId,
          role: 'server'
        }));
      }
      break;

    default:
      log('INFO', `收到未知消息类型 type=${msg.type} from=${session.id}`);
      break;
  }
}

/** 过滤目标商户已下架/沽清菜品，返回在售明细、重算金额与被拦截菜品名 */
function filterDisabledItemsForMerchant(items, targetStoreId) {
  const rule = currentRules.find((r) => r.TargetStoreId === targetStoreId);
  const disabled = (rule && Array.isArray(rule.DisabledItems))
    ? rule.DisabledItems.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  if (disabled.length === 0) {
    const sumFen = items.reduce((acc, it) => acc + (Number(it.unit_price_fen || 0) * Math.max(1, parseInt(it.amount, 10) || 1)), 0);
    return { keptItems: items, blockedNames: [], keptTotalFen: sumFen };
  }
  const keptItems = [];
  const blockedNames = [];
  let keptTotalFen = 0;
  for (const it of items) {
    const itemName = String(it.name || '').trim();
    const low = itemName.toLowerCase();
    const hit = disabled.some((d) => low.includes(d.toLowerCase()));
    if (hit) {
      blockedNames.push(itemName);
    } else {
      keptItems.push(it);
      keptTotalFen += Number(it.unit_price_fen || 0) * Math.max(1, parseInt(it.amount, 10) || 1);
    }
  }
  return { keptItems, blockedNames, keptTotalFen };
}

/**
 * 统一的前台下单入库与商户 WS 转发函数（供 WebSocket order_new 与 HTTP POST /api/frontdesk/order 共用）。
 */
function submitOrderFromFrontdesk(sourceStoreId, payload, extra) {
  const opts = extra || {};
  const orderSn = String(payload.order_sn || '').trim();
  const targetStoreId = String(opts.targetStoreId || payload.target_store_id || sourceStoreId || '').trim();
  if (!orderSn || !ORDER_SN_RE.test(orderSn)) {
    return { ok: false, status: '', delivered_count: 0, order: null, message: '缺少或无效的 order_sn（仅支持 1~64 位字母数字及 _.:-）' };
  }

  const targetRule = currentRules.find((r) => r.TargetStoreId === targetStoreId);
  if (targetRule && !isRuleAllowedForSourceStore(targetRule, sourceStoreId)) {
    return { ok: false, status: '', delivered_count: 0, order: null, message: `当前门店无权向商户 ${targetRule.MerchantName || targetStoreId} 派单` };
  }

  const existing = orderCache.get(orderSn);
  if (existing && (existing.status === 'Accepted' || existing.status === 'Rejected' || existing.status === 'Cancelled')) {
    return {
      ok: true,
      alreadyTerminal: true,
      existing: existing,
      status: existing.status,
      delivered_count: 0,
      order: existing.data,
      message: '订单已处于终态，已同步最新状态'
    };
  }

  const { items: rawCleanItems, computedTotalFen: rawComputedFen } = sanitizeOrderItems(payload.items);
  if (rawCleanItems.length === 0) {
    log('WARN', `拒绝无有效菜品明细的订单: sn=${orderSn} store=${sourceStoreId}`);
    return { ok: false, status: '', delivered_count: 0, order: null, message: '订单缺少有效菜品明细' };
  }

  // 下架菜品服务端强制拦截（HTTP / WS 双入口统一生效）
  const disRes = filterDisabledItemsForMerchant(rawCleanItems, targetStoreId);
  if (disRes.keptItems.length === 0) {
    const reason = '所点菜品已下架：' + disRes.blockedNames.join('、');
    log('INFO', `已拦截全下架订单: sn=${orderSn} merchant=${targetStoreId} items=${disRes.blockedNames.join('、')}`);
    return { ok: false, blocked: true, code: 'ITEMS_DISABLED', status: '', delivered_count: 0, order: null, message: reason };
  }
  const blockedAmountFen = disRes.blockedNames.length > 0 ? Math.max(0, rawComputedFen - disRes.keptTotalFen) : 0;
  // 为保留的每道菜品匹配并冻结供货底价快照（cost_price 结算模式使用）
  const menuCostMap = new Map();
  if (targetRule && Array.isArray(targetRule.MenuItems)) {
    for (const mi of targetRule.MenuItems) {
      if (mi && mi.name) {
        menuCostMap.set(String(mi.name).trim().toLowerCase(), Math.max(0, Math.round(Number(mi.cost_fen || 0))));
      }
    }
  }
  const cleanItems = disRes.keptItems.map((it) => {
    const baseName = extractBaseDishName(it.name).toLowerCase();
    const configuredCost = menuCostMap.get(baseName);
    const frozenCostFen = (configuredCost !== undefined && configuredCost > 0) ? configuredCost : it.unit_price_fen;
    return Object.assign({}, it, { cost_price_fen_snapshot: frozenCostFen });
  });
  const computedTotalFen = disRes.blockedNames.length > 0 ? disRes.keptTotalFen : rawComputedFen;
  const filteredRemark = disRes.blockedNames.length > 0
    ? `${String(payload.remark || '').trim()} [已过滤下架菜品: ${disRes.blockedNames.join('、')}]`.trim()
    : String(payload.remark || '').trim();

  const clientTotalFen = Number(payload.total_amount_fen);
  if (Number.isFinite(clientTotalFen) && Math.round(clientTotalFen) !== computedTotalFen) {
    log('WARN', `客户端总额与明细不符，已按明细重算: sn=${orderSn} client=${Math.round(clientTotalFen)} server=${computedTotalFen}`);
  }

  const nowSec = unixNow();
  // 首次入库强制使用服务端北京时间（禁止客户端回填任意月份）；重发 Pending 单保留首次服务端时间与抽成快照
  const isResend = Boolean(existing && existing.data);
  const clientCreatedAt = Number(payload.created_at) > 0 ? Math.floor(Number(payload.created_at)) : 0;
  if (!isResend && clientCreatedAt > 0 && Math.abs(clientCreatedAt - nowSec) > 60) {
    log('WARN', `客户端下单时间偏差超过60秒，已强制使用服务端时间: sn=${orderSn} client=${clientCreatedAt} server=${nowSec}`);
  }
  const origCreatedAt = isResend && existing.data.created_at ? existing.data.created_at : nowSec;
  const snapshot = isResend && existing.data.commission_snapshot_at
    ? {
        merchant_name_snapshot: existing.data.merchant_name_snapshot || existing.data.merchant_name || targetStoreId,
        commission_type_snapshot: normalizeCommissionType(existing.data.commission_type_snapshot),
        commission_rate_snapshot: Number(existing.data.commission_rate_snapshot) || 0,
        commission_per_order_yuan_snapshot: Number(existing.data.commission_per_order_yuan_snapshot) || 0,
        commission_snapshot_at: existing.data.commission_snapshot_at
      }
    : buildCommissionSnapshot(targetStoreId, payload.merchant_name, origCreatedAt);

  const normalizedPayload = Object.assign({}, payload, {
    order_sn: orderSn,
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId,
    merchant_name: snapshot.merchant_name_snapshot,
    items: cleanItems,
    remark: filteredRemark,
    total_amount_fen: computedTotalFen,
    refund_required_fen: blockedAmountFen > 0
      ? ((isResend && Number(existing.data.refund_required_fen) > 0 ? Number(existing.data.refund_required_fen) : 0) + blockedAmountFen)
      : (isResend ? Number(existing.data.refund_required_fen || 0) : 0),
    client_total_amount_fen: Number.isFinite(clientTotalFen) ? Math.round(clientTotalFen) : undefined,
    client_created_at: (!isResend && clientCreatedAt > 0) ? clientCreatedAt : (isResend ? existing.data.client_created_at : undefined),
    parent_order_sn: String(payload.parent_order_sn || (existing && existing.data.parent_order_sn) || '').trim(),
    split_index: Math.max(0, parseInt(payload.split_index !== undefined ? payload.split_index : (existing && existing.data.split_index), 10) || 0),
    split_total: Math.max(0, parseInt(payload.split_total !== undefined ? payload.split_total : (existing && existing.data.split_total), 10) || 0),
    status: 'Pending',
    created_at: origCreatedAt,
    updated_at: nowSec
  }, snapshot);

  // 若目标商户当前处于暂停/拒绝接单状态：HTTP 直接拦截，WS 自动以 Rejected 终态落盘并通知来源前台（不推商户、不计账）
  const pauseState = getMerchantPauseState(targetRule, nowSec);
  if (pauseState.paused) {
    const autoRejReason = pauseState.mode === 'timed'
      ? `商户暂停接单（${pauseState.label}）：${pauseState.reason}`
      : `商户暂停接单：${pauseState.reason}`;
    if (opts && opts.fromHttp) {
      return { ok: false, blocked: true, code: 'MERCHANT_PAUSED', status: 'Rejected', delivered_count: 0, order: null, message: autoRejReason };
    }
    normalizedPayload.status = 'Rejected';
    normalizedPayload.reject_reason = autoRejReason;
    normalizedPayload.refund_required_fen = computedTotalFen;
    const rejEntry = {
      data: normalizedPayload,
      sourceStoreId: sourceStoreId,
      targetStoreId: targetStoreId,
      status: 'Rejected',
      updatedAt: nowSec
    };
    upsertOrderCache(orderSn, rejEntry);
    appendOrderJournal(rejEntry);
    log('INFO', `商户暂停接单，已自动拒单: sn=${orderSn} merchant=${targetStoreId} reason=${autoRejReason}`);
    return {
      ok: true,
      alreadyTerminal: true,
      autoRejected: true,
      existing: rejEntry,
      status: 'Rejected',
      delivered_count: 0,
      order: normalizedPayload,
      message: autoRejReason
    };
  }

  const entry = {
    data: normalizedPayload,
    sourceStoreId: sourceStoreId,
    targetStoreId: targetStoreId,
    status: 'Pending',
    updatedAt: nowSec
  };
  upsertOrderCache(orderSn, entry);
  appendOrderJournal(entry);

  const forwardMsg = buildEnvelope('order_new', normalizedPayload, {
    msg_id: opts.msgId || genMsgId(),
    store_id: sourceStoreId,
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId,
    role: 'frontdesk'
  });

  let delivered = 0;
  for (const client of clients.values()) {
    if (!client.authenticated) continue;
    if (opts.excludeClientId && client.id === opts.excludeClientId) continue;
    const isTargetMerchant = client.storeId === targetStoreId && (client.role === 'merchant' || client.role === 'viewer');
    const isPeerFrontdesk = sourceStoreId && client.storeId === sourceStoreId && (client.role === 'frontdesk' || client.role === 'viewer');
    if (isTargetMerchant) {
      if (sendJson(client, forwardMsg) && client.role === 'merchant') delivered++;
    } else if (isPeerFrontdesk) {
      // 抄送给同门店的其他前台终端（例如吧台桌面端与平板 /desk 实时同步）
      sendJson(client, forwardMsg);
    }
  }

  log('INFO', `订单转发: sn=${orderSn} ${sourceStoreId} -> ${targetStoreId} 送达商户数=${delivered}`);
  // 合作商户微信实时新单推送（always 总是推送；offline 仅在商户无在线终端时推送）
  if (targetRule) {
    const rtMode = normalizeRealtimePushMode(targetRule.RealtimePushMode);
    if (rtMode === 'always' || (rtMode === 'offline' && delivered === 0)) {
      dailyReport.notifyMerchantRealtimeEvent(targetRule, 'order_new', normalizedPayload).catch(() => {});
    }
  }
  if (delivered === 0) {
    const mName = targetRule ? targetRule.MerchantName : (normalizedPayload.merchant_name || targetStoreId);
    sendWebhookAlert(
      `offline_order:${targetStoreId}`,
      `订单未实时送达（商户离线）：${mName}`,
      `单号：${orderSn}\n机位：${normalizedPayload.computer_name || '吧台'}\n目标商户：${mName} (${targetStoreId}) 当前不在线，订单已缓存等待补发。`
    );
  }

  return {
    ok: true,
    alreadyTerminal: false,
    status: 'Pending',
    delivered_count: delivered,
    blocked_items: disRes.blockedNames,
    blocked_amount_fen: blockedAmountFen,
    order: normalizedPayload,
    message: delivered > 0 ? '已路由至目标商户' : '目标商户当前离线，已缓存在服务端'
  };
}

function handleOrderNew(session, msg) {
  const dupAck = getIdempotentAck(session, msg);
  if (dupAck) {
    sendJson(session, dupAck);
    return;
  }

  // 财务安全：仅允许网吧前台角色上报新订单，严禁商户或观察者伪造发单记账
  if (session.role !== 'frontdesk') {
    log('WARN', `非前台角色伪造新单被拦截: ${session.id} role=${session.role} store=${session.storeId}`);
    const errAck = buildEnvelope('order_ack', {
      ref_msg_id: msg.msg_id || '',
      order_sn: (msg.payload && msg.payload.order_sn) || '',
      ok: false,
      delivered_count: 0,
      message: '无权发送新订单'
    });
    saveIdempotentAck(session, msg, errAck);
    sendJson(session, errAck);
    return;
  }

  const payload = msg.payload || {};
  const sourceStoreId = msg.source_store_id || payload.source_store_id || session.storeId;
  const targetStoreId = msg.target_store_id || payload.target_store_id || session.storeId;
  const res = submitOrderFromFrontdesk(sourceStoreId, payload, {
    targetStoreId: targetStoreId,
    msgId: msg.msg_id,
    excludeClientId: session.id
  });

  if (!res.ok) {
    const errAck = buildEnvelope('order_ack', {
      ref_msg_id: msg.msg_id || '',
      order_sn: payload.order_sn || '',
      ok: false,
      accepted: res.blocked ? false : undefined,
      blocked: Boolean(res.blocked),
      delivered_count: 0,
      reason: res.message,
      message: res.message
    });
    saveIdempotentAck(session, msg, errAck);
    sendJson(session, errAck);
    return;
  }

  if (res.alreadyTerminal && res.existing) {
    const existing = res.existing;
    sendJson(session, buildEnvelope('order_status_update', {
      order_sn: res.order.order_sn,
      source_store_id: existing.sourceStoreId,
      target_store_id: existing.targetStoreId,
      status: existing.status,
      reject_reason: existing.data.reject_reason || '',
      cancel_reason: existing.data.cancel_reason || '',
      cancelled_at: existing.data.cancelled_at || 0,
      updated_at: existing.updatedAt
    }, {
      store_id: existing.targetStoreId,
      source_store_id: existing.sourceStoreId,
      target_store_id: existing.targetStoreId,
      role: 'server'
    }));
  }

  const okAck = buildEnvelope('order_ack', {
    ref_msg_id: msg.msg_id || '',
    order_sn: res.order.order_sn,
    ok: true,
    delivered_count: res.delivered_count,
    status: res.status,
    total_amount_fen: res.order.total_amount_fen,
    items: res.order.items,
    remark: res.order.remark || '',
    blocked_items: res.blocked_items || [],
    blocked_amount_fen: res.blocked_amount_fen || 0,
    created_at: res.order.created_at,
    message: res.message
  }, {
    store_id: 'server',
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId
  });
  saveIdempotentAck(session, msg, okAck);
  sendJson(session, okAck);
}

function handleOrderStatusUpdate(session, msg) {
  const dupAck = getIdempotentAck(session, msg);
  if (dupAck) {
    sendJson(session, dupAck);
    return;
  }

  const payload = msg.payload || {};
  const orderSn = payload.order_sn || '';
  const newStatus = payload.status || '';
  const rejectReason = payload.reject_reason || '';

  const replyStatusAck = (ok, statusVal, message) => {
    const ack = buildEnvelope('order_status_ack', {
      ref_msg_id: msg.msg_id || '',
      order_sn: orderSn,
      status: statusVal || '',
      ok: ok,
      message: message || ''
    }, {
      store_id: 'server',
      source_store_id: session.storeId
    });
    saveIdempotentAck(session, msg, ack);
    sendJson(session, ack);
  };

  if (!orderSn || (newStatus !== 'Accepted' && newStatus !== 'Rejected')) {
    log('WARN', `非法状态更新请求 (${session.id}): sn=${orderSn} status=${newStatus}`);
    replyStatusAck(false, '', '非法状态更新请求');
    return;
  }

  // P1-5：仅允许 merchant 角色更新订单状态，且严禁凭空为不存在的 order_sn 造单
  if (session.role !== 'merchant') {
    log('WARN', `非商户角色越权改单被拦截: ${session.id} role=${session.role} sn=${orderSn}`);
    replyStatusAck(false, '', '无权修改订单状态');
    return;
  }

  const existing = orderCache.get(orderSn);
  if (!existing) {
    log('WARN', `拒绝更新不存在的订单状态: ${session.id} store=${session.storeId} sn=${orderSn}`);
    replyStatusAck(false, '', '订单不存在');
    return;
  }

  const sourceStoreId = existing.sourceStoreId || msg.source_store_id || payload.source_store_id || '';
  const targetStoreId = existing.targetStoreId || session.storeId;

  if (existing.targetStoreId !== session.storeId) {
    log('WARN', `越权状态修改被拦截: ${session.id} store=${session.storeId} orderTarget=${existing.targetStoreId}`);
    replyStatusAck(false, '', '无权修改其他商户订单');
    return;
  }

  if (existing.status === 'Accepted' || existing.status === 'Rejected' || existing.status === 'Cancelled') {
    log('INFO', `终态锁拦截重复更新: sn=${orderSn} 当前=${existing.status} 请求=${newStatus}`);
    sendJson(session, buildEnvelope('order_status_update', {
      order_sn: orderSn,
      source_store_id: sourceStoreId,
      target_store_id: targetStoreId,
      status: existing.status,
      reject_reason: existing.data.reject_reason || '',
      cancel_reason: existing.data.cancel_reason || '',
      cancelled_at: existing.data.cancelled_at || 0,
      updated_at: existing.updatedAt
    }, {
      store_id: 'server',
      source_store_id: sourceStoreId,
      target_store_id: targetStoreId
    }));
    replyStatusAck(true, existing.status, '订单已处于终态，已同步最新状态');
    return;
  }

  const updatedAt = unixNow();
  existing.status = newStatus;
  existing.updatedAt = updatedAt;
  existing.data.status = newStatus;
  existing.data.reject_reason = rejectReason;
  existing.data.updated_at = updatedAt;
  if (newStatus === 'Accepted') {
    existing.data.accepted_at = updatedAt;
  } else if (newStatus === 'Rejected') {
    existing.data.refund_required_fen = Number(existing.data.total_amount_fen || 0);
  }
  appendOrderJournal(existing);

  const notifyMsg = buildEnvelope('order_status_update', {
    order_sn: orderSn,
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId,
    status: newStatus,
    reject_reason: rejectReason,
    operator: payload.operator || session.storeId,
    updated_at: updatedAt
  }, {
    msg_id: msg.msg_id || genMsgId(),
    store_id: session.storeId,
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId,
    role: session.role
  });

  let deliveredFrontdesk = 0;
  for (const client of clients.values()) {
    if (!client.authenticated) continue;
    const isSourceFrontdesk = sourceStoreId && client.storeId === sourceStoreId && (client.role === 'frontdesk' || client.role === 'viewer');
    const isSameMerchant = client.storeId === targetStoreId && client.role === 'merchant';
    if (isSourceFrontdesk || isSameMerchant) {
      if (sendJson(client, notifyMsg)) {
        if (isSourceFrontdesk) deliveredFrontdesk++;
      }
    }
  }

  log('INFO', `订单状态更新: sn=${orderSn} -> ${newStatus} 原因='${rejectReason}' 回传前台数=${deliveredFrontdesk}`);
  replyStatusAck(true, newStatus, '状态已落盘并广播');
}

function handleCallAlert(session, msg) {
  const dupAck = getIdempotentAck(session, msg);
  if (dupAck) {
    sendJson(session, dupAck);
    return;
  }

  const payload = msg.payload || {};
  // 严格限定仅前台角色可发呼叫，且强制锁定来源门店为 session.storeId，禁止跨店伪造
  if (session.role !== 'frontdesk') {
    log('WARN', `非前台角色越权发送呼叫提醒被拦截: ${session.id} role=${session.role} store=${session.storeId}`);
    const errAck = buildEnvelope('call_ack', {
      ref_msg_id: msg.msg_id || '',
      call_id: payload.call_id || '',
      delivered_count: 0,
      ok: false,
      message: '无权发送呼叫提醒'
    }, {
      store_id: 'server',
      source_store_id: session.storeId
    });
    saveIdempotentAck(session, msg, errAck);
    sendJson(session, errAck);
    return;
  }

  const storeId = session.storeId;

  const forwardMsg = buildEnvelope('call_alert', payload, {
    msg_id: msg.msg_id || genMsgId(),
    store_id: storeId,
    source_store_id: storeId,
    role: session.role
  });

  let delivered = 0;
  for (const client of clients.values()) {
    if (!client.authenticated) continue;
    if (client.id === session.id) continue;
    if (client.storeId === storeId && (client.role === 'frontdesk' || client.role === 'viewer')) {
      if (sendJson(client, forwardMsg)) delivered++;
    }
  }

  const ack = buildEnvelope('call_ack', {
    ref_msg_id: msg.msg_id || '',
    call_id: payload.call_id || '',
    delivered_count: delivered,
    ok: true
  }, {
    store_id: 'server',
    source_store_id: storeId
  });
  saveIdempotentAck(session, msg, ack);
  sendJson(session, ack);
}

/** 处理合作商户手动触发的「已出餐（通知前台自提）」事件（不改变 Accepted 终态与财务结算） */
function handleOrderReady(session, msg) {
  const dupAck = getIdempotentAck(session, msg);
  if (dupAck) {
    sendJson(session, dupAck);
    return;
  }

  const payload = msg.payload || {};
  const orderSn = String(payload.order_sn || '').trim();
  const replyReadyAck = (ok, message) => {
    const ack = buildEnvelope('order_ready_ack', {
      ref_msg_id: msg.msg_id || '',
      order_sn: orderSn,
      ok: ok,
      message: message || ''
    }, {
      store_id: 'server',
      source_store_id: session.storeId
    });
    saveIdempotentAck(session, msg, ack);
    sendJson(session, ack);
  };

  if (!orderSn) {
    replyReadyAck(false, '缺少 order_sn');
    return;
  }

  if (session.role !== 'merchant') {
    log('WARN', `非商户角色越权触发已出餐被拦截: ${session.id} role=${session.role} sn=${orderSn}`);
    replyReadyAck(false, '无权标记已出餐');
    return;
  }

  const existing = orderCache.get(orderSn);
  if (!existing) {
    log('WARN', `拒绝标记不存在的订单已出餐: ${session.id} store=${session.storeId} sn=${orderSn}`);
    replyReadyAck(false, '订单不存在');
    return;
  }
  if (existing.targetStoreId !== session.storeId) {
    log('WARN', `跨店越权标记已出餐被拦截: ${session.id} store=${session.storeId} orderTarget=${existing.targetStoreId}`);
    replyReadyAck(false, '无权标记其他商户订单');
    return;
  }
  if (existing.status !== 'Accepted') {
    log('INFO', `订单尚未接单，忽略已出餐请求: sn=${orderSn} status=${existing.status}`);
    replyReadyAck(false, '仅已接单订单可标记已出餐');
    return;
  }
  if (existing.data.ready_at && Number(existing.data.ready_at) > 0) {
    replyReadyAck(true, '订单已标记过出餐');
    return;
  }

  const readyAt = unixNow();
  existing.data.ready_at = readyAt;
  existing.data.updated_at = readyAt;
  existing.updatedAt = readyAt;
  appendOrderJournal(existing);

  const sourceStoreId = existing.sourceStoreId || '';
  const targetStoreId = existing.targetStoreId || session.storeId;
  const notifyMsg = buildEnvelope('order_ready', {
    order_sn: orderSn,
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId,
    merchant_name: existing.data.merchant_name || targetStoreId,
    computer_name: existing.data.computer_name || '',
    ready_at: readyAt,
    operator: payload.operator || session.storeId
  }, {
    msg_id: msg.msg_id || genMsgId(),
    store_id: session.storeId,
    source_store_id: sourceStoreId,
    target_store_id: targetStoreId,
    role: session.role
  });

  let delivered = 0;
  for (const client of clients.values()) {
    if (!client.authenticated) continue;
    const isSourceFrontdesk = sourceStoreId && client.storeId === sourceStoreId && (client.role === 'frontdesk' || client.role === 'viewer');
    const isSameMerchant = client.storeId === targetStoreId && client.role === 'merchant';
    if (isSourceFrontdesk || isSameMerchant) {
      if (sendJson(client, notifyMsg) && isSourceFrontdesk) delivered++;
    }
  }
  log('INFO', `订单已出餐通知: sn=${orderSn} merchant=${targetStoreId} 回传前台数=${delivered}`);
  replyReadyAck(true, '已出餐通知已落盘并广播');
}

/** 统一的前台强制取消/退单函数（支持取消 Pending 或 Accepted 订单，强推商户停止制作并剔除账目） */
function cancelOrderFromFrontdesk(sourceStoreId, orderSn, reason, extra) {
  const opts = extra || {};
  const cleanSn = String(orderSn || '').trim();
  if (!cleanSn) {
    return { ok: false, statusCode: 400, message: '缺少 order_sn' };
  }
  const existing = orderCache.get(cleanSn);
  if (!existing) {
    return { ok: false, statusCode: 404, message: `未找到订单：${cleanSn}` };
  }
  if (existing.sourceStoreId && sourceStoreId && existing.sourceStoreId !== sourceStoreId && !opts.allowAdmin) {
    return { ok: false, statusCode: 403, message: '无权取消其他门店的订单' };
  }
  if (existing.status === 'Cancelled') {
    return {
      ok: true,
      alreadyCancelled: true,
      was_accepted: Boolean(existing.data.was_accepted),
      status: 'Cancelled',
      delivered_count: 0,
      order: existing.data,
      message: '订单已处于取消状态'
    };
  }
  if (existing.status === 'Rejected') {
    return { ok: false, statusCode: 409, message: '订单已被商户拒单，无需再取消' };
  }

  const wasAccepted = existing.status === 'Accepted';
  const nowSec = unixNow();
  // 内控防舞弊锁：商户接单超过规定时间窗后，禁止普通前台单方面取消抹账（必须由老板 adminToken 冲正）
  if (wasAccepted && !opts.allowAdmin) {
    const cancelWinSec = config.frontdeskCancelAcceptedWindowSec !== undefined
      ? Math.max(0, Number(config.frontdeskCancelAcceptedWindowSec))
      : 300;
    const acceptedBaseTs = Number(existing.data.accepted_at || existing.updatedAt || existing.data.created_at || nowSec);
    const acceptedAge = nowSec - acceptedBaseTs;
    if (cancelWinSec >= 0 && acceptedAge > cancelWinSec) {
      const winMin = Math.max(1, Math.round(cancelWinSec / 60));
      return {
        ok: false,
        statusCode: 403,
        code: 'CANCEL_WINDOW_EXPIRED',
        message: `商户接单已超过 ${winMin} 分钟，禁止前台单方面取消抹账；如需冲正请联系老板在总控后台操作`
      };
    }
  }

  const cancelledAt = nowSec;
  const cleanReason = String(reason || '').trim().slice(0, 120) || '前台取消订单';
  existing.status = 'Cancelled';
  existing.updatedAt = cancelledAt;
  existing.data.status = 'Cancelled';
  existing.data.was_accepted = wasAccepted;
  existing.data.cancel_reason = cleanReason;
  existing.data.cancelled_at = cancelledAt;
  existing.data.cancelled_by = opts.allowAdmin ? 'admin' : (opts.operator || sourceStoreId || 'frontdesk');
  existing.data.refund_required_fen = Number(existing.data.total_amount_fen || 0);
  existing.data.updated_at = cancelledAt;
  appendOrderJournal(existing);

  const srcId = existing.sourceStoreId || sourceStoreId || '';
  const tgtId = existing.targetStoreId || '';
  const notifyMsg = buildEnvelope('order_cancelled', {
    order_sn: cleanSn,
    source_store_id: srcId,
    target_store_id: tgtId,
    merchant_name: existing.data.merchant_name || tgtId,
    computer_name: existing.data.computer_name || '',
    was_accepted: wasAccepted,
    cancel_reason: cleanReason,
    cancelled_at: cancelledAt,
    operator: opts.operator || srcId || 'frontdesk'
  }, {
    msg_id: opts.msgId || genMsgId(),
    store_id: srcId || 'server',
    source_store_id: srcId,
    target_store_id: tgtId,
    role: 'frontdesk'
  });

  let deliveredMerchant = 0;
  let deliveredFrontdesk = 0;
  for (const client of clients.values()) {
    if (!client.authenticated) continue;
    const isTargetMerchant = tgtId && client.storeId === tgtId && (client.role === 'merchant' || client.role === 'viewer');
    const isSourceFrontdesk = srcId && client.storeId === srcId && (client.role === 'frontdesk' || client.role === 'viewer');
    if (isTargetMerchant || isSourceFrontdesk) {
      if (sendJson(client, notifyMsg)) {
        if (isTargetMerchant && client.role === 'merchant') deliveredMerchant++;
        if (isSourceFrontdesk && client.role === 'frontdesk') deliveredFrontdesk++;
      }
    }
  }

  log('INFO', `前台取消订单: sn=${cleanSn} 原状态=${wasAccepted ? 'Accepted' : 'Pending'} 原因='${cleanReason}' 通知商户数=${deliveredMerchant} 回传前台数=${deliveredFrontdesk}`);

  // 若是已接单取消或商户当前离线，异步触发商户微信/群机器人紧急停单推送
  const cancelRule = tgtId ? currentRules.find((r) => r.TargetStoreId === tgtId) : null;
  if (cancelRule && (wasAccepted || deliveredMerchant === 0)) {
    const rtMode = normalizeRealtimePushMode(cancelRule.RealtimePushMode);
    if (rtMode !== 'off') {
      dailyReport.notifyMerchantRealtimeEvent(cancelRule, 'order_cancelled', existing.data).catch(() => {});
    }
  }

  if (wasAccepted && deliveredMerchant === 0 && tgtId) {
    const mName = cancelRule ? cancelRule.MerchantName : (existing.data.merchant_name || tgtId);
    sendWebhookAlert(
      `cancel_offline:${tgtId}`,
      `已接单取消未实时送达：${mName}`,
      `单号：${cleanSn}\n机位：${existing.data.computer_name || '吧台'}\n原因：${cleanReason}\n商户当前离线，请立即电话通知停止制作！`
    );
  }

  return {
    ok: true,
    alreadyCancelled: false,
    was_accepted: wasAccepted,
    status: 'Cancelled',
    delivered_count: deliveredMerchant,
    order: existing.data,
    message: deliveredMerchant > 0
      ? (wasAccepted ? '已向商户强推取消指令（提醒停止制作）' : '已通知商户取消该待接单')
      : '已标记取消（商户当前离线，请人工确认停止制作）'
  };
}

/** 处理网吧前台发送的 order_cancel 指令 */
function handleOrderCancel(session, msg) {
  const dupAck = getIdempotentAck(session, msg);
  if (dupAck) {
    sendJson(session, dupAck);
    return;
  }

  const payload = msg.payload || {};
  const orderSn = String(payload.order_sn || '').trim();
  const reason = String(payload.cancel_reason || payload.reason || '').trim();

  if (session.role !== 'frontdesk') {
    log('WARN', `非前台角色越权取消订单被拦截: ${session.id} role=${session.role} sn=${orderSn}`);
    const errAck = buildEnvelope('order_cancel_ack', {
      ref_msg_id: msg.msg_id || '',
      order_sn: orderSn,
      ok: false,
      delivered_count: 0,
      message: '无权取消订单（仅前台可发起）'
    });
    saveIdempotentAck(session, msg, errAck);
    sendJson(session, errAck);
    return;
  }

  const res = cancelOrderFromFrontdesk(session.storeId, orderSn, reason, {
    msgId: msg.msg_id,
    operator: payload.operator || session.storeId
  });
  const ack = buildEnvelope('order_cancel_ack', {
    ref_msg_id: msg.msg_id || '',
    order_sn: orderSn,
    ok: res.ok,
    was_accepted: Boolean(res.was_accepted),
    delivered_count: res.delivered_count || 0,
    message: res.message
  }, {
    store_id: 'server',
    source_store_id: session.storeId
  });
  saveIdempotentAck(session, msg, ack);
  sendJson(session, ack);
}

/** 统一的前台待退款核销确认函数（解决收银资金流与信息流割裂漏退风险） */
function confirmOrderRefund(sourceStoreId, orderSn, operator, allowAdmin) {
  const cleanSn = String(orderSn || '').trim();
  if (!cleanSn) return { ok: false, statusCode: 400, message: '缺少 order_sn' };
  const existing = orderCache.get(cleanSn);
  if (!existing) return { ok: false, statusCode: 404, message: `未找到订单：${cleanSn}` };
  if (existing.sourceStoreId && sourceStoreId && existing.sourceStoreId !== sourceStoreId && !allowAdmin) {
    return { ok: false, statusCode: 403, message: '无权核销其他门店的订单退款' };
  }
  const reqFen = Number(existing.data.refund_required_fen || 0);
  if (existing.status !== 'Rejected' && existing.status !== 'Cancelled' && reqFen <= 0) {
    return { ok: false, statusCode: 400, message: '该订单当前无需退款核销' };
  }
  if (existing.data.refund_confirmed_at && Number(existing.data.refund_confirmed_at) > 0) {
    return { ok: true, alreadyConfirmed: true, order: existing.data, message: '该订单此前已确认退清' };
  }

  const confirmedAt = unixNow();
  const cleanOp = String(operator || sourceStoreId || 'frontdesk').trim().slice(0, 60);
  existing.data.refund_required_fen = reqFen > 0 ? reqFen : Number(existing.data.total_amount_fen || 0);
  existing.data.refund_confirmed_at = confirmedAt;
  existing.data.refund_confirmed_by = cleanOp;
  existing.data.updated_at = confirmedAt;
  existing.updatedAt = confirmedAt;
  appendOrderJournal(existing);

  const srcId = existing.sourceStoreId || sourceStoreId || '';
  const notifyMsg = buildEnvelope('order_refund_confirmed', {
    order_sn: cleanSn,
    source_store_id: srcId,
    refund_required_fen: existing.data.refund_required_fen,
    refund_confirmed_at: confirmedAt,
    refund_confirmed_by: cleanOp
  }, {
    store_id: 'server',
    source_store_id: srcId,
    role: 'server'
  });
  for (const client of clients.values()) {
    if (client.authenticated && srcId && client.storeId === srcId && (client.role === 'frontdesk' || client.role === 'viewer')) {
      sendJson(client, notifyMsg);
    }
  }
  log('INFO', `前台已确认退款核销: sn=${cleanSn} 金额分=${existing.data.refund_required_fen} 经手=${cleanOp}`);
  return { ok: true, alreadyConfirmed: false, order: existing.data, message: '已确认向顾客退清款项' };
}

/** 处理 WS order_refund_confirm 消息 */
function handleOrderRefundConfirm(session, msg) {
  const dupAck = getIdempotentAck(session, msg);
  if (dupAck) {
    sendJson(session, dupAck);
    return;
  }
  const payload = msg.payload || {};
  const orderSn = String(payload.order_sn || '').trim();
  if (session.role !== 'frontdesk') {
    const errAck = buildEnvelope('order_refund_ack', {
      ref_msg_id: msg.msg_id || '',
      order_sn: orderSn,
      ok: false,
      message: '仅前台可确认退款核销'
    });
    saveIdempotentAck(session, msg, errAck);
    sendJson(session, errAck);
    return;
  }
  const res = confirmOrderRefund(session.storeId, orderSn, payload.operator || session.storeId, false);
  const ack = buildEnvelope('order_refund_ack', {
    ref_msg_id: msg.msg_id || '',
    order_sn: orderSn,
    ok: res.ok,
    message: res.message
  }, {
    store_id: 'server',
    source_store_id: session.storeId
  });
  saveIdempotentAck(session, msg, ack);
  sendJson(session, ack);
}

/** 校验老板总控后台管理接口 Token（严格仅认 adminToken，恒定时间比对） */
function isAdminAuthorized(req, reqUrl) {
  const token = (req.headers['x-auth-token'] || reqUrl.searchParams.get('token') || '').trim();
  const adminTok = getEffectiveAdminToken();
  return safeTokenEqual(token, adminTok);
}

/** 判断 store_id 是否为已注册的合作商户 */
function isRegisteredMerchant(storeId) {
  const id = String(storeId || '').trim();
  return Boolean(id && currentRules.some((r) => r.TargetStoreId === id));
}

/** 统一校验合作商户密钥（启用独立 adminToken 时禁止未注册商户或无专属密钥回退使用前台 authToken） */
function isMerchantTokenAllowed(cleanToken, storeId) {
  const token = String(cleanToken || '').trim();
  if (!token) return false;
  const adminTok = getEffectiveAdminToken();
  if (safeTokenEqual(token, adminTok)) return true;
  if (!isRegisteredMerchant(storeId)) return false;
  const merchTok = getMerchantTokenForStore(storeId);
  if (merchTok) return safeTokenEqual(token, merchTok);
  // 正式三级密钥模式下严禁回退前台 authToken；仅兼容旧单密钥调试模式
  if (hasDedicatedAdminToken()) return false;
  return safeTokenEqual(token, config.authToken);
}

/** 校验指定合作商户只读对账 API Token（允许老板 adminToken 或该商户专属 MerchantToken） */
function isMerchantAuthorized(req, reqUrl, storeId) {
  const token = (req.headers['x-auth-token'] || reqUrl.searchParams.get('token') || '').trim();
  return isMerchantTokenAllowed(token, storeId);
}

function sendJsonResponse(res, statusCode, obj) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function sendDownloadAuthErrorHtml(res, statusCode, message) {
  const safe = String(message || '鉴权失败').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(`<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>导出失败</title></head><body style="font-family:sans-serif;padding:24px;"><p>${safe}</p><script>alert(${JSON.stringify(message || '鉴权失败')});history.back();</script></body></html>`);
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('Invalid form body'));
      }
    });
    req.on('error', reject);
  });
}

function readJsonBody(req, maxBytes) {
  const limit = maxBytes || MAX_BODY_BYTES;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 将 YYYY-MM 展开为该月起止日期（自动兼容平闰年 2 月） */
function resolveMonthRange(monthStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthStr || '').trim());
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const mon = parseInt(m[2], 10);
  if (mon < 1 || mon > 12) return null;
  const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return {
    month: `${year}-${pad(mon)}`,
    from: `${year}-${pad(mon)}-01`,
    to: `${year}-${pad(mon)}-${pad(lastDay)}`
  };
}

/** 按筛选条件查询历史订单并生成统计摘要（支持按 month=YYYY-MM 整月筛选） */
function queryOrders(searchParams) {
  const monthParam = (searchParams.get('month') || '').trim();
  let fromDate = (searchParams.get('from') || '').trim();
  let toDate = (searchParams.get('to') || '').trim();
  let resolvedMonth = '';

  if (monthParam && !fromDate && !toDate) {
    const range = resolveMonthRange(monthParam);
    if (range) {
      fromDate = range.from;
      toDate = range.to;
      resolvedMonth = range.month;
    }
  } else if (monthParam) {
    const range = resolveMonthRange(monthParam);
    if (range) resolvedMonth = range.month;
  }

  const merchant = (searchParams.get('merchant') || '').trim();
  const status = (searchParams.get('status') || '').trim();
  const q = (searchParams.get('q') || '').trim().toLowerCase();

  // 合并内存缓存与命中的按月归档文件（保证超 maxCachedOrders 淘汰的历史账单依然完整可查）
  const matchedMap = new Map();
  const processEntry = (entry) => {
    if (!entry || !entry.data || !entry.data.order_sn) return;
    const o = entry.data;
    const dStr = formatDateLocal(o.created_at || entry.updatedAt);
    if (fromDate && dStr < fromDate) return;
    if (toDate && dStr > toDate) return;
    if (merchant && entry.targetStoreId !== merchant) return;
    if (status && entry.status !== status) return;

    if (q) {
      const itemsText = (o.items || []).map((it) => it.name || '').join(' ');
      const haystack = [o.order_sn, o.parent_order_sn, o.computer_name, o.merchant_name_snapshot, o.merchant_name, entry.targetStoreId, itemsText, o.remark, o.reject_reason, o.cancel_reason]
        .join(' ')
        .toLowerCase();
      if (haystack.indexOf(q) < 0) return;
    }

    matchedMap.set(o.order_sn, Object.assign({}, o, {
      status: entry.status,
      source_store_id: entry.sourceStoreId,
      target_store_id: entry.targetStoreId,
      updated_at: entry.updatedAt
    }));
  };

  if (archivedMonths.size > 0) {
    const fromMonth = fromDate ? fromDate.slice(0, 7) : '';
    const toMonth = toDate ? toDate.slice(0, 7) : '';
    for (const mStr of archivedMonths) {
      if (fromMonth && mStr < fromMonth) continue;
      if (toMonth && mStr > toMonth) continue;
      const archPath = getOrderArchivePath(mStr);
      if (!fs.existsSync(archPath)) continue;
      try {
        forEachJsonlLineSync(archPath, (line) => {
          try {
            processEntry(JSON.parse(line));
          } catch (e) {}
        });
      } catch (err) {
        log('WARN', `读取归档订单文件失败 ${archPath}: ${err.message}`);
      }
    }
  }

  for (const entry of orderCache.values()) {
    processEntry(entry);
  }

  const items = Array.from(matchedMap.values());
  let acceptedCount = 0;
  let rejectedCount = 0;
  let cancelledCount = 0;
  let pendingCount = 0;
  let acceptedAmountFen = 0;

  for (const row of items) {
    if (row.status === 'Accepted') {
      acceptedCount++;
      acceptedAmountFen += Number(row.total_amount_fen || 0);
    } else if (row.status === 'Rejected') {
      rejectedCount++;
    } else if (row.status === 'Cancelled') {
      cancelledCount++;
    } else {
      pendingCount++;
    }
  }

  items.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));

  return {
    orders: items,
    period: {
      month: resolvedMonth,
      from: fromDate,
      to: toDate
    },
    summary: {
      total_count: items.length,
      accepted_count: acceptedCount,
      rejected_count: rejectedCount,
      cancelled_count: cancelledCount,
      pending_count: pendingCount,
      accepted_amount_fen: acceptedAmountFen
    }
  };
}

/** 从订单列表中提取按月查询的切片分页响应（不传 limit 时返回全量，保持向后兼容） */
function applyOrderPagination(orders, searchParams) {
  const totalMatched = Array.isArray(orders) ? orders.length : 0;
  const rawLimit = searchParams.get('limit');
  if (rawLimit === null || rawLimit === undefined || String(rawLimit).trim() === '') {
    return { orders, total_matched: totalMatched, limit: 0, offset: 0 };
  }
  const limit = Math.max(1, Math.min(2000, parseInt(rawLimit, 10) || 300));
  const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0);
  return {
    orders: orders.slice(offset, offset + limit),
    total_matched: totalMatched,
    limit,
    offset
  };
}

/**
 * 为月度结算汇总挂载已登记的月结结清状态（data/settlements.json）
 */
function attachSettledRecords(settlement, monthStr) {
  if (!settlement || !Array.isArray(settlement.by_merchant) || !monthStr) return settlement;
  for (const m of settlement.by_merchant) {
    const key = `${monthStr}|${m.store_id}`;
    const rec = settlementsState[key];
    m.settled_record = (rec && rec.settled) ? rec : null;
  }
  return settlement;
}

/**
 * 计算按月/按商户的抽成后实结汇总（支持订单时点抽成快照、删除商户不归零、全程「分」整数运算）。
 * @param {Array} orders 订单列表（仅统计 status === 'Accepted' 已接单订单）
 * @param {object|null} overrideSpecOrNull 仅老板端试算允许传入 { type, rate, perOrderYuan }；商户端必须传 null
 */
function buildSettlementSummary(orders, overrideSpecOrNull) {
  const map = new Map();
  const hasOverride = overrideSpecOrNull !== null && overrideSpecOrNull !== undefined && typeof overrideSpecOrNull === 'object';

  for (const o of orders) {
    if (o.status !== 'Accepted') continue;
    const storeId = String(o.target_store_id || '').trim() || 'unknown';
    const matchedRule = currentRules.find((r) => r.TargetStoreId === storeId);
    const merchantName = o.merchant_name_snapshot || o.merchant_name || (matchedRule ? matchedRule.MerchantName : storeId);

    // 优先使用订单创建时冻结的抽成快照，仅兼容旧版无快照订单时回退读取当前规则
    const hasSnapshot = Boolean(o.commission_snapshot_at);
    const cType = hasOverride
      ? normalizeCommissionType(overrideSpecOrNull.type)
      : (hasSnapshot
          ? normalizeCommissionType(o.commission_type_snapshot)
          : (matchedRule ? normalizeCommissionType(matchedRule.CommissionType) : 'percent'));
    const cRate = hasOverride
      ? (Number(overrideSpecOrNull.rate) || 0)
      : (hasSnapshot
          ? (Number(o.commission_rate_snapshot) || 0)
          : (matchedRule ? (Number(matchedRule.CommissionRate) || 0) : 0));
    const cPerYuan = hasOverride
      ? (Number(overrideSpecOrNull.perOrderYuan) || 0)
      : (hasSnapshot
          ? (Number(o.commission_per_order_yuan_snapshot) || 0)
          : (matchedRule ? (Number(matchedRule.CommissionPerOrderYuan) || 0) : 0));

    const orderGrossFen = Math.max(0, Math.round(Number(o.total_amount_fen || 0)));
    let orderCommFen;
    if (cType === 'cost_price') {
      // 供货底价差额模式：应结商户 = sum(供货底价快照 * 数量)，平台抽成 = 成交额 - 应结商户
      const rawItems = Array.isArray(o.items) ? o.items : [];
      let orderNetFen = 0;
      for (const it of rawItems) {
        const qty = Math.max(1, parseInt(it.amount, 10) || 1);
        const unitSell = Math.max(0, Math.round(Number(it.unit_price_fen || 0)));
        const snapCost = it.cost_price_fen_snapshot !== undefined ? Math.max(0, Math.round(Number(it.cost_price_fen_snapshot))) : unitSell;
        orderNetFen += Math.min(unitSell, snapCost) * qty;
      }
      orderNetFen = Math.min(orderGrossFen, orderNetFen);
      orderCommFen = Math.max(0, orderGrossFen - orderNetFen);
    } else if (cType === 'per_order') {
      const perOrderFen = Math.round(cPerYuan * 100);
      orderCommFen = Math.min(orderGrossFen, perOrderFen);
    } else {
      orderCommFen = Math.round((orderGrossFen * cRate) / 100);
    }
    const orderLabel = formatCommissionLabel(cType, cRate, cPerYuan);

    const prev = map.get(storeId) || {
      store_id: storeId,
      merchant_name: merchantName,
      accepted_count: 0,
      gross_amount_fen: 0,
      commission_amount_fen: 0,
      commission_type: cType,
      commission_rate: cRate,
      commission_per_order_yuan: cPerYuan,
      labelsSet: new Set()
    };
    prev.accepted_count++;
    prev.gross_amount_fen += orderGrossFen;
    prev.commission_amount_fen += orderCommFen;
    prev.labelsSet.add(orderLabel);
    map.set(storeId, prev);
  }

  const byMerchant = [];
  let totalAccepted = 0;
  let totalGross = 0;
  let totalComm = 0;
  let totalNet = 0;

  for (const item of map.values()) {
    const netFen = item.gross_amount_fen - item.commission_amount_fen;
    const labels = Array.from(item.labelsSet);
    const commLabel = labels.length === 1 ? labels[0] : `分时点阶梯(${labels.join(' / ')})`;
    byMerchant.push({
      store_id: item.store_id,
      merchant_name: item.merchant_name,
      accepted_count: item.accepted_count,
      gross_amount_fen: item.gross_amount_fen,
      commission_type: item.commission_type,
      commission_rate: item.commission_rate,
      commission_per_order_yuan: item.commission_per_order_yuan,
      commission_label: commLabel,
      commission_amount_fen: item.commission_amount_fen,
      net_settlement_fen: netFen
    });
    totalAccepted += item.accepted_count;
    totalGross += item.gross_amount_fen;
    totalComm += item.commission_amount_fen;
    totalNet += netFen;
  }

  byMerchant.sort((a, b) => b.gross_amount_fen - a.gross_amount_fen);

  return {
    by_merchant: byMerchant,
    totals: {
      accepted_count: totalAccepted,
      gross_amount_fen: totalGross,
      commission_amount_fen: totalComm,
      net_settlement_fen: totalNet
    }
  };
}

function csvCell(v) {
  let s = String(v === null || v === undefined ? '' : v).replace(/\r?\n/g, ' ');
  // 防止 Excel / WPS 打开 CSV 时触发公式注入（=、+、@ 或非纯数字开头的 -）
  const trimmed = s.trimStart();
  if (trimmed.length > 0) {
    const ch = trimmed[0];
    if (ch === '=' || ch === '+' || ch === '@' || (ch === '-' && !/^-\d+(\.\d+)?$/.test(trimmed))) {
      s = "'" + s;
    }
  }
  if (/[",]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/** 统计已接单成交菜品的销量与成交金额（按基础菜品名聚合，去掉 [口味:...] 便于总账核对） */
function buildDishStats(orders) {
  const map = new Map();
  for (const o of orders) {
    if (o.status !== 'Accepted') continue;
    const items = Array.isArray(o.items) ? o.items : [];
    for (const it of items) {
      let baseName = String(it.name || '').trim();
      const idx = baseName.indexOf('[');
      if (idx > 0) baseName = baseName.slice(0, idx).trim();
      if (!baseName) continue;
      const qty = Math.max(1, parseInt(it.amount, 10) || 1);
      const amtFen = Number(it.unit_price_fen || 0) * qty;
      const prev = map.get(baseName) || { name: baseName, qty: 0, amount_fen: 0 };
      prev.qty += qty;
      prev.amount_fen += amtFen;
      map.set(baseName, prev);
    }
  }
  return Array.from(map.values()).sort((a, b) => (b.qty - a.qty) || (b.amount_fen - a.amount_fen));
}

/** 来源门店 ID 转中文展示名（底层路由 ID 保持不变） */
function formatSourceStoreName(storeId) {
  const id = String(storeId || '').trim();
  if (!id) return '';
  if (config.sourceStoreNames && config.sourceStoreNames[id]) {
    return String(config.sourceStoreNames[id]);
  }
  const defaults = {
    store_front_01: '示例前台门店'
  };
  return defaults[id] || id;
}

/** 生成带 UTF-8 BOM 的 Excel 友好 CSV 字节流（底部附带月度抽成结算汇总） */
function buildOrdersCsvBuffer(orders, settlement, periodLabel) {
  const header = ['订单号', '下单时间', '来源门店', '机位', '合作商户ID', '合作商户名称', '菜品明细', '预计出餐(分)', '金额(元)', '状态', '备注', '拒单/取消原因'];
  const statusMap = { Accepted: '已接单', Rejected: '已拒单', Cancelled: '已取消', Pending: '待接单', Timeout: '超时' };
  const lines = [header.map(csvCell).join(',')];

  for (const o of orders) {
    const itemsText = (o.items || []).map((it) => `${it.name || ''}x${it.amount || 1}`).join('；');
    const yuan = (Number(o.total_amount_fen || 0) / 100).toFixed(2);
    const reasonText = o.status === 'Cancelled'
      ? (o.cancel_reason ? `取消:${o.cancel_reason}` : '前台取消')
      : (o.reject_reason || '');
    lines.push([
      '\t' + (o.order_sn || ''),
      formatDateTimeLocal(o.created_at),
      formatSourceStoreName(o.source_store_id),
      o.computer_name || '吧台',
      o.target_store_id || '',
      o.merchant_name || '',
      itemsText,
      o.estimated_prep_minutes || '',
      yuan,
      statusMap[o.status] || o.status,
      o.remark || '',
      reasonText
    ].map(csvCell).join(','));
  }

  if (settlement && settlement.totals) {
    lines.push('');
    lines.push(['月度抽成结算汇总', periodLabel || '全部期间'].map(csvCell).join(','));
    lines.push(['商户名称', '商户ID', '已接单笔数', '成交总额(元)', '抽成方式与标准', '网吧抽成(元)', '抽成后应结金额(元)'].map(csvCell).join(','));
    for (const m of (settlement.by_merchant || [])) {
      lines.push([
        m.merchant_name,
        m.store_id,
        m.accepted_count,
        (m.gross_amount_fen / 100).toFixed(2),
        m.commission_label || formatCommissionLabel(m.commission_type, m.commission_rate, m.commission_per_order_yuan),
        (m.commission_amount_fen / 100).toFixed(2),
        (m.net_settlement_fen / 100).toFixed(2)
      ].map(csvCell).join(','));
    }
    const t = settlement.totals;
    lines.push([
      '合计',
      '',
      t.accepted_count,
      (t.gross_amount_fen / 100).toFixed(2),
      '',
      (t.commission_amount_fen / 100).toFixed(2),
      (t.net_settlement_fen / 100).toFixed(2)
    ].map(csvCell).join(','));
  }

  return Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf8');
}

function formatPeriodLabel(period) {
  if (!period) return '全部期间';
  if (period.from && period.to) return `${period.from} 至 ${period.to}`;
  if (period.month) return period.month;
  if (period.from) return `${period.from} 起`;
  if (period.to) return `至 ${period.to}`;
  return '全部期间';
}

/** 清理文件名中的非法字符 */
function sanitizeFilePart(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim();
}

/** 构造兼容所有浏览器的 UTF-8 中文附件下载响应头 */
function buildAttachmentDisposition(asciiFallback, utf8FileName) {
  const safeAscii = String(asciiFallback || 'export.xlsx').replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(utf8FileName)}`;
}

/** 统一输出原生 .xlsx 下载响应 */
function sendXlsxResponse(res, buffer, asciiFallback, utf8FileName) {
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': buildAttachmentDisposition(asciiFallback, utf8FileName),
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store'
  });
  res.end(buffer);
}

/** 一次性 CSV 导出票据池（60 秒有效、单次消费即作废，兼具原生下载兼容性与零密钥泄露） */
const downloadTickets = new Map();

function issueDownloadTicket(scope, storeId) {
  const ticket = 'dlt_' + crypto.randomBytes(12).toString('hex');
  downloadTickets.set(ticket, {
    scope: scope,
    storeId: storeId || '',
    expiresAt: Date.now() + 60000,
    remaining: 3
  });
  return ticket;
}

function consumeDownloadTicket(ticket, expectedScope, expectedStoreId) {
  const t = String(ticket || '').trim();
  if (!t) return false;
  const info = downloadTickets.get(t);
  if (!info) return false;
  if (Date.now() > info.expiresAt) {
    downloadTickets.delete(t);
    return false;
  }
  if (info.scope !== expectedScope) return false;
  if (expectedScope === 'merchant' && info.storeId !== expectedStoreId) return false;
  info.remaining = (info.remaining || 1) - 1;
  if (info.remaining <= 0) {
    downloadTickets.delete(t);
  }
  return true;
}

/** 处理合作商户隔离只读对账 API（强制锁定 target_store_id === store_id，且强制忽略外部 commission_rate） */
async function handleMerchantApi(req, res, reqUrl) {
  const p = reqUrl.pathname;
  const ip = getClientIp(req);
  const earlyStoreId = (reqUrl.searchParams.get('store_id') || '').trim();
  const limitScope = earlyStoreId ? (`merchant:${earlyStoreId}`) : 'merchant';
  const lockedSec = isIpLocked(ip, limitScope);
  if (lockedSec > 0) {
    if (req.method === 'POST' && (p === '/api/merchant/orders.xlsx' || p === '/api/merchant/orders.csv')) {
      sendDownloadAuthErrorHtml(res, 429, `尝试次数过多，请 ${lockedSec} 秒后再试`);
    } else {
      sendJsonResponse(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
    }
    return;
  }

  // 同步原生 POST 表单 Excel (.xlsx) 导出：兼容所有浏览器、绕开 Blob 拦截与 FDM 二次抢票、URL 不暴露密钥
  if (p === '/api/merchant/orders.xlsx' && req.method === 'POST') {
    const form = await readFormBody(req);
    const storeId = (form.get('store_id') || reqUrl.searchParams.get('store_id') || '').trim();
    const formTok = (form.get('token') || req.headers['x-auth-token'] || '').trim();
    if (!storeId || !/^[a-zA-Z0-9_-]+$/.test(storeId)) {
      sendDownloadAuthErrorHtml(res, 400, '缺少或无效的商户编号');
      return;
    }
    const fScope = `merchant:${storeId}`;
    const fLock = isIpLocked(ip, fScope);
    if (fLock > 0) {
      sendDownloadAuthErrorHtml(res, 429, `尝试次数过多，请 ${fLock} 秒后再试`);
      return;
    }
    const ok = isMerchantTokenAllowed(formTok, storeId);
    if (!ok) {
      recordAuthFailure(ip, fScope);
      sendDownloadAuthErrorHtml(res, 401, '导出失败：请填写正确的商户专属密钥');
      return;
    }
    clearAuthFailure(ip, fScope);

    const matchedRule = currentRules.find((r) => r.TargetStoreId === storeId);
    const merchantName = matchedRule ? matchedRule.MerchantName : storeId;
    const configuredType = matchedRule ? normalizeCommissionType(matchedRule.CommissionType) : 'percent';
    const configuredRate = matchedRule ? (matchedRule.CommissionRate || 0) : 0;
    const configuredPerYuan = matchedRule ? (matchedRule.CommissionPerOrderYuan || 0) : 0;
    const configuredLabel = formatCommissionLabel(configuredType, configuredRate, configuredPerYuan);
  const configuredDelivery = normalizeDeliveryMethod(matchedRule ? matchedRule.DeliveryMethod : '');

    const isolatedParams = new URLSearchParams();
    isolatedParams.set('merchant', storeId);
    for (const key of ['month', 'from', 'to', 'status', 'q']) {
      const v = (form.get(key) || '').trim();
      if (v) isolatedParams.set(key, v);
    }
    // 严格传入 null，强制忽略任何外部抽成参数
    const result = queryOrders(isolatedParams);
    const settlement = buildSettlementSummary(result.orders, null);
    const xlsxBytes = buildOrdersXlsxBuffer({
      mode: 'merchant',
      brandName: config.brandName || '跨店点单',
      orders: result.orders,
      settlement: settlement,
      dishStats: buildDishStats(result.orders),
      periodLabel: formatPeriodLabel(result.period),
      exportedAt: formatDateTimeLocal(unixNow()),
      storeId: storeId,
      merchantName: merchantName,
      commissionLabel: configuredLabel,
      formatDateTime: formatDateTimeLocal,
      formatSourceStoreName: formatSourceStoreName
    });
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    const safeName = sanitizeFilePart(merchantName || storeId);
    sendXlsxResponse(res, xlsxBytes, `merchant-${storeId}-${fileTag}.xlsx`, `${sanitizeFilePart(config.brandName || '跨店点单')}_${safeName}_月度对账单_${fileTag}.xlsx`);
    return;
  }

  // 同步原生 POST 表单 CSV 导出：兼容所有浏览器、绕开 Blob 拦截与 FDM 二次抢票、URL 不暴露密钥
  if (p === '/api/merchant/orders.csv' && req.method === 'POST') {
    const form = await readFormBody(req);
    const storeId = (form.get('store_id') || reqUrl.searchParams.get('store_id') || '').trim();
    const formTok = (form.get('token') || req.headers['x-auth-token'] || '').trim();
    if (!storeId || !/^[a-zA-Z0-9_-]+$/.test(storeId)) {
      sendDownloadAuthErrorHtml(res, 400, '缺少或无效的商户编号');
      return;
    }
    const fScope = `merchant:${storeId}`;
    const fLock = isIpLocked(ip, fScope);
    if (fLock > 0) {
      sendDownloadAuthErrorHtml(res, 429, `尝试次数过多，请 ${fLock} 秒后再试`);
      return;
    }
    const ok = isMerchantTokenAllowed(formTok, storeId);
    if (!ok) {
      recordAuthFailure(ip, fScope);
      sendDownloadAuthErrorHtml(res, 401, '导出失败：请填写正确的商户专属密钥');
      return;
    }
    clearAuthFailure(ip, fScope);

    const isolatedParams = new URLSearchParams();
    isolatedParams.set('merchant', storeId);
    for (const key of ['month', 'from', 'to', 'status', 'q']) {
      const v = (form.get(key) || '').trim();
      if (v) isolatedParams.set(key, v);
    }
    // 严格传入 null，强制忽略任何外部抽成参数
    const result = queryOrders(isolatedParams);
    const settlement = buildSettlementSummary(result.orders, null);
    const csvBytes = buildOrdersCsvBuffer(result.orders, settlement, formatPeriodLabel(result.period));
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="merchant-${storeId}-${fileTag}.csv"`,
      'Cache-Control': 'no-store'
    });
    res.end(csvBytes);
    return;
  }

  const storeId = (reqUrl.searchParams.get('store_id') || '').trim();
  if (!storeId || !/^[a-zA-Z0-9_-]+$/.test(storeId)) {
    sendJsonResponse(res, 400, { ok: false, error: '缺少或无效的 store_id 参数' });
    return;
  }

  if (p === '/api/merchant/export-ticket' && req.method === 'POST') {
    if (!isMerchantAuthorized(req, reqUrl, storeId)) {
      recordAuthFailure(ip, limitScope);
      sendJsonResponse(res, 401, { ok: false, error: '鉴权失败，请填写该商户专属密钥' });
      return;
    }
    clearAuthFailure(ip, limitScope);
    const ticket = issueDownloadTicket('merchant', storeId);
    sendJsonResponse(res, 200, { ok: true, dl_ticket: ticket });
    return;
  }

  const csvTicketOk = ((p === '/api/merchant/orders.csv' || p === '/api/merchant/orders.xlsx') && req.method === 'GET')
    ? consumeDownloadTicket(reqUrl.searchParams.get('dl_ticket'), 'merchant', storeId)
    : false;

  if (!csvTicketOk) {
    if (!isMerchantAuthorized(req, reqUrl, storeId)) {
      recordAuthFailure(ip, limitScope);
      sendJsonResponse(res, 401, { ok: false, error: '鉴权失败，请填写该商户专属密钥' });
      return;
    }
    clearAuthFailure(ip, limitScope);
  }

  const matchedRule = currentRules.find((r) => r.TargetStoreId === storeId);
  const merchantName = matchedRule ? matchedRule.MerchantName : storeId;
  const configuredType = matchedRule ? normalizeCommissionType(matchedRule.CommissionType) : 'percent';
  const configuredRate = matchedRule ? (matchedRule.CommissionRate || 0) : 0;
  const configuredPerYuan = matchedRule ? (matchedRule.CommissionPerOrderYuan || 0) : 0;
  const configuredLabel = formatCommissionLabel(configuredType, configuredRate, configuredPerYuan);
  const configuredDelivery = normalizeDeliveryMethod(matchedRule ? matchedRule.DeliveryMethod : '');

  // 强制覆写 merchant 参数为当前 store_id，严防跨商户越权查询及篡改任何抽成参数
  const isolatedParams = new URLSearchParams(reqUrl.searchParams.toString());
  isolatedParams.set('merchant', storeId);
  isolatedParams.delete('commission_type');
  isolatedParams.delete('commission_rate');
  isolatedParams.delete('commission_per_order');
  isolatedParams.delete('dl_ticket');

  if (p === '/api/merchant/pause' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const result = updateMerchantPauseState(storeId, body);
      if (!result.ok) {
        sendJsonResponse(res, 400, result);
        return;
      }
      sendJsonResponse(res, 200, result);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/merchant/orders' && req.method === 'GET') {
    const result = queryOrders(isolatedParams);
    // 严格传入 null，强制使用网吧总控台保存的抽成方式与标准，禁止商户端传参篡改
    const settlement = attachSettledRecords(buildSettlementSummary(result.orders, null), result.period.month);
    const paged = applyOrderPagination(result.orders, reqUrl.searchParams);
    sendJsonResponse(res, 200, {
      ok: true,
      brand_name: config.brandName || '跨店点单',
      store_id: storeId,
      merchant_name: merchantName,
      commission_type: configuredType,
      commission_rate: configuredRate,
      commission_per_order_yuan: configuredPerYuan,
      commission_label: configuredLabel,
      delivery_method: configuredDelivery,
      pause_state: getMerchantPauseState(matchedRule),
      period: result.period,
      summary: result.summary,
      settlement: settlement,
      dish_stats: buildDishStats(result.orders),
      total_matched: paged.total_matched,
      limit: paged.limit,
      offset: paged.offset,
      orders: paged.orders
    });
    return;
  }

  if (p === '/api/merchant/orders.xlsx' && req.method === 'GET') {
    const result = queryOrders(isolatedParams);
    const settlement = buildSettlementSummary(result.orders, null);
    const xlsxBytes = buildOrdersXlsxBuffer({
      mode: 'merchant',
      brandName: config.brandName || '跨店点单',
      orders: result.orders,
      settlement: settlement,
      dishStats: buildDishStats(result.orders),
      periodLabel: formatPeriodLabel(result.period),
      exportedAt: formatDateTimeLocal(unixNow()),
      storeId: storeId,
      merchantName: merchantName,
      commissionLabel: configuredLabel,
      formatDateTime: formatDateTimeLocal,
      formatSourceStoreName: formatSourceStoreName
    });
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    const safeName = sanitizeFilePart(merchantName || storeId);
    sendXlsxResponse(res, xlsxBytes, `merchant-${storeId}-${fileTag}.xlsx`, `${sanitizeFilePart(config.brandName || '跨店点单')}_${safeName}_月度对账单_${fileTag}.xlsx`);
    return;
  }

  if (p === '/api/merchant/orders.csv' && req.method === 'GET') {
    const result = queryOrders(isolatedParams);
    const settlement = buildSettlementSummary(result.orders, null);
    const csvBytes = buildOrdersCsvBuffer(result.orders, settlement, formatPeriodLabel(result.period));
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="merchant-${storeId}-${fileTag}.csv"`,
      'Cache-Control': 'no-store'
    });
    res.end(csvBytes);
    return;
  }

  sendJsonResponse(res, 404, { ok: false, error: '未知商户接口' });
}

function isLoopbackIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

/**
 * 校验是否为受信任的本机桥接调用（例如 server/feishu_bot.py）。
 * 防止挂在 Nginx/Caddy 反向代理后面时外部公网请求伪装为 socket=127.0.0.1 越权访问本机特权接口：
 *   1) 底层 TCP 来源必须是 loopback；
 *   2) 要么携带与 data/.loopback_secret 一致的 x-loopback-secret 头，
 *      要么没有任何反向代理转发头（直连 loopback）。
 */
function isTrustedLocalBridge(req) {
  const rawIp = (req && req.socket && req.socket.remoteAddress) ? String(req.socket.remoteAddress) : '';
  if (!isLoopbackIp(rawIp)) return false;
  const headers = (req && req.headers) || {};
  const providedSecret = String(headers['x-loopback-secret'] || '').trim();
  if (providedSecret && safeTokenEqual(providedSecret, loopbackSecret)) {
    return true;
  }
  const hasProxyHeader = Boolean(
    headers['x-forwarded-for'] ||
    headers['x-real-ip'] ||
    headers['x-forwarded-host'] ||
    headers['x-forwarded-proto'] ||
    headers['forwarded']
  );
  return !hasProxyHeader;
}

const dailyReport = createDailyReportManager({
  configPath: REPORT_CONFIG_PATH,
  statePath: DAILY_REPORT_STATE_PATH,
  writeAtomicFsync,
  ensureDataDir,
  getRules: () => currentRules,
  getOnlineMerchantIds: () => {
    const ids = new Set();
    for (const c of clients.values()) {
      if (c.authenticated && c.role === 'merchant' && c.storeId) ids.add(c.storeId);
    }
    return Array.from(ids);
  },
  getMerchantPauseState,
  queryOrders,
  buildSettlementSummary,
  buildDishStats,
  log,
  brandName: config.brandName || '跨店点单',
  defaultPublicBaseUrl: ''
});

const aiAssistant = createAiAssistant({
  configPath: AI_CONFIG_PATH,
  writeAtomicFsync,
  ensureDataDir,
  getRules: () => currentRules,
  normalizeRule,
  log
});

/** 处理 /api/admin/* 管理接口 */
async function handleAdminApi(req, res, reqUrl) {
  const p = reqUrl.pathname;
  const ip = getClientIp(req);
  const adminScope = 'admin';
  const lockedSec = isIpLocked(ip, adminScope);
  if (lockedSec > 0) {
    if (req.method === 'POST' && (p === '/api/admin/orders.xlsx' || p === '/api/admin/orders.csv')) {
      sendDownloadAuthErrorHtml(res, 429, `尝试次数过多，请 ${lockedSec} 秒后再试`);
    } else {
      sendJsonResponse(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
    }
    return;
  }

  // 同步原生 POST 表单 Excel (.xlsx) 导出：兼容所有浏览器、绕开 Blob 拦截与 FDM 二次抢票、URL 不暴露密钥
  if (p === '/api/admin/orders.xlsx' && req.method === 'POST') {
    const form = await readFormBody(req);
    const formTok = (form.get('token') || req.headers['x-auth-token'] || '').trim();
    const adminTok = getEffectiveAdminToken();
    if (!safeTokenEqual(formTok, adminTok)) {
      recordAuthFailure(ip, adminScope);
      sendDownloadAuthErrorHtml(res, 401, '导出失败：老板管理密钥无效或已失效，请重新登录');
      return;
    }
    clearAuthFailure(ip, adminScope);
    const result = queryOrders(form);
    const overrideSpec = parseOverrideCommissionSpec(form);
    const settlement = buildSettlementSummary(result.orders, overrideSpec);
    const filterMerchantId = (form.get('merchant') || '').trim();
    const matchedRule = filterMerchantId ? currentRules.find((r) => r.TargetStoreId === filterMerchantId) : null;
    const merchantName = matchedRule ? matchedRule.MerchantName : (filterMerchantId || '');
    let commissionLabel = '按商户规则';
    if (overrideSpec) {
      commissionLabel = formatCommissionLabel(overrideSpec.type, overrideSpec.rate, overrideSpec.perOrderYuan);
    } else if (settlement.by_merchant.length === 1) {
      commissionLabel = settlement.by_merchant[0].commission_label || `${settlement.by_merchant[0].commission_rate || 0}%`;
    }
    const xlsxBytes = buildOrdersXlsxBuffer({
      mode: 'admin',
      brandName: config.brandName || '跨店点单',
      orders: result.orders,
      settlement: settlement,
      dishStats: buildDishStats(result.orders),
      periodLabel: formatPeriodLabel(result.period),
      exportedAt: formatDateTimeLocal(unixNow()),
      storeId: filterMerchantId,
      merchantName: merchantName,
      commissionLabel: commissionLabel,
      formatDateTime: formatDateTimeLocal,
      formatSourceStoreName: formatSourceStoreName
    });
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    const utf8Name = merchantName
      ? `${sanitizeFilePart(config.brandName || '跨店点单')}_${sanitizeFilePart(merchantName)}_月度对账结算单_${fileTag}.xlsx`
      : `${sanitizeFilePart(config.brandName || '跨店点单')}_月度对账结算单_${fileTag}.xlsx`;
    sendXlsxResponse(res, xlsxBytes, `orders-${fileTag}.xlsx`, utf8Name);
    return;
  }

  // 同步原生 POST 表单 CSV 导出：兼容所有浏览器、绕开 Blob 拦截与 FDM 二次抢票、URL 不暴露密钥
  if (p === '/api/admin/orders.csv' && req.method === 'POST') {
    const form = await readFormBody(req);
    const formTok = (form.get('token') || req.headers['x-auth-token'] || '').trim();
    const adminTok = getEffectiveAdminToken();
    if (!safeTokenEqual(formTok, adminTok)) {
      recordAuthFailure(ip, adminScope);
      sendDownloadAuthErrorHtml(res, 401, '导出失败：老板管理密钥无效或已失效，请重新登录');
      return;
    }
    clearAuthFailure(ip, adminScope);
    const result = queryOrders(form);
    const overrideSpec = parseOverrideCommissionSpec(form);
    const settlement = buildSettlementSummary(result.orders, overrideSpec);
    const csvBytes = buildOrdersCsvBuffer(result.orders, settlement, formatPeriodLabel(result.period));
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="orders-${fileTag}.csv"`,
      'Cache-Control': 'no-store'
    });
    res.end(csvBytes);
    return;
  }

  if (p === '/api/admin/export-ticket' && req.method === 'POST') {
    if (!isAdminAuthorized(req, reqUrl)) {
      recordAuthFailure(ip, adminScope);
      sendJsonResponse(res, 401, { ok: false, error: '鉴权失败，请重新输入正确的管理密钥' });
      return;
    }
    clearAuthFailure(ip, adminScope);
    const ticket = issueDownloadTicket('admin', '');
    sendJsonResponse(res, 200, { ok: true, dl_ticket: ticket });
    return;
  }

  const csvTicketOk = ((p === '/api/admin/orders.csv' || p === '/api/admin/orders.xlsx') && req.method === 'GET')
    ? consumeDownloadTicket(reqUrl.searchParams.get('dl_ticket'), 'admin', '')
    : false;

  if (!csvTicketOk) {
    if (!isAdminAuthorized(req, reqUrl)) {
      recordAuthFailure(ip, adminScope);
      sendJsonResponse(res, 401, { ok: false, error: '鉴权失败，请重新输入正确的管理密钥' });
      return;
    }
    clearAuthFailure(ip, adminScope);
  }

  if (p === '/api/admin/overview' && req.method === 'GET') {
    const today = formatDateLocal(unixNow());
    const params = new URLSearchParams({ from: today, to: today });
    const todayStats = queryOrders(params).summary;
    const onlineClients = [];
    for (const c of clients.values()) {
      if (!c.authenticated) continue;
      onlineClients.push({
        id: c.id,
        store_id: c.storeId,
        role: c.role,
        ip: c.ip,
        last_seen: Math.floor(c.lastSeen / 1000)
      });
    }
    sendJsonResponse(res, 200, {
      ok: true,
      brand_name: config.brandName || '跨店点单',
      today: today,
      summary: todayStats,
      rules_count: currentRules.length,
      history_total: orderCache.size,
      online_clients: onlineClients,
      timestamp: unixNow()
    });
    return;
  }

  if (p === '/api/admin/rules' && req.method === 'GET') {
    sendJsonResponse(res, 200, { ok: true, merchant_routes: currentRules });
    return;
  }

  if (p === '/api/admin/rules' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const rawList = body.merchant_routes;
      if (!Array.isArray(rawList)) {
        sendJsonResponse(res, 400, { ok: false, error: 'merchant_routes 必须是数组' });
        return;
      }
      const normalized = rawList.map(normalizeRule);
      const seenIds = new Set();
      for (const r of normalized) {
        if (!r.TargetStoreId || !/^[a-zA-Z0-9_-]+$/.test(r.TargetStoreId)) {
          sendJsonResponse(res, 400, { ok: false, error: `store_id 无效（仅支持字母、数字、下划线、中划线）：${r.TargetStoreId}` });
          return;
        }
        if (!r.MerchantName) {
          sendJsonResponse(res, 400, { ok: false, error: `商户名称不能为空（${r.TargetStoreId}）` });
          return;
        }
        if (seenIds.has(r.TargetStoreId)) {
          sendJsonResponse(res, 400, { ok: false, error: `存在重复的 store_id：${r.TargetStoreId}` });
          return;
        }
        seenIds.add(r.TargetStoreId);
        // 并发防护（Lost Update）：默认保留服务端内存里商户端最新修改的暂停接单状态
        const existingRule = currentRules.find((x) => x.TargetStoreId === r.TargetStoreId);
        if (existingRule && !body.overwrite_pause_state) {
          r.PauseAcceptMode = existingRule.PauseAcceptMode || '';
          r.PauseAcceptUntil = Number(existingRule.PauseAcceptUntil || 0);
          r.PauseAcceptReason = existingRule.PauseAcceptReason || '';
        }
        // 若配置了带价格标准菜品，自动将基础菜名并入 MatchKeywords 避免分拣漏单
        if (Array.isArray(r.MenuItems) && r.MenuItems.length > 0) {
          const kwSet = new Set((r.MatchKeywords || []).map((k) => String(k || '').toLowerCase()));
          for (const mi of r.MenuItems) {
            if (mi && mi.name && !kwSet.has(mi.name.toLowerCase())) {
              r.MatchKeywords.push(mi.name);
              kwSet.add(mi.name.toLowerCase());
            }
          }
        }
        // 启用独立 adminToken 时，为未填密钥的新商户自动签发专属 MerchantToken
        if (!r.MerchantToken && body.auto_generate_tokens !== false && hasDedicatedAdminToken()) {
          r.MerchantToken = (existingRule && existingRule.MerchantToken) ? existingRule.MerchantToken : genMerchantToken();
        }
      }

      currentRules = normalized;
      saveRules(currentRules);
      const pushed = pushRulesToFrontdesk(null);
      const pushedMerchants = pushMerchantProfiles();
      log('INFO', `老板后台更新商户规则: 规则数=${currentRules.length} 已实时下发前台数=${pushed} 已通知商户数=${pushedMerchants}`);
      sendJsonResponse(res, 200, {
        ok: true,
        rules_count: currentRules.length,
        pushed_frontdesk_count: pushed,
        merchant_routes: currentRules
      });
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/orders' && req.method === 'GET') {
    const result = queryOrders(reqUrl.searchParams);
    const overrideSpec = parseOverrideCommissionSpec(reqUrl.searchParams);
    const settlement = attachSettledRecords(buildSettlementSummary(result.orders, overrideSpec), result.period.month);
    const paged = applyOrderPagination(result.orders, reqUrl.searchParams);
    sendJsonResponse(res, 200, {
      ok: true,
      period: result.period,
      summary: result.summary,
      settlement: settlement,
      total_matched: paged.total_matched,
      limit: paged.limit,
      offset: paged.offset,
      orders: paged.orders
    });
    return;
  }

  // 老板后台专属冲正取消接口（不受前台 5 分钟取消时间窗限制）
  if (p === '/api/admin/orders/cancel' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const orderSn = String(body.order_sn || '').trim();
      const reason = String(body.cancel_reason || body.reason || '老板后台冲正取消').trim();
      const result = cancelOrderFromFrontdesk('', orderSn, reason, {
        operator: 'admin',
        allowAdmin: true
      });
      if (!result.ok) {
        sendJsonResponse(res, result.statusCode || 400, { ok: false, error: result.message });
        return;
      }
      sendJsonResponse(res, 200, result);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  // 老板后台专属一键联调测试推单接口（仅管理员可调用）
  if (p === '/api/admin/test-order' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      let targetStoreId = String(body.target_store_id || '').trim();
      if (!targetStoreId && currentRules.length === 1) {
        targetStoreId = currentRules[0].TargetStoreId;
      }
      const targetRule = currentRules.find((r) => r.TargetStoreId === targetStoreId);
      if (!targetRule) {
        sendJsonResponse(res, 400, { ok: false, error: '未找到目标合作商户，请先在规则中配置' });
        return;
      }
      const nowSec = unixNow();
      const pauseState = getMerchantPauseState(targetRule, nowSec);
      if (pauseState.paused) {
        sendJsonResponse(res, 400, { ok: false, error: '目标商户当前处于暂停接单状态，请先恢复接单后再测试' });
        return;
      }
      let sourceStoreId = '';
      for (const client of clients.values()) {
        if (client.authenticated && client.role === 'frontdesk' && client.storeId) {
          sourceStoreId = client.storeId;
          break;
        }
      }
      if (!sourceStoreId && Array.isArray(config.stores)) {
        const ruleIds = new Set(currentRules.map((r) => r.TargetStoreId));
        sourceStoreId = config.stores.find((sid) => !ruleIds.has(sid)) || '';
      }
      if (!sourceStoreId) sourceStoreId = 'admin_test';

      const computerName = String(body.computer_name || '测试机位').trim().slice(0, 20) || '测试机位';
      const itemName = String(body.item_name || '联调测试单(勿做)').trim().slice(0, 40) || '联调测试单(勿做)';
      const remark = String(body.remark || '老板后台联调测试单，请勿制作，测完可拒单或冲正取消').trim().slice(0, 80);
      const orderSn = 'TEST_' + nowSec + '_' + crypto.randomBytes(2).toString('hex');
      const snapshot = buildCommissionSnapshot(targetStoreId, targetRule.MerchantName, nowSec);
      const normalizedPayload = Object.assign({
        order_sn: orderSn,
        parent_order_sn: '',
        split_index: 0,
        split_total: 0,
        source_store_id: sourceStoreId,
        target_store_id: targetStoreId,
        merchant_name: snapshot.merchant_name_snapshot,
        computer_name: computerName,
        sale_channel: 1,
        items: [
          {
            goods_id: 'test_001',
            name: itemName,
            category_id: (Array.isArray(targetRule.MatchCategoryIds) && targetRule.MatchCategoryIds[0]) || 0,
            category_name: '联调测试',
            amount: 1,
            unit_price_fen: 1,
            cost_price_fen_snapshot: 1
          }
        ],
        total_amount_fen: 1,
        remark: remark,
        status: 'Pending',
        reject_reason: '',
        cancel_reason: '',
        cancelled_at: 0,
        was_accepted: false,
        created_at: nowSec,
        updated_at: nowSec,
        estimated_prep_minutes: Number(targetRule.ShortPrepMinutes || 10),
        ready_at: 0,
        refund_required_fen: 0,
        refund_confirmed_at: 0,
        is_test: true
      }, snapshot);

      const entry = {
        data: normalizedPayload,
        sourceStoreId: sourceStoreId,
        targetStoreId: targetStoreId,
        status: 'Pending',
        updatedAt: nowSec
      };
      upsertOrderCache(orderSn, entry);
      appendOrderJournal(entry);

      const forwardMsg = buildEnvelope('order_new', normalizedPayload, {
        store_id: sourceStoreId,
        source_store_id: sourceStoreId,
        target_store_id: targetStoreId,
        role: 'frontdesk'
      });

      let delivered = 0;
      for (const client of clients.values()) {
        if (!client.authenticated) continue;
        const isTargetMerchant = client.storeId === targetStoreId && (client.role === 'merchant' || client.role === 'viewer');
        const isPeerFrontdesk = sourceStoreId && client.storeId === sourceStoreId && (client.role === 'frontdesk' || client.role === 'viewer');
        if (isTargetMerchant) {
          if (sendJson(client, forwardMsg) && client.role === 'merchant') delivered++;
        } else if (isPeerFrontdesk) {
          sendJson(client, forwardMsg);
        }
      }

      log('INFO', `老板后台发送联调测试单: sn=${orderSn} -> ${targetStoreId} 送达商户数=${delivered}`);
      sendJsonResponse(res, 200, {
        ok: true,
        order_sn: orderSn,
        target_store_id: targetStoreId,
        merchant_name: targetRule.MerchantName || targetStoreId,
        delivered_count: delivered,
        total_amount_fen: 1,
        message: delivered > 0
          ? `测试单已实时送达 ${delivered} 台商户端`
          : '测试单已发送（目标商户当前无在线终端，上线后将自动同步）'
      });
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  // 月度结清封账登记查询与更新
  if (p === '/api/admin/settlements' && req.method === 'GET') {
    const monthFilter = (reqUrl.searchParams.get('month') || '').trim();
    const out = {};
    for (const [k, v] of Object.entries(settlementsState)) {
      if (!monthFilter || (v && v.month === monthFilter)) {
        out[k] = v;
      }
    }
    sendJsonResponse(res, 200, { ok: true, settlements: out });
    return;
  }

  if (p === '/api/admin/settlements' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const month = String(body.month || '').trim();
      const storeId = String(body.store_id || '').trim();
      if (!/^\d{4}-\d{2}$/.test(month) || !storeId || !/^[a-zA-Z0-9_-]+$/.test(storeId)) {
        sendJsonResponse(res, 400, { ok: false, error: 'month(YYYY-MM) 与 store_id 无效' });
        return;
      }
      const key = `${month}|${storeId}`;
      const settled = body.settled !== false;
      if (settled) {
        const paidFen = Math.max(0, Math.round(Number(body.paid_amount_fen || 0)));
        settlementsState[key] = {
          month,
          store_id: storeId,
          settled: true,
          paid_amount_fen: paidFen,
          settled_at: unixNow(),
          note: String(body.note || '').trim().slice(0, 120)
        };
      } else {
        delete settlementsState[key];
      }
      saveSettlements(settlementsState);
      log('INFO', `月度结清状态变更: key=${key} settled=${settled}`);
      sendJsonResponse(res, 200, { ok: true, key, record: settlementsState[key] || null });
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/orders.xlsx' && req.method === 'GET') {
    const result = queryOrders(reqUrl.searchParams);
    const overrideSpec = parseOverrideCommissionSpec(reqUrl.searchParams);
    const settlement = buildSettlementSummary(result.orders, overrideSpec);
    const filterMerchantId = (reqUrl.searchParams.get('merchant') || '').trim();
    const matchedRule = filterMerchantId ? currentRules.find((r) => r.TargetStoreId === filterMerchantId) : null;
    const merchantName = matchedRule ? matchedRule.MerchantName : (filterMerchantId || '');
    let commissionLabel = '按商户规则';
    if (overrideSpec) {
      commissionLabel = formatCommissionLabel(overrideSpec.type, overrideSpec.rate, overrideSpec.perOrderYuan);
    } else if (settlement.by_merchant.length === 1) {
      commissionLabel = settlement.by_merchant[0].commission_label || `${settlement.by_merchant[0].commission_rate || 0}%`;
    }
    const xlsxBytes = buildOrdersXlsxBuffer({
      mode: 'admin',
      brandName: config.brandName || '跨店点单',
      orders: result.orders,
      settlement: settlement,
      dishStats: buildDishStats(result.orders),
      periodLabel: formatPeriodLabel(result.period),
      exportedAt: formatDateTimeLocal(unixNow()),
      storeId: filterMerchantId,
      merchantName: merchantName,
      commissionLabel: commissionLabel,
      formatDateTime: formatDateTimeLocal,
      formatSourceStoreName: formatSourceStoreName
    });
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    const utf8Name = merchantName
      ? `${sanitizeFilePart(config.brandName || '跨店点单')}_${sanitizeFilePart(merchantName)}_月度对账结算单_${fileTag}.xlsx`
      : `${sanitizeFilePart(config.brandName || '跨店点单')}_月度对账结算单_${fileTag}.xlsx`;
    sendXlsxResponse(res, xlsxBytes, `orders-${fileTag}.xlsx`, utf8Name);
    return;
  }

  if (p === '/api/admin/orders.csv' && req.method === 'GET') {
    const result = queryOrders(reqUrl.searchParams);
    const overrideSpec = parseOverrideCommissionSpec(reqUrl.searchParams);
    const settlement = buildSettlementSummary(result.orders, overrideSpec);
    const csvBytes = buildOrdersCsvBuffer(result.orders, settlement, formatPeriodLabel(result.period));
    const fileTag = (result.period && result.period.month)
      ? result.period.month.replace(/-/g, '')
      : formatDateLocal(unixNow()).replace(/-/g, '');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="orders-${fileTag}.csv"`,
      'Cache-Control': 'no-store'
    });
    res.end(csvBytes);
    return;
  }

  if (p === '/api/admin/daily-report/config' && req.method === 'GET') {
    sendJsonResponse(res, 200, Object.assign({ ok: true }, dailyReport.getPublicConfigView()));
    return;
  }

  if (p === '/api/admin/daily-report/config' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const updated = dailyReport.updateConfig(body);
      log('INFO', `老板后台更新每日对账推送配置: enabled=${updated.enabled} push_time=${updated.push_time}`);
      sendJsonResponse(res, 200, Object.assign({ ok: true }, updated));
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/daily-report/test' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const cfgView = dailyReport.getPublicConfigView();
      if (body.open_id) {
        if (!isTrustedLocalBridge(req)) {
          sendJsonResponse(res, 403, { ok: false, error: '仅限本机机器人桥接调用' });
          return;
        }
        if (!cfgView.feishu_boss_open_id || body.open_id !== cfgView.feishu_boss_open_id) {
          sendJsonResponse(res, 403, { ok: false, error: '仅已绑定的老板飞书账号可执行该操作' });
          return;
        }
      }
      const dateStr = (typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date.trim()))
        ? body.date.trim()
        : undefined;
      const result = await dailyReport.triggerDailyReport({
        dateStr,
        isTest: body.is_test !== false,
        onlyBoss: Boolean(body.only_boss),
        onlyStoreId: (body.store_id || '').trim() || undefined
      });
      sendJsonResponse(res, 200, Object.assign({ ok: result.ok }, result, { logs: dailyReport.getPublicConfigView().logs }));
    } catch (err) {
      sendJsonResponse(res, 500, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/daily-report/query' && req.method === 'POST') {
    try {
      if (!isTrustedLocalBridge(req)) {
        sendJsonResponse(res, 403, { ok: false, error: '该接口仅限本机机器人桥接调用' });
        return;
      }
      const body = await readJsonBody(req);
      const cfgView = dailyReport.getPublicConfigView();
      const openId = String(body.open_id || '').trim();
      if (!cfgView.feishu_boss_open_id || openId !== cfgView.feishu_boss_open_id) {
        sendJsonResponse(res, 403, { ok: false, error: '尚未绑定或无查询权限，请先在老板飞书号发送「绑定」' });
        return;
      }
      const report = dailyReport.buildBossQueryReport(body.preset || 'today', body.merchant || '');
      if (report && report.ok === false) {
        sendJsonResponse(res, 400, { ok: false, error: report.error });
        return;
      }
      sendJsonResponse(res, 200, Object.assign({ ok: true }, report));
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/feishu/bind-boss' && req.method === 'POST') {
    if (!isTrustedLocalBridge(req)) {
      sendJsonResponse(res, 403, { ok: false, error: '绑定接口仅限本机机器人桥接调用' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const bindRes = dailyReport.bindBossOpenId(body.open_id, false);
      if (!bindRes.ok) {
        sendJsonResponse(res, 400, bindRes);
        return;
      }
      log('INFO', `老板飞书账号已绑定: open_id=${String(bindRes.open_id).slice(0, 8)}***`);
      sendJsonResponse(res, 200, bindRes);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/ai/config' && req.method === 'GET') {
    sendJsonResponse(res, 200, Object.assign({ ok: true }, aiAssistant.getPublicConfigView()));
    return;
  }

  if (p === '/api/admin/ai/config' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const updated = aiAssistant.updateConfig(body);
      log('INFO', `老板后台更新 AI 模型配置: provider=${updated.provider} model=${updated.model} ready=${updated.ready}`);
      sendJsonResponse(res, 200, Object.assign({ ok: true }, updated));
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/ai/test' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const testRes = await aiAssistant.testConnection(body);
      sendJsonResponse(res, 200, testRes);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (p === '/api/admin/ai/assist' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req, 8 * 1024 * 1024);
      const assistRes = await aiAssistant.assistRuleConfig(body);
      sendJsonResponse(res, 200, assistRes);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  sendJsonResponse(res, 404, { ok: false, error: '未知管理接口' });
}

/** 解析 RFC 6455 帧流 */
function attachFrameParser(session) {
  let buffer = Buffer.alloc(0);
  let fragmentedOpcode = null;
  let fragmentedChunks = [];
  let fragmentedBytes = 0;

  session.socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_FRAME_BYTES + 64) {
      buffer = Buffer.alloc(0);
      closeClient(session, 1009, 'Frame buffer exceeded');
      return;
    }

    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const high = buffer.readUInt32BE(2);
        const low = buffer.readUInt32BE(6);
        if (high > 0) {
          closeClient(session, 1009, 'Frame too large');
          return;
        }
        payloadLen = low;
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        closeClient(session, 1009, 'Frame too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = buffer.slice(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(buffer.slice(offset, offset + payloadLen));
      buffer = buffer.slice(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        closeClient(session, 1000, 'Closed by client');
        return;
      }
      if (opcode === 0x9) {
        session.lastSeen = Date.now();
        if (!session.socket.destroyed) {
          session.socket.write(encodeWsFrame(0xa, payload));
        }
        continue;
      }
      if (opcode === 0xa) {
        session.lastSeen = Date.now();
        continue;
      }

      if (opcode === 0x0) {
        if (fragmentedOpcode === null) continue;
        fragmentedBytes += payload.length;
        if (fragmentedBytes > MAX_FRAME_BYTES) {
          fragmentedOpcode = null;
          fragmentedChunks = [];
          fragmentedBytes = 0;
          closeClient(session, 1009, 'Frame too large');
          return;
        }
        fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragmentedChunks);
          const op = fragmentedOpcode;
          fragmentedOpcode = null;
          fragmentedChunks = [];
          fragmentedBytes = 0;
          if (op === 0x1) handleMessage(session, full.toString('utf8'));
        }
      } else if (opcode === 0x1) {
        if (fin) {
          handleMessage(session, payload.toString('utf8'));
        } else {
          fragmentedOpcode = opcode;
          fragmentedChunks = [payload];
          fragmentedBytes = payload.length;
        }
      }
    }
  });

  session.socket.on('error', (err) => {
    log('WARN', `Socket 异常 (${session.id}): ${err.message}`);
    closeClient(session, 1006, 'Socket error');
  });

  session.socket.on('close', () => {
    closeClient(session, 1000, 'Socket closed');
  });
}

function serveHtml(res, filePath, missingText) {
  if (fs.existsSync(filePath)) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });
    fs.createReadStream(filePath).pipe(res);
  } else {
    res.writeHead(404);
    res.end(missingText);
  }
}

/** 校验前台推单与手工点单接口密钥（仅允许 authToken 或 adminToken，恒定时间比对，严禁商户密钥调用） */
function isFrontdeskAuthorized(req, reqUrl) {
  const token = (req.headers['x-auth-token'] || reqUrl.searchParams.get('token') || '').trim();
  if (!token) return false;
  const frontTok = String(config.authToken || '').trim();
  const adminTok = getEffectiveAdminToken();
  return safeTokenEqual(token, frontTok) || safeTokenEqual(token, adminTok);
}

/** 清理已过期（超过 2 小时）的顾客扫码预点单 */
function pruneExpiredPreorders() {
  const cutoff = unixNow() - 7200;
  for (const [pid, po] of Array.from(pendingPreorders.entries())) {
    if (!po || (po.created_at || 0) < cutoff) {
      pendingPreorders.delete(pid);
    }
  }
  while (pendingPreorders.size > MAX_PENDING_PREORDERS) {
    const oldestKey = pendingPreorders.keys().next().value;
    pendingPreorders.delete(oldestKey);
  }
}

/** 处理 /api/public/* 顾客扫码桌贴菜单与预点单公开接口（严禁暴露任何密钥、抽成率或供货底价） */
async function handlePublicApi(req, res, reqUrl) {
  if (config.enablePublicMenu === false) {
    sendJsonResponse(res, 404, { ok: false, error: '自助扫码点单功能未开启' });
    return;
  }
  const p = reqUrl.pathname;
  const ip = getClientIp(req);

  if (p === '/api/public/menu' && req.method === 'GET') {
    if (!checkPublicRateLimit(ip, 'menu', 60)) {
      sendJsonResponse(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });
      return;
    }
    const defaultSrc = (config.sourceStoreNames && Object.keys(config.sourceStoreNames)[0]) || 'store_front_01';
    const srcId = String(reqUrl.searchParams.get('store') || defaultSrc).trim() || defaultSrc;
    const storeName = formatSourceStoreName(srcId);
    const merchants = currentRules
      .filter((r) => isRuleAllowedForSourceStore(r, srcId))
      .map((r) => {
        const disabled = Array.isArray(r.DisabledItems) ? r.DisabledItems.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean) : [];
        const rawMenu = Array.isArray(r.MenuItems) ? r.MenuItems : [];
        const items = rawMenu
          .filter((m) => m && m.name && !disabled.some((d) => m.name.toLowerCase().includes(d)))
          .map((m) => ({ name: m.name, price_fen: Math.max(0, Math.round(Number(m.price_fen || 0))) }));
        return {
          target_store_id: r.TargetStoreId,
          merchant_name: r.MerchantName,
          delivery_method: normalizeDeliveryMethod(r.DeliveryMethod),
          default_prep_minutes: r.DefaultPrepMinutes || 15,
          pause_state: getMerchantPauseState(r),
          menu_items: items
        };
      })
      .filter((m) => m.menu_items.length > 0);
    sendJsonResponse(res, 200, {
      ok: true,
      brand_name: config.brandName || '跨店点单',
      source_store_id: srcId,
      source_store_name: storeName,
      merchants
    });
    return;
  }

  if (p === '/api/public/preorder' && req.method === 'POST') {
    if (!checkPublicRateLimit(ip, 'preorder', 10)) {
      sendJsonResponse(res, 429, { ok: false, error: '下单过于频繁，请 1 分钟后再试' });
      return;
    }
    let body;
    try {
      body = await readJsonBody(req, 64 * 1024);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
      return;
    }
    const defaultSrc = (config.sourceStoreNames && Object.keys(config.sourceStoreNames)[0]) || 'store_front_01';
    const srcId = String(body.source_store_id || defaultSrc).trim() || defaultSrc;
    const tgtId = String(body.target_store_id || '').trim();
    const seat = String(body.computer_name || '').trim().slice(0, 32) || '吧台';
    const remark = String(body.remark || '').trim().slice(0, 120);
    const rule = currentRules.find((r) => r.TargetStoreId === tgtId);
    if (!rule || !isRuleAllowedForSourceStore(rule, srcId)) {
      sendJsonResponse(res, 400, { ok: false, error: '无效的合作商户' });
      return;
    }
    const pauseState = getMerchantPauseState(rule);
    if (pauseState.paused) {
      sendJsonResponse(res, 400, { ok: false, error: `该商户暂停接单中：${pauseState.reason || '暂不接单'}` });
      return;
    }
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 || rawItems.length > 50) {
      sendJsonResponse(res, 400, { ok: false, error: '请选择至少一道菜品（最多 50 项）' });
      return;
    }

    // 强制按服务端 MenuItems 标准零售价核定金额，彻底杜绝顾客端篡改单价
    const priceMap = new Map();
    for (const mi of (rule.MenuItems || [])) {
      if (mi && mi.name) priceMap.set(mi.name.toLowerCase(), mi);
    }
    const disabled = Array.isArray(rule.DisabledItems) ? rule.DisabledItems.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean) : [];
    const checkedItems = [];
    let totalFen = 0;
    for (const it of rawItems) {
      const baseName = String((it && it.name) || '').trim();
      const flavor = String((it && it.flavor) || '').trim().slice(0, 30);
      const qty = Math.max(1, Math.min(20, Math.floor(Number(it && it.amount) || 1)));
      const menuDef = priceMap.get(baseName.toLowerCase());
      if (!menuDef) {
        sendJsonResponse(res, 400, { ok: false, error: `菜品不存在或未开放扫码点单：${baseName}` });
        return;
      }
      if (disabled.some((d) => menuDef.name.toLowerCase().includes(d))) {
        sendJsonResponse(res, 400, { ok: false, error: `菜品已售罄下架：${menuDef.name}` });
        return;
      }
      const displayName = flavor ? `${menuDef.name} [${flavor}]` : menuDef.name;
      const unitFen = Math.max(0, Math.round(Number(menuDef.price_fen || 0)));
      totalFen += unitFen * qty;
      checkedItems.push({ name: displayName, amount: qty, unit_price_fen: unitFen });
    }

    pruneExpiredPreorders();
    const bj = beijingDateFromMs(Date.now());
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    const pid = `PRE${bj.getUTCFullYear()}${pad(bj.getUTCMonth() + 1)}${pad(bj.getUTCDate())}${pad(bj.getUTCHours())}${pad(bj.getUTCMinutes())}${pad(bj.getUTCSeconds())}${crypto.randomInt(100, 999)}`;
    const preorder = {
      preorder_id: pid,
      source_store_id: srcId,
      target_store_id: tgtId,
      merchant_name: rule.MerchantName,
      computer_name: seat,
      items: checkedItems,
      total_amount_fen: totalFen,
      remark,
      status: 'AwaitingPay',
      linked_order_sn: '',
      created_at: unixNow()
    };
    pendingPreorders.set(pid, preorder);

    const notifyMsg = buildEnvelope('preorder_new', preorder, {
      store_id: 'server',
      source_store_id: srcId,
      target_store_id: tgtId,
      role: 'server'
    });
    for (const c of clients.values()) {
      if (c.authenticated && c.storeId === srcId && (c.role === 'frontdesk' || c.role === 'viewer')) {
        sendJson(c, notifyMsg);
      }
    }
    log('INFO', `收到顾客扫码预点单: id=${pid} store=${srcId} merchant=${tgtId} seat=${seat} 金额分=${totalFen}`);
    sendJsonResponse(res, 200, { ok: true, preorder });
    return;
  }

  if (p === '/api/public/order-status' && req.method === 'GET') {
    if (!checkPublicRateLimit(ip, 'status', 60)) {
      sendJsonResponse(res, 429, { ok: false, error: '查询过于频繁' });
      return;
    }
    const sn = String(reqUrl.searchParams.get('sn') || '').trim();
    if (!sn || !ORDER_SN_RE.test(sn)) {
      sendJsonResponse(res, 400, { ok: false, error: '缺少或无效的查询单号' });
      return;
    }
    const po = pendingPreorders.get(sn);
    if (po) {
      if (po.status === 'Dismissed') {
        sendJsonResponse(res, 200, {
          ok: true,
          stage: 'Dismissed',
          label: '前台已作废该预点单',
          computer_name: po.computer_name,
          merchant_name: po.merchant_name,
          total_amount_fen: po.total_amount_fen
        });
        return;
      }
      if (!po.linked_order_sn) {
        sendJsonResponse(res, 200, {
          ok: true,
          stage: 'AwaitingPay',
          label: '已提交，请到吧台付款确认后通知后厨制作',
          computer_name: po.computer_name,
          merchant_name: po.merchant_name,
          total_amount_fen: po.total_amount_fen,
          items: po.items
        });
        return;
      }
      // 已转为正式订单，无缝跟踪后厨进度
      const linked = orderCache.get(po.linked_order_sn);
      if (linked && linked.data) {
        const d = linked.data;
        const stage = (linked.status === 'Accepted' && d.ready_at > 0) ? 'Ready' : linked.status;
        sendJsonResponse(res, 200, {
          ok: true,
          stage,
          order_sn: d.order_sn,
          computer_name: d.computer_name,
          merchant_name: d.merchant_name,
          total_amount_fen: d.total_amount_fen,
          estimated_prep_minutes: d.estimated_prep_minutes || 0,
          reject_reason: d.reject_reason || '',
          cancel_reason: d.cancel_reason || '',
          ready_at: d.ready_at || 0
        });
        return;
      }
    }

    const entry = orderCache.get(sn);
    if (!entry || !entry.data) {
      sendJsonResponse(res, 404, { ok: false, error: '未找到该订单' });
      return;
    }
    const d = entry.data;
    const stage = (entry.status === 'Accepted' && d.ready_at > 0) ? 'Ready' : entry.status;
    sendJsonResponse(res, 200, {
      ok: true,
      stage,
      order_sn: d.order_sn,
      computer_name: d.computer_name,
      merchant_name: d.merchant_name,
      total_amount_fen: d.total_amount_fen,
      estimated_prep_minutes: d.estimated_prep_minutes || 0,
      reject_reason: d.reject_reason || '',
      cancel_reason: d.cancel_reason || '',
      ready_at: d.ready_at || 0
    });
    return;
  }

  sendJsonResponse(res, 404, { ok: false, error: '未知公开接口' });
}

/** 处理 /api/frontdesk/* 接口（供网页点单台 /desk 与外部系统 HTTP 推单使用） */
async function handleFrontdeskApi(req, res, reqUrl) {
  const p = reqUrl.pathname;
  const ip = getClientIp(req);
  const fScope = 'frontdesk';
  const lockedSec = isIpLocked(ip, fScope);
  if (lockedSec > 0) {
    sendJsonResponse(res, 429, { ok: false, error: `尝试次数过多，请 ${lockedSec} 秒后再试` });
    return;
  }

  if (!isFrontdeskAuthorized(req, reqUrl)) {
    recordAuthFailure(ip, fScope);
    sendJsonResponse(res, 401, { ok: false, error: '鉴权失败，请填写正确的前台接入密钥' });
    return;
  }
  clearAuthFailure(ip, fScope);

  if (p === '/api/frontdesk/merchants' && req.method === 'GET') {
    const defaultSrc = (config.sourceStoreNames && Object.keys(config.sourceStoreNames)[0]) || 'store_front_01';
    const srcStore = (reqUrl.searchParams.get('source_store_id') || '').trim();
    const merchants = currentRules
      .filter((r) => !srcStore || isRuleAllowedForSourceStore(r, srcStore))
      .map((r) => ({
        target_store_id: r.TargetStoreId,
        merchant_name: r.MerchantName,
        match_keywords: Array.isArray(r.MatchKeywords) ? r.MatchKeywords : [],
        menu_items: Array.isArray(r.MenuItems)
          ? r.MenuItems.map((m) => ({ name: m.name, price_fen: Number(m.price_fen || 0) }))
          : [],
        disabled_items: Array.isArray(r.DisabledItems) ? r.DisabledItems : [],
        pause_state: getMerchantPauseState(r),
        default_prep_minutes: r.DefaultPrepMinutes || 15,
        short_prep_minutes: r.ShortPrepMinutes || 10,
        delivery_method: normalizeDeliveryMethod(r.DeliveryMethod)
      }));
    sendJsonResponse(res, 200, {
      ok: true,
      brand_name: config.brandName || '跨店点单',
      default_source_store_id: defaultSrc,
      merchants: merchants
    });
    return;
  }

  // 待收款确认的顾客扫码预点单列表与审核
  if (p === '/api/frontdesk/preorders' && req.method === 'GET') {
    pruneExpiredPreorders();
    const srcStore = (reqUrl.searchParams.get('source_store_id') || '').trim();
    const list = [];
    for (const po of pendingPreorders.values()) {
      if (po.status !== 'AwaitingPay') continue;
      if (srcStore && po.source_store_id !== srcStore) continue;
      list.push(po);
    }
    list.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    sendJsonResponse(res, 200, { ok: true, preorders: list });
    return;
  }

  if (p === '/api/frontdesk/preorders/confirm' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
      return;
    }
    const pid = String(body.preorder_id || '').trim();
    const po = pendingPreorders.get(pid);
    if (!po || po.status !== 'AwaitingPay') {
      sendJsonResponse(res, 404, { ok: false, error: '该预点单不存在或已处理' });
      return;
    }
    const bj = beijingDateFromMs(Date.now());
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    const orderSn = `QR${bj.getUTCFullYear()}${pad(bj.getUTCMonth() + 1)}${pad(bj.getUTCDate())}${pad(bj.getUTCHours())}${pad(bj.getUTCMinutes())}${pad(bj.getUTCSeconds())}${crypto.randomInt(1000, 9999)}`;
    const matchedRule = currentRules.find((r) => r.TargetStoreId === po.target_store_id);
    const result = submitOrderFromFrontdesk(po.source_store_id, {
      order_sn: orderSn,
      source_store_id: po.source_store_id,
      target_store_id: po.target_store_id,
      merchant_name: po.merchant_name,
      computer_name: po.computer_name,
      items: po.items,
      total_amount_fen: po.total_amount_fen,
      estimated_prep_minutes: matchedRule ? (matchedRule.DefaultPrepMinutes || 15) : 15,
      remark: po.remark
    }, { targetStoreId: po.target_store_id, fromHttp: true });
    if (!result.ok) {
      sendJsonResponse(res, 400, { ok: false, error: result.message });
      return;
    }
    po.status = 'Confirmed';
    po.linked_order_sn = result.order.order_sn;
    const updMsg = buildEnvelope('preorder_updated', po, {
      store_id: 'server',
      source_store_id: po.source_store_id,
      role: 'server'
    });
    for (const c of clients.values()) {
      if (c.authenticated && c.storeId === po.source_store_id && (c.role === 'frontdesk' || c.role === 'viewer')) {
        sendJson(c, updMsg);
      }
    }
    sendJsonResponse(res, 200, { ok: true, preorder: po, order: result.order, delivered_count: result.delivered_count, message: result.message });
    return;
  }

  if (p === '/api/frontdesk/preorders/dismiss' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
      return;
    }
    const pid = String(body.preorder_id || '').trim();
    const po = pendingPreorders.get(pid);
    if (!po || po.status !== 'AwaitingPay') {
      sendJsonResponse(res, 404, { ok: false, error: '该预点单不存在或已处理' });
      return;
    }
    po.status = 'Dismissed';
    const updMsg = buildEnvelope('preorder_updated', po, {
      store_id: 'server',
      source_store_id: po.source_store_id,
      role: 'server'
    });
    for (const c of clients.values()) {
      if (c.authenticated && c.storeId === po.source_store_id && (c.role === 'frontdesk' || c.role === 'viewer')) {
        sendJson(c, updMsg);
      }
    }
    sendJsonResponse(res, 200, { ok: true, preorder: po });
    return;
  }

  // 待退款核销确认接口
  if (p === '/api/frontdesk/refund-confirm' && req.method === 'POST') {
    let body;
    try { body = await readJsonBody(req); } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
      return;
    }
    const defaultSrc = (config.sourceStoreNames && Object.keys(config.sourceStoreNames)[0]) || 'store_front_01';
    const sourceStoreId = String(body.source_store_id || defaultSrc).trim() || defaultSrc;
    const orderSn = String(body.order_sn || '').trim();
    const resConfirm = confirmOrderRefund(sourceStoreId, orderSn, body.operator || sourceStoreId, isAdminAuthorized(req, reqUrl));
    if (!resConfirm.ok) {
      sendJsonResponse(res, resConfirm.statusCode || 400, { ok: false, error: resConfirm.message });
      return;
    }
    sendJsonResponse(res, 200, resConfirm);
    return;
  }

  if (p === '/api/frontdesk/order' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
      return;
    }

    const defaultSrc = (config.sourceStoreNames && Object.keys(config.sourceStoreNames)[0]) || 'store_front_01';
    const sourceStoreId = String(body.source_store_id || defaultSrc).trim() || defaultSrc;
    const targetStoreId = String(body.target_store_id || '').trim();
    if (!targetStoreId || !/^[a-zA-Z0-9_-]+$/.test(targetStoreId)) {
      sendJsonResponse(res, 400, { ok: false, error: '缺少或无效的 target_store_id' });
      return;
    }

    const rawItems = body.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      sendJsonResponse(res, 400, { ok: false, error: 'items 必须为非空菜品数组' });
      return;
    }

    const items = [];
    let totalFen = 0;
    for (const it of rawItems) {
      const name = String((it && it.name) || '').trim();
      if (!name) continue;
      const qty = Math.max(1, parseInt(it.amount, 10) || 1);
      let unitFen = 0;
      if (it.unit_price_fen !== undefined && it.unit_price_fen !== null && it.unit_price_fen !== '') {
        unitFen = Math.max(0, Math.round(Number(it.unit_price_fen)));
      } else if (it.unit_price_yuan !== undefined && it.unit_price_yuan !== null && it.unit_price_yuan !== '') {
        unitFen = Math.max(0, Math.round(Number(it.unit_price_yuan) * 100));
      }
      if (!Number.isFinite(unitFen)) unitFen = 0;
      totalFen += unitFen * qty;
      items.push({
        goods_id: String((it && it.goods_id) || ''),
        name: name,
        amount: qty,
        unit_price_fen: unitFen
      });
    }

    if (items.length === 0) {
      sendJsonResponse(res, 400, { ok: false, error: '至少需要一道有效菜品' });
      return;
    }

    const matchedRule = currentRules.find((r) => r.TargetStoreId === targetStoreId);
    const bj = beijingDateFromMs(Date.now());
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    const autoSn = `WEB${bj.getUTCFullYear()}${pad(bj.getUTCMonth() + 1)}${pad(bj.getUTCDate())}${pad(bj.getUTCHours())}${pad(bj.getUTCMinutes())}${pad(bj.getUTCSeconds())}${crypto.randomInt(1000, 9999)}`;
    const orderSn = String(body.order_sn || autoSn).trim();
    const prepMin = (body.estimated_prep_minutes !== undefined && Number(body.estimated_prep_minutes) >= 0)
      ? Math.round(Number(body.estimated_prep_minutes))
      : (matchedRule ? (matchedRule.DefaultPrepMinutes || 15) : 15);

    const payload = {
      order_sn: orderSn,
      source_store_id: sourceStoreId,
      target_store_id: targetStoreId,
      merchant_name: String(body.merchant_name || (matchedRule ? matchedRule.MerchantName : targetStoreId)).trim(),
      computer_name: String(body.computer_name || '吧台').trim() || '吧台',
      items: items,
      total_amount_fen: totalFen,
      estimated_prep_minutes: prepMin,
      remark: String(body.remark || '').trim()
    };

    const result = submitOrderFromFrontdesk(sourceStoreId, payload, { targetStoreId: targetStoreId, fromHttp: true });
    if (!result.ok) {
      sendJsonResponse(res, 400, { ok: false, code: result.code || undefined, error: result.message });
      return;
    }
    sendJsonResponse(res, 200, {
      ok: true,
      order_sn: result.order.order_sn,
      status: result.status,
      delivered_count: result.delivered_count,
      message: result.message,
      order: result.order
    });
    return;
  }

  if (p === '/api/frontdesk/cancel' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJsonResponse(res, 400, { ok: false, error: err.message });
      return;
    }
    const defaultSrc = (config.sourceStoreNames && Object.keys(config.sourceStoreNames)[0]) || 'store_front_01';
    const sourceStoreId = String(body.source_store_id || defaultSrc).trim() || defaultSrc;
    const orderSn = String(body.order_sn || '').trim();
    const reason = String(body.cancel_reason || body.reason || '').trim();
    const result = cancelOrderFromFrontdesk(sourceStoreId, orderSn, reason, {
      operator: body.operator || sourceStoreId,
      allowAdmin: isAdminAuthorized(req, reqUrl)
    });
    if (!result.ok) {
      sendJsonResponse(res, result.statusCode || 400, { ok: false, error: result.message });
      return;
    }
    sendJsonResponse(res, 200, result);
    return;
  }

  sendJsonResponse(res, 404, { ok: false, error: '未知前台接口' });
}

/** 处理 HTTP 请求 */
function handleHttpRequest(req, res) {
  let reqUrl;
  try {
    reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (err) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  if (reqUrl.pathname === '/health') {
    const storeStats = {};
    for (const c of clients.values()) {
      if (!c.authenticated) continue;
      if (!storeStats[c.storeId]) storeStats[c.storeId] = { frontdesk: 0, merchant: 0, viewer: 0 };
      storeStats[c.storeId][c.role] = (storeStats[c.storeId][c.role] || 0) + 1;
    }
    sendJsonResponse(res, 200, {
      ok: true,
      online_total: clients.size,
      cached_orders: orderCache.size,
      rules_count: currentRules.length,
      stores: storeStats,
      timestamp: unixNow()
    });
    return;
  }

  if (reqUrl.pathname === '/api/wecom/callback') {
    if (req.method === 'GET') {
      const v = dailyReport.verifyWeComCallback(reqUrl.searchParams);
      if (v.ok) {
        log('INFO', '企业微信回调 URL 校验通过');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(v.echostr);
      } else {
        log('WARN', `企业微信回调 URL 校验失败: ${v.error}`);
        res.writeHead(v.status || 400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(v.error || 'verify failed');
      }
      return;
    }
    if (req.method === 'POST') {
      let bytes = 0;
      let aborted = false;
      req.on('data', (c) => {
        bytes += c.length;
        if (bytes > 1024 * 1024 && !aborted) {
          aborted = true;
          res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Payload too large');
          req.destroy();
        }
      });
      req.on('end', () => {
        if (!aborted && !res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('success');
        }
      });
      req.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('success');
        }
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  if (reqUrl.pathname.startsWith('/api/admin/')) {
    handleAdminApi(req, res, reqUrl).catch((err) => {
      log('ERROR', `管理接口未捕获异常: ${err.message}`);
      if (!res.headersSent) {
        sendJsonResponse(res, 500, { ok: false, error: '服务器内部错误' });
      }
    });
    return;
  }

  if (reqUrl.pathname.startsWith('/api/merchant/')) {
    handleMerchantApi(req, res, reqUrl).catch((err) => {
      log('ERROR', `商户接口未捕获异常: ${err.message}`);
      if (!res.headersSent) {
        sendJsonResponse(res, 500, { ok: false, error: '服务器内部错误' });
      }
    });
    return;
  }

  if (reqUrl.pathname.startsWith('/api/frontdesk/')) {
    handleFrontdeskApi(req, res, reqUrl).catch((err) => {
      log('ERROR', `前台接口未捕获异常: ${err.message}`);
      if (!res.headersSent) {
        sendJsonResponse(res, 500, { ok: false, error: '服务器内部错误' });
      }
    });
    return;
  }

  if (reqUrl.pathname.startsWith('/api/public/')) {
    handlePublicApi(req, res, reqUrl).catch((err) => {
      log('ERROR', `公开接口未捕获异常: ${err.message}`);
      if (!res.headersSent) {
        sendJsonResponse(res, 500, { ok: false, error: '服务器内部错误' });
      }
    });
    return;
  }

  if (reqUrl.pathname === '/admin') {
    serveHtml(res, ADMIN_HTML_PATH, 'admin.html not found');
    return;
  }

  if (reqUrl.pathname === '/desk') {
    serveHtml(res, DESK_HTML_PATH, 'desk.html not found');
    return;
  }

  if (reqUrl.pathname === '/menu') {
    if (config.enablePublicMenu === false) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Public menu disabled');
      return;
    }
    serveHtml(res, MENU_HTML_PATH, 'menu.html not found');
    return;
  }

  if (reqUrl.pathname === '/' || reqUrl.pathname === '/merchant') {
    serveHtml(res, MERCHANT_HTML_PATH, 'merchant.html not found');
    return;
  }

  if (reqUrl.pathname.startsWith('/audio/')) {
    const fileName = reqUrl.pathname.slice('/audio/'.length);
    if (/^[a-zA-Z0-9_-]+\.wav$/.test(fileName)) {
      const fullPath = path.join(AUDIO_DIR, fileName);
      if (fs.existsSync(fullPath)) {
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Cache-Control': 'public, max-age=3600'
        });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }
      // 兜底返回服务端零依赖预合成的标准提示音，彻底消除网页端音频 404
      const synthBuf = getBuiltinWavBuffer(fileName);
      if (synthBuf) {
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': synthBuf.length,
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(synthBuf);
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Audio Not Found');
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

function handleUpgrade(req, socket) {
  const wsKey = req.headers['sec-websocket-key'];
  if (!wsKey) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(wsKey + WS_GUID, 'binary')
    .digest('base64');

  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n'
  ];
  socket.write(responseHeaders.join('\r\n'));

  if (socket && typeof socket.setNoDelay === 'function') {
    socket.setNoDelay(true);
  }
  const nowMs = Date.now();
  const session = {
    id: `c_${nextClientSeq++}`,
    socket: socket,
    ip: getClientIp(req),
    authenticated: false,
    storeId: '',
    role: '',
    connectedAt: nowMs,
    lastSeen: nowMs,
    closed: false
  };
  clients.set(session.id, session);
  attachFrameParser(session);

  let reqUrl;
  try {
    reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch (err) {
    reqUrl = null;
  }

  const token = (reqUrl && reqUrl.searchParams.get('token')) || req.headers['x-auth-token'] || '';
  const storeId = (reqUrl && reqUrl.searchParams.get('store_id')) || req.headers['x-store-id'] || '';
  const role = (reqUrl && reqUrl.searchParams.get('role')) || req.headers['x-role'] || '';

  if (token || storeId || role) {
    tryAuthenticate(session, token, storeId, role);
  }
}

const heartbeatTimer = setInterval(() => {
  const now = Date.now();
  const timeout = config.heartbeatTimeoutMs || 45000;
  for (const session of Array.from(clients.values())) {
    if (!session.authenticated && (now - (session.connectedAt || session.lastSeen) > AUTH_TIMEOUT_MS)) {
      log('WARN', `未鉴权连接超时断开: ${session.id} ip=${session.ip}`);
      closeClient(session, 1008, 'Auth timeout');
      continue;
    }
    if (now - session.lastSeen > timeout) {
      log('WARN', `心跳超时清理连接: ${session.id} store=${session.storeId} role=${session.role}`);
      closeClient(session, 1001, 'Heartbeat timeout');
      continue;
    }
    // 主动下发 RFC 6455 协议层 Ping 帧（0x9），避免浏览器后台标签页 JS 节流导致每 3 分钟假掉线
    if (session.authenticated && !session.closed && session.socket && !session.socket.destroyed) {
      const lastPing = session.lastPingSentAt || 0;
      if (now - lastPing >= 20000) {
        session.lastPingSentAt = now;
        try {
          session.socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
        } catch (err) {}
      }
    }
  }
  for (const [tk, info] of Array.from(downloadTickets.entries())) {
    if (now > info.expiresAt) downloadTickets.delete(tk);
  }
  for (const [ipKey, info] of Array.from(authFailures.entries())) {
    const lockExpired = !info.lockedUntil || now >= info.lockedUntil;
    const winExpired = now - info.firstAt > AUTH_WINDOW_MS;
    if (lockExpired && winExpired) authFailures.delete(ipKey);
  }
  for (const [rKey, rec] of Array.from(publicRateLimits.entries())) {
    if (now - rec.windowStart > 120000) publicRateLimits.delete(rKey);
  }
  pruneExpiredPreorders();
  // 定时按阈值压缩冗余订单日志（避免长期运行 orders.jsonl 无限膨胀）
  if (journalLineCount > Math.max(5000, orderCache.size * 2.2)) {
    compactOrderJournal();
  }
  // 定时暂停接单到期自动恢复
  const nowSec = unixNow();
  let pauseExpiredAny = false;
  for (const r of currentRules) {
    if (r.PauseAcceptMode === 'timed' && r.PauseAcceptUntil > 0 && r.PauseAcceptUntil <= nowSec) {
      r.PauseAcceptMode = '';
      r.PauseAcceptUntil = 0;
      r.PauseAcceptReason = '';
      pauseExpiredAny = true;
      log('INFO', `商户定时暂停接单已到期，自动恢复接单: store=${r.TargetStoreId}`);
    }
  }
  if (pauseExpiredAny) {
    saveRules(currentRules);
    pushMerchantProfiles();
    pushRulesToFrontdesk(null);
  }
}, config.heartbeatCheckIntervalMs || 10000);
heartbeatTimer.unref();

const dailyReportTimer = setInterval(() => {
  dailyReport.checkSchedule().catch((err) => {
    log('ERROR', `定时检查日报任务失败: ${err.message}`);
  });
}, 20000);
dailyReportTimer.unref();

const servers = [];

if (config.wsPort > 0) {
  const wsServer = http.createServer(handleHttpRequest);
  wsServer.on('upgrade', handleUpgrade);
  wsServer.listen(config.wsPort, config.host, () => {
    const base = `http://127.0.0.1:${config.wsPort}`;
    log('INFO', `WS 服务已启动: ws://${config.host}:${config.wsPort}/ws  老板后台: /admin  前台点单台: /desk  商户页: /merchant  健康检查: /health`);
    if (autoInitNotice) {
      console.log('==============================================================');
      console.log('首次启动已自动生成随机密钥并写入: ' + autoInitNotice.path);
      console.log('  总控管理密钥 (adminToken): ' + autoInitNotice.adminToken);
      console.log('  前台接入密钥 (authToken) : ' + autoInitNotice.authToken);
      console.log('快速体验入口:');
      console.log('  老板总控后台: ' + base + '/admin');
      console.log('  前台点单台  : ' + base + '/desk');
      console.log('  示例商户页  : ' + base + '/merchant?store_id=merchant_demo');
      console.log('==============================================================');
    }
  });
  servers.push(wsServer);
}

if (config.wssPort > 0 && config.tlsCertPath && config.tlsKeyPath) {
  try {
    const tlsOptions = {
      cert: fs.readFileSync(config.tlsCertPath),
      key: fs.readFileSync(config.tlsKeyPath),
      minVersion: 'TLSv1.2'
    };
    const wssServer = https.createServer(tlsOptions, handleHttpRequest);
    wssServer.on('upgrade', handleUpgrade);
    wssServer.listen(config.wssPort, config.host, () => {
      log('INFO', `WSS (TLS 1.2+) 服务已启动: wss://${config.host}:${config.wssPort}/ws`);
    });
    servers.push(wssServer);
  } catch (err) {
    log('ERROR', `WSS 服务启动失败: ${err.message}`);
  }
}

function shutdown() {
  isShuttingDown = true;
  log('INFO', '正在关闭中转服务...');
  for (const session of Array.from(clients.values())) {
    closeClient(session, 1001, 'Server shutting down');
  }
  closeJournalAppendFd();
  for (const s of servers) {
    s.close();
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => {
  log('ERROR', `未捕获异常: ${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (reason) => {
  log('ERROR', `未处理 Promise 拒绝: ${reason}`);
});
