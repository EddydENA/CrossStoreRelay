/**
 * 跨店点单每日对账自动推送与多通道发送引擎（零外部 npm 依赖）
 * 支持通道：
 *   1. 飞书企业自建应用私聊（App ID + App Secret -> tenant_access_token -> open_id）
 *   2. 群机器人 Webhook（自动识别飞书 / 企业微信 / 钉钉，或通用 JSON）
 *   3. PushPlus 微信直达推送（商户侧零公众号门槛）
 *   4. WxPusher 微信推送（全局 AppToken + 商户 UID）
 * 持久化文件：
 *   - data/report_config.json       ：推送配置与密钥
 *   - data/daily_report_state.json  ：最近自动推送日期与最近 20 条推送记录
 */

'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

const BJ_OFFSET_MS = 8 * 3600 * 1000;
const MAX_PUSH_LOGS = 20;
const DEFAULT_PUSH_TIME = '00:00';
const DEFAULT_TIMEOUT_MS = 10000;

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

/** 固定北京时间（UTC+8）日期时间拆分 */
function getBeijingNowParts(nowMs) {
  const ms = typeof nowMs === 'number' ? nowMs : Date.now();
  const bj = new Date(ms + BJ_OFFSET_MS);
  const y = bj.getUTCFullYear();
  const m = bj.getUTCMonth() + 1;
  const d = bj.getUTCDate();
  const hh = bj.getUTCHours();
  const mm = bj.getUTCMinutes();
  const ss = bj.getUTCSeconds();

  const prev = new Date(ms + BJ_OFFSET_MS - 24 * 3600 * 1000);
  const py = prev.getUTCFullYear();
  const pm = prev.getUTCMonth() + 1;
  const pd = prev.getUTCDate();

  const wk = new Date(ms + BJ_OFFSET_MS - 6 * 24 * 3600 * 1000);
  const wy = wk.getUTCFullYear();
  const wm = wk.getUTCMonth() + 1;
  const wd = wk.getUTCDate();

  let lmy = y;
  let lmm = m - 1;
  if (lmm <= 0) {
    lmm = 12;
    lmy = y - 1;
  }

  return {
    dateStr: `${y}-${pad2(m)}-${pad2(d)}`,
    timeStr: `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`,
    hhmm: `${pad2(hh)}:${pad2(mm)}`,
    dateTimeStr: `${y}-${pad2(m)}-${pad2(d)} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`,
    monthStr: `${y}-${pad2(m)}`,
    prevDateStr: `${py}-${pad2(pm)}-${pad2(pd)}`,
    weekStartStr: `${wy}-${pad2(wm)}-${pad2(wd)}`,
    prevMonthStr: `${py}-${pad2(pm)}`,
    lastMonthStr: `${lmy}-${pad2(lmm)}`
  };
}

/** 规范化推送时间 HH:mm */
function normalizePushTime(val) {
  const s = String(val || '').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return DEFAULT_PUSH_TIME;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return DEFAULT_PUSH_TIME;
  return `${pad2(hh)}:${pad2(mm)}`;
}

/** 规范化商户可选专属推送时间（留空返回空串表示跟随全局） */
function normalizeOptionalPushTime(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return '';
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return '';
  return `${pad2(hh)}:${pad2(mm)}`;
}

/** 规范化账单统计日期模式（auto | today | yesterday） */
function normalizeDailyPushPeriod(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'today' || s === 'yesterday') return s;
  return 'auto';
}

/** 根据推送时间和统计周期模式解析实际应统计的账单日期（YYYY-MM-DD） */
function resolveReportDateStr(bj, pushTime, periodMode) {
  const mode = normalizeDailyPushPeriod(periodMode);
  if (mode === 'today') return bj.dateStr;
  if (mode === 'yesterday') return bj.prevDateStr;
  const t = normalizePushTime(pushTime);
  const hh = parseInt(t.slice(0, 2), 10);
  return (Number.isFinite(hh) && hh >= 6) ? bj.dateStr : bj.prevDateStr;
}

/** 规范化外部访问基地址（去除末尾斜杠） */
function normalizeBaseUrl(val) {
  const s = String(val || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

/** 校验 http/https URL */
function isValidHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

/** 格式化分值为元（保留 2 位小数） */
function fenToYuan(fen) {
  return (Math.round(Number(fen || 0)) / 100).toFixed(2);
}

/** 发起 HTTP/HTTPS JSON 请求 */
function postJson(rawUrl, bodyObj, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      reject(new Error('目标 URL 无效'));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('仅支持 http/https 协议'));
      return;
    }
    const payload = Buffer.from(JSON.stringify(bodyObj || {}), 'utf8');
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': payload.length
      }, headers || {})
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : {};
        } catch (e) {
          json = null;
        }
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    req.setTimeout(timeoutMs || DEFAULT_TIMEOUT_MS, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** 发起 HTTP/HTTPS GET JSON 请求 */
function getJson(rawUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      reject(new Error('目标 URL 无效'));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('仅支持 http/https 协议'));
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'GET'
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : {};
        } catch (e) {
          json = null;
        }
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    req.setTimeout(timeoutMs || DEFAULT_TIMEOUT_MS, () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 安全按 UTF-8 字节长度截断文本，避免切断中文多字节字符 */
function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(String(text || ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xC0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

/** 将企业微信接口错误码翻译为清晰中文提示 */
function formatWeComError(errcode, errmsg) {
  const code = Number(errcode);
  if (code === 60020) {
    return '服务器出口 IP 未加入企业微信应用「企业可信 IP」白名单（errcode=60020），请先在企微应用后台添加服务器公网 IP';
  }
  if (code === 81013 || code === 60111) {
    return `找不到接收人 UserID 或其不在该应用可见范围内（errcode=${code}），请核对企微通讯录账号及应用可见范围`;
  }
  if (code === 40013 || code === 40001) {
    return `企业微信 CorpID 或 Secret 无效（errcode=${code}），请核对配置`;
  }
  if (code === 301002 || code === 40056) {
    return `应用 AgentId 无效或无权操作（errcode=${code}）`;
  }
  return `企业微信接口错误（errcode=${errcode}）: ${errmsg || '未知错误'}`;
}

/** 构造商户端无密钥只读查看链接 */
function buildMerchantViewUrl(publicBaseUrl, storeId) {
  const base = normalizeBaseUrl(publicBaseUrl);
  if (!base || !storeId) return '';
  return `${base}/merchant?store_id=${encodeURIComponent(storeId)}`;
}

/** 构造员工端接单查看链接（支持附带短期免密签名 st） */
function buildStaffViewUrl(publicBaseUrl, storeId, shortToken) {
  const base = normalizeBaseUrl(publicBaseUrl);
  if (!base || !storeId) return '';
  const qs = [`store_id=${encodeURIComponent(storeId)}`];
  if (shortToken) qs.push(`st=${encodeURIComponent(shortToken)}`);
  return `${base}/staff?${qs.join('&')}`;
}

/** 构造老板后台链接（不携带任何密钥） */
function buildAdminViewUrl(publicBaseUrl) {
  const base = normalizeBaseUrl(publicBaseUrl);
  if (!base) return '';
  return `${base}/admin`;
}

/** 获取热销 Top 3 文本行 */
function formatTopDishes(dishStats, limit) {
  const list = Array.isArray(dishStats) ? dishStats.slice(0, limit || 3) : [];
  if (list.length === 0) return '暂无已接单菜品';
  return list.map((d, i) => `${i + 1}. ${d.name}（${d.qty}份 / ¥${fenToYuan(d.amount_fen)}）`).join('\n');
}

/** 格式化规则中的抽成标准文本（兼容 percent / per_order / cost_price） */
function formatRuleCommissionLabel(rule) {
  if (!rule) return '0%';
  const t = String(rule.CommissionType || 'percent').trim().toLowerCase();
  if (t === 'per_order') return `¥${Number(rule.CommissionPerOrderYuan || 0).toFixed(2)}/单`;
  if (t === 'cost_price') return '按供货底价差额';
  return `${Number(rule.CommissionRate || 0)}%`;
}

/** 构建老板全店或单商户对账报告纯文本（支持日报/周报/月报/今日实时） */
function buildBossReportText(opts) {
  const brand = opts.brandName || '跨店点单';
  const title = opts.title || '每日对账日报';
  const periodLabel = opts.periodLabel || '';
  const summary = opts.summary || {};
  const settlement = opts.settlement || { by_merchant: [], totals: {} };
  const totals = settlement.totals || {};
  const singleRule = opts.singleMerchantRule || null;

  const lines = [
    singleRule
      ? `【${brand} · ${singleRule.MerchantName || singleRule.TargetStoreId} ${title}】`
      : `【${brand} · ${title}】`,
    `统计周期：${periodLabel}`
  ];
  if (singleRule) {
    lines.push(`抽成标准：${formatRuleCommissionLabel(singleRule)} | 配送：${singleRule.DeliveryMethod || '商户配送'}`);
  }
  lines.push(
    `总单量：${summary.total_count || 0} 笔（已接 ${summary.accepted_count || 0} / 待接 ${summary.pending_count || 0} / 拒单 ${summary.rejected_count || 0} / 取消 ${summary.cancelled_count || 0}）`,
    `已接单成交额：¥${fenToYuan(totals.gross_amount_fen !== undefined ? totals.gross_amount_fen : summary.accepted_amount_fen)}`,
    `应收抽成合计：¥${fenToYuan(totals.commission_amount_fen || 0)}`,
    `抽成后应结商户：¥${fenToYuan(totals.net_settlement_fen || 0)}`
  );

  if (!singleRule) {
    // 合并结算数据与当前全部已配置合作商户，0 单商户也常显，避免老板误以为没有分商户统计
    const mergedMap = new Map();
    const byMerchant = Array.isArray(settlement.by_merchant) ? settlement.by_merchant : [];
    for (const m of byMerchant) {
      mergedMap.set(m.store_id, m);
    }
    const rules = Array.isArray(opts.rules) ? opts.rules : [];
    for (const r of rules) {
      if (!r || !r.TargetStoreId) continue;
      if (!mergedMap.has(r.TargetStoreId)) {
        mergedMap.set(r.TargetStoreId, {
          store_id: r.TargetStoreId,
          merchant_name: r.MerchantName || r.TargetStoreId,
          accepted_count: 0,
          gross_amount_fen: 0,
          commission_label: formatRuleCommissionLabel(r),
          commission_amount_fen: 0,
          net_settlement_fen: 0
        });
      }
    }
    const mergedList = Array.from(mergedMap.values());
    if (mergedList.length > 0) {
      lines.push('--- 分商户明细 ---');
      for (const m of mergedList) {
        lines.push(
          `• ${m.merchant_name}：${m.accepted_count}笔 | 成交 ¥${fenToYuan(m.gross_amount_fen)} | 抽成 ${m.commission_label || '0%'}（-¥${fenToYuan(m.commission_amount_fen)}）| 实结 ¥${fenToYuan(m.net_settlement_fen)}`
        );
      }
    }
  }

  const topLimit = singleRule ? 5 : 3;
  if (Array.isArray(opts.dishStats) && opts.dishStats.length > 0) {
    lines.push(`--- 热销 Top ${topLimit} ---`);
    lines.push(formatTopDishes(opts.dishStats, topLimit));
  }

  if (singleRule) {
    const mUrl = buildMerchantViewUrl(opts.publicBaseUrl, singleRule.TargetStoreId);
    if (mUrl) lines.push(`商户明细：${mUrl}`);
  }
  const adminUrl = buildAdminViewUrl(opts.publicBaseUrl);
  if (adminUrl) {
    lines.push(`总控后台：${adminUrl}`);
  }
  return lines.join('\n');
}

/** 构建单个合作商户每日对账文本（含本月累计实结与无密钥只读链接） */
function buildMerchantReportText(opts) {
  const brand = opts.brandName || '跨店点单';
  const merchantName = opts.merchantName || opts.storeId || '合作商户';
  const dateLabel = opts.dateLabel || '';
  const summary = opts.summary || {};
  const dayStl = opts.daySettlement || {};
  const monthStl = opts.monthSettlement || {};
  const lines = [
    `【${brand} · ${merchantName} 每日对账单】`,
    `账单日期：${dateLabel}`,
    `当日订单：已接 ${summary.accepted_count || 0} 笔 / 拒单 ${summary.rejected_count || 0} 笔 / 取消 ${summary.cancelled_count || 0} 笔`,
    `当日成交额：¥${fenToYuan(dayStl.gross_amount_fen !== undefined ? dayStl.gross_amount_fen : summary.accepted_amount_fen)}`,
    `当日抽成扣除：-¥${fenToYuan(dayStl.commission_amount_fen || 0)}${dayStl.commission_label ? '（' + dayStl.commission_label + '）' : ''}`,
    `当日实结金额：¥${fenToYuan(dayStl.net_settlement_fen || 0)}`,
    '--- 本月累计 ---',
    `本月已接单：${monthStl.accepted_count || 0} 笔 | 成交 ¥${fenToYuan(monthStl.gross_amount_fen || 0)} | 累计实结 ¥${fenToYuan(monthStl.net_settlement_fen || 0)}`
  ];

  if (Array.isArray(opts.dishStats) && opts.dishStats.length > 0) {
    lines.push('--- 热销 Top 3 ---');
    lines.push(formatTopDishes(opts.dishStats, 3));
  }

  const mUrl = buildMerchantViewUrl(opts.publicBaseUrl, opts.storeId);
  if (mUrl) {
    lines.push(`查看明细/导出对账表：${mUrl}`);
  }
  return lines.join('\n');
}

/** 创建每日对账推送控制器 */
function createDailyReportManager(deps) {
  const configPath = deps.configPath;
  const statePath = deps.statePath;
  const writeAtomicFsync = deps.writeAtomicFsync;
  const ensureDataDir = deps.ensureDataDir;
  const getRules = deps.getRules;
  const getOnlineMerchantIds = typeof deps.getOnlineMerchantIds === 'function' ? deps.getOnlineMerchantIds : (() => []);
  const getMerchantPauseState = typeof deps.getMerchantPauseState === 'function'
    ? deps.getMerchantPauseState
    : (() => ({ paused: false, label: '正常接单' }));
  const queryOrders = deps.queryOrders;
  const buildSettlementSummary = deps.buildSettlementSummary;
  const buildDishStats = deps.buildDishStats;
  const log = deps.log || (() => {});
  const brandName = deps.brandName || '跨店点单';
  const defaultPublicBaseUrl = normalizeBaseUrl(deps.defaultPublicBaseUrl || '');

  // 可覆盖的第三方 API 地址（供本地自动化测试注入模拟服务）
  const endpoints = Object.assign({
    feishuTokenUrl: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    feishuSendMsgUrl: 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id',
    pushplusUrl: 'https://www.pushplus.plus/send',
    wxpusherUrl: 'https://wxpusher.zjiecode.com/api/send/message',
    wecomTokenUrl: 'https://qyapi.weixin.qq.com/cgi-bin/gettoken',
    wecomSendMsgUrl: 'https://qyapi.weixin.qq.com/cgi-bin/message/send',
    wecomMenuUrl: 'https://qyapi.weixin.qq.com/cgi-bin/menu/create'
  }, deps.endpoints || {});

  // tenant_access_token 内存缓存
  const tokenCache = { appId: '', token: '', expireAtMs: 0 };
  // 企业微信 access_token 内存缓存
  const wecomTokenCache = { cacheKey: '', token: '', expireAtMs: 0 };

  function defaultConfig() {
    return {
      enabled: false,
      push_time: DEFAULT_PUSH_TIME,
      skip_empty: true,
      public_base_url: defaultPublicBaseUrl,
      feishu_app_id: '',
      feishu_app_secret: '',
      feishu_boss_open_id: '',
      feishu_boss_webhook: '',
      wxpusher_app_token: '',
      wecom_corp_id: '',
      wecom_agent_id: '',
      wecom_corp_secret: '',
      wecom_boss_userid: '',
      wecom_cb_token: '',
      wecom_cb_aes_key: ''
    };
  }

  function loadReportConfig() {
    ensureDataDir();
    const base = defaultConfig();
    if (!fs.existsSync(configPath)) return base;
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          enabled: Boolean(raw.enabled),
          push_time: normalizePushTime(raw.push_time),
          skip_empty: raw.skip_empty !== false,
          public_base_url: raw.public_base_url !== undefined ? normalizeBaseUrl(raw.public_base_url) : base.public_base_url,
          feishu_app_id: String(raw.feishu_app_id || '').trim(),
          feishu_app_secret: String(raw.feishu_app_secret || '').trim(),
          feishu_boss_open_id: String(raw.feishu_boss_open_id || '').trim(),
          feishu_boss_webhook: String(raw.feishu_boss_webhook || '').trim(),
          wxpusher_app_token: String(raw.wxpusher_app_token || '').trim(),
          wecom_corp_id: String(raw.wecom_corp_id || '').trim(),
          wecom_agent_id: String(raw.wecom_agent_id || '').trim(),
          wecom_corp_secret: String(raw.wecom_corp_secret || '').trim(),
          wecom_boss_userid: String(raw.wecom_boss_userid || '').trim(),
          wecom_cb_token: String(raw.wecom_cb_token || '').trim(),
          wecom_cb_aes_key: String(raw.wecom_cb_aes_key || '').trim()
        };
      }
    } catch (err) {
      log('WARN', `读取 report_config.json 失败，使用默认配置: ${err.message}`);
    }
    return base;
  }

  function saveReportConfig(nextCfg) {
    ensureDataDir();
    writeAtomicFsync(configPath, JSON.stringify(nextCfg, null, 2));
    // 如 App ID 或 Secret 发生变化，清空 token 缓存
    tokenCache.appId = '';
    tokenCache.token = '';
    tokenCache.expireAtMs = 0;
    wecomTokenCache.cacheKey = '';
    wecomTokenCache.token = '';
    wecomTokenCache.expireAtMs = 0;
  }

  function loadState() {
    ensureDataDir();
    if (!fs.existsSync(statePath)) return { last_auto_date: '', merchant_last_auto_dates: {}, logs: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const mDates = (raw && raw.merchant_last_auto_dates && typeof raw.merchant_last_auto_dates === 'object' && !Array.isArray(raw.merchant_last_auto_dates))
        ? Object.assign({}, raw.merchant_last_auto_dates)
        : {};
      return {
        last_auto_date: raw && raw.last_auto_date ? String(raw.last_auto_date) : '',
        merchant_last_auto_dates: mDates,
        logs: raw && Array.isArray(raw.logs) ? raw.logs.slice(0, MAX_PUSH_LOGS) : []
      };
    } catch (err) {
      log('WARN', `读取 daily_report_state.json 失败，已重置状态: ${err.message}`);
      return { last_auto_date: '', merchant_last_auto_dates: {}, logs: [] };
    }
  }

  function saveState(st) {
    ensureDataDir();
    const rawMap = (st.merchant_last_auto_dates && typeof st.merchant_last_auto_dates === 'object') ? st.merchant_last_auto_dates : {};
    const keys = Object.keys(rawMap);
    const trimmedMap = {};
    const keepKeys = keys.length > 200 ? keys.slice(keys.length - 200) : keys;
    for (const k of keepKeys) {
      if (rawMap[k]) trimmedMap[k] = String(rawMap[k]);
    }
    const clean = {
      last_auto_date: st.last_auto_date || '',
      merchant_last_auto_dates: trimmedMap,
      logs: Array.isArray(st.logs) ? st.logs.slice(0, MAX_PUSH_LOGS) : []
    };
    writeAtomicFsync(statePath, JSON.stringify(clean, null, 2));
  }

  let reportConfig = loadReportConfig();
  let state = loadState();
  let tickRunning = false;

  function getPublicConfigView() {
    return {
      enabled: Boolean(reportConfig.enabled),
      push_time: reportConfig.push_time,
      skip_empty: reportConfig.skip_empty !== false,
      public_base_url: reportConfig.public_base_url || '',
      feishu_app_id: reportConfig.feishu_app_id || '',
      has_feishu_secret: Boolean(reportConfig.feishu_app_secret),
      feishu_boss_open_id: reportConfig.feishu_boss_open_id || '',
      feishu_boss_webhook: reportConfig.feishu_boss_webhook || '',
      has_wxpusher_token: Boolean(reportConfig.wxpusher_app_token),
      wecom_corp_id: reportConfig.wecom_corp_id || '',
      wecom_agent_id: reportConfig.wecom_agent_id || '',
      has_wecom_secret: Boolean(reportConfig.wecom_corp_secret),
      wecom_boss_userid: reportConfig.wecom_boss_userid || '',
      wecom_cb_token: reportConfig.wecom_cb_token || '',
      has_wecom_cb_aes_key: Boolean(reportConfig.wecom_cb_aes_key),
      last_auto_date: state.last_auto_date || '',
      merchant_last_auto_dates: state.merchant_last_auto_dates || {},
      logs: state.logs.slice(0, MAX_PUSH_LOGS)
    };
  }

  /** 更新配置（密钥字段留空时保留原值，传入 clear_* 标志可显式清空） */
  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object') {
      throw new Error('配置参数无效');
    }
    const next = Object.assign({}, reportConfig);
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.push_time !== undefined) next.push_time = normalizePushTime(patch.push_time);
    if (patch.skip_empty !== undefined) next.skip_empty = Boolean(patch.skip_empty);
    if (patch.public_base_url !== undefined) {
      const rawUrl = String(patch.public_base_url || '').trim();
      next.public_base_url = rawUrl ? normalizeBaseUrl(rawUrl) : '';
      if (rawUrl && !next.public_base_url) throw new Error('外链基地址必须以 http:// 或 https:// 开头');
    }
    if (patch.feishu_app_id !== undefined) next.feishu_app_id = String(patch.feishu_app_id || '').trim();
    if (patch.clear_feishu_secret) {
      next.feishu_app_secret = '';
    } else if (typeof patch.feishu_app_secret === 'string' && patch.feishu_app_secret.trim()) {
      next.feishu_app_secret = patch.feishu_app_secret.trim();
    }
    if (patch.feishu_boss_open_id !== undefined) next.feishu_boss_open_id = String(patch.feishu_boss_open_id || '').trim();
    if (patch.feishu_boss_webhook !== undefined) {
      const wh = String(patch.feishu_boss_webhook || '').trim();
      if (wh && !isValidHttpUrl(wh)) throw new Error('飞书群 Webhook 地址必须以 http:// 或 https:// 开头');
      next.feishu_boss_webhook = wh;
    }
    if (patch.clear_wxpusher_token) {
      next.wxpusher_app_token = '';
    } else if (typeof patch.wxpusher_app_token === 'string' && patch.wxpusher_app_token.trim()) {
      next.wxpusher_app_token = patch.wxpusher_app_token.trim();
    }
    if (patch.wecom_corp_id !== undefined) next.wecom_corp_id = String(patch.wecom_corp_id || '').trim();
    if (patch.wecom_agent_id !== undefined) {
      const ag = String(patch.wecom_agent_id || '').trim();
      if (ag && !/^\d+$/.test(ag)) throw new Error('企业微信 AgentId 必须为纯数字');
      next.wecom_agent_id = ag;
    }
    if (patch.clear_wecom_secret) {
      next.wecom_corp_secret = '';
    } else if (typeof patch.wecom_corp_secret === 'string' && patch.wecom_corp_secret.trim()) {
      next.wecom_corp_secret = patch.wecom_corp_secret.trim();
    }
    if (patch.wecom_boss_userid !== undefined) next.wecom_boss_userid = String(patch.wecom_boss_userid || '').trim();
    if (patch.wecom_cb_token !== undefined) next.wecom_cb_token = String(patch.wecom_cb_token || '').trim();
    if (patch.clear_wecom_cb_aes_key) {
      next.wecom_cb_aes_key = '';
    } else if (typeof patch.wecom_cb_aes_key === 'string' && patch.wecom_cb_aes_key.trim()) {
      const aes = patch.wecom_cb_aes_key.trim();
      if (aes.length !== 43) throw new Error('企业微信 EncodingAESKey 长度必须为 43 位字符');
      next.wecom_cb_aes_key = aes;
    }

    reportConfig = next;
    saveReportConfig(reportConfig);
    return getPublicConfigView();
  }

  /** 绑定老板飞书 open_id（仅允许首次绑定或本人重绑，防他人抢绑） */
  function bindBossOpenId(openId, forceOverwrite) {
    const clean = String(openId || '').trim();
    if (!clean || !/^ou_[a-zA-Z0-9]+$/.test(clean) && clean.length < 6) {
      return { ok: false, error: '无效的飞书 open_id' };
    }
    if (reportConfig.feishu_boss_open_id && reportConfig.feishu_boss_open_id !== clean && !forceOverwrite) {
      return {
        ok: false,
        code: 'ALREADY_BOUND',
        error: '系统已绑定其他老板账号。如需更换，请先在总控后台「每日对账推送」中清空原 open_id。'
      };
    }
    const alreadySame = reportConfig.feishu_boss_open_id === clean;
    reportConfig.feishu_boss_open_id = clean;
    saveReportConfig(reportConfig);
    return { ok: true, already_bound_same: alreadySame, open_id: clean };
  }

  /** 获取并缓存飞书 tenant_access_token */
  async function getFeishuTenantToken(appId, appSecret) {
    if (!appId || !appSecret) throw new Error('未配置飞书 App ID 或 App Secret');
    const now = Date.now();
    if (tokenCache.appId === appId && tokenCache.token && now < tokenCache.expireAtMs - 5 * 60 * 1000) {
      return tokenCache.token;
    }
    const resp = await postJson(endpoints.feishuTokenUrl, {
      app_id: appId,
      app_secret: appSecret
    });
    const j = resp.json || {};
    if (resp.status < 200 || resp.status >= 300 || j.code !== 0 || !j.tenant_access_token) {
      throw new Error(`获取飞书 token 失败: ${j.msg || ('HTTP ' + resp.status)}`);
    }
    const expireSec = Math.max(60, Number(j.expire || 7200));
    tokenCache.appId = appId;
    tokenCache.token = String(j.tenant_access_token);
    tokenCache.expireAtMs = now + expireSec * 1000;
    return tokenCache.token;
  }

  /** 飞书企业自建应用私聊发送纯文本 */
  async function sendFeishuAppText(appId, appSecret, openId, text) {
    if (!openId) throw new Error('未绑定老板飞书 open_id');
    const token = await getFeishuTenantToken(appId, appSecret);
    const resp = await postJson(
      endpoints.feishuSendMsgUrl,
      {
        receive_id: openId,
        msg_type: 'text',
        content: JSON.stringify({ text: String(text || '') })
      },
      { Authorization: `Bearer ${token}` }
    );
    const j = resp.json || {};
    if (resp.status < 200 || resp.status >= 300 || j.code !== 0) {
      throw new Error(`飞书私聊发送失败: ${j.msg || ('HTTP ' + resp.status)}`);
    }
    return { message_id: (j.data && j.data.message_id) || '' };
  }

  /** 群机器人 Webhook 发送纯文本（兼容飞书 / 企微 / 钉钉） */
  async function sendWebhookText(webhookUrl, title, text, timeoutMs) {
    if (!isValidHttpUrl(webhookUrl)) throw new Error('Webhook 地址无效');
    const lower = String(webhookUrl).toLowerCase();
    const content = title ? `${title}\n${text}` : String(text || '');
    let body;
    if (lower.indexOf('feishu') >= 0 || lower.indexOf('larksuite') >= 0) {
      body = { msg_type: 'text', content: { text: content } };
    } else if (lower.indexOf('qyapi.weixin.qq.com') >= 0 || lower.indexOf('dingtalk.com') >= 0) {
      body = { msgtype: 'text', text: { content: content } };
    } else {
      body = { msg_type: 'text', title: title || '', text: String(text || '') };
    }
    const resp = await postJson(webhookUrl, body, null, timeoutMs);
    const j = resp.json || {};
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Webhook 发送失败: HTTP ${resp.status}`);
    }
    if (j.code !== undefined && j.code !== 0 && j.StatusCode !== 0) {
      throw new Error(`Webhook 返回错误: ${j.msg || j.errmsg || j.code}`);
    }
    if (j.errcode !== undefined && j.errcode !== 0) {
      throw new Error(`Webhook 返回错误: ${j.errmsg || j.errcode}`);
    }
    return { status: resp.status };
  }

  /** PushPlus 微信直达推送 */
  async function sendPushPlus(token, title, text, timeoutMs) {
    if (!token) throw new Error('未填写 PushPlus Token');
    const resp = await postJson(endpoints.pushplusUrl, {
      token: String(token).trim(),
      title: String(title || '每日对账单').slice(0, 80),
      content: String(text || ''),
      template: 'txt'
    }, null, timeoutMs);
    const j = resp.json || {};
    if (resp.status < 200 || resp.status >= 300 || (j.code !== undefined && j.code !== 200)) {
      throw new Error(`PushPlus 发送失败: ${j.msg || ('HTTP ' + resp.status)}`);
    }
    return { code: j.code || 200 };
  }

  /** WxPusher 微信推送（可选 url 字段支持商户在微信卡片中点击直达接单/对账控制台） */
  async function sendWxPusher(appToken, uid, title, text, timeoutMs, targetUrl) {
    if (!appToken) throw new Error('未在后台配置全局 WxPusher AppToken');
    if (!uid) throw new Error('未填写商户 WxPusher UID');
    const body = {
      appToken: String(appToken).trim(),
      summary: String(title || '每日对账单').slice(0, 60),
      content: String(text || ''),
      contentType: 1,
      uids: [String(uid).trim()]
    };
    if (targetUrl && isValidHttpUrl(targetUrl)) {
      body.url = String(targetUrl).trim();
    }
    const resp = await postJson(endpoints.wxpusherUrl, body, null, timeoutMs);
    const j = resp.json || {};
    if (resp.status < 200 || resp.status >= 300 || (j.code !== undefined && j.code !== 1000)) {
      throw new Error(`WxPusher 发送失败: ${j.msg || ('HTTP ' + resp.status)}`);
    }
    return { code: j.code || 1000 };
  }

  /** 获取并缓存企业微信自建应用 access_token */
  async function getWeComAccessToken(corpId, corpSecret, forceRefresh, timeoutMs) {
    const cid = String(corpId || '').trim();
    const sec = String(corpSecret || '').trim();
    if (!cid || !sec) throw new Error('未在后台配置企业微信 CorpID 或应用 Secret');
    const cacheKey = `${cid}:${crypto.createHash('sha256').update(sec).digest('hex').slice(0, 16)}`;
    const now = Date.now();
    if (!forceRefresh && wecomTokenCache.cacheKey === cacheKey && wecomTokenCache.token && now < wecomTokenCache.expireAtMs - 5 * 60 * 1000) {
      return wecomTokenCache.token;
    }
    const url = `${endpoints.wecomTokenUrl}?corpid=${encodeURIComponent(cid)}&corpsecret=${encodeURIComponent(sec)}`;
    const resp = await getJson(url, timeoutMs);
    const j = resp.json || {};
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`获取企业微信 access_token 失败: HTTP ${resp.status}`);
    }
    if (Number(j.errcode) !== 0 || !j.access_token) {
      throw new Error(formatWeComError(j.errcode !== undefined ? j.errcode : -1, j.errmsg));
    }
    const expireSec = Math.max(60, Number(j.expires_in || 7200));
    wecomTokenCache.cacheKey = cacheKey;
    wecomTokenCache.token = String(j.access_token);
    wecomTokenCache.expireAtMs = now + expireSec * 1000;
    return wecomTokenCache.token;
  }

  /** 企业微信自建应用发送纯文本消息（个人微信插件 100% 原生兼容，自动识别链接） */
  async function sendWeComMessage(corpId, agentId, corpSecret, toUser, title, text, timeoutMs) {
    const cid = String(corpId || '').trim();
    const aid = parseInt(String(agentId || '').trim(), 10);
    const sec = String(corpSecret || '').trim();
    const user = String(toUser || '').trim();
    if (!cid || !sec) throw new Error('未在后台配置企业微信 CorpID 或应用 Secret');
    if (!Number.isFinite(aid) || aid <= 0) throw new Error('未在后台配置有效的企业微信应用 AgentId');
    if (!user) throw new Error('未填写接收人企业微信 UserID');

    const content = truncateUtf8Bytes(title ? `${title}\n${text}` : String(text || ''), 2000);
    const payload = {
      touser: user,
      msgtype: 'text',
      agentid: aid,
      text: { content },
      safe: 0
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getWeComAccessToken(cid, sec, attempt > 0, timeoutMs);
      const sendUrl = `${endpoints.wecomSendMsgUrl}?access_token=${encodeURIComponent(token)}`;
      const resp = await postJson(sendUrl, payload, null, timeoutMs);
      const j = resp.json || {};
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`企业微信发送失败: HTTP ${resp.status}`);
      }
      const ec = Number(j.errcode);
      if (ec === 0) {
        return { msgid: j.msgid || '', invaliduser: j.invaliduser || '' };
      }
      if ((ec === 42001 || ec === 40014) && attempt === 0) {
        wecomTokenCache.token = '';
        wecomTokenCache.expireAtMs = 0;
        continue;
      }
      throw new Error(formatWeComError(ec, j.errmsg));
    }
    throw new Error('企业微信发送失败：重试后仍未成功');
  }

  /** 抽取 XML 标签文本（兼容 CDATA 与纯文本节点） */
  function extractXmlTag(xml, tagName) {
    const s = String(xml || '');
    const cdataRe = new RegExp(`<${tagName}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tagName}>`, 'i');
    const cm = cdataRe.exec(s);
    if (cm) return cm[1];
    const plainRe = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i');
    const pm = plainRe.exec(s);
    return pm ? pm[1].trim() : '';
  }

  /** 校验签名并解密企业微信 AES-256-CBC 密文 */
  function verifyAndDecryptWeComCipher(query, cipherBase64) {
    const readParam = (k) => {
      if (!query) return '';
      if (typeof query.get === 'function') return String(query.get(k) || '');
      return String(query[k] || '');
    };
    const msgSignature = readParam('msg_signature').trim();
    const timestamp = readParam('timestamp').trim();
    const nonce = readParam('nonce').trim();
    const encrypt = String(cipherBase64 || '').trim();

    const cbToken = String(reportConfig.wecom_cb_token || '').trim();
    const aesKeyStr = String(reportConfig.wecom_cb_aes_key || '').trim();
    const expectedCorpId = String(reportConfig.wecom_corp_id || '').trim();

    if (!cbToken || aesKeyStr.length !== 43) {
      return { ok: false, status: 400, error: '未配置企业微信回调 Token 或 EncodingAESKey' };
    }
    if (!msgSignature || !timestamp || !nonce || !encrypt) {
      return { ok: false, status: 400, error: '缺少企业微信回调校验参数' };
    }

    const expectedSig = crypto
      .createHash('sha1')
      .update([cbToken, timestamp, nonce, encrypt].sort().join(''), 'utf8')
      .digest('hex');

    const sigBuf = Buffer.from(msgSignature.toLowerCase(), 'utf8');
    const expBuf = Buffer.from(expectedSig.toLowerCase(), 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, status: 403, error: '回调签名校验失败' };
    }

    let plainBuf;
    try {
      const key = Buffer.from(aesKeyStr + '=', 'base64');
      if (key.length !== 32) {
        return { ok: false, status: 400, error: 'EncodingAESKey 解码长度无效' };
      }
      const iv = key.subarray(0, 16);
      const cipherBuf = Buffer.from(encrypt, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
      decipher.setAutoPadding(false);
      plainBuf = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
    } catch (err) {
      return { ok: false, status: 403, error: '回调密文解密失败' };
    }

    if (!plainBuf || plainBuf.length < 21) {
      return { ok: false, status: 403, error: '解密明文长度异常' };
    }
    const pad = plainBuf[plainBuf.length - 1];
    if (pad < 1 || pad > 32 || pad > plainBuf.length) {
      return { ok: false, status: 403, error: 'PKCS7 填充字节无效' };
    }
    for (let i = plainBuf.length - pad; i < plainBuf.length; i++) {
      if (plainBuf[i] !== pad) {
        return { ok: false, status: 403, error: 'PKCS7 填充校验失败' };
      }
    }
    const unpadded = plainBuf.subarray(0, plainBuf.length - pad);
    if (unpadded.length < 20) {
      return { ok: false, status: 403, error: '解包长度不足' };
    }
    const msgLen = unpadded.readUInt32BE(16);
    if (20 + msgLen > unpadded.length) {
      return { ok: false, status: 403, error: '消息长度字段越界' };
    }
    const msgText = unpadded.subarray(20, 20 + msgLen).toString('utf8');
    const receiveId = unpadded.subarray(20 + msgLen).toString('utf8');
    if (expectedCorpId && receiveId !== expectedCorpId) {
      return { ok: false, status: 403, error: 'receiveId 与当前 CorpID 不匹配' };
    }
    return { ok: true, status: 200, text: msgText };
  }

  /**
   * 校验企业微信「接收消息服务器 URL」GET 握手请求（SHA1 定长签名比对 + AES-256-CBC 解密 echostr）
   * @param {URLSearchParams|object} query
   */
  function verifyWeComCallback(query) {
    const readParam = (k) => {
      if (!query) return '';
      if (typeof query.get === 'function') return String(query.get(k) || '');
      return String(query[k] || '');
    };
    const res = verifyAndDecryptWeComCipher(query, readParam('echostr').trim());
    if (!res.ok) return res;
    return { ok: true, status: 200, echostr: res.text };
  }

  /**
   * 校验并解密企业微信 POST 回调 XML（文本消息与底部自定义菜单点击事件）
   * @param {URLSearchParams|object} query
   * @param {string} rawXml
   */
  function decryptWeComPostCallback(query, rawXml) {
    const encrypt = extractXmlTag(rawXml, 'Encrypt');
    if (!encrypt) {
      return { ok: false, status: 400, error: 'POST XML 缺少 Encrypt 字段' };
    }
    const res = verifyAndDecryptWeComCipher(query, encrypt);
    if (!res.ok) return res;
    const xml = res.text;
    return {
      ok: true,
      status: 200,
      raw_xml: xml,
      msg: {
        to_user: extractXmlTag(xml, 'ToUserName'),
        from_user: extractXmlTag(xml, 'FromUserName'),
        create_time: parseInt(extractXmlTag(xml, 'CreateTime'), 10) || 0,
        msg_type: extractXmlTag(xml, 'MsgType').toLowerCase(),
        content: extractXmlTag(xml, 'Content'),
        event: extractXmlTag(xml, 'Event').toLowerCase(),
        event_key: extractXmlTag(xml, 'EventKey'),
        msg_id: extractXmlTag(xml, 'MsgId'),
        agent_id: extractXmlTag(xml, 'AgentID')
      }
    };
  }

  /** 向指定企业微信 UserID（支持 id1|id2 多人）发送自定义纯文本消息 */
  async function sendWeComCustomText(toUser, title, text, timeoutMs) {
    return sendWeComMessage(
      reportConfig.wecom_corp_id,
      reportConfig.wecom_agent_id,
      reportConfig.wecom_corp_secret,
      toUser,
      title,
      text,
      timeoutMs || 6000
    );
  }

  /** 同步企业微信自建应用底部 3 栏二级自定义菜单（兼容个人微信插件） */
  async function syncWeComAppMenu(timeoutMs) {
    const cid = String(reportConfig.wecom_corp_id || '').trim();
    const aid = parseInt(String(reportConfig.wecom_agent_id || '').trim(), 10);
    const sec = String(reportConfig.wecom_corp_secret || '').trim();
    if (!cid || !sec || !Number.isFinite(aid) || aid <= 0) {
      return { ok: false, error: '尚未配置完整的企业微信 CorpID、AgentId 或 Secret' };
    }
    const menuPayload = {
      button: [
        {
          name: '老板查账',
          sub_button: [
            { type: 'click', name: '今日日报', key: 'CMD_BOSS_TODAY' },
            { type: 'click', name: '昨日日报', key: 'CMD_BOSS_YESTERDAY' },
            { type: 'click', name: '本月报表', key: 'CMD_BOSS_MONTH' },
            { type: 'click', name: '最近10单', key: 'CMD_BOSS_RECENT10' },
            { type: 'click', name: '商户与后台', key: 'CMD_BOSS_MERCHANTS' }
          ]
        },
        {
          name: '员工班次',
          sub_button: [
            { type: 'click', name: '本班流水', key: 'CMD_SHIFT_SUMMARY' },
            { type: 'click', name: '我来接班', key: 'CMD_TAKE_SHIFT' },
            { type: 'click', name: '待接订单', key: 'CMD_PENDING_ORDERS' },
            { type: 'click', name: '打开员工页', key: 'CMD_OPEN_STAFF_PAGE' }
          ]
        },
        {
          name: '快捷操作',
          sub_button: [
            { type: 'click', name: '一键接单', key: 'CMD_QUICK_ACCEPT' },
            { type: 'click', name: '快捷拒单', key: 'CMD_QUICK_REJECT' },
            { type: 'click', name: '暂停30分', key: 'CMD_PAUSE_30' },
            { type: 'click', name: '打烊停单', key: 'CMD_PAUSE_CLOSE' },
            { type: 'click', name: '恢复接单', key: 'CMD_RESUME_ACCEPT' }
          ]
        }
      ]
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getWeComAccessToken(cid, sec, attempt > 0, timeoutMs);
      const url = `${endpoints.wecomMenuUrl}?access_token=${encodeURIComponent(token)}&agentid=${encodeURIComponent(String(aid))}`;
      const resp = await postJson(url, menuPayload, null, timeoutMs || 8000);
      const j = resp.json || {};
      if (resp.status < 200 || resp.status >= 300) {
        return { ok: false, error: `同步菜单 HTTP 失败: ${resp.status}` };
      }
      const ec = Number(j.errcode);
      if (ec === 0) {
        return { ok: true, errcode: 0, errmsg: j.errmsg || 'ok', menu: menuPayload.button };
      }
      if ((ec === 42001 || ec === 40014) && attempt === 0) {
        wecomTokenCache.token = '';
        wecomTokenCache.expireAtMs = 0;
        continue;
      }
      return { ok: false, errcode: ec, error: formatWeComError(ec, j.errmsg) };
    }
    return { ok: false, error: '同步企微菜单失败：重试后仍未成功' };
  }

  function appendPushLog(entry) {
    const rec = {
      time: getBeijingNowParts().dateTimeStr,
      target_type: entry.target_type || '',
      target_name: entry.target_name || '',
      channel: entry.channel || '',
      date_label: entry.date_label || '',
      ok: Boolean(entry.ok),
      detail: String(entry.detail || '').slice(0, 120)
    };
    state.logs.unshift(rec);
    if (state.logs.length > MAX_PUSH_LOGS) state.logs.length = MAX_PUSH_LOGS;
    saveState(state);
    return rec;
  }

  /** 按 TargetStoreId 或 MerchantName 模糊匹配合作商户（精确优先，其次包含） */
  function findMerchantRule(queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return null;
    const rules = getRules() || [];
    const exact = rules.find((r) =>
      String(r.TargetStoreId || '').toLowerCase() === q ||
      String(r.MerchantName || '').toLowerCase() === q
    );
    if (exact) return exact;
    return rules.find((r) =>
      String(r.MerchantName || '').toLowerCase().includes(q) ||
      String(r.TargetStoreId || '').toLowerCase().includes(q)
    ) || null;
  }

  /** 生成老板端合作商户清单与实时状态文本 */
  function buildMerchantListReport() {
    const rules = getRules() || [];
    const onlineSet = new Set(getOnlineMerchantIds() || []);
    const lines = [`【${brandName} · 合作商户清单（共 ${rules.length} 家）】`];
    if (rules.length === 0) {
      lines.push('暂未配置任何合作商户，请登录总控后台添加。');
    } else {
      for (const r of rules) {
        const onlineText = onlineSet.has(r.TargetStoreId) ? '在线' : '离线';
        const ps = getMerchantPauseState(r) || { paused: false, label: '正常接单' };
        const acceptText = ps.paused ? `暂停中（${ps.reason || ps.label}）` : '正常接单';
        const pushMap = { wecom: '企业微信', pushplus: 'PushPlus', wxpusher: 'WxPusher', webhook: 'Webhook' };
        const pushText = (r.DailyPushType && r.DailyPushTarget) ? (pushMap[r.DailyPushType] || r.DailyPushType) : '未配推送';
        lines.push(`• ${r.MerchantName}（${r.TargetStoreId}）`);
        lines.push(`  状态：${onlineText} / ${acceptText} | 抽成：${formatRuleCommissionLabel(r)} | 推送：${pushText}`);
      }
      const sample = rules[0].MerchantName;
      lines.push('--- 快捷查单 ---');
      lines.push(`直接发商户名查本月，例如：「${sample}」「今日 ${sample}」「昨日 ${sample}」「周报 ${sample}」`);
    }
    const adminUrl = buildAdminViewUrl(reportConfig.public_base_url);
    if (adminUrl) lines.push(`总控后台：${adminUrl}`);
    return { periodLabel: '实时清单', summary: { total_count: rules.length }, settlement: { by_merchant: [], totals: {} }, text: lines.join('\n') };
  }

  /** 生成老板端指定周期（及可选单商户）的对账报告文本（供飞书查账机器人与日报复用） */
  function buildBossQueryReport(preset, merchantQuery) {
    const bj = getBeijingNowParts();
    const p = String(preset || 'today').trim().toLowerCase();
    const rules = getRules() || [];

    if (p === 'merchants' || p === '商户' || p === '商户列表' || p === '合作商户') {
      return buildMerchantListReport();
    }

    let singleRule = null;
    const rawM = String(merchantQuery || '').trim();
    if (rawM) {
      singleRule = findMerchantRule(rawM);
      if (!singleRule) {
        const names = rules.map((r) => r.MerchantName).filter(Boolean).join('、') || '暂无';
        return {
          ok: false,
          error: `未找到合作商户「${rawM}」。\n当前已配置商户：${names}\n发送「帮助」查看可用指令。`
        };
      }
    }

    const params = new URLSearchParams();
    if (singleRule) params.set('merchant', singleRule.TargetStoreId);
    let title = '实时对账快报';
    let periodLabel = bj.dateStr;

    if (p === 'yesterday' || p === '昨日' || p === '昨天') {
      params.set('from', bj.prevDateStr);
      params.set('to', bj.prevDateStr);
      title = '昨日对账日报';
      periodLabel = bj.prevDateStr;
    } else if (p === 'week' || p === '周报' || p === '近7日' || p === '近7天' || p === '本周') {
      params.set('from', bj.weekStartStr);
      params.set('to', bj.dateStr);
      title = '近7日对账周报';
      periodLabel = `${bj.weekStartStr} 至 ${bj.dateStr}`;
    } else if (p === 'month' || p === '本月') {
      params.set('month', bj.monthStr);
      title = '本月累计对账';
      periodLabel = `${bj.monthStr}（截至今日）`;
    } else if (p === 'last_month' || p === '上月') {
      params.set('month', bj.lastMonthStr);
      title = '上月结账对账单';
      periodLabel = bj.lastMonthStr;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(p)) {
      params.set('from', p);
      params.set('to', p);
      title = '每日对账日报';
      periodLabel = p;
    } else {
      params.set('from', bj.dateStr);
      params.set('to', bj.dateStr);
      title = '今日实时快报';
      periodLabel = `${bj.dateStr}（实时）`;
    }

    const qRes = queryOrders(params);
    const stl = buildSettlementSummary(qRes.orders, null);
    const dishes = buildDishStats(qRes.orders);
    const text = buildBossReportText({
      brandName,
      title,
      periodLabel,
      summary: qRes.summary,
      settlement: stl,
      dishStats: dishes,
      rules,
      singleMerchantRule: singleRule,
      publicBaseUrl: reportConfig.public_base_url
    });
    return { periodLabel, summary: qRes.summary, settlement: stl, text };
  }

  /** 向单个商户发送指定日期对账单 */
  async function sendMerchantDailyReport(rule, dateStr, isTest) {
    const pushType = String(rule.DailyPushType || '').trim().toLowerCase();
    const pushTarget = String(rule.DailyPushTarget || '').trim();
    if (!pushType || !pushTarget) {
      return { ok: false, skipped: true, reason: '未配置推送方式或目标' };
    }

    const monthStr = String(dateStr).slice(0, 7);
    const dayRes = queryOrders(new URLSearchParams({ from: dateStr, to: dateStr, merchant: rule.TargetStoreId }));
    if (!isTest && reportConfig.skip_empty && dayRes.summary.total_count === 0) {
      appendPushLog({
        target_type: 'merchant',
        target_name: rule.MerchantName,
        channel: pushType,
        date_label: dateStr,
        ok: true,
        detail: '当日无单，已跳过'
      });
      return { ok: true, skipped: true, reason: '当日无单，已跳过' };
    }

    const dayStlAll = buildSettlementSummary(dayRes.orders, null);
    const dayStl = dayStlAll.by_merchant[0] || {};
    const monthRes = queryOrders(new URLSearchParams({ month: monthStr, merchant: rule.TargetStoreId }));
    const monthStlAll = buildSettlementSummary(monthRes.orders, null);
    const monthStl = monthStlAll.by_merchant[0] || {};
    const dishes = buildDishStats(dayRes.orders);
    const title = isTest
      ? `[测试] ${brandName} · ${rule.MerchantName} 对账单`
      : `${brandName} · ${rule.MerchantName} 每日对账单（${dateStr}）`;
    const text = buildMerchantReportText({
      brandName,
      merchantName: rule.MerchantName,
      storeId: rule.TargetStoreId,
      dateLabel: dateStr,
      summary: dayRes.summary,
      daySettlement: dayStl,
      monthSettlement: monthStl,
      dishStats: dishes,
      publicBaseUrl: reportConfig.public_base_url
    });

    try {
      if (pushType === 'wecom') {
        await sendWeComMessage(
          reportConfig.wecom_corp_id,
          reportConfig.wecom_agent_id,
          reportConfig.wecom_corp_secret,
          pushTarget,
          title,
          text
        );
      } else if (pushType === 'pushplus') {
        await sendPushPlus(pushTarget, title, text);
      } else if (pushType === 'wxpusher') {
        const mUrl = buildMerchantViewUrl(reportConfig.public_base_url, rule.TargetStoreId);
        await sendWxPusher(reportConfig.wxpusher_app_token, pushTarget, title, text, undefined, mUrl);
      } else if (pushType === 'webhook') {
        await sendWebhookText(pushTarget, title, text);
      } else {
        throw new Error(`不支持的推送方式: ${pushType}`);
      }
      appendPushLog({
        target_type: 'merchant',
        target_name: rule.MerchantName,
        channel: pushType,
        date_label: dateStr,
        ok: true,
        detail: isTest ? '测试推送成功' : '推送成功'
      });
      return { ok: true, channel: pushType };
    } catch (err) {
      appendPushLog({
        target_type: 'merchant',
        target_name: rule.MerchantName,
        channel: pushType,
        date_label: dateStr,
        ok: false,
        detail: err.message
      });
      return { ok: false, channel: pushType, error: err.message };
    }
  }

  /** 执行一次老板 + 商户的日报推送 */
  async function triggerDailyReport(opts) {
    const options = opts || {};
    const bj = getBeijingNowParts();
    const dateStr = options.dateStr || bj.prevDateStr;
    const isTest = Boolean(options.isTest);
    const results = [];

    // 1. 仅测试指定商户
    if (options.onlyStoreId) {
      const rule = getRules().find((r) => r.TargetStoreId === options.onlyStoreId);
      if (!rule) return { ok: false, error: '未找到指定合作商户', results: [] };
      const effTime = normalizeOptionalPushTime(rule.DailyPushTime) || reportConfig.push_time;
      const mDateStr = options.dateStr || resolveReportDateStr(bj, effTime, rule.DailyPushPeriod);
      const res = await sendMerchantDailyReport(rule, mDateStr, isTest);
      results.push(Object.assign({ target: rule.MerchantName, type: 'merchant' }, res));
      return { ok: res.ok, date: mDateStr, results };
    }

    // 2. 老板全店报告
    const dayQuery = queryOrders(new URLSearchParams({ from: dateStr, to: dateStr }));
    const emptyBoss = !isTest && reportConfig.skip_empty && dayQuery.summary.total_count === 0;
    const bossReport = buildBossQueryReport(dateStr);
    const bossTitle = isTest
      ? `[测试] ${brandName} · 对账日报（${dateStr}）`
      : `${brandName} · 每日对账日报（${dateStr}）`;

    if (emptyBoss) {
      appendPushLog({
        target_type: 'boss',
        target_name: '老板',
        channel: 'all',
        date_label: dateStr,
        ok: true,
        detail: '当日无单，已跳过'
      });
      results.push({ target: '老板', type: 'boss', ok: true, skipped: true, reason: '当日无单，已跳过' });
    } else {
      let bossSentAny = false;
      if (reportConfig.feishu_app_id && reportConfig.feishu_app_secret && reportConfig.feishu_boss_open_id) {
        bossSentAny = true;
        try {
          await sendFeishuAppText(
            reportConfig.feishu_app_id,
            reportConfig.feishu_app_secret,
            reportConfig.feishu_boss_open_id,
            (isTest ? '【测试推送】\n' : '') + bossReport.text
          );
          appendPushLog({
            target_type: 'boss',
            target_name: '老板（飞书私聊）',
            channel: 'feishu_app',
            date_label: dateStr,
            ok: true,
            detail: isTest ? '测试推送成功' : '推送成功'
          });
          results.push({ target: '老板（飞书私聊）', type: 'boss', channel: 'feishu_app', ok: true });
        } catch (err) {
          appendPushLog({
            target_type: 'boss',
            target_name: '老板（飞书私聊）',
            channel: 'feishu_app',
            date_label: dateStr,
            ok: false,
            detail: err.message
          });
          results.push({ target: '老板（飞书私聊）', type: 'boss', channel: 'feishu_app', ok: false, error: err.message });
        }
      }
      if (reportConfig.feishu_boss_webhook) {
        bossSentAny = true;
        try {
          await sendWebhookText(reportConfig.feishu_boss_webhook, bossTitle, bossReport.text);
          appendPushLog({
            target_type: 'boss',
            target_name: '老板群（Webhook）',
            channel: 'webhook',
            date_label: dateStr,
            ok: true,
            detail: isTest ? '测试推送成功' : '推送成功'
          });
          results.push({ target: '老板群（Webhook）', type: 'boss', channel: 'webhook', ok: true });
        } catch (err) {
          appendPushLog({
            target_type: 'boss',
            target_name: '老板群（Webhook）',
            channel: 'webhook',
            date_label: dateStr,
            ok: false,
            detail: err.message
          });
          results.push({ target: '老板群（Webhook）', type: 'boss', channel: 'webhook', ok: false, error: err.message });
        }
      }
      if (reportConfig.wecom_corp_id && reportConfig.wecom_agent_id && reportConfig.wecom_corp_secret && reportConfig.wecom_boss_userid) {
        bossSentAny = true;
        try {
          await sendWeComMessage(
            reportConfig.wecom_corp_id,
            reportConfig.wecom_agent_id,
            reportConfig.wecom_corp_secret,
            reportConfig.wecom_boss_userid,
            bossTitle,
            bossReport.text
          );
          appendPushLog({
            target_type: 'boss',
            target_name: '老板（企业微信）',
            channel: 'wecom',
            date_label: dateStr,
            ok: true,
            detail: isTest ? '测试推送成功' : '推送成功'
          });
          results.push({ target: '老板（企业微信）', type: 'boss', channel: 'wecom', ok: true });
        } catch (err) {
          appendPushLog({
            target_type: 'boss',
            target_name: '老板（企业微信）',
            channel: 'wecom',
            date_label: dateStr,
            ok: false,
            detail: err.message
          });
          results.push({ target: '老板（企业微信）', type: 'boss', channel: 'wecom', ok: false, error: err.message });
        }
      }
      if (!bossSentAny && options.onlyBoss) {
        return {
          ok: false,
          error: '尚未配置完整的企业微信应用（CorpID + AgentId + Secret + 老板 UserID）、飞书应用或群 Webhook',
          date: dateStr,
          results
        };
      }
    }

    // 3. 合作商户日报（如未指定 onlyBoss）
    if (!options.onlyBoss) {
      for (const rule of getRules()) {
        if (!rule.DailyPushType || !rule.DailyPushTarget) continue;
        const mRes = await sendMerchantDailyReport(rule, dateStr, isTest);
        results.push(Object.assign({ target: rule.MerchantName, type: 'merchant' }, mRes));
      }
    }

    const anyFailed = results.some((r) => !r.ok);
    return { ok: !anyFailed, date: dateStr, results };
  }

  /** 定时调度检查（老板汇总与各合作商户按各自推送时间独立调度，建议每 20 秒调用一次） */
  async function checkSchedule(nowMs) {
    if (tickRunning || !reportConfig.enabled) return false;
    const bj = getBeijingNowParts(nowMs);
    if (!state.merchant_last_auto_dates || typeof state.merchant_last_auto_dates !== 'object') {
      state.merchant_last_auto_dates = {};
    }

    const needBoss = bj.hhmm >= reportConfig.push_time && state.last_auto_date !== bj.dateStr;
    const dueMerchants = [];
    for (const rule of (getRules() || [])) {
      if (!rule || !rule.TargetStoreId || !rule.DailyPushType || !rule.DailyPushTarget) continue;
      const effTime = normalizeOptionalPushTime(rule.DailyPushTime) || reportConfig.push_time;
      if (bj.hhmm >= effTime && state.merchant_last_auto_dates[rule.TargetStoreId] !== bj.dateStr) {
        dueMerchants.push({ rule, effTime });
      }
    }
    if (!needBoss && dueMerchants.length === 0) return false;

    tickRunning = true;
    try {
      let triggeredAny = false;
      if (needBoss) {
        // 先原子落盘标记今日已触发，防止服务重启或并发导致重复推送
        state.last_auto_date = bj.dateStr;
        saveState(state);
        const bossDateStr = resolveReportDateStr(bj, reportConfig.push_time, 'auto');
        log('INFO', `触发老板每日自动对账推送: 统计日期=${bossDateStr} 设定时间=${reportConfig.push_time} 当前北京时间=${bj.dateTimeStr}`);
        await triggerDailyReport({ dateStr: bossDateStr, isTest: false, onlyBoss: true });
        triggeredAny = true;
      }
      for (const item of dueMerchants) {
        const { rule, effTime } = item;
        state.merchant_last_auto_dates[rule.TargetStoreId] = bj.dateStr;
        saveState(state);
        const mDateStr = resolveReportDateStr(bj, effTime, rule.DailyPushPeriod);
        log('INFO', `触发商户每日自动对账推送: store=${rule.TargetStoreId} 统计日期=${mDateStr} 设定时间=${effTime} 周期=${normalizeDailyPushPeriod(rule.DailyPushPeriod)}`);
        try {
          await sendMerchantDailyReport(rule, mDateStr, false);
        } catch (err) {
          log('ERROR', `商户自动对账推送异常 (${rule.TargetStoreId}): ${err.message}`);
        }
        triggeredAny = true;
      }
      return triggeredAny;
    } catch (err) {
      log('ERROR', `每日自动对账推送异常: ${err.message}`);
      return false;
    } finally {
      tickRunning = false;
    }
  }

  // 实时新单/紧急停单推送幂等去重缓存（60 秒窗口，防止重连补发重复骚扰商户）
  const realtimePushCache = new Map();

  /**
   * 向合作商户异步推送实时来新单、催单或紧急停单提醒（复用 WeCom / PushPlus / WxPusher / 群 Webhook）
   * 绝不抛出未捕获异常阻塞主下单链路，超时控制在 6 秒内。
   * @param {object} rule 合作商户规则
   * @param {'order_new'|'order_cancelled'|'order_remind'} eventType 事件类型
   * @param {object} order 订单对象
   * @param {object} [opts] 可选扩展：{ targetWecomUsers, shortNo, staffUrl, serverAutoAccepted, reminderTag, reminderTitle, reminderBody }
   */
  async function notifyMerchantRealtimeEvent(rule, eventType, order, opts) {
    try {
      if (!rule || !order || !order.order_sn) return { ok: false, skipped: true };
      const options = opts && typeof opts === 'object' ? opts : {};
      const pushType = String(rule.DailyPushType || '').trim().toLowerCase();
      const defaultTarget = String(rule.DailyPushTarget || '').trim();
      const targetWecomUsers = String(options.targetWecomUsers || '').trim();

      // 若指定了员工当班企业微信 UserID，优先走企业微信私聊直达员工（隔离老板）
      const effPushType = (targetWecomUsers && reportConfig.wecom_corp_id && reportConfig.wecom_agent_id && reportConfig.wecom_corp_secret)
        ? 'wecom'
        : pushType;
      const effTarget = (effPushType === 'wecom' && targetWecomUsers) ? targetWecomUsers : defaultTarget;
      if (!effPushType || !effTarget) return { ok: false, skipped: true };

      const dedupKey = `${order.order_sn}:${eventType}:${options.reminderTag || ''}`;
      const now = Date.now();
      const prevAt = realtimePushCache.get(dedupKey) || 0;
      if (now - prevAt < 60000) {
        return { ok: true, skipped: true, reason: 'deduplicated' };
      }
      realtimePushCache.set(dedupKey, now);
      if (realtimePushCache.size > 2000) {
        for (const [k, ts] of Array.from(realtimePushCache.entries())) {
          if (now - ts > 120000) realtimePushCache.delete(k);
        }
      }

      const merchantName = rule.MerchantName || rule.TargetStoreId || '合作商户';
      const seat = order.computer_name || '吧台';
      const shortNo = String(options.shortNo || order.short_no || '').trim();
      const tagNo = shortNo ? ` #${shortNo}` : '';
      const itemsText = Array.isArray(order.items) && order.items.length > 0
        ? order.items.map((it) => `${it.name || ''}×${it.amount || 1}`).join('、')
        : '（无明细）';
      const isCancel = eventType === 'order_cancelled';
      const isRemind = eventType === 'order_remind';
      const isAutoAcc = Boolean(options.serverAutoAccepted || order.server_auto_accepted);

      let title;
      if (isCancel) {
        title = `【紧急停单${tagNo}】${merchantName} · ${seat} 已取消`;
      } else if (isRemind) {
        title = options.reminderTitle || `⚠️【紧急催单${tagNo}】${merchantName} · ${seat} 未接单`;
      } else if (isAutoAcc) {
        title = `✅【自动已接单${tagNo}】${merchantName} · ${seat} ¥${fenToYuan(order.total_amount_fen)}`;
      } else {
        title = `【新订单${tagNo}】${merchantName} · ${seat} ¥${fenToYuan(order.total_amount_fen)}`;
      }

      const lines = [];
      if (isCancel) {
        lines.push('⚠ 前台已强制取消订单，请立即核对并停止制作！');
      } else if (isRemind) {
        lines.push(options.reminderBody || '订单等待接单已超时，请立即处理！');
      } else if (isAutoAcc) {
        lines.push('系统已自动接单，请尽快制作！（如缺料，3 分钟内可回 0 原因 撤回拒单）');
      } else {
        lines.push(`收到来自 ${brandName} 的新订单，请及时接单制作！`);
      }
      lines.push(`机位/桌号：${seat}`);
      lines.push(`商品明细：${itemsText}`);
      lines.push(`订单金额：¥${fenToYuan(order.total_amount_fen)}`);
      if (isCancel) {
        lines.push(`原状态：${order.was_accepted ? '已接单（务必停做！）' : '待接单'}`);
        lines.push(`取消原因：${order.cancel_reason || '前台取消订单'}`);
      } else if (order.remark) {
        lines.push(`顾客备注：${order.remark}`);
      }

      // 纯文本快捷回复指引（个人微信插件 100% 原生兼容）
      if (effPushType === 'wecom' && !isCancel) {
        if (isAutoAcc) {
          lines.push(`▶ 缺料撤回：回「拒单${shortNo ? ' ' + shortNo : ''} 原因」或「0 原因」`);
        } else {
          lines.push(`▶ 接单：直接回 1 或「接单${shortNo ? ' ' + shortNo : ''}」`);
          lines.push(`▶ 拒单：回「0 原因」或「拒单${shortNo ? ' ' + shortNo : ''} 原因」`);
        }
      }

      const staffUrl = String(options.staffUrl || '').trim();
      const linkUrl = staffUrl || buildMerchantViewUrl(reportConfig.public_base_url, rule.TargetStoreId);
      if (linkUrl) {
        lines.push(staffUrl ? `接单页（免密直达）：\n${staffUrl}` : `点击打开接单页：\n${linkUrl}`);
      }
      const text = lines.join('\n');

      if (effPushType === 'wecom') {
        await sendWeComMessage(
          reportConfig.wecom_corp_id,
          reportConfig.wecom_agent_id,
          reportConfig.wecom_corp_secret,
          effTarget,
          title,
          text,
          6000
        );
      } else if (effPushType === 'pushplus') {
        await sendPushPlus(effTarget, title, text, 6000);
      } else if (effPushType === 'wxpusher') {
        await sendWxPusher(reportConfig.wxpusher_app_token, effTarget, title, text, 6000, linkUrl);
      } else if (effPushType === 'webhook') {
        await sendWebhookText(effTarget, title, text, 6000);
      } else {
        return { ok: false, skipped: true };
      }
      log('INFO', `实时商户推送成功: store=${rule.TargetStoreId} event=${eventType} sn=${order.order_sn} ch=${effPushType} target=${effTarget}`);
      return { ok: true, channel: effPushType, target: effTarget };
    } catch (err) {
      log('WARN', `实时商户推送失败: store=${rule && rule.TargetStoreId} event=${eventType} sn=${order && order.order_sn}: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  return {
    getPublicConfigView,
    updateConfig,
    bindBossOpenId,
    buildBossQueryReport,
    buildMerchantQueryReport: async (rule, dateStr) => sendMerchantDailyReport(rule, dateStr, true),
    buildMerchantTextOnly: (rule, dateStr) => {
      const monthStr = String(dateStr).slice(0, 7);
      const dayRes = queryOrders(new URLSearchParams({ from: dateStr, to: dateStr, merchant: rule.TargetStoreId }));
      const dayStlAll = buildSettlementSummary(dayRes.orders, null);
      const dayStl = dayStlAll.by_merchant[0] || {};
      const monthRes = queryOrders(new URLSearchParams({ month: monthStr, merchant: rule.TargetStoreId }));
      const monthStlAll = buildSettlementSummary(monthRes.orders, null);
      const monthStl = monthStlAll.by_merchant[0] || {};
      return buildMerchantReportText({
        brandName,
        merchantName: rule.MerchantName,
        storeId: rule.TargetStoreId,
        dateLabel: dateStr,
        summary: dayRes.summary,
        daySettlement: dayStl,
        monthSettlement: monthStl,
        dishStats: buildDishStats(dayRes.orders),
        publicBaseUrl: reportConfig.public_base_url
      });
    },
    buildMerchantMonthTextOnly: (rule, monthStr) => {
      const mStr = monthStr || getBeijingNowParts().monthStr;
      const mRes = queryOrders(new URLSearchParams({ month: mStr, merchant: rule.TargetStoreId }));
      const mStlAll = buildSettlementSummary(mRes.orders, null);
      const mStl = mStlAll.by_merchant[0] || {};
      const s = mRes.summary || {};
      const lines = [
        `【${brandName} · ${rule.MerchantName} 本月报表】`,
        `统计月份：${mStr}`,
        `订单统计：已接 ${s.accepted_count || 0} 笔 / 拒单 ${s.rejected_count || 0} 笔 / 取消 ${s.cancelled_count || 0} 笔`,
        `累计成交额：¥${fenToYuan(mStl.gross_amount_fen !== undefined ? mStl.gross_amount_fen : s.accepted_amount_fen)}`,
        `抽成扣除：-¥${fenToYuan(mStl.commission_amount_fen || 0)}${mStl.commission_label ? '（' + mStl.commission_label + '）' : ''}`,
        `累计实结金额：¥${fenToYuan(mStl.net_settlement_fen || 0)}`
      ];
      const top = buildDishStats(mRes.orders);
      if (Array.isArray(top) && top.length > 0) {
        lines.push('--- 本月热销 Top 5 ---');
        lines.push(formatTopDishes(top, 5));
      }
      const mUrl = buildMerchantViewUrl(reportConfig.public_base_url, rule.TargetStoreId);
      if (mUrl) lines.push(`老板对账明细：\n${mUrl}`);
      return lines.join('\n');
    },
    triggerDailyReport,
    checkSchedule,
    notifyMerchantRealtimeEvent,
    sendFeishuAppText,
    sendWebhookText,
    sendPushPlus,
    sendWxPusher,
    sendWeComMessage,
    sendWeComCustomText,
    verifyWeComCallback,
    decryptWeComPostCallback,
    syncWeComAppMenu
  };
}

module.exports = {
  createDailyReportManager,
  getBeijingNowParts,
  normalizePushTime,
  normalizeOptionalPushTime,
  normalizeDailyPushPeriod,
  resolveReportDateStr,
  buildBossReportText,
  buildMerchantReportText,
  buildStaffViewUrl
};
