@echo off
title ROB RUN servers ^& wipes
cd /d "%~dp0"
where node >nul 2>&1 || (
    echo Node.js is required: https://nodejs.org/
    pause
    exit /b 1
)
node server.mjs --open
pause
