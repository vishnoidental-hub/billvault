@echo off
title BillVault Local Server
powershell -ExecutionPolicy Bypass -File "%~dp0start-server.ps1" -Port 8080 -OpenBrowser
pause
