using System;
using System.IO;
using System.Threading;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// config.json 热重载监听器。
    /// 使用 FileSystemWatcher + 800ms 防抖定时器；修改保存后自动校验并重载，
    /// 若 JSON 存在语法错误则仅写警告日志、保持现有运行配置，绝不崩溃。
    /// </summary>
    public class ConfigHotReloader : IDisposable
    {
        private readonly string _configPath;
        private readonly string _fileName;
        private readonly FileSystemWatcher _watcher;
        private readonly Timer _debounceTimer;
        private long _suppressUntilTicks = 0;
        private volatile bool _disposed;

        public event Action<AppConfig> ConfigReloaded;

        /// <summary>
        /// 在程序自身写入 config.json 前短暂抑制文件监听事件，防止自触发重复弹窗与读写竞态。
        /// </summary>
        public void SuppressFor(int milliseconds)
        {
            int ms = milliseconds > 0 ? milliseconds : 1200;
            long untilTicks = DateTime.UtcNow.AddMilliseconds(ms).Ticks;
            Interlocked.Exchange(ref _suppressUntilTicks, untilTicks);
        }

        private bool IsSuppressed()
        {
            return DateTime.UtcNow.Ticks < Interlocked.Read(ref _suppressUntilTicks);
        }

        public ConfigHotReloader(string configPath)
        {
            _configPath = Path.GetFullPath(configPath);
            string dir = Path.GetDirectoryName(_configPath);
            _fileName = Path.GetFileName(_configPath);

            _debounceTimer = new Timer(OnDebounceElapsed, null, Timeout.Infinite, Timeout.Infinite);

            if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
            {
                _watcher = new FileSystemWatcher(dir);
                _watcher.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName | NotifyFilters.CreationTime;
                _watcher.Changed += OnFsEvent;
                _watcher.Created += OnFsEvent;
                _watcher.Renamed += OnFsRenamed;
                _watcher.EnableRaisingEvents = true;
                Logger.Info("已启用 config.json 热重载监听: " + _configPath);
            }
        }

        private void OnFsEvent(object sender, FileSystemEventArgs e)
        {
            if (_disposed || IsSuppressed()) return;
            if (string.Equals(e.Name, _fileName, StringComparison.OrdinalIgnoreCase))
            {
                ScheduleReload();
            }
        }

        private void OnFsRenamed(object sender, RenamedEventArgs e)
        {
            if (_disposed || IsSuppressed()) return;
            if (string.Equals(e.Name, _fileName, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(e.OldName, _fileName, StringComparison.OrdinalIgnoreCase))
            {
                ScheduleReload();
            }
        }

        private void ScheduleReload()
        {
            try
            {
                _debounceTimer.Change(800, Timeout.Infinite);
            }
            catch { }
        }

        private void OnDebounceElapsed(object state)
        {
            if (_disposed || IsSuppressed()) return;
            TriggerReloadNow();
        }

        /// <summary>
        /// 立即尝试读取并校验配置文件（成功则触发 ConfigReloaded）。
        /// </summary>
        public bool TriggerReloadNow()
        {
            AppConfig cfg;
            string err;
            if (!AppConfig.TryLoad(_configPath, out cfg, out err))
            {
                Logger.Warn("config.json 热重载失败，已保留原配置: " + err);
                return false;
            }

            Logger.Info("config.json 热重载成功，商户路由数=" + cfg.MerchantRoutes.Count + " 启用音频=" + cfg.EnableAudio);
            Action<AppConfig> handler = ConfigReloaded;
            if (handler != null) handler(cfg);
            return true;
        }

        public void Dispose()
        {
            _disposed = true;
            if (_watcher != null)
            {
                try
                {
                    _watcher.EnableRaisingEvents = false;
                    _watcher.Dispose();
                }
                catch { }
            }
            if (_debounceTimer != null)
            {
                try { _debounceTimer.Dispose(); } catch { }
            }
        }
    }
}
