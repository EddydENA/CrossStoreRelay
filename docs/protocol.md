# 跨店轻量级呼叫与第三方点单中转系统 — 通信协议与日志映射规范

## 1. 连接与鉴权

- **主协议**：`wss://<host>:<wssPort>/ws?token=<authToken>&store_id=<storeId>&role=<role>`（推荐，强制 TLS 1.2）
- **兜底协议**：`ws://<host>:<wsPort>/ws?token=<authToken>&store_id=<storeId>&role=<role>`（用于老旧未打补丁的 Windows 7 SP1 商户收银机，仍强制校验 Token）
- **请求头（可选）**：`X-Auth-Token: <authToken>`、`X-Store-Id: <storeId>`、`X-Role: <role>`
- **首包鉴权（可选兼容）**：若 URL Query 未携带参数，客户端可在建连后立即发送 `type = "auth"` 的消息体完成鉴权。
- **角色取值（`role`）**：
  - `frontdesk`：网吧前台客户端
  - `merchant`：合作商户接单端（桌面端或 H5 手机端）
  - `viewer`：只读监控看板（预留）

---

## 2. 统一 JSON 通信信封

所有 WebSocket 文本帧均为 UTF-8 编码 JSON，外层结构统一如下：

```json
{
  "msg_id": "a1b2c3d4e5f64789a0b1c2d3e4f5a6b7",
  "type": "order_new",
  "store_id": "store_front_01",
  "source_store_id": "store_front_01",
  "target_store_id": "merchant_01",
  "role": "frontdesk",
  "timestamp": 1798515266,
  "payload": {}
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `msg_id` | string | 是 | 全局唯一消息 ID（UUID 无横线） |
| `type` | string | 是 | 消息类型，见第 3 节 |
| `store_id` | string | 是 | 发送方门店 ID |
| `source_store_id` | string | 否 | 订单/呼叫起源门店 ID（状态回传时用于精准路由） |
| `target_store_id` | string | 否 | 目标接收门店 ID（实现多商户精准隔离） |
| `role` | string | 是 | 发送方角色：`frontdesk` / `merchant` / `server` |
| `timestamp` | long | 是 | Unix 秒级时间戳 |
| `payload` | object | 是 | 业务载荷 |

---

## 3. 消息类型清单

### 3.1 `auth`（客户端 → 服务端，可选首包鉴权）
```json
{
  "msg_id": "...",
  "type": "auth",
  "store_id": "store_front_01",
  "role": "frontdesk",
  "timestamp": 1798515266,
  "payload": {
    "token": "change-me-token"
  }
}
```

### 3.2 `auth_ok` / `auth_error`（服务端 → 客户端）
```json
{
  "msg_id": "...",
  "type": "auth_ok",
  "store_id": "server",
  "role": "server",
  "timestamp": 1798515266,
  "payload": {
    "client_id": "c_1",
    "store_id": "store_front_01",
    "role": "frontdesk",
    "message": "鉴权成功"
  }
}
```
鉴权失败返回 `type: "auth_error"` 并附带 `payload.reason`，随后服务端主动关闭连接（状态码 `1008`）。

### 3.3 `ping` / `pong`（双向应用层心跳）
```json
{
  "msg_id": "...",
  "type": "ping",
  "store_id": "store_front_01",
  "role": "frontdesk",
  "timestamp": 1798515266,
  "payload": {}
}
```
服务端收到后原样回发 `pong`，并刷新该连接的最近活跃时间；超过 `heartbeatTimeoutMs`（默认 45 秒）无心跳自动清理连接。

### 3.4 `order_new`（网吧前台 → 云端 → 目标商户）
```json
{
  "msg_id": "...",
  "type": "order_new",
  "store_id": "store_front_01",
  "source_store_id": "store_front_01",
  "target_store_id": "merchant_01",
  "role": "frontdesk",
  "timestamp": 1798515266,
  "payload": {
    "order_sn": "566122911335553958590976000",
    "source_store_id": "store_front_01",
    "target_store_id": "merchant_01",
    "merchant_name": "合作快餐A",
    "computer_name": "YY67",
    "sale_channel": 1,
    "total_amount_fen": 1000,
    "remark": "少辣",
    "status": "Pending",
    "reject_reason": "",
    "created_at": 1798515235,
    "updated_at": 1798515266,
    "items": [
      {
        "goods_id": "969041",
        "name": "菊花枸杞",
        "category_name": "茶水",
        "amount": 1,
        "unit_price_fen": 1000
      }
    ]
  }
}
```
- **路由规则**：优先转发给 `target_store_id` 下所有在线的 `merchant` 连接；若未指定 `target_store_id`，则转发至 `store_id` 下的 `merchant`。
- **回执**：服务端同时向发送方回发 `order_ack`，含 `order_sn`、`delivered_count`（在线商户收到数量）、`cached: true`。

### 3.5 `order_status_update`（商户 → 云端 → 原网吧前台 & 同店其他商户）
```json
{
  "msg_id": "...",
  "type": "order_status_update",
  "store_id": "merchant_01",
  "source_store_id": "store_front_01",
  "target_store_id": "merchant_01",
  "role": "merchant",
  "timestamp": 1798515290,
  "payload": {
    "order_sn": "566122911335553958590976000",
    "source_store_id": "store_front_01",
    "target_store_id": "merchant_01",
    "status": "Accepted",
    "reject_reason": "",
    "operator": "merchant_01",
    "updated_at": 1798515290
  }
}
```
- **终态锁定**：一旦服务端缓存或客户端状态机中该订单已进入 `Accepted` 或 `Rejected`，后续重复更新会被拒绝（防误操作与状态回退）。

### 3.6 `order_ack`（服务端 → 客户端）
```json
{
  "msg_id": "...",
  "type": "order_ack",
  "store_id": "server",
  "role": "server",
  "timestamp": 1798515266,
  "payload": {
    "ref_msg_id": "...",
    "order_sn": "566122911335553958590976000",
    "delivered_count": 1,
    "status": "Pending",
    "ok": true,
    "message": "已路由至目标商户"
  }
}
```

### 3.7 `call_alert` & `call_ack`（网吧前台 → 云端 → 同门店订阅端）
```json
{
  "msg_id": "...",
  "type": "call_alert",
  "store_id": "store_front_01",
  "source_store_id": "store_front_01",
  "role": "frontdesk",
  "timestamp": 1798473809,
  "payload": {
    "call_id": "call_YY28_1798473809",
    "host": "YY28",
    "role": "服务员",
    "title": "YY28号机呼叫服务员",
    "created_at": 1798473809,
    "handled": false
  }
}
```

### 3.8 `sync_state`（客户端重连后服务端下发最近订单状态快照）
```json
{
  "msg_id": "...",
  "type": "sync_state",
  "store_id": "server",
  "role": "server",
  "timestamp": 1798515300,
  "payload": {
    "orders": []
  }
}
```

---

## 4. 订单状态机

```
Created（采集到新单）
   └─> Pending（已进入转发流程 / 待商户接单，UI 黄色）
          ├─> Accepted（商户已接单，终态，UI 绿色，锁定操作按钮）
          ├─> Rejected（商户已拒单，终态，UI 红色，自动弹窗 + 音频告警，锁定操作按钮）
          └─> Timeout（超时未接单，UI 红色，自动弹窗 + 音频告警，仍允许后续转为 Accepted / Rejected）
```

---

## 5. 熊猫掌柜真实明文日志解析与字段映射

### 5.1 桌面点餐程序日志：`web-YYYYMMDD.log`

单行格式：`[YYYY-MM-DD HH:mm:ss] [info] {JSON}`

触发条件：`text` 包含 `"加入打印排队列表====================="`，且 `data.status` 为新单状态（`1` 或 `2`）。

| 熊猫日志字段 | 类型 | 说明 | 映射到 `OrderRecord` |
| --- | --- | --- | --- |
| `data.sn` | string | 唯一订单号 | `OrderSn`（按 `sn` 全局去重） |
| `data.status` | int | `1`=吧台下单、`2`=客户机下单、`3`=结账/完成 | 仅 `1`/`2` 视为新单触发，`3` 自动忽略 |
| `data.sale_channel` | int | `1`=客户机点单，缺失=吧台 | `SaleChannel` |
| `data.computerName` | string | 机位号（如 `"YY67"`），吧台现金单为 `""` | `ComputerName`（为空显示 `"吧台"`） |
| `data.goodsPrice` | int | 总价（**单位：分**） | `TotalAmountFen`（展示时 ÷ 100） |
| `data.seller_remark` | string | 备注 | `Remark` |
| `data.create_time` | long | 创建时间（Unix 秒） | `CreatedAt` |
| `data.goodsPrint[]`（优先）/ `data.goodsList[]` | array | 明细项（`goods_id` 或 `id`、`name`、`category_name`、`amount`、`price` 分）。**实测发现前台手动下单(`status=1`)时只有 `goodsPrint` 含汉字口味名，`goodsList` 仅有数字 ID `custom_data`**，因此解析器优先读取 `goodsPrint` | `Items` |
| `goods_tags_data[].labels[]` | array | 真实自制多口味结构为两层嵌套：`[{"tag_name":"口味","labels":[{"name":"咸鲜","select":true}]}]`（若含 `select:false` 自动跳过） | 自动拼接为 `商品名 [口味:咸鲜]` |

> **说明**：同一笔订单通常会先产生 `status: 1` 或 `2`，随后再产生 `status: 3`。本解析器仅在首次见到 `sn` 且 `status` 为 `1` 或 `2` 时触发 `OrderCaptured`，避免重复下单；隔日结账（仅出现 `status: 3`）也会被自然忽略。

### 5.2 服务器中转日志：`lztransfer64-YYYYMMDD-00.log`

#### A. 呼叫事件（同一呼叫在日志中通常出现 3 行，必须去重）
1. 原始下发（**首选解析**）：
   `HH:mm:ss [Info] transfer netbar msg task deliver to app[1001] message:{"api_ver":"5.0.11","event":"msg","data":{"nid":969566,"type":4,"title":"YY28号机呼叫服务员","host":"YY28","created_at":1798473809}}.`
   - 条件：`event == "msg"` 且 `data.type == 4`
   - 提取：`host`、`created_at`、`title`，并从 `title`（正则 `呼叫(.+)$`）提取 `role`（如 `服务员`、`网管`）。
2. 转发收发（日志中会紧随出现 `recv message:` / `send message:` 中 `data.cmd == "user_call"`）：
   - 默认忽略重复的 `recv/send user_call` 转发日志，仅以自带精确云端 Unix 时间戳 `created_at` 的 `event == "msg"`（`data.type == 4`）为权威来源（兼容旧日志时可传 `includeForwardedUserCall = true`），并叠加 `host + "|" + role` 60 秒滑动窗口去重，彻底避免重复弹窗与时区偏差。

#### B. 客户机订单创建事件
`HH:mm:ss [Info] transfer netbar msg task deliver to app[1001] message:{"api_ver":"5.0.11","event":"order_created","data":{"total_num":1,"orders":[{...}]}}.`

| 熊猫日志字段 | 映射到 `OrderRecord` |
| --- | --- |
| `orders[i].sn` | `OrderSn`（按 `sn` 全局去重） |
| `orders[i].device_id` | `ComputerName` |
| `orders[i].sale_channel` | `SaleChannel` |
| `orders[i].user_remark` / `seller_remark` | `Remark` |
| `orders[i].create_time` | `CreatedAt` |
| `orders[i].goods[]` | `Items`（`goods_id`/`id`、`name`、`category_name`、`amount`、`price` 分；总价由明细累加） |

### 5.3 商品过滤与多商户路由

在客户端 `config.json` 中通过 `MerchantRoutes` 配置多个合作商户路由规则：
- 若命中 `ExcludeKeywords`（如网吧自营关键词），直接跳过；
- 若命中 `MatchCategories`（分类名）或 `MatchKeywords`（菜品名关键字），则提取命中子集，封装为发往该 `TargetStoreId` 的合作订单；
- 未命中任何商户规则的订单（网吧内部茶水/零食/免费服务）自动屏蔽。
- 若需在联调时放行全部订单，可将 `ForwardAllWhenNoRuleMatch` 设为 `true` 并配置默认 `DefaultTargetStoreId`。

---

## HTTP 推单与前台接口（免 WebSocket 接入）

所有 `/api/frontdesk/*` 接口仅接受 `authToken`（前台密钥）或 `adminToken`（总控密钥），通过请求头 `X-Auth-Token` 或查询参数 `?token=` 传递（严禁使用商户专属密钥调用）。

### 1. 查询合作商户列表：`GET /api/frontdesk/merchants`
返回已脱敏的合作商户列表（不含 `MerchantToken`），供 `/desk` 网页点单台或外部系统动态渲染：
```json
{
  "ok": true,
  "brand_name": "跨店点单",
  "default_source_store_id": "store_front_01",
  "merchants": [
    {
      "target_store_id": "merchant_demo",
      "merchant_name": "示例商户",
      "match_keywords": ["招牌鸡排饭", "黄金薯条"],
      "default_prep_minutes": 15,
      "short_prep_minutes": 10
    }
  ]
}
```

### 2. 前台 HTTP 推单：`POST /api/frontdesk/order`
将订单直接写入云端账本并实时推送给在线的目标合作商户终端。`items[]` 支持 `unit_price_fen`（整数分）或 `unit_price_yuan`（元）；未传 `order_sn` 时自动生成 `WEB<北京时间戳><4位随机数>`。
```json
{
  "source_store_id": "store_front_01",
  "target_store_id": "merchant_demo",
  "computer_name": "A08",
  "items": [
    { "name": "招牌鸡排饭 [微辣]", "amount": 1, "unit_price_yuan": 22.00 }
  ],
  "remark": "少辣"
}
```
响应：
```json
{
  "ok": true,
  "order_sn": "WEB202612300230001234",
  "status": "Pending",
  "delivered_count": 1,
  "message": "已路由至目标商户",
  "order": { "...": "..." }
}
```

---

## 「已出餐通知（前台自提）」WebSocket 协议：`order_ready`

仅在商户端与前台端**同时开启**「已出餐通知」开关时用于前台自提提醒。该事件仅写入 `ready_at` 时间戳，**不会修改**订单 `status`（保持 `Accepted`），对月度对账与 `.xlsx` 计算零干扰。

```json
{
  "msg_id": "a1b2c3d4e5f6",
  "type": "order_ready",
  "store_id": "merchant_demo",
  "source_store_id": "store_front_01",
  "target_store_id": "merchant_demo",
  "role": "merchant",
  "timestamp": 1798560000,
  "payload": {
    "order_sn": "ORD20261230001",
    "source_store_id": "store_front_01",
    "target_store_id": "merchant_demo",
    "merchant_name": "示例商户",
    "computer_name": "A08",
    "ready_at": 1798560000,
    "operator": "merchant_demo"
  }
}
```

---

## 「前台强制取消 / 退单」协议：`order_cancel` / `order_cancelled`

解决前台收银系统日志无法反向同步退单/错单的痛点。仅 `frontdesk` 角色可发起（支持取消 `Pending` 或 `Accepted` 订单，拒绝取消 `Rejected` 订单）：

### 1. WebSocket 取消指令：`order_cancel`（前台 → 服务端）
```json
{
  "msg_id": "f1e2d3c4b5a6",
  "type": "order_cancel",
  "store_id": "store_front_01",
  "source_store_id": "store_front_01",
  "target_store_id": "merchant_demo",
  "role": "frontdesk",
  "timestamp": 1798560100,
  "payload": {
    "order_sn": "ORD20261230001",
    "cancel_reason": "顾客点错了 / 选错菜",
    "operator": "store_front_01"
  }
}
```

### 2. HTTP 取消接口：`POST /api/frontdesk/cancel`
```json
{
  "source_store_id": "store_front_01",
  "order_sn": "ORD20261230001",
  "cancel_reason": "顾客点错了 / 选错菜"
}
```

### 3. 广播通知：`order_cancelled`（服务端 → 商户与来源前台）
- 将订单置为 `Cancelled` 终态，记录 `was_accepted`（原状态是否为已接单）、`cancel_reason`、`cancelled_at`。
- 商户端收到后立即顶部红条强告警（若 `was_accepted === true` 则提示“立即停止制作”）并播放警示音。
- 月度对账统计与 `.xlsx` / `.csv` 导出自动剔除 `Cancelled` 订单，不计入成交额与抽成。

---

## 可选 Webhook 掉线 / 未送达告警

在服务端 `config.json` 中设置 `alertWebhookUrl`（或环境变量 `RELAY_ALERT_WEBHOOK_URL`），留空则不启用。支持飞书、企业微信、钉钉机器人（自动识别 URL 格式，零外部依赖，5 秒超时，同告警键 60 秒节流）。触发时机：
- 合作商户所有连接断开（离线告警）
- 新订单转发时目标商户在线数为 `0`（未送达告警）
- 已接单订单被前台取消但商户离线未送达（紧急停单告警）

---

## 财务安全、抽成快照与可靠投递保证

1. **抽成率与商户名订单时点快照**：新订单首次入库时自动冻结 `merchant_name_snapshot`、`commission_type_snapshot`、`commission_rate_snapshot`、`commission_per_order_yuan_snapshot` 与 `commission_snapshot_at`。后续修改规则抽成或删除商户，绝不追溯改写历史账单或使其归零；若同月内前后费率不同，汇总标签自动显示为 `分时点阶梯(...)`。
2. **金额与下单时间服务端强校验**：服务端强制按菜品明细重算 `total_amount_fen`（拒绝空明细订单），新单首次入库一律以服务端北京时间覆盖 `created_at`（客户端原值仅作审计记录），防止伪造金额或跨月回填。
3. **写操作 ACK + `msg_id` 幂等 + `fsync` 落盘**：所有写操作（`order_new`、`order_status_update`、`order_cancel`、`order_ready`、`call_alert`）均先经 `fsync` 刷盘后回发对应 `*_ack`（携带 `ref_msg_id`）；客户端离线队列必须收到匹配 ACK 才出队，服务端对同 `msg_id` 幂等去重并重发缓存 ACK。
4. **合单母单关联**：一笔原始订单命中 ≥ 2 家合作商户时，子单携带 `parent_order_sn`、`split_index`、`split_total`；前台在其中一家拒单时自动弹出「仅退差价 + 同单其他商户状态」防呆提醒。

---

## 每日对账推送与飞书长连接机器人接口

全部接口要求携带 `X-Auth-Token: <adminToken>` 管理密钥鉴权（未授权返回 `401`）；密钥字段保存后均脱敏返回布尔标记（`has_feishu_secret`、`has_wxpusher_token`），留空提交不覆盖原值：

- `GET /api/admin/daily-report/config`：读取推送调度配置、脱敏凭证状态及最近 20 条推送记录。
- `POST /api/admin/daily-report/config`：更新开关、推送时间（北京时间 `HH:mm`，默认 `00:00`）、无单跳过开关、外链基地址及飞书/WxPusher 配置。
- `POST /api/admin/daily-report/test`：触发测试或补发日报（支持 `only_boss`、`store_id`、`date`、`is_test`）。
- `POST /api/admin/daily-report/query`（仅限本机 loopback 调用）：供 `server/feishu_bot.py` 查询 `today / yesterday / month / last_month` 对账快报（强制校验 `open_id === feishu_boss_open_id`）。
- `POST /api/admin/feishu/bind-boss`（仅限本机 loopback 调用）：绑定老板飞书 `open_id`（仅允许首次绑定或本人重绑，防他人抢绑）。

合作商户规则新增字段 `DailyPushType`（`""` / `"pushplus"` / `"wxpusher"` / `"webhook"`）与 `DailyPushTarget`；服务端在向 `frontdesk` 下发 `config_sync` 时自动剔除 `DailyPushTarget`，防止泄露商户推送凭证。

---

## AI 菜单解析助手、菜品上下架与商户暂停接单

### 1. AI 大模型配置与助手接口（仅 `adminToken` 可调用）
- `GET /api/admin/ai/config`：获取厂商预设、当前模型与脱敏后的 API Key 掩码（绝不返回明文）。
- `POST /api/admin/ai/config`：保存 `provider`、`base_url`、`model`、`vision_model` 与 `api_key`（留空保留原值，`clear_api_key: true` 清空），原子落盘至 `data/ai_config.json`（权限 `600`）。
- `POST /api/admin/ai/test`：向 `/chat/completions` 发送极短探针并返回耗时或中文错误原因。
- `POST /api/admin/ai/assist`（最大请求体 `8MB`）：接收 `{ mode, target_store_id, message, images, history }`（最多 3 张压缩 base64 菜单图片），返回结构化新建/增量更新草案、`diff` 与跨商户关键词冲突预警；增量更新严格保留原 `MatchCategoryIds`、`MerchantToken`、`DailyPushType`、`DailyPushTarget`。

### 2. 菜品上下架 / 沽清（`DisabledItems`）
- 规则新增 `DisabledItems` 数组，优先级高于分类 ID 与关键词规则。
- 客户端（`OrderingModule.MatchesRule`）、网页手工点单台（`/desk`）与服务端（WS `order_new` 与 HTTP `POST /api/frontdesk/order`）三层同时拦截；全下架单拒推不入账（HTTP `400 ITEMS_DISABLED` / WS `order_ack.blocked: true`），部分下架单自动剔除并重算金额转发。

### 3. 合作商户定时 / 永久暂停拒绝接单
- 规则新增 `PauseAcceptMode`（`""` / `"timed"` / `"manual"`）、`PauseAcceptUntil`（Unix 秒）与 `PauseAcceptReason`。
- HTTP 接口：`POST /api/merchant/pause?store_id=<id>`（允许该商户专属密钥或老板 `adminToken`，严禁跨店越权）。
- WebSocket 消息：商户端发送 `merchant_pause_update`，服务端回发 `merchant_pause_ack` 并通过 `merchant_profile_sync`（含 `pause_state`）与 `config_sync` 广播给在线同店商户与前台。
- 定时暂停到期后由服务端每 10 秒自动恢复并广播；暂停期间新单不推商户、不计成交额（HTTP 返回 `400 MERCHANT_PAUSED`；WS 自动落盘为 `Rejected` 终态并向来源前台回传 `order_status_update`）。

### 4. 严格三级密钥隔离与防跨店伪造（`v1.0.2` 加固）
- 启用独立 `adminToken` 的正式模式下，未在 `rules.json` 注册的 `store_id` 或未分配专属 `MerchantToken` 的商户，一律拒绝使用前台 `authToken` 访问商户 HTTP API（`/api/merchant/orders*`、`/api/merchant/pause`、POST 导出）或建立 `role=merchant` WebSocket 连接（返回 `401` / `auth_error`）。
- 启用独立 `adminToken` 时，禁止使用前台 `authToken` 以 `role=viewer` 订阅任何已注册合作商户的 `store_id`，防止旁路窃听商户订单。
- `call_alert` 呼叫事件严格限定仅 `role=frontdesk` 可发送，且服务端强制锁定 `store_id = session.storeId`，仅转发给同门店 `frontdesk` / `viewer`，绝不转发给任何 `merchant` 连接。

---

## 内控风控、标准价格库、退款核销、结清登记与扫码预点单

- **反代安全限流与本机桥接保护**：`trustProxy` 默认 `'loopback'`，鉴权失败限流按 `ip|scope`（`admin` / `frontdesk` / `merchant:<id>`）独立隔离，避免反代下全员 `429` 误封；本机飞书机器人桥接接口校验 `data/.loopback_secret`（`x-loopback-secret`）或无代理转发头的直连 loopback。
- **标准菜品价格库（`MenuItems`）与供货底价差额结算（`cost_price`）**：规则支持 `MenuItems: [{ name, price_fen, cost_fen }]`、`AllowedSourceStores: []`（前台门店绑定）与 `RealtimePushMode`（`offline` / `always` / `off`）；下发前台与公开菜单自动剔除 `cost_fen`；新单冻结 `cost_price_fen_snapshot`。
- **已接单取消时间窗风控**：商户接单超过 `frontdeskCancelAcceptedWindowSec`（默认 300 秒）后，普通前台取消返回 `403 CANCEL_WINDOW_EXPIRED`；老板后台可调用 `POST /api/admin/orders/cancel` 冲正取消。
- **退款核销闭环**：支持 `POST /api/frontdesk/refund-confirm` 与 WS `order_refund_confirm` / `order_refund_confirmed` / `order_refund_ack`。
- **月度结清登记**：`GET /api/admin/settlements?month=YYYY-MM` 与 `POST /api/admin/settlements`（持久化至 `data/settlements.json`），对账响应中按单月自动挂载 `settled_record`。
- **顾客扫码菜单与预点单**：`/menu?store=<id>&seat=<桌号>`、`GET /api/public/menu`、`POST /api/public/preorder`（服务端按 `MenuItems` 零售价核定金额）、`GET /api/public/order-status?sn=...`；前台通过 `GET /api/frontdesk/preorders`、`POST /api/frontdesk/preorders/confirm`、`POST /api/frontdesk/preorders/dismiss` 审核放行。
- **内置合成提示音**：`/audio/<name>.wav` 优先返回 `server/public/audio/` 自定义文件，缺失时由 `server/wav_synth.js` 实时返回预合成标准 PCM WAV。
