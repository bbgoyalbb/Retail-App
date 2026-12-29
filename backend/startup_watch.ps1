# Retail App startup progress watcher.
# Runs in the interactive user session (scheduled task "Retail App Watcher").
# Shows a small always-on-top window with the current startup phase, polls the
# backend health endpoint itself, and opens the app URL once ready.
# The launcher (build_and_run.bat, running as SYSTEM) writes phase markers to
# startup_status.txt; this script only reads them.
param(
    [string]$StatusPath = "D:\Retail-App\startup_status.txt",
    [string]$UrlFile    = "D:\Retail-App\app_url.txt",
    [string]$HealthUrl  = "https://localhost:8001/health",
    [int]$TimeoutMinutes = 10,
    [string]$DebugLog   = ""
)

$ErrorActionPreference = "SilentlyContinue"

# Single instance - a second launcher trigger must not stack windows.
$script:mutex = New-Object System.Threading.Mutex($false, "RetailAppStartupWatcher")
if (-not $script:mutex.WaitOne(0)) { exit 0 }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:done = $false
$script:opened = $false
$script:startTime = Get-Date
$script:hardDeadline = $script:startTime.AddMinutes(30)

$form = New-Object System.Windows.Forms.Form
$form.Text = "Retail App"
$form.FormBorderStyle = "None"
$form.StartPosition = "Manual"
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 27)
$form.Size = New-Object System.Drawing.Size(460, 150)
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($wa.Left + ($wa.Width - 460) / 2), ($wa.Top + 24))

$header = New-Object System.Windows.Forms.Label
$header.Text = "RETAIL APP"
$header.Font = New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)
$header.ForeColor = [System.Drawing.Color]::FromArgb(250, 204, 21)
$header.AutoSize = $true
$header.Location = New-Object System.Drawing.Point(16, 12)
$form.Controls.Add($header)

$closeBtn = New-Object System.Windows.Forms.Label
$closeBtn.Text = "x"
$closeBtn.Font = New-Object System.Drawing.Font("Segoe UI", 14, [System.Drawing.FontStyle]::Bold)
$closeBtn.ForeColor = [System.Drawing.Color]::FromArgb(161, 161, 170)
$closeBtn.AutoSize = $true
$closeBtn.Cursor = [System.Windows.Forms.Cursors]::Hand
$closeBtn.Location = New-Object System.Drawing.Point(424, 8)
# Hide only - keep polling so the browser still opens when the app is ready.
$closeBtn.Add_Click({ $form.Hide() })
$form.Controls.Add($closeBtn)

$phase = New-Object System.Windows.Forms.Label
$phase.Text = "Starting up..."
$phase.Font = New-Object System.Drawing.Font("Segoe UI", 10)
$phase.ForeColor = [System.Drawing.Color]::White
$phase.Size = New-Object System.Drawing.Size(428, 44)
$phase.Location = New-Object System.Drawing.Point(16, 44)
$phase.TextAlign = "MiddleLeft"
$form.Controls.Add($phase)

$bar = New-Object System.Windows.Forms.ProgressBar
$bar.Style = "Marquee"
$bar.MarqueeAnimationSpeed = 25
$bar.Size = New-Object System.Drawing.Size(428, 14)
$bar.Location = New-Object System.Drawing.Point(16, 92)
$form.Controls.Add($bar)

$hint = New-Object System.Windows.Forms.Label
$hint.Text = "First start after boot can take 1-3 minutes."
$hint.Font = New-Object System.Drawing.Font("Segoe UI", 8)
$hint.ForeColor = [System.Drawing.Color]::FromArgb(113, 113, 122)
$hint.AutoSize = $true
$hint.Location = New-Object System.Drawing.Point(16, 112)
$form.Controls.Add($hint)

function Read-StatusPhase {
    if (Test-Path $StatusPath) {
        $line = (Get-Content $StatusPath -Tail 1 -ErrorAction SilentlyContinue)
        if ($line -match '\|') { return $line.Split('|', 2)[1] }
        if ($line) { return $line }
    }
    return $null
}

function Read-AppUrl {
    if (Test-Path $UrlFile) {
        $u = (Get-Content $UrlFile -TotalCount 1 -ErrorAction SilentlyContinue).Trim()
        if ($u -match '^https?://') { return $u }
    }
    return "https://localhost:8001/"
}

function Test-BackendReady {
    $code = & curl.exe --insecure --silent --output NUL --write-out "%{http_code}" --max-time 4 $HealthUrl 2>$null
    $ok = ($LASTEXITCODE -eq 0 -and ($code -join "").Trim() -eq "200")
    if ($DebugLog) { Add-Content $DebugLog "tick=$script:tick code='$code' exit=$LASTEXITCODE ok=$ok phase='$lastPhase'" }
    return $ok
}

$script:deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$script:lastPhase = ""
$script:tick = 0

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1500
$timer.Add_Tick({
    if ($script:done) { return }
    $script:tick++
    if ($DebugLog -and ($script:tick % 10) -eq 0) { Add-Content $DebugLog "alive tick=$script:tick visible=$($form.Visible)" }

    # Phase text from the launcher status file.
    $p = Read-StatusPhase
    if ($p -and $p -ne $script:lastPhase) {
        $script:lastPhase = $p
        if ($p -match 'error|failed|did not become ready') {
            $phase.ForeColor = [System.Drawing.Color]::FromArgb(248, 113, 113)
        }
        $phase.Text = $p
    }

    # Health check every other tick - curl blocks the UI thread briefly.
    if (($script:tick % 2) -eq 0 -and (Test-BackendReady)) {
        $script:done = $true
        $phase.ForeColor = [System.Drawing.Color]::FromArgb(74, 222, 128)
        $phase.Text = "Ready - opening Retail App..."
        $hint.Text = ""
        if (-not $script:opened) {
            $script:opened = $true
            try { Start-Process -FilePath (Read-AppUrl) } catch {}
        }
        $timer.Stop()
        Start-Sleep -Milliseconds 1500
        $form.Close()
        [System.Windows.Forms.Application]::Exit()
        return
    }

    if ((Get-Date) -gt $script:deadline) {
        $script:deadline = (Get-Date).AddHours(1)  # extend once-message, keep waiting
        $phase.Text = "Still starting - taking longer than usual."
        $hint.Text = "Check D:\Retail-App\backend\launcher.log for details."
    }

    if ((Get-Date) -gt $script:hardDeadline) {
        $timer.Stop()
        $form.Close()
        [System.Windows.Forms.Application]::Exit()
    }
})
$timer.Start()

[System.Windows.Forms.Application]::Run($form)
$timer.Stop()
[System.Windows.Forms.Application]::Exit()
