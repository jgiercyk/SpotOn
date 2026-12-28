# Builds the Spot On installer: installer\Output\SpotOn-Setup-<version>.exe
#   powershell -NoProfile -ExecutionPolicy Bypass -File installer\build-installer.ps1
# Needs Inno Setup 6 (winget install JRSoftware.InnoSetup) and Node.js on this PC.
# The Node.js program on this PC is copied into the installer, so the other PC needs nothing else.
$ErrorActionPreference = 'Stop'

$here  = Split-Path -Parent $MyInvocation.MyCommand.Path
$root  = Split-Path -Parent $here
$stage = Join-Path $here 'stage'

# Files that must never be shipped: they hold this PC's login, log location and personal lists
$private = @('.env', 'dupe-config.json', 'nets-config.json', 'settings.json', 'setup-answers.json', 'spoton.log', 'spoton.previous.log')

$iscc = @(
  (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
  (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 was not found. Install it with: winget install JRSoftware.InnoSetup' }

$node = (Get-Command node -ErrorAction Stop).Source
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version

if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force $stage | Out-Null

foreach ($f in 'server.js', 'package.json', 'README.txt', 'start-dxspots.vbs') {
  Copy-Item (Join-Path $root $f) $stage
}
Copy-Item (Join-Path $here 'spoton.ico') $stage
Copy-Item (Join-Path $root 'public') $stage -Recurse
Copy-Item (Join-Path $root 'node_modules') $stage -Recurse

New-Item -ItemType Directory -Force (Join-Path $stage 'node') | Out-Null
Copy-Item $node (Join-Path $stage 'node\node.exe')
Copy-Item (Join-Path $here 'node-LICENSE.txt') (Join-Path $stage 'node\LICENSE.txt')

& $node (Join-Path $here 'make-defaults.js') $root $stage
if ($LASTEXITCODE -ne 0) { throw 'make-defaults.js failed' }

$leaked = Get-ChildItem $stage -Recurse -File -Force | Where-Object { $private -contains $_.Name -or $_.Name -like '*.env' }
if ($leaked) { throw "Private files found in the stage folder, nothing was built: $($leaked.FullName -join ', ')" }

& $iscc "/DAppVersion=$version" '/Qp' (Join-Path $here 'spoton.iss')
if ($LASTEXITCODE -ne 0) { throw "Inno Setup could not build the installer (exit code $LASTEXITCODE)" }

$out = Join-Path $here "Output\SpotOn-Setup-$version.exe"
$nodeVersion = & $node --version
Write-Host ''
Write-Host "Built $out"
Write-Host ("Size: {0:N1} MB, includes Node.js {1}" -f ((Get-Item $out).Length / 1MB), $nodeVersion)
