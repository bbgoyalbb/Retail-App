$ErrorActionPreference = 'Continue'
$log = 'D:\Retail-App\firewall-setup.log'
"=== Firewall setup $(Get-Date) ===" | Out-File $log

$ports = @(
    @{ Name = 'Retail App Backend (8001)'; Port = 8001 },
    @{ Name = 'Retail App Frontend (3000)'; Port = 3000 }
)

foreach ($rule in $ports) {
    $existing = Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue
    if ($existing) {
        "Rule already exists: $($rule.Name)" | Out-File $log -Append
        continue
    }
    New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Protocol TCP -LocalPort $rule.Port -Action Allow -Profile Any *>&1 | Out-File $log -Append
}

Get-NetFirewallRule -DisplayName 'Retail App*' | Format-Table DisplayName, Enabled, Direction, Action -AutoSize | Out-File $log -Append
