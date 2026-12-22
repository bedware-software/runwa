import { app } from 'electron'
import { spawn, spawnSync } from 'child_process'
import { isRunwaElevated, launchElevated } from './elevation'
import {
  FROM_TASK_ARG,
  STARTUP_TASK_NAME,
  computeDesiredState,
  decideLaunch,
  parseTaskXml,
  taskCarriesMarker,
  taskMatches,
  type StartupSettings,
  type TaskInfo,
  type TaskSpec
} from './startup-plan'

export type { StartupSettings } from './startup-plan'

/**
 * "Start at login" + "Run as administrator" toggles in the General
 * settings panel. Both only take effect for packaged installs — in dev
 * we'd be registering `node_modules/electron/dist/electron.exe` with the
 * OS, which would also affect every other Electron-based tool on the
 * machine. The settings UI disables both toggles when `app.isPackaged`
 * is false; this module double-checks the same flag before applying so
 * a hand-edited settings.json can't leak dev paths into the registry.
 *
 * The decisions — which mechanism for which pair of toggles, whether a
 * launch goes through the elevated task — live in `startup-plan.ts`;
 * this module talks to the OS.
 */

const RUN_AS_ADMIN_REG_PATH =
  'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers'

/**
 * Toggle OS login-item registration. Electron handles the platform
 * split internally: Windows writes `HKCU\...\Run`, macOS writes a
 * LoginItem entry. Linux is a no-op (Electron doesn't ship a generic
 * Linux autostart writer).
 */
function applyRunKey(enabled: boolean): void {
  try {
    // runwa comes up tray-only on its own, so no "start hidden" flag is
    // needed (Electron 44 dropped macOS's `openAsHidden`, which only worked
    // up to macOS 12).
    app.setLoginItemSettings({ openAtLogin: enabled })
  } catch (err) {
    console.warn('[startup] setLoginItemSettings failed:', err)
  }
}

/**
 * Remove the Windows AppCompat `~ RUNASADMIN` flag that older builds put
 * on our executable's path (HKCU, no elevation needed). With it, Windows
 * raises UAC on every manual launch before runwa can go through the
 * elevated task instead. No-op off Windows.
 */
function clearRunAsAdminFlag(): void {
  if (process.platform !== 'win32') return
  try {
    const result = spawnSync(
      'reg.exe',
      ['delete', RUN_AS_ADMIN_REG_PATH, '/v', process.execPath, '/f'],
      { windowsHide: true, timeout: 5000 }
    )
    if (result.error) {
      console.warn('[startup] reg.exe spawn failed:', result.error.message)
      return
    }
    // `reg delete` exits 1 when the value is already absent — the state
    // we want, and the usual case.
    if (result.status === 0) {
      console.log('[startup] removed the RUNASADMIN flag from Runwa.exe')
    } else if (result.status !== 1) {
      console.warn(
        `[startup] reg.exe exited ${result.status}: ${result.stderr.toString().trim()}`
      )
    }
  } catch (err) {
    console.warn('[startup] clearRunAsAdminFlag threw:', err)
  }
}

/**
 * The registered `Runwa-Startup` task, or null when there is none. Reading
 * it needs no elevation: the task's owner can query it.
 */
function queryScheduledTask(): TaskInfo | null {
  if (process.platform !== 'win32') return null
  try {
    const result = spawnSync(
      'schtasks.exe',
      ['/Query', '/TN', STARTUP_TASK_NAME, '/XML'],
      { windowsHide: true, timeout: 5000 }
    )
    if (result.status !== 0) return null
    return parseTaskXml(result.stdout.toString('utf8'))
  } catch {
    return null
  }
}

/** Start the elevated task. True when the Task Scheduler took the request. */
function runScheduledTask(): boolean {
  try {
    const result = spawnSync('schtasks.exe', ['/Run', '/TN', STARTUP_TASK_NAME], {
      windowsHide: true,
      timeout: 5000
    })
    if (result.status === 0) return true
    console.warn(
      `[startup] schtasks /run exited ${result.status ?? result.error?.message}: ` +
        `${result.stderr?.toString().trim() ?? ''}`
    )
    return false
  } catch (err) {
    console.warn('[startup] schtasks /run threw:', err)
    return false
  }
}

/**
 * Called first thing on launch, before the single-instance lock: should
 * this process hand over to an elevated runwa and exit?
 *
 * Without the full token while "Run as administrator" is on, runwa starts
 * the `Runwa-Startup` task — elevated, no UAC prompt — and returns true;
 * the caller exits before raising any window, hook or tray icon. The task
 * instance then takes the single-instance lock itself, or, when a runwa is
 * already running, hands over to it elevated to elevated, which UIPI lets
 * through.
 *
 * No usable task (none, or registered by an older build) or `schtasks
 * /run` failed: the old way, a `runas` relaunch with one UAC prompt, so the
 * rights aren't lost silently. If the user declines, returns false and
 * runwa starts without them.
 *
 * Command-line arguments: runwa takes none of its own and has no deep
 * links, so the task route passes nothing (it can't). The `runas` route
 * passes the original arguments on anyway.
 */
export function relaunchElevatedIfNeeded(runAsAdmin: boolean): boolean {
  const argv = process.argv.slice(1)
  const decision = decideLaunch(
    {
      platform: process.platform,
      packaged: app.isPackaged,
      elevated: process.platform === 'win32' && isRunwaElevated(),
      runAsAdmin,
      fromTask: argv.includes(FROM_TASK_ARG)
    },
    () => taskCarriesMarker(queryScheduledTask())
  )
  if (decision === 'continue') {
    if (runAsAdmin && process.platform === 'win32' && app.isPackaged && !isRunwaElevated()) {
      console.warn(
        '[startup] "Run as administrator" is on, but this launch came through the task ' +
          'without the full token: the account is not an administrator'
      )
    }
    return false
  }
  if (decision === 'run-task') {
    if (runScheduledTask()) {
      console.log(`[startup] started ${STARTUP_TASK_NAME} to run elevated; exiting`)
      return true
    }
    console.warn('[startup] the task did not start; falling back to a UAC relaunch')
  } else {
    console.log(`[startup] no usable ${STARTUP_TASK_NAME} task; relaunching through UAC`)
  }
  const args = argv
    .filter((a) => a !== FROM_TASK_ARG)
    .map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ')
  if (launchElevated(process.execPath, args || undefined)) return true
  console.warn('[startup] UAC relaunch declined or failed; running without full rights')
  return false
}

/** Wrap a value as a single-quoted PowerShell string literal, doubling
 *  any embedded single quotes (e.g. a path under `C:\Users\O'Brien`). */
function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** The `DOMAIN\User` (or `MACHINE\User`) of the current interactive
 *  account, used for both the logon trigger and the task principal. */
function currentAccount(): string {
  const domain = process.env.USERDOMAIN || process.env.COMPUTERNAME || ''
  return `${domain}\\${process.env.USERNAME ?? ''}`
}

/**
 * Run a PowerShell snippet elevated. We base64-encode the inner script
 * (`-EncodedCommand`) so it survives the two process hops — Node →
 * launcher PowerShell → elevated PowerShell — without any quoting hazard
 * from paths with spaces. The launcher shell uses
 * `Start-Process -Verb RunAs`, which raises exactly one UAC prompt (or
 * none, if runwa is already elevated). Resolves with the elevated
 * process's exit code; never rejects.
 */
function runElevatedPowerShell(innerScript: string): Promise<number> {
  const encoded = Buffer.from(innerScript, 'utf16le').toString('base64')
  const launcher = `$p = Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand','${encoded}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`
  return new Promise((resolve) => {
    try {
      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          launcher
        ],
        { windowsHide: true }
      )
      child.on('error', (err) => {
        console.warn('[startup] elevated powershell spawn failed:', err.message)
        resolve(-1)
      })
      child.on('exit', (code) => resolve(code ?? -1))
    } catch (err) {
      console.warn('[startup] runElevatedPowerShell threw:', err)
      resolve(-1)
    }
  })
}

/**
 * Register (or overwrite) the elevated task. Needs one UAC OK, or none
 * when runwa is already elevated.
 *
 * Built with the `New-ScheduledTask*` cmdlets rather than raw task XML —
 * the cmdlets construct valid CIM objects, sidestepping the strict
 * element-ordering and schema-version rules that make hand-written task
 * XML brittle. The principal is the current interactive user, run with
 * the *highest available* token (elevated for admin accounts) in the
 * user's desktop session; `Interactive` logon type means no stored
 * password is needed. That user can start the task on demand, which is
 * how manual launches get elevated without a prompt. The logon trigger is
 * there only for "Start at login".
 */
async function registerScheduledTask(spec: TaskSpec): Promise<void> {
  const exe = psLiteral(process.execPath)
  const account = psLiteral(currentAccount())
  const trigger = spec.logonTrigger
    ? `$trigger = New-ScheduledTaskTrigger -AtLogOn -User ${account}\n`
    : ''
  const triggerArg = spec.logonTrigger ? ' -Trigger $trigger' : ''
  const inner = `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${exe} -Argument '${FROM_TASK_ARG}'
${trigger}$principal = New-ScheduledTaskPrincipal -UserId ${account} -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances Parallel
Register-ScheduledTask -TaskName '${STARTUP_TASK_NAME}' -Action $action${triggerArg} -Principal $principal -Settings $settings -Force | Out-Null`
  const code = await runElevatedPowerShell(inner)
  if (code !== 0) {
    console.warn(
      `[startup] scheduled-task registration exited ${code} (user may have declined UAC)`
    )
  } else {
    console.log(
      `[startup] registered ${STARTUP_TASK_NAME} (logon trigger: ${spec.logonTrigger})`
    )
  }
}

/** Remove the elevated task. Needs one UAC OK, or none when elevated. */
async function removeScheduledTask(): Promise<void> {
  const inner = `$ErrorActionPreference = 'SilentlyContinue'
Unregister-ScheduledTask -TaskName '${STARTUP_TASK_NAME}' -Confirm:$false`
  const code = await runElevatedPowerShell(inner)
  if (code !== 0) {
    console.warn(`[startup] scheduled-task removal exited ${code}`)
  }
}

/** Bring the task in line with `desired`, when it differs. */
async function reconcileScheduledTask(desired: TaskSpec | null): Promise<void> {
  if (process.platform !== 'win32') return
  const task = queryScheduledTask()
  if (taskMatches(task, desired, process.execPath)) return
  if (desired) {
    await registerScheduledTask(desired)
  } else {
    await removeScheduledTask()
  }
}

/** Tracks the last applied startup state so unrelated settings changes
 *  (theme, hotkeys, …) don't re-run the schtasks reconcile. */
let lastApplied: StartupSettings | null = null

/**
 * Reconcile run once on launch. Applies the HKCU-scoped mechanisms (Run
 * key, removing the RUNASADMIN flag) — no elevation, no prompt. The
 * elevated task is brought in line only when runwa already runs
 * elevated, so that needs no prompt either: that is how a task from an
 * older build (logon trigger only, no marker argument, IgnoreNew) gets
 * replaced, and how "Run as administrator" without "Start at login" gets
 * its task after the first UAC launch. Without the full token the task is
 * left alone: re-creating it would prompt on every launch.
 */
export function reconcileStartupOnLaunch(settings: StartupSettings): void {
  if (!app.isPackaged) return
  const desired = computeDesiredState(settings)
  applyRunKey(desired.runKey)
  clearRunAsAdminFlag()
  lastApplied = { ...settings }
  if (process.platform === 'win32' && isRunwaElevated()) {
    void reconcileScheduledTask(desired.scheduledTask)
  }
}

/**
 * Full reconcile in response to a user-initiated settings change. Does
 * the same HKCU writes as the launch path, then brings the elevated task
 * into line — which may raise a single UAC prompt when runwa isn't
 * elevated (expected: the user just flipped a toggle). Idempotent: bails
 * when neither startup toggle changed, and only touches the task when it
 * actually differs from desired, so flipping the theme never spawns a
 * prompt.
 */
export async function applyStartupChange(
  settings: StartupSettings
): Promise<void> {
  if (!app.isPackaged) return
  if (
    lastApplied &&
    lastApplied.startAtLogin === settings.startAtLogin &&
    lastApplied.runAsAdmin === settings.runAsAdmin
  ) {
    return
  }
  lastApplied = { ...settings }

  const desired = computeDesiredState(settings)
  applyRunKey(desired.runKey)
  clearRunAsAdminFlag()
  await reconcileScheduledTask(desired.scheduledTask)
}
