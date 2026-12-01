param([string]$Installer = '')
$ErrorActionPreference = 'Stop'
$taskRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (-not $Installer) { $Installer = Join-Path $taskRoot 'release\BabelPaper-0.1.0-x64-setup.exe' }
$Installer = [System.IO.Path]::GetFullPath($Installer)
if (-not (Test-Path -LiteralPath $Installer)) { throw 'Build the Windows installer first.' }
$existing = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*') |
  ForEach-Object { Get-ItemProperty $_ -ErrorAction SilentlyContinue } | Where-Object { $_.DisplayName -like '*BabelPaper*' }
if ($existing) { throw 'An existing BabelPaper installation is registered. Use a clean Windows test account for installer acceptance.' }
$output = Join-Path $taskRoot ('scratch\installer-smoke-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
$installDir = [System.IO.Path]::GetFullPath((Join-Path $output 'installed'))
if (-not $installDir.StartsWith((Join-Path $taskRoot 'scratch\'), [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid test installation path.' }
New-Item -ItemType Directory -Path $output | Out-Null
$report = [ordered]@{ installer = $Installer; installDir = $installDir; checks = @(); passed = $false }
function Run-Installer {
  $p = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$installDir") -WindowStyle Hidden -PassThru
  if (-not $p.WaitForExit(120000)) { Stop-Process -Id $p.Id; throw 'Installer deadline exceeded.' }
  if ($p.ExitCode -ne 0) { throw "Installer exit $($p.ExitCode)" }
  if (-not (Test-Path -LiteralPath (Join-Path $installDir 'BabelPaper.exe'))) { throw 'Installer did not create BabelPaper.exe.' }
}
function Run-AppSmoke([string]$profile, [bool]$restore) {
  $before = @(Get-ChildItem -LiteralPath (Join-Path $taskRoot 'scratch') -Directory -Filter 'package-smoke-*' | Select-Object -ExpandProperty Name)
  $arguments = @((Join-Path $taskRoot 'scripts\package-smoke.mjs'), (Join-Path $installDir 'BabelPaper.exe'))
  if ($profile) { $arguments += @('--profile-dir', $profile) }
  if ($restore) { $arguments += '--expect-restored' }
  $smokeOutput = & node @arguments
  Write-Host ($smokeOutput -join "`n")
  if ($LASTEXITCODE -ne 0) { throw 'Installed app acceptance failed.' }
  $dir = Get-ChildItem -LiteralPath (Join-Path $taskRoot 'scratch') -Directory -Filter 'package-smoke-*' | Where-Object { $_.Name -notin $before } | Sort-Object Name | Select-Object -Last 1
  $result = Get-Content -LiteralPath (Join-Path $dir.FullName 'report.json') -Raw | ConvertFrom-Json
  if (-not $result.passed) { throw 'Installed app report did not pass.' }
  return $result
}
try {
  Run-Installer
  $first = Run-AppSmoke '' $false
  $report.checks += @{ name = 'silent per-user install and real packaged application'; passed = $true; evidence = $first }
  Run-Installer
  $second = Run-AppSmoke $first.profileDir $true
  $report.checks += @{ name = 'same-version reinstall preserves project, annotation and paused queue'; passed = $true; evidence = $second }
  $uninstaller = Join-Path $installDir 'Uninstall BabelPaper.exe'
  if (-not (Test-Path -LiteralPath $uninstaller)) { throw 'NSIS uninstaller missing.' }
  $p = Start-Process -FilePath $uninstaller -ArgumentList @('/S', "_?=$installDir") -WindowStyle Hidden -PassThru
  if (-not $p.WaitForExit(120000)) { Stop-Process -Id $p.Id; throw 'Uninstaller deadline exceeded.' }
  if ($p.ExitCode -ne 0) { throw "Uninstaller exit $($p.ExitCode)" }
  if (Test-Path -LiteralPath (Join-Path $installDir 'BabelPaper.exe')) { throw 'Uninstaller left the application executable.' }
  if (-not (Test-Path -LiteralPath (Join-Path $first.profileDir 'projects'))) { throw 'Test projects were removed during uninstall.' }
  $report.checks += @{ name = 'silent uninstall removes application and retains test profile projects'; passed = $true }
  $report.passed = $true
} catch { $report.error = $_.Exception.Message; throw }
finally { $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $output 'report.json') -Encoding utf8; Write-Host "Installer acceptance: $output" }
