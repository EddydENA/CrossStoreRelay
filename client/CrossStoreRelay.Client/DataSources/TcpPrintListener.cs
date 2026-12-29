using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 最近捕获的 9100 原始小票记录（供系统设置调试预览）。
    /// </summary>
    public class CapturedTicketRecord
    {
        public string ReceivedAtText { get; set; }
        public string RawText { get; set; }
        public string ParsedSummary { get; set; }
        public bool ParsedOk { get; set; }
    }

    /// <summary>
    /// 虚拟打印机 TCP 9100 监听器。
    /// 拦截通过 Windows 虚拟打印机（Generic / Text Only -> TCP 127.0.0.1:9100 Raw）
    /// 输出的明文小票流，不占用实体小票机端口，并保留最近 10 条原始小票供排查调试。
    /// </summary>
    public class TcpPrintListener : IOrderDataSource
    {
        private const int MaxRecentTickets = 10;
        private static readonly object _recentLock = new object();
        private static readonly List<CapturedTicketRecord> _recentTickets = new List<CapturedTicketRecord>();

        private static readonly Regex SeatRegex = new Regex(@"(?:机位|桌号|座位|台号|卡号)\s*[:：]?\s*([A-Za-z0-9\-]+)", RegexOptions.Compiled);
        private static readonly Regex RemarkRegex = new Regex(@"备注\s*[:：]\s*(.+)$", RegexOptions.Compiled);
        private static readonly Regex ItemRegex = new Regex(@"^(.+?)\s+[xX\*×]\s*(\d+)(?:\s+[¥￥]?(\d+(?:\.\d{1,2})?))?$", RegexOptions.Compiled);
        private static readonly Regex SnRegex = new Regex(@"(?:单号|订单号|SN)\s*[:：]?\s*([A-Za-z0-9]+)", RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private readonly string _host;
        private readonly int _port;
        private TcpListener _listener;
        private Thread _acceptThread;
        private volatile bool _running;

        public event Action<OrderRecord> OrderCaptured;

        public string Name
        {
            get { return "虚拟打印机监听(" + _host + ":" + _port + ")"; }
        }

        public TcpPrintListener(string host, int port)
        {
            _host = string.IsNullOrEmpty(host) ? "127.0.0.1" : host;
            _port = port > 0 ? port : 9100;
        }

        /// <summary>
        /// 获取最近收到的 9100 原始小票列表（最新在前）。
        /// </summary>
        public static List<CapturedTicketRecord> GetRecentTickets()
        {
            lock (_recentLock)
            {
                return new List<CapturedTicketRecord>(_recentTickets);
            }
        }

        /// <summary>
        /// 向指定 9100 监听地址发送一条标准示例明文小票，验证虚拟打印机端口与解析链路。
        /// </summary>
        public static bool SendTestTicket(string host, int port, out string error)
        {
            error = "";
            string targetHost = string.IsNullOrEmpty(host) ? "127.0.0.1" : host;
            int targetPort = port > 0 ? port : 9100;
            try
            {
                string sn = "TEST" + JsonHelper.BeijingNow().ToString("HHmmss");
                string sample =
                    "=== 虚拟打印机联调测试 ===\r\n" +
                    "单号：" + sn + "\r\n" +
                    "机位：A08\r\n" +
                    "--------------------------\r\n" +
                    "招牌鸡排饭 x1 22.00\r\n" +
                    "黄金薯条 ×2 ￥8.00\r\n" +
                    "--------------------------\r\n" +
                    "备注：9100 端口测试小票\r\n";
                byte[] data = Encoding.UTF8.GetBytes(sample);
                using (TcpClient client = new TcpClient())
                {
                    client.Connect(targetHost, targetPort);
                    using (NetworkStream ns = client.GetStream())
                    {
                        ns.Write(data, 0, data.Length);
                        ns.Flush();
                    }
                }
                return true;
            }
            catch (Exception ex)
            {
                error = "连接 " + targetHost + ":" + targetPort + " 失败（请确认已勾选启用并保存）：" + ex.Message;
                return false;
            }
        }

        private static void RecordTicket(string rawText, OrderRecord parsed)
        {
            CapturedTicketRecord rec = new CapturedTicketRecord();
            rec.ReceivedAtText = JsonHelper.BeijingNow().ToString("yyyy-MM-dd HH:mm:ss");
            rec.RawText = rawText ?? "";
            if (parsed != null)
            {
                rec.ParsedOk = true;
                rec.ParsedSummary = "单号=" + parsed.OrderSn +
                    " | 机位=" + (string.IsNullOrEmpty(parsed.ComputerName) ? "吧台" : parsed.ComputerName) +
                    " | 合计=¥" + parsed.TotalAmountYuan.ToString("0.00") +
                    " | 菜品=" + parsed.GetItemsSummary();
            }
            else
            {
                rec.ParsedOk = false;
                rec.ParsedSummary = "未能提取出有效菜品行（请参考格式：商品名 x数量 单价）";
            }

            lock (_recentLock)
            {
                _recentTickets.Insert(0, rec);
                while (_recentTickets.Count > MaxRecentTickets)
                {
                    _recentTickets.RemoveAt(_recentTickets.Count - 1);
                }
            }
        }

        public void Start()
        {
            if (_running) return;
            try
            {
                IPAddress ip = IPAddress.Parse(_host);
                _listener = new TcpListener(ip, _port);
                _listener.Start();
                _running = true;

                _acceptThread = new Thread(AcceptLoop);
                _acceptThread.IsBackground = true;
                _acceptThread.Name = "TcpPrintListener-" + _port;
                _acceptThread.Start();
                Logger.Info("已启动 " + Name);
            }
            catch (Exception ex)
            {
                Logger.Warn("启动虚拟打印机监听失败 (" + _host + ":" + _port + "): " + ex.Message);
            }
        }

        public void Stop()
        {
            _running = false;
            try
            {
                if (_listener != null)
                {
                    _listener.Stop();
                    _listener = null;
                }
            }
            catch { }
            if (_acceptThread != null && _acceptThread.IsAlive)
            {
                try { _acceptThread.Join(1000); } catch { }
            }
        }

        private void AcceptLoop()
        {
            while (_running)
            {
                try
                {
                    TcpClient client = _listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleClient, client);
                }
                catch (SocketException)
                {
                    if (!_running) break;
                }
                catch (Exception ex)
                {
                    if (_running) Logger.Warn("TcpPrintListener 接收异常: " + ex.Message);
                }
            }
        }

        private void HandleClient(object state)
        {
            TcpClient client = state as TcpClient;
            if (client == null) return;
            try
            {
                using (client)
                using (NetworkStream ns = client.GetStream())
                using (MemoryStream ms = new MemoryStream())
                {
                    ns.ReadTimeout = 3000;
                    byte[] buffer = new byte[4096];
                    int read;
                    while (true)
                    {
                        try
                        {
                            read = ns.Read(buffer, 0, buffer.Length);
                            if (read <= 0) break;
                            ms.Write(buffer, 0, read);
                        }
                        catch (IOException)
                        {
                            break;
                        }
                    }

                    byte[] raw = ms.ToArray();
                    if (raw.Length == 0) return;

                    string text = DecodeSmart(raw);
                    OrderRecord order = ParseTicketText(text);
                    RecordTicket(text, order);
                    if (order != null)
                    {
                        order.SourceName = Name;
                        Action<OrderRecord> handler = OrderCaptured;
                        if (handler != null) handler(order);
                    }
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("处理虚拟打印机小票流异常: " + ex.Message);
            }
        }

        /// <summary>
        /// 剥离热敏小票常见的 ESC/POS 控制指令（如初始化 ESC @、对齐 ESC a n、加粗 ESC E n、
        /// 切纸 GS V m [n]、汉字模式 FS &/FS .、字号 GS ! n、开钱箱 ESC p m t1 t2 等），
        /// 仅保留可读文本与换行符，确保 Generic/Text Only 或 ESC/POS 虚拟驱动都能干净解析。
        /// </summary>
        public static byte[] StripEscPosControlCodes(byte[] raw)
        {
            if (raw == null || raw.Length == 0) return new byte[0];
            List<byte> cleaned = new List<byte>(raw.Length);
            int i = 0;
            while (i < raw.Length)
            {
                byte b = raw[i];
                if (b == 0x1B) // ESC
                {
                    if (i + 1 >= raw.Length) break;
                    byte cmd = raw[i + 1];
                    if (cmd == 0x20 || cmd == 0x21 || cmd == 0x2D || cmd == 0x33 ||
                        cmd == 0x45 || cmd == 0x47 || cmd == 0x4A || cmd == 0x4D ||
                        cmd == 0x52 || cmd == 0x56 || cmd == 0x61 || cmd == 0x64 ||
                        cmd == 0x74 || cmd == 0x7B)
                    {
                        i += 3;
                    }
                    else if (cmd == 0x24 || cmd == 0x5C)
                    {
                        i += 4;
                    }
                    else if (cmd == 0x70)
                    {
                        i += 5;
                    }
                    else if (cmd == 0x44)
                    {
                        i += 2;
                        while (i < raw.Length && raw[i] != 0x00) i++;
                        i++;
                    }
                    else
                    {
                        i += 2;
                    }
                    continue;
                }
                if (b == 0x1D) // GS
                {
                    if (i + 1 >= raw.Length) break;
                    byte cmd = raw[i + 1];
                    if (cmd == 0x56)
                    {
                        if (i + 2 < raw.Length && (raw[i + 2] == 65 || raw[i + 2] == 66))
                            i += 4;
                        else
                            i += 3;
                    }
                    else if (cmd == 0x21 || cmd == 0x42 || cmd == 0x48 || cmd == 0x4C ||
                             cmd == 0x57 || cmd == 0x66 || cmd == 0x68 || cmd == 0x77)
                    {
                        i += (cmd == 0x4C || cmd == 0x57) ? 4 : 3;
                    }
                    else
                    {
                        i += 2;
                    }
                    continue;
                }
                if (b == 0x1C) // FS
                {
                    if (i + 1 >= raw.Length) break;
                    byte cmd = raw[i + 1];
                    if (cmd == 0x21 || cmd == 0x2D || cmd == 0x53)
                    {
                        i += (cmd == 0x53) ? 4 : 3;
                    }
                    else
                    {
                        i += 2;
                    }
                    continue;
                }
                if (b == 0x0D || b == 0x0A || b == 0x09 || b >= 0x20)
                {
                    cleaned.Add(b);
                }
                i++;
            }
            return cleaned.ToArray();
        }

        /// <summary>
        /// 自动兼容 UTF-8 与中文 Windows 常见 GBK(936) 编码（解码前先清洗 ESC/POS 控制码）。
        /// </summary>
        private static string DecodeSmart(byte[] raw)
        {
            byte[] stripped = StripEscPosControlCodes(raw);
            if (stripped.Length == 0) return "";
            try
            {
                UTF8Encoding strictUtf8 = new UTF8Encoding(false, true);
                return strictUtf8.GetString(stripped);
            }
            catch (DecoderFallbackException)
            {
                return Encoding.GetEncoding(936).GetString(stripped);
            }
        }

        /// <summary>
        /// 解析明文小票内容为 OrderRecord。
        /// 支持机位、备注、单号及常见 "商品名 x数量 单价"（支持 x/X/*/× 与 ¥/￥）格式。
        /// </summary>
        public static OrderRecord ParseTicketText(string ticketText)
        {
            if (string.IsNullOrWhiteSpace(ticketText)) return null;

            OrderRecord order = new OrderRecord();
            order.CreatedAt = JsonHelper.UnixNow();
            order.UpdatedAt = order.CreatedAt;
            order.Status = OrderStatus.Created;

            string[] lines = ticketText.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string rawLine in lines)
            {
                string line = rawLine.Trim();
                if (line.Length == 0) continue;

                Match snMatch = SnRegex.Match(line);
                if (snMatch.Success && string.IsNullOrEmpty(order.OrderSn))
                {
                    order.OrderSn = snMatch.Groups[1].Value.Trim();
                    continue;
                }

                Match seatMatch = SeatRegex.Match(line);
                if (seatMatch.Success && string.IsNullOrEmpty(order.ComputerName))
                {
                    order.ComputerName = seatMatch.Groups[1].Value.Trim();
                    continue;
                }

                Match remarkMatch = RemarkRegex.Match(line);
                if (remarkMatch.Success)
                {
                    order.Remark = remarkMatch.Groups[1].Value.Trim();
                    continue;
                }

                Match itemMatch = ItemRegex.Match(line);
                if (itemMatch.Success)
                {
                    OrderItem item = new OrderItem();
                    item.Name = itemMatch.Groups[1].Value.Trim();
                    int amt;
                    if (int.TryParse(itemMatch.Groups[2].Value, out amt) && amt > 0)
                    {
                        item.Amount = amt;
                    }
                    if (itemMatch.Groups[3].Success)
                    {
                        decimal yuan;
                        if (decimal.TryParse(itemMatch.Groups[3].Value, NumberStyles.Any, CultureInfo.InvariantCulture, out yuan))
                        {
                            item.UnitPriceFen = (long)Math.Round(yuan * 100m);
                        }
                    }
                    order.Items.Add(item);
                }
            }

            if (order.Items.Count == 0)
            {
                return null;
            }
            if (string.IsNullOrEmpty(order.OrderSn))
            {
                order.OrderSn = "PRT" + JsonHelper.BeijingNow().ToString("yyyyMMddHHmmss") + new Random().Next(100, 999);
            }
            order.RecalculateTotal();
            return order;
        }
    }
}
