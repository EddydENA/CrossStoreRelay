param(
    [switch]$ResetConfig
)

# CrossStoreRelay 桌面客户端一键编译脚本（系统自带 csc.exe，输出 32 位 x86 双角色绿色包）
$ErrorActionPreference = "Stop"

$clientRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$projDir = Join-Path $clientRoot "CrossStoreRelay.Client"
$distDir = Join-Path $clientRoot "dist"
$frontDir = Join-Path $clientRoot "dist_frontdesk"
$merchantDir = Join-Path $clientRoot "dist_merchant"
$outExe = Join-Path $distDir "CrossStoreRelay.Client.exe"

foreach ($d in @($distDir, $frontDir, $merchantDir)) {
    if (-not (Test-Path $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

$csc = "$env:windir\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    throw "未找到 .NET Framework csc.exe: $csc"
}

$sources = Get-ChildItem -Path $projDir -Recurse -Filter "*.cs" | Sort-Object FullName | Select-Object -ExpandProperty FullName
Write-Host "使用编译器: $csc" -ForegroundColor Cyan
Write-Host "目标平台: x86 (.NET Framework 4.7.2)" -ForegroundColor Cyan
Write-Host "源文件数量: $($sources.Count)" -ForegroundColor Cyan

$refs = @(
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    "/r:System.Web.Extensions.dll",
    "/r:System.Xml.dll"
)

$frontIco = Join-Path $projDir "assets\icon_frontdesk.ico"
$merchantIco = Join-Path $projDir "assets\icon_merchant.ico"
$merchantExe = Join-Path $merchantDir "CrossStoreRelay.Client.exe"

$compilerOpts = @(
    "/nologo",
    "/target:winexe",
    "/platform:x86",
    "/optimize+",
    "/utf8output",
    "/codepage:65001"
)

# 1) 编译前台端（/out 与 /win32icon 必须置于源文件之前，避免 CS2022）
$frontOutArgs = @("/out:$outExe")
if (Test-Path $frontIco) { $frontOutArgs += "/win32icon:$frontIco" }
& $csc ($compilerOpts + $frontOutArgs + $refs + $sources)
if ($LASTEXITCODE -ne 0) {
    throw "前台端编译失败，退出码: $LASTEXITCODE"
}

# 2) 编译合作商户端（内嵌暖橙餐盖专属图标）
$merchantOutArgs = @("/out:$merchantExe")
if (Test-Path $merchantIco) { $merchantOutArgs += "/win32icon:$merchantIco" }
& $csc ($compilerOpts + $merchantOutArgs + $refs + $sources)
if ($LASTEXITCODE -ne 0) {
    throw "商户端编译失败，退出码: $LASTEXITCODE"
}

Copy-Item -Path (Join-Path $projDir "App.config") -Destination (Join-Path $distDir "CrossStoreRelay.Client.exe.config") -Force
Copy-Item -Path (Join-Path $clientRoot "watchdog.bat") -Destination (Join-Path $distDir "watchdog.bat") -Force

$tplCfgPath = Join-Path $projDir "config.example.json"
$srcCfgPath = Join-Path $projDir "config.json"
if (-not (Test-Path $srcCfgPath)) {
    $srcCfgPath = $tplCfgPath
}

$distCfg = Join-Path $distDir "config.json"
if ($ResetConfig -or -not (Test-Path $distCfg)) {
    Copy-Item -Path $srcCfgPath -Destination $distCfg -Force
}

$existing = Get-Content -Path $distCfg -Raw -Encoding UTF8 | ConvertFrom-Json
$liveToken = if ($existing.AuthToken) { $existing.AuthToken } else { "change-me-frontdesk-token" }
$liveUrl = if ($existing.PrimaryServerUrl) { $existing.PrimaryServerUrl } else { "ws://127.0.0.1:8080/ws" }

$existingMerchantCfgPath = Join-Path $merchantDir "config.json"
$merchantToken = "change-me-merchant-token"
if (-not $ResetConfig -and (Test-Path $existingMerchantCfgPath)) {
    try {
        $existingM = Get-Content -Path $existingMerchantCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($existingM.AuthToken) { $merchantToken = $existingM.AuthToken }
    } catch { }
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$srcAudio = Join-Path $projDir "audio"
function Sync-Bundle([string]$targetDir, [bool]$copyDefaultExe) {
    if ($copyDefaultExe) {
        Copy-Item -Path $outExe -Destination (Join-Path $targetDir "CrossStoreRelay.Client.exe") -Force
    }
    Copy-Item -Path (Join-Path $projDir "App.config") -Destination (Join-Path $targetDir "CrossStoreRelay.Client.exe.config") -Force
    Copy-Item -Path (Join-Path $clientRoot "watchdog.bat") -Destination (Join-Path $targetDir "watchdog.bat") -Force
    if (Test-Path $srcAudio) {
        $tAudio = Join-Path $targetDir "audio"
        if (-not (Test-Path $tAudio)) { New-Item -ItemType Directory -Path $tAudio -Force | Out-Null }
        Copy-Item -Path (Join-Path $srcAudio "*.wav") -Destination $tAudio -Force -ErrorAction SilentlyContinue
    }
}

# 生成前台绿色包 dist_frontdesk
Sync-Bundle $frontDir $true
$frontCfg = Get-Content -Path $srcCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$frontCfg.Role = "frontdesk"
$frontCfg.StoreId = "store_front_01"
$frontCfg.StoreName = "示例前台门店"
$frontCfg.PrimaryServerUrl = $liveUrl
$frontCfg.FallbackServerUrl = $liveUrl
$frontCfg.AuthToken = $liveToken
$frontCfg.EnableAudio = $false
$frontCfg.Printer.EnablePrint = $false
$frontCfg.DataSources.EnablePandaTransferLog = $false
$frontCfg.DataSources.PandaTransferCaptureCalls = $false
$frontCfg.DataSources.EnableMockSource = $false
$frontJson = $frontCfg | ConvertTo-Json -Depth 8
[System.IO.File]::WriteAllText((Join-Path $frontDir "config.json"), $frontJson, $utf8NoBom)
[System.IO.File]::WriteAllText($distCfg, $frontJson, $utf8NoBom)

# 生成合作商户绿色包 dist_merchant
Sync-Bundle $merchantDir $false
$mCfg = Get-Content -Path $srcCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$mCfg.Role = "merchant"
$mCfg.StoreId = "merchant_demo"
$mCfg.StoreName = "示例商户"
$mCfg.PrimaryServerUrl = $liveUrl
$mCfg.FallbackServerUrl = $liveUrl
$mCfg.AuthToken = $merchantToken
$mCfg.EnableAudio = $true
$mCfg | Add-Member -NotePropertyName "EnableOrderReadyNotify" -NotePropertyValue $false -Force
$mCfg.MerchantRepeatAlertSeconds = 30
$mCfg | Add-Member -NotePropertyName "AutoAcceptEnabled" -NotePropertyValue $false -Force
$mCfg | Add-Member -NotePropertyName "AutoAcceptDelaySeconds" -NotePropertyValue 5 -Force
$mCfg | Add-Member -NotePropertyName "AutoAcceptUseSchedule" -NotePropertyValue $false -Force
$mCfg | Add-Member -NotePropertyName "AutoAcceptStartTime" -NotePropertyValue "10:00" -Force
$mCfg | Add-Member -NotePropertyName "AutoAcceptEndTime" -NotePropertyValue "22:00" -Force
$mCfg.Printer.EnablePrint = $true
$mCfg.Printer.PaperWidthMm = 58
$mCfg.Printer.AutoPrintOnAccept = $true
$mCfg.Printer.AutoPrintOnNewOrder = $false
$mCfg.Printer.Copies = 1
$mCfg.DataSources.EnablePandaWebLog = $false
$mCfg.DataSources.EnablePandaTransferLog = $false
$mCfg.DataSources.EnableTcpPrintListener = $false
$mCfg.DataSources.EnableMockSource = $false
$mJson = $mCfg | ConvertTo-Json -Depth 8
[System.IO.File]::WriteAllText((Join-Path $merchantDir "config.json"), $mJson, $utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $distDir "config.merchant.json"), $mJson, $utf8NoBom)

$bytes = [System.IO.File]::ReadAllBytes($outExe)
$peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
$machine = [BitConverter]::ToUInt16($bytes, $peOffset + 4)
Write-Host "编译成功: $outExe" -ForegroundColor Green
Write-Host ("PE Machine 字段: 0x{0:X4} (0x014C = 32位 x86)" -f $machine) -ForegroundColor Green
Write-Host "已同步双独立绿色包:" -ForegroundColor Green
Write-Host "  - $frontDir (前台端)" -ForegroundColor Green
Write-Host "  - $merchantDir (合作商户端)" -ForegroundColor Green
