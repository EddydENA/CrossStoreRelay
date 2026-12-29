using System;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 第三方点单数据采集层可插拔接口。
    /// 支持虚拟打印机 9100 端口监听、熊猫日志监听、Mock 测试源或只读数据库扩展。
    /// </summary>
    public interface IOrderDataSource
    {
        string Name { get; }
        event Action<OrderRecord> OrderCaptured;
        void Start();
        void Stop();
    }
}
