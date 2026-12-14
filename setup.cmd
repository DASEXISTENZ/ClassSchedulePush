@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo 需要先装 Node.js 22 或更高版本： https://nodejs.org
  echo 装完重开这个窗口再跑。
  echo.
  pause
  exit /b 1
)

node setup.mjs
pause
