using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 熊猫掌柜桌面点餐程序日志（web-YYYYMMDD.log）订单采集器。
    /// 关键行特征：text 包含 "加入打印排队列表====================="。
    /// 状态规则：status=1（吧台下单）与 status=2（客户机点单）视为新单触发；status=3（结账/完成）忽略；
    /// 按 sn 全局去重，避免重复下单。
    /// </summary>
    public class PandaWebLogOrderSource : IOrderDataSource
    {
        public const string PrintQueueMarker = "加入打印排队列表=====================";

        private string _directory;
        private string _pattern;
        private bool _startFromEnd;
        private readonly object _dedupLock = new object();
        private readonly HashSet<string> _seenOrderSns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Queue<string> _seenOrderQueue = new Queue<string>();
        private const int MaxSeenOrderCache = 10000;
        private const int TrimKeepOrderCache = 5000;
        private LogTailWatcher _watcher;

        public event Action<OrderRecord> OrderCaptured;

        public string Name
        {
            get { return "熊猫桌面点餐日志(web)"; }
        }

        public string DirectoryPath
        {
            get { return _directory; }
        }

        public string Pattern
        {
            get { return _pattern; }
        }

        public string GetTodayLogPath()
        {
            string fileName = (_pattern ?? "web-{date}.log").Replace("{date}", JsonHelper.BeijingNow().ToString("yyyyMMdd"));
            return string.IsNullOrEmpty(_directory) ? fileName : Path.Combine(_directory, fileName);
        }

        /// <summary>
        /// 运行时热切换日志监听目录与模板，免重启生效。
        /// 返回当前新目录下是否已存在今日日志文件。
        /// </summary>
        public bool Rebind(string directory, string pattern, bool startFromEnd, bool enable)
        {
            Stop();
            _directory = directory ?? "";
            _pattern = string.IsNullOrEmpty(pattern) ? "web-{date}.log" : pattern;
            _startFromEnd = startFromEnd;

            string todayPath = GetTodayLogPath();
            bool exists = !string.IsNullOrEmpty(_directory) && File.Exists(todayPath);
            if (enable)
            {
                Start();
                Logger.Info("已热切换熊猫日志目录: " + _directory + " | 今日文件=" + todayPath + " 存在=" + exists);
            }
            else
            {
                Logger.Info("已暂停熊猫日志监听");
            }
            return exists;
        }

        public PandaWebLogOrderSource(string directory, string pattern, bool startFromEnd)
        {
            _directory = directory ?? "";
            _pattern = string.IsNullOrEmpty(pattern) ? "web-{date}.log" : pattern;
            _startFromEnd = startFromEnd;
        }

        public void Start()
        {
            if (_watcher != null) return;
            _watcher = new LogTailWatcher(_directory, _pattern, _startFromEnd, delegate(string line) { HandleLine(line); });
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
        /// 回放指定历史日志文件（主要用于联调与自测）。
        /// </summary>
        public int ReplayFile(string filePath)
        {
            if (!File.Exists(filePath)) return 0;
            int count = 0;
            using (FileStream fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader sr = new StreamReader(fs, Encoding.UTF8, true))
            {
                string line;
                while ((line = sr.ReadLine()) != null)
                {
                    if (HandleLine(line)) count++;
                }
            }
            return count;
        }

        private bool HandleLine(string line)
        {
            OrderRecord order;
            int rawStatus;
            if (!TryParseLine(line, out order, out rawStatus)) return false;

            // 仅在创建新单状态（1=吧台下单, 2=客户机下单）触发；3=完成/结账忽略
            if (rawStatus != 1 && rawStatus != 2) return false;

            lock (_dedupLock)
            {
                if (_seenOrderSns.Contains(order.OrderSn))
                {
                    return false;
                }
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
            }

            order.SourceName = Name;
            Action<OrderRecord> handler = OrderCaptured;
            if (handler != null) handler(order);
            return true;
        }

        /// <summary>
        /// 静态单行解析方法（便于单元测试直接调用）。
        /// 输入示例：[2026-12-29 11:34:26] [info] {"text":"加入打印排队列表=====================","data":{...}}
        /// </summary>
        public static bool TryParseLine(string line, out OrderRecord order, out int rawStatus)
        {
            order = null;
            rawStatus = -1;
            if (string.IsNullOrEmpty(line)) return false;
            if (line.IndexOf(PrintQueueMarker, StringComparison.Ordinal) < 0) return false;

            int jsonStart = line.IndexOf('{');
            if (jsonStart < 0) return false;

            try
            {
                string json = line.Substring(jsonStart).Trim();
                Dictionary<string, object> root = JsonHelper.DeserializeObject(json);
                if (root == null) return false;

                string text = JsonHelper.GetString(root, "text");
                if (text.IndexOf(PrintQueueMarker, StringComparison.Ordinal) < 0) return false;

                Dictionary<string, object> data = JsonHelper.GetDict(root, "data");
                if (data == null || data.Count == 0) return false;

                string sn = JsonHelper.GetString(data, "sn");
                if (string.IsNullOrEmpty(sn)) return false;

                rawStatus = JsonHelper.GetInt(data, "status", -1);

                OrderRecord rec = new OrderRecord();
                rec.OrderSn = sn;
                rec.ComputerName = JsonHelper.GetString(data, "computerName");
                rec.SaleChannel = JsonHelper.GetInt(data, "sale_channel", 0);
                rec.Remark = JsonHelper.GetString(data, "seller_remark");
                rec.CreatedAt = JsonHelper.GetLong(data, "create_time", JsonHelper.UnixNow());
                rec.UpdatedAt = rec.CreatedAt;
                rec.TotalAmountFen = JsonHelper.GetLong(data, "goodsPrice", 0);
                rec.Status = OrderStatus.Created;

                // 优先读取 goodsPrint：前台手动下单(status=1)时只有 goodsPrint 含完整汉字口味名，goodsList 仅有数字 ID
                List<Dictionary<string, object>> goodsList = JsonHelper.GetDictList(data, "goodsPrint");
                if (goodsList.Count == 0)
                {
                    goodsList = JsonHelper.GetDictList(data, "goodsList");
                }

                foreach (Dictionary<string, object> g in goodsList)
                {
                    OrderItem item = new OrderItem();
                    string gid = JsonHelper.GetString(g, "goods_id");
                    if (string.IsNullOrEmpty(gid)) gid = JsonHelper.GetString(g, "id");
                    item.GoodsId = gid;
                    item.Name = AppendFlavorTags(JsonHelper.GetString(g, "name"), g);
                    item.CategoryId = JsonHelper.GetInt(g, "category_id", 0);
                    item.CategoryName = JsonHelper.GetString(g, "category_name");
                    item.Amount = JsonHelper.GetInt(g, "amount", 1);
                    item.UnitPriceFen = JsonHelper.GetLong(g, "price", 0);
                    rec.Items.Add(item);
                }

                if (rec.TotalAmountFen == 0 && rec.Items.Count > 0)
                {
                    rec.RecalculateTotal();
                }

                order = rec;
                return true;
            }
            catch (Exception ex)
            {
                Logger.Warn("解析熊猫 web 日志行失败: " + ex.Message);
                return false;
            }
        }
        /// <summary>
        /// 从熊猫商品对象中提取 tag / goods_tags_data 口味或规格标签并拼接到菜品名后。
        /// 例如：香嫩鸡块单人餐 + "麻辣汁中辣" -> "香嫩鸡块单人餐 [麻辣汁中辣]"。
        /// </summary>
        public static string AppendFlavorTags(string baseName, Dictionary<string, object> goodsDict)
        {
            string name = baseName ?? "";
            if (goodsDict == null) return name;

            List<string> tags = new List<string>();
            string singleTag = JsonHelper.GetString(goodsDict, "tag").Trim();
            if (!string.IsNullOrEmpty(singleTag) && name.IndexOf(singleTag, StringComparison.OrdinalIgnoreCase) < 0)
            {
                tags.Add(singleTag);
            }

            if (goodsDict.ContainsKey("goods_tags_data") && goodsDict["goods_tags_data"] != null)
            {
                object rawTags = goodsDict["goods_tags_data"];
                string tagStr = rawTags as string;
                if (!string.IsNullOrEmpty(tagStr))
                {
                    string trimmed = tagStr.Trim();
                    if (trimmed.Length > 0 && name.IndexOf(trimmed, StringComparison.OrdinalIgnoreCase) < 0 && !tags.Contains(trimmed))
                    {
                        tags.Add(trimmed);
                    }
                }
                else
                {
                    object[] arr = rawTags as object[];
                    System.Collections.ArrayList al = rawTags as System.Collections.ArrayList;
                    System.Collections.IEnumerable seq = arr != null ? (System.Collections.IEnumerable)arr : (System.Collections.IEnumerable)al;
                    if (seq != null)
                    {
                        foreach (object el in seq)
                        {
                            string tVal = "";
                            string es = el as string;
                            if (!string.IsNullOrEmpty(es))
                            {
                                tVal = es.Trim();
                            }
                            else
                            {
                                Dictionary<string, object> ed = el as Dictionary<string, object>;
                                if (ed != null)
                                {
                                    // 优先解析熊猫掌柜真实两层结构：{"tag_name":"口味","labels":[{"name":"咸鲜","select":true}]}
                                    string groupName = JsonHelper.GetString(ed, "tag_name").Trim();
                                    List<Dictionary<string, object>> labels = JsonHelper.GetDictList(ed, "labels");
                                    if (labels.Count > 0)
                                    {
                                        foreach (Dictionary<string, object> lb in labels)
                                        {
                                            if (lb.ContainsKey("select") && !JsonHelper.GetBool(lb, "select", true))
                                            {
                                                continue;
                                            }
                                            string lbName = JsonHelper.GetString(lb, "name").Trim();
                                            if (string.IsNullOrEmpty(lbName)) continue;
                                            string formatted = !string.IsNullOrEmpty(groupName) ? (groupName + ":" + lbName) : lbName;
                                            if (name.IndexOf(lbName, StringComparison.OrdinalIgnoreCase) < 0 && !tags.Contains(formatted))
                                            {
                                                tags.Add(formatted);
                                            }
                                        }
                                        continue;
                                    }

                                    // 兼容扁平对象结构 {"name":"..."} / {"title":"..."} / {"value":"..."}
                                    tVal = JsonHelper.GetString(ed, "name").Trim();
                                    if (string.IsNullOrEmpty(tVal)) tVal = JsonHelper.GetString(ed, "title").Trim();
                                    if (string.IsNullOrEmpty(tVal)) tVal = JsonHelper.GetString(ed, "value").Trim();
                                }
                            }
                            if (!string.IsNullOrEmpty(tVal) &&
                                name.IndexOf(tVal, StringComparison.OrdinalIgnoreCase) < 0 &&
                                !tags.Contains(tVal))
                            {
                                tags.Add(tVal);
                            }
                        }
                    }
                }
            }

            if (tags.Count == 0) return name;
            return name + " [" + string.Join("、", tags.ToArray()) + "]";
        }
    }
}
