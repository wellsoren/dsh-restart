import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
export const HELPER_PATH = join(HERE, 'restart-helper.ps1')

const TASKLIST_TIMEOUT_MS = 5000
const HELPER_START_TIMEOUT_MS = 15000
const DEFAULT_DELAY_MS = 3000

let cachedDetection

export function resetDesktopDetectionCache() {
  cachedDetection = undefined
}

// 只有 Electron 的 Node 模式子进程才可能是 DSH Desktop Host。
// 普通 CLI 的 node.exe、Linux/macOS 进程都不会命中。
export function isDesktopHostCandidate({
  platform = process.platform,
  versions = process.versions,
  env = process.env,
  ppid = process.ppid,
} = {}) {
  return platform === 'win32'
    && versions.electron !== undefined
    && env.ELECTRON_RUN_AS_NODE === '1'
    && Number.isInteger(ppid) && ppid > 0
}

export function parseTasklistCsv(stdout) {
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const match = /^"((?:[^"]|"")*)",/.exec(line)
    if (match !== null) return match[1].replace(/""/g, '"')
  }
  return null
}

async function parentProcessName(pid) {
  const { stdout } = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
    timeout: TASKLIST_TIMEOUT_MS,
    windowsHide: true,
  })
  return parseTasklistCsv(stdout)
}

// 判定当前 Host 是否由 DSH Desktop 的 Electron 主进程直接拉起。
// 必须验证父进程映像名与 process.execPath 一致，避免在别的 Electron 宿主里误杀。
export async function detectDesktopHost() {
  if (cachedDetection !== undefined) return cachedDetection
  if (!isDesktopHostCandidate()) {
    return (cachedDetection = { kind: 'none', detail: '当前进程不是 DSH Desktop Host' })
  }
  if (!existsSync(HELPER_PATH)) {
    return { kind: 'unknown', detail: `重启助手文件缺失：${HELPER_PATH}` }
  }
  let name
  try {
    name = await parentProcessName(process.ppid)
  } catch (error) {
    // 不缓存临时失败：tasklist 偶发超时后，用户再点一次仍应能重新探测。
    return {
      kind: 'unknown',
      detail: `无法读取父进程信息：${error?.message ?? error}`,
    }
  }
  if (name === null) {
    return {
      kind: 'unknown',
      detail: `无法确认父进程 ${process.ppid} 的映像名`,
    }
  }
  const expected = basename(process.execPath)
  if (name.toLowerCase() !== expected.toLowerCase()) {
    return (cachedDetection = {
      kind: 'none',
      detail: `父进程 ${name} 不是 DSH Desktop（${expected}）`,
    })
  }
  return (cachedDetection = {
    kind: 'desktop',
    parentPid: process.ppid,
    parentName: name,
    executable: process.execPath,
  })
}

function powershellPath() {
  const root = process.env.SystemRoot
  if (root !== undefined) {
    const candidate = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'powershell.exe'
}

function defaultLogFile() {
  const base = process.env.LOCALAPPDATA || process.env.USERPROFILE || process.env.TEMP || '.'
  return join(base, 'dsh-restart', 'desktop-restart.log')
}

// Windows 命令行只做双引号包裹；路径中不允许出现双引号，因此无需复杂转义。
function quoteWindowsArg(value) {
  const text = String(value)
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

function buildHelperCommandLine({ parentPid, hostPid, executable, logFile, delayMs }) {
  const args = [
    powershellPath(),
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-WindowStyle', 'Hidden',
    '-File', HELPER_PATH,
    '-ParentPid', String(parentPid),
    '-HostPid', String(hostPid),
    '-Executable', executable,
    '-LogFile', logFile,
    '-DelayMs', String(delayMs),
  ]
  return args.map(quoteWindowsArg).join(' ')
}

// 插件自己不能 spawn 常驻助手：DSH Desktop 把整个进程树放进
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 作业对象，Electron 一退，助手会一起被杀。
// Win32_Process.Create 由 WMI 服务创建进程，能落在作业对象之外，先于应用退出存活。
async function launchHelper(commandLine) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:DSH_RESTART_COMMAND_LINE; CurrentDirectory = $env:DSH_RESTART_CWD }',
    "  if ($r.ReturnValue -ne 0) { throw \"Win32_Process.Create failed: $($r.ReturnValue)\" }",
    "  if (-not $r.ProcessId) { throw 'Win32_Process.Create returned no ProcessId' }",
    "  Write-Output ('PID=' + $r.ProcessId)",
    '} catch { Write-Error $_; exit 1 }',
  ].join('\n')
  try {
    const { stdout } = await run(powershellPath(), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-Command', script,
    ], {
      timeout: HELPER_START_TIMEOUT_MS,
      windowsHide: true,
      env: {
        ...process.env,
        DSH_RESTART_COMMAND_LINE: commandLine,
        DSH_RESTART_CWD: dirname(process.execPath),
      },
    })
    const match = /PID=(\d+)/.exec(stdout)
    if (match === null) throw new Error(`WMI 未返回助手进程号：${stdout.trim() || '空输出'}`)
    return Number(match[1])
  } catch (error) {
    const detail = error?.stderr?.trim() || error?.message || String(error)
    throw new Error(`无法启动 Windows 重启助手：${detail}`)
  }
}

/**
 * 启动一个在 DSH Desktop 作业对象之外的 PowerShell 助手：
 * 等待片刻 -> 结束 Electron 主进程 -> 等 Host 退出 -> 重新启动 DSH Desktop。
 * target 仅供测试注入；正常调用只按当前进程自动检测。
 */
export async function spawnDesktopRestart({ delayMs = DEFAULT_DELAY_MS, target, hostPid = process.pid, logFile = defaultLogFile() } = {}) {
  const found = target ?? await detectDesktopHost()
  if (found.kind !== 'desktop') {
    throw new Error(found.detail ?? '未检测到 DSH Desktop 主进程')
  }
  const commandLine = buildHelperCommandLine({
    parentPid: found.parentPid,
    hostPid,
    executable: found.executable,
    logFile,
    delayMs,
  })
  const helperPid = await launchHelper(commandLine)
  return {
    helperPid,
    parentPid: found.parentPid,
    executable: found.executable,
    logFile,
  }
}
