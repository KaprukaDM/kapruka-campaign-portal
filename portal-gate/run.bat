@echo off
rem VPS launcher (C:\apps\portal-gate). Listed in C:\apps\restart-apps.ps1 so the watchdog keeps it up.
cd /d "%~dp0"
node gate.mjs >> "%~dp0gate.log" 2>&1
