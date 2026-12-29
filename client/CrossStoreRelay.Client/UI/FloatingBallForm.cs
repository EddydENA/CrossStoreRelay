using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace CrossStoreRelay.Client.UI
{
    /// <summary>
    /// 贴边置顶高清胶囊悬浮徽章窗口。
    /// 采用 Win32 分层窗口（UpdateLayeredWindow + 32 位预乘 ARGB 位图），
    /// 彻底消除 TransparencyKey 导致的粉紫毛边与高 DPI 下文字偏移，同时完美兼容 Win7 SP1 与 Win10/11。
    /// </summary>
    public class FloatingBallForm : Form
    {
        private const int CanvasWidth = 136;
        private const int CanvasHeight = 52;

        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const byte AC_SRC_OVER = 0x00;
        private const byte AC_SRC_ALPHA = 0x01;
        private const int ULW_ALPHA = 0x00000002;

        [StructLayout(LayoutKind.Sequential)]
        private struct NativePoint
        {
            public int x;
            public int y;
            public NativePoint(int x, int y) { this.x = x; this.y = y; }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeSize
        {
            public int cx;
            public int cy;
            public NativeSize(int cx, int cy) { this.cx = cx; this.cy = cy; }
        }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        private struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }

        [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool UpdateLayeredWindow(
            IntPtr hwnd,
            IntPtr hdcDst,
            ref NativePoint pptDst,
            ref NativeSize psize,
            IntPtr hdcSrc,
            ref NativePoint pptSrc,
            int crKey,
            ref BLENDFUNCTION pblend,
            int dwFlags);

        [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll", ExactSpelling = true)]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern IntPtr CreateCompatibleDC(IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        private static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);

        [DllImport("gdi32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool DeleteObject(IntPtr hObject);

        private bool _isOnline;
        private int _badgeCount;
        private string _ballLabel;
        private bool _isMerchant;
        private bool _hovered;
        private bool _dragging;
        private Point _dragStartMouse;
        private Point _dragStartForm;
        private bool _moved;

        public event Action BallClicked;

        public FloatingBallForm()
            : this("前台总控", 0, false)
        {
        }

        public FloatingBallForm(string ballLabel, int offsetY)
            : this(ballLabel, offsetY, false)
        {
        }

        public FloatingBallForm(string ballLabel, int offsetY, bool isMerchant)
        {
            _ballLabel = string.IsNullOrEmpty(ballLabel) ? (isMerchant ? "合作商户" : "前台总控") : ballLabel;
            _isMerchant = isMerchant;

            this.FormBorderStyle = FormBorderStyle.None;
            this.ShowInTaskbar = false;
            this.TopMost = true;
            this.Width = CanvasWidth;
            this.Height = CanvasHeight;
            this.StartPosition = FormStartPosition.Manual;
            this.Cursor = Cursors.Hand;

            // 默认贴靠主屏右侧偏下；同机双开时通过 offsetY 上下错开不重叠
            Rectangle area = Screen.PrimaryScreen.WorkingArea;
            int y = Math.Max(area.Top + 6, Math.Min(area.Bottom - this.Height - 6, area.Top + area.Height * 2 / 3 + offsetY));
            this.Location = new Point(area.Right - this.Width - 6, y);

            this.MouseDown += OnMouseDown;
            this.MouseMove += OnMouseMove;
            this.MouseUp += OnMouseUp;
            this.MouseEnter += OnMouseEnterHover;
            this.MouseLeave += OnMouseLeaveHover;
            this.LocationChanged += OnLocationChangedRefresh;
            this.Shown += OnShownRefresh;
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        public void UpdateStatus(bool online, int badgeCount)
        {
            if (this.IsDisposed) return;
            if (this.InvokeRequired && this.IsHandleCreated)
            {
                this.BeginInvoke(new Action<bool, int>(UpdateStatus), online, badgeCount);
                return;
            }
            _isOnline = online;
            _badgeCount = badgeCount < 0 ? 0 : badgeCount;
            ApplyLayeredBitmap();
        }

        /// <summary>
        /// 渲染 32 位预乘 Alpha 胶囊徽章位图（可供本机视觉验收与单元测试直接调用）。
        /// </summary>
        public Bitmap RenderSurfaceBitmap()
        {
            Bitmap bmp = new Bitmap(CanvasWidth, CanvasHeight, PixelFormat.Format32bppPArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                // 透明层严禁使用 ClearTypeGridFit，否则会产生彩边或黑边
                g.TextRenderingHint = TextRenderingHint.AntiAlias;
                g.Clear(Color.Transparent);

                RectangleF shadowRect = new RectangleF(6f, 12f, 116f, 36f);
                RectangleF bodyRect = new RectangleF(6f, 10f, 116f, 36f);

                // 柔和底层投影
                using (GraphicsPath shadowPath = CreateRoundRect(shadowRect, 18f))
                using (SolidBrush shadowBrush = new SolidBrush(Color.FromArgb(65, 0, 0, 0)))
                {
                    g.FillPath(shadowBrush, shadowPath);
                }

                // 胶囊渐变底色与描边配色
                Color gradTop;
                Color gradBottom;
                Color borderColor;
                if (_badgeCount > 0)
                {
                    gradTop = _hovered ? Color.FromArgb(242, 239, 68, 68) : Color.FromArgb(238, 220, 38, 38);
                    gradBottom = Color.FromArgb(242, 153, 27, 27);
                    borderColor = Color.FromArgb(240, 252, 165, 165);
                }
                else if (_isMerchant)
                {
                    gradTop = _hovered ? Color.FromArgb(242, 194, 65, 12) : Color.FromArgb(238, 154, 52, 18);
                    gradBottom = Color.FromArgb(242, 124, 45, 18);
                    borderColor = _hovered ? Color.FromArgb(255, 251, 146, 60) : Color.FromArgb(225, 234, 88, 12);
                }
                else
                {
                    gradTop = _hovered ? Color.FromArgb(242, 51, 65, 85) : Color.FromArgb(238, 30, 41, 59);
                    gradBottom = Color.FromArgb(242, 15, 23, 42);
                    borderColor = _hovered ? Color.FromArgb(255, 148, 163, 184) : Color.FromArgb(215, 71, 85, 105);
                }

                using (GraphicsPath bodyPath = CreateRoundRect(bodyRect, 18f))
                {
                    using (LinearGradientBrush bgBrush = new LinearGradientBrush(
                        new PointF(bodyRect.Left, bodyRect.Top),
                        new PointF(bodyRect.Left, bodyRect.Bottom),
                        gradTop,
                        gradBottom))
                    {
                        g.FillPath(bgBrush, bodyPath);
                    }

                    // 顶部轻高光增加质感
                    RectangleF glossRect = new RectangleF(bodyRect.X + 8f, bodyRect.Y + 1.5f, bodyRect.Width - 16f, bodyRect.Height * 0.42f);
                    using (GraphicsPath glossPath = CreateRoundRect(glossRect, 9f))
                    using (LinearGradientBrush glossBrush = new LinearGradientBrush(
                        new PointF(glossRect.Left, glossRect.Top),
                        new PointF(glossRect.Left, glossRect.Bottom),
                        Color.FromArgb(_hovered ? 48 : 30, 255, 255, 255),
                        Color.FromArgb(0, 255, 255, 255)))
                    {
                        g.FillPath(glossBrush, glossPath);
                    }

                    using (Pen borderPen = new Pen(borderColor, 1.2f))
                    {
                        g.DrawPath(borderPen, bodyPath);
                    }
                }

                // 左侧在线/离线状态指示灯（光晕 + 实心圆点）
                Color dotColor = _isOnline ? Color.FromArgb(255, 34, 197, 94) : Color.FromArgb(255, 239, 68, 68);
                Color haloColor = _isOnline ? Color.FromArgb(80, 34, 197, 94) : Color.FromArgb(80, 239, 68, 68);
                using (SolidBrush haloBrush = new SolidBrush(haloColor))
                using (SolidBrush dotBrush = new SolidBrush(dotColor))
                {
                    g.FillEllipse(haloBrush, 14f, 21f, 14f, 14f);
                    g.FillEllipse(dotBrush, 17f, 24f, 8f, 8f);
                }

                // 文字统一使用 GraphicsUnit.Pixel，彻底避免高 DPI 下文字膨胀跑出边框
                string label = _ballLabel ?? "";
                float titleFontPx = label.Length >= 4 ? 12.0f : 13.0f;
                string subText = _isOnline ? "在线" : "离线";
                Color subColor = _badgeCount > 0
                    ? Color.FromArgb(235, 254, 226, 226)
                    : (_isOnline ? Color.FromArgb(235, 134, 239, 172) : Color.FromArgb(235, 203, 213, 225));

                using (StringFormat leftFmt = new StringFormat())
                using (StringFormat rightFmt = new StringFormat())
                using (Font titleFont = new Font("Microsoft YaHei UI", titleFontPx, FontStyle.Bold, GraphicsUnit.Pixel))
                using (Font subFont = new Font("Microsoft YaHei UI", 10.5f, FontStyle.Regular, GraphicsUnit.Pixel))
                using (SolidBrush titleBrush = new SolidBrush(Color.White))
                using (SolidBrush subBrush = new SolidBrush(subColor))
                {
                    leftFmt.Alignment = StringAlignment.Near;
                    leftFmt.LineAlignment = StringAlignment.Center;
                    leftFmt.FormatFlags = StringFormatFlags.NoWrap;
                    leftFmt.Trimming = StringTrimming.EllipsisCharacter;

                    rightFmt.Alignment = StringAlignment.Far;
                    rightFmt.LineAlignment = StringAlignment.Center;
                    rightFmt.FormatFlags = StringFormatFlags.NoWrap;

                    RectangleF titleRect = new RectangleF(32f, 10f, 58f, 36f);
                    RectangleF subRect = new RectangleF(84f, 10f, 28f, 36f);

                    g.DrawString(label, titleFont, titleBrush, titleRect, leftFmt);
                    g.DrawString(subText, subFont, subBrush, subRect, rightFmt);
                }

                // 右上角待处理红点角标
                if (_badgeCount > 0)
                {
                    RectangleF badgeRect = new RectangleF(108f, 2f, 22f, 22f);
                    using (SolidBrush bShadow = new SolidBrush(Color.FromArgb(70, 0, 0, 0)))
                    {
                        g.FillEllipse(bShadow, badgeRect.X, badgeRect.Y + 1.5f, badgeRect.Width, badgeRect.Height);
                    }
                    using (SolidBrush bBrush = new SolidBrush(Color.FromArgb(255, 239, 68, 68)))
                    using (Pen bBorder = new Pen(Color.White, 1.5f))
                    {
                        g.FillEllipse(bBrush, badgeRect);
                        g.DrawEllipse(bBorder, badgeRect);
                    }
                    string cnt = _badgeCount > 99 ? "99+" : _badgeCount.ToString();
                    float bFontPx = cnt.Length >= 3 ? 9.0f : 11.0f;
                    using (Font bf = new Font("Microsoft YaHei UI", bFontPx, FontStyle.Bold, GraphicsUnit.Pixel))
                    using (SolidBrush wb = new SolidBrush(Color.White))
                    using (StringFormat centerFmt = new StringFormat())
                    {
                        centerFmt.Alignment = StringAlignment.Center;
                        centerFmt.LineAlignment = StringAlignment.Center;
                        centerFmt.FormatFlags = StringFormatFlags.NoWrap;
                        g.DrawString(cnt, bf, wb, new RectangleF(badgeRect.X, badgeRect.Y + 0.5f, badgeRect.Width, badgeRect.Height), centerFmt);
                    }
                }
            }
            return bmp;
        }

        private void ApplyLayeredBitmap()
        {
            if (this.IsDisposed || !this.IsHandleCreated) return;

            Bitmap bmp = null;
            IntPtr screenDc = IntPtr.Zero;
            IntPtr memDc = IntPtr.Zero;
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldBitmap = IntPtr.Zero;

            try
            {
                bmp = RenderSurfaceBitmap();
                screenDc = GetDC(IntPtr.Zero);
                memDc = CreateCompatibleDC(screenDc);
                hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                oldBitmap = SelectObject(memDc, hBitmap);

                NativeSize size = new NativeSize(bmp.Width, bmp.Height);
                NativePoint srcPt = new NativePoint(0, 0);
                NativePoint dstPt = new NativePoint(this.Left, this.Top);

                BLENDFUNCTION blend = new BLENDFUNCTION();
                blend.BlendOp = AC_SRC_OVER;
                blend.BlendFlags = 0;
                blend.SourceConstantAlpha = 255;
                blend.AlphaFormat = AC_SRC_ALPHA;

                UpdateLayeredWindow(this.Handle, screenDc, ref dstPt, ref size, memDc, ref srcPt, 0, ref blend, ULW_ALPHA);
            }
            catch
            {
                // 静默忽略极端图形上下文异常，防止悬浮球影响主业务流程
            }
            finally
            {
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
                if (hBitmap != IntPtr.Zero)
                {
                    SelectObject(memDc, oldBitmap);
                    DeleteObject(hBitmap);
                }
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (bmp != null) bmp.Dispose();
            }
        }

        private static GraphicsPath CreateRoundRect(RectangleF rect, float radius)
        {
            float d = radius * 2f;
            if (d > rect.Width) d = rect.Width;
            if (d > rect.Height) d = rect.Height;

            GraphicsPath path = new GraphicsPath();
            path.AddArc(rect.X, rect.Y, d, d, 180f, 90f);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270f, 90f);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0f, 90f);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        private void OnShownRefresh(object sender, EventArgs e)
        {
            ApplyLayeredBitmap();
        }

        private void OnLocationChangedRefresh(object sender, EventArgs e)
        {
            if (this.Visible)
            {
                ApplyLayeredBitmap();
            }
        }

        private void OnMouseEnterHover(object sender, EventArgs e)
        {
            _hovered = true;
            ApplyLayeredBitmap();
        }

        private void OnMouseLeaveHover(object sender, EventArgs e)
        {
            _hovered = false;
            ApplyLayeredBitmap();
        }

        private void OnMouseDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            _dragging = true;
            _moved = false;
            _dragStartMouse = Cursor.Position;
            _dragStartForm = this.Location;
        }

        private void OnMouseMove(object sender, MouseEventArgs e)
        {
            if (!_dragging) return;
            Point cur = Cursor.Position;
            int dx = cur.X - _dragStartMouse.X;
            int dy = cur.Y - _dragStartMouse.Y;
            if (Math.Abs(dx) > 4 || Math.Abs(dy) > 4)
            {
                _moved = true;
            }
            this.Location = new Point(_dragStartForm.X + dx, _dragStartForm.Y + dy);
        }

        private void OnMouseUp(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            _dragging = false;
            if (!_moved)
            {
                Action handler = BallClicked;
                if (handler != null) handler();
            }
            else
            {
                SnapToEdge();
            }
        }

        /// <summary>
        /// 拖拽松开后自动吸附到所在屏幕的左边缘或右边缘。
        /// </summary>
        private void SnapToEdge()
        {
            Rectangle area = Screen.FromControl(this).WorkingArea;
            int centerX = this.Left + this.Width / 2;
            int targetX = centerX < (area.Left + area.Width / 2)
                ? area.Left + 4
                : area.Right - this.Width - 4;
            int targetY = Math.Max(area.Top + 4, Math.Min(area.Bottom - this.Height - 4, this.Top));
            this.Location = new Point(targetX, targetY);
        }
    }
}
