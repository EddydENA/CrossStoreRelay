# CrossStoreRelay — 跨店轻量级点单中转与月度对账系统

一套**零外部依赖、零侵入部署**的跨店异业合作点单中转与月度对账系统，帮助所有**有稳定停留客流的线下场所**无缝对接周边合作商户，**不经第三方外卖大平台、免高额抽佣、按月精准抽成结算**。

> - **在线全栈演示（免部署、真实落库，五端独立入口）**：**[https://cross-store-relay.ai.studio/](https://cross-store-relay.ai.studio/)**（托管于 Google AI Studio，附带 `docs/` 纯前端离线沙盒）
> - 服务端：**Node.js 零外部 npm 依赖**（手写完整 RFC 6455 WebSocket 协议 + 原生 OpenXML 多工作表 `.xlsx` 报表引擎）
> - 桌面端：**C# / .NET Framework 4.7.2 零 NuGet 依赖**，编译为 32 位 x86 绿色单文件，原生兼容 **Windows 7 SP1 ~ Windows 11**
> - 网页端：开箱即用 **老板总控后台 (`/admin`)** + **前台手工点单台 (`/desk`)** + **合作商户接单与对账控制台 (`/merchant`)** + **顾客扫码菜单 (`/menu`)**

---

## 在线交互演示

### 1. 在线全栈演示（推荐 · Google AI Studio 真实数据库版）

无需部署服务器，直接打开 **[https://cross-store-relay.ai.studio/](https://cross-store-relay.ai.studio/)** 即可体验完整五端闭环（基于 Cloud Run + Cloud Firestore 真实持久化存储，刷新页面数据不丢失；若长时间无人访问，首次打开可能需要数秒冷启动）：

- **演示总览入口**：`https://cross-store-relay.ai.studio/`
- **顾客扫码点单（`/menu`）**：`https://cross-store-relay.ai.studio/menu`
- **前台点单与放行（`/desk`）**：`https://cross-store-relay.ai.studio/desk`
- **员工送餐看板（`/staff`）**：`https://cross-store-relay.ai.studio/staff`
- **合作商户接单与对账（`/merchant`）**：`https://cross-store-relay.ai.studio/merchant`
- **老板总控后台（`/admin`）**：`https://cross-store-relay.ai.studio/admin`

### 2. 备用：一屏四端纯前端沙盒（`docs/index.html`）

本仓库同时在 `docs/` 目录内置了一套零外部依赖的纯前端一屏四端沙盒（支持多标签页 `BroadcastChannel` 联动、语音播报、小票预览、三模式抽成重算与导出 CSV 对账单，数据存于浏览器本地，可随时「重置数据」）：
- 本地克隆后可直接浏览器打开 `docs/index.html` 离线体验；
- 也可在仓库 `Settings → Pages → Build and deployment` 将 `Source` 选为 `Deploy from a branch`（分支 `main`、目录 `/docs`）启用 GitHub Pages 访问：`https://eddydena.github.io/CrossStoreRelay/`。

---

## 典型适用场景

只要是“**自己有客流、不想自建厨房/水吧，希望帮顾客代点周边好店并按月抽成**”的场所，都可以直接拿去用：

- **宾馆 / 快捷酒店 / 电竞酒店 / 民宿前台**：住客客房点餐、夜宵、咖啡奶茶、便利店代购
- **网吧 / 网咖 / 电竞馆**：机位点餐、餐饮联营、自动拆单分流
- **台球厅 / 棋牌室 / 茶楼 / KTV / 剧本杀 / 足浴馆**：包间茶饮、烧烤简餐协同出餐
- **商业街人流密集商铺 / 共享办公前台**：与周边 500 米餐饮、烘焙、鲜花、水果店异业导流

---

## 界面预览

以下截图均来自内置脱敏演示数据（纯虚构门店与示例单据）：

### 老板总控后台（`/admin`）：月度对账与双模式抽成结算
![老板总控后台月度对账与抽成结算](docs/screenshots/admin-settlement.png)

### 网页前台手工点单台（`/desk`）：免收银系统录单、快捷菜品与强制取消订单
![前台手工点单台与实时订单状态](docs/screenshots/desk-ordering.png)

### 合作商户控制台（`/merchant`）：配送徽标、已出餐通知与下拉拒单菜单
![合作商户控制台与下拉拒单菜单](docs/screenshots/merchant-console.png)

### 原生 OpenXML 三工作表 `.xlsx` 月度结算单导出效果
![原生 xlsx 月度结算单排版预览](docs/screenshots/xlsx-settlement.png)

---

## 核心特性

- **零侵入多源采集**：支持 `9100` 虚拟打印机原始小票流监听（内置 ESC/POS 控制码自动清洗、支持查看原始小票与一键测试）、只读本地明文日志监听（内置跨零点尾单保护与半行 JSON 防截断）、**HTTP 推单接口**（`POST /api/frontdesk/order`），以及**免收银系统的网页手工点单台**（`/desk`）。
- **多商户隔离与动态路由**：通过 `store_id` 精确隔离，老板总控台修改菜品关键词/分类 ID/出餐时长后通过 `config_sync` 实时下发至在线前台。
- **三级密钥隔离与防暴破限流**：总控管理密钥（`adminToken`）、前台密钥（`authToken`）与每家合作商户专属密钥（`MerchantToken`）彻底隔离；同 IP 5 分钟内连错 10 次自动锁定 5 分钟（HTTP `429` / WS 拒连）。
- **严谨状态机、退单闭环与极端容灾**：`Pending → Accepted / Rejected / Cancelled` 终态防误操作锁；支持前台强制取消待接单或已接单订单（强推商户弹窗提示停止制作，并自动从月度账目剔除）；商户端支持多原因下拉拒单菜单 + 自定义原因；断网本地 `offline_queue.jsonl` 持久化顺序补发；商户离线即时前台告警与可选 Webhook 告警（兼容飞书、企业微信、钉钉，60 秒节流）；双端本地订单归档（不影响云端对账）。
- **语音播报 + 热敏静默打印 + 自动接单**：
  - 本地 FIFO 音频队列与服务端零依赖预合成 WAV 提示音（`server/wav_synth.js`，网页端开箱有声，支持用自定义 `.wav` 覆盖）。
  - 网页商户端内置 `SpeechSynthesis` 中文语音播报、屏幕常亮防锁屏（Wake Lock）以及接单/拒单/出餐 ACK 确认闭环（杜绝弱网假接单）。
  - 兼容 58mm / 80mm 热敏小票机静默直出，动态测算小票总高度防聚会大单裁切，口味加星号独立换行。
  - 支持延迟秒数与跨零点营业时段自动接单。
- **月度三模式抽成、结清封账与原生 `.xlsx` 导出**：
  - 支持 **按百分比 (%)**、**按每单固定金额 (元/单)** 与 **按供货底价差额** 三种结算模式，全程整数「分」运算防精度误差。
  - 仅老板总控台可调整抽成标准并标记月度账单「已结清 / 撤销」，商户端只读查看且服务端强制忽略外部篡改参数。
  - 一键导出标准 OpenXML 三工作表 `.xlsx`（无格式警告弹窗）：`月度结算单`（A4 纵向一页签字版）、`菜品销量汇总`、`订单明细`（冻结首行、动态行高、纯文本长单号、状态标色）。
- **全栈北京时间（UTC+8）与高可靠运维**：前后端时间戳、按月筛选、自动接单营业时段与日志滚动全部脱离本机时区；`orders.jsonl` 支持流式回放、自动日志压缩（Compaction）与超量按月归档；反向代理真实 IP 安全提取与分作用域限流，杜绝全员 `429` 误封雪崩。
- **每日对账自动推送、实时新单提醒与飞书查账机器人**：支持老板飞书企业自建应用（官方长连接 `lark.ws.Client`，免公网 HTTPS 域名，自动回退读取 `data/config.json` 与 `.loopback_secret` 校验）每日定时私聊推送日报，并支持手机飞书发送 `绑定 / 今日 / 昨日 / 本月 / 上月` 实时查账；合作商户侧 PushPlus / WxPusher / 群机器人 Webhook 不仅发送日报，还支持 **来新单与紧急停单实时推送**（防手机锁屏漏单）。
- **标准菜品价格库、顾客扫码桌贴菜单（`/menu`）与内控闭环**：商户可维护带零售价/供货底价的标准菜单（`/desk` 自动带价、`/menu` 扫码提交预点单后由前台收款一键放行并实时追踪进度）；支持多前台门店可见范围绑定（`AllowedSourceStores`）；内置「商户接单超 5 分钟禁止前台单方取消（需老板后台冲正）」防舞弊锁与「拒单/取消待前台退款核销」闭环。
- **AI 大模型建店与增量加菜助手（自带 API Key）**：老板总控台内置 OpenAI 兼容接口设置（预设 DeepSeek、通义千问、智谱 GLM、硅基流动、Kimi、OpenAI、Ollama 本地与自定义），直接丢入菜单文本、`.txt/.csv/.md` 文件或菜单照片（视觉模型），自动提取菜品关键词、排除冲突泛词、检测跨商户重名冲突，并以差异卡片二次确认后一键下发。
- **总控台菜品上下架 / 沽清控制**：一键下架缺货菜品（支持手动输入新品），前台客户端、网页点单台与服务端中转三层同时拦截，优先级高于分类 ID 与关键词规则，绝不误推或入账。
- **合作商户定时 / 永久暂停拒绝接单**：用餐高峰期繁忙时，商户可在网页端或桌面端一键设置按分钟/小时定时暂停（到期自动恢复），或完全拒绝接单直至手动恢复；暂停期间新订单由服务端自动拒单并即时通知前台退款，不响铃打扰商户也不计入结算成交额。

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
│   ├── ai_assistant.js             # 零依赖 AI 大模型菜单解析与冲突预警助手（OpenAI 兼容）
│   ├── daily_report.js             # 每日对账自动推送引擎（飞书自建应用/Webhook/PushPlus/WxPusher）
│   ├── feishu_bot.py               # 可选飞书长连接查账机器人桥接脚本（免 HTTPS 域名）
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
│   ├── .nojekyll                   # GitHub Pages 静态托管标记
│   ├── index.html                  # 在线交互演示入口（一屏四端实时联动沙盒）
│   ├── demo.css                    # 演示站样式表（零外部依赖）
│   ├── demo-engine.js              # 纯前端沙盒状态机与三模式结算引擎
│   └── protocol.md                 # WebSocket JSON 通信协议规范
├── LICENSE                         # MIT License
└── README.md
```

---

## 5 分钟快速启动

> [!TIP]
> **云服务器选型推荐（无 NAS / 懒得折腾内网穿透首选）**
>
> 如果店里没有现成 NAS，推荐直接选购**阿里云 99 元/年 ECS 云服务器**（经济型 e 实例：2 核 2G、3M 固定带宽、续费同价，官方长期活动，可在阿里云官网「99 计划」页面找到）：
> - **自带固定公网 IPv4**：无需折腾 DDNS、公网 IPv6 或内网穿透，老旧 Win7 收银机与异店商户都能稳定直连。
> - **性能绰绰有余**：本套中转服务端零外部依赖、常驻内存极低，2 核 2G 不仅能 24 小时稳跑中转服务与全端 Web 后台，还富余足够资源同时部署飞书对账机器人或其他门店小工具。
> - **5 分钟上线**：买完选择 Ubuntu / Debian 系统，在阿里云安全组放行 `8080`（或反向代理后的 `80`/`443`）端口，然后按下方「Docker Compose」或「Linux 原生 systemd」任一方式启动即可。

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

### 3. NAS（群晖 / 飞牛 / 威联通）Docker + 反向代理零成本部署

家里或店里已有 NAS 时，可以直接省下云服务器费用，数据完全留在本地硬盘：
1. 在 NAS 上运行 `docker compose up -d` 启动服务端。
2. 在反向代理（群晖自带反代 / Lucky / Nginx Proxy Manager / 1Panel）中指向容器 `8080` 端口，并务必开启 **WebSocket 透传**（转发 `Upgrade` 与 `Connection: upgrade` 请求头）。
3. **无公网 IPv4 方案**：
   - 有公网 IPv6：使用 Lucky + DDNS + 反向代理即可免备案直连。
   - 完全无公网 IP：在 NAS 与各门店设备安装 Tailscale / ZeroTier 虚拟局域网，直接用内网 IP 互联。
4. 若合作商户使用老旧无补丁 Win7 桌面端，建议保留一条带密钥的 `ws://` 连接通道，避免旧系统 TLS 握手失败。

### 4. Linux 原生 systemd 一键部署（含每日备份）

```bash
sudo bash deploy/install-systemd.sh
```

脚本会自动：
- 拷贝代码到 `/opt/cross_store_relay/`
- 首次运行自动生成随机 `adminToken` 和 `authToken`
- 注册并启动 `systemd` 服务（开机自启、内存上限 256M）
- 配置 `/etc/cron.d/cross-store-relay-backup`（每日 04:05 自动备份 `orders.jsonl` 与 `rules.json`，保留 30 天）

### 5. 获取 Windows 桌面绿色包（兼容 Win7 SP1 32 位 ~ Win11）

**方式一（推荐，免编译）**：直接前往 [GitHub Releases](../../releases) 下载最新预编译绿色压缩包：
- `CrossStoreRelay-Frontdesk-win-x86.zip`（前台端）
- `CrossStoreRelay-Merchant-win-x86.zip`（合作商户端）

**方式二（自行从源码编译，无需 Visual Studio）**：

```powershell
powershell -ExecutionPolicy Bypass -File client\build.ps1
```

脚本会基于 `config.example.json` 生成两套独立 32 位 `x86` 绿色包：
- `client\dist_frontdesk\`（前台端）
- `client\dist_merchant\`（合作商户端）

解压拷到对应收银机，点击看板【**系统设置**】填入服务器地址、密钥和日志目录（或打印机）即可使用。

---

## 四种通用订单接入方式

| 场景 | 接入方式 | 说明 |
| :--- | :--- | :--- |
| **没有收银系统（台球厅 / 棋牌室 / 小店）** | **网页前台手工点单台 (`/desk`)** | 打开浏览器录单发送，零安装零改造 |
| **有自研系统 / 小程序 / 自动化脚本** | **HTTP 推单 API (`POST /api/frontdesk/order`)** | 一条标准 JSON 请求直接入库转发并纳入月度对账 |
| **有商用收银软件（通用首选）** | **9100 虚拟打印机拦截** | Windows 新增 `Generic / Text Only` 虚拟打印机指向 `127.0.0.1:9100` Raw；可在客户端【系统设置】点「**查看 9100 原始小票**」实时查看原文并一键发送测试小票 |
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

---

## 新增合作商户配置指南（免改代码、即时生效）

在老板总控后台 **`/admin` → 「合作商户与菜品规则」→ 「+ 新增合作商户」** 中填写即可，保存后通过 `config_sync` **实时下发至所有在线前台**，无需重启任何程序。

### 情况 A：没有收银系统（使用 `/desk` 网页手工点单台）
最简单，只需要填以下几项：
- **商户 `store_id`**：英文代号（如 `coffee_01`，定好后不要随意修改）
- **合作商户店名**：如 `隔壁咖啡`（自动出现在小票抬头、看板和 Excel 结算单里）
- **菜品关键词**：填写常用菜名（如 `生椰拿铁, 冰美式, 拿铁`），这些词会自动变成 `/desk` 页面上的**快捷点单按钮**
- **出餐时长 / 月结抽成方式 / 约定配送方式 / 商户专属密钥**：按实际合作条件填写（约定配送方式仅提供 `商户配送`、`前台自提`、`自定义`，仅总控台可修改，商户端只读展示）；若约定为 **前台自提**，商户端与前台端在各自【系统设置】（或网页开关）中**同时开启**「已出餐通知」后，商户接单出餐可手动点击通知前台前往自提（不影响财务结算状态），点击「**随机生成**」即可得到该店专属 `mch_...` 密钥

### 情况 B：商用收银软件（9100 虚拟打印机拦截）
小票文本中通常不包含分类 ID，主要靠「**菜品关键词**」+「**排除关键词**」分流：
- **推荐 `[前缀]` 通用分拣技巧**：在原收银软件录入合作商户菜品时统一加上短前缀（如 `[咖啡]生椰拿铁`、`[咖啡]冰美式`），然后在总控后台的「菜品关键词」里**只填一个词** `[咖啡]`。以后无论合作商户如何改菜单或上新品，都能 **100% 精准命中、零维护成本**。
- **善用「排除关键词」**：该规则优先级最高，可填写自营易重名商品（如 `瓶装, 罐装, 速溶, 免费, 纸巾`），避免客人点自家商品误发给合作商户。

### 情况 C：支持明文日志的收银软件
规则按 **永久分类 ID → 匹配分类名 → 菜品关键词** 三层命中（排除关键词优先级最高）：
- 在收银软件为每家合作商户建立独立分类，并查出其数字分类 ID 填入「分类 ID」，以后新增菜品无需修改规则。
- 同一笔订单内若同时包含多家合作商户的商品，系统会**自动拆单**分别推送给对应商户、各自对账。

### 合作商户交付方式（二选一）
1. **网页版（手机 / 平板 / 电脑即开即用）**：在规则卡片上点「复制接单链接」+「复制商户密钥」发给商户老板即可接单、打印与查账。
2. **Windows 桌面版（支持接单静默自动出热敏小票）**：复制一份 `dist_merchant` 文件夹，双击打开 → 点【**系统设置**】修改门店显示名、门店 ID、专属密钥并选择小票打印机保存即可。

---

## 自定义语音提示音

开源仓库不包含任何第三方人声录音。客户端首次启动时会自动在 `audio\` 目录生成纯本地合成提示音，你也可以用自己的录音同名覆盖：
- `new_order.wav`（商户来单）
- `merchant_accepted.wav`（商户接单确认）
- `merchant_rejected.wav`（商户拒单确认）
- `order_cancelled.wav`（前台取消/紧急停单提醒）
- `accepted.wav` / `rejected.wav`（前台状态提示）

---

## 安全与免责声明

- **请勿在生产环境使用默认占位密钥**；请将 `config.json` 与备份文件严格保密。
- 如需公网长期运行，建议配合已备案域名与 Nginx/Caddy 启用 `HTTPS / WSS`（TLS 1.2+）。
- 本项目仅通过**只读监听本地明文日志或标准 TCP 打印流**实现跨店订单协同，**不修改、不逆向、不注入任何商业收银软件**。
- 采用 [MIT License](LICENSE) 开源。
