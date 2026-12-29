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
    /// 虚拟打印机 TCP 9100 监听器。
    /// 拦截通过 Windows 虚拟打印机（Generic / Text Only -> TCP 127.0.0.1:9100 Raw）
    /// 输出的明文小票流，不占用实体小票机端口。
    /// </summary>
    public class TcpPrintListener : IOrderDataSource
    {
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
        /// 自动兼容 UTF-8 与中文 Windows 常见 GBK(936) 编码。
        /// </summary>
        private static string DecodeSmart(byte[] raw)
        {
            try
            {
                UTF8Encoding strictUtf8 = new UTF8Encoding(false, true);
                return strictUtf8.GetString(raw);
            }
            catch (DecoderFallbackException)
            {
                return Encoding.GetEncoding(936).GetString(raw);
            }
        }

        /// <summary>
        /// 解析明文小票内容为 OrderRecord。
        /// 支持机位、备注、单号及常见 "商品名 x数量 单价" 格式。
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
