@echo off
title Exiled Street
cd /d "%~dp0"
python run.py
if errorlevel 1 (
  echo.
  echo Something went wrong. Is Python installed and on PATH?
  pause
)
