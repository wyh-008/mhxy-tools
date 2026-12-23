@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title mhxy-tools server

rem 平台通过 cmd /c 拉起本脚本时会把自身命令行塞进 %*，所以本脚本忽略所有参数，端口固定 7810。
rem 注意：本文件必须是 CRLF 换行的 GBK/ASCII 文本，LF 换行会被 cmd 误解析导致闪退。

set "PYEXE=D:\devdesk\Agent Platform\resources\binaries\python\python.exe"
if not exist "%PYEXE%" set "PYEXE="
if not defined PYEXE (
  for /f "delims=" %%i in ('where python 2^>nul') do if not defined PYEXE set "PYEXE=%%i"
)
if not defined PYEXE (
  echo [ERROR] Python not found. Install Python 3.8+ and add it to PATH.
  if defined MHXYTOOLS_NO_PAUSE exit /b 1
  pause
  exit /b 1
)

rem 已在跑（7810 的 /api/health 返回 mhxy-tools）就直接退出，绝不起第二个实例
"%PYEXE%" -c "import urllib.request,sys;sys.exit(0 if b'mhxy-tools' in urllib.request.urlopen('http://127.0.0.1:7810/api/health',timeout=2).read() else 1)" >nul 2>nul
if not errorlevel 1 (
  echo mhxy-tools already running: http://127.0.0.1:7810/
  exit /b 0
)

rem 用 pythonw 后台启动（无黑窗），日志写 logs\app.log
set "PYWEXE=%PYEXE:python.exe=pythonw.exe%"
if not exist "%PYWEXE%" set "PYWEXE="
if defined PYWEXE (
  start "" "%PYWEXE%" "%~dp0app.py" --port 7810
  exit /b 0
)

"%PYEXE%" "%~dp0app.py" --port 7810
set "CODE=%errorlevel%"
if not "%CODE%"=="0" echo [server exited] code %CODE%
exit /b %CODE%
