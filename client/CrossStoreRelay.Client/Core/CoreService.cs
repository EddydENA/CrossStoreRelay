using System;
using System.IO;
using System.Threading;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// 客户端核心底座服务：统一管理 WebSocket 长连接、主备地址切换（wss/ws 兜底）、
    /// 心跳保活、断线静默重连、本地离线队列补发与 FIFO 音频播报。
    /// 所有后台任务均在独立 Worker 线程运行，严禁阻塞 UI 线程。
    /// </summary>
    public class CoreService : IDisposable
    {
        private readonly AppConfig _config;
        private readonly ManagedWebSocketClient _wsClient;
        private readonly OfflineQueueStore _offlineQueue;
        private readonly AudioQueuePlayer _audioPlayer;
        private readonly object _flushLock = new object();

        private Thread _workerThread;
        private volatile bool _running;
        private volatile bool _isAuthenticated;
        private volatile bool _isFlushing;
        private string _activeUrl = "";
        private int _attemptCount = 0;
        private DateTime _lastPingSent = DateTime.MinValue;
        private DateTime _lastServerActivityUtc = DateTime.MinValue;
        private readonly object _activityLock = new object();
        private readonly object _ackLock = new object();
        private readonly ManualResetEvent _ackEvent = new ManualResetEvent(false);
        private string _waitingAckMsgId = "";
        private bool _waitingAckMatched = false;

        public event Action<bool, string> ConnectionStateChanged;
        public event Action<ProtocolMessage> MessageReceived;
        public event Action<int> OfflineQueueCountChanged;

        public CoreService(AppConfig config)
            : this(config, null)
        {
        }

        public CoreService(AppConfig config, string offlineQueuePath)
        {
            _config = config ?? AppConfig.CreateDefault();
            string qPath = offlineQueuePath;
            if (string.IsNullOrEmpty(qPath))
            {
                qPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data", "offline_queue.jsonl");
            }
            _offlineQueue = new OfflineQueueStore(qPath);

            string audioDir = _config.AudioDir;
            if (!Path.IsPathRooted(audioDir))
            {
                audioDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, audioDir);
            }
            _audioPlayer = new AudioQueuePlayer(audioDir, _config.AudioFiles);
            _audioPlayer.Enabled = _config.EnableAudio;

            _wsClient = new ManagedWebSocketClient();
            _wsClient.Connected += OnWsConnected;
            _wsClient.TextMessageReceived += OnWsTextMessage;
            _wsClient.Disconnected += OnWsDisconnected;
            _wsClient.ErrorOccurred += OnWsError;
        }

        public AppConfig Config
        {
            get { return _config; }
        }

        public AudioQueuePlayer Audio
        {
            get { return _audioPlayer; }
        }

        public OfflineQueueStore OfflineQueue
        {
            get { return _offlineQueue; }
        }

        public bool IsOnline
        {
            get { return _wsClient.IsConnected && _isAuthenticated; }
        }

        public string ActiveUrl
        {
            get { return _activeUrl; }
        }

        /// <summary>
        /// 热更新连接与音频参数；若服务器地址/门店ID/Token 发生变更，自动断开并触发后台重连。
        /// </summary>
        public void ApplyConnectionConfig(AppConfig newCfg)
        {
            if (newCfg == null) return;
            bool needReconnect =
                !string.Equals(_config.PrimaryServerUrl, newCfg.PrimaryServerUrl, StringComparison.Ordinal) ||
                !string.Equals(_config.FallbackServerUrl, newCfg.FallbackServerUrl, StringComparison.Ordinal) ||
                !string.Equals(_config.AuthToken, newCfg.AuthToken, StringComparison.Ordinal) ||
                !string.Equals(_config.StoreId, newCfg.StoreId, StringComparison.Ordinal);

            _config.PrimaryServerUrl = newCfg.PrimaryServerUrl;
            _config.FallbackServerUrl = newCfg.FallbackServerUrl;
            _config.AuthToken = newCfg.AuthToken;
            _config.StoreId = newCfg.StoreId;
            _config.StoreName = newCfg.StoreName;
            _config.HeartbeatIntervalSeconds = newCfg.HeartbeatIntervalSeconds;
            _config.ReconnectIntervalSeconds = newCfg.ReconnectIntervalSeconds;
            _config.EnableAudio = newCfg.EnableAudio;
            _audioPlayer.Enabled = newCfg.EnableAudio;

            if (needReconnect)
            {
                Logger.Info("连接参数已变更，正在触发重新连接: " + _config.PrimaryServerUrl);
                _isAuthenticated = false;
                _wsClient.Close();
            }
        }

        public void Start()
        {
            if (_running) return;
            _running = true;
            _workerThread = new Thread(WorkerLoop);
            _workerThread.IsBackground = true;
            _workerThread.Name = "CoreService-Worker";
            _workerThread.Start();
            Logger.Info("CoreService 已启动: store=" + _config.StoreId + " role=" + _config.Role);
        }

        /// <summary>
        /// 发送业务消息（可靠投递模式）：
        /// 一律先落盘写入本地离线队列，再由后台补发线程发送并等待服务端 ACK 确认后才出队，
        /// 结合服务端 msg_id 幂等去重，做到断网/半失败不丢单且不重复入账。
        /// </summary>
        public bool SendOrEnqueue(ProtocolMessage msg)
        {
            if (msg == null) return false;
            if (string.IsNullOrEmpty(msg.msg_id))
            {
                msg.msg_id = Guid.NewGuid().ToString("N");
            }
            string json = msg.ToJson();
            _offlineQueue.Enqueue(json);
            RaiseQueueCount();

            if (IsOnline)
            {
                TryFlushOfflineQueueAsync();
                return true;
            }

            Logger.Warn("当前离线，消息已写入本地离线队列: type=" + msg.type + " 待发=" + _offlineQueue.Count);
            return false;
        }

        private void WorkerLoop()
        {
            while (_running)
            {
                try
                {
                    if (!_wsClient.IsConnected)
                    {
                        _isAuthenticated = false;
                        string targetUrl = PickServerUrl();
                        _activeUrl = targetUrl;
                        Logger.Info("尝试连接中转服务器: " + targetUrl);
                        bool ok = _wsClient.Connect(targetUrl, _config.AuthToken, _config.StoreId, _config.Role, 6000);
                        if (!ok)
                        {
                            _attemptCount++;
                            RaiseConnectionState(false, "连接失败，等待重连");
                            SleepInterruptible(_config.ReconnectIntervalSeconds * 1000);
                            continue;
                        }
                        _attemptCount = 0;
                        _lastPingSent = DateTime.UtcNow;
                        TouchServerActivity();
                    }
                    else
                    {
                        // P1-3：检测半开僵尸连接（超过 3 倍心跳周期或 45 秒无任何下行帧即主动重连）
                        DateTime lastAct;
                        lock (_activityLock) { lastAct = _lastServerActivityUtc; }
                        int staleThresholdSec = Math.Max(45, _config.HeartbeatIntervalSeconds * 3);
                        if (lastAct != DateTime.MinValue && (DateTime.UtcNow - lastAct).TotalSeconds >= staleThresholdSec)
                        {
                            Logger.Warn("检测到服务端心跳超时（假在线），主动断开重连: 静默秒数=" + (int)(DateTime.UtcNow - lastAct).TotalSeconds);
                            _isAuthenticated = false;
                            TouchServerActivityClear();
                            _wsClient.Close();
                            SleepInterruptible(1000);
                            continue;
                        }

                        // 定时发送应用层心跳
                        if ((DateTime.UtcNow - _lastPingSent).TotalSeconds >= _config.HeartbeatIntervalSeconds)
                        {
                            ProtocolMessage ping = ProtocolMessage.Create("ping", _config.StoreId, _config.Role, null);
                            _wsClient.SendText(ping.ToJson());
                            _lastPingSent = DateTime.UtcNow;
                        }

                        // 若在线且离线队列有积压，触发顺序补发
                        if (_isAuthenticated && _offlineQueue.Count > 0)
                        {
                            FlushOfflineQueue();
                        }
                    }
                }
                catch (Exception ex)
                {
                    Logger.Error("CoreService 后台循环异常", ex);
                }

                SleepInterruptible(500);
            }
        }

        /// <summary>
        /// 优先使用 PrimaryServerUrl（wss://），失败时自动轮换 FallbackServerUrl（ws:// 兜底）。
        /// </summary>
        private string PickServerUrl()
        {
            bool hasPrimary = !string.IsNullOrEmpty(_config.PrimaryServerUrl);
            bool hasFallback = !string.IsNullOrEmpty(_config.FallbackServerUrl);
            if (hasPrimary && hasFallback && _config.PrimaryServerUrl != _config.FallbackServerUrl)
            {
                return (_attemptCount % 2 == 0) ? _config.PrimaryServerUrl : _config.FallbackServerUrl;
            }
            return hasPrimary ? _config.PrimaryServerUrl : _config.FallbackServerUrl;
        }

        private void TryFlushOfflineQueueAsync()
        {
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                FlushOfflineQueue();
            });
        }

        private void FlushOfflineQueue()
        {
            if (_isFlushing) return;
            lock (_flushLock)
            {
                if (_isFlushing) return;
                _isFlushing = true;
                try
                {
                    int sent = 0;
                    while (_running && IsOnline && _offlineQueue.Count > 0)
                    {
                        string head = _offlineQueue.Peek();
                        if (string.IsNullOrEmpty(head))
                        {
                            _offlineQueue.Dequeue();
                            RaiseQueueCount();
                            continue;
                        }

                        ProtocolMessage parsed = null;
                        try { parsed = ProtocolMessage.FromJson(head); } catch { }
                        if (parsed == null || string.IsNullOrEmpty(parsed.type))
                        {
                            Logger.Warn("离线队列检测到损坏行，已跳过丢弃");
                            _offlineQueue.Dequeue();
                            RaiseQueueCount();
                            continue;
                        }

                        string expectedMsgId = parsed.msg_id ?? "";
                        bool needsAck = !string.IsNullOrEmpty(expectedMsgId) && (
                            parsed.type == "order_new" ||
                            parsed.type == "order_status_update" ||
                            parsed.type == "order_cancel" ||
                            parsed.type == "order_ready" ||
                            parsed.type == "order_refund_confirm" ||
                            parsed.type == "merchant_pause_update" ||
                            parsed.type == "call_alert");

                        if (needsAck)
                        {
                            lock (_ackLock)
                            {
                                _waitingAckMsgId = expectedMsgId;
                                _waitingAckMatched = false;
                                _ackEvent.Reset();
                            }
                        }

                        if (!_wsClient.SendText(head))
                        {
                            ClearWaitingAck();
                            break;
                        }

                        if (needsAck)
                        {
                            bool signaled = _ackEvent.WaitOne(5000);
                            bool matched;
                            lock (_ackLock)
                            {
                                matched = signaled && _waitingAckMatched;
                                _waitingAckMsgId = "";
                                _waitingAckMatched = false;
                            }
                            if (!matched)
                            {
                                Logger.Warn("等待服务端 ACK 超时或断开，保留队首待重发: type=" + parsed.type + " msg_id=" + expectedMsgId);
                                break;
                            }
                        }

                        _offlineQueue.Dequeue();
                        sent++;
                        RaiseQueueCount();
                    }
                    if (sent > 0)
                    {
                        Logger.Info("可靠发送/补发完成: 已获服务端 ACK " + sent + " 条，剩余=" + _offlineQueue.Count);
                    }
                }
                finally
                {
                    ClearWaitingAck();
                    _isFlushing = false;
                }
            }
        }

        private void ClearWaitingAck()
        {
            lock (_ackLock)
            {
                _waitingAckMsgId = "";
                _waitingAckMatched = false;
            }
        }

        private static bool IsAckMessageType(string type)
        {
            return type == "order_ack" ||
                   type == "order_status_ack" ||
                   type == "order_cancel_ack" ||
                   type == "order_ready_ack" ||
                   type == "order_refund_ack" ||
                   type == "merchant_pause_ack" ||
                   type == "call_ack";
        }

        private void TouchServerActivity()
        {
            lock (_activityLock)
            {
                _lastServerActivityUtc = DateTime.UtcNow;
            }
        }

        private void TouchServerActivityClear()
        {
            lock (_activityLock)
            {
                _lastServerActivityUtc = DateTime.MinValue;
            }
        }

        private void OnWsConnected()
        {
            TouchServerActivity();
            Logger.Info("WebSocket 传输层已连接: " + _activeUrl);
        }

        private void OnWsTextMessage(string text)
        {
            TouchServerActivity();
            try
            {
                ProtocolMessage msg = ProtocolMessage.FromJson(text);
                if (msg == null) return;

                if (msg.type == "auth_ok")
                {
                    _isAuthenticated = true;
                    Logger.Info("WebSocket 鉴权成功: store=" + _config.StoreId + " role=" + _config.Role);
                    RaiseConnectionState(true, "在线");
                    TryFlushOfflineQueueAsync();
                    return;
                }
                if (msg.type == "auth_error")
                {
                    string reason = JsonHelper.GetString(msg.payload, "reason");
                    _isAuthenticated = false;
                    Logger.Error("WebSocket 鉴权被拒: " + reason);
                    RaiseConnectionState(false, "鉴权失败: " + reason);
                    return;
                }
                if (msg.type == "pong")
                {
                    return;
                }
                if (IsAckMessageType(msg.type))
                {
                    string refId = JsonHelper.GetString(msg.payload, "ref_msg_id");
                    if (!string.IsNullOrEmpty(refId))
                    {
                        lock (_ackLock)
                        {
                            if (!string.IsNullOrEmpty(_waitingAckMsgId) &&
                                string.Equals(_waitingAckMsgId, refId, StringComparison.Ordinal))
                            {
                                _waitingAckMatched = true;
                                _ackEvent.Set();
                            }
                        }
                    }
                }

                Action<ProtocolMessage> handler = MessageReceived;
                if (handler != null) handler(msg);
            }
            catch (Exception ex)
            {
                Logger.Error("处理服务端消息失败: " + text, ex);
            }
        }

        private void OnWsDisconnected(string reason)
        {
            _isAuthenticated = false;
            lock (_ackLock)
            {
                if (!string.IsNullOrEmpty(_waitingAckMsgId))
                {
                    _waitingAckMatched = false;
                    _ackEvent.Set();
                }
            }
            Logger.Warn("WebSocket 已断开: " + reason);
            RaiseConnectionState(false, "离线: " + reason);
        }

        private void OnWsError(string error)
        {
            Logger.Warn("WebSocket 错误: " + error);
        }

        private void RaiseConnectionState(bool online, string text)
        {
            Action<bool, string> handler = ConnectionStateChanged;
            if (handler != null) handler(online, text);
        }

        private void RaiseQueueCount()
        {
            Action<int> handler = OfflineQueueCountChanged;
            if (handler != null) handler(_offlineQueue.Count);
        }

        private void SleepInterruptible(int totalMs)
        {
            int elapsed = 0;
            while (_running && elapsed < totalMs)
            {
                Thread.Sleep(100);
                elapsed += 100;
            }
        }

        public void Dispose()
        {
            _running = false;
            try
            {
                if (_workerThread != null && _workerThread.IsAlive)
                {
                    _workerThread.Join(1500);
                }
            }
            catch { }
            _wsClient.Dispose();
            _audioPlayer.Dispose();
            try { _ackEvent.Dispose(); } catch { }
        }
    }
}
