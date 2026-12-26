@echo off
cd /d "%~dp0"
title RC truck check
if not exist ".venv\Scripts\python.exe" (
  echo Run 1 - SETUP first.
  pause
  exit /b
)
".venv\Scripts\python.exe" pc\check.py
echo.
pause
