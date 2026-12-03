import { app, powerMonitor } from 'electron'
import { createRequire } from 'module'

/**
 * Thin wrapper around `uiohook-napi` that gives the hotkey manager keyup
 * events for push-to-talk bindings. Lazy-loaded so a missing native binary
 * (install failure, unsupported platform) degrades gracefully to press-only
 * via Electron's globalShortcut.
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
 * the main (non-modifier) key. The boolean flags describe required
 * modifier state. Modifier-only chords (no main key) are no longer
 * accepted — see the comment in `acceleratorToKeyBinding`.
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
  }
  UiohookKey: Record<string, number>
}

let cachedModule: UiohookModule | null | undefined
let loadError: Error | null = null
let loadAttempted = false

/** Reason the bridge couldn't register a hold-to-talk binding. Used by the
 *  hotkey manager to decide whether to log a separate user-visible message
 *  ("native hook missing") vs. a parser-level warning ("bad chord"). */
export type UiohookUnavailableReason = 'not-installed' | 'parse-failed'

/** Error message from the last failed require(). Empty string if uiohook
 *  loaded successfully or no load has been attempted yet. */
export function getLoadErrorMessage(): string {
  return loadError?.message ?? ''
}

function tryLoadUiohook(): UiohookModule | null {
  if (loadAttempted) return cachedModule ?? null
  loadAttempted = true
  try {
    // Dynamic require via a real CJS resolver so the module is truly optional
    // at runtime — if the user hasn't run `npm install` yet, or the prebuild
    // for their Electron ABI is missing, the rest of the app keeps working.
    cachedModule = nodeRequire('uiohook-napi') as UiohookModule
    // Loud, one-line confirmation so the user can tell from the log
    // whether hold-to-talk is actually wired up.
    // ASCII-only in log output so Windows consoles on non-UTF-8 codepages
    // (e.g. cp1251) don't mojibake the em dash.
    console.log('[uiohook-bridge] uiohook-napi loaded - push-to-talk enabled')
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
        '[uiohook-bridge] uiohook-napi FAILED to load — push-to-talk will fall back to toggle.\n' +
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

  if (!keyToken) {
    // Modifier-only chords (no non-modifier key) used to be accepted
    // for WhisperFlow-style push-to-talk. Removed: any synthetic
    // chord with the same modifier prefix would trigger them in the
    // microsecond window before the trailing keypress, which broke
    // the keyboard-remap launcher chords (Space+W → Ctrl+Alt+Cmd+W
    // would brush a `Ctrl+Alt` push-to-talk binding mid-emission).
    return null
  }
  const key = keycodeFor(keyToken, mod)
  if (key == null) return null
  return { key, ctrl, alt, shift, meta }
}

/**
 * Simulate Ctrl+V (or Cmd+V on macOS) into whichever window currently has
 * keyboard focus. Used for auto-paste after a transcription lands on the
 * clipboard. No-op when uiohook-napi isn't loaded — the caller should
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
 * Single dispatcher singleton. Starting/stopping `uIOhook` is a process-wide
 * operation, so multiple bindings share one listener pair that dispatches
 * by matching each event against every registered binding.
 */
interface BindingEntry {
  binding: KeyBinding
  onPress: () => void
  onRelease: () => void
  /** True while the chord is currently held. Used as edge-trigger memory
   *  to fire press/release exactly once per hold cycle. */
  pressed: boolean
  /** Whether the binding's main key is currently held. Updated on every
   *  keydown/keyup of the binding's keycode so we can recompute the
   *  chord state on modifier-only events too (e.g. chord broken by an
   *  early Ctrl-up while the user is still holding the main key). */
  mainKeyDown: boolean
}

class UiohookBridge {
  private bindings: BindingEntry[] = []
  private rawKeydownSubscribers: Array<(e: UiohookKeyboardEvent) => void> = []
  private started = false
  private onKeyDown: ((e: UiohookKeyboardEvent) => void) | null = null
  private onKeyUp: ((e: UiohookKeyboardEvent) => void) | null = null
  private sessionWatchInstalled = false

  registerHoldToTalk(
    binding: KeyBinding,
    onPress: () => void,
    onRelease: () => void
  ): boolean {
    const mod = tryLoadUiohook()
    if (!mod) return false

    this.bindings.push({
      binding,
      onPress,
      onRelease,
      pressed: false,
      mainKeyDown: false
    })
    this.ensureStarted(mod)
    return true
  }

  unregisterHoldToTalk(
    binding: KeyBinding,
    onPress: () => void,
    onRelease: () => void
  ): void {
    const idx = this.bindings.findIndex(
      (b) =>
        b.binding === binding && b.onPress === onPress && b.onRelease === onRelease
    )
    if (idx >= 0) {
      const entry = this.bindings[idx]
      // If the key was still held when the binding was torn down, fire the
      // release handler so downstream state (active recordings) isn't left
      // dangling.
      if (entry.pressed) {
        try {
          entry.onRelease()
        } catch {
          /* ignore */
        }
      }
      this.bindings.splice(idx, 1)
    }
    this.stopIfIdle()
  }

  /**
   * Subscribe to every raw keydown event (no chord filtering). Used by the
   * hotstrings module — it needs a running keystroke stream to match trigger
   * prefixes as the user types. Returns an unsubscribe callback.
   *
   * Calls `ensureStarted` the first time a subscriber arrives and
   * `stopIfIdle` on the last unsubscribe, so uIOhook only runs while at
   * least one consumer (binding OR raw subscriber) needs it.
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
   * Tap a single chord (modifiers + one key) at the OS level, into whichever
   * window currently has focus. Used by keystroke user commands. No-op when
   * uiohook-napi isn't loaded.
   *
   * Note the asymmetry with `subscribeKeystrokes`: sending doesn't need the
   * hook to be running, so this deliberately doesn't call `ensureStarted`.
   */
  simulateChord(binding: KeyBinding): boolean {
    const mod = tryLoadUiohook()
    if (!mod) return false
    const K = mod.UiohookKey
    const modifiers: number[] = []
    if (binding.ctrl) modifiers.push(K.Ctrl)
    if (binding.alt) modifiers.push(K.Alt)
    if (binding.shift) modifiers.push(K.Shift)
    if (binding.meta) modifiers.push(K.Meta)
    try {
      mod.uIOhook.keyTap(binding.key, modifiers)
      return true
    } catch (err) {
      console.warn('[uiohook-bridge] simulateChord failed:', err)
      return false
    }
  }

  private ensureStarted(mod: UiohookModule): void {
    if (this.started) return
    this.onKeyDown = (e: UiohookKeyboardEvent): void => {
      for (const entry of this.bindings) {
        this.updateMainKey(entry, e, true)
        this.recomputeChord(entry, e)
      }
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
    this.onKeyUp = (e: UiohookKeyboardEvent): void => {
      for (const entry of this.bindings) {
        this.updateMainKey(entry, e, false)
        this.recomputeChord(entry, e)
      }
    }
    try {
      mod.uIOhook.on('keydown', this.onKeyDown)
      mod.uIOhook.on('keyup', this.onKeyUp)
      mod.uIOhook.start()
      this.started = true
      this.watchSessionChanges()
    } catch (err) {
      console.warn('[uiohook-bridge] failed to start uIOhook:', err)
      // Tear down whatever did attach so we don't leak a half-started state.
      try {
        if (this.onKeyDown) mod.uIOhook.off('keydown', this.onKeyDown)
        if (this.onKeyUp) mod.uIOhook.off('keyup', this.onKeyUp)
      } catch {
        /* ignore */
      }
      this.onKeyDown = null
      this.onKeyUp = null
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
   * shortcut and never match, and chord bindings stop matching too.
   * libuiohook re-reads the real state (GetAsyncKeyState) only when it starts,
   * or when UIPI blocks it from the foreground window, which never happens
   * while Runwa runs elevated. So the hook is restarted on unlock and on
   * resume. macOS reads the flags from each event and needs none of this.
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

  /** Stop and start uIOhook so libuiohook re-reads the modifier state. A
   *  chord held across a lock can't still be held, so it is released first. */
  private restartHook(reason: string): void {
    if (!this.started) return
    const mod = tryLoadUiohook()
    if (!mod) return
    for (const entry of this.bindings) {
      entry.mainKeyDown = false
      if (entry.pressed) {
        entry.pressed = false
        try {
          entry.onRelease()
        } catch (err) {
          console.warn('[uiohook-bridge] onRelease threw:', err)
        }
      }
    }
    this.stop()
    this.ensureStarted(mod)
    console.log(`[uiohook-bridge] hook restarted after ${reason} - modifier state re-read`)
  }

  /** Keep `mainKeyDown` in sync with physical state. */
  private updateMainKey(
    entry: BindingEntry,
    e: UiohookKeyboardEvent,
    isDown: boolean
  ): void {
    if (e.keycode === entry.binding.key) {
      entry.mainKeyDown = isDown
    }
  }

  /**
   * Recompute whether the chord is currently "in effect" based on the
   * event's modifier snapshot plus our tracked main-key state. Fire
   * onPress / onRelease on transitions only.
   *
   * `inChord` = modifiers match exactly AND the binding's main key is
   * held. Strict modifier match: if the user binds Ctrl+F13, a stray
   * Shift press breaks the chord. Keeps the hotkey feel predictable
   * and avoids accidental triggers.
   */
  private recomputeChord(entry: BindingEntry, e: UiohookKeyboardEvent): void {
    const b = entry.binding
    const modsOk =
      b.ctrl === e.ctrlKey &&
      b.alt === e.altKey &&
      b.shift === e.shiftKey &&
      b.meta === e.metaKey
    const inChord = modsOk && entry.mainKeyDown
    if (inChord && !entry.pressed) {
      entry.pressed = true
      try {
        entry.onPress()
      } catch (err) {
        console.warn('[uiohook-bridge] onPress threw:', err)
      }
    } else if (!inChord && entry.pressed) {
      entry.pressed = false
      try {
        entry.onRelease()
      } catch (err) {
        console.warn('[uiohook-bridge] onRelease threw:', err)
      }
    }
  }

  private stop(): void {
    if (!this.started) return
    const mod = tryLoadUiohook()
    if (!mod) return
    try {
      if (this.onKeyDown) mod.uIOhook.off('keydown', this.onKeyDown)
      if (this.onKeyUp) mod.uIOhook.off('keyup', this.onKeyUp)
      mod.uIOhook.stop()
    } catch (err) {
      console.warn('[uiohook-bridge] stop failed:', err)
    }
    this.onKeyDown = null
    this.onKeyUp = null
    this.started = false
  }

  /** Tear uIOhook down once nothing needs it anymore — no bindings AND no
   *  raw keystroke subscribers. Called from every unregister path. */
  private stopIfIdle(): void {
    if (this.bindings.length === 0 && this.rawKeydownSubscribers.length === 0) {
      this.stop()
    }
  }

  dispose(): void {
    this.bindings = []
    this.rawKeydownSubscribers = []
    this.stop()
  }
}

export const uiohookBridge = new UiohookBridge()
