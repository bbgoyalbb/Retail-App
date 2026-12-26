@echo off
echo Ensuring MongoDB is running...
set "SVC=MongoDB"

sc query %SVC% >nul 2>&1
if errorlevel 1 (
    echo [ERROR] MongoDB service '%SVC%' not found.
    echo.
    echo To install it, run this in an Administrator PowerShell:
    echo   & "C:\Program Files\MongoDB\Server\9.0\bin\mongod.exe" --install --config "D:\MongoDB\mongod.conf" --serviceName MongoDB
    echo.
    echo Or start MongoDB manually with:
    echo   "C:\Program Files\MongoDB\Server\9.0\bin\mongod.exe" --config "D:\MongoDB\mongod.conf"
    pause
    exit /b 1
)

for /f "tokens=4" %%a in ('sc query %SVC% ^| findstr /i "STATE"') do set "STATE=%%a"
if /I "!STATE!"=="RUNNING" (
    echo MongoDB service is already running.
) else (
    echo Starting MongoDB service...
    net start %SVC% >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] Could not start MongoDB service. Run this script as Administrator.
        pause
        exit /b 1
    )
    echo MongoDB service started.
)

echo MongoDB is ready at mongodb://localhost:27017
pause
