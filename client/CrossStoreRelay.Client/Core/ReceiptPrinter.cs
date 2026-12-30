using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Printing;
using CrossStoreRelay.Client.Models;

namespace CrossStoreRelay.Client.Core
{
    /// <summary>
    /// 结构化小票排版行（供 GDI+ 热敏打印机渲染与单元测试复用）。
    /// </summary>
    public class ReceiptLine
    {
        public string Text { get; set; }
        public bool Bold { get; set; }
        public float FontSize { get; set; }
        public bool Center { get; set; }
        public bool Divider { get; set; }

        public ReceiptLine(string text, float fontSize, bool bold, bool center)
        {
            Text = text ?? "";
            FontSize = fontSize;
            Bold = bold;
            Center = center;
            Divider = false;
        }

        public static ReceiptLine Separator()
        {
            ReceiptLine line = new ReceiptLine("--------------------------------", 8.5f, false, false);
            line.Divider = true;
            return line;
        }
    }

    /// <summary>
    /// 零依赖 Windows 热敏小票打印引擎（兼容 58mm / 80mm，兼容 Win7 SP1 与 Win10）。
    /// 使用 StandardPrintController 静默直出，不弹出系统打印进度框。
    /// </summary>
    public static class ReceiptPrinter
    {
        /// <summary>
        /// 获取本机已安装的 Windows 打印机列表。
        /// </summary>
        public static List<string> GetInstalledPrinters()
        {
            List<string> list = new List<string>();
            try
            {
                foreach (string name in PrinterSettings.InstalledPrinters)
                {
                    if (!string.IsNullOrEmpty(name)) list.Add(name);
                }
            }
            catch (Exception ex)
            {
                Logger.Warn("枚举本机打印机失败: " + ex.Message);
            }
            return list;
        }

        /// <summary>
        /// 构建网吧跨店专送后厨小票排版行。
        /// </summary>
        public static List<ReceiptLine> BuildReceiptLines(OrderRecord order, string storeTitle, int paperWidthMm)
        {
            List<ReceiptLine> lines = new List<ReceiptLine>();
            bool is80 = paperWidthMm == 80;
            float baseFont = is80 ? 9.5f : 8.5f;
            float titleFont = is80 ? 13.0f : 11.5f;
            float seatFont = is80 ? 16.0f : 14.0f;
            float itemFont = is80 ? 11.0f : 9.8f;

            string title = string.IsNullOrEmpty(storeTitle) ? "合作商户" : storeTitle;
            lines.Add(new ReceiptLine("跨店专送 · " + title, titleFont, true, true));
            lines.Add(ReceiptLine.Separator());

            string seat = string.IsNullOrEmpty(order.ComputerName) ? "吧台" : order.ComputerName;
            lines.Add(new ReceiptLine("机位：" + seat, seatFont, true, false));

            int prep = order.EstimatePrepMinutes();
            if (prep > 0)
            {
                lines.Add(new ReceiptLine("预计出餐：约 " + prep + " 分钟", baseFont + 1.0f, true, false));
            }
            lines.Add(new ReceiptLine("单号：" + (order.OrderSn ?? ""), baseFont - 0.5f, false, false));
            lines.Add(new ReceiptLine("时间：" + JsonHelper.UnixToLocalTime(order.CreatedAt).ToString("yyyy-MM-dd HH:mm:ss"), baseFont - 0.5f, false, false));
            lines.Add(ReceiptLine.Separator());

            if (order.Items != null)
            {
                foreach (OrderItem item in order.Items)
                {
                    string mainName = item.Name ?? "";
                    string flavorLine = "";
                    int bStart = mainName.IndexOf('[');
                    int bEnd = mainName.IndexOf(']');
                    if (bStart >= 0 && bEnd > bStart)
                    {
                        flavorLine = mainName.Substring(bStart + 1, bEnd - bStart - 1).Trim();
                        mainName = mainName.Substring(0, bStart).Trim();
                    }

                    string lineText = string.Format("{0}   x{1}   ¥{2:0.00}",
                        mainName,
                        item.Amount,
                        (item.LineTotalFen / 100.0m));
                    lines.Add(new ReceiptLine(lineText, itemFont, true, false));

                    if (!string.IsNullOrEmpty(flavorLine))
                    {
                        lines.Add(new ReceiptLine("  ★ " + flavorLine, itemFont - 0.5f, true, false));
                    }
                }
            }

            lines.Add(ReceiptLine.Separator());
            lines.Add(new ReceiptLine(string.Format("合计：¥{0:0.00}", order.TotalAmountYuan), titleFont, true, false));

            if (!string.IsNullOrEmpty(order.Remark))
            {
                lines.Add(new ReceiptLine("备注：" + order.Remark, baseFont + 0.5f, true, false));
            }

            lines.Add(ReceiptLine.Separator());
            lines.Add(new ReceiptLine("提示：请核对机位与口味后出餐", baseFont - 0.5f, false, true));
            lines.Add(new ReceiptLine(" ", 8.0f, false, false));
            lines.Add(new ReceiptLine(" ", 8.0f, false, false));
            return lines;
        }

        /// <summary>
        /// 打印订单小票（静默直出，支持多联）。
        /// </summary>
        public static bool PrintOrder(OrderRecord order, PrinterConfig cfg, string storeTitle, out string error)
        {
            error = "";
            if (order == null)
            {
                error = "订单为空";
                return false;
            }
            if (cfg == null) cfg = new PrinterConfig();

            List<ReceiptLine> lines = BuildReceiptLines(order, storeTitle, cfg.PaperWidthMm);
            return ExecutePrint(lines, cfg, "跨店订单_" + order.OrderSn, out error);
        }

        /// <summary>
        /// 打印一张测试小票，用于到店检查热敏打印机与纸宽对齐。
        /// </summary>
        public static bool PrintTestTicket(PrinterConfig cfg, string storeTitle, out string error)
        {
            OrderRecord mock = new OrderRecord();
            mock.OrderSn = "TEST" + JsonHelper.BeijingNow().ToString("HHmmss");
            mock.ComputerName = "YY29";
            mock.Remark = "热敏打印测试单（勿出餐）";
            mock.CreatedAt = JsonHelper.UnixNow();
            mock.EstimatedPrepMinutes = 15;

            OrderItem it = new OrderItem();
            it.Name = "香嫩鸡块单人餐 [口味:咸鲜]";
            it.Amount = 1;
            it.UnitPriceFen = 2500;
            mock.Items.Add(it);
            mock.RecalculateTotal();

            return PrintOrder(mock, cfg, storeTitle, out error);
        }

        /// <summary>
        /// 在实际打印前预测量全部小票行总高度（百分之一英寸），防止聚会大单超过固定高度被裁切丢菜。
        /// </summary>
        public static float MeasureTotalReceiptHeight(List<ReceiptLine> lines, float printableWidth)
        {
            float y = 6f;
            if (lines == null || lines.Count == 0) return 400f;
            using (Bitmap dummy = new Bitmap(1, 1))
            using (Graphics g = Graphics.FromImage(dummy))
            {
                foreach (ReceiptLine line in lines)
                {
                    if (line.Divider)
                    {
                        y += 10f;
                        continue;
                    }
                    FontStyle style = line.Bold ? FontStyle.Bold : FontStyle.Regular;
                    using (Font f = new Font("Microsoft YaHei UI", line.FontSize, style))
                    using (StringFormat fmt = new StringFormat())
                    {
                        fmt.Alignment = line.Center ? StringAlignment.Center : StringAlignment.Near;
                        SizeF measured = g.MeasureString(line.Text, f, (int)Math.Max(50f, printableWidth - 2f), fmt);
                        y += Math.Max(measured.Height, f.GetHeight(g)) + 2f;
                    }
                }
            }
            return y;
        }

        private static bool ExecutePrint(List<ReceiptLine> lines, PrinterConfig cfg, string jobName, out string error)
        {
            error = "";
            try
            {
                int copies = cfg.Copies > 0 ? cfg.Copies : 1;
                if (copies > 5) copies = 5;

                // 58mm ≈ 190 (1/100 inch)；80mm ≈ 285 (1/100 inch)
                int widthHundredths = cfg.PaperWidthMm == 80 ? 285 : 190;
                int dynamicHeight = Math.Max(400, (int)Math.Ceiling(MeasureTotalReceiptHeight(lines, widthHundredths - 10)) + 60);

                for (int c = 0; c < copies; c++)
                {
                    using (PrintDocument pd = new PrintDocument())
                    {
                        pd.DocumentName = jobName;
                        pd.PrintController = new StandardPrintController();
                        if (!string.IsNullOrEmpty(cfg.PrinterName))
                        {
                            pd.PrinterSettings.PrinterName = cfg.PrinterName;
                            if (!pd.PrinterSettings.IsValid)
                            {
                                error = "未找到打印机：" + cfg.PrinterName;
                                Logger.Warn(error);
                                return false;
                            }
                        }
                        else if (!pd.PrinterSettings.IsValid)
                        {
                            error = "系统未配置可用的默认打印机";
                            Logger.Warn(error);
                            return false;
                        }

                        pd.DefaultPageSettings.Margins = new Margins(4, 4, 4, 4);
                        pd.DefaultPageSettings.PaperSize = new PaperSize("Receipt", widthHundredths, dynamicHeight);

                        pd.PrintPage += delegate(object sender, PrintPageEventArgs e)
                        {
                            Graphics g = e.Graphics;
                            float printableWidth = widthHundredths - 10;
                            float y = 6f;

                            foreach (ReceiptLine line in lines)
                            {
                                FontStyle style = line.Bold ? FontStyle.Bold : FontStyle.Regular;
                                using (Font f = new Font("Microsoft YaHei UI", line.FontSize, style))
                                using (SolidBrush br = new SolidBrush(Color.Black))
                                {
                                    if (line.Divider)
                                    {
                                        using (Pen pen = new Pen(Color.Black, 1.0f))
                                        {
                                            pen.DashStyle = System.Drawing.Drawing2D.DashStyle.Dash;
                                            g.DrawLine(pen, 2f, y + 4f, printableWidth, y + 4f);
                                        }
                                        y += 10f;
                                        continue;
                                    }

                                    using (StringFormat fmt = new StringFormat())
                                    {
                                        fmt.Alignment = line.Center ? StringAlignment.Center : StringAlignment.Near;
                                        RectangleF layoutRect = new RectangleF(2f, y, printableWidth - 2f, 400f);
                                        SizeF measured = g.MeasureString(line.Text, f, (int)Math.Max(50f, printableWidth - 2f), fmt);
                                        g.DrawString(line.Text, f, br, layoutRect, fmt);
                                        y += Math.Max(measured.Height, f.GetHeight(g)) + 2f;
                                    }
                                }
                            }
                            e.HasMorePages = false;
                        };

                        pd.Print();
                    }
                }

                Logger.Info("热敏小票打印成功: job=" + jobName + " printer=" + (string.IsNullOrEmpty(cfg.PrinterName) ? "(系统默认)" : cfg.PrinterName) + " 联数=" + copies);
                return true;
            }
            catch (Exception ex)
            {
                error = "小票打印失败：" + ex.Message;
                Logger.Error(error, ex);
                return false;
            }
        }
    }
}
