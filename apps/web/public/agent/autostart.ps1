# Remote Commander: explicitly authorized, per-user login autostart for Windows.
# Requires no elevation, SSH service, global PATH edits, or stored password in command line.
[CmdletBinding()]
param(
  [ValidateSet('install','status','remove')][string]$Action = 'install',
  [string]$HostId = ''
)
$ErrorActionPreference = 'Stop'
$base = Join-Path $HOME '.config\remote-commander-agent'
if (-not (Test-Path -LiteralPath $base -PathType Container)) { throw '请先完成 Agent 配对，再设置登录自启。' }
if ([string]::IsNullOrWhiteSpace($HostId)) {
  $devices = @(Get-ChildItem -LiteralPath $base -Directory | Where-Object {
    Test-Path -LiteralPath (Join-Path $_.FullName 'start-agent.mjs') -PathType Leaf
  } | Sort-Object Name)
  if ($devices.Count -eq 0) { throw '找不到已配对的 Agent。' }
  if ($devices.Count -eq 1) {
    $HostId = $devices[0].Name
  } else {
    Write-Host '检测到多个已配对设备，请选择：'
    for ($i=0; $i -lt $devices.Count; $i++) { Write-Host ("  {0}) {1}" -f ($i+1),$devices[$i].Name) }
    $answer = Read-Host '输入设备序号'
    $selection = 0
    if (-not [int]::TryParse($answer,[ref]$selection) -or $selection -lt 1 -or $selection -gt $devices.Count) {
      throw '无效设备序号'
    }
    $HostId = $devices[$selection-1].Name
  }
}
if ($HostId -cnotmatch '^[A-Za-z0-9_-]{1,80}$') { throw 'Invalid host ID' }
$folder = Join-Path $base $HostId
$starter = Join-Path $folder 'start-agent.mjs'
if (-not (Test-Path -LiteralPath $starter -PathType Leaf)) { throw '缺少 start-agent.mjs，请先完成配对。' }
if ((Get-Item -LiteralPath $folder).Attributes -band [IO.FileAttributes]::ReparsePoint) {
  throw 'Refusing a symlinked Agent directory'
}
if ((Get-Item -LiteralPath $starter).Attributes -band [IO.FileAttributes]::ReparsePoint) {
  throw 'Refusing a symlinked Agent launcher'
}

function Test-NodeRuntime([string]$Executable) {
  if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
  try {
    $version = (& $Executable -p 'process.versions.node').Trim().Split('.')
    return ([int]$version[0] -gt 22 -or ([int]$version[0] -eq 22 -and [int]$version[1] -ge 12))
  } catch { return $false }
}
$node = $null
if ($Action -eq 'install') {
  $systemNode = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($systemNode -and (Test-NodeRuntime $systemNode.Source)) { $node = $systemNode.Source }
  if (-not $node) {
    $privateRoot = Join-Path $env:LOCALAPPDATA 'RemoteCommander\Runtime'
    if (Test-Path -LiteralPath $privateRoot -PathType Container) {
      $candidates = @(Get-ChildItem -LiteralPath $privateRoot -Directory -Filter 'node-*-win-*' | Sort-Object Name -Descending)
      foreach ($candidate in $candidates) {
        $tested = Join-Path $candidate.FullName 'node.exe'
        if (Test-NodeRuntime $tested) { $node = $tested; break }
      }
    }
  }
  if (-not $node) { throw '找不到 Node.js 22.12+，请先重新执行后台的一条命令安装。' }
}

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$entry = 'RemoteCommanderAgent-' + $HostId
$supervisor = Join-Path $folder 'autostart-supervisor.mjs'
$existing = Get-ItemPropertyValue -Path $runKey -Name $entry -ErrorAction SilentlyContinue

switch ($Action) {
  'install' {
    Write-Host "设备：$HostId"
    Write-Host '将为当前 Windows 用户添加登录启动项，启动受控的 Agent 监护程序。'
    Write-Host 'Agent 异常退出后监护程序约 5 秒重试；不会使用管理员账户或开启入站端口。'
    Write-Host '登录后可能显示一个 Node.js 命令行窗口；可以通过“取消自启”移除启动项。'
    $answer = Read-Host '是否明确授权本机配置 Agent 登录自启动？输入 YES'
    if ($answer -cne 'YES') { Write-Host '已取消'; exit 1 }
    if ((Test-Path -LiteralPath $supervisor) -and ((Get-Item -LiteralPath $supervisor).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Refusing symlinked supervisor path'
    }
    $supervisorSource = @'
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
const starter = process.argv[2];
if (!starter) process.exit(2);
let done = false, child;
process.on('SIGINT', () => { done = true; child?.kill(); });
process.on('SIGTERM', () => { done = true; child?.kill(); });
while (!done) {
  try {
    child = spawn(process.execPath, [starter], { stdio: 'inherit', windowsHide: true });
    await new Promise(resolve => {
      child.once('exit', resolve);
      child.once('error', resolve);
    });
    child = undefined;
  } catch {}
  if (!done) await pause(5000);
}
'@
    if (Test-Path -LiteralPath $supervisor) {
      $previous = Get-Content -LiteralPath $supervisor -Raw
      if ($previous -cne $supervisorSource) {
        throw '现有 supervisor 脚本与本工具不一致，拒绝覆盖；请手动检查。'
      }
    } else {
      [IO.File]::WriteAllText($supervisor, $supervisorSource, [Text.UTF8Encoding]::new($false))
    }
    $line = '"' + $node + '" "' + $supervisor + '" "' + $starter + '"'
    if ($null -ne $existing -and $existing -cne $line) {
      throw '该用户启动项名称已被不同命令占用，拒绝覆盖。'
    }
    New-Item -Path $runKey -Force | Out-Null
    New-ItemProperty -Path $runKey -Name $entry -Value $line -PropertyType String -Force | Out-Null
    Write-Host "已设置当前用户登录自启动：$entry"
    Write-Host '关闭当前安装终端不会自动启动新进程；下次登录 Windows 时启动。'
  }
  'status' {
    Write-Host "设备：$HostId"
    if ($null -eq $existing) { Write-Host '未设置登录自启' }
    else {
      Write-Host '已注册当前用户登录启动项：'
      Write-Host $entry
      Write-Host $existing
      Write-Host '这表示启动项存在，不代表 Agent 当前在线；实时在线状态请查看后台。'
    }
  }
  'remove' {
    Write-Host "准备移除设备 $HostId 的 Windows 登录启动项（不删除 Agent 和令牌）。"
    $answer = Read-Host '输入 YES 确认取消'
    if ($answer -cne 'YES') { Write-Host '已取消'; exit 1 }
    if ($null -ne $existing -and $existing -notlike ('*' + $supervisor + '*')) {
      throw '启动项内容不是本工具创建的 supervisor，拒绝删除。'
    }
    if ($null -ne $existing) { Remove-ItemProperty -Path $runKey -Name $entry -ErrorAction Stop }
    Write-Host '已取消下次登录启动。当前已运行的 Agent 需要用户自行退出或注销后才会停止。'
  }
}
