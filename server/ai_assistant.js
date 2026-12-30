/**
 * 老板总控台 AI 大模型助手模块（零外部 npm 依赖，兼容所有 OpenAI /v1/chat/completions 协议接口）
 * 支持厂商预设：DeepSeek / 通义千问 / 智谱 GLM / 硅基流动 / Kimi / OpenAI / Ollama 本地 / 自定义
 * 核心能力：
 *   1. 大模型 API Key 持久化（data/ai_config.json，chmod 600）与脱敏展示
 *   2. 一键连通性测速与友好中文错误提示
 *   3. 菜单文本/多模态菜单图片解析 -> 生成「新增合作商户」草案 或 「增量加菜/改规则」无损合并草案
 *   4. 服务端确定性规则合并、关键词去重/泛词过滤与跨商户关键词冲突预警
 */

'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = Math.ceil(2.5 * 1024 * 1024 * 1.4); // 约 2.5MB base64 data URI 上限
const TEST_TIMEOUT_MS = 20000;
const ASSIST_TIMEOUT_MS = 60000;

/** 常见 OpenAI 兼容大模型预设 */
const AI_PROVIDERS = [
  {
    id: 'deepseek',
    name: 'DeepSeek（高性价比纯文本推荐）',
    base_url: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    vision_model: '',
    needs_key: true,
    note: '文本菜单解析又快又便宜；如需直接上传菜单图片，可改选通义千问或智谱视觉模型。'
  },
  {
    id: 'dashscope',
    name: '通义千问 DashScope（支持菜单识图）',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    vision_model: 'qwen-vl-max',
    needs_key: true,
    note: '同时支持文本解析与菜单图片 OCR 识别。'
  },
  {
    id: 'zhipu',
    name: '智谱 GLM（支持菜单识图，含免费额度）',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    vision_model: 'glm-4v-flash',
    needs_key: true,
    note: 'glm-4-flash / glm-4v-flash 入门成本极低，适合开源用户快速体验。'
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow（聚合多模型）',
    base_url: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
    vision_model: 'Qwen/Qwen2.5-VL-72B-Instruct',
    needs_key: true,
    note: '同一个 Key 即可切换 DeepSeek 文本与 Qwen2.5-VL 识图模型。'
  },
  {
    id: 'moonshot',
    name: 'Kimi Moonshot',
    base_url: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    vision_model: 'moonshot-v1-8k-vision-preview',
    needs_key: true,
    note: '适合长菜单文本归纳与识图。'
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    vision_model: 'gpt-4o-mini',
    needs_key: true,
    note: '原生支持文本与菜单图片识别。'
  },
  {
    id: 'ollama',
    name: 'Ollama 本地大模型（零费用离线）',
    base_url: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    vision_model: '',
    needs_key: false,
    note: '本地运行无需真实 API Key，留空或填 ollama 即可。'
  },
  {
    id: 'custom',
    name: '自定义 OpenAI 兼容接口',
    base_url: '',
    model: '',
    vision_model: '',
    needs_key: true,
    note: '填入任意兼容 /chat/completions 的服务商地址与模型名。'
  }
];

const TEXT_ONLY_MODEL_RE = /^(deepseek-chat|deepseek-reasoner|deepseek-r1|deepseek-v3|deepseek-ai\/deepseek-(v3|r1)|qwen-plus|qwen-turbo|qwen-max|qwen2\.5|glm-4-flash$|glm-4-plus|glm-4-air|moonshot-v1-(8k|32k|128k)$|llama)/i;

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return s;
  } catch (e) {
    return '';
  }
}

function buildChatEndpoint(baseUrl) {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) return '';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return clean + '/chat/completions';
}

function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

function findPreset(id) {
  return AI_PROVIDERS.find((p) => p.id === id) || null;
}

function isLikelyTextOnlyModel(modelName) {
  const m = String(modelName || '').trim();
  if (!m) return true;
  if (/(vl|vision|4o|gemini|claude-3|claude-4|pixtral|llava|qvq)/i.test(m)) return false;
  return TEXT_ONLY_MODEL_RE.test(m);
}

/** 发起 JSON HTTP/HTTPS POST 请求 */
function postJson(rawUrl, bodyObj, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (e) {
      reject(new Error('接口地址无效'));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('接口地址仅支持 http:// 或 https://'));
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
    req.setTimeout(timeoutMs || ASSIST_TIMEOUT_MS, () => {
      req.destroy(new Error('请求大模型接口超时，请稍后重试或检查网络'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** 把上游 HTTP 状态码转换为友好中文错误提示 */
function formatUpstreamError(status, json, rawText) {
  const apiMsg = (json && json.error && (json.error.message || json.error.code))
    ? String(json.error.message || json.error.code)
    : String(rawText || '').slice(0, 160);
  if (status === 401 || status === 403) {
    return `API Key 无效或无权限（HTTP ${status}）：请检查「AI 模型设置」中的密钥是否正确。`;
  }
  if (status === 402) {
    return `账户余额不足或额度已用尽（HTTP 402）：请前往大模型平台充值后再试。`;
  }
  if (status === 404) {
    return `接口地址或模型名称不存在（HTTP 404）：请核对 Base URL 与模型名称。详情：${apiMsg}`;
  }
  if (status === 429) {
    return `请求过于频繁或触发限流（HTTP 429）：请稍等几秒再重试。`;
  }
  return `大模型接口返回异常（HTTP ${status}）：${apiMsg || '未知错误'}`;
}

/** 从模型输出文本中稳健提取 JSON 对象 */
function extractJsonObject(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (e) {}

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced && fenced[1]) {
    try {
      const parsed = JSON.parse(fenced[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
  }

  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(s.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
  }
  return null;
}

/** 去重并清洗字符串数组（可选过滤单字泛词） */
function cleanStringList(arr, filterSingleChar) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = String(item || '').trim();
    if (!s) continue;
    if (filterSingleChar && s.length === 1 && !/^[a-zA-Z0-9]$/.test(s)) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/** 生成合法且唯一的商户 store_id */
function ensureUniqueStoreId(rawId, fallbackName, existingRules) {
  let base = String(rawId || '').trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
  if (!base) {
    // 若名称不含拉丁字符，回退为简洁可控的英文代号
    const ascii = String(fallbackName || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    base = ascii || ('merchant_' + Math.floor(1000 + Math.random() * 9000));
  }
  base = base.slice(0, 32);
  const used = new Set((existingRules || []).map((r) => String(r.TargetStoreId || '').toLowerCase()));
  if (!used.has(base)) return base;
  let seq = 2;
  while (used.has(`${base}_${seq}`)) seq++;
  return `${base}_${seq}`;
}

/** 跨商户关键词冲突检测（精确重合或短词包含） */
function detectKeywordConflicts(targetStoreId, candidateKeywords, existingRules) {
  const conflicts = [];
  const seen = new Set();
  const cands = cleanStringList(candidateKeywords, false);
  for (const kw of cands) {
    const kwLow = kw.toLowerCase();
    for (const rule of (existingRules || [])) {
      if (String(rule.TargetStoreId || '').toLowerCase() === String(targetStoreId || '').toLowerCase()) continue;
      const otherKws = Array.isArray(rule.MatchKeywords) ? rule.MatchKeywords : [];
      for (const okw of otherKws) {
        const oStr = String(okw || '').trim();
        if (!oStr) continue;
        const oLow = oStr.toLowerCase();
        const isExact = kwLow === oLow;
        const isContain = (kwLow.length >= 2 && oLow.length >= 2) && (kwLow.includes(oLow) || oLow.includes(kwLow));
        if (!isExact && !isContain) continue;
        const key = `${kwLow}|${rule.TargetStoreId}|${oLow}`;
        if (seen.has(key)) continue;
        seen.add(key);
        conflicts.push({
          keyword: kw,
          conflict_with: oStr,
          match_type: isExact ? 'exact' : 'contains',
          other_store_id: rule.TargetStoreId,
          other_merchant: rule.MerchantName || rule.TargetStoreId
        });
      }
    }
  }
  return conflicts.slice(0, 30);
}

/** 规范化 AI 提取的带价格标准菜品列表 */
function normalizeAiMenuItems(rawArr) {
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
    out.push({ name, price_fen: Math.min(10000000, priceFen), cost_fen: Math.min(10000000, costFen) });
    if (out.length >= 500) break;
  }
  return out;
}

/** 合并标准菜品价格列表 */
function mergeMenuItems(baseItems, addItems, removeNames) {
  const removeSet = new Set(cleanStringList(removeNames, false).map((x) => x.toLowerCase()));
  const map = new Map();
  for (const it of normalizeAiMenuItems(baseItems)) {
    if (!removeSet.has(it.name.toLowerCase())) {
      map.set(it.name.toLowerCase(), it);
    }
  }
  for (const it of normalizeAiMenuItems(addItems)) {
    if (removeSet.has(it.name.toLowerCase())) continue;
    map.set(it.name.toLowerCase(), it);
  }
  return Array.from(map.values()).slice(0, 500);
}

/** 按新增/移除清单合并列表并返回变更明细 */
function mergeListWithDiff(baseArr, addArr, removeArr, filterSingleChar) {
  const base = cleanStringList(baseArr, false);
  const removeSet = new Set(cleanStringList(removeArr, false).map((x) => x.toLowerCase()));
  const removed = [];
  const kept = [];
  for (const x of base) {
    if (removeSet.has(x.toLowerCase())) removed.push(x);
    else kept.push(x);
  }
  const keptSet = new Set(kept.map((x) => x.toLowerCase()));
  const added = [];
  for (const x of cleanStringList(addArr, filterSingleChar)) {
    if (removeSet.has(x.toLowerCase())) continue;
    if (!keptSet.has(x.toLowerCase())) {
      kept.push(x);
      keptSet.add(x.toLowerCase());
      added.push(x);
    }
  }
  return { result: kept, added, removed };
}

/** 构造给大模型的系统提示词 */
function buildSystemPrompt(mode, targetStoreId, existingRules) {
  const summaryRules = (existingRules || []).map((r) => ({
    store_id: r.TargetStoreId,
    merchant_name: r.MerchantName,
    categories: (r.MatchCategories || []).slice(0, 12),
    keywords_sample: (r.MatchKeywords || []).slice(0, 25),
    keywords_total: (r.MatchKeywords || []).length,
    excludes: (r.ExcludeKeywords || []).slice(0, 20),
    disabled_items: (r.DisabledItems || []).slice(0, 20),
    default_prep_minutes: r.DefaultPrepMinutes,
    short_prep_minutes: r.ShortPrepMinutes,
    delivery_method: r.DeliveryMethod || '商户配送'
  }));

  const modeHint = mode === 'create'
    ? '当前模式：【新增合作商户】。请将用户提供的菜单整理为一个新的商户分拣规则（action 必须为 "create"）。'
    : (mode === 'update' && targetStoreId
      ? `当前模式：【增量更新指定商户】。目标 store_id 固定为 "${targetStoreId}"，请只输出增删 diff（action 必须为 "update"），不要重写未变更的旧字段。`
      : '当前模式：【自动识别】。根据用户输入判断是新建合作商户（create）、更新已有商户（update），还是仅问答咨询（chat）。');

  return [
    '你是「跨店点单中转系统」的菜单解析与规则配置助手，专门帮线下门店老板（非技术人员）把菜单文本、微信聊天记录或菜单图片自动整理为分拣路由规则。',
    modeHint,
    '',
    '【规则设计准则】',
    '1. match_keywords（菜品关键词）：提取能精准区分该商户的核心菜品名（去掉价格、括号说明、促销语、规格字样如“大份/冰/热/微辣”），避免过泛的单字词或易误伤自营零售的词（例如单独的“水/冰/餐/面/茶”）。',
    '2. exclude_keywords（排除关键词）：主动建议容易与自营商品或赠品重名的词（如：免费、纸巾、拖鞋、充电、泡面、矿泉水、续冰、瓶装、罐装等，或根据菜单行业补充常见冲突词）。',
    '3. 如果用户提到统一前缀（如“[咖啡]”），优先把前缀词作为关键词。',
    '4. target_store_id：新建时给出简洁英文小写/数字/下划线代号（如 kfc_01、tea_house），绝不与现有商户重复。',
    '5. 增量更新（update）时：只填写 add_keywords / remove_keywords / add_excludes / remove_excludes / add_disabled_items / remove_disabled_items / add_categories / remove_categories / add_short_prep_keywords / add_menu_items / remove_menu_items，以及用户明确提到要修改的 updated_fields（如 merchant_name、default_prep_minutes、short_prep_minutes、delivery_method、commission_type、commission_rate、commission_per_order_yuan）。如果用户说“下架/沽清某菜”填入 add_disabled_items；说“恢复上架某菜”填入 remove_disabled_items。',
    '6. 如果菜单包含明确价格（例如“生椰拿铁 18”或“鸡排饭 22（底价18）”），请一并提取到 menu_items（新建）或 add_menu_items（增量更新），格式为 [{"name":"生椰拿铁","price_yuan":18,"cost_yuan":0}]；无底价时 cost_yuan 填 0。',
    '7. 仅输出一个严格合法的 JSON 对象，不要包含多余解释文字。',
    '',
    '【现有合作商户摘要】',
    JSON.stringify(summaryRules),
    '',
    '【输出 JSON 格式】',
    '新建（action="create"）：',
    '{"action":"create","reply":"简短中文说明（识别几道菜、排除了哪些泛词）","target_store_id":"english_id","merchant_name":"商户中文名","match_categories":["分类"],"match_keywords":["菜品1","菜品2"],"menu_items":[{"name":"菜品1","price_yuan":18,"cost_yuan":0}],"exclude_keywords":["免费","纸巾"],"disabled_items":[],"default_prep_minutes":15,"short_prep_minutes":10,"short_prep_keywords":["小吃","饮品"],"commission_type":"percent","commission_rate":0,"commission_per_order_yuan":0,"delivery_method":"商户配送"}',
    '增量更新（action="update"）：',
    '{"action":"update","reply":"简短中文说明（新增/移除了哪些词）","target_store_id":"目标store_id","add_keywords":["新菜1"],"remove_keywords":[],"add_menu_items":[{"name":"新菜1","price_yuan":18,"cost_yuan":0}],"remove_menu_items":[],"add_excludes":[],"remove_excludes":[],"add_disabled_items":[],"remove_disabled_items":[],"add_categories":[],"remove_categories":[],"add_short_prep_keywords":[],"updated_fields":{}}',
    '仅问答（action="chat"）：',
    '{"action":"chat","reply":"简短中文回答"}'
  ].join('\n');
}

/** 创建 AI 助手控制器 */
function createAiAssistant(deps) {
  const configPath = deps.configPath;
  const writeAtomicFsync = deps.writeAtomicFsync;
  const ensureDataDir = deps.ensureDataDir;
  const getRules = deps.getRules;
  const normalizeRule = deps.normalizeRule;
  const log = deps.log || (() => {});

  function defaultConfig() {
    return {
      provider: 'deepseek',
      base_url: 'https://api.deepseek.com/v1',
      api_key: '',
      model: 'deepseek-chat',
      vision_model: ''
    };
  }

  function loadConfig() {
    ensureDataDir();
    const base = defaultConfig();
    if (!fs.existsSync(configPath)) return base;
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        const provider = String(raw.provider || 'deepseek').trim() || 'deepseek';
        const preset = findPreset(provider);
        return {
          provider,
          base_url: raw.base_url !== undefined ? normalizeBaseUrl(raw.base_url) : (preset ? preset.base_url : base.base_url),
          api_key: String(raw.api_key || '').trim(),
          model: String(raw.model || (preset ? preset.model : base.model)).trim(),
          vision_model: String(raw.vision_model || '').trim()
        };
      }
    } catch (err) {
      log('WARN', `读取 ai_config.json 失败，使用默认配置: ${err.message}`);
    }
    return base;
  }

  function saveConfig(cfg) {
    ensureDataDir();
    writeAtomicFsync(configPath, JSON.stringify(cfg, null, 2));
    try {
      fs.chmodSync(configPath, 0o600);
    } catch (e) {}
  }

  let aiConfig = loadConfig();

  function getPublicConfigView() {
    const preset = findPreset(aiConfig.provider);
    const hasKey = Boolean(aiConfig.api_key);
    const ready = Boolean(aiConfig.base_url && aiConfig.model && (hasKey || (preset && !preset.needs_key)));
    return {
      provider: aiConfig.provider,
      base_url: aiConfig.base_url,
      model: aiConfig.model,
      vision_model: aiConfig.vision_model || '',
      has_api_key: hasKey,
      api_key_masked: hasKey ? maskApiKey(aiConfig.api_key) : '',
      ready,
      presets: AI_PROVIDERS
    };
  }

  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object') {
      throw new Error('配置参数无效');
    }
    const next = Object.assign({}, aiConfig);
    if (patch.provider !== undefined) {
      next.provider = String(patch.provider || 'custom').trim() || 'custom';
    }
    if (patch.base_url !== undefined) {
      const cleaned = normalizeBaseUrl(patch.base_url);
      if (!cleaned) {
        throw new Error('Base URL 必须是以 http:// 或 https:// 开头的合法地址');
      }
      next.base_url = cleaned;
    }
    if (patch.model !== undefined) {
      next.model = String(patch.model || '').trim();
    }
    if (patch.vision_model !== undefined) {
      next.vision_model = String(patch.vision_model || '').trim();
    }
    if (patch.clear_api_key) {
      next.api_key = '';
    } else if (typeof patch.api_key === 'string' && patch.api_key.trim()) {
      next.api_key = patch.api_key.trim();
    }
    if (!next.model) {
      throw new Error('请填写主力文本模型名称');
    }
    aiConfig = next;
    saveConfig(aiConfig);
    return getPublicConfigView();
  }

  function buildAuthHeaders(apiKey) {
    const h = {};
    if (apiKey) h.Authorization = `Bearer ${apiKey}`;
    return h;
  }

  /** 测试大模型连通性 */
  async function testConnection(overridePatch) {
    const cfg = Object.assign({}, aiConfig);
    if (overridePatch && typeof overridePatch === 'object') {
      if (overridePatch.provider) cfg.provider = String(overridePatch.provider).trim();
      if (overridePatch.base_url) cfg.base_url = normalizeBaseUrl(overridePatch.base_url);
      if (overridePatch.model) cfg.model = String(overridePatch.model).trim();
      if (typeof overridePatch.api_key === 'string' && overridePatch.api_key.trim()) {
        cfg.api_key = overridePatch.api_key.trim();
      }
    }
    const preset = findPreset(cfg.provider);
    if (!cfg.base_url) return { ok: false, error: '请先填写 Base URL' };
    if (!cfg.model) return { ok: false, error: '请先填写模型名称' };
    if (!cfg.api_key && (!preset || preset.needs_key)) {
      return { ok: false, error: '请先填写 API Key' };
    }
    const endpoint = buildChatEndpoint(cfg.base_url);
    const startMs = Date.now();
    try {
      const resp = await postJson(
        endpoint,
        {
          model: cfg.model,
          messages: [{ role: 'user', content: '请只回复：OK' }],
          max_tokens: 16,
          temperature: 0
        },
        buildAuthHeaders(cfg.api_key),
        TEST_TIMEOUT_MS
      );
      if (resp.status < 200 || resp.status >= 300) {
        return { ok: false, error: formatUpstreamError(resp.status, resp.json, resp.text) };
      }
      const reply = (resp.json && resp.json.choices && resp.json.choices[0] && resp.json.choices[0].message && resp.json.choices[0].message.content)
        ? String(resp.json.choices[0].message.content).trim()
        : '';
      return {
        ok: true,
        latency_ms: Date.now() - startMs,
        model: cfg.model,
        reply: reply || 'OK'
      };
    } catch (err) {
      return { ok: false, error: `连接失败：${err.message}` };
    }
  }

  /** 执行菜单解析 / 新增商户 / 增量加菜 */
  async function assistRuleConfig(input) {
    const req = input || {};
    const mode = (req.mode === 'create' || req.mode === 'update') ? req.mode : 'auto';
    const targetStoreId = String(req.target_store_id || '').trim();
    const message = String(req.message || '').trim();
    const rawImages = Array.isArray(req.images) ? req.images : [];
    const history = Array.isArray(req.history) ? req.history : [];
    const existingRules = Array.isArray(getRules()) ? getRules() : [];

    // 校验基础配置
    const preset = findPreset(aiConfig.provider);
    if (!aiConfig.base_url || !aiConfig.model || (!aiConfig.api_key && (!preset || preset.needs_key))) {
      return {
        ok: false,
        code: 'AI_NOT_CONFIGURED',
        error: '尚未配置大模型 API Key，请先点击右上角「AI 模型设置」完成配置。'
      };
    }

    // 校验图片列表
    const images = [];
    for (const img of rawImages.slice(0, MAX_IMAGES)) {
      const s = String(img || '').trim();
      if (!s) continue;
      if (!/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(s)) {
        return { ok: false, error: '仅支持 PNG / JPG / WebP / GIF 格式的图片' };
      }
      if (s.length > MAX_IMAGE_CHARS) {
        return { ok: false, error: '单张图片过大，请上传 2.5MB 以内的图片' };
      }
      images.push(s);
    }

    if (!message && images.length === 0) {
      return { ok: false, error: '请输入菜单文字、导入菜单文件或上传菜单图片' };
    }

    if (mode === 'update' && !targetStoreId) {
      return { ok: false, error: '请先选择要增量更新的目标合作商户' };
    }

    // 模型选择（带图时优先 vision_model，并拦截已知纯文本模型）
    const activeModel = images.length > 0
      ? (aiConfig.vision_model || aiConfig.model)
      : aiConfig.model;
    if (images.length > 0 && isLikelyTextOnlyModel(activeModel)) {
      return {
        ok: false,
        code: 'VISION_NOT_SUPPORTED',
        error: `当前模型「${activeModel}」为纯文本模型，暂不支持直接识别菜单图片。请在「AI 模型设置」中填写支持识图的视觉模型（如通义千问 qwen-vl-max、智谱 glm-4v-flash、硅基流动 Qwen/Qwen2.5-VL-72B-Instruct 或 gpt-4o-mini），或者改用粘贴/导入菜单文字。`
      };
    }

    const sysPrompt = buildSystemPrompt(mode, targetStoreId, existingRules);
    const messages = [{ role: 'system', content: sysPrompt }];

    // 附带最近 6 轮历史对话摘要
    for (const h of history.slice(-6)) {
      if (!h || (h.role !== 'user' && h.role !== 'assistant')) continue;
      const content = String(h.content || '').trim();
      if (!content) continue;
      messages.push({ role: h.role, content: content.slice(0, 2000) });
    }

    const userText = message || '请识别图中的全部菜品、分类，并整理为合作商户分拣规则 JSON。';
    if (images.length > 0) {
      const parts = [{ type: 'text', text: userText }];
      for (const dataUrl of images) {
        parts.push({ type: 'image_url', image_url: { url: dataUrl } });
      }
      messages.push({ role: 'user', content: parts });
    } else {
      messages.push({ role: 'user', content: userText });
    }

    const endpoint = buildChatEndpoint(aiConfig.base_url);
    const startMs = Date.now();
    let resp;
    try {
      resp = await postJson(
        endpoint,
        {
          model: activeModel,
          messages,
          temperature: 0.2
        },
        buildAuthHeaders(aiConfig.api_key),
        ASSIST_TIMEOUT_MS
      );
    } catch (err) {
      return { ok: false, error: `调用大模型失败：${err.message}` };
    }

    if (resp.status < 200 || resp.status >= 300) {
      return { ok: false, error: formatUpstreamError(resp.status, resp.json, resp.text) };
    }

    const content = (resp.json && resp.json.choices && resp.json.choices[0] && resp.json.choices[0].message && resp.json.choices[0].message.content)
      ? String(resp.json.choices[0].message.content)
      : '';
    const parsed = extractJsonObject(content);
    if (!parsed) {
      return {
        ok: true,
        model: activeModel,
        latency_ms: Date.now() - startMs,
        action: 'chat',
        reply: content.trim() || '模型未返回可解析的内容，请换个说法或补充更多菜品信息。',
        proposal: null
      };
    }

    let action = String(parsed.action || 'chat').trim().toLowerCase();
    if (mode === 'create') action = 'create';
    if (mode === 'update') action = 'update';
    const reply = String(parsed.reply || '').trim() || '已为您整理好规则草案，请核对后应用。';

    if (action === 'chat') {
      return {
        ok: true,
        model: activeModel,
        latency_ms: Date.now() - startMs,
        action: 'chat',
        reply,
        proposal: null
      };
    }

    // 确定性构建新增草案
    if (action === 'create') {
      const mName = String(parsed.merchant_name || '新合作商户').trim() || '新合作商户';
      const sid = ensureUniqueStoreId(parsed.target_store_id, mName, existingRules);
      const cats = cleanStringList(parsed.match_categories, false);
      const menuItems = normalizeAiMenuItems(parsed.menu_items);
      const kws = cleanStringList((Array.isArray(parsed.match_keywords) ? parsed.match_keywords : []).concat(menuItems.map((m) => m.name)), true);
      const excludes = cleanStringList(parsed.exclude_keywords, false);
      const disabledItems = cleanStringList(parsed.disabled_items, false);
      const shortKws = cleanStringList(parsed.short_prep_keywords, false);
      const draftRule = normalizeRule({
        TargetStoreId: sid,
        MerchantName: mName,
        MatchCategoryIds: [],
        MatchCategories: cats,
        MatchKeywords: kws,
        MenuItems: menuItems,
        ExcludeKeywords: excludes,
        DisabledItems: disabledItems,
        DefaultPrepMinutes: parsed.default_prep_minutes !== undefined ? parsed.default_prep_minutes : 15,
        ShortPrepMinutes: parsed.short_prep_minutes !== undefined ? parsed.short_prep_minutes : 10,
        ShortPrepKeywords: shortKws,
        CommissionType: parsed.commission_type || 'percent',
        CommissionRate: parsed.commission_rate || 0,
        CommissionPerOrderYuan: parsed.commission_per_order_yuan || 0,
        DeliveryMethod: parsed.delivery_method || '商户配送',
        MerchantToken: '',
        DailyPushType: '',
        DailyPushTarget: ''
      });
      const conflicts = detectKeywordConflicts(sid, draftRule.MatchKeywords, existingRules);
      return {
        ok: true,
        model: activeModel,
        latency_ms: Date.now() - startMs,
        action: 'create',
        reply,
        proposal: {
          action: 'create',
          target_store_id: sid,
          rule: draftRule,
          diff: {
            added_categories: draftRule.MatchCategories,
            removed_categories: [],
            added_keywords: draftRule.MatchKeywords,
            removed_keywords: [],
            added_excludes: draftRule.ExcludeKeywords,
            removed_excludes: [],
            added_disabled_items: draftRule.DisabledItems || [],
            removed_disabled_items: [],
            added_short_prep_keywords: draftRule.ShortPrepKeywords
          },
          conflicts
        }
      };
    }

    // 确定性构建增量更新草案（无损保留原 MatchCategoryIds / MerchantToken / DailyPushType / DailyPushTarget）
    const updSid = targetStoreId || String(parsed.target_store_id || '').trim();
    const baseRule = existingRules.find((r) => r.TargetStoreId === updSid);
    if (!baseRule) {
      return {
        ok: true,
        model: activeModel,
        latency_ms: Date.now() - startMs,
        action: 'chat',
        reply: `${reply}\n（提示：未找到 store_id 为「${updSid || '空'}」的现有商户，请先在顶部下拉框选择目标商户，或切换为「新增合作商户」模式。）`,
        proposal: null
      };
    }

    const addedMenuItems = normalizeAiMenuItems(parsed.add_menu_items);
    const mergedMenuItems = mergeMenuItems(baseRule.MenuItems, addedMenuItems, parsed.remove_menu_items);
    const kwAddWithMenu = (Array.isArray(parsed.add_keywords) ? parsed.add_keywords : []).concat(addedMenuItems.map((m) => m.name));
    const kwMerge = mergeListWithDiff(baseRule.MatchKeywords, kwAddWithMenu, parsed.remove_keywords, true);
    const exMerge = mergeListWithDiff(baseRule.ExcludeKeywords, parsed.add_excludes, parsed.remove_excludes, false);
    const disMerge = mergeListWithDiff(baseRule.DisabledItems, parsed.add_disabled_items, parsed.remove_disabled_items, false);
    const catMerge = mergeListWithDiff(baseRule.MatchCategories, parsed.add_categories, parsed.remove_categories, false);
    const spMerge = mergeListWithDiff(baseRule.ShortPrepKeywords, parsed.add_short_prep_keywords, [], false);
    const uf = (parsed.updated_fields && typeof parsed.updated_fields === 'object') ? parsed.updated_fields : {};

    const mergedRaw = Object.assign({}, baseRule, {
      TargetStoreId: baseRule.TargetStoreId,
      MatchCategoryIds: Array.isArray(baseRule.MatchCategoryIds) ? baseRule.MatchCategoryIds.slice() : [],
      MatchCategories: catMerge.result,
      MatchKeywords: kwMerge.result,
      MenuItems: mergedMenuItems,
      ExcludeKeywords: exMerge.result,
      DisabledItems: disMerge.result,
      ShortPrepKeywords: spMerge.result,
      // 严禁 AI 覆盖专属密钥、推送目标、暂停接单状态与门店绑定
      AllowedSourceStores: Array.isArray(baseRule.AllowedSourceStores) ? baseRule.AllowedSourceStores.slice() : [],
      RealtimePushMode: baseRule.RealtimePushMode || '',
      PauseAcceptMode: baseRule.PauseAcceptMode || '',
      PauseAcceptUntil: Number(baseRule.PauseAcceptUntil || 0),
      PauseAcceptReason: baseRule.PauseAcceptReason || '',
      MerchantToken: baseRule.MerchantToken || '',
      DailyPushType: baseRule.DailyPushType || '',
      DailyPushTarget: baseRule.DailyPushTarget || ''
    });

    if (uf.merchant_name !== undefined && String(uf.merchant_name).trim()) {
      mergedRaw.MerchantName = String(uf.merchant_name).trim();
    }
    if (uf.default_prep_minutes !== undefined) mergedRaw.DefaultPrepMinutes = uf.default_prep_minutes;
    if (uf.short_prep_minutes !== undefined) mergedRaw.ShortPrepMinutes = uf.short_prep_minutes;
    if (uf.delivery_method !== undefined && String(uf.delivery_method).trim()) {
      mergedRaw.DeliveryMethod = String(uf.delivery_method).trim();
    }
    if (uf.commission_type !== undefined) mergedRaw.CommissionType = uf.commission_type;
    if (uf.commission_rate !== undefined) mergedRaw.CommissionRate = uf.commission_rate;
    if (uf.commission_per_order_yuan !== undefined) mergedRaw.CommissionPerOrderYuan = uf.commission_per_order_yuan;

    const mergedRule = normalizeRule(mergedRaw);
    const conflicts = detectKeywordConflicts(mergedRule.TargetStoreId, kwMerge.added, existingRules);

    return {
      ok: true,
      model: activeModel,
      latency_ms: Date.now() - startMs,
      action: 'update',
      reply,
      proposal: {
        action: 'update',
        target_store_id: mergedRule.TargetStoreId,
        rule: mergedRule,
        diff: {
          added_categories: catMerge.added,
          removed_categories: catMerge.removed,
          added_keywords: kwMerge.added,
          removed_keywords: kwMerge.removed,
          added_excludes: exMerge.added,
          removed_excludes: exMerge.removed,
          added_disabled_items: disMerge.added,
          removed_disabled_items: disMerge.removed,
          added_short_prep_keywords: spMerge.added
        },
        conflicts
      }
    };
  }

  return {
    getPublicConfigView,
    updateConfig,
    testConnection,
    assistRuleConfig
  };
}

module.exports = {
  createAiAssistant,
  AI_PROVIDERS,
  extractJsonObject,
  detectKeywordConflicts,
  ensureUniqueStoreId,
  isLikelyTextOnlyModel
};
