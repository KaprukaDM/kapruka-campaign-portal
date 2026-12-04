@echo off
REM Starts the Season Audit LOCAL RUNNER on this laptop.
REM The hosted page (https://pricelens.lanka.info/season/) is only the screen - the audits run
REM here, through Claude Code installed on THIS machine. Leave this window open while auditing.
cd /d "%~dp0"
title Kapruka Season Audit - local runner

where claude >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Claude Code is not installed or not on PATH on this laptop.
  echo  Install it and sign in ^(run "claude" once^), then start this again.
  echo.
  pause
  exit /b 1
)

python -m pip install -q -r requirements.txt
if errorlevel 1 (
  echo  Could not install the Python packages. Check that Python and pip work, then try again.
  pause
  exit /b 1
)

echo.
echo  Season Audit runner: http://127.0.0.1:8096   ^(this laptop only^)
echo  Open the audit from the portal, or this address. Close this window to stop the runner.
echo.
start "" http://127.0.0.1:8096
python -m uvicorn app:app --host 127.0.0.1 --port 8096
pause
