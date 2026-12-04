param(
  [Parameter(Mandatory = $true)][int]$ParentPid,
  [Parameter(Mandatory = $true)][int]$HostPid,
  [Parameter(Mandatory = $true)][string]$Executable,
  [string]$LogFile = '',
  [int]$DelayMs = 3000
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($LogFile)) {
  $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { $env:TEMP }
  if ([string]::IsNullOrWhiteSpace($base)) { $base = (Get-Location).Path }
  $LogFile = Join-Path (Join-Path $base 'dsh-restart') 'desktop-restart.log'
}

$logDir = Split-Path -Parent $LogFile
if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
}

function Write-Log {
  param([string]$Message)
  try {
    $line = '{0:yyyy-MM-dd HH:mm:ss.fff} [dsh-restart] {1}' -f (Get-Date), $Message
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  } catch {}
}

function Wait-ProcessGone {
  param([int]$TargetPid, [int]$TimeoutSeconds)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    $p = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if ($null -eq $p) { return $true }
    if ((Get-Date) -ge $deadline) { return $false }
    Start-Sleep -Milliseconds 200
  }
}

Write-Log "helper started: parent=$ParentPid host=$HostPid exe=$Executable delay=${DelayMs}ms"
Start-Sleep -Milliseconds $DelayMs

Write-Log "stopping DSH Desktop main process $ParentPid"
try {
  Stop-Process -Id $ParentPid -Force -ErrorAction Stop
} catch {
  Write-Log "Stop-Process parent failed: $($_.Exception.Message)"
}
if (-not (Wait-ProcessGone -TargetPid $ParentPid -TimeoutSeconds 15)) {
  Write-Log "parent $ParentPid still alive after 15s; trying taskkill"
  & taskkill.exe /PID $ParentPid /T /F 2>&1 | ForEach-Object { Write-Log "taskkill: $_" }
}
[void](Wait-ProcessGone -TargetPid $ParentPid -TimeoutSeconds 10)

Write-Log "waiting for Host $HostPid to exit"
if (-not (Wait-ProcessGone -TargetPid $HostPid -TimeoutSeconds 20)) {
  Write-Log "Host $HostPid still alive; force stopping"
  try {
    Stop-Process -Id $HostPid -Force -ErrorAction Stop
  } catch {
    Write-Log "Stop-Process host failed: $($_.Exception.Message)"
  }
  [void](Wait-ProcessGone -TargetPid $HostPid -TimeoutSeconds 5)
}

# 给单实例锁与文件句柄一点释放时间；新的 Electron 进程会在旧实例完全退出后启动。
Start-Sleep -Milliseconds 1500

$exe = [System.IO.Path]::GetFullPath($Executable)
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
  Write-Log "executable not found: $exe"
  exit 2
}

$work = Split-Path -Parent $exe
Write-Log "starting DSH Desktop: $exe"
try {
  # 避免把 Host 的 Node 模式环境带给新的 Electron 主进程。
  $env:ELECTRON_RUN_AS_NODE = $null
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.WorkingDirectory = $work
  $psi.UseShellExecute = $true
  $child = [System.Diagnostics.Process]::Start($psi)
  if ($null -eq $child) { throw 'Process.Start returned null' }
  Write-Log "DSH Desktop started: PID $($child.Id)"
} catch {
  Write-Log "start failed: $($_.Exception.Message)"
  exit 1
}
