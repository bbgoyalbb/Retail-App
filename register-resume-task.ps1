# Register resume-watchdog task and disable Fast Startup (hybrid boot).
# Requires elevation.

# 1. Resume task: fires on Kernel-Power event 507 (exit from Modern Standby)
schtasks /create /tn "Retail App Resume" /xml "D:\Retail-App\register-resume-task.xml" /f
if ($LASTEXITCODE -ne 0) { Write-Output "schtasks create failed: $LASTEXITCODE"; exit 1 }

# 2. Disable Fast Startup so "Shut down" is a real shutdown (real boot on power-on).
#    Hibernate itself stays available; only the hybrid hibernated-kernel boot is off.
Set-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power' -Name 'HiberbootEnabled' -Value 0
powercfg /hibernate on | Out-Null  # ensure hibernate stays enabled (powercfg may toggle it)

Write-Output "Resume task registered; HiberbootEnabled = $((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power').HiberbootEnabled)"
