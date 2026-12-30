using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace CrossStoreRelay.Client.Models
{
    /// <summary>
    /// 音频事件与本地 WAV 文件映射配置。
    /// </summary>
    public class AudioFilesConfig
    {
        public string NewOrder { get; set; }
        public string Accepted { get; set; }
        public string Rejected { get; set; }
        public string CallAlert { get; set; }
        public string MerchantAccepted { get; set; }
        public string MerchantRejected { get; set; }
        public string OrderCancelled { get; set; }
        public string MerchantOffline { get; set; }
        public string MerchantOnline { get; set; }

        public AudioFilesConfig()
        {
            NewOrder = "new_order.wav";
            Accepted = "accepted.wav";
            Rejected = "rejected.wav";
            CallAlert = "call_alert.wav";
            MerchantAccepted = "merchant_accepted.wav";
            MerchantRejected = "merchant_rejected.wav";
            OrderCancelled = "order_cancelled.wav";
            MerchantOffline = "merchant_offline.wav";
            MerchantOnline = "merchant_online.wav";
        }
    }

    /// <summary>
    /// 合作商户热敏小票打印机配置（支持 58mm / 80mm，零外部依赖）。
    /// </summary>
    public class PrinterConfig
    {
        public bool EnablePrint { get; set; }
        public string PrinterName { get; set; }
        public int PaperWidthMm { get; set; }
        public bool AutoPrintOnAccept { get; set; }
        public bool AutoPrintOnNewOrder { get; set; }
        public int Copies { get; set; }

        public PrinterConfig()
        {
            EnablePrint = false;
            PrinterName = "";
            PaperWidthMm = 58;
            AutoPrintOnAccept = true;
            AutoPrintOnNewOrder = false;
            Copies = 1;
        }
    }

    /// <summary>
    /// 数据采集源开关与路径配置。
    /// </summary>
    public class DataSourceConfig
    {
        public bool EnablePandaWebLog { get; set; }
        public string PandaWebLogDir { get; set; }
        public string PandaWebLogPattern { get; set; }

        public bool EnablePandaTransferLog { get; set; }
        public string PandaTransferLogDir { get; set; }
        public string PandaTransferLogPattern { get; set; }
        public bool PandaTransferCaptureCalls { get; set; }
        public bool PandaTransferCaptureOrders { get; set; }

        public bool LogStartFromEnd { get; set; }

        public bool EnableTcpPrintListener { get; set; }
        public string TcpPrintHost { get; set; }
        public int TcpPrintPort { get; set; }
        public string TcpPrintForwardHost { get; set; }
        public int TcpPrintForwardPort { get; set; }

        public bool EnableMockSource { get; set; }

        public DataSourceConfig()
        {
            EnablePandaWebLog = true;
            PandaWebLogDir = @"C:\CashierLogs";
            PandaWebLogPattern = "web-{date}.log";

            EnablePandaTransferLog = false;
            PandaTransferLogDir = @"C:\CashierLogs";
            PandaTransferLogPattern = "lztransfer64-{date}-00.log";
            PandaTransferCaptureCalls = false;
            PandaTransferCaptureOrders = false;

            LogStartFromEnd = true;

            EnableTcpPrintListener = true;
            TcpPrintHost = "127.0.0.1";
            TcpPrintPort = 9100;
            TcpPrintForwardHost = "";
            TcpPrintForwardPort = 0;

            EnableMockSource = false;
        }
    }

    /// <summary>
    /// 单个合作商户的菜品过滤与路由规则。
    /// </summary>
    public class MerchantRouteRule
    {
        public string TargetStoreId { get; set; }
        public string MerchantName { get; set; }
        public List<int> MatchCategoryIds { get; set; }
        public List<string> MatchCategories { get; set; }
        public List<string> MatchKeywords { get; set; }
        public List<string> ExcludeKeywords { get; set; }
        public List<string> DisabledItems { get; set; }
        public List<string> AllowedSourceStores { get; set; }
        public int DefaultPrepMinutes { get; set; }
        public int ShortPrepMinutes { get; set; }
        public List<string> ShortPrepKeywords { get; set; }

        public MerchantRouteRule()
        {
            TargetStoreId = "merchant_demo";
            MerchantName = "示例商户";
            MatchCategoryIds = new List<int>();
            MatchCategories = new List<string>();
            MatchKeywords = new List<string>();
            ExcludeKeywords = new List<string>();
            DisabledItems = new List<string>();
            AllowedSourceStores = new List<string>();
            DefaultPrepMinutes = 15;
            ShortPrepMinutes = 10;
            ShortPrepKeywords = new List<string>();
        }
    }

    /// <summary>
    /// 桌面客户端全局外部配置模型（对应 config.json）。
    /// </summary>
    public class AppConfig
    {
        public string Role { get; set; }
        public string BrandName { get; set; }
        public string StoreId { get; set; }
        public string StoreName { get; set; }
        public string PrimaryServerUrl { get; set; }
        public string FallbackServerUrl { get; set; }
        public string AuthToken { get; set; }
        public int HeartbeatIntervalSeconds { get; set; }
        public int ReconnectIntervalSeconds { get; set; }
        public int OrderTimeoutSeconds { get; set; }
        public string AudioDir { get; set; }
        public bool EnableAudio { get; set; }
        public bool EnableOrderReadyNotify { get; set; }
        public int MerchantRepeatAlertSeconds { get; set; }
        public bool AutoAcceptEnabled { get; set; }
        public int AutoAcceptDelaySeconds { get; set; }
        public bool AutoAcceptUseSchedule { get; set; }
        public string AutoAcceptStartTime { get; set; }
        public string AutoAcceptEndTime { get; set; }
        public AudioFilesConfig AudioFiles { get; set; }
        public PrinterConfig Printer { get; set; }
        public DataSourceConfig DataSources { get; set; }
        public bool ForwardAllWhenNoRuleMatch { get; set; }
        public string DefaultTargetStoreId { get; set; }
        public List<MerchantRouteRule> MerchantRoutes { get; set; }

        public AppConfig()
        {
            Role = "frontdesk";
            BrandName = "跨店点单";
            StoreId = "store_front_01";
            StoreName = "示例前台门店";
            PrimaryServerUrl = "ws://127.0.0.1:8080/ws";
            FallbackServerUrl = "ws://127.0.0.1:8080/ws";
            AuthToken = "change-me-token";
            HeartbeatIntervalSeconds = 15;
            ReconnectIntervalSeconds = 5;
            OrderTimeoutSeconds = 180;
            AudioDir = "audio";
            EnableAudio = false;
            EnableOrderReadyNotify = false;
            MerchantRepeatAlertSeconds = 30;
            AutoAcceptEnabled = false;
            AutoAcceptDelaySeconds = 5;
            AutoAcceptUseSchedule = false;
            AutoAcceptStartTime = "10:00";
            AutoAcceptEndTime = "22:00";
            AudioFiles = new AudioFilesConfig();
            Printer = new PrinterConfig();
            DataSources = new DataSourceConfig();
            ForwardAllWhenNoRuleMatch = false;
            DefaultTargetStoreId = "merchant_demo";
            MerchantRoutes = new List<MerchantRouteRule>();
        }

        /// <summary>
        /// 构造带默认示例规则的初始配置对象。
        /// </summary>
        public static AppConfig CreateDefault()
        {
            AppConfig cfg = new AppConfig();
            MerchantRouteRule rule = new MerchantRouteRule();
            rule.TargetStoreId = "merchant_demo";
            rule.MerchantName = "示例商户";
            rule.MatchCategoryIds.Add(10001);
            rule.MatchCategories.AddRange(new string[] { "示例餐饮", "单人套餐", "小吃" });
            rule.MatchKeywords.AddRange(new string[] {
                "招牌鸡排饭", "香酥鸡块", "黄金薯条", "单人套餐", "小吃"
            });
            rule.ExcludeKeywords.AddRange(new string[] {
                "免费", "续冰", "续常温水", "纸巾", "拖鞋", "充电", "泡面"
            });
            rule.DefaultPrepMinutes = 15;
            rule.ShortPrepMinutes = 10;
            rule.ShortPrepKeywords.AddRange(new string[] { "薯条", "小吃", "饮品" });
            cfg.MerchantRoutes.Add(rule);
            return cfg;
        }

        /// <summary>
        /// 从指定路径加载 config.json，缺失时自动生成默认文件。
        /// </summary>
        public static AppConfig LoadOrCreate(string path)
        {
            try
            {
                if (!File.Exists(path))
                {
                    AppConfig defaults = CreateDefault();
                    string dir = Path.GetDirectoryName(path);
                    if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
                    {
                        Directory.CreateDirectory(dir);
                    }
                    File.WriteAllText(path, JsonHelper.SerializePretty(defaults), Encoding.UTF8);
                    return defaults;
                }

                AppConfig cfg;
                string err;
                if (!TryLoad(path, out cfg, out err))
                {
                    return CreateDefault();
                }
                return cfg;
            }
            catch
            {
                return CreateDefault();
            }
        }

        /// <summary>
        /// 严格加载并校验配置文件（供热重载使用；JSON 语法错误时返回 false，绝不覆盖为默认值）。
        /// </summary>
        public static bool TryLoad(string path, out AppConfig config, out string error)
        {
            config = null;
            error = "";
            try
            {
                if (!File.Exists(path))
                {
                    error = "配置文件不存在: " + path;
                    return false;
                }
                string raw;
                using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (StreamReader sr = new StreamReader(fs, Encoding.UTF8, true))
                {
                    raw = sr.ReadToEnd();
                }
                if (string.IsNullOrWhiteSpace(raw))
                {
                    error = "配置文件为空";
                    return false;
                }
                AppConfig cfg = JsonHelper.Deserialize<AppConfig>(raw);
                if (cfg == null)
                {
                    error = "反序列化结果为空";
                    return false;
                }
                Normalize(cfg);
                config = cfg;
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                return false;
            }
        }

        private static void Normalize(AppConfig cfg)
        {
            if (cfg.AudioFiles == null) cfg.AudioFiles = new AudioFilesConfig();
            if (string.IsNullOrEmpty(cfg.AudioFiles.MerchantAccepted)) cfg.AudioFiles.MerchantAccepted = "merchant_accepted.wav";
            if (string.IsNullOrEmpty(cfg.AudioFiles.MerchantRejected)) cfg.AudioFiles.MerchantRejected = "merchant_rejected.wav";
            if (cfg.Printer == null) cfg.Printer = new PrinterConfig();
            if (cfg.Printer.PaperWidthMm != 58 && cfg.Printer.PaperWidthMm != 80) cfg.Printer.PaperWidthMm = 58;
            if (cfg.Printer.Copies < 1) cfg.Printer.Copies = 1;
            if (cfg.Printer.Copies > 5) cfg.Printer.Copies = 5;
            if (cfg.DataSources == null) cfg.DataSources = new DataSourceConfig();
            if (cfg.MerchantRoutes == null) cfg.MerchantRoutes = new List<MerchantRouteRule>();
            foreach (MerchantRouteRule r in cfg.MerchantRoutes)
            {
                if (r.MatchCategoryIds == null) r.MatchCategoryIds = new List<int>();
                if (r.MatchCategories == null) r.MatchCategories = new List<string>();
                if (r.MatchKeywords == null) r.MatchKeywords = new List<string>();
                if (r.ExcludeKeywords == null) r.ExcludeKeywords = new List<string>();
                if (r.DisabledItems == null) r.DisabledItems = new List<string>();
                if (r.AllowedSourceStores == null) r.AllowedSourceStores = new List<string>();
                if (r.ShortPrepKeywords == null) r.ShortPrepKeywords = new List<string>();
                if (r.DefaultPrepMinutes < 0) r.DefaultPrepMinutes = 0;
                if (r.ShortPrepMinutes < 0) r.ShortPrepMinutes = 0;
            }
            if (cfg.HeartbeatIntervalSeconds < 5) cfg.HeartbeatIntervalSeconds = 15;
            if (cfg.ReconnectIntervalSeconds < 2) cfg.ReconnectIntervalSeconds = 5;
            if (cfg.OrderTimeoutSeconds < 10) cfg.OrderTimeoutSeconds = 180;
            if (cfg.MerchantRepeatAlertSeconds < 0) cfg.MerchantRepeatAlertSeconds = 0;
            if (cfg.AutoAcceptDelaySeconds < 0) cfg.AutoAcceptDelaySeconds = 0;
            if (cfg.AutoAcceptDelaySeconds > 300) cfg.AutoAcceptDelaySeconds = 300;
            if (string.IsNullOrEmpty(cfg.AutoAcceptStartTime)) cfg.AutoAcceptStartTime = "10:00";
            if (string.IsNullOrEmpty(cfg.AutoAcceptEndTime)) cfg.AutoAcceptEndTime = "22:00";
            if (string.IsNullOrEmpty(cfg.AudioDir)) cfg.AudioDir = "audio";
        }

        /// <summary>
        /// 解析 HH:mm 格式的本地时刻为当天分钟数（0~1439）。
        /// </summary>
        public static bool TryParseTimeOfDayMinutes(string text, out int totalMinutes)
        {
            totalMinutes = 0;
            if (string.IsNullOrEmpty(text)) return false;
            string s = text.Trim();
            string[] parts = s.Split(':');
            if (parts.Length != 2) return false;
            int h, m;
            if (!int.TryParse(parts[0], out h) || !int.TryParse(parts[1], out m)) return false;
            if (h < 0 || h > 23 || m < 0 || m > 59) return false;
            totalMinutes = h * 60 + m;
            return true;
        }

        /// <summary>
        /// 判断指定本地时间是否处于自动接单允许的营业时段内（支持跨零点，如 11:00 至 02:00）。
        /// </summary>
        public static bool IsWithinAutoAcceptSchedule(AppConfig cfg, DateTime now)
        {
            if (cfg == null) return false;
            if (!cfg.AutoAcceptUseSchedule) return true;

            int startMin, endMin;
            if (!TryParseTimeOfDayMinutes(cfg.AutoAcceptStartTime, out startMin) ||
                !TryParseTimeOfDayMinutes(cfg.AutoAcceptEndTime, out endMin))
            {
                return false;
            }
            if (startMin == endMin) return true;

            int nowMin = now.Hour * 60 + now.Minute;
            if (startMin < endMin)
            {
                return nowMin >= startMin && nowMin <= endMin;
            }
            // 跨零点夜宵时段
            return nowMin >= startMin || nowMin <= endMin;
        }
    }
}
