using System;
using System.IO;
using System.Text;
using System.Threading;
using CrossStoreRelay.Client.Core;

namespace CrossStoreRelay.Client.DataSources
{
    /// <summary>
    /// 通用非独占日志增量读取器。
    /// 以 FileShare.ReadWrite | FileShare.Delete 打开文件，不干扰商业收银程序写入；
    /// 1) 强制按北京时间（UTC+8）解析 {date} (yyyyMMdd)；
    /// 2) 跨零点切换前先补读旧文件末尾，且新文件存在后才切换，防止尾单丢失；
    /// 3) 按最后一个换行符 (\n) 推进偏移，避免读写并发造成半行 JSON 截断。
    /// </summary>
    public class LogTailWatcher : IDisposable
    {
        private const int MaxChunkBytes = 2 * 1024 * 1024;

        private readonly string _directory;
        private readonly string _filePattern;
        private readonly bool _startFromEnd;
        private readonly Action<string> _onLine;
        private readonly Func<DateTime> _beijingClock;
        private readonly AutoResetEvent _signal = new AutoResetEvent(false);

        private FileSystemWatcher _watcher;
        private Thread _worker;
        private volatile bool _running;
        private string _currentFile = "";
        private long _offset = 0;

        public LogTailWatcher(string directory, string filePattern, bool startFromEnd, Action<string> onLine)
            : this(directory, filePattern, startFromEnd, onLine, delegate() { return DateTime.UtcNow.AddHours(8); })
        {
        }

        public LogTailWatcher(string directory, string filePattern, bool startFromEnd, Action<string> onLine, Func<DateTime> beijingClock)
        {
            _directory = directory ?? "";
            _filePattern = filePattern ?? "";
            _startFromEnd = startFromEnd;
            _onLine = onLine;
            _beijingClock = beijingClock != null ? beijingClock : delegate() { return DateTime.UtcNow.AddHours(8); };
        }

        public void Start()
        {
            if (_running) return;
            _running = true;

            try
            {
                if (Directory.Exists(_directory))
                {
                    _watcher = new FileSystemWatcher(_directory);
                    _watcher.NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.FileName;
                    _watcher.Changed += OnFileEvent;
                    _watcher.Created += OnFileEvent;
                    _watcher.EnableRaisingEvents = true;
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("初始化 FileSystemWatcher 失败，将仅使用定时轮询: " + ex.Message);
            }

            _worker = new Thread(WatchLoop);
            _worker.IsBackground = true;
            _worker.Name = "LogTailWatcher";
            _worker.Start();
        }

        public void Stop()
        {
            _running = false;
            _signal.Set();
            if (_watcher != null)
            {
                try
                {
                    _watcher.EnableRaisingEvents = false;
                    _watcher.Dispose();
                }
                catch { }
                _watcher = null;
            }
            if (_worker != null && _worker.IsAlive)
            {
                try { _worker.Join(1000); } catch { }
            }
        }

        public void Dispose()
        {
            Stop();
            _signal.Close();
        }

        private void OnFileEvent(object sender, FileSystemEventArgs e)
        {
            _signal.Set();
        }

        private string ResolveTodayFile()
        {
            string fileName = _filePattern.Replace("{date}", _beijingClock().ToString("yyyyMMdd"));
            return Path.Combine(_directory, fileName);
        }

        private void WatchLoop()
        {
            bool firstBind = true;
            while (_running)
            {
                try
                {
                    string target = ResolveTodayFile();
                    if (firstBind)
                    {
                        _currentFile = target;
                        if (File.Exists(_currentFile) && _startFromEnd)
                        {
                            FileInfo fi = new FileInfo(_currentFile);
                            _offset = fi.Length;
                        }
                        else
                        {
                            _offset = 0;
                        }
                        firstBind = false;
                        Logger.Info("日志监听绑定文件: " + _currentFile + " 初始偏移=" + _offset);
                    }
                    else if (!string.Equals(target, _currentFile, StringComparison.OrdinalIgnoreCase))
                    {
                        // 跨零点换日：先补读旧文件末尾，确认新文件已生成后再切换，防止 23:59:59 尾单丢失
                        ReadNewLines();
                        if (File.Exists(target))
                        {
                            string oldFile = _currentFile;
                            _currentFile = target;
                            _offset = 0;
                            Logger.Info("日志监听跨零点切换: " + oldFile + " -> " + _currentFile);
                        }
                    }

                    ReadNewLines();
                }
                catch (Exception ex)
                {
                    Logger.Warn("读取日志增量异常 (" + _currentFile + "): " + ex.Message);
                }

                // FileSystemWatcher 唤醒 + 500ms 轮询兜底
                _signal.WaitOne(500);
            }
        }

        private void ReadNewLines()
        {
            if (string.IsNullOrEmpty(_currentFile) || !File.Exists(_currentFile)) return;

            using (FileStream fs = new FileStream(_currentFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                if (fs.Length < _offset)
                {
                    // 文件被截断或轮转重建
                    _offset = 0;
                }
                if (fs.Length == _offset) return;

                while (fs.Length > _offset)
                {
                    long startOffset = _offset;
                    long remaining = fs.Length - startOffset;
                    int toRead = remaining > MaxChunkBytes ? MaxChunkBytes : (int)remaining;

                    fs.Seek(startOffset, SeekOrigin.Begin);
                    byte[] buf = new byte[toRead];
                    int bytesRead = 0;
                    while (bytesRead < toRead)
                    {
                        int n = fs.Read(buf, bytesRead, toRead - bytesRead);
                        if (n <= 0) break;
                        bytesRead += n;
                    }
                    if (bytesRead <= 0) break;

                    // 从后往前寻找最后一个换行符 \n (0x0A)，未写完的半行保留至下一轮合并
                    int lastLf = -1;
                    for (int i = bytesRead - 1; i >= 0; i--)
                    {
                        if (buf[i] == 0x0A)
                        {
                            lastLf = i;
                            break;
                        }
                    }

                    if (lastLf < 0)
                    {
                        // 单行超过 2MB 仍无换行时才强行提交，防止长期卡死
                        if (remaining > MaxChunkBytes)
                        {
                            EmitDecodedLines(buf, bytesRead, startOffset == 0);
                            _offset = startOffset + bytesRead;
                            continue;
                        }
                        break;
                    }

                    EmitDecodedLines(buf, lastLf, startOffset == 0);
                    _offset = startOffset + lastLf + 1;
                }
            }
        }

        private void EmitDecodedLines(byte[] buf, int length, bool stripBom)
        {
            if (length <= 0) return;
            string text = Encoding.UTF8.GetString(buf, 0, length);
            if (stripBom && text.Length > 0 && text[0] == '\uFEFF')
            {
                text = text.Substring(1);
            }
            string[] lines = text.Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i].TrimEnd('\r');
                if (_onLine != null && line.Length > 0)
                {
                    _onLine(line);
                }
            }
        }
    }
}
