@echo off
rem Removes PS Record (legacy). Quit Photoshop first.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\uninstall.ps1"
echo.
pause
