@echo off
chcp 65001 >nul
title 跨店中转客户端守护进程
set "APP_EXE=%~dp0CrossStoreRelay.Client.exe"

:loop
echo [%date% %time%] 正在启动 %APP_EXE% ...
"%APP_EXE%"
set "EXIT_CODE=%errorlevel%"
if "%EXIT_CODE%"=="0" (
    echo [%date% %time%] 程序已正常退出，守护进程随之结束。
    exit /b 0
)
echo [%date% %time%] 程序异常退出，退出码=%EXIT_CODE%，5 秒后自动拉起...
timeout /t 5 /nobreak >nul
goto loop
