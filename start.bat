@echo off
rem Keep this file ASCII-only: cmd misreads UTF-8 batch files on Chinese Windows.
cd /d "%~dp0"
rem The portable package ships its own Node.js in runtime\; otherwise use the installed one.
set "NODE=node"
if exist "%~dp0runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
if "%NODE%"=="node" (
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js is not installed. Opening https://nodejs.org/ - install the LTS version, then run this file again.
    start "" https://nodejs.org/
    pause
    exit /b 1
  )
)
rem server.js opens the browser itself once it is listening, so the page never shows "can't connect".
rem It ends by itself a few seconds after the last page of the site is closed, and this window closes;
rem on an error it stops here so the message can be read.
"%NODE%" server.js --open --exit-when-closed
if errorlevel 1 pause
