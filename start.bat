@echo off
cd /d "%~dp0"
title Galla POS - keep this window open
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
start "" http://localhost:4000
node server.js
pause
