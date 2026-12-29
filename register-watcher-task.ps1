# Register the "Retail App Watcher" scheduled task.
# Runs startup_watch.ps1 in the INTERACTIVE user's session so the startup
# progress window is visible. Triggered on-demand by build_and_run.bat
# (schtasks /run) and at logon (covers startups still in progress at login).
# Requires elevation — run once:
#   powershell -ExecutionPolicy Bypass -File D:\Retail-App\register-watcher-task.ps1

$ErrorActionPreference = "Stop"

$user = "$env:USERDOMAIN\$env:USERNAME"
$script = "D:\Retail-App\backend\startup_watch.ps1"

if (-not (Test-Path $script)) { throw "Watcher script not found: $script" }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`"" `
    -WorkingDirectory 'D:\Retail-App'

# On-demand trigger comes from build_and_run.bat via `schtasks /run`.
# AtLogOn covers the case where the PC boots and the build is still running
# (or already finished) when the user signs in.
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user

$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30)

Register-ScheduledTask -TaskName 'Retail App Watcher' `
    -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Shows Retail App startup progress in the user session and opens the app when ready.' -Force | Out-Null

Write-Output "Registered 'Retail App Watcher' for $user"
Get-ScheduledTask -TaskName 'Retail App Watcher' | Select-Object TaskName, State
