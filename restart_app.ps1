schtasks /end /tn "Retail App"
Start-Sleep -Seconds 2
schtasks /run /tn "Retail App"
