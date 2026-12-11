# Remote Commander PowerShell bootstrap — no elevation, system PATH change, SSH or execution-policy change.
param([Parameter(Mandatory=$true)][string]$ControllerUrl)
$ErrorActionPreference = 'Stop'
if ($ControllerUrl -notmatch '^https://[A-Za-z0-9.-]+(:\d{1,5})?$' -and
    $ControllerUrl -notmatch '^http://(localhost|127\.0\.0\.1)(:\d{1,5})?$') {
  throw 'Provide a trusted HTTPS Remote Commander origin'
}
Write-Host '== Remote Commander · 一条命令接入 =='
Write-Host "控制中心：$ControllerUrl"

function Test-NodeRuntime([string]$Executable) {
  if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
  try {
    $version = (& $Executable -p 'process.versions.node').Trim()
    $parts = $version.Split('.')
    return ([int]$parts[0] -gt 22 -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -ge 12))
  } catch { return $false }
}
$NodeExe = $null
$systemNode = Get-Command node -ErrorAction SilentlyContinue
if ($systemNode -and (Test-NodeRuntime $systemNode.Source)) { $NodeExe = $systemNode.Source }
$release = 'v24.22.3'
$architecture = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$targetDir = Join-Path $env:LOCALAPPDATA "RemoteCommander\Runtime\node-$release-win-$architecture"
$privateNode = Join-Path $targetDir 'node.exe'
if (-not $NodeExe -and (Test-NodeRuntime $privateNode)) { $NodeExe = $privateNode }

$stage = Join-Path $env:TEMP ('rcm-bootstrap-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage -Force | Out-Null
try {
  if (-not $NodeExe) {
    Write-Host "没有找到 Node.js 22.12+，可以将官方 $release 安装到当前用户目录，无需管理员权限。"
    $choice = Read-Host '允许从 nodejs.org 下载并安装？输入 YES 同意'
    if ($choice -cne 'YES') { throw '用户取消安装' }
    $filename = "node-$release-win-$architecture.zip"
    $base = "https://nodejs.org/dist/$release"
    $checksums = Join-Path $stage 'SHASUMS256.txt'
    $archive = Join-Path $stage $filename
    Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -OutFile $checksums -UseBasicParsing
    Invoke-WebRequest -Uri "$base/$filename" -OutFile $archive -UseBasicParsing
    $pattern = '^[a-fA-F0-9]{64}\s+' + [regex]::Escape($filename) + '$'
    $line = Get-Content -LiteralPath $checksums | Where-Object { $_ -match $pattern } | Select-Object -First 1
    if (-not $line) { throw 'Official Node.js SHA-256 entry missing' }
    $expected = $line.Substring(0,64).ToLowerInvariant()
    $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $expected) { throw 'Node.js SHA-256 verification failed' }
    $unpack = Join-Path $stage 'expanded'
    Expand-Archive -LiteralPath $archive -DestinationPath $unpack -Force
    $inner = Join-Path $unpack "node-$release-win-$architecture"
    $candidate = Join-Path $inner 'node.exe'
    if (-not (Test-NodeRuntime $candidate)) { throw 'Downloaded Node.js runtime did not pass validation' }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $targetDir) | Out-Null
    if (Test-Path -LiteralPath $targetDir) { throw 'Private runtime directory is invalid; refusing overwrite' }
    Move-Item -LiteralPath $inner -Destination $targetDir
    $NodeExe = $privateNode
    Write-Host "已安装 Node.js $(& $NodeExe --version)（仅当前用户）"
  } else {
    Write-Host "已找到 Node.js $(& $NodeExe --version)"
  }
  $quickPair = Join-Path $stage 'rcm-quick-pair.mjs'
  Invoke-WebRequest -Uri "$ControllerUrl/agent/quick-pair.mjs" -OutFile $quickPair -UseBasicParsing
  Write-Host '开始设备配对。请根据提示明确授权并输入一次性配对码。'
  & $NodeExe $quickPair $ControllerUrl
  if ($LASTEXITCODE -ne 0) { throw "Agent pairing exited with code $LASTEXITCODE" }
}
finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
