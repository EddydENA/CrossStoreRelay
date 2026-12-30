using System;
using System.Collections.Concurrent;
using System.IO;
using System.Media;
using System.Threading;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// 本地音频播报 FIFO 队列（不使用云端 TTS 或 Windows SAPI）。
    /// 若 audio 目录下缺少预设 WAV 文件，自动合成合法的双音/三音提示音作为兜底，
    /// 后续用户可直接用录制的真人语音 WAV 同名覆盖。
    /// </summary>
    public class AudioQueuePlayer : IDisposable
    {
        private readonly string _audioDir;
        private readonly AudioFilesConfig _files;
        private readonly BlockingCollection<string> _queue = new BlockingCollection<string>(new ConcurrentQueue<string>());
        private readonly Thread _worker;
        private volatile bool _running;
        private volatile bool _muteForTest;
        private volatile bool _enabled = true;

        public AudioQueuePlayer(string audioDir, AudioFilesConfig files)
        {
            _audioDir = audioDir ?? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "audio");
            _files = files ?? new AudioFilesConfig();
            EnsureDefaultWaveFiles();

            _running = true;
            _worker = new Thread(PlaybackLoop);
            _worker.IsBackground = true;
            _worker.Name = "AudioQueuePlayer-FIFO";
            _worker.Start();
        }

        /// <summary>
        /// 是否静音（自动化测试时可开启以验证队列不重叠但不打扰桌面）。
        /// </summary>
        public bool MuteForTest
        {
            get { return _muteForTest; }
            set { _muteForTest = value; }
        }

        /// <summary>
        /// 是否启用声音播报（默认开启；合作商户端开启，网吧前台可按需关闭）。
        /// </summary>
        public bool Enabled
        {
            get { return _enabled; }
            set { _enabled = value; }
        }

        public int PendingCount
        {
            get { return _queue.Count; }
        }

        public void EnqueueNewOrder()
        {
            EnqueueFile(_files.NewOrder);
        }

        public void EnqueueAccepted()
        {
            EnqueueFile(_files.Accepted);
        }

        public void EnqueueRejected()
        {
            EnqueueFile(_files.Rejected);
        }

        public void EnqueueCallAlert()
        {
            EnqueueFile(_files.CallAlert);
        }

        public void EnqueueMerchantAccepted()
        {
            EnqueueFile(_files.MerchantAccepted);
        }

        public void EnqueueMerchantRejected()
        {
            EnqueueFile(_files.MerchantRejected);
        }

        public void EnqueueOrderCancelled()
        {
            EnqueueFile(_files.OrderCancelled);
        }

        public void EnqueueMerchantOffline()
        {
            EnqueueFile(_files.MerchantOffline);
        }

        public void EnqueueMerchantOnline()
        {
            EnqueueFile(_files.MerchantOnline);
        }

        public void EnqueueFile(string fileName)
        {
            if (!_running || !_enabled || string.IsNullOrEmpty(fileName)) return;
            string fullPath = Path.IsPathRooted(fileName) ? fileName : Path.Combine(_audioDir, fileName);
            if (!File.Exists(fullPath))
            {
                Logger.Warn("音频文件不存在，跳过播报: " + fullPath);
                return;
            }
            try
            {
                _queue.Add(fullPath);
            }
            catch (InvalidOperationException)
            {
                // 队列已关闭
            }
        }

        private void PlaybackLoop()
        {
            foreach (string path in _queue.GetConsumingEnumerable())
            {
                if (!_running) break;
                try
                {
                    if (_muteForTest)
                    {
                        Thread.Sleep(30);
                        continue;
                    }
                    using (SoundPlayer player = new SoundPlayer(path))
                    {
                        player.Load();
                        player.PlaySync(); // 严格顺序播报，不重叠
                    }
                }
                catch (Exception ex)
                {
                    Logger.Warn("音频播放失败 (" + path + "): " + ex.Message);
                }
            }
        }

        private void EnsureDefaultWaveFiles()
        {
            try
            {
                if (!Directory.Exists(_audioDir))
                {
                    Directory.CreateDirectory(_audioDir);
                }
                EnsureWave(_files.NewOrder, new int[] { 660, 880, 1100 }, 160);
                EnsureWave(_files.Accepted, new int[] { 523, 659, 784 }, 140);
                EnsureWave(_files.Rejected, new int[] { 440, 311, 440 }, 220);
                EnsureWave(_files.CallAlert, new int[] { 880, 660, 880 }, 180);
                EnsureWave(_files.MerchantAccepted, new int[] { 587, 784 }, 150);
                EnsureWave(_files.MerchantRejected, new int[] { 392, 294 }, 180);
                EnsureWave(_files.OrderCancelled, new int[] { 660, 440, 330 }, 180);
                EnsureWave(_files.MerchantOffline, new int[] { 523, 392, 294, 294 }, 220);
                EnsureWave(_files.MerchantOnline, new int[] { 440, 554, 659, 880 }, 160);
            }
            catch (Exception ex)
            {
                Logger.Warn("初始化默认提示音 WAV 失败: " + ex.Message);
            }
        }

        private void EnsureWave(string fileName, int[] freqs, int toneMs)
        {
            if (string.IsNullOrEmpty(fileName)) return;
            string fullPath = Path.IsPathRooted(fileName) ? fileName : Path.Combine(_audioDir, fileName);
            if (File.Exists(fullPath)) return;
            WriteToneWav(fullPath, freqs, toneMs);
        }

        /// <summary>
        /// 合成标准 16-bit 单声道 PCM WAV 文件（采样率 22050Hz）。
        /// </summary>
        private static void WriteToneWav(string filePath, int[] freqs, int toneMs)
        {
            int sampleRate = 22050;
            int gapMs = 40;
            int toneSamples = sampleRate * toneMs / 1000;
            int gapSamples = sampleRate * gapMs / 1000;
            int totalSamples = freqs.Length * toneSamples + Math.Max(0, freqs.Length - 1) * gapSamples;
            int dataBytes = totalSamples * 2;

            using (FileStream fs = new FileStream(filePath, FileMode.Create, FileAccess.Write))
            using (BinaryWriter bw = new BinaryWriter(fs))
            {
                // RIFF header
                bw.Write(new char[] { 'R', 'I', 'F', 'F' });
                bw.Write(36 + dataBytes);
                bw.Write(new char[] { 'W', 'A', 'V', 'E' });

                // fmt chunk
                bw.Write(new char[] { 'f', 'm', 't', ' ' });
                bw.Write(16);
                bw.Write((short)1); // PCM
                bw.Write((short)1); // 单声道
                bw.Write(sampleRate);
                bw.Write(sampleRate * 2);
                bw.Write((short)2);
                bw.Write((short)16);

                // data chunk
                bw.Write(new char[] { 'd', 'a', 't', 'a' });
                bw.Write(dataBytes);

                for (int t = 0; t < freqs.Length; t++)
                {
                    double freq = freqs[t];
                    for (int i = 0; i < toneSamples; i++)
                    {
                        double env = 1.0;
                        int fade = sampleRate / 100;
                        if (i < fade) env = (double)i / fade;
                        else if (i > toneSamples - fade) env = (double)(toneSamples - i) / fade;

                        double sample = Math.Sin(2.0 * Math.PI * freq * i / sampleRate) * 0.35 * env;
                        short pcm = (short)(sample * short.MaxValue);
                        bw.Write(pcm);
                    }
                    if (t < freqs.Length - 1)
                    {
                        for (int g = 0; g < gapSamples; g++)
                        {
                            bw.Write((short)0);
                        }
                    }
                }
            }
        }

        public void Dispose()
        {
            _running = false;
            try
            {
                _queue.CompleteAdding();
            }
            catch { }
            try
            {
                if (_worker != null && _worker.IsAlive)
                {
                    _worker.Join(1000);
                }
            }
            catch { }
            _queue.Dispose();
        }
    }
}
