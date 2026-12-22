import { app } from 'electron'
import path from 'path'

/**
 * Thin wrapper around the napi-rs addon's keyboard-remap exports. The
 * addon resolution logic mirrors `window-switcher/native.ts` — both files
 * load the same .node binary; `require` caches it, so there's no cost to
 * having the loader duplicated.
 */

interface NativeAddon {
  startKeyboardRemap(rulesJson: string): number
  validateKeyboardRemap(rulesJson: string): void
  stopKeyboardRemap(handle: number): void
  setInputLanguage(code: string): void
  setRemapFullscreenBypass(processNames: string[]): void
  setWorkspaceBackAndForth(enabled: boolean): void
  setOpenModuleCallback(cb: (moduleId: string) => void): void
  setShellCommandCallback(cb: (command: string) => void): void
  setCloseWindowCallback?(cb: (reason: string) => void): void
  closeForegroundWindowAsync?(): Promise<string>
  setSecureInputCallback?(cb: (holderPid: number) => void): void
  getSecureInputHolder?(): number
}

let addon: NativeAddon | null = null
let loadError: Error | null = null

function loadAddon(): NativeAddon {
  if (addon) return addon
  if (loadError) throw loadError

  const nativePath = app.isPackaged
    ? path.join(process.resourcesPath, 'native')
    : path.join(app.getAppPath(), 'native')

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(nativePath) as NativeAddon
    if (
      typeof mod.startKeyboardRemap !== 'function' ||
      typeof mod.validateKeyboardRemap !== 'function' ||
      typeof mod.stopKeyboardRemap !== 'function'
    ) {
      throw new Error(
        'native addon missing startKeyboardRemap / validateKeyboardRemap / stopKeyboardRemap'
      )
    }
    addon = mod
    return mod
  } catch (err) {
    loadError = new Error(
      `Failed to load runwa-native from ${nativePath}. ` +
        `Original error: ${err}`
    )
    throw loadError
  }
}

export function startKeyboardRemap(rulesJson: string): number {
  return loadAddon().startKeyboardRemap(rulesJson)
}

export function validateKeyboardRemap(rulesJson: string): void {
  loadAddon().validateKeyboardRemap(rulesJson)
}

export function stopKeyboardRemap(handle: number): void {
  loadAddon().stopKeyboardRemap(handle)
}

/**
 * Activate the system input source whose primary language matches `code`
 * (ISO 639-1, e.g. `en`, `ru`). Same plumbing as the keyboard-remap
 * `change_language` rule action — no-ops if the language isn't installed.
 * Used by the palette window to force English on open when the user has
 * the corresponding setting enabled.
 */
export function setInputLanguage(code: string): void {
  loadAddon().setInputLanguage(code)
}

/**
 * Replace the set of executables (bare file names, e.g. `cs2.exe`) that
 * suspend key remapping while one of their windows is foreground and
 * covering its monitor. Always a full replacement, never a delta.
 *
 * Windows-only behaviour; the addon no-ops elsewhere. Tolerates a binary
 * built before this export existed — the feature is inert rather than
 * fatal, matching how the rest of the addon degrades.
 */
export function setRemapFullscreenBypass(processNames: string[]): void {
  const mod = loadAddon()
  if (typeof mod.setRemapFullscreenBypass !== 'function') {
    console.warn(
      '[keyboard-remap] native addon predates setRemapFullscreenBypass — ' +
        '"Disable remapping in fullscreen" will have no effect until it is rebuilt'
    )
    return
  }
  mod.setRemapFullscreenBypass(processNames)
}

/**
 * Subscribe to `open_module` rule actions. The hook pushes the module id
 * through a threadsafe function, so the callback runs on the main thread.
 * Register once; a second call replaces the previous subscriber. Tolerates
 * a binary built before this export existed, like `setRemapFullscreenBypass`.
 */
export function setOpenModuleCallback(cb: (moduleId: string) => void): void {
  const mod = loadAddon()
  if (typeof mod.setOpenModuleCallback !== 'function') {
    console.warn(
      '[keyboard-remap] native addon predates setOpenModuleCallback — ' +
        '`open_module` rules will do nothing until it is rebuilt'
    )
    return
  }
  mod.setOpenModuleCallback(cb)
}

/**
 * Subscribe to `shell` rule actions: the hook pushes the command line and
 * JS spawns it. Same contract as `setOpenModuleCallback`.
 */
export function setShellCommandCallback(cb: (command: string) => void): void {
  const mod = loadAddon()
  if (typeof mod.setShellCommandCallback !== 'function') {
    console.warn(
      '[keyboard-remap] native addon predates setShellCommandCallback — ' +
        '`shell` rules will do nothing until it is rebuilt'
    )
    return
  }
  mod.setShellCommandCallback(cb)
}

/**
 * Subscribe to `close_window` rule presses. The hook only enqueues; the
 * callback runs on the main thread, where Runwa's own windows may be
 * touched. Returns false when the addon predates the export — it then
 * closes another app's window by itself, as before, and never Runwa's.
 */
export function setCloseWindowCallback(cb: () => void): boolean {
  const mod = loadAddon()
  if (typeof mod.setCloseWindowCallback !== 'function') return false
  mod.setCloseWindowCallback(() => cb())
  return true
}

/**
 * Close the focused window of the app in front, when that app isn't Runwa.
 * Runs off the main thread; closes nothing when it can't tell which window
 * has focus. Resolves to one line for the log.
 */
export function closeForegroundWindowAsync(): Promise<string> {
  const mod = loadAddon()
  if (typeof mod.closeForegroundWindowAsync !== 'function') {
    return Promise.resolve('native addon predates closeForegroundWindowAsync; nothing closed')
  }
  return mod.closeForegroundWindowAsync()
}

/**
 * Toggle "back and forth" for `switch_to_workspace` rules: when on,
 * switching to the desktop you're already on jumps to the previous one.
 * Tolerates a binary built before this export existed, like
 * `setRemapFullscreenBypass`.
 */
export function setWorkspaceBackAndForth(enabled: boolean): void {
  const mod = loadAddon()
  if (typeof mod.setWorkspaceBackAndForth !== 'function') {
    console.warn(
      '[keyboard-remap] native addon predates setWorkspaceBackAndForth — ' +
        'the back-and-forth setting will have no effect until it is rebuilt'
    )
    return
  }
  mod.setWorkspaceBackAndForth(enabled)
}

/**
 * Subscribe to macOS secure event input turning on (the holder's pid, or
 * 0xFFFFFFFF when unknown) and off (0). Pushed from the hook thread on each
 * flip — no polling. Returns false when the addon predates the export.
 */
export function setSecureInputCallback(cb: (holderPid: number) => void): boolean {
  const mod = loadAddon()
  if (typeof mod.setSecureInputCallback !== 'function') return false
  mod.setSecureInputCallback(cb)
  return true
}

/** Pid holding macOS secure event input right now; 0 when nobody does. */
export function getSecureInputHolder(): number {
  const mod = loadAddon()
  return typeof mod.getSecureInputHolder === 'function' ? mod.getSecureInputHolder() : 0
}
