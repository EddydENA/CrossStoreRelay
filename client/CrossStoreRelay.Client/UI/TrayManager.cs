using System;
using System.Drawing;
using System.Windows.Forms;

namespace CrossStoreRelay.Client.UI
{
    /// <summary>
    /// 系统托盘图标管理器。
    /// </summary>
    public class TrayManager : IDisposable
    {
        private readonly NotifyIcon _notifyIcon;

        public event Action OpenDashboardRequested;
        public event Action ExitRequested;

        public TrayManager(string tooltipText)
            : this(tooltipText, null)
        {
        }

        public TrayManager(string tooltipText, Icon customIcon)
        {
            ContextMenu menu = new ContextMenu();
            menu.MenuItems.Add("打开状态看板", delegate(object s, EventArgs e)
            {
                Action h = OpenDashboardRequested;
                if (h != null) h();
            });
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("退出程序", delegate(object s, EventArgs e)
            {
                Action h = ExitRequested;
                if (h != null) h();
            });

            _notifyIcon = new NotifyIcon();
            _notifyIcon.Icon = customIcon != null ? customIcon : SystemIcons.Application;
            _notifyIcon.Text = string.IsNullOrEmpty(tooltipText) ? "跨店点单中转" : tooltipText;
            _notifyIcon.ContextMenu = menu;
            _notifyIcon.Visible = true;
            _notifyIcon.DoubleClick += delegate(object s, EventArgs e)
            {
                Action h = OpenDashboardRequested;
                if (h != null) h();
            };
        }

        public void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            try
            {
                _notifyIcon.ShowBalloonTip(3000, title, text, icon);
            }
            catch { }
        }

        public void Dispose()
        {
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
        }
    }
}
