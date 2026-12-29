using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Web.Script.Serialization;

namespace CrossStoreRelay.Client.Models
{
    /// <summary>
    /// 前后端通用 JSON 通信信封。
    /// </summary>
    public class ProtocolMessage
    {
        public string msg_id { get; set; }
        public string type { get; set; }
        public string store_id { get; set; }
        public string source_store_id { get; set; }
        public string target_store_id { get; set; }
        public string role { get; set; }
        public long timestamp { get; set; }
        public Dictionary<string, object> payload { get; set; }

        public ProtocolMessage()
        {
            msg_id = Guid.NewGuid().ToString("N");
            type = "";
            store_id = "";
            source_store_id = "";
            target_store_id = "";
            role = "";
            timestamp = JsonHelper.UnixNow();
            payload = new Dictionary<string, object>();
        }

        public static ProtocolMessage Create(string type, string storeId, string role, Dictionary<string, object> payload)
        {
            ProtocolMessage m = new ProtocolMessage();
            m.type = type ?? "";
            m.store_id = storeId ?? "";
            m.source_store_id = storeId ?? "";
            m.role = role ?? "";
            m.payload = payload != null ? payload : new Dictionary<string, object>();
            return m;
        }

        public string ToJson()
        {
            return JsonHelper.Serialize(this);
        }

        public static ProtocolMessage FromJson(string json)
        {
            Dictionary<string, object> dict = JsonHelper.DeserializeObject(json);
            if (dict == null) return null;

            ProtocolMessage m = new ProtocolMessage();
            m.msg_id = JsonHelper.GetString(dict, "msg_id");
            m.type = JsonHelper.GetString(dict, "type");
            m.store_id = JsonHelper.GetString(dict, "store_id");
            m.source_store_id = JsonHelper.GetString(dict, "source_store_id");
            m.target_store_id = JsonHelper.GetString(dict, "target_store_id");
            m.role = JsonHelper.GetString(dict, "role");
            m.timestamp = JsonHelper.GetLong(dict, "timestamp", JsonHelper.UnixNow());
            m.payload = JsonHelper.GetDict(dict, "payload");
            return m;
        }
    }

    /// <summary>
    /// 基于 .NET Framework 内置 JavaScriptSerializer 的零依赖 JSON 辅助工具。
    /// </summary>
    public static class JsonHelper
    {
        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            s.MaxJsonLength = 32 * 1024 * 1024;
            return s;
        }

        public static string Serialize(object obj)
        {
            return CreateSerializer().Serialize(obj);
        }

        /// <summary>
        /// 轻量 JSON 美化输出，用于生成可读的默认 config.json。
        /// </summary>
        public static string SerializePretty(object obj)
        {
            string json = Serialize(obj);
            StringBuilder sb = new StringBuilder(json.Length * 2);
            bool inQuotes = false;
            bool escaped = false;
            int indent = 0;

            for (int i = 0; i < json.Length; i++)
            {
                char ch = json[i];
                if (escaped)
                {
                    sb.Append(ch);
                    escaped = false;
                    continue;
                }
                if (ch == '\\' && inQuotes)
                {
                    sb.Append(ch);
                    escaped = true;
                    continue;
                }
                if (ch == '"')
                {
                    inQuotes = !inQuotes;
                    sb.Append(ch);
                    continue;
                }
                if (inQuotes)
                {
                    sb.Append(ch);
                    continue;
                }

                if (ch == '{' || ch == '[')
                {
                    sb.Append(ch);
                    indent++;
                    sb.Append("\r\n");
                    sb.Append(new string(' ', indent * 2));
                }
                else if (ch == '}' || ch == ']')
                {
                    indent--;
                    if (indent < 0) indent = 0;
                    sb.Append("\r\n");
                    sb.Append(new string(' ', indent * 2));
                    sb.Append(ch);
                }
                else if (ch == ',')
                {
                    sb.Append(ch);
                    sb.Append("\r\n");
                    sb.Append(new string(' ', indent * 2));
                }
                else if (ch == ':')
                {
                    sb.Append(": ");
                }
                else if (!char.IsWhiteSpace(ch))
                {
                    sb.Append(ch);
                }
            }
            return sb.ToString();
        }

        public static T Deserialize<T>(string json) where T : class
        {
            if (string.IsNullOrEmpty(json)) return null;
            return CreateSerializer().Deserialize<T>(json);
        }

        public static Dictionary<string, object> DeserializeObject(string json)
        {
            if (string.IsNullOrEmpty(json)) return null;
            object raw = CreateSerializer().DeserializeObject(json);
            return raw as Dictionary<string, object>;
        }

        public static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return "";
            return Convert.ToString(dict[key], CultureInfo.InvariantCulture);
        }

        public static int GetInt(Dictionary<string, object> dict, string key, int defaultValue)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return defaultValue;
            int val;
            if (int.TryParse(Convert.ToString(dict[key], CultureInfo.InvariantCulture), NumberStyles.Any, CultureInfo.InvariantCulture, out val))
            {
                return val;
            }
            return defaultValue;
        }

        public static long GetLong(Dictionary<string, object> dict, string key, long defaultValue)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return defaultValue;
            long val;
            if (long.TryParse(Convert.ToString(dict[key], CultureInfo.InvariantCulture), NumberStyles.Any, CultureInfo.InvariantCulture, out val))
            {
                return val;
            }
            return defaultValue;
        }

        public static bool GetBool(Dictionary<string, object> dict, string key, bool defaultValue)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return defaultValue;
            if (dict[key] is bool) return (bool)dict[key];
            bool val;
            if (bool.TryParse(Convert.ToString(dict[key], CultureInfo.InvariantCulture), out val))
            {
                return val;
            }
            return defaultValue;
        }

        public static Dictionary<string, object> GetDict(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return new Dictionary<string, object>();
            Dictionary<string, object> sub = dict[key] as Dictionary<string, object>;
            return sub != null ? sub : new Dictionary<string, object>();
        }

        public static List<Dictionary<string, object>> GetDictList(Dictionary<string, object> dict, string key)
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return list;

            object[] arr = dict[key] as object[];
            if (arr != null)
            {
                foreach (object item in arr)
                {
                    Dictionary<string, object> sub = item as Dictionary<string, object>;
                    if (sub != null) list.Add(sub);
                }
                return list;
            }

            ArrayList al = dict[key] as ArrayList;
            if (al != null)
            {
                foreach (object item in al)
                {
                    Dictionary<string, object> sub = item as Dictionary<string, object>;
                    if (sub != null) list.Add(sub);
                }
            }
            return list;
        }

        public static long UnixNow()
        {
            DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
            return (long)(DateTime.UtcNow - epoch).TotalSeconds;
        }

        /// <summary>
        /// 获取当前北京时间（UTC+8），彻底脱离电脑本地时区设置。
        /// </summary>
        public static DateTime BeijingNow()
        {
            return DateTime.UtcNow.AddHours(8);
        }

        /// <summary>
        /// 将 Unix 秒级时间戳统一转换为北京时间（UTC+8），彻底脱离电脑本地时区设置。
        /// </summary>
        public static DateTime UnixToLocalTime(long unixSeconds)
        {
            DateTime epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
            if (unixSeconds <= 0) return BeijingNow();
            return DateTime.SpecifyKind(epoch.AddSeconds(unixSeconds).AddHours(8), DateTimeKind.Unspecified);
        }
    }
}
