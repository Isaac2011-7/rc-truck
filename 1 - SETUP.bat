@echo off
cd /d "%~dp0"
title RC truck setup
where py >nul 2>nul
if errorlevel 1 (
  echo Installing Python...
  winget install -e --id Python.Python.3.13 --accept-package-agreements --accept-source-agreements
  echo.
  echo Python is installed. Close this window and open SETUP again.
  pause
  exit /b
)
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where npx >nul 2>nul
if errorlevel 1 (
  echo Installing Node.js...
  winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
  echo.
  echo Node.js is installed. Close this window and open SETUP again.
  pause
  exit /b
)
if not exist ".venv\Scripts\python.exe" py -3 -m venv .venv
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -r pc\requirements.txt
if errorlevel 1 (
  echo Couldn't install the parts it needs. Check the internet and try again.
  pause
  exit /b
)
".venv\Scripts\python.exe" pc\setup.py
echo.
pause
