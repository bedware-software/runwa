/**
 * Pure decisions behind "Start at login" / "Run as administrator" on
 * Windows — no Electron, no child processes, so the tests can import it.
 * `startup-integration.ts` applies what these functions decide.
 *
 * The one Windows mechanism that starts runwa elevated *without* a UAC
 * prompt is a scheduled task with "highest privileges": its owner can
 * start it on demand (`schtasks /run`) and Windows hands it the full
 * token. So with "Run as administrator" on, the `Runwa-Startup` task
 * always exists, and every launch goes through it:
 *
 *  - at logon, through the task's logon trigger — present only while
 *    "Start at login" is on as well;
 *  - by hand (Start menu, Explorer, prod-iter from a normal shell): runwa
 *    comes up without the full token, sees the task, starts it and exits
 *    before it raises any window, hook or tray icon.
 *
 * The AppCompat `~ RUNASADMIN` flag that the older builds put on
 * Runwa.exe is never wanted now: it makes every manual launch ask UAC
 * before runwa gets the chance to go through the task. It is removed
 * wherever it is found.
 */

/** Name of the scheduled task that starts runwa elevated. */
export const STARTUP_TASK_NAME = 'Runwa-Startup'

/**
 * Argument the task passes to Runwa.exe. Marks a launch that came through
 * the task, so it never relaunches itself: on an account that is not an
 * administrator the task's "highest available" token is a plain one, and
 * without the marker runwa would start the task again and again.
 *
 * Its presence in the task's action also tells a launch that the task was
 * registered by a build that knows this: a task from an older build runs
 * runwa without it, and a launch falls back to UAC until an elevated
 * runwa re-registers the task.
 */
export const FROM_TASK_ARG = '--runwa-from-startup-task'

export interface StartupSettings {
  startAtLogin: boolean
  runAsAdmin: boolean
}

/** What the `Runwa-Startup` task should look like, or `null` for "none". */
export interface TaskSpec {
  /** Start runwa when the user signs in. */
  logonTrigger: boolean
}

export interface DesiredState {
  /** HKCU\...\Run entry (macOS: LoginItem) — non-elevated autostart. */
  runKey: boolean
  /** The elevated `Runwa-Startup` task. */
  scheduledTask: TaskSpec | null
}

/**
 * Map the two user-facing toggles onto the OS mechanisms.
 *
 *   startAtLogin · runAsAdmin → mechanism(s)
 *   ─────────────────────────────────────────────────────────────
 *   off · off  →  (nothing)
 *   on  · off  →  Run key
 *   off · on   →  task without a trigger (manual launches start it)
 *   on  · on   →  task with a logon trigger, and NOT the Run key (a Run
 *                 entry starts runwa without the full token, which would
 *                 only bounce through the task anyway)
 *
 * The `~ RUNASADMIN` flag is not in the matrix: it is always off.
 */
export function computeDesiredState(s: StartupSettings): DesiredState {
  return {
    runKey: s.startAtLogin && !s.runAsAdmin,
    scheduledTask: s.runAsAdmin ? { logonTrigger: s.startAtLogin } : null
  }
}

/** The parts of a registered task that runwa cares about. */
export interface TaskInfo {
  command: string
  arguments: string
  logonTrigger: boolean
  multipleInstances: string
}

function xmlText(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))
  return m ? decodeXml(m[1].trim()) : ''
}

function decodeXml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Read `schtasks /Query /TN <task> /XML` output. `null` when it isn't a task. */
export function parseTaskXml(xml: string): TaskInfo | null {
  if (!/<Task[\s>]/.test(xml)) return null
  return {
    command: xmlText(xml, 'Command'),
    arguments: xmlText(xml, 'Arguments'),
    logonTrigger: /<LogonTrigger[\s>]/.test(xml),
    multipleInstances: xmlText(xml, 'MultipleInstancesPolicy')
  }
}

/** Was the task registered by a build that passes the marker argument? */
export function taskCarriesMarker(task: TaskInfo | null): boolean {
  return !!task && task.arguments.split(/\s+/).includes(FROM_TASK_ARG)
}

/**
 * Does the registered task match what we want? A mismatch means
 * re-registering (or removing) it, which needs the full token.
 *
 * `exe` is compared case-insensitively. `schtasks` prints in the console's
 * code page, so a path with letters outside it can come back mangled; then
 * the path isn't compared at all rather than re-registering on every
 * launch.
 */
export function taskMatches(
  task: TaskInfo | null,
  desired: TaskSpec | null,
  exe: string
): boolean {
  if (!desired) return task === null
  if (!task) return false
  const commandComparable = !/[?�]/.test(task.command)
  return (
    (!commandComparable || task.command.toLowerCase() === exe.toLowerCase()) &&
    taskCarriesMarker(task) &&
    task.logonTrigger === desired.logonTrigger &&
    // Parallel: runwa started at logon is the task's running instance, and
    // with IgnoreNew a manual `schtasks /run` would do nothing at all. The
    // instance it starts finds the single-instance lock and hands over to
    // the running runwa, elevated to elevated, so the handoff isn't dropped.
    task.multipleInstances === 'Parallel'
  )
}

export interface LaunchContext {
  platform: string
  packaged: boolean
  elevated: boolean
  runAsAdmin: boolean
  /** argv carries FROM_TASK_ARG. */
  fromTask: boolean
}

/**
 * What a starting runwa does before anything else:
 *
 *  - `continue` — start normally;
 *  - `run-task` — start the elevated task and exit; if that fails, fall
 *    back to `runas`;
 *  - `runas` — relaunch through the shell's `runas` verb (one UAC prompt)
 *    and exit. If the user declines, start normally: runwa without the
 *    full token is still better than no runwa.
 *
 * `taskUsable` is asked only when it matters: it costs a `schtasks` call.
 */
export function decideLaunch(
  ctx: LaunchContext,
  taskUsable: () => boolean
): 'continue' | 'run-task' | 'runas' {
  if (ctx.platform !== 'win32' || !ctx.packaged) return 'continue'
  if (!ctx.runAsAdmin || ctx.elevated) return 'continue'
  // Came through the task and still has no full token: the account isn't
  // an administrator. Nothing will elevate it without credentials, and
  // going round again would loop.
  if (ctx.fromTask) return 'continue'
  return taskUsable() ? 'run-task' : 'runas'
}
