import { execFile } from 'child_process'
import path from 'path'
import { notifications } from '../notifications/service'
import { getSecureInputHolder, setSecureInputCallback } from './native'

/**
 * macOS secure event input, said out loud.
 *
 * While any app holds secure input, macOS keeps every key press from event
 * taps: the CapsLock layer, desktop switching and every other remap rule go
 * dead, and from the outside Runwa simply looks broken. Password fields turn
 * it on for a moment, which is fine; the trouble is when it stays on. macOS
 * counts enables system-wide and names only the app that enabled it last, so
 * the named app is a lead, not proof — locking and unlocking the screen is
 * the reset that works. The hook reports each flip; a note appears once it
 * has lasted past a password-field moment, and goes when it clears.
 */

const SOURCE = 'keyboard-remap-secure-input'
/** Longer than typing a password; shorter than "the keys are broken". */
const SHOW_AFTER_MS = 4000
const HOLDER_UNKNOWN = 0xffffffff

/** "Telegram" from "/Applications/Telegram.app/Contents/MacOS/Telegram". */
export function appNameFromPath(executable: string): string {
  const bundle = /([^/]+)\.app\//.exec(executable)
  return bundle ? bundle[1] : path.basename(executable.trim())
}

function holderName(pid: number): Promise<string> {
  if (pid === HOLDER_UNKNOWN || pid <= 0) return Promise.resolve('an app')
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'comm=', '-p', String(pid)], (err, stdout) => {
      const exe = stdout?.trim()
      resolve(err || !exe ? `pid ${pid}` : appNameFromPath(exe))
    })
  })
}

let pending: NodeJS.Timeout | null = null
let shown = false
let generation = 0

function onChange(pid: number): void {
  const gen = ++generation
  if (pending) {
    clearTimeout(pending)
    pending = null
  }
  if (pid === 0) {
    console.log('[keyboard-remap] secure input off')
    if (shown) notifications.hide(SOURCE)
    shown = false
    return
  }
  void holderName(pid).then((name) => {
    if (gen !== generation) return
    console.warn(
      `[keyboard-remap] secure input on, last turned on by ${name} (pid ${pid}) — macOS keeps key presses from Runwa until it is off`
    )
    pending = setTimeout(() => {
      pending = null
      if (gen !== generation) return
      shown = true
      notifications.show({
        source: SOURCE,
        tone: 'error',
        title: 'Runwa keys are paused',
        message: `macOS secure input is on (last turned on by ${name}). Lock and unlock the screen, or quit ${name}.`
      })
    }, SHOW_AFTER_MS)
  })
}

/** macOS only. Subscribes once; reports a holder already there at start. */
export function watchSecureInput(): void {
  if (process.platform !== 'darwin') return
  try {
    if (!setSecureInputCallback(onChange)) return
    const pid = getSecureInputHolder()
    if (pid !== 0) onChange(pid)
  } catch (err) {
    console.warn('[keyboard-remap] secure input watch failed:', err)
  }
}
