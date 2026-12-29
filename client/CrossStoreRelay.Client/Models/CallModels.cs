using System.Collections.Generic;

namespace CrossStoreRelay.Client.Models
{
    /// <summary>
    /// 网吧现场呼叫记录模型。
    /// </summary>
    public class CallRecord
    {
        public string CallId { get; set; }
        public string StoreId { get; set; }
        public string Host { get; set; }
        public string Role { get; set; }
        public string Title { get; set; }
        public long CreatedAt { get; set; }
        public bool Handled { get; set; }
        public string SourceName { get; set; }

        public CallRecord()
        {
            CallId = "";
            StoreId = "";
            Host = "";
            Role = "";
            Title = "";
            CreatedAt = JsonHelper.UnixNow();
            Handled = false;
            SourceName = "";
        }

        public Dictionary<string, object> ToPayload()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["call_id"] = CallId ?? "";
            d["host"] = Host ?? "";
            d["role"] = Role ?? "";
            d["title"] = Title ?? "";
            d["created_at"] = CreatedAt;
            d["handled"] = Handled;
            return d;
        }

        public static CallRecord FromPayload(Dictionary<string, object> dict)
        {
            CallRecord c = new CallRecord();
            c.CallId = JsonHelper.GetString(dict, "call_id");
            c.Host = JsonHelper.GetString(dict, "host");
            c.Role = JsonHelper.GetString(dict, "role");
            c.Title = JsonHelper.GetString(dict, "title");
            c.CreatedAt = JsonHelper.GetLong(dict, "created_at", JsonHelper.UnixNow());
            c.Handled = JsonHelper.GetBool(dict, "handled", false);
            return c;
        }
    }
}
