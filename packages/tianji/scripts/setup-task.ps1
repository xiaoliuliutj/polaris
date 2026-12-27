# Run as administrator: register scheduled task PolarisAdminBridge (highest privileges, on demand).
# Once registered, any local process can trigger it via schtasks /run (no UAC needed);
# whether it executes is gated by the approval dialog on the owner's phone.
$ErrorActionPreference = 'Stop'

$taskName = 'PolarisAdminBridge'
$runner = Join-Path $PSScriptRoot 'run.ps1'

if (-not (Test-Path -LiteralPath $runner)) {
  Write-Error "run.ps1 not found: $runner"
  exit 2
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $runner)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30)

$principal = New-ScheduledTaskPrincipal `
  -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) `
  -LogonType Interactive -RunLevel Highest

Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null

exit 0
