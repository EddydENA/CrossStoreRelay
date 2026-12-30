using System;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using CrossStoreRelay.Client.Core;
using CrossStoreRelay.Client.DataSources;
using CrossStoreRelay.Client.Models;
using CrossStoreRelay.Client.Modules;
using CrossStoreRelay.Client.UI;

namespace CrossStoreRelay.Client
{
    static class Program
    {
        private static Mutex _singleMutex;

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += OnUiThreadException;
            AppDomain.CurrentDomain.UnhandledException += OnDomainException;

            // 兼容纯 .NET 4.0 与 Win7 SP1：安全尝试启用 TLS 1.2（3072），不支持时自动回退 TLS 1.0
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
            }
            catch (NotSupportedException)
            {
                try { ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls; } catch { }
            }
            catch (ArgumentException)
            {
                try { ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls; } catch { }
            }

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string configPath = Path.Combine(baseDir, "config.json");
            AppConfig config = AppConfig.LoadOrCreate(configPath);

            // 按门店与角色生成单实例锁，允许同机联调前台+商户两个实例，但禁止重复多开同角色
            string mutexName = "Global\\CrossStoreRelay_" + config.StoreId + "_" + config.Role;
            bool createdNew;
            _singleMutex = new Mutex(true, mutexName, out createdNew);
            if (!createdNew)
            {
                MessageBox.Show("相同门店与角色的中转客户端已在运行：" + config.StoreId + " (" + config.Role + ")",
                    "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            Logger.Info("========== 客户端启动 ==========");
            Logger.Info("版本: .NET Framework 4.0+ (x86, CLR " + Environment.Version + ")  store=" + config.StoreId + " role=" + config.Role);

            bool isMerchant = string.Equals(config.Role, "merchant", StringComparison.OrdinalIgnoreCase);

            using (CoreService core = new CoreService(config))
            using (OrderingModule ordering = new OrderingModule(core))
            {
                ordering.SetConfigFilePath(configPath);
                MockOrderSource mockSource = config.DataSources.EnableMockSource ? new MockOrderSource() : null;
                PandaWebLogOrderSource webLogSource = null;
                TcpPrintListener tcpListener = null;

                if (!isMerchant)
                {
                    if (config.DataSources.EnablePandaWebLog)
                    {
                        webLogSource = new PandaWebLogOrderSource(
                            config.DataSources.PandaWebLogDir,
                            config.DataSources.PandaWebLogPattern,
                            config.DataSources.LogStartFromEnd);
                        ordering.RegisterSource(webLogSource);
                    }

                    if (config.DataSources.EnablePandaTransferLog && config.DataSources.PandaTransferCaptureOrders)
                    {
                        PandaTransferLogSource transferSource = new PandaTransferLogSource(
                            config.DataSources.PandaTransferLogDir,
                            config.DataSources.PandaTransferLogPattern,
                            false,
                            true,
                            config.DataSources.LogStartFromEnd);
                        ordering.RegisterSource(transferSource);
                    }

                    // 始终实例化 TcpPrintListener 以便在【系统设置】中随时热开启/热关闭 9100 监听
                    tcpListener = new TcpPrintListener(
                        config.DataSources.TcpPrintHost,
                        config.DataSources.TcpPrintPort,
                        config.DataSources.TcpPrintForwardHost,
                        config.DataSources.TcpPrintForwardPort);
                    ordering.SetTcpPrintListener(tcpListener);
                    if (config.DataSources.EnableTcpPrintListener)
                    {
                        ordering.RegisterSource(tcpListener);
                    }
                    else
                    {
                        tcpListener.OrderCaptured += ordering.SubmitExternalCapturedOrder;
                    }

                    if (mockSource != null)
                    {
                        ordering.RegisterSource(mockSource);
                    }
                }

                DashboardForm dashboard = new DashboardForm(core, ordering, mockSource, webLogSource);
                System.Drawing.Icon appIcon = null;
                try
                {
                    appIcon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                }
                catch { }
                if (appIcon != null)
                {
                    dashboard.Icon = appIcon;
                }
                // 悬浮球按角色显示不同文字、配色并错开停靠位置，方便同机双开测试
                string brandLabel = string.IsNullOrEmpty(config.BrandName) ? "跨店点单" : config.BrandName;
                string ballLabel = isMerchant ? config.StoreName : brandLabel;
                int ballOffsetY = isMerchant ? -72 : 0;
                FloatingBallForm ball = new FloatingBallForm(ballLabel, ballOffsetY, isMerchant);
                string roleTitle = isMerchant ? (config.StoreName + "接单端") : (brandLabel + "前台端");

                using (TrayManager tray = new TrayManager(roleTitle + " [" + config.StoreId + "]", appIcon))
                using (ConfigHotReloader hotReloader = new ConfigHotReloader(configPath))
                {
                    ordering.SetHotReloader(hotReloader);
                    hotReloader.ConfigReloaded += delegate(AppConfig newCfg)
                    {
                        ordering.ApplyConfigUpdate(newCfg);
                        tray.ShowBalloon("配置已热更新", "已重新加载路由与出餐规则，当前商户路由数：" + newCfg.MerchantRoutes.Count, ToolTipIcon.Info);
                    };
                    ordering.CloudRulesSynced += delegate(int count)
                    {
                        tray.ShowBalloon("已同步云端商户规则", "老板总控后台规则已生效，当前合作商户数：" + count, ToolTipIcon.Info);
                    };

                    ball.BallClicked += delegate()
                    {
                        dashboard.PopupAndFocus();
                    };
                    tray.OpenDashboardRequested += delegate()
                    {
                        dashboard.PopupAndFocus();
                    };
                    tray.ExitRequested += delegate()
                    {
                        dashboard.AllowRealClose = true;
                        dashboard.Close();
                        ball.Close();
                        Application.Exit();
                    };

                    Action refreshBall = delegate()
                    {
                        ball.UpdateStatus(core.IsOnline, ordering.GetAttentionCount());
                    };

                    core.ConnectionStateChanged += delegate(bool online, string text) { refreshBall(); };
                    ordering.OrderChanged += delegate(OrderRecord o) { refreshBall(); };

                    // 先创建仪表盘窗口句柄以便后台线程 BeginInvoke 安全弹窗，平时缩为右侧悬浮球
                    IntPtr ensureHandle = dashboard.Handle;
                    if (ensureHandle != IntPtr.Zero)
                    {
                        ball.Show();
                        tray.ShowBalloon(roleTitle + "已启动", "已缩为右侧悬浮球（" + ballLabel + "），点击悬浮球或双击托盘图标可展开看板。", ToolTipIcon.Info);
                    }

                    core.Start();
                    ordering.StartAllSources();

                    Application.Run(ball);
                }
            }

            Logger.Info("========== 客户端退出 ==========");
        }

        private static void OnUiThreadException(object sender, ThreadExceptionEventArgs e)
        {
            Logger.Error("UI 线程未捕获异常", e.Exception);
        }

        private static void OnDomainException(object sender, UnhandledExceptionEventArgs e)
        {
            Logger.Error("全局未捕获异常", e.ExceptionObject as Exception);
        }
    }
}
