# 生成前台端与合作商户端专属多尺寸高清 .ico 图标（PNG-in-ICO: 16/32/48/64/256px）
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing

$clientRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$assetsDir = Join-Path $clientRoot "CrossStoreRelay.Client\assets"
if (-not (Test-Path $assetsDir)) {
    New-Item -ItemType Directory -Path $assetsDir -Force | Out-Null
}

function New-RoundRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = [Math]::Min([Math]::Min($r * 2.0, $w), $h)
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Draw-FrontdeskIcon([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $s = [float]$size / 256.0
    $pad = 10.0 * $s
    $box = 236.0 * $s
    $bgPath = New-RoundRectPath $pad $pad $box $box (54.0 * $s)

    # 深邃电竞靛蓝渐变底板
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, $pad)),
        (New-Object System.Drawing.PointF($size, ($pad + $box))),
        [System.Drawing.Color]::FromArgb(255, 29, 78, 216),
        [System.Drawing.Color]::FromArgb(255, 15, 23, 42)
    )
    $g.FillPath($bgBrush, $bgPath)

    # 顶部柔光高光
    $glossPath = New-RoundRectPath ($pad + 14 * $s) ($pad + 8 * $s) ($box - 28 * $s) ($box * 0.44) (42.0 * $s)
    $glossBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, $pad)),
        (New-Object System.Drawing.PointF(0, ($pad + $box * 0.46))),
        [System.Drawing.Color]::FromArgb(62, 255, 255, 255),
        [System.Drawing.Color]::FromArgb(0, 255, 255, 255)
    )
    $g.FillPath($glossBrush, $glossPath)

    # 青蓝霓虹描边
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(225, 56, 189, 248), [Math]::Max(1.0, 6.0 * $s))
    $g.DrawPath($borderPen, $bgPath)

    # 电竞显示器主体（居中略偏上）
    $monPath = New-RoundRectPath (48 * $s) (58 * $s) (160 * $s) (106 * $s) (18 * $s)
    $monFill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 255, 255, 255))
    $g.FillPath($monFill, $monPath)

    # 屏幕内深蓝显示区域
    $scrPath = New-RoundRectPath (60 * $s) (70 * $s) (136 * $s) (82 * $s) (10 * $s)
    $scrBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF((60 * $s), (70 * $s))),
        (New-Object System.Drawing.PointF((196 * $s), (152 * $s))),
        [System.Drawing.Color]::FromArgb(255, 14, 165, 233),
        [System.Drawing.Color]::FromArgb(255, 30, 58, 138)
    )
    $g.FillPath($scrBrush, $scrPath)

    # 屏幕内极速双向/传递闪电箭头符号
    $boltPts = @(
        (New-Object System.Drawing.PointF((138 * $s), (80 * $s))),
        (New-Object System.Drawing.PointF((106 * $s), (114 * $s))),
        (New-Object System.Drawing.PointF((126 * $s), (114 * $s))),
        (New-Object System.Drawing.PointF((118 * $s), (143 * $s))),
        (New-Object System.Drawing.PointF((151 * $s), (108 * $s))),
        (New-Object System.Drawing.PointF((131 * $s), (108 * $s)))
    )
    $boltBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 254, 240, 138))
    $g.FillPolygon($boltBrush, $boltPts)

    # 显示器支架与底座
    $standBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 224, 242, 254))
    $g.FillRectangle($standBrush, [float](116 * $s), [float](162 * $s), [float](24 * $s), [float](26 * $s))
    $basePath = New-RoundRectPath (84 * $s) (184 * $s) (88 * $s) (14 * $s) (7 * $s)
    $g.FillPath($standBrush, $basePath)

    # 右上角亮青色极速徽章（双箭头/信号点）
    $haloBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(85, 56, 189, 248))
    $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 34, 211, 238))
    $ringPen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, [Math]::Max(1.0, 4.0 * $s))
    $g.FillEllipse($haloBrush, [float](176 * $s), [float](26 * $s), [float](54 * $s), [float](54 * $s))
    $g.FillEllipse($dotBrush, [float](186 * $s), [float](36 * $s), [float](34 * $s), [float](34 * $s))
    $g.DrawEllipse($ringPen, [float](186 * $s), [float](36 * $s), [float](34 * $s), [float](34 * $s))

    $g.Dispose()
    $bgBrush.Dispose(); $glossBrush.Dispose(); $borderPen.Dispose()
    $monFill.Dispose(); $scrBrush.Dispose(); $boltBrush.Dispose(); $standBrush.Dispose()
    $haloBrush.Dispose(); $dotBrush.Dispose(); $ringPen.Dispose()
    $bgPath.Dispose(); $glossPath.Dispose(); $monPath.Dispose(); $scrPath.Dispose(); $basePath.Dispose()
    return $bmp
}

function Draw-MerchantIcon([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $s = [float]$size / 256.0
    $pad = 10.0 * $s
    $box = 236.0 * $s
    $bgPath = New-RoundRectPath $pad $pad $box $box (54.0 * $s)

    # 暖橙焦糖渐变底板
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, $pad)),
        (New-Object System.Drawing.PointF($size, ($pad + $box))),
        [System.Drawing.Color]::FromArgb(255, 249, 115, 22),
        [System.Drawing.Color]::FromArgb(255, 154, 52, 18)
    )
    $g.FillPath($bgBrush, $bgPath)

    # 顶部柔光高光
    $glossPath = New-RoundRectPath ($pad + 14 * $s) ($pad + 8 * $s) ($box - 28 * $s) ($box * 0.44) (42.0 * $s)
    $glossBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, $pad)),
        (New-Object System.Drawing.PointF(0, ($pad + $box * 0.46))),
        [System.Drawing.Color]::FromArgb(65, 255, 251, 235),
        [System.Drawing.Color]::FromArgb(0, 255, 251, 235)
    )
    $g.FillPath($glossBrush, $glossPath)

    # 暖金描边
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(230, 253, 230, 138), [Math]::Max(1.0, 6.0 * $s))
    $g.DrawPath($borderPen, $bgPath)

    # 飘香热气曲线（3 道圆头白色弧线）
    $steamPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(235, 255, 247, 237), [Math]::Max(1.5, 9.0 * $s))
    $steamPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $steamPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawBezier($steamPen, [float](92 * $s), [float](86 * $s), [float](80 * $s), [float](68 * $s), [float](104 * $s), [float](58 * $s), [float](92 * $s), [float](42 * $s))
    $g.DrawBezier($steamPen, [float](128 * $s), [float](78 * $s), [float](116 * $s), [float](58 * $s), [float](140 * $s), [float](48 * $s), [float](128 * $s), [float](32 * $s))
    $g.DrawBezier($steamPen, [float](164 * $s), [float](86 * $s), [float](152 * $s), [float](68 * $s), [float](176 * $s), [float](58 * $s), [float](164 * $s), [float](42 * $s))

    # 焖锅盖顶部圆钮
    $knobBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 254, 243, 199))
    $g.FillEllipse($knobBrush, [float](112 * $s), [float](86 * $s), [float](32 * $s), [float](24 * $s))

    # 经典圆拱餐盖 / 焖锅盖主体
    $domePath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $domePath.AddArc([float](52 * $s), [float](100 * $s), [float](152 * $s), [float](140 * $s), 180, 180)
    $domePath.CloseFigure()
    $domeBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, (100 * $s))),
        (New-Object System.Drawing.PointF(0, (176 * $s))),
        [System.Drawing.Color]::FromArgb(255, 255, 255, 255),
        [System.Drawing.Color]::FromArgb(255, 254, 215, 170)
    )
    $g.FillPath($domeBrush, $domePath)

    # 锅盖左侧反光弧
    $shinePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(145, 255, 255, 255), [Math]::Max(1.0, 8.0 * $s))
    $shinePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $shinePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawArc($shinePen, [float](70 * $s), [float](116 * $s), [float](116 * $s), [float](106 * $s), 205, 52)

    # 宽边托盘底座
    $trayPath = New-RoundRectPath (36 * $s) (172 * $s) (184 * $s) (22 * $s) (11 * $s)
    $trayBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 254, 243, 199))
    $g.FillPath($trayBrush, $trayPath)
    $trayShadow = New-RoundRectPath (46 * $s) (198 * $s) (164 * $s) (10 * $s) (5 * $s)
    $trayShadowBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(95, 67, 20, 7))
    $g.FillPath($trayShadowBrush, $trayShadow)

    $g.Dispose()
    $bgBrush.Dispose(); $glossBrush.Dispose(); $borderPen.Dispose(); $steamPen.Dispose()
    $knobBrush.Dispose(); $domeBrush.Dispose(); $shinePen.Dispose(); $trayBrush.Dispose(); $trayShadowBrush.Dispose()
    $bgPath.Dispose(); $glossPath.Dispose(); $domePath.Dispose(); $trayPath.Dispose(); $trayShadow.Dispose()
    return $bmp
}

function Save-MultiSizeIco([string]$icoPath, [scriptblock]$drawFn) {
    $sizes = @(16, 32, 48, 64, 256)
    $pngBlobs = @()
    foreach ($sz in $sizes) {
        $bmp = & $drawFn $sz
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $pngBlobs += ,($ms.ToArray())
        $ms.Dispose()
        $bmp.Dispose()
    }

    $fs = [System.IO.File]::Create($icoPath)
    $bw = New-Object System.IO.BinaryWriter($fs)
    # ICONDIR Header
    $bw.Write([UInt16]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]$sizes.Count)

    $offset = 6 + (16 * $sizes.Count)
    for ($i = 0; $i -lt $sizes.Count; $i++) {
        $sz = $sizes[$i]
        $blob = $pngBlobs[$i]
        # 规范要求 256px 宽高字节写 0
        $dimByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
        $bw.Write($dimByte)
        $bw.Write($dimByte)
        $bw.Write([byte]0)
        $bw.Write([byte]0)
        $bw.Write([UInt16]1)
        $bw.Write([UInt16]32)
        $bw.Write([UInt32]$blob.Length)
        $bw.Write([UInt32]$offset)
        $offset += $blob.Length
    }
    foreach ($blob in $pngBlobs) {
        $bw.Write($blob)
    }
    $bw.Flush()
    $bw.Close()
    $fs.Close()
}

$frontIco = Join-Path $assetsDir "icon_frontdesk.ico"
$merchantIco = Join-Path $assetsDir "icon_merchant.ico"

Save-MultiSizeIco $frontIco { param($s) Draw-FrontdeskIcon $s }
Save-MultiSizeIco $merchantIco { param($s) Draw-MerchantIcon $s }

# 导出双图标合成预览图（深浅两底色 + 256px / 48px / 32px 多尺寸检查）
$previewDir = "C:\Users\Administrator.SY-202312061054\.gemini\antigravity\brain\afc3b04a-b6b3-42d5-9c2b-604e9d84117d\scratch"
if (-not (Test-Path $previewDir)) { New-Item -ItemType Directory -Path $previewDir -Force | Out-Null }
$previewPath = Join-Path $previewDir "icons_preview.png"

$f256 = Draw-FrontdeskIcon 256
$f48 = Draw-FrontdeskIcon 48
$m256 = Draw-MerchantIcon 256
$m48 = Draw-MerchantIcon 48

$canvas = New-Object System.Drawing.Bitmap(680, 340)
$cg = [System.Drawing.Graphics]::FromImage($canvas)
$cg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$cg.Clear([System.Drawing.Color]::FromArgb(241, 245, 249))
$cg.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(15, 23, 42))), 0, 0, 340, 340)

$cg.DrawImage($f256, 26, 24)
$cg.DrawImage($f48, 286, 224)
$cg.DrawImage($m256, 366, 24)
$cg.DrawImage($m48, 626, 224)

$font = New-Object System.Drawing.Font("Microsoft YaHei UI", 14, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$cg.DrawString("前台端 (Frontdesk)", $font, [System.Drawing.Brushes]::White, 26, 294)
$cg.DrawString("合作商户端 (Merchant)", $font, (New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(124, 45, 18))), 366, 294)
$canvas.Save($previewPath, [System.Drawing.Imaging.ImageFormat]::Png)

$font.Dispose(); $cg.Dispose(); $canvas.Dispose()
$f256.Dispose(); $f48.Dispose(); $m256.Dispose(); $m48.Dispose()

Write-Host "已生成图标:" -ForegroundColor Green
Write-Host "  - $frontIco" -ForegroundColor Green
Write-Host "  - $merchantIco" -ForegroundColor Green
Write-Host "已导出预览: $previewPath" -ForegroundColor Green
