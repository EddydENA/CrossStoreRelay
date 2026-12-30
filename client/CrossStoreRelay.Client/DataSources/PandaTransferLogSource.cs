using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 熊猫点餐服务器中转日志（lztransfer64-YYYYMMDD-00.log）采集器。
    /// 同时实现 ICallDataSource 与 IOrderDataSource：
    /// 1) 呼叫：解析 event="msg" 且 data.type==4（以及备选 cmd="user_call"），按 host+role 在 10 秒窗口去重；
    /// 2) 订单：解析 event="order_created" 中的 data.orders[]，按 sn 去重。
    /// </summary>
    public class PandaTransferLogSource : ICallDataSource, IOrderDataSource
    {
        private const string DeliverPrefix = "transfer netbar msg task deliver to app[1001] message:";
        private static readonly Regex CallRoleRegex = new Regex("呼叫(.+)$", RegexOptions.Compiled);

        private readonly string _directory;
        private readonly string _pattern;
        private readonly bool _captureCalls;
        private readonly bool _captureOrders;
        private readonly bool _startFromEnd;

        private readonly object _dedupLock = new object();
        private readonly Dictionary<string, long> _recentCalls = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _seenOrderSns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Queue<string> _seenOrderQueue = new Queue<string>();
        private const int MaxSeenOrderCache = 10000;
        private const int TrimKeepOrderCache = 5000;
        private const int MaxRecentCallsCache = 2000;

        private LogTailWatcher _watcher;

        public event Action<CallRecord> CallCaptured;
        public event Action<OrderRecord> OrderCaptured;

        public string Name
        {
            get { return "熊猫服务器中转日志(lztransfer64)"; }
        }

        public PandaTransferLogSource(string directory, string pattern, bool captureCalls, bool captureOrders, bool startFromEnd)
        {
            _directory = directory ?? "";
            _pattern = string.IsNullOrEmpty(pattern) ? "lztransfer64-{date}-00.log" : pattern;
            _captureCalls = captureCalls;
            _captureOrders = captureOrders;
            _startFromEnd = startFromEnd;
        }

        public void Start()
        {
            if (_watcher != null) return;
            _watcher = new LogTailWatcher(_directory, _pattern, _startFromEnd, HandleLine);
            _watcher.Start();
            Logger.Info("已启动 " + Name + " 监听: " + Path.Combine(_directory, _pattern));
        }

        public void Stop()
        {
            if (_watcher != null)
            {
                _watcher.Stop();
                _watcher.Dispose();
                _watcher = null;
            }
        }

        /// <summary>
        /// 回放指定历史日志文件，返回新捕获的呼叫数与订单数。
        /// </summary>
        public void ReplayFile(string filePath, out int callCount, out int orderCount)
        {
            callCount = 0;
            orderCount = 0;
            if (!File.Exists(filePath)) return;

            using (FileStream fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader sr = new StreamReader(fs, Encoding.UTF8, true))
            {
                string line;
                while ((line = sr.ReadLine()) != null)
                {
                    if (_captureCalls && TryHandleCall(line)) callCount++;
                    if (_captureOrders && TryHandleOrder(line)) orderCount++;
                }
            }
        }

        private void HandleLine(string line)
        {
            if (_captureCalls) TryHandleCall(line);
            if (_captureOrders) TryHandleOrder(line);
        }

        private bool TryHandleCall(string line)
        {
            CallRecord call;
            if (!TryParseCallLine(line, out call)) return false;

            string dedupKey = (call.Host ?? "") + "|" + (call.Role ?? "");
            lock (_dedupLock)
            {
                long lastTs;
                if (_recentCalls.TryGetValue(dedupKey, out lastTs))
                {
                    // 真实日志中云端 created_at 与本地收银机时钟可能存在约 30 秒偏差，窗口设为 60 秒防重复弹窗
                    if (Math.Abs(call.CreatedAt - lastTs) <= 60)
                    {
                        return false;
                    }
                }
                _recentCalls[dedupKey] = call.CreatedAt;
                if (_recentCalls.Count > MaxRecentCallsCache)
                {
                    long cutoff = call.CreatedAt - 600;
                    List<string> stale = new List<string>();
                    foreach (KeyValuePair<string, long> kv in _recentCalls)
                    {
                        if (kv.Value < cutoff) stale.Add(kv.Key);
                    }
                    foreach (string k in stale) _recentCalls.Remove(k);
                }
            }

            call.SourceName = Name;
            Action<CallRecord> handler = CallCaptured;
            if (handler != null) handler(call);
            return true;
        }

        private bool TryHandleOrder(string line)
        {
            List<OrderRecord> orders = ParseOrderLines(line);
            if (orders.Count == 0) return false;

            bool emittedAny = false;
            foreach (OrderRecord order in orders)
            {
                bool isNew = false;
                lock (_dedupLock)
                {
                    if (!_seenOrderSns.Contains(order.OrderSn))
                    {
                        _seenOrderSns.Add(order.OrderSn);
                        _seenOrderQueue.Enqueue(order.OrderSn);
                        if (_seenOrderQueue.Count > MaxSeenOrderCache)
                        {
                            while (_seenOrderQueue.Count > TrimKeepOrderCache)
                            {
                                string oldest = _seenOrderQueue.Dequeue();
                                _seenOrderSns.Remove(oldest);
                            }
                        }
                        isNew = true;
                    }
                }
                if (isNew)
                {
                    order.SourceName = Name;
                    Action<OrderRecord> handler = OrderCaptured;
                    if (handler != null) handler(order);
                    emittedAny = true;
                }
            }
            return emittedAny;
        }

        /// <summary>
        /// 静态解析呼叫事件行。
        /// 默认仅解析权威来源 event="msg" 且 data.type=4（自带精确云端 Unix 时间戳 created_at，避免与紧随其后的 recv/send user_call 转发日志重复）。
        /// 如需兼容不含 event="msg" 的旧版日志，可调用 TryParseCallLine(line, true, out call)。
        /// </summary>
        public static bool TryParseCallLine(string line, out CallRecord call)
        {
            return TryParseCallLine(line, false, out call);
        }

        public static bool TryParseCallLine(string line, bool includeForwardedUserCall, out CallRecord call)
        {
            call = null;
            if (string.IsNullOrEmpty(line)) return false;

            bool hasMsgEvent = line.IndexOf("\"event\":\"msg\"", StringComparison.Ordinal) >= 0 &&
                               line.IndexOf(DeliverPrefix, StringComparison.Ordinal) >= 0;
            bool hasUserCallCmd = includeForwardedUserCall &&
                                  line.IndexOf("\"cmd\":\"user_call\"", StringComparison.Ordinal) >= 0;
            if (!hasMsgEvent && !hasUserCallCmd) return false;

            string json = ExtractJsonObject(line);
            if (string.IsNullOrEmpty(json)) return false;

            try
            {
                Dictionary<string, object> root = JsonHelper.DeserializeObject(json);
                if (root == null) return false;

                if (hasMsgEvent)
                {
                    string evt = JsonHelper.GetString(root, "event");
                    if (evt != "msg") return false;
                    Dictionary<string, object> data = JsonHelper.GetDict(root, "data");
                    int type = JsonHelper.GetInt(data, "type", 0);
                    if (type != 4) return false;

                    string host = JsonHelper.GetString(data, "host");
                    string title = JsonHelper.GetString(data, "title");
                    long createdAt = JsonHelper.GetLong(data, "created_at", JsonHelper.UnixNow());
                    string role = ExtractRoleFromTitle(title);

                    CallRecord rec = new CallRecord();
                    rec.Host = host;
                    rec.Role = role;
                    rec.Title = !string.IsNullOrEmpty(title) ? title : (host + "号机呼叫" + role);
                    rec.CreatedAt = createdAt;
                    rec.CallId = "call_" + host + "_" + role + "_" + createdAt;
                    call = rec;
                    return true;
                }

                if (hasUserCallCmd)
                {
                    Dictionary<string, object> data = JsonHelper.GetDict(root, "data");
                    if (JsonHelper.GetString(data, "cmd") != "user_call") return false;
                    string host = JsonHelper.GetString(data, "host");
                    string role = JsonHelper.GetString(data, "role");
                    if (string.IsNullOrEmpty(host)) return false;
                    long ts = ParseLogTimeTodayUnix(line);

                    CallRecord rec = new CallRecord();
                    rec.Host = host;
                    rec.Role = string.IsNullOrEmpty(role) ? "服务员" : role;
                    rec.Title = host + "号机呼叫" + rec.Role;
                    rec.CreatedAt = ts;
                    rec.CallId = "call_" + host + "_" + rec.Role + "_" + ts;
                    call = rec;
                    return true;
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("解析熊猫呼叫日志行失败: " + ex.Message);
            }
            return false;
        }

        /// <summary>
        /// 静态解析 order_created 事件行中的全部订单。
        /// </summary>
        public static List<OrderRecord> ParseOrderLines(string line)
        {
            List<OrderRecord> result = new List<OrderRecord>();
            if (string.IsNullOrEmpty(line)) return result;
            if (line.IndexOf("\"event\":\"order_created\"", StringComparison.Ordinal) < 0) return result;
            if (line.IndexOf(DeliverPrefix, StringComparison.Ordinal) < 0) return result;

            string json = ExtractJsonObject(line);
            if (string.IsNullOrEmpty(json)) return result;

            try
            {
                Dictionary<string, object> root = JsonHelper.DeserializeObject(json);
                if (root == null || JsonHelper.GetString(root, "event") != "order_created") return result;

                Dictionary<string, object> data = JsonHelper.GetDict(root, "data");
                List<Dictionary<string, object>> orders = JsonHelper.GetDictList(data, "orders");
                foreach (Dictionary<string, object> o in orders)
                {
                    string sn = JsonHelper.GetString(o, "sn");
                    if (string.IsNullOrEmpty(sn)) continue;

                    OrderRecord rec = new OrderRecord();
                    rec.OrderSn = sn;
                    rec.ComputerName = JsonHelper.GetString(o, "device_id");
                    rec.SaleChannel = JsonHelper.GetInt(o, "sale_channel", 1);
                    string userRemark = JsonHelper.GetString(o, "user_remark");
                    string sellerRemark = JsonHelper.GetString(o, "seller_remark");
                    rec.Remark = !string.IsNullOrEmpty(userRemark) ? userRemark : sellerRemark;
                    rec.CreatedAt = JsonHelper.GetLong(o, "create_time", JsonHelper.UnixNow());
                    rec.UpdatedAt = rec.CreatedAt;
                    rec.Status = OrderStatus.Created;

                    List<Dictionary<string, object>> goods = JsonHelper.GetDictList(o, "goods");
                    foreach (Dictionary<string, object> g in goods)
                    {
                        OrderItem item = new OrderItem();
                        string gid = JsonHelper.GetString(g, "goods_id");
                        if (string.IsNullOrEmpty(gid)) gid = JsonHelper.GetString(g, "id");
                        item.GoodsId = gid;
                        item.Name = PandaWebLogOrderSource.AppendFlavorTags(JsonHelper.GetString(g, "name"), g);
                        item.CategoryId = JsonHelper.GetInt(g, "category_id", 0);
                        item.CategoryName = JsonHelper.GetString(g, "category_name");
                        item.Amount = JsonHelper.GetInt(g, "amount", 1);
                        item.UnitPriceFen = JsonHelper.GetLong(g, "price", 0);
                        rec.Items.Add(item);
                    }
                    rec.RecalculateTotal();
                    result.Add(rec);
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("解析熊猫 order_created 日志行失败: " + ex.Message);
            }
            return result;
        }

        private static string ExtractJsonObject(string line)
        {
            int start = line.IndexOf('{');
            int end = line.LastIndexOf('}');
            if (start < 0 || end <= start) return "";
            return line.Substring(start, end - start + 1);
        }

        private static string ExtractRoleFromTitle(string title)
        {
            if (string.IsNullOrEmpty(title)) return "服务员";
            Match m = CallRoleRegex.Match(title);
            if (m.Success && m.Groups.Count > 1)
            {
                return m.Groups[1].Value.Trim();
            }
            return "服务员";
        }

        private static long ParseLogTimeTodayUnix(string line)
        {
            if (line.Length >= 8)
            {
                string t = line.Substring(0, 8);
                DateTime parsed;
                if (DateTime.TryParseExact(t, "HH:mm:ss", null, System.Globalization.DateTimeStyles.None, out parsed))
                {
                    // 强制按北京时间（UTC+8）换算，彻底脱离收银机本地时区设置
                    DateTime bjDateTime = JsonHelper.BeijingNow().Date.AddHours(parsed.Hour).AddMinutes(parsed.Minute).AddSeconds(parsed.Second);
                    DateTime utcTime = DateTime.SpecifyKind(bjDateTime.AddHours(-8), DateTimeKind.Utc);
                    DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
                    return (long)(utcTime - epoch).TotalSeconds;
                }
            }
            return JsonHelper.UnixNow();
        }
    }
}
