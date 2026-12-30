using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.DataSources;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.Modules
{
    /// <summary>
    /// 第三方点单业务模块：
    /// 1) 管理可插拔的 IOrderDataSource 列表；
    /// 2) 根据 config.json 中的 MerchantRoutes 过滤出合作商户菜品，屏蔽网吧内部消费；
    /// 3) 维护订单严谨状态机（Created -> Pending -> Accepted / Rejected / Timeout）及防误操作终态锁；
    /// 4) 后台扫描超时未接订单，触发红色报警、本地音频播报及弹窗事件。
    /// </summary>
    public class OrderingModule : IDisposable
    {
        private readonly CoreService _core;
        private readonly AppConfig _config;
        private readonly object _configLock = new object();
        private readonly List<IOrderDataSource> _sources = new List<IOrderDataSource>();
        private readonly object _ordersLock = new object();
        private readonly Dictionary<string, OrderRecord> _orders = new Dictionary<string, OrderRecord>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, DateTime> _autoAcceptDeadlines = new Dictionary<string, DateTime>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _archivedSns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly List<string> _archivedOrderList = new List<string>();
        private readonly HashSet<string> _purgedSns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Queue<string> _purgedQueue = new Queue<string>();
        private readonly System.Threading.Timer _timeoutTimer;
        private string _configFilePath = "";
        private string _archiveFilePath = "";
        private ConfigHotReloader _hotReloader;
        private TcpPrintListener _tcpPrintListener;
        private const int MaxArchivedRecords = 3000;
        private const int MaxPurgedCache = 5000;

        public void SetHotReloader(ConfigHotReloader reloader)
        {
            _hotReloader = reloader;
        }

        public void SetTcpPrintListener(TcpPrintListener listener)
        {
            _tcpPrintListener = listener;
        }

        public void SubmitExternalCapturedOrder(OrderRecord order)
        {
            OnSourceOrderCaptured(order);
        }

        private void SuppressHotReload()
        {
            ConfigHotReloader r = _hotReloader;
            if (r != null) r.SuppressFor(1500);
        }

        public event Action<OrderRecord> OrderChanged;
        public event Action<string, OrderRecord> CriticalAlert;
        public event Action<int> CloudRulesSynced;
        public event Action<string> PrintFeedback;
        public event Action MerchantPauseChanged;
        // 参数：eventId, storeId, merchantName, available, eventKind, reason
        public event Action<string, string, string, bool, string, string> MerchantAvailabilityChanged;

        /// <summary>
        /// 前台员工手动点击确认「已去收银系统下架/恢复上架」后回传确认回执至云端留痕。
        /// </summary>
        public void AcknowledgeMerchantAvailability(string eventId, string storeId, bool available)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["event_id"] = eventId ?? "";
            payload["store_id"] = storeId ?? "";
            payload["available"] = available;
            payload["acked_at"] = JsonHelper.UnixNow();
            ProtocolMessage msg = ProtocolMessage.Create("merchant_availability_ack", _config.StoreId, _config.Role, payload);
            _core.SendOrEnqueue(msg);
            Logger.Info("已回传商户上下线人工确认回执: event_id=" + (eventId ?? "") + " store=" + (storeId ?? "") + " available=" + available);
        }

        private string _merchantPauseMode = "";
        private long _merchantPauseUntil = 0;
        private string _merchantPauseReason = "";

        public bool IsMerchantPaused
        {
            get
            {
                lock (_configLock)
                {
                    if (_merchantPauseMode == "manual") return true;
                    if (_merchantPauseMode == "timed" && _merchantPauseUntil > JsonHelper.UnixNow()) return true;
                    return false;
                }
            }
        }

        public string MerchantPauseMode
        {
            get { lock (_configLock) { return _merchantPauseMode; } }
        }

        public long MerchantPauseUntil
        {
            get { lock (_configLock) { return _merchantPauseUntil; } }
        }

        public string MerchantPauseReason
        {
            get { lock (_configLock) { return _merchantPauseReason; } }
        }

        private void ApplyPauseStateFromDict(Dictionary<string, object> payload)
        {
            if (payload == null) return;
            Dictionary<string, object> ps = JsonHelper.GetDict(payload, "pause_state");
            if (ps == null || ps.Count == 0) return;
            bool paused = JsonHelper.GetBool(ps, "paused", false);
            string mode = paused ? JsonHelper.GetString(ps, "mode") : "";
            long until = paused ? JsonHelper.GetLong(ps, "until", 0) : 0;
            string reason = paused ? JsonHelper.GetString(ps, "reason") : "";
            lock (_configLock)
            {
                _merchantPauseMode = mode ?? "";
                _merchantPauseUntil = until;
                _merchantPauseReason = reason ?? "";
            }
            if (paused)
            {
                lock (_ordersLock) { _autoAcceptDeadlines.Clear(); }
            }
            Action handler = MerchantPauseChanged;
            if (handler != null) handler();
        }

        /// <summary>
        /// 合作商户端发送定时暂停（按分钟/小时）或永久暂停/恢复接单指令至云端。
        /// </summary>
        public void UpdateMerchantPause(string mode, int durationValue, string durationUnit, string reason)
        {
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["mode"] = mode ?? "open";
            payload["reason"] = reason ?? "";
            if (string.Equals(mode, "timed", StringComparison.OrdinalIgnoreCase))
            {
                payload["duration_value"] = durationValue > 0 ? durationValue : 30;
                payload["duration_unit"] = string.Equals(durationUnit, "hour", StringComparison.OrdinalIgnoreCase) ? "hour" : "minute";
            }
            ProtocolMessage msg = ProtocolMessage.Create("merchant_pause_update", _config.StoreId, _config.Role, payload);
            _core.SendOrEnqueue(msg);
        }

        public void SetConfigFilePath(string path)
        {
            _configFilePath = path ?? "";
            if (!string.IsNullOrEmpty(_configFilePath))
            {
                string dir = Path.GetDirectoryName(_configFilePath);
                if (!string.IsNullOrEmpty(dir))
                {
                    _archiveFilePath = Path.Combine(dir, "data", "archived_orders.json");
                    LoadArchivedOrders();
                }
            }
        }

        public OrderingModule(CoreService core)
        {
            _core = core;
            _config = core.Config;
            _core.MessageReceived += OnMessageReceived;
            _timeoutTimer = new System.Threading.Timer(CheckTimeouts, null, 1000, 1000);
        }

        public void RegisterSource(IOrderDataSource source)
        {
            if (source == null) return;
            source.OrderCaptured += OnSourceOrderCaptured;
            _sources.Add(source);
        }

        public void StartAllSources()
        {
            foreach (IOrderDataSource src in _sources)
            {
                try
                {
                    src.Start();
                }
                catch (Exception ex)
                {
                    Logger.Error("启动订单数据源失败: " + src.Name, ex);
                }
            }
        }

        public void StopAllSources()
        {
            foreach (IOrderDataSource src in _sources)
            {
                try
                {
                    src.Stop();
                }
                catch { }
            }
        }

        public List<OrderRecord> GetAllOrders()
        {
            return GetVisibleOrders(true);
        }

        /// <summary>
        /// 获取可见订单列表；不包含已归档订单时仅显示待处理/未归档订单，包含时活跃订单排前、归档订单排后。
        /// </summary>
        public List<OrderRecord> GetVisibleOrders(bool includeArchived)
        {
            lock (_ordersLock)
            {
                List<OrderRecord> list = new List<OrderRecord>();
                foreach (OrderRecord o in _orders.Values)
                {
                    if (!includeArchived && _archivedSns.Contains(o.OrderSn)) continue;
                    list.Add(o);
                }
                list.Sort(delegate(OrderRecord a, OrderRecord b)
                {
                    bool aa = _archivedSns.Contains(a.OrderSn);
                    bool ba = _archivedSns.Contains(b.OrderSn);
                    if (aa != ba) return aa ? 1 : -1;
                    return b.CreatedAt.CompareTo(a.CreatedAt);
                });
                return list;
            }
        }

        public bool IsArchived(string orderSn)
        {
            if (string.IsNullOrEmpty(orderSn)) return false;
            lock (_ordersLock)
            {
                return _archivedSns.Contains(orderSn);
            }
        }

        public int GetArchivedCount()
        {
            lock (_ordersLock)
            {
                int count = 0;
                foreach (OrderRecord o in _orders.Values)
                {
                    if (_archivedSns.Contains(o.OrderSn)) count++;
                }
                return count;
            }
        }

        /// <summary>
        /// 手动归档单笔已完成订单（仅允许非 Pending 订单归档，本地持久化且不影响云端对账）。
        /// </summary>
        public bool ArchiveOrder(string orderSn, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(orderSn))
            {
                error = "请先选择一条订单";
                return false;
            }
            OrderRecord rec;
            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec))
                {
                    error = "未找到该订单";
                    return false;
                }
                if (rec.Status == OrderStatus.Pending)
                {
                    error = "该订单尚未处理完成，请先接单或拒单后再归档";
                    return false;
                }
                if (_archivedSns.Add(orderSn))
                {
                    _archivedOrderList.Add(orderSn);
                    TrimArchivedListLocked();
                    PersistArchivedOrdersLocked();
                }
            }
            RaiseOrderChanged(rec);
            return true;
        }

        /// <summary>
        /// 取消归档，将订单恢复到主列表活跃区。
        /// </summary>
        public bool UnarchiveOrder(string orderSn)
        {
            if (string.IsNullOrEmpty(orderSn)) return false;
            OrderRecord rec = null;
            bool changed = false;
            lock (_ordersLock)
            {
                if (_archivedSns.Remove(orderSn))
                {
                    _archivedOrderList.RemoveAll(delegate(string s) { return string.Equals(s, orderSn, StringComparison.OrdinalIgnoreCase); });
                    PersistArchivedOrdersLocked();
                    changed = true;
                }
                _orders.TryGetValue(orderSn, out rec);
            }
            if (changed)
            {
                RaiseOrderChanged(rec);
            }
            return changed;
        }

        /// <summary>
        /// 一键归档当前所有已处理完成（已接单/已拒单/已超时）且尚未归档的订单。
        /// </summary>
        public int ArchiveAllCompleted()
        {
            int added = 0;
            lock (_ordersLock)
            {
                foreach (OrderRecord o in _orders.Values)
                {
                    if (o.Status == OrderStatus.Pending) continue;
                    if (_archivedSns.Add(o.OrderSn))
                    {
                        _archivedOrderList.Add(o.OrderSn);
                        added++;
                    }
                }
                if (added > 0)
                {
                    TrimArchivedListLocked();
                    PersistArchivedOrdersLocked();
                }
            }
            if (added > 0)
            {
                RaiseOrderChanged(null);
            }
            return added;
        }

        public OrderRecord GetOrder(string orderSn)
        {
            if (string.IsNullOrEmpty(orderSn)) return null;
            lock (_ordersLock)
            {
                OrderRecord rec;
                return _orders.TryGetValue(orderSn, out rec) ? rec : null;
            }
        }

        public int GetAttentionCount()
        {
            int count = 0;
            bool isMerchant = string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase);
            lock (_ordersLock)
            {
                foreach (OrderRecord o in _orders.Values)
                {
                    if (_archivedSns.Contains(o.OrderSn)) continue;
                    if (isMerchant)
                    {
                        if (o.Status == OrderStatus.Pending) count++;
                    }
                    else
                    {
                        if (o.Status == OrderStatus.Rejected || o.Status == OrderStatus.Timeout) count++;
                    }
                }
            }
            return count;
        }

        /// <summary>
        /// 热更新运行时路由规则、出餐时间配置、超时阈值与音频开关（无需重启客户端）。
        /// </summary>
        public void ApplyConfigUpdate(AppConfig newCfg)
        {
            if (newCfg == null) return;
            lock (_configLock)
            {
                _config.MerchantRoutes = newCfg.MerchantRoutes != null ? new List<MerchantRouteRule>(newCfg.MerchantRoutes) : new List<MerchantRouteRule>();
                _config.ForwardAllWhenNoRuleMatch = newCfg.ForwardAllWhenNoRuleMatch;
                _config.DefaultTargetStoreId = newCfg.DefaultTargetStoreId;
                _config.OrderTimeoutSeconds = newCfg.OrderTimeoutSeconds;
                _config.MerchantRepeatAlertSeconds = newCfg.MerchantRepeatAlertSeconds;
                _config.AutoAcceptEnabled = newCfg.AutoAcceptEnabled;
                _config.AutoAcceptDelaySeconds = newCfg.AutoAcceptDelaySeconds;
                _config.AutoAcceptUseSchedule = newCfg.AutoAcceptUseSchedule;
                _config.AutoAcceptStartTime = newCfg.AutoAcceptStartTime ?? "10:00";
                _config.AutoAcceptEndTime = newCfg.AutoAcceptEndTime ?? "22:00";
                _config.EnableAudio = newCfg.EnableAudio;
                _config.EnableOrderReadyNotify = newCfg.EnableOrderReadyNotify;
                if (newCfg.Printer != null) _config.Printer = newCfg.Printer;
            }
            if (!newCfg.AutoAcceptEnabled)
            {
                lock (_ordersLock)
                {
                    _autoAcceptDeadlines.Clear();
                }
            }
            _core.Audio.Enabled = newCfg.EnableAudio;
            Logger.Info("OrderingModule 已应用热更新配置，当前路由数=" + _config.MerchantRoutes.Count);
        }

        /// <summary>
        /// 商户端一键开启/取消自动接单，关闭时立即清空已排队倒计时并原子回写本地 config.json。
        /// </summary>
        public void SetAutoAcceptEnabled(bool enabled)
        {
            lock (_configLock)
            {
                _config.AutoAcceptEnabled = enabled;
            }
            if (!enabled)
            {
                lock (_ordersLock)
                {
                    _autoAcceptDeadlines.Clear();
                }
            }
            Logger.Info("商户自动接单开关已切换为: " + enabled);
            if (string.IsNullOrEmpty(_configFilePath) || !File.Exists(_configFilePath)) return;
            try
            {
                AppConfig local;
                string err;
                if (!AppConfig.TryLoad(_configFilePath, out local, out err)) return;
                local.AutoAcceptEnabled = enabled;
                SuppressHotReload();
                WriteAllTextAtomic(_configFilePath, _configFilePath + ".auto.tmp", JsonHelper.SerializePretty(local));
            }
            catch (Exception ex)
            {
                Logger.Warn("回写自动接单开关至本地 config.json 失败: " + ex.Message);
            }
        }

        /// <summary>
        /// 从【系统设置】弹窗保存完整配置并立即热生效（含日志目录重绑、打印机、语音、服务器重连）。
        /// </summary>
        public bool SaveAndApplyFullConfig(AppConfig updated, PandaWebLogOrderSource webLogSource, out bool todayLogFound, out string error)
        {
            todayLogFound = false;
            error = "";
            if (updated == null)
            {
                error = "配置对象为空";
                return false;
            }

            try
            {
                if (!string.IsNullOrEmpty(_configFilePath))
                {
                    string dir = Path.GetDirectoryName(_configFilePath);
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                    {
                        Directory.CreateDirectory(dir);
                    }
                    SuppressHotReload();
                    WriteAllTextAtomic(_configFilePath, _configFilePath + ".ui.tmp", JsonHelper.SerializePretty(updated));
                }

                lock (_configLock)
                {
                    _config.DataSources = updated.DataSources;
                }

                ApplyConfigUpdate(updated);
                _core.ApplyConnectionConfig(updated);

                if (!string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase) && updated.DataSources != null)
                {
                    if (webLogSource != null)
                    {
                        todayLogFound = webLogSource.Rebind(
                            updated.DataSources.PandaWebLogDir,
                            updated.DataSources.PandaWebLogPattern,
                            updated.DataSources.LogStartFromEnd,
                            updated.DataSources.EnablePandaWebLog);
                    }
                    if (_tcpPrintListener != null)
                    {
                        _tcpPrintListener.Rebind(
                            updated.DataSources.TcpPrintHost,
                            updated.DataSources.TcpPrintPort,
                            updated.DataSources.EnableTcpPrintListener,
                            updated.DataSources.TcpPrintForwardHost,
                            updated.DataSources.TcpPrintForwardPort);
                    }
                }
                return true;
            }
            catch (Exception ex)
            {
                error = "保存配置失败：" + ex.Message;
                Logger.Error(error, ex);
                return false;
            }
        }

        /// <summary>
        /// 更新当前选用的热敏打印机名称并持久化写入本地 config.json。
        /// </summary>
        public void UpdatePrinterName(string printerName)
        {
            lock (_configLock)
            {
                if (_config.Printer == null) _config.Printer = new PrinterConfig();
                _config.Printer.PrinterName = printerName ?? "";
                _config.Printer.EnablePrint = true;
            }
            if (string.IsNullOrEmpty(_configFilePath) || !File.Exists(_configFilePath)) return;
            try
            {
                AppConfig local;
                string err;
                if (!AppConfig.TryLoad(_configFilePath, out local, out err)) return;
                if (local.Printer == null) local.Printer = new PrinterConfig();
                local.Printer.PrinterName = printerName ?? "";
                local.Printer.EnablePrint = true;
                SuppressHotReload();
                WriteAllTextAtomic(_configFilePath, _configFilePath + ".prt.tmp", JsonHelper.SerializePretty(local));
            }
            catch (Exception ex)
            {
                Logger.Warn("保存打印机配置失败: " + ex.Message);
            }
        }

        /// <summary>
        /// 异步打印指定订单小票（供自动打印或【补打小票】按钮调用）。
        /// </summary>
        public void PrintOrderAsync(OrderRecord order)
        {
            if (order == null) return;
            PrinterConfig prtCfg;
            string storeTitle;
            lock (_configLock)
            {
                prtCfg = _config.Printer != null ? _config.Printer : new PrinterConfig();
                storeTitle = _config.StoreName;
            }
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                string err;
                if (ReceiptPrinter.PrintOrder(order, prtCfg, storeTitle, out err))
                {
                    RaisePrintFeedback("已打印小票：" + (string.IsNullOrEmpty(order.ComputerName) ? "吧台" : order.ComputerName) + " / " + order.OrderSn);
                }
                else
                {
                    RaisePrintFeedback(err);
                }
            });
        }

        /// <summary>
        /// 异步打印一张测试小票。
        /// </summary>
        public void PrintTestTicketAsync()
        {
            PrinterConfig prtCfg;
            string storeTitle;
            lock (_configLock)
            {
                prtCfg = _config.Printer != null ? _config.Printer : new PrinterConfig();
                storeTitle = _config.StoreName;
            }
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                string err;
                if (ReceiptPrinter.PrintTestTicket(prtCfg, storeTitle, out err))
                {
                    RaisePrintFeedback("测试小票已发送至打印机：" + (string.IsNullOrEmpty(prtCfg.PrinterName) ? "系统默认打印机" : prtCfg.PrinterName));
                }
                else
                {
                    RaisePrintFeedback(err);
                }
            });
        }

        /// <summary>
        /// 按商户规则过滤订单；返回匹配的合作商户子订单列表（空列表表示属于网吧内部消费，应屏蔽）。
        /// </summary>
        public List<OrderRecord> FilterAndSplitForMerchants(OrderRecord rawOrder)
        {
            List<OrderRecord> result = new List<OrderRecord>();
            if (rawOrder == null || rawOrder.Items == null || rawOrder.Items.Count == 0) return result;

            List<MerchantRouteRule> routesSnapshot;
            bool forwardAll;
            string defaultTarget;
            string sourceStoreId;
            lock (_configLock)
            {
                routesSnapshot = _config.MerchantRoutes != null ? new List<MerchantRouteRule>(_config.MerchantRoutes) : new List<MerchantRouteRule>();
                forwardAll = _config.ForwardAllWhenNoRuleMatch;
                defaultTarget = _config.DefaultTargetStoreId;
                sourceStoreId = _config.StoreId;
            }

            if (routesSnapshot.Count > 0)
            {
                // 单品互斥归属：一道菜命中某个合作商户后即锁定，绝不重复拆发给多家商户导致双倍算账
                HashSet<int> assignedIndices = new HashSet<int>();
                foreach (MerchantRouteRule rule in routesSnapshot)
                {
                    if (rule.AllowedSourceStores != null && rule.AllowedSourceStores.Count > 0 &&
                        !string.IsNullOrEmpty(sourceStoreId) &&
                        !rule.AllowedSourceStores.Exists(delegate(string s) { return string.Equals(s, sourceStoreId, StringComparison.OrdinalIgnoreCase); }))
                    {
                        continue;
                    }
                    List<OrderItem> matchedItems = new List<OrderItem>();
                    for (int idx = 0; idx < rawOrder.Items.Count; idx++)
                    {
                        if (assignedIndices.Contains(idx)) continue;
                        OrderItem item = rawOrder.Items[idx];
                        if (MatchesRule(item, rule))
                        {
                            assignedIndices.Add(idx);
                            matchedItems.Add(item);
                        }
                    }
                    if (matchedItems.Count > 0)
                    {
                        OrderRecord sub = rawOrder.CloneWithItems(matchedItems, rule.TargetStoreId, rule.MerchantName);
                        sub.OrderSn = rawOrder.OrderSn;
                        sub.SourceStoreId = sourceStoreId;
                        sub.EstimatedPrepMinutes = CalculatePrepMinutes(matchedItems, rule);
                        result.Add(sub);
                    }
                }
                // 仅当同一笔原始订单实际命中 >= 2 家合作商户时追加商户后缀并记录母单关联，单商户保持原单号
                if (result.Count > 1)
                {
                    for (int i = 0; i < result.Count; i++)
                    {
                        OrderRecord sub = result[i];
                        sub.ParentOrderSn = rawOrder.OrderSn;
                        sub.SplitIndex = i + 1;
                        sub.SplitTotal = result.Count;
                        sub.OrderSn = rawOrder.OrderSn + "_" + sub.TargetStoreId;
                    }
                }
            }

            if (result.Count == 0 && forwardAll)
            {
                OrderRecord all = rawOrder.CloneWithItems(
                    rawOrder.Items,
                    string.IsNullOrEmpty(defaultTarget) ? "merchant_demo" : defaultTarget,
                    "默认商户");
                all.SourceStoreId = sourceStoreId;
                result.Add(all);
            }

            return result;
        }

        private static bool MatchesRule(OrderItem item, MerchantRouteRule rule)
        {
            if (item == null || rule == null) return false;
            string name = item.Name ?? "";
            string cat = item.CategoryName ?? "";

            // 0. 优先检查老板总控台手动下架/沽清列表（高于分类 ID 与关键词）
            if (rule.DisabledItems != null && rule.DisabledItems.Count > 0)
            {
                foreach (string dis in rule.DisabledItems)
                {
                    if (!string.IsNullOrEmpty(dis) &&
                        name.IndexOf(dis, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        Logger.Info("已拦截下架菜品: " + name + " | 命中=" + dis + " | 商户=" + rule.TargetStoreId);
                        return false;
                    }
                }
            }

            // 1. 先检查排除关键词（最高优先级）
            if (rule.ExcludeKeywords != null)
            {
                foreach (string ex in rule.ExcludeKeywords)
                {
                    if (!string.IsNullOrEmpty(ex) &&
                        (name.IndexOf(ex, StringComparison.OrdinalIgnoreCase) >= 0 ||
                         cat.IndexOf(ex, StringComparison.OrdinalIgnoreCase) >= 0))
                    {
                        return false;
                    }
                }
            }

            // 2. 按熊猫掌柜永久分类数字 ID 匹配（即使后台改了分类名也能 100% 精准识别）
            if (item.CategoryId > 0 && rule.MatchCategoryIds != null && rule.MatchCategoryIds.Contains(item.CategoryId))
            {
                return true;
            }

            // 3. 检查分类名匹配
            if (rule.MatchCategories != null)
            {
                foreach (string mc in rule.MatchCategories)
                {
                    if (!string.IsNullOrEmpty(mc) &&
                        cat.IndexOf(mc, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        return true;
                    }
                }
            }

            // 4. 检查菜品名关键词匹配
            if (rule.MatchKeywords != null)
            {
                foreach (string kw in rule.MatchKeywords)
                {
                    if (!string.IsNullOrEmpty(kw) &&
                        name.IndexOf(kw, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        return true;
                    }
                }
            }

            return false;
        }

        /// <summary>
        /// 按商户规则动态计算预估出餐时长：
        /// 若订单中存在任一菜品未命中 ShortPrepKeywords，返回 DefaultPrepMinutes（新品自动得默认时长）；
        /// 若全部菜品均命中 ShortPrepKeywords 且 ShortPrepMinutes > 0，返回 ShortPrepMinutes。
        /// </summary>
        private static int CalculatePrepMinutes(List<OrderItem> items, MerchantRouteRule rule)
        {
            if (rule == null || rule.DefaultPrepMinutes <= 0 || items == null || items.Count == 0)
            {
                return 0;
            }
            if (rule.ShortPrepMinutes <= 0 || rule.ShortPrepKeywords == null || rule.ShortPrepKeywords.Count == 0)
            {
                return rule.DefaultPrepMinutes;
            }

            foreach (OrderItem item in items)
            {
                string name = item.Name ?? "";
                bool isShort = false;
                foreach (string sk in rule.ShortPrepKeywords)
                {
                    if (!string.IsNullOrEmpty(sk) && name.IndexOf(sk, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        isShort = true;
                        break;
                    }
                }
                if (!isShort)
                {
                    return rule.DefaultPrepMinutes;
                }
            }
            return rule.ShortPrepMinutes;
        }

        /// <summary>
        /// 前台端重发指定非终态订单。
        /// </summary>
        public bool ResendOrder(string orderSn)
        {
            OrderRecord rec;
            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec)) return false;
                if (rec.IsTerminal)
                {
                    Logger.Warn("终态锁阻止重发已完结订单: sn=" + orderSn + " status=" + rec.Status);
                    return false;
                }
                rec.Status = OrderStatus.Pending;
                rec.UpdatedAt = JsonHelper.UnixNow();
            }

            SendOrderNew(rec);
            RaiseOrderChanged(rec);
            return true;
        }

        /// <summary>
        /// 商户端执行接单或拒单操作（带终态防误操作锁）。
        /// </summary>
        public bool MerchantRespond(string orderSn, OrderStatus targetStatus, string rejectReason, out string error)
        {
            error = "";
            if (targetStatus != OrderStatus.Accepted && targetStatus != OrderStatus.Rejected)
            {
                error = "非法目标状态";
                return false;
            }

            OrderRecord rec;
            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec))
                {
                    error = "订单不存在";
                    return false;
                }
                if (rec.IsTerminal)
                {
                    error = "订单已处于终态（" + rec.GetStatusText() + "），禁止重复操作";
                    return false;
                }
                rec.Status = targetStatus;
                rec.RejectReason = targetStatus == OrderStatus.Rejected ? (rejectReason ?? "") : "";
                rec.UpdatedAt = JsonHelper.UnixNow();
                _autoAcceptDeadlines.Remove(orderSn);
            }

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["order_sn"] = rec.OrderSn;
            payload["source_store_id"] = rec.SourceStoreId;
            payload["target_store_id"] = rec.TargetStoreId;
            payload["status"] = targetStatus.ToString();
            payload["reject_reason"] = rec.RejectReason;
            payload["operator"] = _config.StoreId;
            payload["updated_at"] = rec.UpdatedAt;

            ProtocolMessage msg = ProtocolMessage.Create("order_status_update", _config.StoreId, _config.Role, payload);
            msg.source_store_id = rec.SourceStoreId;
            msg.target_store_id = rec.TargetStoreId;
            _core.SendOrEnqueue(msg);

            // 商户本地播放接单 / 拒单确认语音；接单时若开启自动打印则静默出小票
            if (targetStatus == OrderStatus.Accepted)
            {
                _core.Audio.EnqueueMerchantAccepted();
                bool autoPrint;
                lock (_configLock)
                {
                    autoPrint = _config.Printer != null && _config.Printer.EnablePrint && _config.Printer.AutoPrintOnAccept;
                }
                if (autoPrint)
                {
                    PrintOrderAsync(rec);
                }
            }
            else if (targetStatus == OrderStatus.Rejected)
            {
                _core.Audio.EnqueueMerchantRejected();
            }

            RaiseOrderChanged(rec);
            return true;
        }

        /// <summary>
        /// 合作商户手动标记已接单订单「已出餐」，发送 order_ready 通知前台自提（不影响 Accepted 终态与财务结算）。
        /// </summary>
        public bool MerchantMarkReady(string orderSn, out string error)
        {
            error = "";
            bool readyEnabled;
            lock (_configLock)
            {
                readyEnabled = _config.EnableOrderReadyNotify;
            }
            if (!readyEnabled)
            {
                error = "请先在【系统设置】开启「已出餐」通知";
                return false;
            }
            if (string.IsNullOrEmpty(orderSn))
            {
                error = "请先选择一条订单";
                return false;
            }

            OrderRecord rec;
            long now = JsonHelper.UnixNow();
            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec))
                {
                    error = "未找到该订单";
                    return false;
                }
                if (rec.Status != OrderStatus.Accepted)
                {
                    error = "仅「商家已接单」的订单可以标记已出餐";
                    return false;
                }
                if (rec.IsReady)
                {
                    error = "该订单已通知前台取餐，请勿重复操作";
                    return false;
                }
                rec.ReadyAt = now;
                rec.UpdatedAt = now;
            }

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["order_sn"] = rec.OrderSn;
            payload["source_store_id"] = rec.SourceStoreId;
            payload["target_store_id"] = rec.TargetStoreId;
            payload["merchant_name"] = rec.MerchantName;
            payload["computer_name"] = rec.ComputerName;
            payload["ready_at"] = rec.ReadyAt;
            payload["operator"] = _config.StoreId;

            ProtocolMessage msg = ProtocolMessage.Create("order_ready", _config.StoreId, _config.Role, payload);
            msg.source_store_id = rec.SourceStoreId;
            msg.target_store_id = rec.TargetStoreId;
            _core.SendOrEnqueue(msg);

            Logger.Info("商户已标记出餐并通知前台自提: sn=" + rec.OrderSn);
            RaiseOrderChanged(rec);
            return true;
        }

        /// <summary>
        /// 网吧前台强制取消订单（支持取消 Pending 或 Accepted 订单），向商户强推 order_cancel 停单指令。
        /// </summary>
        public bool FrontdeskCancelOrder(string orderSn, string reason, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(orderSn))
            {
                error = "请先选择一条订单";
                return false;
            }
            string cleanReason = string.IsNullOrEmpty(reason) ? "前台取消订单" : reason.Trim();
            if (cleanReason.Length > 120) cleanReason = cleanReason.Substring(0, 120);

            OrderRecord rec;
            bool wasAccepted = false;
            long now = JsonHelper.UnixNow();
            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec))
                {
                    error = "未找到该订单";
                    return false;
                }
                if (rec.Status == OrderStatus.Rejected)
                {
                    error = "订单已被商户拒单，无需再取消";
                    return false;
                }
                if (rec.Status == OrderStatus.Cancelled)
                {
                    error = "订单已处于取消状态";
                    return false;
                }
                wasAccepted = (rec.Status == OrderStatus.Accepted);
                rec.WasAccepted = wasAccepted;
                rec.Status = OrderStatus.Cancelled;
                rec.CancelReason = cleanReason;
                rec.CancelledAt = now;
                rec.RefundRequiredFen = rec.TotalAmountFen;
                rec.UpdatedAt = now;
                _autoAcceptDeadlines.Remove(orderSn);
            }

            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["order_sn"] = rec.OrderSn;
            payload["source_store_id"] = rec.SourceStoreId;
            payload["target_store_id"] = rec.TargetStoreId;
            payload["cancel_reason"] = rec.CancelReason;
            payload["operator"] = _config.StoreId;

            ProtocolMessage msg = ProtocolMessage.Create("order_cancel", _config.StoreId, _config.Role, payload);
            msg.source_store_id = rec.SourceStoreId;
            msg.target_store_id = rec.TargetStoreId;
            _core.SendOrEnqueue(msg);

            Logger.Info("前台已发起取消订单: sn=" + rec.OrderSn + " 原状态=" + (wasAccepted ? "Accepted" : "Pending") + " 原因=" + rec.CancelReason);
            RaiseOrderChanged(rec);
            return true;
        }

        /// <summary>
        /// 网吧前台确认已向顾客退清拒单/取消/下架差价款项，形成退款闭环。
        /// </summary>
        public bool FrontdeskConfirmRefund(string orderSn, out string error)
        {
            error = "";
            if (string.IsNullOrEmpty(orderSn))
            {
                error = "请先选择一条订单";
                return false;
            }
            OrderRecord rec;
            long now = JsonHelper.UnixNow();
            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec))
                {
                    error = "未找到该订单";
                    return false;
                }
                if (rec.Status != OrderStatus.Rejected && rec.Status != OrderStatus.Cancelled && rec.RefundRequiredFen <= 0)
                {
                    error = "该订单当前无需退款核销";
                    return false;
                }
                if (rec.RefundConfirmedAt > 0)
                {
                    error = "该订单已核销过退款";
                    return false;
                }
                if (rec.RefundRequiredFen <= 0) rec.RefundRequiredFen = rec.TotalAmountFen;
                rec.RefundConfirmedAt = now;
                rec.UpdatedAt = now;
            }
            Dictionary<string, object> payload = new Dictionary<string, object>();
            payload["order_sn"] = rec.OrderSn;
            payload["operator"] = _config.StoreId;
            ProtocolMessage msg = ProtocolMessage.Create("order_refund_confirm", _config.StoreId, _config.Role, payload);
            msg.source_store_id = rec.SourceStoreId;
            _core.SendOrEnqueue(msg);
            RaiseOrderChanged(rec);
            return true;
        }

        /// <summary>
        /// 获取同一笔合付母单拆出的其他合作商户子订单（用于部分拒单防呆退款提示）。
        /// </summary>
        public List<OrderRecord> GetSiblingOrders(OrderRecord rec)
        {
            List<OrderRecord> siblings = new List<OrderRecord>();
            if (rec == null || string.IsNullOrEmpty(rec.ParentOrderSn)) return siblings;
            lock (_ordersLock)
            {
                foreach (OrderRecord o in _orders.Values)
                {
                    if (string.Equals(o.ParentOrderSn, rec.ParentOrderSn, StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(o.OrderSn, rec.OrderSn, StringComparison.OrdinalIgnoreCase))
                    {
                        siblings.Add(o);
                    }
                }
            }
            return siblings;
        }

        /// <summary>
        /// 应用来自远端的状态更新（带防状态回退终态锁）。
        /// </summary>
        public bool ApplyRemoteStatus(string orderSn, OrderStatus newStatus, string rejectReason)
        {
            OrderRecord rec;
            bool shouldAlertReject = false;

            lock (_ordersLock)
            {
                if (!_orders.TryGetValue(orderSn, out rec)) return false;

                // 终态锁：已接单或已拒单后禁止任何状态覆盖或回退
                if (rec.IsTerminal)
                {
                    Logger.Warn("终态锁忽略远端重复状态: sn=" + orderSn + " current=" + rec.Status + " remote=" + newStatus);
                    return false;
                }

                // 不允许从 Pending 回退到 Created
                if (newStatus == OrderStatus.Created) return false;

                rec.Status = newStatus;
                rec.RejectReason = rejectReason ?? "";
                rec.UpdatedAt = JsonHelper.UnixNow();
                if (newStatus == OrderStatus.Rejected)
                {
                    if (rec.RefundRequiredFen <= 0) rec.RefundRequiredFen = rec.TotalAmountFen;
                    shouldAlertReject = true;
                }
            }

            if (newStatus == OrderStatus.Accepted)
            {
                _core.Audio.EnqueueAccepted();
            }
            else if (shouldAlertReject)
            {
                _core.Audio.EnqueueRejected();
                string alertTitle = "商家已拒单";
                if (rec.IsSplitOrder)
                {
                    List<OrderRecord> siblings = GetSiblingOrders(rec);
                    List<string> sibParts = new List<string>();
                    foreach (OrderRecord s in siblings)
                    {
                        string mLabel = string.IsNullOrEmpty(s.MerchantName) ? s.TargetStoreId : s.MerchantName;
                        sibParts.Add(mLabel + " ¥" + s.TotalAmountYuan.ToString("0.00") + " [" + s.GetStatusText() + "]");
                    }
                    string selfLabel = string.IsNullOrEmpty(rec.MerchantName) ? rec.TargetStoreId : rec.MerchantName;
                    alertTitle = "合单部分拒单！仅退差价 ¥" + rec.TotalAmountYuan.ToString("0.00") +
                                 "（" + selfLabel + "）";
                    if (sibParts.Count > 0)
                    {
                        alertTitle += " | 同单其他商户：" + string.Join("、", sibParts.ToArray()) + "，请勿误退整单！";
                    }
                }
                RaiseCriticalAlert(alertTitle, rec);
            }

            RaiseOrderChanged(rec);
            return true;
        }

        private void OnSourceOrderCaptured(OrderRecord rawOrder)
        {
            // 商户端一般不采集前台订单源；仅前台模式转发
            if (string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            List<OrderRecord> filtered = FilterAndSplitForMerchants(rawOrder);
            if (filtered.Count == 0)
            {
                Logger.Info("已屏蔽非合作商户订单: sn=" + rawOrder.OrderSn + " 商品=" + rawOrder.GetItemsSummary());
                return;
            }

            foreach (OrderRecord sub in filtered)
            {
                bool inserted = false;
                lock (_ordersLock)
                {
                    if (!_orders.ContainsKey(sub.OrderSn))
                    {
                        sub.Status = OrderStatus.Pending;
                        sub.UpdatedAt = JsonHelper.UnixNow();
                        _orders[sub.OrderSn] = sub;
                        inserted = true;
                    }
                }
                if (inserted)
                {
                    Logger.Info("捕获合作商户订单并转发: sn=" + sub.OrderSn + " -> " + sub.TargetStoreId + " 商品=" + sub.GetItemsSummary());
                    SendOrderNew(sub);
                    RaiseOrderChanged(sub);
                }
            }
        }

        private void SendOrderNew(OrderRecord rec)
        {
            ProtocolMessage msg = ProtocolMessage.Create("order_new", _config.StoreId, _config.Role, rec.ToPayload());
            msg.source_store_id = rec.SourceStoreId;
            msg.target_store_id = rec.TargetStoreId;
            _core.SendOrEnqueue(msg);
        }

        private void OnMessageReceived(ProtocolMessage msg)
        {
            if (msg == null) return;

            if (msg.type == "order_new")
            {
                OrderRecord incoming = OrderRecord.FromPayload(msg.payload);
                if (string.IsNullOrEmpty(incoming.OrderSn)) return;

                bool isNew = false;
                lock (_ordersLock)
                {
                    if (!_orders.ContainsKey(incoming.OrderSn))
                    {
                        if (incoming.Status == OrderStatus.Created) incoming.Status = OrderStatus.Pending;
                        _orders[incoming.OrderSn] = incoming;
                        isNew = true;
                    }
                }

                if (isNew)
                {
                    incoming.LastAlertAt = JsonHelper.UnixNow();
                    bool isMerchantRole = string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase);
                    bool shouldAutoAccept = false;
                    int autoDelaySec = 0;

                    if (isMerchantRole && incoming.Status == OrderStatus.Pending)
                    {
                        lock (_configLock)
                        {
                            if (!IsMerchantPaused && _config.AutoAcceptEnabled && AppConfig.IsWithinAutoAcceptSchedule(_config, JsonHelper.BeijingNow()))
                            {
                                shouldAutoAccept = true;
                                autoDelaySec = _config.AutoAcceptDelaySeconds > 0 ? _config.AutoAcceptDelaySeconds : 0;
                            }
                        }
                    }

                    _core.Audio.EnqueueNewOrder();

                    if (shouldAutoAccept && autoDelaySec == 0)
                    {
                        // 0 秒立即自动接单：跳过重复的 AutoPrintOnNewOrder，避免与接单自动打印双重出纸
                        string autoErr;
                        Logger.Info("自动接单触发（立即）: sn=" + incoming.OrderSn);
                        MerchantRespond(incoming.OrderSn, OrderStatus.Accepted, "", out autoErr);
                    }
                    else
                    {
                        bool autoPrintNew;
                        lock (_configLock)
                        {
                            autoPrintNew = _config.Printer != null && _config.Printer.EnablePrint && _config.Printer.AutoPrintOnNewOrder;
                        }
                        if (autoPrintNew)
                        {
                            PrintOrderAsync(incoming);
                        }
                        if (shouldAutoAccept && autoDelaySec > 0)
                        {
                            lock (_ordersLock)
                            {
                                _autoAcceptDeadlines[incoming.OrderSn] = DateTime.UtcNow.AddSeconds(autoDelaySec);
                            }
                            Logger.Info("自动接单已入队: sn=" + incoming.OrderSn + " 延迟=" + autoDelaySec + "秒");
                        }
                        RaiseCriticalAlert("收到新点单", incoming);
                        RaiseOrderChanged(incoming);
                    }
                }
            }
            else if (msg.type == "order_ready")
            {
                string sn = JsonHelper.GetString(msg.payload, "order_sn");
                long readyAt = JsonHelper.GetLong(msg.payload, "ready_at", JsonHelper.UnixNow());
                if (readyAt <= 0) readyAt = JsonHelper.UnixNow();
                if (!string.IsNullOrEmpty(sn))
                {
                    OrderRecord rec = null;
                    bool newlyReady = false;
                    lock (_ordersLock)
                    {
                        if (_orders.TryGetValue(sn, out rec) && !rec.IsReady)
                        {
                            rec.ReadyAt = readyAt;
                            rec.UpdatedAt = readyAt;
                            newlyReady = true;
                        }
                    }
                    if (rec != null && newlyReady)
                    {
                        bool isMerchantRole = string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase);
                        bool alertEnabled;
                        lock (_configLock) { alertEnabled = _config.EnableOrderReadyNotify; }
                        if (!isMerchantRole && alertEnabled)
                        {
                            _core.Audio.EnqueueAccepted();
                            RaiseCriticalAlert("商户已出餐，请前往自提", rec);
                        }
                        RaiseOrderChanged(rec);
                    }
                }
            }
            else if (msg.type == "order_cancelled")
            {
                string sn = JsonHelper.GetString(msg.payload, "order_sn");
                string reason = JsonHelper.GetString(msg.payload, "cancel_reason");
                bool wasAccepted = JsonHelper.GetBool(msg.payload, "was_accepted", false);
                long cancelledAt = JsonHelper.GetLong(msg.payload, "cancelled_at", JsonHelper.UnixNow());
                if (!string.IsNullOrEmpty(sn))
                {
                    OrderRecord rec = null;
                    bool changed = false;
                    lock (_ordersLock)
                    {
                        _autoAcceptDeadlines.Remove(sn);
                        if (_orders.TryGetValue(sn, out rec) && rec.Status != OrderStatus.Cancelled)
                        {
                            if (rec.Status == OrderStatus.Accepted) wasAccepted = true;
                            rec.WasAccepted = wasAccepted;
                            rec.Status = OrderStatus.Cancelled;
                            rec.CancelReason = string.IsNullOrEmpty(reason) ? "前台取消订单" : reason;
                            rec.CancelledAt = cancelledAt;
                            if (rec.RefundRequiredFen <= 0) rec.RefundRequiredFen = rec.TotalAmountFen;
                            rec.UpdatedAt = cancelledAt;
                            changed = true;
                        }
                    }
                    if (rec != null && changed)
                    {
                        bool isMerchantRole = string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase);
                        if (isMerchantRole)
                        {
                            _core.Audio.EnqueueOrderCancelled();
                            string alertTitle = wasAccepted
                                ? "紧急停单！前台已取消已接单，请立即停止制作"
                                : "前台已取消待接单";
                            RaiseCriticalAlert(alertTitle, rec);
                        }
                        RaiseOrderChanged(rec);
                    }
                }
            }
            else if (msg.type == "order_cancel_ack")
            {
                string sn = JsonHelper.GetString(msg.payload, "order_sn");
                bool ok = JsonHelper.GetBool(msg.payload, "ok", false);
                bool wasAccepted = JsonHelper.GetBool(msg.payload, "was_accepted", false);
                int deliveredCount = JsonHelper.GetInt(msg.payload, "delivered_count", -1);
                string ackMsg = JsonHelper.GetString(msg.payload, "message");
                OrderRecord rec = null;
                bool reverted = false;
                lock (_ordersLock)
                {
                    if (_orders.TryGetValue(sn, out rec) && !ok && rec.Status == OrderStatus.Cancelled)
                    {
                        // 服务端拒绝取消（如已接单超过 5 分钟取消时间窗）：回滚本地状态并强提醒
                        rec.Status = rec.WasAccepted ? OrderStatus.Accepted : OrderStatus.Pending;
                        rec.CancelReason = "";
                        rec.CancelledAt = 0;
                        rec.RefundRequiredFen = 0;
                        reverted = true;
                    }
                }
                if (reverted && rec != null)
                {
                    RaiseOrderChanged(rec);
                }
                if (!ok)
                {
                    Logger.Warn("取消订单回执失败: sn=" + sn + " msg=" + ackMsg);
                    if (rec != null) RaiseCriticalAlert("取消指令被拒绝：" + ackMsg, rec);
                }
                else if (wasAccepted && deliveredCount == 0 && rec != null)
                {
                    Logger.Warn("已接单取消未实时送达（商户离线）: sn=" + sn);
                    _core.Audio.EnqueueRejected();
                    RaiseCriticalAlert("商户当前离线！取消未送达，请立即电话通知停止制作", rec);
                }
            }
            else if (msg.type == "order_refund_confirmed")
            {
                string sn = JsonHelper.GetString(msg.payload, "order_sn");
                long confirmedAt = JsonHelper.GetLong(msg.payload, "refund_confirmed_at", JsonHelper.UnixNow());
                long reqFen = JsonHelper.GetLong(msg.payload, "refund_required_fen", 0);
                OrderRecord rec = null;
                bool changed = false;
                lock (_ordersLock)
                {
                    if (_orders.TryGetValue(sn, out rec) && rec.RefundConfirmedAt <= 0)
                    {
                        rec.RefundConfirmedAt = confirmedAt > 0 ? confirmedAt : JsonHelper.UnixNow();
                        if (reqFen > 0) rec.RefundRequiredFen = reqFen;
                        changed = true;
                    }
                }
                if (changed && rec != null) RaiseOrderChanged(rec);
            }
            else if (msg.type == "order_status_update")
            {
                string sn = JsonHelper.GetString(msg.payload, "order_sn");
                OrderStatus st = OrderRecord.ParseStatus(JsonHelper.GetString(msg.payload, "status"));
                string reason = JsonHelper.GetString(msg.payload, "reject_reason");
                ApplyRemoteStatus(sn, st, reason);
            }
            else if (msg.type == "order_ack")
            {
                string sn = JsonHelper.GetString(msg.payload, "order_sn");
                bool ok = JsonHelper.GetBool(msg.payload, "ok", false);
                int deliveredCount = JsonHelper.GetInt(msg.payload, "delivered_count", -1);
                string ackReason = JsonHelper.GetString(msg.payload, "reason");
                if (string.IsNullOrEmpty(ackReason)) ackReason = JsonHelper.GetString(msg.payload, "message");
                if (!string.IsNullOrEmpty(sn))
                {
                    if (!ok)
                    {
                        // 修复 P1-2：服务端拦截（全菜品下架 / 权限拒绝 / 无效明细）立即标记为拒单并强告警退款，绝不卡死在 Pending
                        OrderRecord rejRec = null;
                        bool updatedRej = false;
                        lock (_ordersLock)
                        {
                            if (_orders.TryGetValue(sn, out rejRec) && !rejRec.IsTerminal)
                            {
                                rejRec.Status = OrderStatus.Rejected;
                                rejRec.RejectReason = string.IsNullOrEmpty(ackReason) ? "云端拦截拒单" : ackReason;
                                rejRec.RefundRequiredFen = rejRec.TotalAmountFen;
                                rejRec.UpdatedAt = JsonHelper.UnixNow();
                                updatedRej = true;
                            }
                        }
                        if (updatedRej && rejRec != null)
                        {
                            Logger.Warn("云端拦截拒单: sn=" + sn + " reason=" + rejRec.RejectReason);
                            _core.Audio.EnqueueRejected();
                            RaiseCriticalAlert("订单被云端拦截（请退款）：" + rejRec.RejectReason, rejRec);
                            RaiseOrderChanged(rejRec);
                        }
                    }
                    else
                    {
                        OrderRecord rec = null;
                        bool isTerminal = false;
                        bool partialAdjusted = false;
                        long blockedAmtFen = JsonHelper.GetLong(msg.payload, "blocked_amount_fen", 0);
                        long serverTotalFen = JsonHelper.GetLong(msg.payload, "total_amount_fen", -1);
                        string serverRemark = JsonHelper.GetString(msg.payload, "remark");
                        List<Dictionary<string, object>> serverItems = JsonHelper.GetDictList(msg.payload, "items");

                        lock (_ordersLock)
                        {
                            if (_orders.TryGetValue(sn, out rec))
                            {
                                rec.DeliveredAck = true;
                                isTerminal = rec.IsTerminal;
                                if (blockedAmtFen > 0 || (serverTotalFen >= 0 && serverTotalFen != rec.TotalAmountFen))
                                {
                                    if (serverItems.Count > 0)
                                    {
                                        rec.Items.Clear();
                                        foreach (Dictionary<string, object> itDict in serverItems)
                                        {
                                            rec.Items.Add(OrderItem.FromPayload(itDict));
                                        }
                                    }
                                    if (serverTotalFen >= 0) rec.TotalAmountFen = serverTotalFen;
                                    if (!string.IsNullOrEmpty(serverRemark)) rec.Remark = serverRemark;
                                    if (blockedAmtFen > 0) rec.RefundRequiredFen = blockedAmtFen;
                                    partialAdjusted = true;
                                }
                            }
                        }
                        if (rec != null)
                        {
                            RaiseOrderChanged(rec);
                            bool isMerchantRole = string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase);
                            if (!isMerchantRole && partialAdjusted)
                            {
                                _core.Audio.EnqueueRejected();
                                string diffTip = blockedAmtFen > 0
                                    ? ("部分菜品已下架剔除！请退顾客差价 ¥" + (blockedAmtFen / 100.0m).ToString("0.00"))
                                    : "云端已按实际有效明细重算订单金额，请核对";
                                RaiseCriticalAlert(diffTip, rec);
                            }
                            if (!isMerchantRole && deliveredCount == 0 && !isTerminal)
                            {
                                Logger.Warn("目标商户当前离线，订单已缓存云端: sn=" + rec.OrderSn + " merchant=" + rec.TargetStoreId);
                                _core.Audio.EnqueueRejected();
                                RaiseCriticalAlert("合作商户当前离线，请电话确认", rec);
                            }
                        }
                    }
                }
            }
            else if (msg.type == "auth_ok" || msg.type == "merchant_profile_sync" || msg.type == "merchant_pause_ack")
            {
                ApplyPauseStateFromDict(msg.payload);
            }
            else if (msg.type == "merchant_availability_changed")
            {
                if (!string.Equals(_config.Role, "frontdesk", StringComparison.OrdinalIgnoreCase)) return;
                string evId = JsonHelper.GetString(msg.payload, "event_id");
                string mStoreId = JsonHelper.GetString(msg.payload, "store_id");
                string mName = JsonHelper.GetString(msg.payload, "merchant_name");
                if (string.IsNullOrEmpty(mName)) mName = mStoreId;
                bool available = JsonHelper.GetBool(msg.payload, "available", true);
                string evKind = JsonHelper.GetString(msg.payload, "event_kind");
                string evReason = JsonHelper.GetString(msg.payload, "reason");
                Logger.Info("收到合作商户上下线通知: event_id=" + evId + " store=" + mStoreId + " name=" + mName + " available=" + available + " kind=" + evKind + " reason=" + evReason);
                if (available) _core.Audio.EnqueueMerchantOnline();
                else _core.Audio.EnqueueMerchantOffline();
                Action<string, string, string, bool, string, string> availHandler = MerchantAvailabilityChanged;
                if (availHandler != null) availHandler(evId, mStoreId, mName, available, evKind, evReason);
            }
            else if (msg.type == "config_sync")
            {
                // 仅网吧前台模式接受云端老板后台下发的商户路由规则
                if (string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase)) return;
                List<MerchantRouteRule> synced = ParseCloudRules(msg.payload);
                if (synced == null) return;

                lock (_configLock)
                {
                    _config.MerchantRoutes = synced;
                }
                PersistRoutesToLocalConfig(synced);
                Logger.Info("已同步云端老板后台下发的商户规则，规则数=" + synced.Count);
                Action<int> syncHandler = CloudRulesSynced;
                if (syncHandler != null) syncHandler(synced.Count);
            }
            else if (msg.type == "sync_state")
            {
                List<Dictionary<string, object>> list = JsonHelper.GetDictList(msg.payload, "orders");
                foreach (Dictionary<string, object> d in list)
                {
                    OrderRecord rec = OrderRecord.FromPayload(d);
                    if (string.IsNullOrEmpty(rec.OrderSn)) continue;
                    bool updated = false;
                    lock (_ordersLock)
                    {
                        OrderRecord existing;
                        if (rec.IsTerminal && _purgedSns.Contains(rec.OrderSn))
                        {
                            // 已被本地淘汰的陈旧完结单不再从 sync_state 回放塞回内存
                            continue;
                        }
                        if (!_orders.TryGetValue(rec.OrderSn, out existing))
                        {
                            _orders[rec.OrderSn] = rec;
                            updated = true;
                        }
                        else if ((!existing.IsTerminal && rec.IsTerminal) ||
                                 (existing.Status == OrderStatus.Accepted && rec.Status == OrderStatus.Cancelled))
                        {
                            existing.Status = rec.Status;
                            existing.RejectReason = rec.RejectReason;
                            existing.CancelReason = rec.CancelReason;
                            existing.CancelledAt = rec.CancelledAt;
                            existing.WasAccepted = rec.WasAccepted;
                            existing.UpdatedAt = rec.UpdatedAt;
                            if (rec.ReadyAt > 0) existing.ReadyAt = rec.ReadyAt;
                            if (rec.RefundRequiredFen > 0) existing.RefundRequiredFen = rec.RefundRequiredFen;
                            if (rec.RefundConfirmedAt > 0) existing.RefundConfirmedAt = rec.RefundConfirmedAt;
                            rec = existing;
                            updated = true;
                        }
                        else if ((!existing.IsReady && rec.ReadyAt > 0) || (existing.RefundConfirmedAt <= 0 && rec.RefundConfirmedAt > 0))
                        {
                            if (rec.ReadyAt > 0) existing.ReadyAt = rec.ReadyAt;
                            if (rec.RefundConfirmedAt > 0) existing.RefundConfirmedAt = rec.RefundConfirmedAt;
                            if (rec.RefundRequiredFen > 0) existing.RefundRequiredFen = rec.RefundRequiredFen;
                            rec = existing;
                            updated = true;
                        }
                    }
                    if (updated) RaiseOrderChanged(rec);
                }
            }
        }

        private void CheckTimeouts(object state)
        {
            long now = JsonHelper.UnixNow();

            // 合作商户模式：先检查自动接单倒计时队列，再检查未接单重复催单播报
            if (string.Equals(_config.Role, "merchant", StringComparison.OrdinalIgnoreCase))
            {
                bool autoEnabled;
                bool inSchedule;
                int repeatSec;
                lock (_configLock)
                {
                    autoEnabled = !IsMerchantPaused && _config.AutoAcceptEnabled;
                    inSchedule = AppConfig.IsWithinAutoAcceptSchedule(_config, JsonHelper.BeijingNow());
                    repeatSec = _config.MerchantRepeatAlertSeconds;
                }

                List<string> dueAutoAccept = new List<string>();
                bool needRepeat = false;
                DateTime utcNow = DateTime.UtcNow;

                lock (_ordersLock)
                {
                    if (!autoEnabled)
                    {
                        _autoAcceptDeadlines.Clear();
                    }
                    else if (_autoAcceptDeadlines.Count > 0)
                    {
                        List<string> toRemove = new List<string>();
                        foreach (KeyValuePair<string, DateTime> kv in _autoAcceptDeadlines)
                        {
                            OrderRecord rec;
                            if (!_orders.TryGetValue(kv.Key, out rec) || rec.Status != OrderStatus.Pending)
                            {
                                toRemove.Add(kv.Key);
                                continue;
                            }
                            if (utcNow >= kv.Value)
                            {
                                if (inSchedule)
                                {
                                    dueAutoAccept.Add(kv.Key);
                                }
                                toRemove.Add(kv.Key);
                            }
                        }
                        foreach (string sn in toRemove)
                        {
                            _autoAcceptDeadlines.Remove(sn);
                        }
                    }

                    if (repeatSec > 0)
                    {
                        foreach (OrderRecord o in _orders.Values)
                        {
                            if (o.Status == OrderStatus.Pending)
                            {
                                long last = o.LastAlertAt > 0 ? o.LastAlertAt : o.UpdatedAt;
                                if ((now - last) >= repeatSec)
                                {
                                    o.LastAlertAt = now;
                                    needRepeat = true;
                                }
                            }
                        }
                    }
                }

                foreach (string sn in dueAutoAccept)
                {
                    string autoErr;
                    Logger.Info("自动接单倒计时到期，执行接单: sn=" + sn);
                    MerchantRespond(sn, OrderStatus.Accepted, "", out autoErr);
                }
                if (needRepeat)
                {
                    _core.Audio.EnqueueNewOrder();
                }
                return;
            }

            int timeoutSec;
            lock (_configLock)
            {
                timeoutSec = _config.OrderTimeoutSeconds > 0 ? _config.OrderTimeoutSeconds : 180;
            }
            List<OrderRecord> timedOut = new List<OrderRecord>();

            lock (_ordersLock)
            {
                foreach (OrderRecord o in _orders.Values)
                {
                    if (o.Status == OrderStatus.Pending && (now - o.UpdatedAt) >= timeoutSec)
                    {
                        o.Status = OrderStatus.Timeout;
                        o.UpdatedAt = now;
                        timedOut.Add(o);
                    }
                }
            }

            foreach (OrderRecord o in timedOut)
            {
                Logger.Warn("订单超时未接单报警: sn=" + o.OrderSn + " merchant=" + o.TargetStoreId);
                _core.Audio.EnqueueRejected();
                RaiseCriticalAlert("订单超时未接单", o);
                RaiseOrderChanged(o);
            }
        }

        private static List<MerchantRouteRule> ParseCloudRules(Dictionary<string, object> payload)
        {
            if (payload == null) return null;
            List<Dictionary<string, object>> rawList = JsonHelper.GetDictList(payload, "merchant_routes");
            if (rawList.Count == 0 && payload.ContainsKey("merchant_routes") && payload["merchant_routes"] == null)
            {
                return null;
            }
            List<MerchantRouteRule> result = new List<MerchantRouteRule>();
            foreach (Dictionary<string, object> d in rawList)
            {
                MerchantRouteRule r = new MerchantRouteRule();
                r.TargetStoreId = JsonHelper.GetString(d, "TargetStoreId");
                if (string.IsNullOrEmpty(r.TargetStoreId)) r.TargetStoreId = JsonHelper.GetString(d, "target_store_id");
                r.MerchantName = JsonHelper.GetString(d, "MerchantName");
                if (string.IsNullOrEmpty(r.MerchantName)) r.MerchantName = JsonHelper.GetString(d, "merchant_name");
                if (string.IsNullOrEmpty(r.TargetStoreId) || string.IsNullOrEmpty(r.MerchantName)) continue;

                r.MatchCategoryIds = ReadIntList(d, "MatchCategoryIds", "match_category_ids");
                r.MatchCategories = ReadStringList(d, "MatchCategories", "match_categories");
                r.MatchKeywords = ReadStringList(d, "MatchKeywords", "match_keywords");
                r.ExcludeKeywords = ReadStringList(d, "ExcludeKeywords", "exclude_keywords");
                r.DisabledItems = ReadStringList(d, "DisabledItems", "disabled_items");
                r.AllowedSourceStores = ReadStringList(d, "AllowedSourceStores", "allowed_source_stores");
                r.ShortPrepKeywords = ReadStringList(d, "ShortPrepKeywords", "short_prep_keywords");
                r.DefaultPrepMinutes = d.ContainsKey("DefaultPrepMinutes")
                    ? JsonHelper.GetInt(d, "DefaultPrepMinutes", 15)
                    : JsonHelper.GetInt(d, "default_prep_minutes", 15);
                r.ShortPrepMinutes = d.ContainsKey("ShortPrepMinutes")
                    ? JsonHelper.GetInt(d, "ShortPrepMinutes", 10)
                    : JsonHelper.GetInt(d, "short_prep_minutes", 10);
                result.Add(r);
            }
            return result;
        }

        private static List<string> ReadStringList(Dictionary<string, object> dict, string key1, string key2)
        {
            List<string> list = new List<string>();
            object raw = dict.ContainsKey(key1) ? dict[key1] : (dict.ContainsKey(key2) ? dict[key2] : null);
            IEnumerable seq = raw as object[];
            if (seq == null) seq = raw as ArrayList;
            if (seq == null) return list;
            foreach (object el in seq)
            {
                string s = el != null ? el.ToString().Trim() : "";
                if (s.Length > 0) list.Add(s);
            }
            return list;
        }

        private static List<int> ReadIntList(Dictionary<string, object> dict, string key1, string key2)
        {
            List<int> list = new List<int>();
            object raw = dict.ContainsKey(key1) ? dict[key1] : (dict.ContainsKey(key2) ? dict[key2] : null);
            IEnumerable seq = raw as object[];
            if (seq == null) seq = raw as ArrayList;
            if (seq == null) return list;
            foreach (object el in seq)
            {
                int n;
                if (el != null && int.TryParse(el.ToString(), out n) && n > 0)
                {
                    list.Add(n);
                }
            }
            return list;
        }

        /// <summary>
        /// 仅将云端下发的 MerchantRoutes 原子回写至本地 config.json，完整保留本地 AuthToken/Role/路径等字段。
        /// </summary>
        /// <summary>
        /// Windows 断电安全原子写文件（写临时文件 + Flush(true) 刷入磁盘 + File.Replace 原子替换）。
        /// </summary>
        private static void WriteAllTextAtomic(string targetPath, string tmpPath, string content)
        {
            byte[] bytes = new UTF8Encoding(false).GetBytes(content ?? "");
            using (FileStream fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(true);
            }
            if (File.Exists(targetPath))
            {
                File.Replace(tmpPath, targetPath, null, true);
            }
            else
            {
                File.Move(tmpPath, targetPath);
            }
        }

        private void PersistRoutesToLocalConfig(List<MerchantRouteRule> routes)
        {
            if (string.IsNullOrEmpty(_configFilePath) || !File.Exists(_configFilePath)) return;
            try
            {
                AppConfig local;
                string err;
                if (!AppConfig.TryLoad(_configFilePath, out local, out err)) return;
                local.MerchantRoutes = routes;
                SuppressHotReload();
                WriteAllTextAtomic(_configFilePath, _configFilePath + ".sync.tmp", JsonHelper.SerializePretty(local));
            }
            catch (Exception ex)
            {
                Logger.Warn("回写云端规则至本地 config.json 失败: " + ex.Message);
            }
        }

        private void TrimArchivedListLocked()
        {
            while (_archivedOrderList.Count > MaxArchivedRecords)
            {
                string oldest = _archivedOrderList[0];
                _archivedOrderList.RemoveAt(0);
                _archivedSns.Remove(oldest);
                // 修复 P1-6：淘汰归档记录时同步从内存 _orders 字典移除，彻底杜绝老单“死灰复燃”与内存无限增长
                _orders.Remove(oldest);
                if (_purgedSns.Add(oldest))
                {
                    _purgedQueue.Enqueue(oldest);
                    while (_purgedQueue.Count > MaxPurgedCache)
                    {
                        string drop = _purgedQueue.Dequeue();
                        _purgedSns.Remove(drop);
                    }
                }
            }
        }

        private void LoadArchivedOrders()
        {
            if (string.IsNullOrEmpty(_archiveFilePath) || !File.Exists(_archiveFilePath)) return;
            try
            {
                string json = File.ReadAllText(_archiveFilePath, Encoding.UTF8);
                List<string> saved = JsonHelper.Deserialize<List<string>>(json);
                if (saved == null) return;
                lock (_ordersLock)
                {
                    _archivedSns.Clear();
                    _archivedOrderList.Clear();
                    foreach (string sn in saved)
                    {
                        if (!string.IsNullOrEmpty(sn) && _archivedSns.Add(sn))
                        {
                            _archivedOrderList.Add(sn);
                        }
                    }
                    TrimArchivedListLocked();
                }
                Logger.Info("已加载本地归档订单数=" + saved.Count);
            }
            catch (Exception ex)
            {
                Logger.Warn("加载本地归档记录失败: " + ex.Message);
            }
        }

        private void PersistArchivedOrdersLocked()
        {
            if (string.IsNullOrEmpty(_archiveFilePath)) return;
            try
            {
                string dir = Path.GetDirectoryName(_archiveFilePath);
                if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                WriteAllTextAtomic(_archiveFilePath, _archiveFilePath + ".tmp", JsonHelper.Serialize(_archivedOrderList));
            }
            catch (Exception ex)
            {
                Logger.Warn("保存本地归档记录失败: " + ex.Message);
            }
        }

        private void RaisePrintFeedback(string message)
        {
            Action<string> handler = PrintFeedback;
            if (handler != null) handler(message);
        }

        private void RaiseOrderChanged(OrderRecord rec)
        {
            Action<OrderRecord> handler = OrderChanged;
            if (handler != null) handler(rec);
        }

        private void RaiseCriticalAlert(string title, OrderRecord rec)
        {
            Action<string, OrderRecord> handler = CriticalAlert;
            if (handler != null) handler(title, rec);
        }

        public void Dispose()
        {
            StopAllSources();
            if (_timeoutTimer != null) _timeoutTimer.Dispose();
        }
    }
}
