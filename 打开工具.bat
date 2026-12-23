@echo off
setlocal
cd /d "%~dp0"
title 梦幻西游工具助手

rem 已在跑就直接开浏览器；没跑就后台起服务再开
powershell -NoProfile -Command "try{ $r=Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:7810/api/health; if($r.StatusCode -eq 200){ exit 0 } }catch{}; exit 1"
if %errorlevel%==0 (
  start "" "http://127.0.0.1:7810/"
  exit /b 0
)

start "mhxytools-server" /min cmd /c "%~dp0start.bat"
timeout /t 3 /nobreak >nul
start "" "http://127.0.0.1:7810/"
exit /b 0
