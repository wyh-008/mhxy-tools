@echo off
chcp 65001 >nul 2>&1
title CBG Fabao - Web UI
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [ERROR] Node.js not found in PATH.
  echo  Install Node.js 20+ from https://nodejs.org then run this file again.
  echo.
  pause
  exit /b 1
)

echo.
echo  Starting local web UI... a browser window will open automatically.
echo  Keep THIS window open. Close it (or press Ctrl+C) to stop the service.
echo.

node src/web.mjs --port 17399 --open
set RC=%errorlevel%

echo.
if not "%RC%"=="0" echo  [ERROR] service exited with code %RC% - see messages above.
echo  Service stopped.
pause
