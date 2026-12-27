# Non-elevated entry: pops UAC and runs setup-task.ps1 as administrator.
# Exit code: 0 = ok; 1223 = user cancelled UAC; other = failure.
$ErrorActionPreference = 'Stop'

$target = Join-Path $PSScriptRoot 'setup-task.ps1'
if (-not (Test-Path -LiteralPath $target)) {
  Write-Error "setup-task.ps1 not found: $target"
  exit 2
}

try {
  $p = Start-Process -FilePath 'powershell.exe' `
    -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $target) `
    -Verb RunAs -Wait -PassThru
  exit $p.ExitCode
} catch {
  # user clicked "No" or UAC was cancelled
  exit 1223
}
