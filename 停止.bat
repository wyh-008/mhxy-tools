@echo off
setlocal
title 停止梦幻西游工具助手

set "FOUND="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":7810" ^| findstr "LISTENING"') do (
  set "FOUND=1"
  echo 结束进程 PID %%a
  taskkill /f /pid %%a >nul 2>nul
)
if not defined FOUND echo 没有发现占用 7810 端口的进程。
echo 已停止。
timeout /t 2 /nobreak >nul
