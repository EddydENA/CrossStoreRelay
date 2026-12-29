using System;
using System.Collections.Generic;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.DataSources;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.Modules
{
    /// <summary>
    /// 网吧现场呼叫业务模块：
    /// 监听呼叫源信号 -> 去重 -> 封装标准 call_alert JSON 上报云端 -> 触发本地音频播报与弹窗提醒。
    /// </summary>
    public class CallingModule : IDisposable
    {
        private readonly CoreService _core;
        private readonly AppConfig _config;
        private readonly List<ICallDataSource> _sources = new List<ICallDataSource>();
        private readonly object _callsLock = new object();
        private readonly List<CallRecord> _calls = new List<CallRecord>();
        private readonly HashSet<string> _seenCallIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        public event Action<CallRecord> CallAdded;
        public event Action<CallRecord> CallUpdated;

        public CallingModule(CoreService core)
        {
            _core = core;
            _config = core.Config;
            _core.MessageReceived += OnMessageReceived;
        }

        public void RegisterSource(ICallDataSource source)
        {
            if (source == null) return;
            source.CallCaptured += OnSourceCallCaptured;
            _sources.Add(source);
        }

        public void StartAllSources()
        {
            foreach (ICallDataSource src in _sources)
            {
                try
                {
                    src.Start();
                }
                catch (Exception ex)
                {
                    Logger.Error("启动呼叫数据源失败: " + src.Name, ex);
                }
            }
        }

        public void StopAllSources()
        {
            foreach (ICallDataSource src in _sources)
            {
                try
                {
                    src.Stop();
                }
                catch { }
            }
        }

        public List<CallRecord> GetAllCalls()
        {
            lock (_callsLock)
            {
                List<CallRecord> copy = new List<CallRecord>(_calls);
                copy.Sort(delegate(CallRecord a, CallRecord b)
                {
                    return b.CreatedAt.CompareTo(a.CreatedAt);
                });
                return copy;
            }
        }

        public int GetUnhandledCount()
        {
            int count = 0;
            lock (_callsLock)
            {
                foreach (CallRecord c in _calls)
                {
                    if (!c.Handled) count++;
                }
            }
            return count;
        }

        public void MarkHandled(string callId)
        {
            CallRecord target = null;
            lock (_callsLock)
            {
                foreach (CallRecord c in _calls)
                {
                    if (string.Equals(c.CallId, callId, StringComparison.OrdinalIgnoreCase))
                    {
                        c.Handled = true;
                        target = c;
                        break;
                    }
                }
            }
            if (target != null)
            {
                Action<CallRecord> handler = CallUpdated;
                if (handler != null) handler(target);
            }
        }

        private void OnSourceCallCaptured(CallRecord call)
        {
            if (call == null) return;
            call.StoreId = _config.StoreId;
            if (string.IsNullOrEmpty(call.CallId))
            {
                call.CallId = "call_" + call.Host + "_" + call.CreatedAt;
            }

            if (!AddIfNew(call)) return;

            Logger.Info("捕获呼叫事件: host=" + call.Host + " role=" + call.Role + " title=" + call.Title);

            ProtocolMessage msg = ProtocolMessage.Create("call_alert", _config.StoreId, _config.Role, call.ToPayload());
            msg.source_store_id = _config.StoreId;
            _core.SendOrEnqueue(msg);

            _core.Audio.EnqueueCallAlert();
            Action<CallRecord> handler = CallAdded;
            if (handler != null) handler(call);
        }

        private void OnMessageReceived(ProtocolMessage msg)
        {
            if (msg == null || msg.type != "call_alert") return;
            CallRecord call = CallRecord.FromPayload(msg.payload);
            call.StoreId = msg.source_store_id;
            if (!AddIfNew(call)) return;

            _core.Audio.EnqueueCallAlert();
            Action<CallRecord> handler = CallAdded;
            if (handler != null) handler(call);
        }

        private bool AddIfNew(CallRecord call)
        {
            lock (_callsLock)
            {
                if (_seenCallIds.Contains(call.CallId)) return false;
                _seenCallIds.Add(call.CallId);
                _calls.Add(call);
                return true;
            }
        }

        public void Dispose()
        {
            StopAllSources();
        }
    }
}
