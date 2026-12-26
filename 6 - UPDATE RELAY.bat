@echo off
cd /d "%~dp0"
title Update the RC truck relay
set "PATH=%PATH%;%ProgramFiles%\nodejs"
if not exist ".venv\Scripts\python.exe" (
  echo Open "1 - SETUP.bat" first.
  pause
  exit /b
)
".venv\Scripts\python.exe" pc\setup.py update-relay
echo.
pause
