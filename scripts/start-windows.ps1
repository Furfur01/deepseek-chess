[CmdletBinding()]
param(
  [ValidateSet("desktop", "lan")]
  [string]$Mode = "desktop",
  [ValidateRange(1, 65535)]
  [int]$Port = 8787,
  [string]$BindHost = "",
  [switch]$Install,
  [switch]$NoInstall,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"

if ($Install -and $NoInstall) {
  throw "-Install and -NoInstall cannot be used together."
}

$nodeTool = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeTool) {
  throw "Node.js was not found. Install Node.js 24 or newer first."
}

$nodeMajor = [int]((& node --version).TrimStart("v").Split(".")[0])
if ($nodeMajor -lt 24) {
  throw "Node.js 24 or newer is required. Current version: $(& node --version)."
}

$launcher = Join-Path $PSScriptRoot "start.mjs"
$launcherArgs = @($launcher, "--mode", $Mode, "--port", [string]$Port)
if ($BindHost) { $launcherArgs += @("--host", $BindHost) }
if ($Install) { $launcherArgs += "--install" }
if ($NoInstall) { $launcherArgs += "--no-install" }
if ($SkipBuild) { $launcherArgs += "--skip-build" }

& node @launcherArgs
exit $LASTEXITCODE
