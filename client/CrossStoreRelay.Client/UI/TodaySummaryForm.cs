using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using CrossStoreRelay.Client.Models;
using CrossStoreRelay.Client.Modules;

namespace CrossStoreRelay.Client.UI
{
    /// <summary>
    /// 客户端「仅当日」流水汇总窗体（严格兼容 Win7 纯 .NET Framework 4.0.0.0）：
    /// - 网吧前台端：按各合作商户独立分组汇总当日已接单笔数与收入余额 + 全店合计 + 可按商户筛选明细；
    /// - 合作商户端：严格隔离，仅显示自己本店当日流水与汇总收入。
    /// 若云端暂时断网，自动回退本机内存中的当日订单统计，绝不崩溃。
    /// </summary>
    public class TodaySummaryForm : Form
    {
        private sealed class MerchantRow
        {
            public string StoreId { get; set; }
            public string MerchantName { get; set; }
            public int AcceptedCount { get; set; }
            public long AcceptedAmountFen { get; set; }
            public int RejectedCount { get; set; }
            public int CancelledCount { get; set; }
            public int PendingCount { get; set; }
        }

        private sealed class OrderRow
        {
            public long CreatedAt { get; set; }
            public string OrderSn { get; set; }
            public string ComputerName { get; set; }
            public string TargetStoreId { get; set; }
            public string MerchantName { get; set; }
            public string ItemsSummary { get; set; }
            public long TotalAmountFen { get; set; }
            public string StatusCode { get; set; }
            public string StatusText { get; set; }
            public string Note { get; set; }
        }

        private sealed class SummarySnapshot
        {
            public string Today { get; set; }
            public string SourceLabel { get; set; }
            public List<MerchantRow> ByMerchant { get; set; }
            public List<OrderRow> Orders { get; set; }
            public int TotalAccepted { get; set; }
            public long TotalAcceptedFen { get; set; }
            public int TotalRejected { get; set; }
            public int TotalCancelled { get; set; }
            public int TotalPending { get; set; }
        }

        private readonly AppConfig _config;
        private readonly OrderingModule _ordering;
        private readonly bool _isMerchant;

        private Label _lblMeta;
        private Label _lblKpiAccepted;
        private Label _lblKpiAmount;
        private Label _lblKpiOther;
        private DataGridView _merchantGrid;
        private DataGridView _orderGrid;
        private Button _btnRefresh;
        private Button _btnShowAll;
        private Label _lblDetailTitle;

        private SummarySnapshot _snapshot;
        private string _filterStoreId = "";
        private volatile bool _loading;

        public TodaySummaryForm(AppConfig config, OrderingModule ordering, bool isMerchant)
        {
            _config = config;
            _ordering = ordering;
            _isMerchant = isMerchant;
            BuildUi();
            Load += delegate(object s, EventArgs e) { TriggerLoad(); };
        }

        private void BuildUi()
        {
            this.Text = _isMerchant
                ? "当日流水汇总（仅本店今日数据）"
                : "当日流水汇总（仅今日 · 分商户独立核算）";
            this.Size = new Size(980, 680);
            this.MinimumSize = new Size(780, 520);
            this.StartPosition = FormStartPosition.CenterParent;
            this.BackColor = Color.FromArgb(241, 245, 249);
            this.Font = new Font("Microsoft YaHei", 9F, FontStyle.Regular);

            // 顶部信息栏
            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 112;
            header.BackColor = _isMerchant ? Color.FromArgb(154, 52, 18) : Color.FromArgb(15, 23, 42);
            header.Padding = new Padding(16, 12, 16, 10);

            Label lblTitle = new Label();
            lblTitle.Left = 16;
            lblTitle.Top = 10;
            lblTitle.AutoSize = true;
            lblTitle.ForeColor = Color.White;
            lblTitle.Font = new Font("Microsoft YaHei", 13.5F, FontStyle.Bold);
            lblTitle.Text = _isMerchant ? "本店当日流水汇总" : "合作商户当日流水汇总（分商户统计）";
            header.Controls.Add(lblTitle);

            _lblMeta = new Label();
            _lblMeta.Left = 16;
            _lblMeta.Top = 38;
            _lblMeta.Width = 920;
            _lblMeta.Height = 20;
            _lblMeta.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            _lblMeta.ForeColor = Color.FromArgb(226, 232, 240);
            _lblMeta.Text = "正在查询今日（北京时间）流水数据...";
            header.Controls.Add(_lblMeta);

            // KPI 卡片
            _lblKpiAmount = MakeKpiBox(header, 16, 62, 260, "今日汇总金额(元)", "¥0.00", Color.FromArgb(254, 243, 199), Color.FromArgb(146, 64, 14));
            _lblKpiAccepted = MakeKpiBox(header, 290, 62, 200, "已接单总笔数", "0 笔", Color.FromArgb(220, 252, 231), Color.FromArgb(22, 101, 52));
            _lblKpiOther = MakeKpiBox(header, 504, 62, 340, "拒单 / 取消 / 待接", "0 / 0 / 0", Color.FromArgb(226, 232, 240), Color.FromArgb(30, 41, 59));

            // 底部操作栏
            Panel footer = new Panel();
            footer.Dock = DockStyle.Bottom;
            footer.Height = 52;
            footer.BackColor = Color.White;
            footer.Padding = new Padding(12, 8, 12, 8);

            _btnRefresh = MakeBtn("刷新今日流水", Color.FromArgb(37, 99, 235), 120);
            _btnRefresh.Left = 12;
            _btnRefresh.Top = 9;
            _btnRefresh.Click += delegate(object s, EventArgs e) { TriggerLoad(); };
            footer.Controls.Add(_btnRefresh);

            Button btnCopy = MakeBtn("复制当日汇总账单", Color.FromArgb(22, 163, 74), 150);
            btnCopy.Left = 142;
            btnCopy.Top = 9;
            btnCopy.Click += OnCopyClick;
            footer.Controls.Add(btnCopy);

            Button btnClose = MakeBtn("关闭", Color.FromArgb(100, 116, 139), 90);
            btnClose.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnClose.Left = footer.Width - 102;
            btnClose.Top = 9;
            btnClose.Click += delegate(object s, EventArgs e) { this.Close(); };
            footer.Controls.Add(btnClose);

            // 中部：分商户汇总表
            Panel pnlMerchant = new Panel();
            pnlMerchant.Dock = DockStyle.Top;
            pnlMerchant.Height = _isMerchant ? 116 : 196;
            pnlMerchant.Padding = new Padding(12, 10, 12, 6);

            Label lblMTitle = new Label();
            lblMTitle.Dock = DockStyle.Top;
            lblMTitle.Height = 24;
            lblMTitle.Font = new Font("Microsoft YaHei", 9.5F, FontStyle.Bold);
            lblMTitle.ForeColor = Color.FromArgb(15, 23, 42);
            lblMTitle.Text = _isMerchant ? "本店当日统计" : "各合作商户当日汇总（点击某行可筛选下方明细）";
            pnlMerchant.Controls.Add(lblMTitle);

            _merchantGrid = new DataGridView();
            _merchantGrid.Dock = DockStyle.Fill;
            _merchantGrid.AllowUserToAddRows = false;
            _merchantGrid.AllowUserToDeleteRows = false;
            _merchantGrid.ReadOnly = true;
            _merchantGrid.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            _merchantGrid.MultiSelect = false;
            _merchantGrid.RowHeadersVisible = false;
            _merchantGrid.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            _merchantGrid.BackgroundColor = Color.White;
            _merchantGrid.RowTemplate.Height = 30;
            _merchantGrid.Columns.Add("MerchantName", "合作商户");
            _merchantGrid.Columns.Add("AcceptedCount", "已接单(笔)");
            _merchantGrid.Columns.Add("AcceptedYuan", "汇总金额(元)");
            _merchantGrid.Columns.Add("RejectedCount", "拒单(笔)");
            _merchantGrid.Columns.Add("CancelledCount", "取消(笔)");
            _merchantGrid.Columns.Add("PendingCount", "待接(笔)");
            _merchantGrid.Columns["MerchantName"].FillWeight = 28;
            _merchantGrid.Columns["AcceptedCount"].FillWeight = 14;
            _merchantGrid.Columns["AcceptedYuan"].FillWeight = 20;
            _merchantGrid.Columns["RejectedCount"].FillWeight = 12;
            _merchantGrid.Columns["CancelledCount"].FillWeight = 12;
            _merchantGrid.Columns["PendingCount"].FillWeight = 14;
            if (!_isMerchant)
            {
                _merchantGrid.CellClick += OnMerchantRowClick;
            }
            pnlMerchant.Controls.Add(_merchantGrid);
            _merchantGrid.BringToFront();

            // 下部：今日订单明细
            Panel pnlDetail = new Panel();
            pnlDetail.Dock = DockStyle.Fill;
            pnlDetail.Padding = new Padding(12, 4, 12, 10);

            Panel detailBar = new Panel();
            detailBar.Dock = DockStyle.Top;
            detailBar.Height = 28;

            _lblDetailTitle = new Label();
            _lblDetailTitle.Left = 0;
            _lblDetailTitle.Top = 5;
            _lblDetailTitle.AutoSize = true;
            _lblDetailTitle.Font = new Font("Microsoft YaHei", 9.5F, FontStyle.Bold);
            _lblDetailTitle.ForeColor = Color.FromArgb(15, 23, 42);
            _lblDetailTitle.Text = "今日订单明细（全部）";
            detailBar.Controls.Add(_lblDetailTitle);

            if (!_isMerchant)
            {
                _btnShowAll = MakeBtn("显示全部商户", Color.FromArgb(71, 85, 105), 110);
                _btnShowAll.Height = 24;
                _btnShowAll.Left = 240;
                _btnShowAll.Top = 1;
                _btnShowAll.Visible = false;
                _btnShowAll.Click += delegate(object s, EventArgs e)
                {
                    _filterStoreId = "";
                    RenderOrders();
                };
                detailBar.Controls.Add(_btnShowAll);
            }

            _orderGrid = new DataGridView();
            _orderGrid.Dock = DockStyle.Fill;
            _orderGrid.AllowUserToAddRows = false;
            _orderGrid.AllowUserToDeleteRows = false;
            _orderGrid.ReadOnly = true;
            _orderGrid.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            _orderGrid.MultiSelect = false;
            _orderGrid.RowHeadersVisible = false;
            _orderGrid.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            _orderGrid.BackgroundColor = Color.White;
            _orderGrid.RowTemplate.Height = 28;
            _orderGrid.Columns.Add("Time", "时间");
            _orderGrid.Columns.Add("Seat", "机位");
            _orderGrid.Columns.Add("Merchant", "合作商户");
            _orderGrid.Columns.Add("Items", "菜品明细");
            _orderGrid.Columns.Add("Amount", "金额(元)");
            _orderGrid.Columns.Add("Status", "状态");
            _orderGrid.Columns.Add("Note", "备注/原因");
            _orderGrid.Columns["Time"].FillWeight = 9;
            _orderGrid.Columns["Seat"].FillWeight = 10;
            _orderGrid.Columns["Merchant"].FillWeight = 14;
            _orderGrid.Columns["Items"].FillWeight = 32;
            _orderGrid.Columns["Amount"].FillWeight = 10;
            _orderGrid.Columns["Status"].FillWeight = 9;
            _orderGrid.Columns["Note"].FillWeight = 16;

            pnlDetail.Controls.Add(_orderGrid);
            pnlDetail.Controls.Add(detailBar);

            this.Controls.Add(pnlDetail);
            this.Controls.Add(pnlMerchant);
            this.Controls.Add(footer);
            this.Controls.Add(header);
        }

        private Label MakeKpiBox(Panel parent, int x, int y, int width, string title, string value, Color bg, Color fg)
        {
            Panel p = new Panel();
            p.Left = x;
            p.Top = y;
            p.Width = width;
            p.Height = 38;
            p.BackColor = bg;

            Label lblT = new Label();
            lblT.Left = 10;
            lblT.Top = 10;
            lblT.AutoSize = true;
            lblT.ForeColor = fg;
            lblT.Font = new Font("Microsoft YaHei", 9F, FontStyle.Regular);
            lblT.Text = title + "：";
            p.Controls.Add(lblT);

            Label lblV = new Label();
            lblV.Left = lblT.Right + 2;
            lblV.Top = 6;
            lblV.AutoSize = true;
            lblV.ForeColor = fg;
            lblV.Font = new Font("Microsoft YaHei", 13F, FontStyle.Bold);
            lblV.Text = value;
            p.Controls.Add(lblV);

            lblT.SizeChanged += delegate { lblV.Left = lblT.Right + 2; };
            lblV.Left = x == 16 ? 128 : (x == 290 ? 108 : 138);

            parent.Controls.Add(p);
            return lblV;
        }

        private Button MakeBtn(string text, Color bg, int width)
        {
            Button b = new Button();
            b.Text = text;
            b.Width = width;
            b.Height = 32;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = bg;
            b.ForeColor = Color.White;
            b.Font = new Font("Microsoft YaHei", 9F, FontStyle.Bold);
            return b;
        }

        private void SafeUi(Action act)
        {
            if (this.IsDisposed || !this.IsHandleCreated) return;
            try
            {
                if (this.InvokeRequired) this.BeginInvoke(act);
                else act();
            }
            catch { }
        }

        private void TriggerLoad()
        {
            if (_loading) return;
            _loading = true;
            _btnRefresh.Enabled = false;
            _lblMeta.Text = "正在从云端拉取今日（北京时间）流水数据...";

            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                SummarySnapshot snap = null;
                string errText = "";
                try
                {
                    snap = FetchFromCloud(out errText);
                }
                catch (Exception ex)
                {
                    errText = ex.Message;
                }
                if (snap == null)
                {
                    snap = BuildLocalFallback(errText);
                }
                SafeUi(delegate()
                {
                    _loading = false;
                    _btnRefresh.Enabled = true;
                    _snapshot = snap;
                    RenderSnapshot();
                });
            });
        }

        private string BuildApiBaseUrl()
        {
            string ws = (_config.PrimaryServerUrl ?? "").Trim();
            if (string.IsNullOrEmpty(ws)) ws = (_config.FallbackServerUrl ?? "").Trim();
            if (string.IsNullOrEmpty(ws)) return "";
            if (ws.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
            {
                ws = "https://" + ws.Substring(6);
            }
            else if (ws.StartsWith("ws://", StringComparison.OrdinalIgnoreCase))
            {
                ws = "http://" + ws.Substring(5);
            }
            int qIdx = ws.IndexOf('?');
            if (qIdx >= 0) ws = ws.Substring(0, qIdx);
            if (ws.EndsWith("/ws", StringComparison.OrdinalIgnoreCase))
            {
                ws = ws.Substring(0, ws.Length - 3);
            }
            return ws.TrimEnd('/');
        }

        private SummarySnapshot FetchFromCloud(out string errText)
        {
            errText = "";
            string baseUrl = BuildApiBaseUrl();
            if (string.IsNullOrEmpty(baseUrl))
            {
                errText = "未配置服务器地址";
                return null;
            }
            string path = _isMerchant ? "/api/merchant/today-summary" : "/api/frontdesk/today-summary";
            string url = baseUrl + path + "?store_id=" + Uri.EscapeDataString(_config.StoreId ?? "");

            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.Timeout = 8000;
            req.ReadWriteTimeout = 8000;
            req.Headers["X-Auth-Token"] = _config.AuthToken ?? "";

            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (Stream stream = resp.GetResponseStream())
            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
            {
                string body = reader.ReadToEnd();
                Dictionary<string, object> root = JsonHelper.DeserializeObject(body);
                if (root == null || !JsonHelper.GetBool(root, "ok", false))
                {
                    errText = root != null ? JsonHelper.GetString(root, "error") : "云端返回格式无效";
                    return null;
                }
                return ParseCloudSnapshot(root);
            }
        }

        private SummarySnapshot ParseCloudSnapshot(Dictionary<string, object> root)
        {
            SummarySnapshot snap = new SummarySnapshot();
            snap.Today = JsonHelper.GetString(root, "today");
            snap.SourceLabel = "云端实时权威数据";
            snap.ByMerchant = new List<MerchantRow>();
            snap.Orders = new List<OrderRow>();

            List<Dictionary<string, object>> mList = JsonHelper.GetDictList(root, "by_merchant");
            foreach (Dictionary<string, object> d in mList)
            {
                MerchantRow mr = new MerchantRow();
                mr.StoreId = JsonHelper.GetString(d, "store_id");
                mr.MerchantName = JsonHelper.GetString(d, "merchant_name");
                if (string.IsNullOrEmpty(mr.MerchantName)) mr.MerchantName = mr.StoreId;
                mr.AcceptedCount = JsonHelper.GetInt(d, "accepted_count", 0);
                mr.AcceptedAmountFen = JsonHelper.GetLong(d, "accepted_amount_fen", 0);
                mr.RejectedCount = JsonHelper.GetInt(d, "rejected_count", 0);
                mr.CancelledCount = JsonHelper.GetInt(d, "cancelled_count", 0);
                mr.PendingCount = JsonHelper.GetInt(d, "pending_count", 0);
                snap.ByMerchant.Add(mr);
            }

            Dictionary<string, object> totals = JsonHelper.GetDict(root, "totals");
            if (totals != null)
            {
                snap.TotalAccepted = JsonHelper.GetInt(totals, "accepted_count", 0);
                snap.TotalAcceptedFen = JsonHelper.GetLong(totals, "accepted_amount_fen", 0);
                snap.TotalRejected = JsonHelper.GetInt(totals, "rejected_count", 0);
                snap.TotalCancelled = JsonHelper.GetInt(totals, "cancelled_count", 0);
                snap.TotalPending = JsonHelper.GetInt(totals, "pending_count", 0);
            }

            List<Dictionary<string, object>> oList = JsonHelper.GetDictList(root, "orders");
            foreach (Dictionary<string, object> o in oList)
            {
                OrderRow orw = new OrderRow();
                orw.CreatedAt = JsonHelper.GetLong(o, "created_at", 0);
                orw.OrderSn = JsonHelper.GetString(o, "order_sn");
                orw.ComputerName = JsonHelper.GetString(o, "computer_name");
                if (string.IsNullOrEmpty(orw.ComputerName)) orw.ComputerName = "吧台";
                orw.TargetStoreId = JsonHelper.GetString(o, "target_store_id");
                orw.MerchantName = JsonHelper.GetString(o, "merchant_name");
                if (string.IsNullOrEmpty(orw.MerchantName)) orw.MerchantName = orw.TargetStoreId;
                orw.TotalAmountFen = JsonHelper.GetLong(o, "total_amount_fen", 0);
                orw.StatusCode = JsonHelper.GetString(o, "status");
                orw.StatusText = FormatStatusText(orw.StatusCode);

                List<Dictionary<string, object>> items = JsonHelper.GetDictList(o, "items");
                StringBuilder isb = new StringBuilder();
                foreach (Dictionary<string, object> it in items)
                {
                    if (isb.Length > 0) isb.Append("、");
                    string nm = JsonHelper.GetString(it, "name");
                    int amt = JsonHelper.GetInt(it, "amount", 1);
                    if (amt <= 0) amt = 1;
                    isb.Append(nm ?? "").Append("x").Append(amt.ToString(CultureInfo.InvariantCulture));
                }
                orw.ItemsSummary = isb.Length > 0 ? isb.ToString() : "（无明细）";

                string note = JsonHelper.GetString(o, "remark");
                string rej = JsonHelper.GetString(o, "reject_reason");
                string can = JsonHelper.GetString(o, "cancel_reason");
                if (string.Equals(orw.StatusCode, "Cancelled", StringComparison.OrdinalIgnoreCase))
                {
                    note = string.IsNullOrEmpty(can) ? "前台取消" : ("取消:" + can);
                }
                else if (string.Equals(orw.StatusCode, "Rejected", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(rej))
                {
                    note = "拒单:" + rej;
                }
                orw.Note = note ?? "";
                snap.Orders.Add(orw);
            }

            return snap;
        }

        private static string GetBeijingDateStr(long unixSec)
        {
            DateTime utc = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(unixSec);
            DateTime bj = utc.AddHours(8);
            return bj.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }

        private static string GetBeijingTimeStr(long unixSec)
        {
            if (unixSec <= 0) return "-";
            DateTime utc = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(unixSec);
            DateTime bj = utc.AddHours(8);
            return bj.ToString("HH:mm", CultureInfo.InvariantCulture);
        }

        private SummarySnapshot BuildLocalFallback(string errReason)
        {
            string today = GetBeijingDateStr(JsonHelper.UnixNow());
            SummarySnapshot snap = new SummarySnapshot();
            snap.Today = today;
            snap.SourceLabel = string.IsNullOrEmpty(errReason)
                ? "离线本地内存统计"
                : ("离线本地统计（云端未连接：" + errReason + "）");
            snap.ByMerchant = new List<MerchantRow>();
            snap.Orders = new List<OrderRow>();

            Dictionary<string, MerchantRow> map = new Dictionary<string, MerchantRow>(StringComparer.OrdinalIgnoreCase);
            List<OrderRecord> all = _ordering.GetAllOrders();
            foreach (OrderRecord r in all)
            {
                if (r == null) continue;
                if (GetBeijingDateStr(r.CreatedAt) != today) continue;
                if (_isMerchant && !string.Equals(r.TargetStoreId, _config.StoreId, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                string mId = string.IsNullOrEmpty(r.TargetStoreId) ? "unknown" : r.TargetStoreId;
                MerchantRow mr;
                if (!map.TryGetValue(mId, out mr))
                {
                    mr = new MerchantRow();
                    mr.StoreId = mId;
                    mr.MerchantName = string.IsNullOrEmpty(r.MerchantName) ? mId : r.MerchantName;
                    map[mId] = mr;
                }

                if (r.Status == OrderStatus.Accepted)
                {
                    mr.AcceptedCount++;
                    mr.AcceptedAmountFen += r.TotalAmountFen;
                    snap.TotalAccepted++;
                    snap.TotalAcceptedFen += r.TotalAmountFen;
                }
                else if (r.Status == OrderStatus.Rejected)
                {
                    mr.RejectedCount++;
                    snap.TotalRejected++;
                }
                else if (r.Status == OrderStatus.Cancelled)
                {
                    mr.CancelledCount++;
                    snap.TotalCancelled++;
                }
                else if (r.Status == OrderStatus.Pending)
                {
                    mr.PendingCount++;
                    snap.TotalPending++;
                }

                OrderRow orw = new OrderRow();
                orw.CreatedAt = r.CreatedAt;
                orw.OrderSn = r.OrderSn ?? "";
                orw.ComputerName = string.IsNullOrEmpty(r.ComputerName) ? "吧台" : r.ComputerName;
                orw.TargetStoreId = mId;
                orw.MerchantName = mr.MerchantName;
                orw.ItemsSummary = r.GetItemsSummary();
                orw.TotalAmountFen = r.TotalAmountFen;
                orw.StatusCode = r.Status.ToString();
                orw.StatusText = r.GetStatusText();
                orw.Note = r.Status == OrderStatus.Cancelled
                    ? ("取消:" + (r.CancelReason ?? "前台取消"))
                    : (r.Status == OrderStatus.Rejected && !string.IsNullOrEmpty(r.RejectReason) ? ("拒单:" + r.RejectReason) : (r.Remark ?? ""));
                snap.Orders.Add(orw);
            }

            foreach (MerchantRow mr in map.Values)
            {
                snap.ByMerchant.Add(mr);
            }
            snap.ByMerchant.Sort(delegate(MerchantRow a, MerchantRow b)
            {
                return b.AcceptedAmountFen.CompareTo(a.AcceptedAmountFen);
            });
            snap.Orders.Sort(delegate(OrderRow a, OrderRow b)
            {
                return b.CreatedAt.CompareTo(a.CreatedAt);
            });
            return snap;
        }

        private static string FormatStatusText(string code)
        {
            if (string.Equals(code, "Accepted", StringComparison.OrdinalIgnoreCase)) return "已接单";
            if (string.Equals(code, "Rejected", StringComparison.OrdinalIgnoreCase)) return "已拒单";
            if (string.Equals(code, "Cancelled", StringComparison.OrdinalIgnoreCase)) return "已取消";
            if (string.Equals(code, "Pending", StringComparison.OrdinalIgnoreCase)) return "待接单";
            return code ?? "-";
        }

        private static string FormatYuan(long fen)
        {
            return (fen / 100.0).ToString("0.00", CultureInfo.InvariantCulture);
        }

        private void RenderSnapshot()
        {
            if (_snapshot == null) return;
            _lblMeta.Text = "账单日期：" + _snapshot.Today + "（严格仅当日） ｜ 数据来源：" + _snapshot.SourceLabel + " ｜ 更新于 " + DateTime.Now.ToString("HH:mm:ss", CultureInfo.InvariantCulture);
            _lblKpiAmount.Text = "¥" + FormatYuan(_snapshot.TotalAcceptedFen);
            _lblKpiAccepted.Text = _snapshot.TotalAccepted.ToString(CultureInfo.InvariantCulture) + " 笔";
            _lblKpiOther.Text = _snapshot.TotalRejected.ToString(CultureInfo.InvariantCulture) + " / "
                + _snapshot.TotalCancelled.ToString(CultureInfo.InvariantCulture) + " / "
                + _snapshot.TotalPending.ToString(CultureInfo.InvariantCulture);

            _merchantGrid.Rows.Clear();
            foreach (MerchantRow mr in _snapshot.ByMerchant)
            {
                int idx = _merchantGrid.Rows.Add(
                    mr.MerchantName,
                    mr.AcceptedCount.ToString(CultureInfo.InvariantCulture),
                    FormatYuan(mr.AcceptedAmountFen),
                    mr.RejectedCount.ToString(CultureInfo.InvariantCulture),
                    mr.CancelledCount.ToString(CultureInfo.InvariantCulture),
                    mr.PendingCount.ToString(CultureInfo.InvariantCulture));
                _merchantGrid.Rows[idx].Tag = mr.StoreId;
            }
            if (!_isMerchant && _snapshot.ByMerchant.Count > 0)
            {
                int totalIdx = _merchantGrid.Rows.Add(
                    "【全部商户合计】",
                    _snapshot.TotalAccepted.ToString(CultureInfo.InvariantCulture),
                    FormatYuan(_snapshot.TotalAcceptedFen),
                    _snapshot.TotalRejected.ToString(CultureInfo.InvariantCulture),
                    _snapshot.TotalCancelled.ToString(CultureInfo.InvariantCulture),
                    _snapshot.TotalPending.ToString(CultureInfo.InvariantCulture));
                _merchantGrid.Rows[totalIdx].Tag = "";
                _merchantGrid.Rows[totalIdx].DefaultCellStyle.BackColor = Color.FromArgb(254, 243, 199);
                _merchantGrid.Rows[totalIdx].DefaultCellStyle.Font = new Font("Microsoft YaHei", 9F, FontStyle.Bold);
            }

            RenderOrders();
        }

        private void OnMerchantRowClick(object sender, DataGridViewCellEventArgs e)
        {
            if (e.RowIndex < 0 || e.RowIndex >= _merchantGrid.Rows.Count) return;
            string sid = _merchantGrid.Rows[e.RowIndex].Tag as string;
            _filterStoreId = sid ?? "";
            RenderOrders();
        }

        private void RenderOrders()
        {
            if (_snapshot == null) return;
            string filterName = "全部";
            if (!string.IsNullOrEmpty(_filterStoreId))
            {
                foreach (MerchantRow mr in _snapshot.ByMerchant)
                {
                    if (string.Equals(mr.StoreId, _filterStoreId, StringComparison.OrdinalIgnoreCase))
                    {
                        filterName = mr.MerchantName;
                        break;
                    }
                }
            }
            _lblDetailTitle.Text = "今日订单明细（" + filterName + "）";
            if (_btnShowAll != null) _btnShowAll.Visible = !string.IsNullOrEmpty(_filterStoreId);

            _orderGrid.Rows.Clear();
            foreach (OrderRow o in _snapshot.Orders)
            {
                if (!string.IsNullOrEmpty(_filterStoreId) &&
                    !string.Equals(o.TargetStoreId, _filterStoreId, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                int idx = _orderGrid.Rows.Add(
                    GetBeijingTimeStr(o.CreatedAt),
                    o.ComputerName,
                    o.MerchantName,
                    o.ItemsSummary,
                    FormatYuan(o.TotalAmountFen),
                    o.StatusText,
                    o.Note);
                if (string.Equals(o.StatusCode, "Accepted", StringComparison.OrdinalIgnoreCase))
                {
                    _orderGrid.Rows[idx].DefaultCellStyle.BackColor = Color.FromArgb(240, 253, 244);
                }
                else if (string.Equals(o.StatusCode, "Pending", StringComparison.OrdinalIgnoreCase))
                {
                    _orderGrid.Rows[idx].DefaultCellStyle.BackColor = Color.FromArgb(254, 249, 195);
                }
                else if (string.Equals(o.StatusCode, "Rejected", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(o.StatusCode, "Cancelled", StringComparison.OrdinalIgnoreCase))
                {
                    _orderGrid.Rows[idx].DefaultCellStyle.BackColor = Color.FromArgb(254, 242, 242);
                }
            }
        }

        private void OnCopyClick(object sender, EventArgs e)
        {
            if (_snapshot == null)
            {
                MessageBox.Show("暂无数据可复制", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            StringBuilder sb = new StringBuilder();
            sb.Append("【").Append(_isMerchant ? "本店当日流水汇总" : "网吧前台 · 合作商户当日流水汇总").Append("】\r\n");
            sb.Append("日期：").Append(_snapshot.Today).Append("（").Append(_snapshot.SourceLabel).Append("）\r\n");
            sb.Append("----------------------------\r\n");
            if (_snapshot.ByMerchant.Count == 0)
            {
                sb.Append("今日暂无订单记录\r\n");
            }
            else
            {
                foreach (MerchantRow mr in _snapshot.ByMerchant)
                {
                    sb.Append(mr.MerchantName).Append("：已接 ")
                      .Append(mr.AcceptedCount.ToString(CultureInfo.InvariantCulture)).Append(" 笔 / 汇总 ¥")
                      .Append(FormatYuan(mr.AcceptedAmountFen))
                      .Append("（拒单 ").Append(mr.RejectedCount.ToString(CultureInfo.InvariantCulture))
                      .Append(" / 取消 ").Append(mr.CancelledCount.ToString(CultureInfo.InvariantCulture))
                      .Append(" / 待接 ").Append(mr.PendingCount.ToString(CultureInfo.InvariantCulture)).Append("）\r\n");
                }
                sb.Append("----------------------------\r\n");
                sb.Append("总合计：已接 ")
                  .Append(_snapshot.TotalAccepted.ToString(CultureInfo.InvariantCulture)).Append(" 笔 / ¥")
                  .Append(FormatYuan(_snapshot.TotalAcceptedFen)).Append("\r\n");
            }
            try
            {
                Clipboard.SetText(sb.ToString());
                MessageBox.Show("当日汇总账单已复制到剪贴板，可直接粘贴发给店长/老板对账。", "复制成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                MessageBox.Show("复制失败：" + ex.Message, "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
    }
}
