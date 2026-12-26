@echo off
cd /d "%~dp0"
title RC truck - start over
if not exist ".venv\Scripts\python.exe" (
  echo Nothing is set up yet. Open "1 - SETUP.bat".
  pause
  exit /b
)
".venv\Scripts\python.exe" pc\start_over.py
pause
