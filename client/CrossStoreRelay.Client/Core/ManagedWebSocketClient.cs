using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// 纯托管 RFC 6455 WebSocket 客户端。
    /// 严禁使用 System.Net.WebSockets.ClientWebSocket（在 Windows 7 上不可用）。
    /// 使用 TcpClient + SslStream(TLS 1.2) 同时支持 wss:// 和兜底 ws://。
    /// </summary>
    public class ManagedWebSocketClient : IDisposable
    {
        private const int MaxFragmentedMessageBytes = 2 * 1024 * 1024;
        private readonly object _sendLock = new object();
        private readonly RNGCryptoServiceProvider _rng = new RNGCryptoServiceProvider();
        private TcpClient _tcp;
        private Stream _stream;
        private Thread _readThread;
        private volatile bool _isConnected;
        private volatile bool _disposed;

        public event Action Connected;
        public event Action<string> TextMessageReceived;
        public event Action<string> Disconnected;
        public event Action<string> ErrorOccurred;

        public bool IsConnected
        {
            get { return _isConnected; }
        }

        /// <summary>
        /// 同步发起握手并启动后台接收线程（建议由后台 Worker 线程调用）。
        /// </summary>
        public bool Connect(string url, string authToken, string storeId, string role, int timeoutMs)
        {
            CloseInternal(false, "");
            if (_disposed) return false;

            try
            {
                string finalUrl = AppendAuthQuery(url, authToken, storeId, role);
                Uri uri = new Uri(finalUrl);
                bool isSecure = string.Equals(uri.Scheme, "wss", StringComparison.OrdinalIgnoreCase);
                if (!isSecure && !string.Equals(uri.Scheme, "ws", StringComparison.OrdinalIgnoreCase))
                {
                    RaiseError("不支持的 WebSocket 协议: " + uri.Scheme);
                    return false;
                }

                int port = uri.IsDefaultPort ? (isSecure ? 443 : 80) : uri.Port;
                _tcp = new TcpClient();
                _tcp.NoDelay = true;
                _tcp.ReceiveTimeout = 0; // 接收线程持续阻塞等待
                _tcp.SendTimeout = timeoutMs > 0 ? timeoutMs : 10000;

                IAsyncResult ar = _tcp.BeginConnect(uri.Host, port, null, null);
                bool connected = ar.AsyncWaitHandle.WaitOne(timeoutMs > 0 ? timeoutMs : 8000);
                if (!connected)
                {
                    CloseTcpQuietly();
                    RaiseError("连接超时: " + uri.Host + ":" + port);
                    return false;
                }
                _tcp.EndConnect(ar);

                Stream baseStream = _tcp.GetStream();
                if (isSecure)
                {
                    SslStream ssl = new SslStream(baseStream, false);
                    // 优先尝试 TLS 1.3 + TLS 1.2；若老旧 .NET 4.0/Win7 不识别对应枚举值则逐级回退（3072 = Tls12, 12288 = Tls13）
                    try
                    {
                        ssl.AuthenticateAsClient(uri.Host, null, (SslProtocols)12288 | (SslProtocols)3072, false);
                    }
                    catch (Exception tlsEx)
                    {
                        if (tlsEx is ArgumentException || tlsEx is NotSupportedException)
                        {
                            try
                            {
                                ssl.AuthenticateAsClient(uri.Host, null, (SslProtocols)3072, false);
                            }
                            catch (Exception tlsEx2)
                            {
                                if (tlsEx2 is ArgumentException || tlsEx2 is NotSupportedException)
                                {
                                    ssl.AuthenticateAsClient(uri.Host, null, SslProtocols.Tls, false);
                                }
                                else
                                {
                                    throw;
                                }
                            }
                        }
                        else
                        {
                            throw;
                        }
                    }
                    _stream = ssl;
                }
                else
                {
                    _stream = baseStream;
                }

                string key = GenerateWebSocketKey();
                string expectedAccept = ComputeAcceptKey(key);
                string hostHeader = uri.IsDefaultPort ? uri.Host : (uri.Host + ":" + uri.Port);
                string pathAndQuery = string.IsNullOrEmpty(uri.PathAndQuery) ? "/" : uri.PathAndQuery;

                StringBuilder req = new StringBuilder();
                req.Append("GET ").Append(pathAndQuery).Append(" HTTP/1.1\r\n");
                req.Append("Host: ").Append(hostHeader).Append("\r\n");
                req.Append("Upgrade: websocket\r\n");
                req.Append("Connection: Upgrade\r\n");
                req.Append("Sec-WebSocket-Key: ").Append(key).Append("\r\n");
                req.Append("Sec-WebSocket-Version: 13\r\n");
                if (!string.IsNullOrEmpty(authToken))
                {
                    req.Append("X-Auth-Token: ").Append(authToken).Append("\r\n");
                }
                if (!string.IsNullOrEmpty(storeId))
                {
                    req.Append("X-Store-Id: ").Append(storeId).Append("\r\n");
                }
                if (!string.IsNullOrEmpty(role))
                {
                    req.Append("X-Role: ").Append(role).Append("\r\n");
                }
                req.Append("\r\n");

                byte[] reqBytes = Encoding.ASCII.GetBytes(req.ToString());
                _stream.Write(reqBytes, 0, reqBytes.Length);
                _stream.Flush();

                string responseHeader = ReadHttpHeaders(_stream);
                if (string.IsNullOrEmpty(responseHeader) || responseHeader.IndexOf(" 101 ", StringComparison.Ordinal) < 0)
                {
                    CloseTcpQuietly();
                    RaiseError("WebSocket 握手失败: " + FirstLine(responseHeader));
                    return false;
                }

                if (responseHeader.IndexOf(expectedAccept, StringComparison.Ordinal) < 0)
                {
                    CloseTcpQuietly();
                    RaiseError("WebSocket 握手校验 Sec-WebSocket-Accept 不匹配");
                    return false;
                }

                _isConnected = true;
                _readThread = new Thread(ReceiveLoop);
                _readThread.IsBackground = true;
                _readThread.Name = "ManagedWS-Reader";
                _readThread.Start();

                Action handler = Connected;
                if (handler != null) handler();
                return true;
            }
            catch (Exception ex)
            {
                CloseTcpQuietly();
                RaiseError("WebSocket 连接异常: " + ex.Message);
                return false;
            }
        }

        /// <summary>
        /// 线程安全发送 UTF-8 文本帧（客户端必须携带 4 字节随机掩码）。
        /// </summary>
        public bool SendText(string text)
        {
            if (!_isConnected || _stream == null) return false;
            byte[] payload = Encoding.UTF8.GetBytes(text ?? "");
            return SendFrame(0x1, payload);
        }

        /// <summary>
        /// 发送协议层 Ping 帧。
        /// </summary>
        public bool SendPing()
        {
            if (!_isConnected || _stream == null) return false;
            return SendFrame(0x9, new byte[0]);
        }

        public void Close()
        {
            CloseInternal(true, "客户端主动关闭");
        }

        public void Dispose()
        {
            _disposed = true;
            CloseInternal(false, "");
        }

        private bool SendFrame(byte opcode, byte[] payload)
        {
            try
            {
                byte[] maskKey = new byte[4];
                int len = payload.Length;
                int headerLen = 2 + (len < 126 ? 0 : (len <= 65535 ? 2 : 8)) + 4;
                byte[] frame = new byte[headerLen + len];

                frame[0] = (byte)(0x80 | (opcode & 0x0F));
                int offset = 2;
                if (len < 126)
                {
                    frame[1] = (byte)(0x80 | len);
                }
                else if (len <= 65535)
                {
                    frame[1] = (byte)(0x80 | 126);
                    frame[2] = (byte)((len >> 8) & 0xFF);
                    frame[3] = (byte)(len & 0xFF);
                    offset = 4;
                }
                else
                {
                    frame[1] = (byte)(0x80 | 127);
                    ulong ulen = (ulong)len;
                    for (int i = 0; i < 8; i++)
                    {
                        frame[2 + i] = (byte)((ulen >> (56 - i * 8)) & 0xFF);
                    }
                    offset = 10;
                }

                lock (_sendLock)
                {
                    if (!_isConnected || _stream == null) return false;
                    _rng.GetBytes(maskKey);
                    Buffer.BlockCopy(maskKey, 0, frame, offset, 4);
                    offset += 4;
                    for (int i = 0; i < len; i++)
                    {
                        frame[offset + i] = (byte)(payload[i] ^ maskKey[i & 3]);
                    }
                    _stream.Write(frame, 0, frame.Length);
                    _stream.Flush();
                }
                return true;
            }
            catch (Exception ex)
            {
                RaiseError("发送帧失败: " + ex.Message);
                CloseInternal(true, ex.Message);
                return false;
            }
        }

        private void ReceiveLoop()
        {
            string disconnectReason = "连接已断开";
            MemoryStream fragmented = null;
            int fragmentedOpcode = -1;

            try
            {
                byte[] header2 = new byte[2];
                while (_isConnected && _stream != null)
                {
                    if (!ReadExact(_stream, header2, 2))
                    {
                        disconnectReason = "服务端关闭连接";
                        break;
                    }

                    bool fin = (header2[0] & 0x80) != 0;
                    int opcode = header2[0] & 0x0F;
                    bool masked = (header2[1] & 0x80) != 0;
                    long payloadLen = header2[1] & 0x7F;

                    if (payloadLen == 126)
                    {
                        byte[] ext2 = new byte[2];
                        if (!ReadExact(_stream, ext2, 2)) break;
                        payloadLen = (ext2[0] << 8) | ext2[1];
                    }
                    else if (payloadLen == 127)
                    {
                        byte[] ext8 = new byte[8];
                        if (!ReadExact(_stream, ext8, 8)) break;
                        ulong ulen = 0;
                        for (int i = 0; i < 8; i++)
                        {
                            ulen = (ulen << 8) | ext8[i];
                        }
                        if (ulen > 16 * 1024 * 1024)
                        {
                            disconnectReason = "收到过大帧";
                            break;
                        }
                        payloadLen = (long)ulen;
                    }

                    byte[] maskKey = null;
                    if (masked)
                    {
                        maskKey = new byte[4];
                        if (!ReadExact(_stream, maskKey, 4)) break;
                    }

                    byte[] payload = new byte[(int)payloadLen];
                    if (payloadLen > 0 && !ReadExact(_stream, payload, (int)payloadLen)) break;

                    if (masked && maskKey != null)
                    {
                        for (int i = 0; i < payload.Length; i++)
                        {
                            payload[i] = (byte)(payload[i] ^ maskKey[i & 3]);
                        }
                    }

                    if (opcode == 0x8)
                    {
                        disconnectReason = "收到服务端 Close 帧";
                        break;
                    }
                    if (opcode == 0x9)
                    {
                        SendFrame(0xA, payload);
                        continue;
                    }
                    if (opcode == 0xA)
                    {
                        continue;
                    }

                    if (opcode == 0x0)
                    {
                        if (fragmented != null)
                        {
                            if (fragmented.Length + payload.Length > MaxFragmentedMessageBytes)
                            {
                                disconnectReason = "分片消息超过 2MB 上限";
                                break;
                            }
                            fragmented.Write(payload, 0, payload.Length);
                            if (fin)
                            {
                                byte[] full = fragmented.ToArray();
                                int op = fragmentedOpcode;
                                fragmented.Dispose();
                                fragmented = null;
                                fragmentedOpcode = -1;
                                if (op == 0x1)
                                {
                                    DispatchText(Encoding.UTF8.GetString(full));
                                }
                            }
                        }
                    }
                    else if (opcode == 0x1)
                    {
                        if (fin)
                        {
                            DispatchText(Encoding.UTF8.GetString(payload));
                        }
                        else
                        {
                            if (payload.Length > MaxFragmentedMessageBytes)
                            {
                                disconnectReason = "分片消息超过 2MB 上限";
                                break;
                            }
                            fragmented = new MemoryStream();
                            fragmented.Write(payload, 0, payload.Length);
                            fragmentedOpcode = opcode;
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                if (_isConnected)
                {
                    disconnectReason = ex.Message;
                }
            }
            finally
            {
                if (fragmented != null) fragmented.Dispose();
                CloseInternal(true, disconnectReason);
            }
        }

        private void DispatchText(string text)
        {
            Action<string> handler = TextMessageReceived;
            if (handler != null)
            {
                handler(text);
            }
        }

        private void CloseInternal(bool raiseEvent, string reason)
        {
            bool wasConnected = _isConnected;
            _isConnected = false;

            try
            {
                if (wasConnected && _stream != null)
                {
                    byte[] closeFrame = new byte[] { 0x88, 0x80, 0x00, 0x00, 0x00, 0x00 };
                    _stream.Write(closeFrame, 0, closeFrame.Length);
                    _stream.Flush();
                }
            }
            catch
            {
            }

            CloseTcpQuietly();

            if (raiseEvent && wasConnected)
            {
                Action<string> handler = Disconnected;
                if (handler != null) handler(reason ?? "");
            }
        }

        private void CloseTcpQuietly()
        {
            try
            {
                if (_stream != null)
                {
                    _stream.Close();
                    _stream.Dispose();
                    _stream = null;
                }
            }
            catch { }

            try
            {
                if (_tcp != null)
                {
                    _tcp.Close();
                    _tcp = null;
                }
            }
            catch { }
        }

        private void RaiseError(string message)
        {
            Action<string> handler = ErrorOccurred;
            if (handler != null) handler(message);
        }

        private static bool ReadExact(Stream stream, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0) return false;
                offset += read;
            }
            return true;
        }

        private static string ReadHttpHeaders(Stream stream)
        {
            List<byte> bytes = new List<byte>();
            int b;
            while (bytes.Count < 8192)
            {
                b = stream.ReadByte();
                if (b < 0) break;
                bytes.Add((byte)b);
                int n = bytes.Count;
                if (n >= 4 &&
                    bytes[n - 4] == 13 &&
                    bytes[n - 3] == 10 &&
                    bytes[n - 2] == 13 &&
                    bytes[n - 1] == 10)
                {
                    break;
                }
            }
            return Encoding.ASCII.GetString(bytes.ToArray());
        }

        private static string FirstLine(string text)
        {
            if (string.IsNullOrEmpty(text)) return "(空响应)";
            int idx = text.IndexOf('\n');
            return idx > 0 ? text.Substring(0, idx).Trim() : text.Trim();
        }

        private static string GenerateWebSocketKey()
        {
            byte[] buf = new byte[16];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(buf);
            }
            return Convert.ToBase64String(buf);
        }

        private static string ComputeAcceptKey(string key)
        {
            string combined = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
            using (SHA1 sha1 = SHA1.Create())
            {
                byte[] hash = sha1.ComputeHash(Encoding.ASCII.GetBytes(combined));
                return Convert.ToBase64String(hash);
            }
        }

        private static string AppendAuthQuery(string baseUrl, string token, string storeId, string role)
        {
            if (string.IsNullOrEmpty(token) && string.IsNullOrEmpty(storeId) && string.IsNullOrEmpty(role))
            {
                return baseUrl;
            }
            string sep = baseUrl.IndexOf('?') >= 0 ? "&" : "?";
            List<string> parts = new List<string>();
            if (!string.IsNullOrEmpty(token)) parts.Add("token=" + Uri.EscapeDataString(token));
            if (!string.IsNullOrEmpty(storeId)) parts.Add("store_id=" + Uri.EscapeDataString(storeId));
            if (!string.IsNullOrEmpty(role)) parts.Add("role=" + Uri.EscapeDataString(role));
            return baseUrl + sep + string.Join("&", parts.ToArray());
        }
    }
}
