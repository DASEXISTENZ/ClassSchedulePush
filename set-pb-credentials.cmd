@echo off
rem One-time: store UPM-ID credentials with Windows DPAPI (same user only).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0set-pb-credentials.ps1"
pause
