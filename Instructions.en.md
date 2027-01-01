# dsh-restart implementation notes

This document is for users who need the mechanism, troubleshooting details, or a starting point for changes. See [README.md](README.md) for everyday usage.

## 1. Files

| File | Purpose |
| --- | --- |
| `index.js` | Host side: registers `/restart`, `/reload`, and session-less `/api/dsh-restart/*` routes; probes the runtime and selects the restart path |
| `desktop-restart.js` | Windows support: detects a DSH Desktop Host and launches a PowerShell helper outside the app's job object |
| `restart-helper.ps1` | Windows helper: waits, stops the Electron main process, waits for Host exit, relaunches DSH Desktop |
| `client.js` | Client side: sidebar menu rows, two-click confirmation, status display (calls `/api/dsh-restart/*` directly) |
| `cordis.patch.yml` | Bundle patch that inserts the `dsh-restart` row |
| `locale/*.json` | Chinese and English menu strings |

## 2. Probe and restart flow

### Linux / systemd

1. Read `/proc/self/cgroup` and take the first path ending in `.service` as the unit name.
2. Run `systemctl show -p LoadState -p Restart <unit>`.
3. Allow restart only when `LoadState=loaded` and `Restart=always`.
4. Restart by calling the host `appExit(0)` after 800 ms; systemd starts it again. A 9-second unref'd watchdog calls `process.exit(0)` as a fallback.

### Windows / DSH Desktop

Windows has no systemd, and DSH Desktop puts the whole process tree into a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. A detached helper spawned by the plugin is inside that job and dies together with Electron, so it cannot restart the app.

The Windows path therefore works in three steps:

1. **Detect**: require `win32`, `process.versions.electron`, `ELECTRON_RUN_AS_NODE=1`, and a `tasklist` entry for the parent PID whose image name equals the basename of `process.execPath`.
2. **Launch helper**: create `restart-helper.ps1` through `Invoke-CimMethod Win32_Process Create`. WMI creates the process outside the DSH Desktop job, so it survives the app shutdown.
3. **Restart**: the helper waits 3 seconds for the command result to be written, stops the Electron main process, waits for the Host process to exit (force-stops it if needed), waits 1.5 seconds for the single-instance lock, then starts the original `process.execPath`.

## 3. Status and logs

There are no user-facing configuration options. `/restart status` reports:

- Linux: `unit=<name> Restart=always; running agents=N`, plus `MainPID` and start time.
- Windows: `mode=DSH Desktop; Host PID=<pid>, main PID=<ppid>; running agents=N`.

Windows helper log: `%LOCALAPPDATA%\dsh-restart\desktop-restart.log`.

## 4. Boundaries

- Only the current DSH instance is handled.
- Windows restart relaunches the whole desktop window and does not preserve special command-line arguments.
- A plain command-line `dsh` process on Windows does not use the desktop path and is reported as unavailable.
- Containers, user scopes, and non-systemd Linux environments only support `/reload`.
- A restart interrupts running agents; they are not resumed automatically.

## 5. Verification

### Static checks

```powershell
node --check index.js
node --check desktop-restart.js
node --check client.js
powershell.exe -NoProfile -Command "[void][scriptblock]::Create((Get-Content -Raw -LiteralPath 'restart-helper.ps1'))"
```

### Windows detection

After installation, run this inside DSH Desktop:

```text
/restart status
```

It should report `mode=DSH Desktop`, and `main PID` should match the DSH Desktop main process in Task Manager.

### Windows helper without restarting DSH

Start a fake parent process and a fake application `.cmd` in a temp directory, then call `spawnDesktopRestart({ target })` with the fake target. Confirm that:

1. the fake parent is terminated;
2. the helper log contains `DSH Desktop started`;
3. the fake application writes its marker file;
4. the real DSH process is untouched.

### Linux

Inside a systemd-managed test service, `/restart check` should return "可以重启"; without `Restart=always` it should return "无法重启" and print the drop-in command.

## 6. Code layout

- `client.js` loads browser components from `@deepseek-ai/dsh-client-ui-primitives/client` first and falls back to the package root when that subpath is absent or empty, covering both DSH 0.2.x and 0.3.x.
- `client.js` keeps `'remote.commands'` in `inject`: DSH 0.4.0-rc.2 still normalizes `.` to `:` (`remote:commands`) via Cordis P19 compatibility, preserving DSH 0.2.x / 0.3.x support; migrate to `'remote:commands'` when dropping 0.2.x / 0.3.x support (or targeting 0.5.x).
- DSH 0.4.0-rc.2 compatibility checks cover `commands.register`, `agents.list`, `hmr.reconcileProfile`, `connection.fetch.register`, `commandUi` (provided by `@deepseek-ai/dsh-client-commands`), `locale`, `connection/reset` (two-argument form), the `sidebar.panellist.actions` slot with `onDismiss`, and all six exports from `dsh-client-ui-primitives/client`.
- `probe()` is the only runtime probe; it returns `ok`, `absent`, or `unavailable`.
- `ready()` accepts `restart === 'always'` (Linux) or `restart === 'desktop'` (Windows).
- `spawnDesktopRestart()` accepts an optional `target` injection for tests only; production calls `detectDesktopHost()`.
- Every path passed to `restart-helper.ps1` is absolute; the log records only PIDs, paths, and timestamps.
- `ctx.inject(['connection'], ...)` registers four exact routes protected by DSH's Host/Origin checks and owner-only authentication:
  - `GET /api/dsh-restart/check` → `{ kind, text }`
  - `GET /api/dsh-restart/status` → `{ kind, text }`
  - `POST /api/dsh-restart/reload` → `{ kind, text }`
  - `POST /api/dsh-restart/restart` (optional JSON body `{ force?: boolean }`; non-boolean returns 400) → `{ kind, text }`
  All responses set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. When `connection` is absent, the plugin still loads and slash commands remain available.
  Forwarding of browser `fetch('/api/dsh-restart/*')` in Windows DSH Desktop (Electron) has not been verified yet.
