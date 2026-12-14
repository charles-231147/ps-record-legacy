@echo off
rem Installs PS Record (legacy). Quit Photoshop first.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\install.ps1"
echo.
pause
