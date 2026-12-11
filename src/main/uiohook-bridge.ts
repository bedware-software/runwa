import { app, powerMonitor } from 'electron'
import { createRequire } from 'module'
import path from 'path'
import {
  StuckModifierTracker,
  withoutPhantom,
  type PhysicalModifiers
} from './uiohook-pure/stuck-modifiers'

/**
 * Thin wrapper around `uiohook-napi`: the keystroke stream hotstrings match
 * against, and synthetic keys (paste, backspaces, keystroke user commands).
 * Lazy-loaded so a missing native binary (install failure, unsupported
 * platform) only switches those features off.
 *
 * The whole module is optional — every function returns a boolean so the
 * caller can decide what to do when uiohook isn't available.
 */

// createRequire against the module url lets us synchronously require a CJS
// native addon from an ESM/ESM-ish build without the bundler (vite) flagging
// `eval('require')` usage.
const nodeRequire = createRequire(typeof __filename !== 'undefined' ? __filename : import.meta.url)

/**
 * Parsed Electron Accelerator. `key` is the uiohook hardware keycode for
 * the main (non-modifier) key. The boolean flags describe the modifiers
 * held with it.
 */
export interface KeyBinding {
  /** uiohook-napi keycode for the non-modifier key. */
  key: number
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
}

interface UiohookKeyboardEvent {
  keycode: number
  rawcode: number
  altKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

type UiohookEventName = 'keydown' | 'keyup'

interface UiohookModule {
  uIOhook: {
    on(event: UiohookEventName, listener: (e: UiohookKeyboardEvent) => void): void
    off(event: UiohookEventName, listener: (e: UiohookKeyboardEvent) => void): void
    start(): void
    stop(): void
    keyTap(key: number, modifiers?: number[]): void
    keyToggle(key: number, toggle: 'down' | 'up'): void
  }
  UiohookKey: Record<string, number>
}

let cachedModule: UiohookModule | null | undefined
let loadError: Error | null = null
let loadAttempted = false

function tryLoadUiohook(): UiohookModule | null {
  if (loadAttempted) return cachedModule ?? null
  loadAttempted = true
  try {
    // Dynamic require via a real CJS resolver so the module is truly optional
    // at runtime — if the user hasn't run `npm install` yet, or the prebuild
    // for their Electron ABI is missing, the rest of the app keeps working.
    cachedModule = nodeRequire('uiohook-napi') as UiohookModule
    // ASCII-only in log output so Windows consoles on non-UTF-8 codepages
    // (e.g. cp1251) don't mojibake the em dash.
    console.log('[uiohook-bridge] uiohook-napi loaded')
    return cachedModule
  } catch (err) {
    loadError = err as Error
    // "Cannot find module" means the package isn't in node_modules at all
    // — so the right fix is `npm install`, not `npm rebuild`. Distinguish
    // that from a runtime linker error (missing VC++ runtime, unsupported
    // glibc, etc.) which IS fixable with `npm rebuild` + a redistributable.
    const notInstalled =
      loadError.message.includes('Cannot find module') ||
      (loadError as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND'
    const hint = notInstalled
      ? 'Run `npm install` — the package is listed in package.json but not yet installed.'
      : 'Run `npm rebuild uiohook-napi`. On Windows you also need the VC++ 2015-2022 Redistributable (x64).'
    // Extra-loud so the message isn't buried under React DevTools / vite
    // noise.
    console.error(
      '\n[uiohook-bridge] ================================================================\n' +
        '[uiohook-bridge] uiohook-napi FAILED to load - hotstrings and keystroke commands are off.\n' +
        '[uiohook-bridge] Reason:',
      loadError.message,
      `\n[uiohook-bridge] Fix: ${hint}\n` +
        '[uiohook-bridge] ================================================================\n'
    )
    cachedModule = null
    return null
  }
}

/** Convenience: report whether uiohook is loaded without forcing a second
 *  require attempt. The first call triggers a require; subsequent calls
 *  just read the cached result. */
export function isUiohookAvailable(): boolean {
  return tryLoadUiohook() !== null
}

/** Map Electron Accelerator token → uiohook keycode key name. */
function keycodeFor(token: string, mod: UiohookModule): number | null {
  const K = mod.UiohookKey
  // Function keys F1..F24
  const fn = /^F(\d{1,2})$/.exec(token)
  if (fn) {
    const num = Number(fn[1])
    if (num >= 1 && num <= 24) return K[`F${num}`] ?? null
  }
  // Digits 0..9 live under numeric-string keys on uiohook-napi's enum
  // (e.g. UiohookKey[0] === 11 — there's no 'Digit0' alias).
  if (/^\d$/.test(token)) return K[token] ?? null
  // Single letter keys
  if (/^[A-Za-z]$/.test(token)) return K[token.toUpperCase()] ?? null
  // Named keys — normalize a handful of Electron synonyms to uiohook's names.
  const aliases: Record<string, string> = {
    Esc: 'Escape',
    Return: 'Enter',
    Del: 'Delete',
    Ins: 'Insert',
    PgUp: 'PageUp',
    PgDown: 'PageDown',
    Up: 'ArrowUp',
    Down: 'ArrowDown',
    Left: 'ArrowLeft',
    Right: 'ArrowRight',
    Plus: 'Equal',
    Minus: 'Minus',
    CapsLock: 'CapsLock',
    NumLock: 'NumLock',
    ScrollLock: 'ScrollLock',
    Pause: 'Pause',
    Space: 'Space',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Home: 'Home',
    End: 'End',
    PrintScreen: 'PrintScreen'
  }
  const name = aliases[token] ?? token
  return K[name] ?? null
}

/**
 * Parse an Electron Accelerator (e.g. "Ctrl+Alt+Pause", "F13") into a
 * KeyBinding matched against uiohook's event shape. Returns null when the
 * accelerator has no non-modifier key or references a key uiohook doesn't
 * know about.
 */
export function acceleratorToKeyBinding(accel: string): KeyBinding | null {
  const mod = tryLoadUiohook()
  if (!mod) return null

  const parts = accel.split('+').map((p) => p.trim()).filter(Boolean)
  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let keyToken: string | null = null

  for (const p of parts) {
    const lower = p.toLowerCase()
    if (lower === 'ctrl' || lower === 'control' || lower === 'cmdorctrl' || lower === 'commandorcontrol') {
      ctrl = true
      continue
    }
    if (lower === 'alt' || lower === 'option') {
      alt = true
      continue
    }
    if (lower === 'shift') {
      shift = true
      continue
    }
    if (lower === 'super' || lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'win') {
      meta = true
      continue
    }
    keyToken = p
  }

  if (!keyToken) return null
  const key = keycodeFor(keyToken, mod)
  if (key == null) return null
  return { key, ctrl, alt, shift, meta }
}

/**
 * Simulate Ctrl+V (or Cmd+V on macOS) into whichever window currently has
 * keyboard focus. Used by hotstrings to paste a replacement. No-op when uiohook-napi isn't loaded — the caller should
 * have already written to the clipboard, so the user can Ctrl+V manually
 * as a fallback.
 */
export function simulatePaste(): boolean {
  const mod = tryLoadUiohook()
  if (!mod) return false
  try {
    const ctrlKey =
      process.platform === 'darwin' ? mod.UiohookKey.Meta : mod.UiohookKey.Ctrl
    mod.uIOhook.keyTap(mod.UiohookKey.V, [ctrlKey])
    return true
  } catch (err) {
    console.warn('[uiohook-bridge] simulatePaste failed:', err)
    return false
  }
}

/**
 * Windows: the real modifier state from runwa-native, or null when the addon
 * is missing or predates `getPhysicalModifiers` (the check is then skipped).
 * Same addon path as `elevation.ts`; `require` caches the binary.
 */
let readPhysicalModifiers: (() => PhysicalModifiers | null) | null | undefined
function physicalModifiers(): PhysicalModifiers | null {
  if (readPhysicalModifiers === undefined) {
    readPhysicalModifiers = null
    if (process.platform === 'win32') {
      const nativePath = app.isPackaged
        ? path.join(process.resourcesPath, 'native')
        : path.join(app.getAppPath(), 'native')
      try {
        const mod = nodeRequire(nativePath) as {
          getPhysicalModifiers?: () => PhysicalModifiers | null
        }
        if (typeof mod.getPhysicalModifiers === 'function') {
          readPhysicalModifiers = mod.getPhysicalModifiers
        }
      } catch (err) {
        console.warn('[uiohook-bridge] runwa-native not loaded, no stuck-modifier check:', err)
      }
    }
  }
  try {
    return readPhysicalModifiers ? readPhysicalModifiers() : null
  } catch {
    return null
  }
}

/**
 * Single dispatcher singleton. Starting/stopping `uIOhook` is a process-wide
 * operation, so every subscriber shares one keydown listener.
 */
class UiohookBridge {
  private rawKeydownSubscribers: Array<(e: UiohookKeyboardEvent) => void> = []
  private started = false
  private onKeyDown: ((e: UiohookKeyboardEvent) => void) | null = null
  private sessionWatchInstalled = false
  private stuckTracker = new StuckModifierTracker()

  /**
   * Subscribe to every raw keydown event (no chord filtering). Used by the
   * hotstrings module — it needs a running keystroke stream to match trigger
   * prefixes as the user types. Returns an unsubscribe callback.
   *
   * Calls `ensureStarted` the first time a subscriber arrives and
   * `stopIfIdle` on the last unsubscribe, so uIOhook only runs while at
   * least one subscriber needs it.
   */
  subscribeKeystrokes(cb: (e: UiohookKeyboardEvent) => void): () => void {
    const mod = tryLoadUiohook()
    if (!mod) return () => {}
    this.rawKeydownSubscribers.push(cb)
    this.ensureStarted(mod)
    return () => {
      const i = this.rawKeydownSubscribers.indexOf(cb)
      if (i >= 0) this.rawKeydownSubscribers.splice(i, 1)
      this.stopIfIdle()
    }
  }

  /**
   * Simulate a short sequence of Backspace presses at the OS level. Used by
   * the hotstrings module to erase the trigger before pasting the
   * replacement. No-op when uiohook-napi isn't loaded.
   */
  simulateBackspaces(count: number): boolean {
    if (count <= 0) return true
    const mod = tryLoadUiohook()
    if (!mod) return false
    try {
      for (let i = 0; i < count; i++) {
        mod.uIOhook.keyTap(mod.UiohookKey.Backspace)
      }
      return true
    } catch (err) {
      console.warn('[uiohook-bridge] simulateBackspaces failed:', err)
      return false
    }
  }

  /**
   * Press a single chord (modifiers + one key) at the OS level, into whichever
   * window currently has focus, and hold it for `holdMs` before releasing.
   * Used only by keystroke user commands. Resolves false when uiohook-napi
   * isn't loaded or a key event fails.
   *
   * Why hold instead of `keyTap`: `keyTap` sends down and up back to back, so
   * the key is "down" for well under a millisecond. Apps that poll key state
   * rather than read key events miss that entirely — OBS checks its hotkeys
   * with GetAsyncKeyState every 25 ms, so a tapped F20 never starts a
   * recording, while a physical key (held 50-100 ms) does. Holding longer
   * than one poll interval makes the press visible to pollers too.
   *
   * Whatever got pressed is released in reverse order even if a later event
   * throws, so a failure can't leave Ctrl or Shift stuck down.
   *
   * Note the asymmetry with `subscribeKeystrokes`: sending doesn't need the
   * hook to be running, so this deliberately doesn't call `ensureStarted`.
   */
  async simulateChord(binding: KeyBinding, holdMs: number): Promise<boolean> {
    const mod = tryLoadUiohook()
    if (!mod) return false
    const K = mod.UiohookKey
    const keys: number[] = []
    if (binding.ctrl) keys.push(K.Ctrl)
    if (binding.alt) keys.push(K.Alt)
    if (binding.shift) keys.push(K.Shift)
    if (binding.meta) keys.push(K.Meta)
    keys.push(binding.key)

    const pressed: number[] = []
    let ok = true
    try {
      for (const key of keys) {
        mod.uIOhook.keyToggle(key, 'down')
        pressed.push(key)
      }
      await new Promise((resolve) => setTimeout(resolve, holdMs))
    } catch (err) {
      console.warn('[uiohook-bridge] simulateChord failed:', err)
      ok = false
    } finally {
      for (const key of pressed.reverse()) {
        try {
          mod.uIOhook.keyToggle(key, 'up')
        } catch (err) {
          console.warn('[uiohook-bridge] simulateChord release failed:', err)
          ok = false
        }
      }
    }
    return ok
  }

  private ensureStarted(mod: UiohookModule): void {
    if (this.started) return
    this.stuckTracker.reset()
    this.onKeyDown = (raw: UiohookKeyboardEvent): void => {
      const e = this.unstick(raw)
      // Snapshot the raw subscriber list so an in-handler unsubscribe
      // (e.g. hotstrings module ejecting itself on a disable) doesn't
      // mutate the array mid-iteration.
      for (const cb of this.rawKeydownSubscribers.slice()) {
        try {
          cb(e)
        } catch (err) {
          console.warn('[uiohook-bridge] raw keydown subscriber threw:', err)
        }
      }
    }
    try {
      mod.uIOhook.on('keydown', this.onKeyDown)
      mod.uIOhook.start()
      this.started = true
      this.watchSessionChanges()
    } catch (err) {
      console.warn('[uiohook-bridge] failed to start uIOhook:', err)
      // Tear down whatever did attach so we don't leak a half-started state.
      try {
        if (this.onKeyDown) mod.uIOhook.off('keydown', this.onKeyDown)
      } catch {
        /* ignore */
      }
      this.onKeyDown = null
    }
  }

  /**
   * Windows: re-read the modifier state after the session comes back.
   *
   * libuiohook keeps its own modifier mask and changes it only on the key
   * events its hook sees. Keys pressed while Windows switches to the secure
   * desktop lose their release: after Win+L the Win key-up happens on the
   * lock screen, after Ctrl+Alt+Del the Ctrl and Alt key-ups do. The mask
   * then says the key is still held, so every later keystroke arrives with
   * `metaKey` (or `ctrlKey` / `altKey`) set: hotstrings treat each one as a
   * shortcut and never match.
   * libuiohook re-reads the real state (GetAsyncKeyState) only when it starts,
   * or when UIPI blocks it from the foreground window, which never happens
   * while Runwa runs elevated. So the hook is restarted on unlock and on
   * resume; `unstick` covers the rest (Ctrl+Alt+Del then Cancel fires
   * neither). macOS reads the flags from each event and needs none of this.
   */
  private watchSessionChanges(): void {
    if (process.platform !== 'win32' || this.sessionWatchInstalled) return
    this.sessionWatchInstalled = true
    const install = (): void => {
      powerMonitor.on('unlock-screen', () => this.restartHook('unlock-screen'))
      powerMonitor.on('resume', () => this.restartHook('resume'))
    }
    if (app.isReady()) install()
    else void app.whenReady().then(install)
  }

  /**
   * Windows: catch a modifier libuiohook still thinks is held when no
   * unlock or resume comes to restart the hook - Ctrl+Alt+Del then Cancel,
   * or any other key-up lost on the secure desktop. Only events that carry a
   * modifier are checked. On the second mismatch in a row the event goes on
   * with the stuck flags cleared and the hook restarts, so the mask is right
   * again from the next keystroke. See `uiohook-pure/stuck-modifiers.ts`.
   */
  private unstick(e: UiohookKeyboardEvent): UiohookKeyboardEvent {
    if (process.platform !== 'win32') return e
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      this.stuckTracker.reset()
      return e
    }
    const real = physicalModifiers()
    if (!real) return e
    const verdict = this.stuckTracker.check(e, real)
    if (verdict.kind !== 'stuck') return e
    // Not from inside the hook's own callback: restart on the next tick.
    setTimeout(() => this.restartHook('stuck modifier'), 0)
    return withoutPhantom(e, verdict.phantom)
  }

  /** Stop and start uIOhook so libuiohook re-reads the modifier state. */
  private restartHook(reason: string): void {
    if (!this.started) return
    const mod = tryLoadUiohook()
    if (!mod) return
    this.stop()
    this.ensureStarted(mod)
    console.log(`[uiohook-bridge] hook restarted after ${reason} - modifier state re-read`)
  }

  private stop(): void {
    if (!this.started) return
    const mod = tryLoadUiohook()
    if (!mod) return
    try {
      if (this.onKeyDown) mod.uIOhook.off('keydown', this.onKeyDown)
      mod.uIOhook.stop()
    } catch (err) {
      console.warn('[uiohook-bridge] stop failed:', err)
    }
    this.onKeyDown = null
    this.started = false
  }

  /** Tear uIOhook down once no keystroke subscriber is left. */
  private stopIfIdle(): void {
    if (this.rawKeydownSubscribers.length === 0) {
      this.stop()
    }
  }

  dispose(): void {
    this.rawKeydownSubscribers = []
    this.stop()
  }
}

export const uiohookBridge = new UiohookBridge()
