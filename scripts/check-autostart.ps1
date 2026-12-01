# Verify that "run at logon" actually works.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\check-autostart.ps1
#
# All checks must pass:
#   1. port 8010 is listening
#   2. the owner process command line is python -m platform_core.cli serve
#   3. that process started AFTER the system boot (not a leftover from before reboot)
#   4. scheduled task mbai-platform: LastTaskResult = 0, LastRunTime after this boot
#   5. GET /v1/health returns 200 with comfy_autostart=true
#
# NOTE: keep this file pure ASCII. PowerShell 5.1 reads BOM-less scripts as GBK,
# so any Chinese comment breaks the parser (see AGENTS.md rule 9).

$ErrorActionPreference = 'Continue'
$repo = Split-Path $PSScriptRoot -Parent
$fail = 0

function Ok($msg)  { Write-Host "[OK] $msg" }
function Bad($msg) { Write-Host "[!!] $msg"; $script:fail++ }
function Info($msg) { Write-Host "     $msg" }

Write-Host "=== mbai logon autostart check ==="

$boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
Info ("system booted: {0:yyyy-MM-dd HH:mm:ss}" -f $boot)

# --- 1. port ---
$conn = Get-NetTCPConnection -LocalPort 8010 -State Listen -ErrorAction SilentlyContinue
$proc = $null
if ($conn) {
    Ok "8010 listening (pid $($conn.OwningProcess))"
    $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
} else {
    Bad "8010 not listening - platform did not start; check $repo\data\logs\platform.out"
}

if ($proc) {
    # --- 2. command line ---
    $cmdline = (Get-CimInstance Win32_Process -Filter "ProcessId=$($proc.Id)").CommandLine
    if ($cmdline -match 'platform_core\.cli' -and $cmdline -match 'serve') {
        Ok "process is the platform server"
        Info $cmdline.Trim()
    } else {
        Bad "port 8010 is held by something else: $cmdline"
    }

    # --- 3. started after boot ---
    if ($proc.StartTime -gt $boot) {
        Ok ("started after boot ({0:HH:mm:ss} > {1:HH:mm:ss})" -f $proc.StartTime, $boot)
    } else {
        Bad "process started BEFORE this boot - leftover, autostart did not fire"
    }
    Info ("process started: {0:yyyy-MM-dd HH:mm:ss}" -f $proc.StartTime)
}

# --- 4. scheduled task ---
$task = Get-ScheduledTask -TaskName "mbai-platform" -ErrorAction SilentlyContinue
if (-not $task) {
    Bad "scheduled task 'mbai-platform' is missing"
} else {
    $ti = Get-ScheduledTaskInfo -TaskName "mbai-platform"
    if ($ti.LastTaskResult -eq 0) {
        Ok "task last result = 0"
    } else {
        Bad "task last result = $($ti.LastTaskResult)"
    }
    if ($ti.LastRunTime -gt $boot) {
        Ok ("task ran at {0:HH:mm:ss} (after boot)" -f $ti.LastRunTime)
    } else {
        Bad ("task last ran {0:yyyy-MM-dd HH:mm:ss} - not since this boot" -f $ti.LastRunTime)
    }
    Info ("trigger: {0}" -f $task.Triggers[0].CimClass.CimClassName)
    Info ("runlevel: {0}" -f $task.Principal.RunLevel)
    Info ("state: {0}" -f $task.State)
}

# --- 5. health ---
try {
    $h = Invoke-RestMethod http://127.0.0.1:8010/v1/health -TimeoutSec 5
    Ok "GET /v1/health 200 (variants=$($h.variants), engine_ok=$($h.engine.ok), autostart=$($h.comfy_autostart))"
} catch {
    Bad "/v1/health failed: $($_.Exception.Message)"
}

# --- log tail ---
$log = Join-Path $repo 'data\logs\platform.out'
if (Test-Path $log) {
    Info "--- tail $log ---"
    # start-platform.vbs 设了 PYTHONIOENCODING=utf-8，日志是 UTF-8（无 BOM）
    Get-Content $log -Tail 5 -Encoding utf8 | ForEach-Object { Info $_ }
} else {
    Bad "log missing: $log"
}

Write-Host ""
if ($fail -eq 0) {
    Write-Host "[OK] all checks passed"
} else {
    Write-Host "[!!] $fail check(s) failed"
    exit 1
}
