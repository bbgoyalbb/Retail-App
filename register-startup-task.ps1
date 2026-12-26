$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c "D:\Retail-App\run_at_startup.bat"' -WorkingDirectory 'D:\Retail-App'
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'Retail App' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Starts MongoDB check, frontend build, SSL cert and FastAPI backend (build_and_run.bat) at system startup.' -Force | Out-Null
Get-ScheduledTask -TaskName 'Retail App' | Select-Object TaskName, State
