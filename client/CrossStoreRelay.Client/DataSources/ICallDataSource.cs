using System;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 网吧现场呼叫数据采集层接口。
    /// </summary>
    public interface ICallDataSource
    {
        string Name { get; }
        event Action<CallRecord> CallCaptured;
        void Start();
        void Stop();
    }
}
