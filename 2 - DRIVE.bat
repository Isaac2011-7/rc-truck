@echo off
cd /d "%~dp0"
title RC truck
if not exist ".venv\Scripts\python.exe" (
  echo Open "1 - SETUP.bat" first.
  pause
  exit /b
)
".venv\Scripts\python.exe" pc\drive.py
if errorlevel 1 pause
