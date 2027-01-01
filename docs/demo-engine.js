/**
 * CrossStoreRelay 纯前端交互沙盒状态机引擎（零外部依赖，兼容浏览器与 Node.js 测试）
 * 严格复刻服务端核心业务规则：
 *   - 整数「分」运算与下单时点抽成/供货底价冻结快照
 *   - 三种抽成结算模式：percent（百分比）/ per_order（每单固定）/ cost_price（供货底价差额）
 *   - 菜品上下架拦截、商户定时/手动暂停接单自动拒单、已接单 5 分钟内控取消窗
 *   - 拒单/取消/下架差价待退款核销闭环、月度结清登记、多标签页 BroadcastChannel 实时联动
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DemoEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STORAGE_KEY = 'csr_github_demo_v1';
  var CHANNEL_NAME = 'csr_github_demo_sync_v1';
  var BJ_OFFSET_MS = 8 * 3600 * 1000;
  var CANCEL_WINDOW_SEC = 300; // 前台已接单取消时间窗（5 分钟）

  function unixNow() {
    return Math.floor(Date.now() / 1000);
  }

  function beijingParts(unixSec) {
    var ms = (typeof unixSec === 'number' ? unixSec : unixNow()) * 1000;
    var d = new Date(ms + BJ_OFFSET_MS);
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    var y = d.getUTCFullYear();
    var m = pad(d.getUTCMonth() + 1);
    var day = pad(d.getUTCDate());
    var hh = pad(d.getUTCHours());
    var mm = pad(d.getUTCMinutes());
    var ss = pad(d.getUTCSeconds());
    return {
      dateStr: y + '-' + m + '-' + day,
      monthStr: y + '-' + m,
      timeStr: hh + ':' + mm + ':' + ss,
      dateTimeStr: y + '-' + m + '-' + day + ' ' + hh + ':' + mm + ':' + ss,
      compactStamp: y + m + day + hh + mm + ss
    };
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function extractBaseDishName(itemName) {
    var s = String(itemName || '').trim();
    var idx = s.indexOf('[');
    return idx > 0 ? s.slice(0, idx).trim() : s;
  }

  function normalizeCommissionType(val) {
    var s = String(val || '').trim().toLowerCase();
    if (s === 'per_order') return 'per_order';
    if (s === 'cost_price') return 'cost_price';
    return 'percent';
  }

  function formatCommissionLabel(type, rate, perOrderYuan) {
    var t = normalizeCommissionType(type);
    if (t === 'per_order') return '¥' + Number(perOrderYuan || 0).toFixed(2) + '/单';
    if (t === 'cost_price') return '按供货底价差额';
    return Number(rate || 0) + '%';
  }

  function isItemDisabled(merchant, itemName) {
    if (!merchant || !Array.isArray(merchant.DisabledItems) || !itemName) return false;
    var low = String(itemName).toLowerCase();
    return merchant.DisabledItems.some(function (d) {
      var s = String(d || '').trim().toLowerCase();
      return s && low.indexOf(s) >= 0;
    });
  }

  function getMerchantPauseState(merchant, nowSec) {
    var now = typeof nowSec === 'number' ? nowSec : unixNow();
    if (!merchant) {
      return { paused: false, mode: '', until: 0, remaining_sec: 0, reason: '', label: '正常接单' };
    }
    var mode = String(merchant.PauseAcceptMode || '').toLowerCase();
    var until = Math.max(0, parseInt(merchant.PauseAcceptUntil, 10) || 0);
    var reason = String(merchant.PauseAcceptReason || '').trim();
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
      var p = beijingParts(until);
      return {
        paused: true,
        mode: 'timed',
        until: until,
        remaining_sec: until - now,
        reason: reason || '高峰期繁忙，暂不接单',
        label: '暂停至 ' + p.timeStr.slice(0, 5) + '（北京）'
      };
    }
    return { paused: false, mode: '', until: 0, remaining_sec: 0, reason: '', label: '正常接单' };
  }

  function buildSnapshotForRule(rule, nowSec) {
    return {
      merchant_name_snapshot: rule ? rule.MerchantName : '',
      commission_type_snapshot: rule ? normalizeCommissionType(rule.CommissionType) : 'percent',
      commission_rate_snapshot: rule ? (Number(rule.CommissionRate) || 0) : 0,
      commission_per_order_yuan_snapshot: rule ? (Number(rule.CommissionPerOrderYuan) || 0) : 0,
      commission_snapshot_at: nowSec
    };
  }

  function attachItemCostSnapshots(items, rule) {
    var costMap = {};
    if (rule && Array.isArray(rule.MenuItems)) {
      rule.MenuItems.forEach(function (mi) {
        if (mi && mi.name) {
          costMap[String(mi.name).trim().toLowerCase()] = Math.max(0, Math.round(Number(mi.cost_fen || 0)));
        }
      });
    }
    return (items || []).map(function (it) {
      var unitFen = Math.max(0, Math.round(Number(it.unit_price_fen || 0)));
      var qty = Math.max(1, Math.floor(Number(it.amount) || 1));
      var baseKey = extractBaseDishName(it.name).toLowerCase();
      var cfgCost = Object.prototype.hasOwnProperty.call(costMap, baseKey) ? costMap[baseKey] : 0;
      var snapCost = cfgCost > 0 ? Math.min(unitFen, cfgCost) : unitFen;
      return {
        name: String(it.name || '').trim(),
        amount: qty,
        unit_price_fen: unitFen,
        cost_price_fen_snapshot: snapCost
      };
    });
  }

  /** 创建内置脱敏演示数据（3 家商户覆盖 3 种抽成结算模式 + 17 笔订单 + 1 笔待确认扫码预点单） */
  function createSeedState(customNowSec) {
    var now = typeof customNowSec === 'number' ? customNowSec : unixNow();
    var pNow = beijingParts(now);

    var merchants = [
      {
        TargetStoreId: 'tea_house',
        MerchantName: '隔壁手作茶饮',
        DeliveryMethod: '前台自提',
        DefaultPrepMinutes: 10,
        ShortPrepMinutes: 6,
        CommissionType: 'percent',
        CommissionRate: 12,
        CommissionPerOrderYuan: 0,
        DisabledItems: ['芝士葡萄'],
        ExcludeKeywords: ['免费', '矿泉水', '冰块'],
        MenuItems: [
          { name: '生椰拿铁', price_fen: 1800, cost_fen: 0 },
          { name: '杨枝甘露', price_fen: 2000, cost_fen: 0 },
          { name: '满杯百香果', price_fen: 1500, cost_fen: 0 },
          { name: '冰美式', price_fen: 1200, cost_fen: 0 },
          { name: '芝士葡萄', price_fen: 2200, cost_fen: 0 }
        ],
        RealtimePushMode: 'offline',
        PauseAcceptMode: '',
        PauseAcceptUntil: 0,
        PauseAcceptReason: ''
      },
      {
        TargetStoreId: 'crispy_box',
        MerchantName: '老街酥炸简餐',
        DeliveryMethod: '商户配送',
        DefaultPrepMinutes: 15,
        ShortPrepMinutes: 10,
        CommissionType: 'per_order',
        CommissionRate: 0,
        CommissionPerOrderYuan: 2.5,
        DisabledItems: [],
        ExcludeKeywords: ['泡面', '火腿肠', '纸巾'],
        MenuItems: [
          { name: '招牌鸡排饭', price_fen: 2200, cost_fen: 0 },
          { name: '香嫩鸡块单人餐', price_fen: 2500, cost_fen: 0 },
          { name: '黄金薯条', price_fen: 800, cost_fen: 0 },
          { name: '手工小酥肉', price_fen: 1400, cost_fen: 0 }
        ],
        RealtimePushMode: 'offline',
        PauseAcceptMode: '',
        PauseAcceptUntil: 0,
        PauseAcceptReason: ''
      },
      {
        TargetStoreId: 'night_bbq',
        MerchantName: '巷口深夜卤味烧烤',
        DeliveryMethod: '商户配送',
        DefaultPrepMinutes: 18,
        ShortPrepMinutes: 12,
        CommissionType: 'cost_price',
        CommissionRate: 0,
        CommissionPerOrderYuan: 0,
        DisabledItems: [],
        ExcludeKeywords: ['免费', '纸巾', '餐具'],
        MenuItems: [
          { name: '秘制甜辣鸭脖', price_fen: 1800, cost_fen: 1400 },
          { name: '炭烤羊肉串(5串)', price_fen: 2000, cost_fen: 1500 },
          { name: '锡纸花甲粉', price_fen: 2400, cost_fen: 1900 },
          { name: '蒜蓉烤茄子', price_fen: 1600, cost_fen: 1200 }
        ],
        RealtimePushMode: 'always',
        PauseAcceptMode: '',
        PauseAcceptUntil: 0,
        PauseAcceptReason: ''
      }
    ];

    function findM(id) {
      return merchants.find(function (m) { return m.TargetStoreId === id; });
    }

    function mkOrder(opts) {
      var rule = findM(opts.store);
      var createdAt = opts.createdAt;
      var items = attachItemCostSnapshots(opts.items, rule);
      var totalFen = items.reduce(function (acc, it) { return acc + it.unit_price_fen * it.amount; }, 0);
      var snap = buildSnapshotForRule(rule, createdAt);
      return Object.assign({
        order_sn: opts.sn,
        source_store_id: 'store_front_01',
        target_store_id: opts.store,
        merchant_name: rule.MerchantName,
        computer_name: opts.seat || '吧台',
        items: items,
        total_amount_fen: totalFen,
        remark: opts.remark || '',
        status: opts.status || 'Accepted',
        reject_reason: opts.reject_reason || '',
        cancel_reason: opts.cancel_reason || '',
        was_accepted: Boolean(opts.was_accepted),
        created_at: createdAt,
        updated_at: opts.updatedAt || createdAt,
        accepted_at: opts.acceptedAt || (opts.status === 'Accepted' ? createdAt + 20 : 0),
        ready_at: opts.readyAt || 0,
        cancelled_at: opts.cancelledAt || 0,
        estimated_prep_minutes: rule.DefaultPrepMinutes,
        parent_order_sn: opts.parentSn || '',
        split_index: opts.splitIndex || 0,
        split_total: opts.splitTotal || 0,
        refund_required_fen: opts.refundRequiredFen !== undefined ? opts.refundRequiredFen : ((opts.status === 'Rejected' || opts.status === 'Cancelled') ? totalFen : 0),
        refund_confirmed_at: opts.refundConfirmedAt || 0,
        refund_confirmed_by: opts.refundConfirmedBy || ''
      }, snap);
    }

    var orders = [
      // 待接单（方便访客打开即可一键接单/拒单）
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '101',
        store: 'crispy_box',
        seat: 'A08',
        status: 'Pending',
        createdAt: now - 45,
        remark: '薯条加番茄酱，饭多一点',
        items: [
          { name: '招牌鸡排饭 [微辣]', amount: 1, unit_price_fen: 2200 },
          { name: '黄金薯条', amount: 1, unit_price_fen: 800 }
        ]
      }),
      // 今日已接单（刚接单 < 5 分钟，前台仍可直接取消演示）
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '100',
        store: 'tea_house',
        seat: '201房',
        status: 'Accepted',
        createdAt: now - 140,
        acceptedAt: now - 95,
        remark: '去冰三分糖',
        items: [
          { name: '生椰拿铁 [少冰]', amount: 2, unit_price_fen: 1800 }
        ]
      }),
      // 合单 1/2 & 2/2（已接单，且超过 5 分钟，前台取消将触发防舞弊风控锁）
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '098_tea_house',
        parentSn: 'DM' + pNow.compactStamp.slice(2, 10) + '098',
        splitIndex: 1,
        splitTotal: 2,
        store: 'tea_house',
        seat: 'B12',
        status: 'Accepted',
        createdAt: now - 900,
        acceptedAt: now - 860,
        readyAt: now - 320,
        items: [
          { name: '满杯百香果 [少糖]', amount: 1, unit_price_fen: 1500 }
        ]
      }),
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '098_crispy_box',
        parentSn: 'DM' + pNow.compactStamp.slice(2, 10) + '098',
        splitIndex: 2,
        splitTotal: 2,
        store: 'crispy_box',
        seat: 'B12',
        status: 'Accepted',
        createdAt: now - 900,
        acceptedAt: now - 850,
        items: [
          { name: '香嫩鸡块单人餐 [咸鲜]', amount: 1, unit_price_fen: 2500 }
        ]
      }),
      // 待前台退款核销的拒单
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '095',
        store: 'tea_house',
        seat: '6号桌',
        status: 'Rejected',
        createdAt: now - 1500,
        reject_reason: '该口味暂缺',
        items: [
          { name: '杨枝甘露 [多芒果]', amount: 1, unit_price_fen: 2000 }
        ]
      }),
      // 今日底价结算模式订单
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '092',
        store: 'night_bbq',
        seat: 'V05',
        status: 'Accepted',
        createdAt: now - 2100,
        acceptedAt: now - 2050,
        remark: '多放孜然',
        items: [
          { name: '炭烤羊肉串(5串) [中辣]', amount: 2, unit_price_fen: 2000 },
          { name: '秘制甜辣鸭脖', amount: 1, unit_price_fen: 1800 }
        ]
      }),
      // 已退款核销的取消单
      mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + '089',
        store: 'crispy_box',
        seat: 'C03',
        status: 'Cancelled',
        was_accepted: false,
        createdAt: now - 3600,
        cancelledAt: now - 3520,
        cancel_reason: '顾客临时离开 / 不点了',
        refundConfirmedAt: now - 3480,
        refundConfirmedBy: '吧台小陈',
        items: [
          { name: '手工小酥肉', amount: 2, unit_price_fen: 1400 }
        ]
      })
    ];

    // 补齐 10 笔当日稍早时段仿真已接单历史（确保都在本月内，避免月初跨月为空）
    var earlierPresets = [
      { store: 'tea_house', seat: 'A02', off: 7200, items: [{ name: '生椰拿铁', amount: 2, unit_price_fen: 1800 }, { name: '冰美式', amount: 1, unit_price_fen: 1200 }] },
      { store: 'tea_house', seat: 'A15', off: 9800, items: [{ name: '杨枝甘露', amount: 2, unit_price_fen: 2000 }] },
      { store: 'tea_house', seat: '3号桌', off: 12400, items: [{ name: '满杯百香果', amount: 2, unit_price_fen: 1500 }, { name: '冰美式', amount: 2, unit_price_fen: 1200 }] },
      { store: 'crispy_box', seat: 'B06', off: 8400, items: [{ name: '招牌鸡排饭', amount: 2, unit_price_fen: 2200 }] },
      { store: 'crispy_box', seat: 'V02', off: 11200, items: [{ name: '香嫩鸡块单人餐', amount: 2, unit_price_fen: 2500 }, { name: '黄金薯条', amount: 2, unit_price_fen: 800 }] },
      { store: 'crispy_box', seat: 'A11', off: 14100, items: [{ name: '手工小酥肉', amount: 1, unit_price_fen: 1400 }, { name: '招牌鸡排饭', amount: 1, unit_price_fen: 2200 }] },
      { store: 'night_bbq', seat: '205房', off: 10200, items: [{ name: '锡纸花甲粉 [微辣]', amount: 1, unit_price_fen: 2400 }, { name: '蒜蓉烤茄子', amount: 1, unit_price_fen: 1600 }] },
      { store: 'night_bbq', seat: '9号桌', off: 13200, items: [{ name: '秘制甜辣鸭脖', amount: 2, unit_price_fen: 1800 }] },
      { store: 'night_bbq', seat: 'B08', off: 16500, items: [{ name: '炭烤羊肉串(5串)', amount: 3, unit_price_fen: 2000 }, { name: '锡纸花甲粉', amount: 1, unit_price_fen: 2400 }] },
      { store: 'night_bbq', seat: 'C09', off: 18900, items: [{ name: '蒜蓉烤茄子', amount: 2, unit_price_fen: 1600 }, { name: '秘制甜辣鸭脖', amount: 1, unit_price_fen: 1800 }] }
    ];

    earlierPresets.forEach(function (ep, idx) {
      orders.push(mkOrder({
        sn: 'DM' + pNow.compactStamp.slice(2, 10) + String(80 - idx).padStart(3, '0'),
        store: ep.store,
        seat: ep.seat,
        status: 'Accepted',
        createdAt: now - ep.off,
        acceptedAt: now - ep.off + 25,
        items: ep.items
      }));
    });

    var preorders = [
      {
        preorder_id: 'PRE' + pNow.compactStamp.slice(2, 12) + '01',
        source_store_id: 'store_front_01',
        target_store_id: 'tea_house',
        merchant_name: '隔壁手作茶饮',
        computer_name: '8号桌',
        items: [
          { name: '生椰拿铁', amount: 1, unit_price_fen: 1800 },
          { name: '冰美式', amount: 1, unit_price_fen: 1200 }
        ],
        total_amount_fen: 3000,
        remark: '少冰，送到桌边',
        status: 'AwaitingPay',
        linked_order_sn: '',
        created_at: now - 30
      }
    ];

    var protocolLogs = [
      { ts: now - 30, type: 'preorder_new', from: 'menu(8号桌)', to: 'frontdesk', summary: '收到顾客扫码预点单 ¥30.00（待吧台确认收款）' },
      { ts: now - 45, type: 'order_new', from: 'frontdesk', to: 'crispy_box', summary: 'A08 新订单 ¥30.00 已送达老街酥炸简餐' },
      { ts: now - 95, type: 'order_status_update', from: 'tea_house', to: 'frontdesk', summary: '201房 订单已接单（已获得 order_status_ack）' },
      { ts: now - 320, type: 'order_ready', from: 'tea_house', to: 'frontdesk', summary: 'B12 订单已出餐，提醒前台自提' },
      { ts: now - 900, type: 'order_new', from: 'frontdesk', to: 'tea_house + crispy_box', summary: 'B12 顾客合单自动拆为 2 笔子单并分别派发' }
    ];

    return {
      version: 1,
      brandName: '星云电竞台球（演示门店）',
      seq: 102,
      merchants: merchants,
      orders: orders,
      preorders: preorders,
      settlements: {},
      protocolLogs: protocolLogs
    };
  }

  /** 创建一个沙盒控制器实例 */
  function createSandbox(options) {
    var opts = options || {};
    var memoryOnly = Boolean(opts.memoryOnly);
    var storage = (!memoryOnly && typeof localStorage !== 'undefined') ? localStorage : null;
    var channel = null;
    var listeners = [];

    if (!memoryOnly && typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(CHANNEL_NAME);
      } catch (e) {
        channel = null;
      }
    }

    function loadState() {
      if (storage) {
        try {
          var raw = storage.getItem(STORAGE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && parsed.version === 1 && Array.isArray(parsed.merchants) && Array.isArray(parsed.orders)) {
              return parsed;
            }
          }
        } catch (e) {}
      }
      return createSeedState();
    }

    var state = loadState();

    function emitLocal(evt) {
      listeners.forEach(function (fn) {
        try { fn(evt, state); } catch (e) {}
      });
    }

    function persistAndBroadcast(eventType, detail) {
      if (storage) {
        try { storage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) {}
      }
      var evt = { type: eventType || 'state_change', detail: detail || null, at: Date.now() };
      emitLocal(evt);
      if (channel) {
        try { channel.postMessage(evt); } catch (e) {}
      }
    }

    if (channel) {
      channel.onmessage = function (ev) {
        state = loadState();
        emitLocal({ type: (ev.data && ev.data.type) || 'remote_sync', detail: ev.data && ev.data.detail, remote: true, at: Date.now() });
      };
    }

    function logProto(type, from, to, summary) {
      state.protocolLogs.unshift({
        ts: unixNow(),
        type: type,
        from: from,
        to: to,
        summary: summary
      });
      if (state.protocolLogs.length > 40) state.protocolLogs.length = 40;
    }

    function findMerchant(storeId) {
      return state.merchants.find(function (m) { return m.TargetStoreId === storeId; }) || null;
    }

    function nextSn(prefix) {
      state.seq = (state.seq || 100) + 1;
      return (prefix || 'DM') + beijingParts().compactStamp.slice(2) + String(state.seq).slice(-3);
    }

    function getState() { return state; }

    function onChange(fn) {
      if (typeof fn === 'function') listeners.push(fn);
    }

    function resetState() {
      state = createSeedState();
      persistAndBroadcast('reset', null);
      return state;
    }

    function expireTimedPauses() {
      var now = unixNow();
      var changed = false;
      state.merchants.forEach(function (m) {
        if (m.PauseAcceptMode === 'timed' && Number(m.PauseAcceptUntil || 0) > 0 && Number(m.PauseAcceptUntil) <= now) {
          m.PauseAcceptMode = '';
          m.PauseAcceptUntil = 0;
          m.PauseAcceptReason = '';
          logProto('config_sync', 'server', 'frontdesk + ' + m.TargetStoreId, m.MerchantName + ' 定时暂停到期，已自动恢复接单');
          changed = true;
        }
      });
      if (changed) persistAndBroadcast('pause_expired', null);
      return changed;
    }

    /** 顾客扫码提交预点单（严格按商户零售价核定金额） */
    function submitPreorder(payload) {
      expireTimedPauses();
      var rule = findMerchant(payload && payload.target_store_id);
      if (!rule) return { ok: false, error: '无效的合作商户' };
      var ps = getMerchantPauseState(rule);
      if (ps.paused) return { ok: false, error: rule.MerchantName + '暂停接单中：' + ps.reason };
      var rawItems = Array.isArray(payload.items) ? payload.items : [];
      if (rawItems.length === 0) return { ok: false, error: '请至少选择一道菜品' };

      var priceMap = {};
      (rule.MenuItems || []).forEach(function (mi) { priceMap[mi.name.toLowerCase()] = mi; });
      var checked = [];
      var totalFen = 0;
      for (var i = 0; i < rawItems.length; i++) {
        var r = rawItems[i];
        var baseName = extractBaseDishName(r.name);
        var def = priceMap[baseName.toLowerCase()];
        if (!def) return { ok: false, error: '菜品不存在：' + baseName };
        if (isItemDisabled(rule, def.name)) return { ok: false, error: '菜品已下架：' + def.name };
        var qty = Math.max(1, Math.min(20, Math.floor(Number(r.amount) || 1)));
        totalFen += def.price_fen * qty;
        checked.push({ name: r.flavor ? (def.name + ' [' + r.flavor + ']') : def.name, amount: qty, unit_price_fen: def.price_fen });
      }

      var pid = nextSn('PRE');
      var po = {
        preorder_id: pid,
        source_store_id: 'store_front_01',
        target_store_id: rule.TargetStoreId,
        merchant_name: rule.MerchantName,
        computer_name: String(payload.computer_name || '吧台').trim() || '吧台',
        items: checked,
        total_amount_fen: totalFen,
        remark: String(payload.remark || '').trim().slice(0, 120),
        status: 'AwaitingPay',
        linked_order_sn: '',
        created_at: unixNow()
      };
      state.preorders.unshift(po);
      logProto('preorder_new', 'menu(' + po.computer_name + ')', 'frontdesk', '顾客扫码预点单 ¥' + (totalFen / 100).toFixed(2) + '（' + rule.MerchantName + '）');
      persistAndBroadcast('preorder_new', { preorder_id: pid });
      return { ok: true, preorder: po };
    }

    /** 前台下单入库（支持下架过滤、暂停自动拒单、抽成快照） */
    function submitFrontdeskOrder(payload) {
      expireTimedPauses();
      var rule = findMerchant(payload && payload.target_store_id);
      if (!rule) return { ok: false, error: '请选择有效的合作商户' };
      var rawItems = Array.isArray(payload.items) ? payload.items : [];
      if (rawItems.length === 0) return { ok: false, error: '请至少添加一道菜品' };

      var kept = [];
      var blocked = [];
      var blockedFen = 0;
      for (var i = 0; i < rawItems.length; i++) {
        var it = rawItems[i];
        var unitFen = Math.max(0, Math.round(Number(it.unit_price_fen || 0)));
        var qty = Math.max(1, Math.floor(Number(it.amount) || 1));
        if (isItemDisabled(rule, it.name)) {
          blocked.push(it.name);
          blockedFen += unitFen * qty;
        } else {
          kept.push({ name: it.name, amount: qty, unit_price_fen: unitFen });
        }
      }
      if (kept.length === 0) {
        return { ok: false, code: 'ITEMS_DISABLED', error: '所点菜品已下架：' + blocked.join('、') };
      }

      var frozenItems = attachItemCostSnapshots(kept, rule);
      var totalFen = frozenItems.reduce(function (acc, x) { return acc + x.unit_price_fen * x.amount; }, 0);
      var now = unixNow();
      var sn = payload.order_sn || nextSn('DM');
      var remark = String(payload.remark || '').trim();
      if (blocked.length > 0) {
        remark = (remark ? remark + ' ' : '') + '[已过滤下架菜品: ' + blocked.join('、') + ']';
      }

      var ps = getMerchantPauseState(rule, now);
      var autoRejected = ps.paused;
      var rejReason = autoRejected ? ('商户暂停接单（' + ps.label + '）：' + ps.reason) : '';
      var snap = buildSnapshotForRule(rule, now);

      var order = Object.assign({
        order_sn: sn,
        source_store_id: 'store_front_01',
        target_store_id: rule.TargetStoreId,
        merchant_name: rule.MerchantName,
        computer_name: String(payload.computer_name || '吧台').trim() || '吧台',
        items: frozenItems,
        total_amount_fen: totalFen,
        remark: remark,
        status: autoRejected ? 'Rejected' : 'Pending',
        reject_reason: rejReason,
        cancel_reason: '',
        was_accepted: false,
        created_at: now,
        updated_at: now,
        accepted_at: 0,
        ready_at: 0,
        cancelled_at: 0,
        estimated_prep_minutes: rule.DefaultPrepMinutes || 15,
        parent_order_sn: payload.parent_order_sn || '',
        split_index: payload.split_index || 0,
        split_total: payload.split_total || 0,
        refund_required_fen: autoRejected ? (totalFen + blockedFen) : blockedFen,
        refund_confirmed_at: 0,
        refund_confirmed_by: ''
      }, snap);

      state.orders.unshift(order);
      if (autoRejected) {
        logProto('order_status_update', 'server', 'frontdesk', sn + ' 因商户暂停接单已自动拒单');
      } else {
        logProto('order_new', 'frontdesk', rule.TargetStoreId, order.computer_name + ' 新订单 ¥' + (totalFen / 100).toFixed(2) + (blocked.length ? '（已剔除下架菜）' : ''));
      }
      persistAndBroadcast(autoRejected ? 'order_rejected' : 'order_new', { order_sn: sn, store_id: rule.TargetStoreId, autoRejected: autoRejected });
      return { ok: true, order: order, autoRejected: autoRejected, blockedItems: blocked, blockedAmountFen: blockedFen };
    }

    /** 前台确认顾客扫码预点单收款，正式放行推送商户 */
    function confirmPreorder(preorderId) {
      var po = state.preorders.find(function (x) { return x.preorder_id === preorderId; });
      if (!po || po.status !== 'AwaitingPay') return { ok: false, error: '该预点单不存在或已处理' };
      var sn = nextSn('QR');
      var res = submitFrontdeskOrder({
        order_sn: sn,
        target_store_id: po.target_store_id,
        computer_name: po.computer_name,
        items: po.items,
        remark: po.remark
      });
      if (!res.ok) return res;
      po.status = 'Confirmed';
      po.linked_order_sn = res.order.order_sn;
      logProto('preorder_updated', 'frontdesk', 'menu(' + po.computer_name + ')', '已收款确认，转正式单号 ' + res.order.order_sn);
      persistAndBroadcast('preorder_updated', { preorder_id: preorderId, order_sn: res.order.order_sn });
      return { ok: true, preorder: po, order: res.order, autoRejected: res.autoRejected };
    }

    function dismissPreorder(preorderId) {
      var po = state.preorders.find(function (x) { return x.preorder_id === preorderId; });
      if (!po || po.status !== 'AwaitingPay') return { ok: false, error: '预点单已处理' };
      po.status = 'Dismissed';
      logProto('preorder_updated', 'frontdesk', 'menu(' + po.computer_name + ')', '未付款预点单已作废');
      persistAndBroadcast('preorder_updated', { preorder_id: preorderId });
      return { ok: true, preorder: po };
    }

    function getPublicOrderStatus(snOrPreorderId) {
      var po = state.preorders.find(function (x) { return x.preorder_id === snOrPreorderId; });
      if (po) {
        if (po.status === 'Dismissed') {
          return { ok: true, stage: 'Dismissed', label: '前台已作废该预点单', merchant_name: po.merchant_name, computer_name: po.computer_name, total_amount_fen: po.total_amount_fen };
        }
        if (!po.linked_order_sn) {
          return { ok: true, stage: 'AwaitingPay', label: '待吧台确认收款', merchant_name: po.merchant_name, computer_name: po.computer_name, total_amount_fen: po.total_amount_fen, items: po.items };
        }
        snOrPreorderId = po.linked_order_sn;
      }
      var o = state.orders.find(function (x) { return x.order_sn === snOrPreorderId; });
      if (!o) return { ok: false, error: '未找到订单' };
      var stage = (o.status === 'Accepted' && o.ready_at > 0) ? 'Ready' : o.status;
      return {
        ok: true,
        stage: stage,
        order_sn: o.order_sn,
        merchant_name: o.merchant_name,
        computer_name: o.computer_name,
        total_amount_fen: o.total_amount_fen,
        estimated_prep_minutes: o.estimated_prep_minutes,
        reject_reason: o.reject_reason,
        cancel_reason: o.cancel_reason
      };
    }

    /** 一键模拟跨店合单（自动按商户拆为 1/2 和 2/2 分别推送） */
    function simulateSplitOrder() {
      var parentSn = nextSn('SP');
      var seatPool = ['A06', 'A12', 'B09', 'V08', '5号桌', '203房'];
      var seat = seatPool[Math.floor(Math.random() * seatPool.length)];
      var r1 = submitFrontdeskOrder({
        order_sn: parentSn + '_tea_house',
        parent_order_sn: parentSn,
        split_index: 1,
        split_total: 2,
        target_store_id: 'tea_house',
        computer_name: seat,
        items: [{ name: '生椰拿铁 [少冰]', amount: 1, unit_price_fen: 1800 }],
        remark: '合单示例-饮品'
      });
      var r2 = submitFrontdeskOrder({
        order_sn: parentSn + '_crispy_box',
        parent_order_sn: parentSn,
        split_index: 2,
        split_total: 2,
        target_store_id: 'crispy_box',
        computer_name: seat,
        items: [{ name: '招牌鸡排饭 [微辣]', amount: 1, unit_price_fen: 2200 }],
        remark: '合单示例-简餐'
      });
      return { ok: r1.ok || r2.ok, seat: seat, parent_order_sn: parentSn, subOrders: [r1, r2] };
    }

    /** 商户接单或拒单 */
    function merchantRespond(orderSn, status, rejectReason) {
      var o = state.orders.find(function (x) { return x.order_sn === orderSn; });
      if (!o) return { ok: false, error: '未找到订单' };
      if (o.status === 'Accepted' || o.status === 'Rejected' || o.status === 'Cancelled') {
        return { ok: false, error: '订单已处于终态，禁止重复操作' };
      }
      var now = unixNow();
      o.status = status;
      o.updated_at = now;
      if (status === 'Accepted') {
        o.accepted_at = now;
        logProto('order_status_update', o.target_store_id, 'frontdesk', o.order_sn + ' 已接单（ACK 确认完成）');
      } else {
        o.reject_reason = String(rejectReason || '食材售罄').trim();
        o.refund_required_fen = Number(o.total_amount_fen || 0);
        logProto('order_status_update', o.target_store_id, 'frontdesk', o.order_sn + ' 已拒单：' + o.reject_reason);
      }
      persistAndBroadcast(status === 'Accepted' ? 'order_accepted' : 'order_rejected', { order_sn: orderSn, store_id: o.target_store_id });
      return { ok: true, order: o };
    }

    /** 商户手动标记已出餐（不改变 Accepted 财务状态） */
    function merchantMarkReady(orderSn) {
      var o = state.orders.find(function (x) { return x.order_sn === orderSn; });
      if (!o || o.status !== 'Accepted') return { ok: false, error: '仅已接单订单可标记已出餐' };
      if (o.ready_at > 0) return { ok: true, order: o };
      o.ready_at = unixNow();
      o.updated_at = o.ready_at;
      logProto('order_ready', o.target_store_id, 'frontdesk', o.computer_name + ' / ' + o.order_sn + ' 已出餐，通知前台自提');
      persistAndBroadcast('order_ready', { order_sn: orderSn, store_id: o.target_store_id });
      return { ok: true, order: o };
    }

    /** 取消订单（严格执行前台 5 分钟取消窗防舞弊锁，老板 isAdmin=true 可冲正） */
    function cancelOrder(orderSn, reason, isAdmin) {
      var o = state.orders.find(function (x) { return x.order_sn === orderSn; });
      if (!o) return { ok: false, error: '未找到订单' };
      if (o.status === 'Cancelled') return { ok: true, order: o };
      if (o.status === 'Rejected') return { ok: false, error: '订单已被商户拒单，无需取消' };
      var now = unixNow();
      var wasAccepted = o.status === 'Accepted';
      if (wasAccepted && !isAdmin) {
        var age = now - Number(o.accepted_at || o.created_at || now);
        if (age > CANCEL_WINDOW_SEC) {
          return {
            ok: false,
            code: 'CANCEL_WINDOW_EXPIRED',
            error: '商户接单已超过 5 分钟，禁止前台单方面取消抹账；请在右侧「老板总控后台 → 月度对账」中执行老板冲正取消！'
          };
        }
      }
      o.was_accepted = wasAccepted;
      o.status = 'Cancelled';
      o.cancel_reason = String(reason || (isAdmin ? '老板后台冲正取消' : '前台取消订单')).trim();
      o.cancelled_at = now;
      o.updated_at = now;
      o.refund_required_fen = Number(o.total_amount_fen || 0);
      logProto('order_cancelled', isAdmin ? 'admin' : 'frontdesk', o.target_store_id, o.order_sn + ' 已取消（原状态:' + (wasAccepted ? '已接单' : '待接单') + '）');
      persistAndBroadcast('order_cancelled', { order_sn: orderSn, store_id: o.target_store_id, was_accepted: wasAccepted, reason: o.cancel_reason });
      return { ok: true, order: o };
    }

    /** 前台确认已退款核销 */
    function confirmRefund(orderSn, operator) {
      var o = state.orders.find(function (x) { return x.order_sn === orderSn; });
      if (!o) return { ok: false, error: '未找到订单' };
      if (o.status !== 'Rejected' && o.status !== 'Cancelled' && Number(o.refund_required_fen || 0) <= 0) {
        return { ok: false, error: '该订单无需退款' };
      }
      if (o.refund_confirmed_at > 0) return { ok: true, order: o };
      o.refund_required_fen = Number(o.refund_required_fen || 0) > 0 ? o.refund_required_fen : o.total_amount_fen;
      o.refund_confirmed_at = unixNow();
      o.refund_confirmed_by = operator || '前台收银员';
      logProto('order_refund_confirmed', 'frontdesk', 'server', o.order_sn + ' 已向顾客退清 ¥' + (o.refund_required_fen / 100).toFixed(2));
      persistAndBroadcast('refund_confirmed', { order_sn: orderSn });
      return { ok: true, order: o };
    }

    /** 商户暂停 / 恢复接单 */
    function setMerchantPause(storeId, mode, durationMinutes, reason) {
      var m = findMerchant(storeId);
      if (!m) return { ok: false, error: '未找到商户' };
      var now = unixNow();
      if (!mode || mode === 'open') {
        m.PauseAcceptMode = '';
        m.PauseAcceptUntil = 0;
        m.PauseAcceptReason = '';
      } else if (mode === 'manual') {
        m.PauseAcceptMode = 'manual';
        m.PauseAcceptUntil = 0;
        m.PauseAcceptReason = reason || '商户手动暂停接单';
      } else {
        var mins = Math.max(1, Math.min(1440, parseInt(durationMinutes, 10) || 30));
        m.PauseAcceptMode = 'timed';
        m.PauseAcceptUntil = now + mins * 60;
        m.PauseAcceptReason = reason || '高峰期繁忙，暂不接单';
      }
      var ps = getMerchantPauseState(m, now);
      logProto('merchant_pause_update', storeId, 'server + frontdesk', m.MerchantName + ' -> ' + ps.label);
      persistAndBroadcast('pause_update', { store_id: storeId, pause_state: ps });
      return { ok: true, pause_state: ps };
    }

    /** 老板后台一键切换菜品上下架 */
    function toggleDishDisabled(storeId, dishName) {
      var m = findMerchant(storeId);
      if (!m) return { ok: false, error: '未找到商户' };
      if (!Array.isArray(m.DisabledItems)) m.DisabledItems = [];
      var idx = -1;
      for (var i = 0; i < m.DisabledItems.length; i++) {
        if (m.DisabledItems[i].toLowerCase() === String(dishName).toLowerCase()) { idx = i; break; }
      }
      var nowDisabled;
      if (idx >= 0) {
        m.DisabledItems.splice(idx, 1);
        nowDisabled = false;
      } else {
        m.DisabledItems.push(dishName);
        nowDisabled = true;
      }
      logProto('config_sync', 'admin', 'frontdesk + menu', m.MerchantName + '「' + dishName + '」已' + (nowDisabled ? '下架沽清' : '恢复上架'));
      persistAndBroadcast('config_sync', { store_id: storeId, dish: dishName, disabled: nowDisabled });
      return { ok: true, disabled: nowDisabled };
    }

    /** 老板后台更新商户抽成模式与数值（不追溯已下单历史订单的冻结快照） */
    function updateMerchantCommission(storeId, type, val) {
      var m = findMerchant(storeId);
      if (!m) return { ok: false, error: '未找到商户' };
      var cType = normalizeCommissionType(type);
      m.CommissionType = cType;
      var num = Math.max(0, Number(val) || 0);
      if (cType === 'percent') m.CommissionRate = Math.min(100, Math.round(num * 100) / 100);
      else if (cType === 'per_order') m.CommissionPerOrderYuan = Math.min(9999, Math.round(num * 100) / 100);
      logProto('config_sync', 'admin', 'server', m.MerchantName + ' 抽成新规则：' + formatCommissionLabel(cType, m.CommissionRate, m.CommissionPerOrderYuan) + '（仅对新单生效）');
      persistAndBroadcast('config_sync', { store_id: storeId });
      return { ok: true, merchant: m };
    }

    /** 月度结清登记/撤销 */
    function toggleMonthSettled(monthStr, storeId, settled, paidFen, note) {
      var key = monthStr + '|' + storeId;
      if (settled) {
        state.settlements[key] = {
          month: monthStr,
          store_id: storeId,
          settled: true,
          paid_amount_fen: Math.max(0, Math.round(Number(paidFen || 0))),
          settled_at: unixNow(),
          note: String(note || '转账已结清').trim()
        };
      } else {
        delete state.settlements[key];
      }
      persistAndBroadcast('settlement_update', { key: key, settled: settled });
      return { ok: true, record: state.settlements[key] || null };
    }

    /** 模拟 AI 菜单解析助手：提取菜品、过滤泛词并检测跨商户重名冲突 */
    function simulateAiParseMenu(rawText, storeNameInput) {
      var text = String(rawText || '').trim();
      if (!text) return { ok: false, error: '请先输入或点击填入示例菜单文本' };
      var lines = text.split(/[\r\n,，、;；]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      var parsedItems = [];
      var seen = {};
      var conflicts = [];
      var merchantName = String(storeNameInput || '').trim();

      lines.forEach(function (ln) {
        var namePart = ln;
        if (ln.indexOf('：') > 0 || ln.indexOf(':') > 0) {
          var sepIdx = ln.indexOf('：') > 0 ? ln.indexOf('：') : ln.indexOf(':');
          if (!merchantName) merchantName = ln.slice(0, sepIdx).trim();
          namePart = ln.slice(sepIdx + 1).trim();
        }
        var m = /^(.+?)\s*(\d+(?:\.\d{1,2})?)\s*元?$/.exec(namePart);
        if (!m) return;
        var dName = m[1].trim();
        var priceYuan = Number(m[2]);
        if (!dName || dName.length < 2 || !Number.isFinite(priceYuan)) return;
        var k = dName.toLowerCase();
        if (seen[k]) return;
        seen[k] = true;
        parsedItems.push({ name: dName, price_fen: Math.round(priceYuan * 100), cost_fen: 0 });
        state.merchants.forEach(function (ex) {
          (ex.MenuItems || []).forEach(function (em) {
            if (em.name.toLowerCase() === k || (dName.length >= 2 && em.name.indexOf(dName) >= 0) || (em.name.length >= 2 && dName.indexOf(em.name) >= 0)) {
              conflicts.push({ keyword: dName, other_merchant: ex.MerchantName, conflict_with: em.name });
            }
          });
        });
      });

      if (parsedItems.length === 0) {
        return { ok: false, error: '未识别出带价格的菜品，请使用格式「菜名 价格」，例如：招牌烤鸡翅 16元' };
      }
      if (!merchantName) merchantName = 'AI 新导入商户';
      var storeId = 'ai_shop_' + String(state.merchants.length + 1);
      return {
        ok: true,
        draft: {
          TargetStoreId: storeId,
          MerchantName: merchantName,
          DeliveryMethod: '商户配送',
          DefaultPrepMinutes: 15,
          ShortPrepMinutes: 10,
          CommissionType: 'percent',
          CommissionRate: 10,
          CommissionPerOrderYuan: 0,
          DisabledItems: [],
          ExcludeKeywords: ['免费', '纸巾', '矿泉水', '餐具'],
          MenuItems: parsedItems,
          RealtimePushMode: 'offline',
          PauseAcceptMode: '',
          PauseAcceptUntil: 0,
          PauseAcceptReason: ''
        },
        conflicts: conflicts
      };
    }

    function addMerchantRule(draft) {
      if (!draft || !draft.TargetStoreId || !draft.MerchantName) return { ok: false, error: '规则不完整' };
      if (findMerchant(draft.TargetStoreId)) return { ok: false, error: '商户 ID 已存在' };
      state.merchants.push(clone(draft));
      logProto('config_sync', 'admin', 'frontdesk + menu', '新增合作商户「' + draft.MerchantName + '」（' + draft.MenuItems.length + ' 道菜品）');
      persistAndBroadcast('config_sync', { store_id: draft.TargetStoreId });
      return { ok: true, merchant: draft };
    }

    /** 精确复刻服务端 buildSettlementSummary（全程整数「分」运算） */
    function computeSettlement(orders, overrideSpec) {
      var map = {};
      var hasOverride = overrideSpec && typeof overrideSpec === 'object' && overrideSpec.type;
      var curMonth = beijingParts().monthStr;

      (orders || []).forEach(function (o) {
        if (o.status !== 'Accepted') return;
        var sid = o.target_store_id || 'unknown';
        var rule = findMerchant(sid);
        var mName = o.merchant_name_snapshot || o.merchant_name || (rule ? rule.MerchantName : sid);
        var hasSnap = Boolean(o.commission_snapshot_at);
        var cType = hasOverride
          ? normalizeCommissionType(overrideSpec.type)
          : (hasSnap ? normalizeCommissionType(o.commission_type_snapshot) : (rule ? normalizeCommissionType(rule.CommissionType) : 'percent'));
        var cRate = hasOverride
          ? (Number(overrideSpec.rate) || 0)
          : (hasSnap ? (Number(o.commission_rate_snapshot) || 0) : (rule ? (Number(rule.CommissionRate) || 0) : 0));
        var cPerYuan = hasOverride
          ? (Number(overrideSpec.perOrderYuan) || 0)
          : (hasSnap ? (Number(o.commission_per_order_yuan_snapshot) || 0) : (rule ? (Number(rule.CommissionPerOrderYuan) || 0) : 0));

        var grossFen = Math.max(0, Math.round(Number(o.total_amount_fen || 0)));
        var commFen = 0;
        if (cType === 'cost_price') {
          var netTmp = 0;
          (o.items || []).forEach(function (it) {
            var q = Math.max(1, parseInt(it.amount, 10) || 1);
            var sell = Math.max(0, Math.round(Number(it.unit_price_fen || 0)));
            var snapCost = it.cost_price_fen_snapshot !== undefined ? Math.max(0, Math.round(Number(it.cost_price_fen_snapshot))) : sell;
            netTmp += Math.min(sell, snapCost) * q;
          });
          netTmp = Math.min(grossFen, netTmp);
          commFen = Math.max(0, grossFen - netTmp);
        } else if (cType === 'per_order') {
          commFen = Math.min(grossFen, Math.round(cPerYuan * 100));
        } else {
          commFen = Math.round((grossFen * cRate) / 100);
        }
        var label = formatCommissionLabel(cType, cRate, cPerYuan);

        if (!map[sid]) {
          map[sid] = {
            store_id: sid,
            merchant_name: mName,
            accepted_count: 0,
            gross_amount_fen: 0,
            commission_amount_fen: 0,
            labels: {},
            settled_record: state.settlements[curMonth + '|' + sid] || null
          };
        }
        map[sid].accepted_count++;
        map[sid].gross_amount_fen += grossFen;
        map[sid].commission_amount_fen += commFen;
        map[sid].labels[label] = true;
      });

      var byMerchant = [];
      var tAcc = 0, tGross = 0, tComm = 0, tNet = 0;
      Object.keys(map).forEach(function (sid) {
        var it = map[sid];
        var netFen = it.gross_amount_fen - it.commission_amount_fen;
        var labelArr = Object.keys(it.labels);
        byMerchant.push({
          store_id: it.store_id,
          merchant_name: it.merchant_name,
          accepted_count: it.accepted_count,
          gross_amount_fen: it.gross_amount_fen,
          commission_label: labelArr.length === 1 ? labelArr[0] : ('分时点阶梯(' + labelArr.join(' / ') + ')'),
          commission_amount_fen: it.commission_amount_fen,
          net_settlement_fen: netFen,
          settled_record: it.settled_record
        });
        tAcc += it.accepted_count;
        tGross += it.gross_amount_fen;
        tComm += it.commission_amount_fen;
        tNet += netFen;
      });
      byMerchant.sort(function (a, b) { return b.gross_amount_fen - a.gross_amount_fen; });
      return {
        by_merchant: byMerchant,
        totals: { accepted_count: tAcc, gross_amount_fen: tGross, commission_amount_fen: tComm, net_settlement_fen: tNet }
      };
    }

    function computeDishStats(orders) {
      var map = {};
      (orders || []).forEach(function (o) {
        if (o.status !== 'Accepted') return;
        (o.items || []).forEach(function (it) {
          var base = extractBaseDishName(it.name);
          if (!base) return;
          var qty = Math.max(1, parseInt(it.amount, 10) || 1);
          var amt = Math.round(Number(it.unit_price_fen || 0)) * qty;
          if (!map[base]) map[base] = { name: base, qty: 0, amount_fen: 0 };
          map[base].qty += qty;
          map[base].amount_fen += amt;
        });
      });
      return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
        return (b.qty - a.qty) || (b.amount_fen - a.amount_fen);
      });
    }

    function csvCell(v) {
      var s = String(v === null || v === undefined ? '' : v).replace(/\r?\n/g, ' ');
      var t = s.replace(/^\s+/, '');
      if (t.length > 0) {
        var ch = t[0];
        if (ch === '=' || ch === '+' || ch === '@' || (ch === '-' && !/^-\d+(\.\d+)?$/.test(t))) {
          s = "'" + s;
        }
      }
      if (/[",]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    }

    function buildCsvString(orders, settlement, periodLabel) {
      var statusMap = { Accepted: '已接单', Rejected: '已拒单', Cancelled: '已取消', Pending: '待接单' };
      var lines = [['订单号', '下单时间(北京)', '机位', '合作商户', '菜品明细', '金额(元)', '状态', '备注/拒单或取消原因'].map(csvCell).join(',')];
      (orders || []).forEach(function (o) {
        var itemsText = (o.items || []).map(function (it) { return it.name + '×' + it.amount; }).join('；');
        var reason = o.status === 'Cancelled' ? ('取消:' + o.cancel_reason) : (o.reject_reason || '');
        lines.push([
          '\t' + o.order_sn,
          beijingParts(o.created_at).dateTimeStr,
          o.computer_name,
          o.merchant_name,
          itemsText,
          (o.total_amount_fen / 100).toFixed(2),
          statusMap[o.status] || o.status,
          (o.remark ? o.remark + ' ' : '') + reason
        ].map(csvCell).join(','));
      });
      lines.push('');
      lines.push(['月度抽成结算汇总', periodLabel || beijingParts().monthStr].map(csvCell).join(','));
      lines.push(['合作商户', '已接单笔数', '成交总额(元)', '抽成标准', '平台抽成(元)', '抽成后应结(元)'].map(csvCell).join(','));
      (settlement.by_merchant || []).forEach(function (m) {
        lines.push([
          m.merchant_name,
          m.accepted_count,
          (m.gross_amount_fen / 100).toFixed(2),
          m.commission_label,
          (m.commission_amount_fen / 100).toFixed(2),
          (m.net_settlement_fen / 100).toFixed(2)
        ].map(csvCell).join(','));
      });
      var tot = settlement.totals || {};
      lines.push(['合计', tot.accepted_count || 0, ((tot.gross_amount_fen || 0) / 100).toFixed(2), '', ((tot.commission_amount_fen || 0) / 100).toFixed(2), ((tot.net_settlement_fen || 0) / 100).toFixed(2)].map(csvCell).join(','));
      return '\uFEFF' + lines.join('\r\n');
    }

    return {
      getState: getState,
      onChange: onChange,
      resetState: resetState,
      expireTimedPauses: expireTimedPauses,
      submitPreorder: submitPreorder,
      confirmPreorder: confirmPreorder,
      dismissPreorder: dismissPreorder,
      getPublicOrderStatus: getPublicOrderStatus,
      submitFrontdeskOrder: submitFrontdeskOrder,
      simulateSplitOrder: simulateSplitOrder,
      merchantRespond: merchantRespond,
      merchantMarkReady: merchantMarkReady,
      cancelOrder: cancelOrder,
      confirmRefund: confirmRefund,
      setMerchantPause: setMerchantPause,
      toggleDishDisabled: toggleDishDisabled,
      updateMerchantCommission: updateMerchantCommission,
      toggleMonthSettled: toggleMonthSettled,
      simulateAiParseMenu: simulateAiParseMenu,
      addMerchantRule: addMerchantRule,
      computeSettlement: computeSettlement,
      computeDishStats: computeDishStats,
      buildCsvString: buildCsvString
    };
  }

  return {
    createSeedState: createSeedState,
    createSandbox: createSandbox,
    beijingParts: beijingParts,
    formatCommissionLabel: formatCommissionLabel,
    isItemDisabled: isItemDisabled,
    getMerchantPauseState: getMerchantPauseState,
    unixNow: unixNow,
    CANCEL_WINDOW_SEC: CANCEL_WINDOW_SEC
  };
});
