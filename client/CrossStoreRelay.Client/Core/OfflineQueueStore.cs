using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// 本地持久化离线队列（JSON Lines 格式）。
    /// 断网时立即落盘保存，重连后按 FIFO 顺序补发并逐条清除，杜绝丢单。
    /// </summary>
    public class OfflineQueueStore
    {
        private readonly object _sync = new object();
        private readonly string _filePath;
        private readonly List<string> _items = new List<string>();

        public OfflineQueueStore(string filePath)
        {
            _filePath = filePath;
            LoadFromDisk();
        }

        public int Count
        {
            get
            {
                lock (_sync)
                {
                    return _items.Count;
                }
            }
        }

        public string FilePath
        {
            get { return _filePath; }
        }

        /// <summary>
        /// 入队并立即刷入磁盘。
        /// </summary>
        public void Enqueue(string jsonLine)
        {
            if (string.IsNullOrEmpty(jsonLine)) return;
            string cleaned = jsonLine.Replace("\r", "").Replace("\n", "");
            lock (_sync)
            {
                _items.Add(cleaned);
                EnsureParentDir();
                using (FileStream fs = new FileStream(_filePath, FileMode.Append, FileAccess.Write, FileShare.Read))
                using (StreamWriter sw = new StreamWriter(fs, Encoding.UTF8))
                {
                    sw.WriteLine(cleaned);
                    sw.Flush();
                    fs.Flush(true);
                }
            }
        }

        /// <summary>
        /// 查看队首消息（不移除）。
        /// </summary>
        public string Peek()
        {
            lock (_sync)
            {
                return _items.Count > 0 ? _items[0] : null;
            }
        }

        /// <summary>
        /// 确认队首消息补发成功，移除并原子重写持久化文件。
        /// </summary>
        public void Dequeue()
        {
            lock (_sync)
            {
                if (_items.Count == 0) return;
                _items.RemoveAt(0);
                RewriteFileLocked();
            }
        }

        /// <summary>
        /// 清空队列（主要用于测试或人工维护）。
        /// </summary>
        public void Clear()
        {
            lock (_sync)
            {
                _items.Clear();
                RewriteFileLocked();
            }
        }

        private void LoadFromDisk()
        {
            lock (_sync)
            {
                _items.Clear();
                if (!File.Exists(_filePath))
                {
                    string orphanTmp = _filePath + ".tmp";
                    if (File.Exists(orphanTmp))
                    {
                        try
                        {
                            File.Move(orphanTmp, _filePath);
                            Logger.Warn("检测到上次异常断电遗留的离线队列临时文件，已自动恢复: " + _filePath);
                        }
                        catch (Exception ex)
                        {
                            Logger.Error("恢复离线队列临时文件失败: " + orphanTmp, ex);
                            return;
                        }
                    }
                    else
                    {
                        return;
                    }
                }
                try
                {
                    string[] lines = File.ReadAllLines(_filePath, Encoding.UTF8);
                    foreach (string line in lines)
                    {
                        if (!string.IsNullOrWhiteSpace(line))
                        {
                            _items.Add(line.Trim());
                        }
                    }
                }
                catch (Exception ex)
                {
                    Logger.Error("读取离线队列失败: " + _filePath, ex);
                }
            }
        }

        private void RewriteFileLocked()
        {
            try
            {
                EnsureParentDir();
                string tempPath = _filePath + ".tmp";
                using (FileStream fs = new FileStream(tempPath, FileMode.Create, FileAccess.Write, FileShare.None))
                using (StreamWriter sw = new StreamWriter(fs, Encoding.UTF8))
                {
                    for (int i = 0; i < _items.Count; i++)
                    {
                        sw.WriteLine(_items[i]);
                    }
                    sw.Flush();
                    fs.Flush(true);
                }
                if (File.Exists(_filePath))
                {
                    // Windows 内核级原子替换，杜绝 Delete->Move 瞬间断电导致离线队列丢失
                    File.Replace(tempPath, _filePath, null, true);
                }
                else
                {
                    File.Move(tempPath, _filePath);
                }
            }
            catch (Exception ex)
            {
                Logger.Error("重写离线队列失败: " + _filePath, ex);
            }
        }

        private void EnsureParentDir()
        {
            string dir = Path.GetDirectoryName(_filePath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
            {
                Directory.CreateDirectory(dir);
            }
        }
    }
}
