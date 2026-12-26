@echo off
cd /d "%~dp0"
title RC truck demo - close this window when you're done
if not exist ".venv\Scripts\python.exe" (
  echo Open "1 - SETUP.bat" first.
  pause
  exit /b
)
echo This is only a demo. It can't move the truck.
".venv\Scripts\python.exe" pc\demo.py
if errorlevel 1 pause
