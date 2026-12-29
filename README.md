# CrossStoreRelay — 跨店轻量级点单中转与月度对账系统

一套**零外部依赖、零侵入部署**的跨店订单协同中转系统，用于打通**网吧 / 台球厅 / 棋牌室 / 电竞酒店前台**与**周边合作餐饮商户**。

> - 服务端：**Node.js 零外部 npm 依赖**（手写完整 RFC 6455 WebSocket 协议 + 原生 OpenXML 多工作表 `.xlsx` 报表引擎）
> - 桌面端：**C# / .NET Framework 4.7.2 零 NuGet 依赖**，编译为 32 位 x86 绿色单文件，原生兼容 **Windows 7 SP1 ~ Windows 11**
> - 网页端：开箱即用 **老板总控后台 (`/admin`)** + **合作商户接单与对账控制台 (`/merchant`)**

---

## 核心特性

- **零侵入多源采集**：支持 `9100` 虚拟打印机原始小票流监听（自带「查看 9100 原始小票」调试预览与一键测试）、只读本地明文日志监听（内置跨零点尾单保护与半行 JSON 防截断）、**HTTP 推单接口（`POST /api/frontdesk/order`）**，以及**免收银系统的网页手工点单台（`/desk`）**。
- **多商户隔离与动态路由**：通过 `store_id` 精确隔离，老板总控台修改菜品关键词/分类 ID/出餐时长后通过 `config_sync` 实时下发至在线前台。
- **三级密钥隔离与防暴破限流**：总控管理密钥（`adminToken`）、前台密钥（`authToken`）与每家合作商户专属密钥（`MerchantToken`）彻底隔离；同 IP 5 分钟内连错 10 次自动锁定 5 分钟（HTTP `429` / WS 拒连）。
- **严谨状态机与极端容灾**：`Pending → Accepted / Rejected` 终态防误操作锁、断网本地 `offline_queue.jsonl` 持久化顺序补发、商户离线即时前台告警、双端本地订单归档（不影响云端对账）。
- **语音播报 + 热敏静默打印 + 自动接单**：
  - 本地 FIFO 音频队列，内置代码合成提示音（可随时用自定义 `.wav` 覆盖）。
  - 兼容 58mm / 80mm 热敏小票机静默直出，口味加星号独立换行。
  - 支持延迟秒数与跨零点营业时段自动接单。
- **月度双模式抽成与原生 `.xlsx` 导出**：
  - 支持**按百分比 (%)** 和**按每单固定金额 (元/单)** 两种抽成，全程整数「分」运算防精度误差。
  - 仅老板总控台可调整抽成标准，商户端只读查看且服务端强制忽略外部篡改参数。
  - 一键导出标准 OpenXML 三工作表 `.xlsx`（无格式警告弹窗）：`月度结算单`（A4 纵向一页签字版）、`菜品销量汇总`、`订单明细`（冻结首行、动态行高、纯文本长单号、状态标色）。
- **全栈北京时间（UTC+8）**：前后端时间戳、按月筛选、自动接单营业时段与日志滚动全部脱离本机时区。

---

## 目录结构

```text
CrossStoreRelay/
├── Dockerfile                      # 轻量 Node 20 Alpine 容器镜像
├── docker-compose.yml              # 一键容器化启动（自动持久化 data/）
├── server/
│   ├── config.example.json         # 服务端配置模板（首次无配置启动会自动生成随机密钥）
│   ├── package.json                # 零外部依赖包描述（Node.js >= 14）
│   ├── server.js                   # 原生 RFC 6455 WS + HTTP 推单/对账 API + 防暴破限流
│   ├── xlsx_export.js              # 零依赖原生 OpenXML 多 Sheet .xlsx 生成器
│   └── public/
│       ├── admin.html              # 老板总控后台（总览 / 规则 / 月度抽成对账）
│       ├── desk.html               # 网页前台手工点单台（免收银系统开箱即用）
│       └── merchant.html           # 合作商户接单、打印与只读对账控制台
├── client/
│   ├── CrossStoreRelay.sln
│   ├── build.ps1                   # 一键编译两套 x86 绿色包（系统自带 csc.exe）
│   ├── generate_icons.ps1          # 生成前台/商户两套高清多尺寸 ICO 图标
│   ├── watchdog.bat                # 崩溃 5 秒自动拉起守护脚本
│   └── CrossStoreRelay.Client/
│       ├── config.example.json     # 客户端配置模板
│       ├── Core/                   # WS 客户端、离线队列、音频队列、热敏打印、日志清理
│       ├── DataSources/            # 9100 虚拟打印机监听、非独占日志监听（防丢单）
│       ├── Models/                 # 配置、订单与协议模型
│       ├── Modules/                # 点单状态机、拆单路由、自动接单、归档
│       └── UI/                     # 分层透明悬浮胶囊、三色看板、系统设置、托盘
├── deploy/
│   ├── install-systemd.sh          # Ubuntu/Debian 一键部署 systemd + 定时备份
│   └── backup_data.sh              # 每日自动打包备份 data/ 并清理 30 天前归档
├── docs/
│   └── protocol.md                 # WebSocket JSON 通信协议规范
├── LICENSE                         # MIT License
└── README.md
```

---

## 5 分钟快速启动

### 1. 本地零配置极速体验（无需改 JSON）

```bash
cd server
node server.js
```

首次启动会自动在 `server/data/config.json` 生成随机的 `adminToken` 与 `authToken` 并打印在终端中。打开以下 3 个页面即可在 1 分钟内跑通完整闭环：
- 老板总控后台：`http://127.0.0.1:8080/admin`（使用 `adminToken` 登录，管理商户规则与月度抽成对账）
- 前台手工点单台（免收银系统）：`http://127.0.0.1:8080/desk`（使用 `authToken` 登录录单）
- 合作商户控制台：`http://127.0.0.1:8080/merchant?store_id=merchant_demo`（使用总控台分配的商户专属密钥接单、打印、对账）
- 健康检查：`http://127.0.0.1:8080/health`

### 2. Docker Compose 一键部署（推荐）

```bash
docker compose up -d
# 查看首次自动生成的随机密钥
docker compose logs cross-store-relay
```

数据与配置自动持久化在 `./server/data/`。也可在 `docker-compose.yml` 中按需设置 `RELAY_BRAND_NAME`、`RELAY_ADMIN_TOKEN`、`RELAY_TOKEN`。

### 3. Linux 原生 systemd 一键部署（含每日备份）

```bash
sudo bash deploy/install-systemd.sh
```

脚本会自动：
- 拷贝代码到 `/opt/cross_store_relay/`
- 首次运行自动生成随机 `adminToken` 和 `authToken`
- 注册并启动 `systemd` 服务（开机自启、内存上限 256M）
- 配置 `/etc/cron.d/cross-store-relay-backup`（每日 04:05 自动备份 `orders.jsonl` 与 `rules.json`，保留 30 天）

### 3. 编译 Windows 桌面绿色包（兼容 Win7 SP1 32 位 ~ Win11）

在 Windows 上直接运行（无需安装 Visual Studio）：

```powershell
powershell -ExecutionPolicy Bypass -File client\build.ps1
```

脚本会基于 `config.example.json` 生成两套独立 32 位 `x86` 绿色包：
- `client\dist_frontdesk\`（前台端）
- `client\dist_merchant\`（合作商户端）

解压拷到对应收银机，点击看板 **【系统设置】** 填入服务器地址、密钥和日志目录（或打印机）即可使用。

---

## 四种通用订单接入方式

| 场景 | 接入方式 | 说明 |
| :--- | :--- | :--- |
| **没有收银系统（台球厅 / 棋牌室 / 小店）** | **网页前台手工点单台 (`/desk`)** | 打开浏览器录单发送，零安装零改造 |
| **有自研系统 / 小程序 / 自动化脚本** | **HTTP 推单 API (`POST /api/frontdesk/order`)** | 一条标准 JSON 请求直接入库转发并纳入月度对账 |
| **有商用收银软件（通用首选）** | **9100 虚拟打印机拦截** | Windows 新增 `Generic / Text Only` 虚拟打印机指向 `127.0.0.1:9100` Raw；可在客户端【系统设置】点 **「查看 9100 原始小票」** 实时查看原文并一键发送测试小票 |
| **有明文订单日志的收银软件** | **只读本地日志监听** | 实现 `IOrderDataSource` 即可扩展任意日志格式（复用内置跨零点/半行防丢单引擎 `LogTailWatcher`） |

### HTTP 推单接口示例

```bash
curl -X POST http://127.0.0.1:8080/api/frontdesk/order \
  -H "Content-Type: application/json" \
  -H "X-Auth-Token: <authToken>" \
  -d '{
    "source_store_id": "store_front_01",
    "target_store_id": "merchant_demo",
    "computer_name": "A08",
    "items": [
      { "name": "招牌鸡排饭 [微辣]", "amount": 1, "unit_price_yuan": 22.00 },
      { "name": "黄金薯条", "amount": 2, "unit_price_yuan": 8.00 }
    ],
    "remark": "少辣"
  }'
```

## 自定义语音提示音

开源仓库不包含任何第三方人声录音。客户端首次启动时会自动在 `audio\` 目录生成纯本地合成提示音，你也可以用自己的录音同名覆盖：
- `new_order.wav`（商户来单）
- `merchant_accepted.wav`（商户接单确认）
- `merchant_rejected.wav`（商户拒单确认）
- `accepted.wav` / `rejected.wav`（前台状态提示）

---

## 安全与免责声明

- **请勿在生产环境使用默认占位密钥**；请将 `config.json` 与备份文件严格保密。
- 如需公网长期运行，建议配合已备案域名与 Nginx/Caddy 启用 `HTTPS / WSS`（TLS 1.2+）。
- 本项目仅通过**只读监听本地明文日志或标准 TCP 打印流**实现跨店订单协同，**不修改、不逆向、不注入任何商业收银软件**。
- 采用 [MIT License](LICENSE) 开源。
