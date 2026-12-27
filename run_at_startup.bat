@echo off
:: Wrapper for Task Scheduler: ensures Node/Yarn (D:\nodejs, user-PATH only)
:: are available when running as SYSTEM at boot, then launches the app.
set "PATH=D:\nodejs;%PATH%"

:: Guard 1: if the backend is already listening on 8001, don't start a second
:: instance (multiple triggers - startup, resume, logon - may fire together).
netstat -ano | findstr /c:":8001" | findstr /i "LISTENING" >nul 2>&1
if not errorlevel 1 (
    echo [%date% %time%] Backend already listening on 8001 - exiting.
    exit /b 0
)

:: Guard 2: launch lock - prevents two concurrent builds. A fresh lock
:: (younger than 10 min) means another instance is mid-build; the port
:: guard above covers the steady state once uvicorn is listening.
set "LOCK=%ROOT%backend\.launcher.lock"
for %%F in ("%LOCK%") do set "LOCK_AGE=%%~tF"
powershell -NoProfile -Command "if (Test-Path '%LOCK%') { if ((Get-Item '%LOCK%').LastWriteTime -gt (Get-Date).AddMinutes(-10)) { exit 1 } }" >nul 2>&1
if errorlevel 1 (
    echo [%date% %time%] Another launcher is already building - exiting.
    exit /b 0
)
echo %DATE% %TIME%> "%LOCK%"

cd /d "%~dp0"
call "%~dp0build_and_run.bat"
