using System;
using System.Globalization;
using System.IO;
using System.Text;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// 线程安全的本地按日滚动文件日志（强制北京时间 UTC+8，自动清理 30 天前旧日志）。
    /// </summary>
    public static class Logger
    {
        private const int RetainDays = 30;
        private static readonly object _sync = new object();
        private static string _logDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logs");
        private static string _lastCleanupDay = "";

        public static void SetLogDirectory(string dir)
        {
            if (!string.IsNullOrEmpty(dir))
            {
                _logDir = dir;
            }
        }

        public static void Info(string message)
        {
            Write("INFO", message);
        }

        public static void Warn(string message)
        {
            Write("WARN", message);
        }

        public static void Error(string message)
        {
            Write("ERROR", message);
        }

        public static void Error(string message, Exception ex)
        {
            if (ex == null)
            {
                Write("ERROR", message);
                return;
            }
            Write("ERROR", message + " | " + ex.GetType().Name + ": " + ex.Message + " | " + ex.StackTrace);
        }

        /// <summary>
        /// 清理指定目录下超过保留天数的按日日志（relay-YYYYMMDD.log），返回实际删除文件数。
        /// </summary>
        public static int CleanupOldLogs(string dir, DateTime bjNow, int retainDays)
        {
            int deleted = 0;
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir) || retainDays <= 0)
            {
                return 0;
            }
            try
            {
                DateTime cutoff = bjNow.Date.AddDays(-retainDays);
                string[] files = Directory.GetFiles(dir, "relay-????????.log");
                foreach (string fp in files)
                {
                    string name = Path.GetFileNameWithoutExtension(fp);
                    if (name == null || name.Length != 14 || !name.StartsWith("relay-", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    string datePart = name.Substring(6, 8);
                    DateTime fileDate;
                    if (DateTime.TryParseExact(datePart, "yyyyMMdd", CultureInfo.InvariantCulture, DateTimeStyles.None, out fileDate))
                    {
                        if (fileDate.Date < cutoff)
                        {
                            try
                            {
                                File.Delete(fp);
                                deleted++;
                            }
                            catch { }
                        }
                    }
                }
            }
            catch { }
            return deleted;
        }

        private static void Write(string level, string message)
        {
            try
            {
                lock (_sync)
                {
                    if (!Directory.Exists(_logDir))
                    {
                        Directory.CreateDirectory(_logDir);
                    }
                    DateTime bjNow = DateTime.UtcNow.AddHours(8);
                    string todayStr = bjNow.ToString("yyyyMMdd");
                    if (!string.Equals(todayStr, _lastCleanupDay, StringComparison.Ordinal))
                    {
                        _lastCleanupDay = todayStr;
                        CleanupOldLogs(_logDir, bjNow, RetainDays);
                    }
                    string fileName = "relay-" + todayStr + ".log";
                    string filePath = Path.Combine(_logDir, fileName);
                    string line = string.Format("[{0}] [{1}] {2}\r\n",
                        bjNow.ToString("yyyy-MM-dd HH:mm:ss.fff"),
                        level,
                        message ?? "");
                    File.AppendAllText(filePath, line, Encoding.UTF8);
                }
            }
            catch
            {
                // 日志写入失败不应影响主业务运行
            }
        }
    }
}
