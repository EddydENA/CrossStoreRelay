using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;
using System.Text;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.DataSources;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.UI
{
    /// <summary>
    /// 通用可视化系统设置窗口（彻底告别手改 config.json）。
    /// 支持点选熊猫日志文件夹、修改服务器连接、语音开关、催单间隔及 58mm/80mm 打印机配置，保存即热生效。
    /// </summary>
    public class SettingsForm : Form
    {
        private readonly AppConfig _sourceConfig;
        private readonly bool _isMerchant;
        private readonly Action _onTestAudio;
        private readonly Action<PrinterConfig, string> _onTestPrint;

        private TextBox _txtStoreName;
        private TextBox _txtStoreId;
        private TextBox _txtPrimaryUrl;
        private TextBox _txtFallbackUrl;
        private TextBox _txtToken;
        private CheckBox _chkShowToken;

        private CheckBox _chkEnableWebLog;
        private TextBox _txtWebLogDir;
        private TextBox _txtWebLogPattern;
        private NumericUpDown _numTimeoutSec;
        private CheckBox _chkEnableTcp9100;

        private CheckBox _chkEnableAudio;
        private NumericUpDown _numRepeatSec;
        private CheckBox _chkEnablePrint;
        private ComboBox _cboPrinter;
        private ComboBox _cboPaperWidth;
        private NumericUpDown _numCopies;
        private CheckBox _chkPrintOnAccept;
        private CheckBox _chkPrintOnNew;

        private CheckBox _chkAutoAccept;
        private NumericUpDown _numAutoAcceptDelay;
        private CheckBox _chkAutoAcceptSchedule;
        private TextBox _txtAutoStart;
        private TextBox _txtAutoEnd;
        private CheckBox _chkEnableOrderReady;

        public AppConfig ResultConfig { get; private set; }

        public SettingsForm(AppConfig currentConfig)
            : this(currentConfig, null, null)
        {
        }

        public SettingsForm(AppConfig currentConfig, Action onTestAudio, Action<PrinterConfig, string> onTestPrint)
        {
            _onTestAudio = onTestAudio;
            _onTestPrint = onTestPrint;
            // 深拷贝当前配置，点击取消不会污染运行态
            _sourceConfig = JsonHelper.Deserialize<AppConfig>(JsonHelper.Serialize(currentConfig));
            if (_sourceConfig == null) _sourceConfig = AppConfig.CreateDefault();
            if (_sourceConfig.DataSources == null) _sourceConfig.DataSources = new DataSourceConfig();
            if (_sourceConfig.Printer == null) _sourceConfig.Printer = new PrinterConfig();
            if (_sourceConfig.AudioFiles == null) _sourceConfig.AudioFiles = new AudioFilesConfig();

            _isMerchant = string.Equals(_sourceConfig.Role, "merchant", StringComparison.OrdinalIgnoreCase);

            InitializeLayout();
            LoadValues();
        }

        private void InitializeLayout()
        {
            this.Text = _isMerchant ? "系统设置 — 合作商户端" : "系统设置 — 前台端";
            this.Size = new Size(580, _isMerchant ? 510 : 490);
            this.FormBorderStyle = FormBorderStyle.FixedDialog;
            this.StartPosition = FormStartPosition.CenterParent;
            this.MaximizeBox = false;
            this.MinimizeBox = false;
            this.Font = new Font("Microsoft YaHei UI", 9.0f, FontStyle.Regular);
            this.BackColor = Color.FromArgb(248, 250, 252);

            int y = 12;

            // 分组一：基础与服务器连接
            GroupBox grpConn = new GroupBox();
            grpConn.Text = "一、门店与服务器连接";
            grpConn.Location = new Point(14, y);
            grpConn.Size = new Size(536, 170);

            AddLabel(grpConn, "门店显示名：", 14, 28);
            _txtStoreName = AddTextBox(grpConn, 108, 24, 155);

            AddLabel(grpConn, "门店 ID：", 280, 28);
            _txtStoreId = AddTextBox(grpConn, 345, 24, 172);

            AddLabel(grpConn, "主服务器地址：", 14, 62);
            _txtPrimaryUrl = AddTextBox(grpConn, 108, 58, 409);

            AddLabel(grpConn, "备用兜底地址：", 14, 96);
            _txtFallbackUrl = AddTextBox(grpConn, 108, 92, 409);

            AddLabel(grpConn, "连接密钥：", 14, 130);
            _txtToken = AddTextBox(grpConn, 108, 126, 330);
            _txtToken.UseSystemPasswordChar = true;

            _chkShowToken = new CheckBox();
            _chkShowToken.Text = "显示";
            _chkShowToken.AutoSize = true;
            _chkShowToken.Location = new Point(448, 128);
            _chkShowToken.CheckedChanged += delegate(object s, EventArgs e)
            {
                _txtToken.UseSystemPasswordChar = !_chkShowToken.Checked;
            };
            grpConn.Controls.Add(_chkShowToken);

            this.Controls.Add(grpConn);
            y += grpConn.Height + 12;

            // 分组二：订单采集（仅前台显示）
            if (!_isMerchant)
            {
                GroupBox grpLog = new GroupBox();
                grpLog.Text = "二、订单采集（本地日志 / 9100 虚拟打印机）";
                grpLog.Location = new Point(14, y);
                grpLog.Size = new Size(536, 160);

                _chkEnableWebLog = new CheckBox();
                _chkEnableWebLog.Text = "启用本地点餐日志监听";
                _chkEnableWebLog.AutoSize = true;
                _chkEnableWebLog.Location = new Point(14, 24);
                grpLog.Controls.Add(_chkEnableWebLog);

                AddLabel(grpLog, "日志文件夹：", 14, 56);
                _txtWebLogDir = AddTextBox(grpLog, 108, 52, 322);

                Button btnBrowse = new Button();
                btnBrowse.Text = "浏览...";
                btnBrowse.Size = new Size(78, 26);
                btnBrowse.Location = new Point(439, 51);
                btnBrowse.Click += OnBrowseLogDirClick;
                grpLog.Controls.Add(btnBrowse);

                AddLabel(grpLog, "文件名模板：", 14, 90);
                _txtWebLogPattern = AddTextBox(grpLog, 108, 86, 165);

                AddLabel(grpLog, "超时报警(秒)：", 292, 90);
                _numTimeoutSec = new NumericUpDown();
                _numTimeoutSec.Location = new Point(386, 86);
                _numTimeoutSec.Width = 75;
                _numTimeoutSec.Minimum = 10;
                _numTimeoutSec.Maximum = 3600;
                grpLog.Controls.Add(_numTimeoutSec);

                _chkEnableTcp9100 = new CheckBox();
                _chkEnableTcp9100.Text = "启用 9100 虚拟打印机监听（通用收银软件）";
                _chkEnableTcp9100.AutoSize = true;
                _chkEnableTcp9100.Location = new Point(14, 126);
                grpLog.Controls.Add(_chkEnableTcp9100);

                Button btnInspect9100 = new Button();
                btnInspect9100.Text = "查看 9100 原始小票";
                btnInspect9100.Size = new Size(140, 26);
                btnInspect9100.Location = new Point(377, 122);
                btnInspect9100.Click += OnInspect9100Click;
                grpLog.Controls.Add(btnInspect9100);

                this.Controls.Add(grpLog);
                y += grpLog.Height + 12;
            }

            // 分组三：语音（商户端额外包含热敏小票打印设置，网吧端不需要打印机）
            GroupBox grpAudioPrt = new GroupBox();
            grpAudioPrt.Text = _isMerchant ? "二、语音提醒与热敏小票打印" : "三、语音提醒与自提通知";
            grpAudioPrt.Location = new Point(14, y);
            grpAudioPrt.Size = new Size(536, _isMerchant ? 198 : 96);

            _chkEnableAudio = new CheckBox();
            _chkEnableAudio.Text = "启用本地语音播报";
            _chkEnableAudio.AutoSize = true;
            _chkEnableAudio.Location = new Point(14, 26);
            grpAudioPrt.Controls.Add(_chkEnableAudio);

            AddLabel(grpAudioPrt, "未接单催单间隔(秒，0=关闭)：", 190, 28);
            _numRepeatSec = new NumericUpDown();
            _numRepeatSec.Location = new Point(392, 24);
            _numRepeatSec.Width = 72;
            _numRepeatSec.Minimum = 0;
            _numRepeatSec.Maximum = 600;
            grpAudioPrt.Controls.Add(_numRepeatSec);

            if (_isMerchant)
            {
                _chkEnablePrint = new CheckBox();
                _chkEnablePrint.Text = "启用热敏小票打印";
                _chkEnablePrint.AutoSize = true;
                _chkEnablePrint.Location = new Point(14, 62);
                grpAudioPrt.Controls.Add(_chkEnablePrint);

                AddLabel(grpAudioPrt, "选择打印机：", 14, 96);
                _cboPrinter = new ComboBox();
                _cboPrinter.DropDownStyle = ComboBoxStyle.DropDownList;
                _cboPrinter.Location = new Point(108, 92);
                _cboPrinter.Width = 409;
                _cboPrinter.Items.Add("<系统默认打印机>");
                List<string> installed = ReceiptPrinter.GetInstalledPrinters();
                foreach (string pn in installed)
                {
                    _cboPrinter.Items.Add(pn);
                }
                grpAudioPrt.Controls.Add(_cboPrinter);

                AddLabel(grpAudioPrt, "小票纸宽：", 14, 130);
                _cboPaperWidth = new ComboBox();
                _cboPaperWidth.DropDownStyle = ComboBoxStyle.DropDownList;
                _cboPaperWidth.Location = new Point(108, 126);
                _cboPaperWidth.Width = 100;
                _cboPaperWidth.Items.Add("58mm");
                _cboPaperWidth.Items.Add("80mm");
                grpAudioPrt.Controls.Add(_cboPaperWidth);

                AddLabel(grpAudioPrt, "打印联数：", 240, 130);
                _numCopies = new NumericUpDown();
                _numCopies.Location = new Point(316, 126);
                _numCopies.Width = 65;
                _numCopies.Minimum = 1;
                _numCopies.Maximum = 5;
                grpAudioPrt.Controls.Add(_numCopies);

                _chkPrintOnAccept = new CheckBox();
                _chkPrintOnAccept.Text = "点击【立即接单】时自动打印";
                _chkPrintOnAccept.AutoSize = true;
                _chkPrintOnAccept.Location = new Point(14, 164);
                grpAudioPrt.Controls.Add(_chkPrintOnAccept);

                _chkPrintOnNew = new CheckBox();
                _chkPrintOnNew.Text = "收到新订单时立即自动打印";
                _chkPrintOnNew.AutoSize = true;
                _chkPrintOnNew.Location = new Point(240, 164);
                grpAudioPrt.Controls.Add(_chkPrintOnNew);
            }

            if (!_isMerchant)
            {
                _chkEnableOrderReady = new CheckBox();
                _chkEnableOrderReady.Text = "启用「已出餐」自提弹窗提醒（需商户端同步开启）";
                _chkEnableOrderReady.AutoSize = true;
                _chkEnableOrderReady.Location = new Point(14, 62);
                grpAudioPrt.Controls.Add(_chkEnableOrderReady);
            }

            this.Controls.Add(grpAudioPrt);
            y += grpAudioPrt.Height + 12;

            // 分组四（仅商户端）：自动接单配置（支持延迟与营业时段控制）
            if (_isMerchant)
            {
                GroupBox grpAuto = new GroupBox();
                grpAuto.Text = "三、自动接单与出餐通知";
                grpAuto.Location = new Point(14, y);
                grpAuto.Size = new Size(536, 132);

                _chkAutoAccept = new CheckBox();
                _chkAutoAccept.Text = "启用自动接单";
                _chkAutoAccept.AutoSize = true;
                _chkAutoAccept.Location = new Point(14, 26);
                grpAuto.Controls.Add(_chkAutoAccept);

                AddLabel(grpAuto, "延迟接单(秒，0=立即)：", 150, 28);
                _numAutoAcceptDelay = new NumericUpDown();
                _numAutoAcceptDelay.Location = new Point(312, 24);
                _numAutoAcceptDelay.Width = 68;
                _numAutoAcceptDelay.Minimum = 0;
                _numAutoAcceptDelay.Maximum = 300;
                grpAuto.Controls.Add(_numAutoAcceptDelay);

                _chkAutoAcceptSchedule = new CheckBox();
                _chkAutoAcceptSchedule.Text = "限定营业时段：";
                _chkAutoAcceptSchedule.AutoSize = true;
                _chkAutoAcceptSchedule.Location = new Point(14, 62);
                grpAuto.Controls.Add(_chkAutoAcceptSchedule);

                _txtAutoStart = AddTextBox(grpAuto, 130, 58, 66);
                AddLabel(grpAuto, "至", 204, 62);
                _txtAutoEnd = AddTextBox(grpAuto, 226, 58, 66);
                AddLabel(grpAuto, "（HH:mm，支持跨零点如 11:00 至 02:00）", 300, 62);

                _chkEnableOrderReady = new CheckBox();
                _chkEnableOrderReady.Text = "启用「已出餐」通知（前台自提时显示手动出餐按钮）";
                _chkEnableOrderReady.AutoSize = true;
                _chkEnableOrderReady.Location = new Point(14, 96);
                grpAuto.Controls.Add(_chkEnableOrderReady);

                this.Controls.Add(grpAuto);
                y += grpAuto.Height + 14;
            }
            else
            {
                y += 2;
            }

            // 底部按钮行：商户端左侧放置「测试语音」「打印测试页」，右侧为确认/取消
            if (_isMerchant)
            {
                Button btnTestAudio = new Button();
                btnTestAudio.Text = "测试语音";
                btnTestAudio.Size = new Size(92, 34);
                btnTestAudio.Location = new Point(14, y);
                btnTestAudio.BackColor = Color.FromArgb(234, 88, 12);
                btnTestAudio.ForeColor = Color.White;
                btnTestAudio.FlatStyle = FlatStyle.Flat;
                btnTestAudio.FlatAppearance.BorderSize = 0;
                btnTestAudio.Cursor = Cursors.Hand;
                btnTestAudio.Click += delegate(object s, EventArgs e)
                {
                    if (_onTestAudio != null) _onTestAudio();
                };
                this.Controls.Add(btnTestAudio);

                Button btnTestPrint = new Button();
                btnTestPrint.Text = "打印测试页";
                btnTestPrint.Size = new Size(100, 34);
                btnTestPrint.Location = new Point(114, y);
                btnTestPrint.BackColor = Color.FromArgb(71, 85, 105);
                btnTestPrint.ForeColor = Color.White;
                btnTestPrint.FlatStyle = FlatStyle.Flat;
                btnTestPrint.FlatAppearance.BorderSize = 0;
                btnTestPrint.Cursor = Cursors.Hand;
                btnTestPrint.Click += delegate(object s, EventArgs e)
                {
                    if (_onTestPrint == null) return;
                    PrinterConfig preview = new PrinterConfig();
                    preview.EnablePrint = true;
                    preview.PrinterName = _cboPrinter.SelectedIndex <= 0 ? "" : _cboPrinter.SelectedItem.ToString();
                    preview.PaperWidthMm = (_cboPaperWidth.SelectedItem != null && _cboPaperWidth.SelectedItem.ToString() == "80mm") ? 80 : 58;
                    preview.Copies = (int)_numCopies.Value;
                    _onTestPrint(preview, _txtStoreName.Text.Trim());
                };
                this.Controls.Add(btnTestPrint);
            }

            Button btnSave = new Button();
            btnSave.Text = "保存并立即生效";
            btnSave.Size = new Size(136, 34);
            btnSave.Location = new Point(310, y);
            btnSave.BackColor = Color.FromArgb(22, 163, 74);
            btnSave.ForeColor = Color.White;
            btnSave.FlatStyle = FlatStyle.Flat;
            btnSave.FlatAppearance.BorderSize = 0;
            btnSave.Cursor = Cursors.Hand;
            btnSave.Click += OnSaveClick;
            this.Controls.Add(btnSave);

            Button btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.Size = new Size(96, 34);
            btnCancel.Location = new Point(454, y);
            btnCancel.DialogResult = DialogResult.Cancel;
            this.Controls.Add(btnCancel);

            this.ClientSize = new Size(564, y + 48);
            this.CancelButton = btnCancel;
        }

        private void LoadValues()
        {
            _txtStoreName.Text = _sourceConfig.StoreName ?? "";
            _txtStoreId.Text = _sourceConfig.StoreId ?? "";
            _txtPrimaryUrl.Text = _sourceConfig.PrimaryServerUrl ?? "";
            _txtFallbackUrl.Text = _sourceConfig.FallbackServerUrl ?? "";
            _txtToken.Text = _sourceConfig.AuthToken ?? "";

            if (!_isMerchant)
            {
                _chkEnableWebLog.Checked = _sourceConfig.DataSources.EnablePandaWebLog;
                _txtWebLogDir.Text = _sourceConfig.DataSources.PandaWebLogDir ?? "";
                _txtWebLogPattern.Text = string.IsNullOrEmpty(_sourceConfig.DataSources.PandaWebLogPattern)
                    ? "web-{date}.log"
                    : _sourceConfig.DataSources.PandaWebLogPattern;
                int timeout = _sourceConfig.OrderTimeoutSeconds;
                _numTimeoutSec.Value = (timeout >= 10 && timeout <= 3600) ? timeout : 180;
                _chkEnableTcp9100.Checked = _sourceConfig.DataSources.EnableTcpPrintListener;
            }

            _chkEnableAudio.Checked = _sourceConfig.EnableAudio;
            if (_chkEnableOrderReady != null)
            {
                _chkEnableOrderReady.Checked = _sourceConfig.EnableOrderReadyNotify;
            }
            int repeat = _sourceConfig.MerchantRepeatAlertSeconds;
            _numRepeatSec.Value = (repeat >= 0 && repeat <= 600) ? repeat : 30;

            if (_isMerchant)
            {
                _chkEnablePrint.Checked = _sourceConfig.Printer.EnablePrint;
                string pn = _sourceConfig.Printer.PrinterName ?? "";
                if (!string.IsNullOrEmpty(pn) && _cboPrinter.Items.Contains(pn))
                {
                    _cboPrinter.SelectedItem = pn;
                }
                else
                {
                    _cboPrinter.SelectedIndex = 0;
                }
                _cboPaperWidth.SelectedItem = _sourceConfig.Printer.PaperWidthMm == 80 ? "80mm" : "58mm";
                int copies = _sourceConfig.Printer.Copies;
                _numCopies.Value = (copies >= 1 && copies <= 5) ? copies : 1;
                _chkPrintOnAccept.Checked = _sourceConfig.Printer.AutoPrintOnAccept;
                _chkPrintOnNew.Checked = _sourceConfig.Printer.AutoPrintOnNewOrder;

                _chkAutoAccept.Checked = _sourceConfig.AutoAcceptEnabled;
                int delay = _sourceConfig.AutoAcceptDelaySeconds;
                _numAutoAcceptDelay.Value = (delay >= 0 && delay <= 300) ? delay : 5;
                _chkAutoAcceptSchedule.Checked = _sourceConfig.AutoAcceptUseSchedule;
                _txtAutoStart.Text = string.IsNullOrEmpty(_sourceConfig.AutoAcceptStartTime) ? "10:00" : _sourceConfig.AutoAcceptStartTime;
                _txtAutoEnd.Text = string.IsNullOrEmpty(_sourceConfig.AutoAcceptEndTime) ? "22:00" : _sourceConfig.AutoAcceptEndTime;
            }
        }

        private void OnInspect9100Click(object sender, EventArgs e)
        {
            using (Form dlg = new Form())
            {
                dlg.Text = "9100 虚拟打印机原始小票调试预览";
                dlg.Size = new Size(660, 480);
                dlg.StartPosition = FormStartPosition.CenterParent;
                dlg.Font = new Font("Microsoft YaHei UI", 9.0f, FontStyle.Regular);

                Label tip = new Label();
                tip.Text = "以下显示最近收到的 10 条 9100 原始小票文本及解析结果（请将收银机虚拟打印机指向 127.0.0.1:9100 Raw）：";
                tip.AutoSize = true;
                tip.Location = new Point(12, 12);
                dlg.Controls.Add(tip);

                TextBox txt = new TextBox();
                txt.Multiline = true;
                txt.ReadOnly = true;
                txt.ScrollBars = ScrollBars.Both;
                txt.WordWrap = false;
                txt.Font = new Font("Consolas", 9.0f, FontStyle.Regular);
                txt.Location = new Point(12, 36);
                txt.Size = new Size(620, 354);
                txt.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
                dlg.Controls.Add(txt);

                Action refreshAction = delegate()
                {
                    List<CapturedTicketRecord> list = TcpPrintListener.GetRecentTickets();
                    if (list.Count == 0)
                    {
                        txt.Text = "暂未捕获到任何 9100 小票数据。\r\n可点击下方「发送测试小票到 9100」验证本机监听是否正常。";
                        return;
                    }
                    StringBuilder sb = new StringBuilder();
                    foreach (CapturedTicketRecord rec in list)
                    {
                        sb.AppendLine("============================================================");
                        sb.AppendLine("时间：" + rec.ReceivedAtText + "  |  解析：" + (rec.ParsedOk ? "成功" : "未识别菜品"));
                        sb.AppendLine("摘要：" + rec.ParsedSummary);
                        sb.AppendLine("---- 原始文本 ----");
                        sb.AppendLine(rec.RawText);
                    }
                    txt.Text = sb.ToString();
                };

                Button btnSendTest = new Button();
                btnSendTest.Text = "发送测试小票到 9100";
                btnSendTest.Size = new Size(165, 32);
                btnSendTest.Location = new Point(12, 400);
                btnSendTest.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
                btnSendTest.Click += delegate(object s, EventArgs ev)
                {
                    string err;
                    string h = _sourceConfig.DataSources.TcpPrintHost;
                    int p = _sourceConfig.DataSources.TcpPrintPort;
                    if (TcpPrintListener.SendTestTicket(h, p, out err))
                    {
                        System.Threading.Thread.Sleep(250);
                        refreshAction();
                    }
                    else
                    {
                        MessageBox.Show(err, "发送测试小票失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                };
                dlg.Controls.Add(btnSendTest);

                Button btnRefresh = new Button();
                btnRefresh.Text = "刷新";
                btnRefresh.Size = new Size(80, 32);
                btnRefresh.Location = new Point(185, 400);
                btnRefresh.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
                btnRefresh.Click += delegate(object s, EventArgs ev) { refreshAction(); };
                dlg.Controls.Add(btnRefresh);

                Button btnClose = new Button();
                btnClose.Text = "关闭";
                btnClose.Size = new Size(80, 32);
                btnClose.Location = new Point(552, 400);
                btnClose.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
                btnClose.DialogResult = DialogResult.Cancel;
                dlg.Controls.Add(btnClose);

                refreshAction();
                dlg.ShowDialog(this);
            }
        }

        private void OnBrowseLogDirClick(object sender, EventArgs e)
        {
            using (FolderBrowserDialog fbd = new FolderBrowserDialog())
            {
                fbd.Description = "请选择存放熊猫掌柜 web-YYYYMMDD.log 的文件夹";
                fbd.ShowNewFolderButton = false;
                if (!string.IsNullOrEmpty(_txtWebLogDir.Text))
                {
                    fbd.SelectedPath = _txtWebLogDir.Text;
                }
                if (fbd.ShowDialog(this) == DialogResult.OK)
                {
                    _txtWebLogDir.Text = fbd.SelectedPath;
                }
            }
        }

        private void OnSaveClick(object sender, EventArgs e)
        {
            string storeId = _txtStoreId.Text.Trim();
            string primaryUrl = _txtPrimaryUrl.Text.Trim();
            if (string.IsNullOrEmpty(storeId))
            {
                MessageBox.Show("门店 ID 不能为空", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (string.IsNullOrEmpty(primaryUrl) ||
                (!primaryUrl.StartsWith("ws://", StringComparison.OrdinalIgnoreCase) &&
                 !primaryUrl.StartsWith("wss://", StringComparison.OrdinalIgnoreCase)))
            {
                MessageBox.Show("主服务器地址必须以 ws:// 或 wss:// 开头", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            _sourceConfig.StoreName = _txtStoreName.Text.Trim();
            _sourceConfig.StoreId = storeId;
            _sourceConfig.PrimaryServerUrl = primaryUrl;
            _sourceConfig.FallbackServerUrl = string.IsNullOrEmpty(_txtFallbackUrl.Text.Trim()) ? primaryUrl : _txtFallbackUrl.Text.Trim();
            _sourceConfig.AuthToken = _txtToken.Text.Trim();

            if (!_isMerchant)
            {
                _sourceConfig.DataSources.EnablePandaWebLog = _chkEnableWebLog.Checked;
                _sourceConfig.DataSources.PandaWebLogDir = _txtWebLogDir.Text.Trim();
                _sourceConfig.DataSources.PandaWebLogPattern = string.IsNullOrEmpty(_txtWebLogPattern.Text.Trim())
                    ? "web-{date}.log"
                    : _txtWebLogPattern.Text.Trim();
                _sourceConfig.OrderTimeoutSeconds = (int)_numTimeoutSec.Value;
                _sourceConfig.DataSources.EnableTcpPrintListener = _chkEnableTcp9100.Checked;
            }

            _sourceConfig.EnableAudio = _chkEnableAudio.Checked;
            if (_chkEnableOrderReady != null)
            {
                _sourceConfig.EnableOrderReadyNotify = _chkEnableOrderReady.Checked;
            }
            _sourceConfig.MerchantRepeatAlertSeconds = (int)_numRepeatSec.Value;
            if (_isMerchant)
            {
                _sourceConfig.Printer.EnablePrint = _chkEnablePrint.Checked;
                _sourceConfig.Printer.PrinterName = _cboPrinter.SelectedIndex <= 0 ? "" : _cboPrinter.SelectedItem.ToString();
                _sourceConfig.Printer.PaperWidthMm = (_cboPaperWidth.SelectedItem != null && _cboPaperWidth.SelectedItem.ToString() == "80mm") ? 80 : 58;
                _sourceConfig.Printer.Copies = (int)_numCopies.Value;
                _sourceConfig.Printer.AutoPrintOnAccept = _chkPrintOnAccept.Checked;
                _sourceConfig.Printer.AutoPrintOnNewOrder = _chkPrintOnNew.Checked;

                string startStr = _txtAutoStart.Text.Trim();
                string endStr = _txtAutoEnd.Text.Trim();
                if (_chkAutoAcceptSchedule.Checked)
                {
                    int sm, em;
                    if (!AppConfig.TryParseTimeOfDayMinutes(startStr, out sm) ||
                        !AppConfig.TryParseTimeOfDayMinutes(endStr, out em))
                    {
                        MessageBox.Show("营业时段格式必须为 HH:mm（例如 10:00 至 22:00）", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        return;
                    }
                }
                _sourceConfig.AutoAcceptEnabled = _chkAutoAccept.Checked;
                _sourceConfig.AutoAcceptDelaySeconds = (int)_numAutoAcceptDelay.Value;
                _sourceConfig.AutoAcceptUseSchedule = _chkAutoAcceptSchedule.Checked;
                _sourceConfig.AutoAcceptStartTime = string.IsNullOrEmpty(startStr) ? "10:00" : startStr;
                _sourceConfig.AutoAcceptEndTime = string.IsNullOrEmpty(endStr) ? "22:00" : endStr;
            }

            ResultConfig = _sourceConfig;
            this.DialogResult = DialogResult.OK;
            this.Close();
        }

        private static Label AddLabel(Control parent, string text, int x, int y)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.AutoSize = true;
            lbl.Location = new Point(x, y);
            parent.Controls.Add(lbl);
            return lbl;
        }

        private static TextBox AddTextBox(Control parent, int x, int y, int width)
        {
            TextBox tb = new TextBox();
            tb.Location = new Point(x, y);
            tb.Width = width;
            parent.Controls.Add(tb);
            return tb;
        }
    }
}
