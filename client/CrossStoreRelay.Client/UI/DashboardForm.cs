using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.DataSources;
using CrossStoreRelay.Client.Models;
using CrossStoreRelay.Client.Modules;

namespace CrossStoreRelay.Client.UI
{
    /// <summary>
    /// 跨店点单主状态看板窗口（已精简移除呼叫模块，专注第三方点单）：
    /// 黄色 = 已转发/待接单；绿色 = 商家已接单；红色 = 商家已拒单 / 超时报警。
    /// </summary>
    public class DashboardForm : Form
    {
        private readonly CoreService _core;
        private readonly OrderingModule _ordering;
        private readonly MockOrderSource _mockSource;
        private readonly PandaWebLogOrderSource _webReplaySource;
        private readonly bool _isMerchant;

        private Label _lblConn;
        private Label _lblQueue;
        private Label _lblRole;
        private CheckBox _chkAutoStart;
        private CheckBox _chkQuickAutoAccept;
        private bool _suppressAutoAcceptEvent;
        private DataGridView _orderGrid;
        private Label _lblBanner;
        private ComboBox _cboPrinter;
        private Button _btnArchive;
        private Button _btnMarkReady;
        private Button _btnPauseAccept;
        private Timer _pauseUiTimer;
        private CheckBox _chkShowArchived;
        private TodaySummaryForm _todaySummaryForm;
        private readonly Dictionary<string, Form> _activeAvailPopups = new Dictionary<string, Form>(StringComparer.OrdinalIgnoreCase);

        public bool AllowRealClose { get; set; }

        public event Action MinimizedToBall;

        public DashboardForm(CoreService core, OrderingModule ordering, MockOrderSource mockSource, PandaWebLogOrderSource webReplaySource)
        {
            _core = core;
            _ordering = ordering;
            _mockSource = mockSource;
            _webReplaySource = webReplaySource;
            _isMerchant = string.Equals(_core.Config.Role, "merchant", StringComparison.OrdinalIgnoreCase);

            InitializeLayout();
            BindEvents();
            RefreshOrders();
            UpdateConnStatus(_core.IsOnline, _core.IsOnline ? "在线" : "连接中...");
            UpdateQueueCount(_core.OfflineQueue.Count);
        }

        private void InitializeLayout()
        {
            this.Text = _isMerchant
                ? (_core.Config.StoreName + " 接单看板 [" + _core.Config.StoreId + "]")
                : ((string.IsNullOrEmpty(_core.Config.BrandName) ? "跨店点单" : _core.Config.BrandName) + " 前台看板 [" + _core.Config.StoreId + "]");
            this.Size = new Size(1060, 620);
            this.MinimumSize = new Size(900, 480);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.Font = new Font("Microsoft YaHei UI", 9.0f, FontStyle.Regular);
            this.BackColor = Color.FromArgb(248, 250, 252);

            // 顶部状态栏（商户端采用醒目暖橙棕，网吧端采用深蓝灰，一眼区分）
            Panel topPanel = new Panel();
            topPanel.Dock = DockStyle.Top;
            topPanel.Height = 56;
            topPanel.BackColor = _isMerchant ? Color.FromArgb(154, 52, 18) : Color.FromArgb(30, 41, 59);
            topPanel.ForeColor = Color.White;
            topPanel.Padding = new Padding(12, 10, 12, 10);

            _lblRole = new Label();
            _lblRole.AutoSize = true;
            _lblRole.Font = new Font("Microsoft YaHei UI", 10.0f, FontStyle.Bold);
            _lblRole.ForeColor = Color.White;
            _lblRole.Location = new Point(12, 16);
            _lblRole.Text = _isMerchant
                ? (_core.Config.StoreName + " 接单看板 [" + _core.Config.StoreId + "]")
                : ((string.IsNullOrEmpty(_core.Config.BrandName) ? "跨店点单" : _core.Config.BrandName) + " 前台看板 [" + _core.Config.StoreId + "]");
            topPanel.Controls.Add(_lblRole);

            _lblConn = new Label();
            _lblConn.AutoSize = true;
            _lblConn.Location = new Point(360, 18);
            _lblConn.ForeColor = Color.FromArgb(252, 165, 165);
            _lblConn.Text = "● 离线";
            topPanel.Controls.Add(_lblConn);

            _lblQueue = new Label();
            _lblQueue.AutoSize = true;
            _lblQueue.Location = new Point(510, 18);
            _lblQueue.ForeColor = Color.FromArgb(253, 224, 71);
            _lblQueue.Text = "离线队列: 0";
            topPanel.Controls.Add(_lblQueue);

            if (_isMerchant)
            {
                _chkQuickAutoAccept = new CheckBox();
                _chkQuickAutoAccept.AutoSize = true;
                _chkQuickAutoAccept.ForeColor = Color.FromArgb(254, 240, 138);
                _chkQuickAutoAccept.Location = new Point(626, 17);
                _chkQuickAutoAccept.Cursor = Cursors.Hand;
                _chkQuickAutoAccept.CheckedChanged += OnQuickAutoAcceptChanged;
                topPanel.Controls.Add(_chkQuickAutoAccept);
                RefreshQuickAutoAcceptLabel();
            }

            _chkAutoStart = new CheckBox();
            _chkAutoStart.AutoSize = true;
            _chkAutoStart.Text = "开机自启";
            _chkAutoStart.ForeColor = Color.White;
            _chkAutoStart.Location = new Point(_isMerchant ? 828 : 700, 17);
            _chkAutoStart.Checked = AutoStartHelper.IsEnabled(_core.Config.Role, Application.ExecutablePath);
            _chkAutoStart.CheckedChanged += OnAutoStartChanged;
            topPanel.Controls.Add(_chkAutoStart);

            Button btnShrink = new Button();
            btnShrink.Text = "缩为悬浮球";
            btnShrink.Size = new Size(100, 30);
            btnShrink.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnShrink.Location = new Point(this.ClientSize.Width - 116, 12);
            btnShrink.FlatStyle = FlatStyle.Flat;
            btnShrink.BackColor = _isMerchant ? Color.FromArgb(124, 45, 18) : Color.FromArgb(51, 65, 85);
            btnShrink.ForeColor = Color.White;
            btnShrink.Click += delegate(object s, EventArgs e)
            {
                HideToBall();
            };
            topPanel.Controls.Add(btnShrink);

            // 顶部告警提示条
            _lblBanner = new Label();
            _lblBanner.Dock = DockStyle.Top;
            _lblBanner.Height = 28;
            _lblBanner.BackColor = Color.FromArgb(226, 232, 240);
            _lblBanner.ForeColor = Color.FromArgb(30, 41, 59);
            _lblBanner.TextAlign = ContentAlignment.MiddleLeft;
            _lblBanner.Padding = new Padding(12, 0, 12, 0);
            _lblBanner.Text = "黄：待接单　｜　绿：已接单　｜　红：拒单/超时";

            // 工具栏
            Panel toolbar = new Panel();
            toolbar.Dock = DockStyle.Top;
            toolbar.Height = 44;
            toolbar.Padding = new Padding(8, 7, 8, 6);
            toolbar.BackColor = Color.White;

            FlowLayoutPanel flow = new FlowLayoutPanel();
            flow.Dock = DockStyle.Fill;
            flow.FlowDirection = FlowDirection.LeftToRight;
            flow.WrapContents = false;

            if (_isMerchant)
            {
                Button btnAccept = MakeButton("立即接单", Color.FromArgb(22, 163, 74));
                btnAccept.Click += OnAcceptClick;
                flow.Controls.Add(btnAccept);

                Button btnReject = MakeButton("拒单", Color.FromArgb(220, 38, 38));
                btnReject.Click += OnRejectClick;
                flow.Controls.Add(btnReject);

                _btnPauseAccept = MakeButton("暂停接单", Color.FromArgb(153, 27, 27));
                _btnPauseAccept.Click += OnPauseAcceptClick;
                flow.Controls.Add(_btnPauseAccept);

                Button btnReprint = MakeButton("补打小票", Color.FromArgb(14, 116, 144));
                btnReprint.Click += OnReprintClick;
                flow.Controls.Add(btnReprint);

                _btnMarkReady = MakeButton("已出餐", Color.FromArgb(13, 148, 136));
                _btnMarkReady.Visible = _core.Config.EnableOrderReadyNotify;
                _btnMarkReady.Click += OnMarkReadyClick;
                flow.Controls.Add(_btnMarkReady);
            }
            else
            {
                Button btnResend = MakeButton("重发选中订单", Color.FromArgb(217, 119, 6));
                btnResend.Click += OnResendClick;
                flow.Controls.Add(btnResend);

                Button btnCancel = MakeButton("取消订单", Color.FromArgb(190, 18, 60));
                btnCancel.Click += OnCancelOrderClick;
                flow.Controls.Add(btnCancel);

                Button btnRefund = MakeButton("确认已退款", Color.FromArgb(234, 88, 12));
                btnRefund.Click += OnConfirmRefundClick;
                flow.Controls.Add(btnRefund);
            }

            _btnArchive = MakeButton("归档订单", Color.FromArgb(100, 116, 139));
            _btnArchive.Click += OnArchiveToggleClick;
            flow.Controls.Add(_btnArchive);

            Button btnArchiveAll = MakeButton("一键归档已完成", Color.FromArgb(71, 85, 105));
            btnArchiveAll.Click += OnArchiveAllClick;
            flow.Controls.Add(btnArchiveAll);

            _chkShowArchived = new CheckBox();
            _chkShowArchived.Text = "显示已归档(0)";
            _chkShowArchived.AutoSize = true;
            _chkShowArchived.Margin = new Padding(2, 6, 8, 0);
            _chkShowArchived.ForeColor = Color.FromArgb(51, 65, 85);
            _chkShowArchived.CheckedChanged += delegate(object s, EventArgs e)
            {
                RefreshOrders();
            };
            flow.Controls.Add(_chkShowArchived);

            if (_isMerchant)
            {
                _cboPrinter = new ComboBox();
                _cboPrinter.DropDownStyle = ComboBoxStyle.DropDownList;
                _cboPrinter.Width = 158;
                _cboPrinter.Margin = new Padding(2, 3, 8, 0);
                _cboPrinter.Items.Add("<系统默认打印机>");
                List<string> installed = ReceiptPrinter.GetInstalledPrinters();
                foreach (string pn in installed)
                {
                    _cboPrinter.Items.Add(pn);
                }
                string savedPrinter = (_core.Config.Printer != null) ? (_core.Config.Printer.PrinterName ?? "") : "";
                if (!string.IsNullOrEmpty(savedPrinter) && _cboPrinter.Items.Contains(savedPrinter))
                {
                    _cboPrinter.SelectedItem = savedPrinter;
                }
                else
                {
                    _cboPrinter.SelectedIndex = 0;
                }
                _cboPrinter.SelectedIndexChanged += delegate(object s, EventArgs e)
                {
                    string selected = _cboPrinter.SelectedIndex <= 0 ? "" : _cboPrinter.SelectedItem.ToString();
                    _ordering.UpdatePrinterName(selected);
                    _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                    _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                    _lblBanner.Text = "已切换并保存小票打印机：" + (string.IsNullOrEmpty(selected) ? "系统默认打印机" : selected);
                };
                flow.Controls.Add(_cboPrinter);
            }

            Button btnTodaySummary = MakeButton("当日流水", Color.FromArgb(37, 99, 235));
            btnTodaySummary.Click += OnTodaySummaryClick;
            flow.Controls.Add(btnTodaySummary);

            Button btnSettings = MakeButton("系统设置", Color.FromArgb(15, 118, 110));
            btnSettings.Click += OnSettingsClick;
            flow.Controls.Add(btnSettings);

            Button btnRefresh = MakeButton("刷新列表", Color.FromArgb(100, 116, 139));
            btnRefresh.Click += delegate(object s, EventArgs e) { RefreshOrders(); };
            flow.Controls.Add(btnRefresh);

            toolbar.Controls.Add(flow);

            // 订单列表（铺满主区域）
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
            _orderGrid.BorderStyle = BorderStyle.None;
            _orderGrid.RowTemplate.Height = 32;
            try
            {
                System.Reflection.PropertyInfo pi = typeof(DataGridView).GetProperty(
                    "DoubleBuffered",
                    System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
                if (pi != null) pi.SetValue(_orderGrid, true, null);
            }
            catch { }

            _orderGrid.Columns.Add("OrderSn", "订单号");
            _orderGrid.Columns.Add("ComputerName", "机位");
            _orderGrid.Columns.Add("Merchant", "合作商户");
            _orderGrid.Columns.Add("Items", "菜品明细");
            _orderGrid.Columns.Add("PrepTime", "预计出餐");
            _orderGrid.Columns.Add("TotalYuan", "金额(元)");
            _orderGrid.Columns.Add("Status", "状态");
            _orderGrid.Columns.Add("Remark", "备注/拒单或取消原因");
            _orderGrid.Columns.Add("Time", "时间");

            _orderGrid.Columns["OrderSn"].FillWeight = 15;
            _orderGrid.Columns["ComputerName"].FillWeight = 6;
            _orderGrid.Columns["Merchant"].FillWeight = 9;
            _orderGrid.Columns["Items"].FillWeight = 23;
            _orderGrid.Columns["PrepTime"].FillWeight = 8;
            _orderGrid.Columns["TotalYuan"].FillWeight = 7;
            _orderGrid.Columns["Status"].FillWeight = 11;
            _orderGrid.Columns["Remark"].FillWeight = 13;
            _orderGrid.Columns["Time"].FillWeight = 8;
            _orderGrid.SelectionChanged += delegate(object s, EventArgs e)
            {
                UpdateArchiveButtonLabel();
            };

            this.Controls.Add(_orderGrid);
            this.Controls.Add(toolbar);
            this.Controls.Add(_lblBanner);
            this.Controls.Add(topPanel);

            this.FormClosing += OnFormClosing;
        }

        private static Button MakeButton(string text, Color backColor)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.AutoSize = true;
            btn.MinimumSize = new Size(64, 28);
            btn.Padding = new Padding(6, 0, 6, 0);
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderSize = 0;
            btn.BackColor = backColor;
            btn.ForeColor = Color.White;
            btn.Margin = new Padding(0, 0, 6, 0);
            btn.Cursor = Cursors.Hand;
            return btn;
        }

        private void BindEvents()
        {
            _core.ConnectionStateChanged += delegate(bool online, string text)
            {
                UpdateConnStatus(online, text);
            };
            _core.OfflineQueueCountChanged += delegate(int count)
            {
                UpdateQueueCount(count);
            };
            _ordering.OrderChanged += delegate(OrderRecord rec)
            {
                SafeUi(delegate() { RefreshOrders(); });
            };
            if (_isMerchant)
            {
                _ordering.MerchantPauseChanged += delegate()
                {
                    SafeUi(delegate() { RefreshPauseButtonUi(); });
                };
                _pauseUiTimer = new Timer();
                _pauseUiTimer.Interval = 1000;
                _pauseUiTimer.Tick += delegate(object s, EventArgs e) { RefreshPauseButtonUi(); };
                _pauseUiTimer.Start();
            }
            _ordering.CriticalAlert += delegate(string title, OrderRecord rec)
            {
                SafeUi(delegate()
                {
                    _lblBanner.BackColor = Color.FromArgb(254, 202, 202);
                    _lblBanner.ForeColor = Color.FromArgb(153, 27, 27);
                    _lblBanner.Text = "【紧急提醒】" + title + " - 机位：" + (string.IsNullOrEmpty(rec.ComputerName) ? "吧台" : rec.ComputerName) + " | " + rec.GetItemsSummary();
                    PopupAndFocus();
                });
            };
            _ordering.MerchantAvailabilityChanged += delegate(string eventId, string storeId, string merchantName, bool available, string eventKind, string reason)
            {
                SafeUi(delegate()
                {
                    ShowMerchantAvailabilityPopup(eventId, storeId, merchantName, available, eventKind, reason);
                });
            };
            _ordering.PrintFeedback += delegate(string msg)
            {
                SafeUi(delegate()
                {
                    bool isErr = msg != null && (
                        msg.IndexOf("失败", StringComparison.Ordinal) >= 0 ||
                        msg.IndexOf("未找到", StringComparison.Ordinal) >= 0 ||
                        msg.IndexOf("未配置", StringComparison.Ordinal) >= 0);
                    if (isErr)
                    {
                        _lblBanner.BackColor = Color.FromArgb(220, 38, 38);
                        _lblBanner.ForeColor = Color.White;
                        _lblBanner.Text = "【小票打印失败！请检查打印机并点「补打小票」】" + msg;
                        try { System.Media.SystemSounds.Exclamation.Play(); } catch { }
                        PopupAndFocus();
                    }
                    else
                    {
                        _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                        _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                        _lblBanner.Text = "【小票打印】" + msg;
                    }
                });
            };
        }

        private void ShowMerchantAvailabilityPopup(string eventId, string storeId, string merchantName, bool available, string eventKind, string reason)
        {
            string mKey = string.IsNullOrEmpty(storeId) ? (merchantName ?? "default") : storeId;
            string mName = string.IsNullOrEmpty(merchantName) ? "合作商户" : merchantName;
            string timeText = DateTime.Now.ToString("HH:mm:ss");
            string titleText = available
                ? ("【商户已上线/恢复接单】" + mName)
                : ("【商户已下线/停止接单】" + mName);
            string actionHint = available
                ? ("请及时在前台收银系统恢复上架「" + mName + "」相关商品！")
                : ("请立即前往前台收银系统下架「" + mName + "」相关商品，避免顾客下单！");
            string reasonLine = string.IsNullOrEmpty(reason) ? (available ? "已恢复正常接单" : "商户暂停或离线") : reason;

            Form existingPopup;
            if (_activeAvailPopups.TryGetValue(mKey, out existingPopup))
            {
                _activeAvailPopups.Remove(mKey);
                if (existingPopup != null && !existingPopup.IsDisposed)
                {
                    existingPopup.Tag = "ALLOW_CLOSE";
                    try { existingPopup.Close(); } catch { }
                }
            }

            _lblBanner.BackColor = available ? Color.FromArgb(22, 163, 74) : Color.FromArgb(220, 38, 38);
            _lblBanner.ForeColor = Color.White;
            _lblBanner.Text = "【待前台确认】" + titleText + "（" + timeText + "）— " + reasonLine + " | " + actionHint;
            PopupAndFocus();

            Form popup = new Form();
            popup.Text = titleText;
            popup.Width = 560;
            popup.Height = 335;
            popup.StartPosition = FormStartPosition.CenterScreen;
            popup.FormBorderStyle = FormBorderStyle.FixedDialog;
            popup.MaximizeBox = false;
            popup.MinimizeBox = false;
            popup.ControlBox = false;
            popup.TopMost = true;
            popup.ShowInTaskbar = true;
            popup.BackColor = available ? Color.FromArgb(240, 253, 244) : Color.FromArgb(254, 242, 242);

            bool confirmed = false;
            int waitedSec = 0;

            Label lblHead = new Label();
            lblHead.Dock = DockStyle.Top;
            lblHead.Height = 64;
            lblHead.BackColor = available ? Color.FromArgb(22, 163, 74) : Color.FromArgb(220, 38, 38);
            lblHead.ForeColor = Color.White;
            lblHead.TextAlign = ContentAlignment.MiddleCenter;
            lblHead.Font = new Font("Microsoft YaHei", 16F, FontStyle.Bold);
            lblHead.Text = titleText;

            Label lblBody = new Label();
            lblBody.Left = 24;
            lblBody.Top = 78;
            lblBody.Width = 500;
            lblBody.Height = 115;
            lblBody.Font = new Font("Microsoft YaHei", 11.5F, FontStyle.Regular);
            lblBody.ForeColor = available ? Color.FromArgb(20, 83, 45) : Color.FromArgb(127, 29, 29);
            lblBody.Text = "时间：" + timeText + "\r\n原因：" + reasonLine + "\r\n\r\n" + actionHint;

            Label lblWait = new Label();
            lblWait.Left = 24;
            lblWait.Top = 198;
            lblWait.Width = 500;
            lblWait.Height = 24;
            lblWait.TextAlign = ContentAlignment.MiddleCenter;
            lblWait.Font = new Font("Microsoft YaHei", 9.5F, FontStyle.Bold);
            lblWait.ForeColor = available ? Color.FromArgb(21, 128, 61) : Color.FromArgb(185, 28, 28);
            lblWait.Text = "未点击确认前每 30 秒循环播报语音提醒（已等待 0 秒）";

            Timer repeatTimer = new Timer();
            repeatTimer.Interval = 1000;
            repeatTimer.Tick += delegate(object s, EventArgs e)
            {
                if (confirmed || popup.IsDisposed)
                {
                    repeatTimer.Stop();
                    return;
                }
                waitedSec++;
                lblWait.Text = "未点击确认前每 30 秒循环播报语音提醒（已等待 " + waitedSec.ToString(System.Globalization.CultureInfo.InvariantCulture) + " 秒）";
                if (waitedSec % 30 == 0)
                {
                    if (available) _core.Audio.EnqueueMerchantOnline();
                    else _core.Audio.EnqueueMerchantOffline();
                    try
                    {
                        popup.TopMost = true;
                        popup.BringToFront();
                        popup.Activate();
                    }
                    catch { }
                }
            };

            Button btnOk = new Button();
            btnOk.Text = available
                ? "✓ 确认收到！我已去收银系统恢复上架"
                : "✓ 确认收到！我已去收银系统下架商品";
            btnOk.Width = 380;
            btnOk.Height = 48;
            btnOk.Left = 82;
            btnOk.Top = 232;
            btnOk.Font = new Font("Microsoft YaHei", 12F, FontStyle.Bold);
            btnOk.BackColor = available ? Color.FromArgb(21, 128, 61) : Color.FromArgb(185, 28, 28);
            btnOk.ForeColor = Color.White;
            btnOk.FlatStyle = FlatStyle.Flat;
            btnOk.Click += delegate(object s, EventArgs e)
            {
                confirmed = true;
                repeatTimer.Stop();
                repeatTimer.Dispose();
                _ordering.AcknowledgeMerchantAvailability(eventId, storeId, available);
                string doneTime = DateTime.Now.ToString("HH:mm:ss");
                string doneAction = available ? "恢复上架" : "下架商品";
                _lblBanner.BackColor = available ? Color.FromArgb(220, 252, 231) : Color.FromArgb(254, 226, 226);
                _lblBanner.ForeColor = available ? Color.FromArgb(20, 83, 45) : Color.FromArgb(127, 29, 29);
                _lblBanner.Text = "【✓ 前台已确认】" + mName + " " + doneAction + "（" + doneTime + "）";
                _activeAvailPopups.Remove(mKey);
                popup.Close();
            };

            popup.FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                bool allowForce = string.Equals(popup.Tag as string, "ALLOW_CLOSE", StringComparison.Ordinal);
                if (!confirmed && !allowForce && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    return;
                }
                repeatTimer.Stop();
                repeatTimer.Dispose();
                if (_activeAvailPopups.ContainsKey(mKey) && _activeAvailPopups[mKey] == popup)
                {
                    _activeAvailPopups.Remove(mKey);
                }
            };

            popup.Controls.Add(lblHead);
            popup.Controls.Add(lblBody);
            popup.Controls.Add(lblWait);
            popup.Controls.Add(btnOk);

            _activeAvailPopups[mKey] = popup;
            repeatTimer.Start();
            popup.Show(this);
            popup.BringToFront();
            popup.Activate();
        }

        public void PopupAndFocus()
        {
            SafeUi(delegate()
            {
                if (!this.Visible) this.Show();
                if (this.WindowState == FormWindowState.Minimized)
                {
                    this.WindowState = FormWindowState.Normal;
                }
                this.TopMost = true;
                this.BringToFront();
                this.Activate();
                this.TopMost = false;
            });
        }

        private void HideToBall()
        {
            this.Hide();
            Action handler = MinimizedToBall;
            if (handler != null) handler();
        }

        private void UpdateConnStatus(bool online, string text)
        {
            SafeUi(delegate()
            {
                _lblConn.Text = (online ? "● " : "○ ") + (text ?? (online ? "在线" : "离线"));
                _lblConn.ForeColor = online ? Color.FromArgb(134, 239, 172) : Color.FromArgb(252, 165, 165);
            });
        }

        private void UpdateQueueCount(int count)
        {
            SafeUi(delegate()
            {
                _lblQueue.Text = "离线队列: " + count;
            });
        }

        private void RefreshOrders()
        {
            string selectedSn = GetSelectedOrderSn();
            int prevFirstRow = -1;
            try { prevFirstRow = _orderGrid.FirstDisplayedScrollingRowIndex; } catch { }
            bool showArchived = _chkShowArchived != null && _chkShowArchived.Checked;
            List<OrderRecord> list = _ordering.GetVisibleOrders(showArchived);
            int archivedTotal = _ordering.GetArchivedCount();
            if (_chkShowArchived != null)
            {
                _chkShowArchived.Text = "显示已归档(" + archivedTotal + ")";
            }
            _orderGrid.SuspendLayout();
            _orderGrid.Rows.Clear();

            foreach (OrderRecord o in list)
            {
                bool isArchived = _ordering.IsArchived(o.OrderSn);
                string remark = o.Remark ?? "";
                if (o.IsSplitOrder)
                {
                    string tag = "[合单" + o.SplitIndex + "/" + o.SplitTotal + "]";
                    remark = string.IsNullOrEmpty(remark) ? tag : (tag + " " + remark);
                }
                if (o.Status == OrderStatus.Cancelled)
                {
                    string cText = string.IsNullOrEmpty(o.CancelReason) ? "前台取消订单" : o.CancelReason;
                    remark = (string.IsNullOrEmpty(remark) ? "" : (remark + " | ")) + "取消:" + cText;
                }
                else if (!string.IsNullOrEmpty(o.RejectReason))
                {
                    remark = (string.IsNullOrEmpty(remark) ? "" : (remark + " | ")) + "拒单:" + o.RejectReason;
                }
                string statusText = isArchived ? ("[已归档] " + o.GetStatusText()) : o.GetStatusText();
                if (o.Status == OrderStatus.Rejected || o.Status == OrderStatus.Cancelled || o.RefundRequiredFen > 0)
                {
                    long rfFen = o.RefundRequiredFen > 0 ? o.RefundRequiredFen : o.TotalAmountFen;
                    if (rfFen > 0)
                    {
                        statusText += o.RefundConfirmedAt > 0
                            ? " [已退清]"
                            : (" [待退¥" + (rfFen / 100.0m).ToString("0.00") + "]");
                    }
                }

                int rowIdx = _orderGrid.Rows.Add(
                    o.OrderSn,
                    string.IsNullOrEmpty(o.ComputerName) ? "吧台" : o.ComputerName,
                    string.IsNullOrEmpty(o.MerchantName) ? o.TargetStoreId : o.MerchantName,
                    o.GetItemsSummary(),
                    o.GetPrepText(),
                    o.TotalAmountYuan.ToString("0.00"),
                    statusText,
                    remark,
                    JsonHelper.UnixToLocalTime(o.CreatedAt).ToString("HH:mm:ss"));

                DataGridViewRow row = _orderGrid.Rows[rowIdx];
                if (isArchived)
                {
                    row.DefaultCellStyle.BackColor = Color.FromArgb(241, 245, 249);
                    row.DefaultCellStyle.ForeColor = Color.FromArgb(100, 116, 139);
                }
                else if (o.Status == OrderStatus.Accepted)
                {
                    if (o.IsReady)
                    {
                        row.DefaultCellStyle.BackColor = Color.FromArgb(204, 251, 241);
                        row.DefaultCellStyle.ForeColor = Color.FromArgb(17, 94, 89);
                    }
                    else
                    {
                        row.DefaultCellStyle.BackColor = Color.FromArgb(220, 252, 231);
                        row.DefaultCellStyle.ForeColor = Color.FromArgb(20, 83, 45);
                    }
                }
                else if (o.Status == OrderStatus.Cancelled)
                {
                    row.DefaultCellStyle.BackColor = Color.FromArgb(226, 232, 240);
                    row.DefaultCellStyle.ForeColor = Color.FromArgb(159, 18, 57);
                }
                else if (o.Status == OrderStatus.Rejected || o.Status == OrderStatus.Timeout)
                {
                    row.DefaultCellStyle.BackColor = Color.FromArgb(254, 226, 226);
                    row.DefaultCellStyle.ForeColor = Color.FromArgb(127, 29, 29);
                }
                else
                {
                    row.DefaultCellStyle.BackColor = Color.FromArgb(254, 249, 195);
                    row.DefaultCellStyle.ForeColor = Color.FromArgb(113, 63, 18);
                }

                if (!string.IsNullOrEmpty(selectedSn) && o.OrderSn == selectedSn)
                {
                    row.Selected = true;
                }
            }
            if (prevFirstRow >= 0 && prevFirstRow < _orderGrid.Rows.Count)
            {
                try { _orderGrid.FirstDisplayedScrollingRowIndex = prevFirstRow; } catch { }
            }
            _orderGrid.ResumeLayout();
            UpdateArchiveButtonLabel();
        }

        private void UpdateArchiveButtonLabel()
        {
            if (_btnArchive == null) return;
            string sn = GetSelectedOrderSn();
            if (!string.IsNullOrEmpty(sn) && _ordering.IsArchived(sn))
            {
                _btnArchive.Text = "取消归档";
                _btnArchive.BackColor = Color.FromArgb(37, 99, 235);
            }
            else
            {
                _btnArchive.Text = "归档订单";
                _btnArchive.BackColor = Color.FromArgb(100, 116, 139);
            }
        }

        private void OnArchiveToggleClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (_ordering.IsArchived(sn))
            {
                _ordering.UnarchiveOrder(sn);
                _lblBanner.BackColor = Color.FromArgb(219, 234, 254);
                _lblBanner.ForeColor = Color.FromArgb(30, 64, 175);
                _lblBanner.Text = "已取消归档并恢复至主列表：" + sn;
                return;
            }

            string err;
            if (!_ordering.ArchiveOrder(sn, out err))
            {
                MessageBox.Show(err, "暂不能归档", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _lblBanner.BackColor = Color.FromArgb(226, 232, 240);
            _lblBanner.ForeColor = Color.FromArgb(30, 41, 59);
            _lblBanner.Text = "订单已归档隐藏（可勾选「显示已归档」随时查看或恢复）：" + sn;
        }

        private void OnArchiveAllClick(object sender, EventArgs e)
        {
            int cnt = _ordering.ArchiveAllCompleted();
            if (cnt == 0)
            {
                _lblBanner.BackColor = Color.FromArgb(226, 232, 240);
                _lblBanner.ForeColor = Color.FromArgb(30, 41, 59);
                _lblBanner.Text = "当前没有需要归档的已完成订单。";
            }
            else
            {
                _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                _lblBanner.Text = "已一键归档 " + cnt + " 笔已完成订单，列表已清爽！（云端对账数据不受影响）";
            }
        }

        private string GetSelectedOrderSn()
        {
            if (_orderGrid.SelectedRows.Count == 0) return "";
            object val = _orderGrid.SelectedRows[0].Cells["OrderSn"].Value;
            return val != null ? val.ToString() : "";
        }

        private void OnAcceptClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string err;
            if (!_ordering.MerchantRespond(sn, OrderStatus.Accepted, "", out err))
            {
                MessageBox.Show(err, "操作被阻止", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnRejectClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            OrderRecord rec = _ordering.GetOrder(sn);
            if (rec != null && rec.IsTerminal)
            {
                MessageBox.Show("订单已处于终态（" + rec.GetStatusText() + "），禁止重复操作", "防误操作锁", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            string[] presets = new string[]
            {
                "食材售罄",
                "后厨繁忙暂无法出餐",
                "已打烊/暂停接单",
                "该口味暂缺",
                "菜品临时下架"
            };
            string reason = PromptReasonDialog("选择拒单原因", "请选择拒单原因（或选自定义原因填写）：", presets);
            if (reason == null) return;

            string err;
            if (!_ordering.MerchantRespond(sn, OrderStatus.Rejected, reason, out err))
            {
                MessageBox.Show(err, "操作被阻止", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnCancelOrderClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条要取消的订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            OrderRecord rec = _ordering.GetOrder(sn);
            if (rec == null)
            {
                MessageBox.Show("未找到该订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (rec.Status == OrderStatus.Rejected || rec.Status == OrderStatus.Cancelled)
            {
                MessageBox.Show("订单已处于「" + rec.GetStatusText() + "」状态，无需再取消", "防误操作锁", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (rec.Status == OrderStatus.Accepted)
            {
                DialogResult confirm = MessageBox.Show(
                    "注意：合作商户已接单！\r\n确定要向商户强推取消指令吗？（单号：" + sn + "）\r\n取消后请同时确认后厨已停止制作。",
                    "二次确认：取消已接单",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning);
                if (confirm != DialogResult.Yes) return;
            }

            string[] presets = new string[]
            {
                "顾客点错了 / 选错菜",
                "顾客临时离开 / 不点了",
                "菜品沟通有误",
                "重复下单",
                "超时未接取消"
            };
            string reason = PromptReasonDialog("前台取消订单", "请选择取消原因（或选自定义原因填写）：", presets);
            if (reason == null) return;

            string err;
            if (!_ordering.FrontdeskCancelOrder(sn, reason, out err))
            {
                MessageBox.Show(err, "取消失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _lblBanner.BackColor = Color.FromArgb(226, 232, 240);
            _lblBanner.ForeColor = Color.FromArgb(159, 18, 57);
            _lblBanner.Text = "已发起强制取消：" + sn + "（原因：" + reason + "）";
        }

        private void OnReprintClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            OrderRecord rec = _ordering.GetOrder(sn);
            if (rec != null)
            {
                _ordering.PrintOrderAsync(rec);
            }
        }

        private void OnMarkReadyClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string err;
            if (!_ordering.MerchantMarkReady(sn, out err))
            {
                MessageBox.Show(err, "无法标记已出餐", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _lblBanner.BackColor = Color.FromArgb(204, 251, 241);
            _lblBanner.ForeColor = Color.FromArgb(17, 94, 89);
            _lblBanner.Text = "已通知前台出餐自提：" + sn;
        }

        private void OnConfirmRefundClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条待退款订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string err;
            if (!_ordering.FrontdeskConfirmRefund(sn, out err))
            {
                MessageBox.Show(err, "无法核销退款", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
            _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
            _lblBanner.Text = "已核销顾客退款：" + sn;
        }

        private void OnResendClick(object sender, EventArgs e)
        {
            string sn = GetSelectedOrderSn();
            if (string.IsNullOrEmpty(sn))
            {
                MessageBox.Show("请先选择一条订单", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (!_ordering.ResendOrder(sn))
            {
                MessageBox.Show("订单已完结或不存在，无法重发", "防误操作锁", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnTodaySummaryClick(object sender, EventArgs e)
        {
            if (_todaySummaryForm != null && !_todaySummaryForm.IsDisposed)
            {
                _todaySummaryForm.WindowState = FormWindowState.Normal;
                _todaySummaryForm.BringToFront();
                _todaySummaryForm.Activate();
                return;
            }
            _todaySummaryForm = new TodaySummaryForm(_core.Config, _ordering, _isMerchant);
            if (this.Icon != null) _todaySummaryForm.Icon = this.Icon;
            _todaySummaryForm.FormClosed += delegate { _todaySummaryForm = null; };
            _todaySummaryForm.Show(this);
        }

        private void OnSettingsClick(object sender, EventArgs e)
        {
            Action onTestAudio = delegate()
            {
                _core.Audio.EnqueueNewOrder();
                _core.Audio.EnqueueMerchantAccepted();
                _core.Audio.EnqueueMerchantRejected();
            };
            Action<PrinterConfig, string> onTestPrint = delegate(PrinterConfig previewCfg, string storeTitle)
            {
                System.Threading.ThreadPool.QueueUserWorkItem(delegate(object state)
                {
                    string prtErr;
                    string title = string.IsNullOrEmpty(storeTitle) ? _core.Config.StoreName : storeTitle;
                    bool ok = ReceiptPrinter.PrintTestTicket(previewCfg, title, out prtErr);
                    SafeUi(delegate()
                    {
                        if (ok)
                        {
                            _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                            _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                            _lblBanner.Text = "【小票打印】测试页已发送至打印机。";
                            MessageBox.Show("测试页已发送至打印机！请检查出纸是否对齐。", "打印测试", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }
                        else
                        {
                            _lblBanner.BackColor = Color.FromArgb(254, 226, 226);
                            _lblBanner.ForeColor = Color.FromArgb(127, 29, 29);
                            _lblBanner.Text = "【小票打印】" + prtErr;
                            MessageBox.Show(prtErr, "打印测试失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        }
                    });
                });
            };

            using (SettingsForm dlg = new SettingsForm(_core.Config, onTestAudio, onTestPrint))
            {
                if (this.Icon != null) dlg.Icon = this.Icon;
                if (dlg.ShowDialog(this) != DialogResult.OK || dlg.ResultConfig == null) return;

                bool todayLogFound;
                string err;
                if (!_ordering.SaveAndApplyFullConfig(dlg.ResultConfig, _webReplaySource, out todayLogFound, out err))
                {
                    MessageBox.Show(err, "保存失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                // 刷新标题与顶部状态
                string titleText = _isMerchant
                    ? (_core.Config.StoreName + " 接单看板 [" + _core.Config.StoreId + "]")
                    : ((string.IsNullOrEmpty(_core.Config.BrandName) ? "跨店点单" : _core.Config.BrandName) + " 前台看板 [" + _core.Config.StoreId + "]");
                this.Text = titleText;
                _lblRole.Text = titleText;
                RefreshQuickAutoAcceptLabel();
                if (_btnMarkReady != null)
                {
                    _btnMarkReady.Visible = _core.Config.EnableOrderReadyNotify;
                }

                if (_cboPrinter != null)
                {
                    string pn = (_core.Config.Printer != null) ? (_core.Config.Printer.PrinterName ?? "") : "";
                    if (!string.IsNullOrEmpty(pn) && _cboPrinter.Items.Contains(pn))
                    {
                        _cboPrinter.SelectedItem = pn;
                    }
                    else
                    {
                        _cboPrinter.SelectedIndex = 0;
                    }
                }

                if (!_isMerchant && _webReplaySource != null)
                {
                    if (!_core.Config.DataSources.EnablePandaWebLog)
                    {
                        _lblBanner.BackColor = Color.FromArgb(254, 249, 195);
                        _lblBanner.ForeColor = Color.FromArgb(113, 63, 18);
                        _lblBanner.Text = "设置已保存：已暂停熊猫点餐日志监听。";
                    }
                    else if (todayLogFound)
                    {
                        _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                        _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                        _lblBanner.Text = "设置已生效！已绑定并找到今日日志：" + _webReplaySource.GetTodayLogPath();
                    }
                    else
                    {
                        _lblBanner.BackColor = Color.FromArgb(254, 249, 195);
                        _lblBanner.ForeColor = Color.FromArgb(113, 63, 18);
                        _lblBanner.Text = "设置已生效！已保存目录，当前尚未找到今日文件，生成后将自动监听：" + _webReplaySource.GetTodayLogPath();
                    }
                }
                else
                {
                    _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                    _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                    _lblBanner.Text = "设置已保存并实时生效！";
                }
            }
        }

        private void RefreshQuickAutoAcceptLabel()
        {
            if (_chkQuickAutoAccept == null) return;
            _suppressAutoAcceptEvent = true;
            _chkQuickAutoAccept.Checked = _core.Config.AutoAcceptEnabled;
            int delay = _core.Config.AutoAcceptDelaySeconds;
            if (_core.Config.AutoAcceptUseSchedule)
            {
                _chkQuickAutoAccept.Text = string.Format("自动接单({0}-{1})", _core.Config.AutoAcceptStartTime, _core.Config.AutoAcceptEndTime);
            }
            else if (delay <= 0)
            {
                _chkQuickAutoAccept.Text = "自动接单(立即)";
            }
            else
            {
                _chkQuickAutoAccept.Text = "自动接单(" + delay + "秒)";
            }
            _suppressAutoAcceptEvent = false;
        }

        private void OnQuickAutoAcceptChanged(object sender, EventArgs e)
        {
            if (_suppressAutoAcceptEvent) return;
            bool enabled = _chkQuickAutoAccept.Checked;
            _ordering.SetAutoAcceptEnabled(enabled);
            _lblBanner.BackColor = enabled ? Color.FromArgb(220, 252, 231) : Color.FromArgb(226, 232, 240);
            _lblBanner.ForeColor = enabled ? Color.FromArgb(20, 83, 45) : Color.FromArgb(30, 41, 59);
            if (enabled)
            {
                string ruleDesc = _core.Config.AutoAcceptUseSchedule
                    ? ("限定时段 " + _core.Config.AutoAcceptStartTime + "-" + _core.Config.AutoAcceptEndTime + "，")
                    : "";
                string delayDesc = _core.Config.AutoAcceptDelaySeconds <= 0
                    ? "来单立即接单"
                    : ("延迟 " + _core.Config.AutoAcceptDelaySeconds + " 秒接单");
                _lblBanner.Text = "已开启自动接单：" + ruleDesc + delayDesc + "。";
            }
            else
            {
                _lblBanner.Text = "已取消自动接单，恢复为人工点击接单。";
            }
        }

        private void RefreshPauseButtonUi()
        {
            if (_btnPauseAccept == null) return;
            bool paused = _ordering.IsMerchantPaused;
            if (!paused)
            {
                _btnPauseAccept.Text = "暂停接单";
                _btnPauseAccept.BackColor = Color.FromArgb(153, 27, 27);
                return;
            }
            if (_ordering.MerchantPauseMode == "timed")
            {
                long rem = _ordering.MerchantPauseUntil - JsonHelper.UnixNow();
                if (rem < 0) rem = 0;
                long mins = rem / 60;
                long secs = rem % 60;
                _btnPauseAccept.Text = string.Format("恢复接单({0}:{1:00})", mins, secs);
            }
            else
            {
                _btnPauseAccept.Text = "已停单(点恢复)";
            }
            _btnPauseAccept.BackColor = Color.FromArgb(22, 163, 74);
        }

        private void OnPauseAcceptClick(object sender, EventArgs e)
        {
            if (_ordering.IsMerchantPaused)
            {
                _ordering.UpdateMerchantPause("open", 0, "minute", "");
                _lblBanner.BackColor = Color.FromArgb(220, 252, 231);
                _lblBanner.ForeColor = Color.FromArgb(20, 83, 45);
                _lblBanner.Text = "已恢复正常接单。";
                return;
            }

            using (Form dlg = new Form())
            {
                dlg.Text = "暂停 / 拒绝接单设置";
                dlg.Size = new Size(410, 310);
                dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
                dlg.StartPosition = FormStartPosition.CenterParent;
                dlg.MaximizeBox = false;
                dlg.MinimizeBox = false;
                dlg.Font = new Font("Microsoft YaHei UI", 9.0f);

                RadioButton rbTimed = new RadioButton();
                rbTimed.Text = "定时暂停（到期自动恢复接单）";
                rbTimed.AutoSize = true;
                rbTimed.Checked = true;
                rbTimed.Location = new Point(18, 16);
                dlg.Controls.Add(rbTimed);

                NumericUpDown numVal = new NumericUpDown();
                numVal.Minimum = 1;
                numVal.Maximum = 1440;
                numVal.Value = 30;
                numVal.Location = new Point(38, 80);
                numVal.Size = new Size(76, 26);
                dlg.Controls.Add(numVal);

                ComboBox cboUnit = new ComboBox();
                cboUnit.DropDownStyle = ComboBoxStyle.DropDownList;
                cboUnit.Items.Add("分钟");
                cboUnit.Items.Add("小时");
                cboUnit.SelectedIndex = 0;
                cboUnit.Location = new Point(124, 80);
                cboUnit.Size = new Size(80, 26);
                dlg.Controls.Add(cboUnit);

                int[] qMins = new int[] { 15, 30, 60, 120 };
                string[] qLabels = new string[] { "15分", "30分", "1小时", "2小时" };
                for (int i = 0; i < qMins.Length; i++)
                {
                    int mv = qMins[i];
                    Button qb = new Button();
                    qb.Text = qLabels[i];
                    qb.Location = new Point(38 + i * 74, 44);
                    qb.Size = new Size(66, 26);
                    qb.Click += delegate(object s2, EventArgs e2)
                    {
                        rbTimed.Checked = true;
                        if (mv >= 60 && mv % 60 == 0) { numVal.Value = mv / 60; cboUnit.SelectedIndex = 1; }
                        else { numVal.Value = mv; cboUnit.SelectedIndex = 0; }
                    };
                    dlg.Controls.Add(qb);
                }

                RadioButton rbManual = new RadioButton();
                rbManual.Text = "完全拒绝接单（直到手动点「恢复接单」）";
                rbManual.AutoSize = true;
                rbManual.Location = new Point(18, 120);
                dlg.Controls.Add(rbManual);

                Label lblR = new Label();
                lblR.Text = "暂停原因（同步显示给前台）：";
                lblR.AutoSize = true;
                lblR.Location = new Point(18, 156);
                dlg.Controls.Add(lblR);

                ComboBox cboReason = new ComboBox();
                cboReason.DropDownStyle = ComboBoxStyle.DropDown;
                cboReason.Items.AddRange(new string[] { "高峰期繁忙，暂不接单", "后厨备餐积压", "今日已打烊" });
                cboReason.Text = "高峰期繁忙，暂不接单";
                cboReason.Location = new Point(18, 180);
                cboReason.Size = new Size(354, 26);
                dlg.Controls.Add(cboReason);

                Button btnOk = new Button();
                btnOk.Text = "确认暂停接单";
                btnOk.BackColor = Color.FromArgb(185, 28, 28);
                btnOk.ForeColor = Color.White;
                btnOk.FlatStyle = FlatStyle.Flat;
                btnOk.Location = new Point(186, 224);
                btnOk.Size = new Size(106, 30);
                btnOk.DialogResult = DialogResult.OK;
                dlg.Controls.Add(btnOk);

                Button btnCancel = new Button();
                btnCancel.Text = "取消";
                btnCancel.Location = new Point(300, 224);
                btnCancel.Size = new Size(72, 30);
                btnCancel.DialogResult = DialogResult.Cancel;
                dlg.Controls.Add(btnCancel);

                dlg.AcceptButton = btnOk;
                dlg.CancelButton = btnCancel;
                if (dlg.ShowDialog(this) != DialogResult.OK) return;

                string reason = (cboReason.Text ?? "").Trim();
                if (rbManual.Checked)
                {
                    _ordering.UpdateMerchantPause("manual", 0, "minute", reason);
                    _lblBanner.BackColor = Color.FromArgb(254, 202, 202);
                    _lblBanner.ForeColor = Color.FromArgb(153, 27, 27);
                    _lblBanner.Text = "已完全停止接单，新订单将自动拒单；恢复请点击「已停单(点恢复)」。";
                }
                else
                {
                    string unit = cboUnit.SelectedIndex == 1 ? "hour" : "minute";
                    int dv = (int)numVal.Value;
                    _ordering.UpdateMerchantPause("timed", dv, unit, reason);
                    _lblBanner.BackColor = Color.FromArgb(254, 202, 202);
                    _lblBanner.ForeColor = Color.FromArgb(153, 27, 27);
                    _lblBanner.Text = "已开启定时暂停接单：" + dv + (unit == "hour" ? " 小时" : " 分钟") + "，到期将自动恢复。";
                }
            }
        }

        private void OnAutoStartChanged(object sender, EventArgs e)
        {
            AutoStartHelper.SetEnabled(_core.Config.Role, _chkAutoStart.Checked, Application.ExecutablePath);
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            if (!AllowRealClose && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToBall();
            }
        }

        private void SafeUi(Action action)
        {
            if (this.IsDisposed) return;
            if (this.InvokeRequired)
            {
                if (this.IsHandleCreated)
                {
                    this.BeginInvoke(action);
                }
            }
            else
            {
                action();
            }
        }

        private static string PromptReasonDialog(string title, string labelText, string[] presets)
        {
            using (Form dlg = new Form())
            {
                dlg.Text = title;
                dlg.Size = new Size(380, 200);
                dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
                dlg.StartPosition = FormStartPosition.CenterParent;
                dlg.MaximizeBox = false;
                dlg.MinimizeBox = false;
                dlg.Font = new Font("Microsoft YaHei UI", 9.0f, FontStyle.Regular);

                Label lbl = new Label();
                lbl.Text = labelText;
                lbl.Location = new Point(16, 14);
                lbl.AutoSize = true;

                ComboBox cbo = new ComboBox();
                cbo.DropDownStyle = ComboBoxStyle.DropDownList;
                cbo.Location = new Point(16, 40);
                cbo.Width = 330;
                if (presets != null)
                {
                    foreach (string p in presets) cbo.Items.Add(p);
                }
                cbo.Items.Add("自定义原因...");
                cbo.SelectedIndex = 0;

                TextBox tb = new TextBox();
                tb.Location = new Point(16, 74);
                tb.Width = 330;
                tb.Enabled = false;
                tb.Text = "";

                cbo.SelectedIndexChanged += delegate(object s, EventArgs e)
                {
                    bool isCustom = (cbo.SelectedIndex == cbo.Items.Count - 1);
                    tb.Enabled = isCustom;
                    if (isCustom) tb.Focus();
                };

                Button ok = new Button();
                ok.Text = "确定";
                ok.DialogResult = DialogResult.OK;
                ok.Location = new Point(186, 114);

                Button cancel = new Button();
                cancel.Text = "取消";
                cancel.DialogResult = DialogResult.Cancel;
                cancel.Location = new Point(271, 114);

                dlg.Controls.Add(lbl);
                dlg.Controls.Add(cbo);
                dlg.Controls.Add(tb);
                dlg.Controls.Add(ok);
                dlg.Controls.Add(cancel);
                dlg.AcceptButton = ok;
                dlg.CancelButton = cancel;

                while (true)
                {
                    if (dlg.ShowDialog() != DialogResult.OK) return null;
                    bool isCustom = (cbo.SelectedIndex == cbo.Items.Count - 1);
                    string val = isCustom ? tb.Text.Trim() : (cbo.SelectedItem != null ? cbo.SelectedItem.ToString() : "");
                    if (!string.IsNullOrEmpty(val)) return val;
                    MessageBox.Show("请填写自定义原因", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            }
        }
    }
}
