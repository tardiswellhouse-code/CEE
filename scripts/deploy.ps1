# Deploy the engine from this PC to the target box over its file share, then finish there over SSH
# (npm ci when the lockfile changed + smoke test: scripts/after-deploy.sh). Run: npm run deploy
#   npm run deploy -- -Target engine-v2      deploys to <base>/engine-v2 instead: a bench copy the service doesn't run
#   npm run deploy -- -RemoteHost me@box.local -Share Y:\ -RemoteBase /home/me/cee     another box
# The defaults are this project's Pi (the share X: is its /home/doctor/tardis). The service isn't
# restarted here: sudo systemctl restart cee on the box (the install script's --sudo-rule allows it).
#
# Never copies node_modules: native modules must be built on the target.
# Requires key-based SSH to the target.

[CmdletBinding()]
param(
  [Alias('PiHost')]
  [string]$RemoteHost = 'doctor@10.10.42.53',
  [string]$Share = 'X:\',
  [ValidatePattern('^/[A-Za-z0-9_./-]+$')]
  [string]$RemoteBase = '/home/doctor/tardis',
  [ValidatePattern('^[A-Za-z0-9_-]+$')]
  [string]$Target = 'engine'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $Share $Target
$RemoteEngineDir = "$($RemoteBase.TrimEnd('/'))/$Target"

if (-not (Test-Path $Share)) { throw "Share $Share is not mapped (it should be the box's $RemoteBase)." }

Write-Host "== copy $root -> $dest"
$robo = @(
  $root, $dest, '/MIR', '/FFT', '/R:2', '/W:2', '/NP', '/NJH', '/NDL',
  # Excluded dirs are neither copied nor purged on the target (keeps its own node_modules).
  '/XD', 'node_modules', '.git', '.claude', 'test', 'docs', 'reference',
  '/XF', '.deployed-lock.sha256', 'deploy.ps1'
)
& robocopy @robo | Out-Host
# robocopy: 0-7 = success (bit flags for copied/extra/mismatched), 8+ = failure.
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

# Keep the share's README in step with the repo's build record (repo copy is the master).
Copy-Item (Join-Path $root 'docs\setup-notes.md') (Join-Path $Share 'README.md') -Force

Write-Host "== install on the target ($RemoteHost)"
& ssh -o BatchMode=yes $RemoteHost "sh $RemoteEngineDir/scripts/after-deploy.sh"
if ($LASTEXITCODE -ne 0) { throw "install/smoke test on the target failed (exit $LASTEXITCODE)" }

$global:LASTEXITCODE = 0
Write-Host '== deploy complete'
