@echo off
:: Wrapper for Task Scheduler: ensures Node/Yarn (D:\nodejs, user-PATH only)
:: are available when running as SYSTEM at boot, then launches the app.
set "PATH=D:\nodejs;%PATH%"
cd /d "%~dp0"
call "%~dp0build_and_run.bat"
