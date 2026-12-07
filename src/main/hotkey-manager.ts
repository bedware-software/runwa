import { globalShortcut } from 'electron'
import type { Settings, ModuleId } from '@shared/types'
import { settingsStore } from './settings-store'
import { paletteWindow } from './palette-window'
import { moduleRegistry } from './modules/registry'
import { uiohookBridge } from './uiohook-bridge'

const MODIFIER_TOKENS = new Set([
  'ctrl',
  'control',
  'cmdorctrl',
  'commandorcontrol',
  'alt',
  'option',
  'shift',
  'super',
  'meta',
  'cmd',
  'command',
  'win'
])

/**
 * True if the accelerator is exactly two-or-more modifiers with no
 * non-modifier key. Modifier-only chords used to be accepted but were too
 * easy to trigger by accident — any synthetic chord from
 * keyboard-remap that briefly held the same modifiers would fire them.
 * We keep this detector around to print a friendly migration warning
 * when a user has a legacy modifier-only chord stored in their
 * settings.json from a previous version.
 */
function looksModifierOnly(accel: string): boolean {
  const parts = accel
    .split('+')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  if (parts.length < 2) return false
  return parts.every((p) => MODIFIER_TOKENS.has(p))
}

/**
 * What a module's direct-launch hotkey does on key-down: its own handler if
 * it has one, otherwise toggle the palette on it.
 */
function pressModule(moduleId: ModuleId): void {
  const module = moduleRegistry.getModule(moduleId)
  if (typeof module?.handleDirectLaunch === 'function') {
    module.handleDirectLaunch()
    return
  }
  paletteWindow.toggle(moduleId, module?.manifest.directLaunchSecondPress)
}

/**
 * Open a module the way its direct-launch hotkey would, for the
 * keyboard-remap `open_module` action. Refuses unknown and disabled modules with a log line, so a typo
 * in keyboard-rules.yaml is visible in main.log instead of silent.
 */
export function launchModuleFromRemap(moduleId: string): void {
  const module = moduleRegistry.getModule(moduleId as ModuleId)
  if (!module) {
    console.warn(`[keyboard-remap] open_module: unknown module "${moduleId}"`)
    return
  }
  if (!settingsStore.get().modules[moduleId as ModuleId]?.enabled) {
    console.warn(`[keyboard-remap] open_module: module "${moduleId}" is disabled`)
    return
  }
  pressModule(moduleId as ModuleId)
}

/**
 * Owns all global shortcut registrations. Re-registers everything whenever
 * settings change. Silent on failure (bad hotkeys from user input are common)
 * — logs a warning so the user can fix it in settings. Hotkeys go through
 * Electron's `globalShortcut`, key-down only.
 */
class HotkeyManager {
  private registered: string[] = []

  init(): void {
    this.refresh(settingsStore.get())
    settingsStore.on('change', (settings: Settings) => this.refresh(settings))
  }

  private refresh(settings: Settings): void {
    this.unregisterAll()

    // Per-module direct-launch hotkeys. There is no aggregate "open palette"
    // chord any more — every entry into the palette names its own module.
    for (const [moduleId, mod] of Object.entries(settings.modules)) {
      if (!mod.enabled) continue
      // Settings saved by an older version can still hold a module that no
      // longer exists; its hotkey stays unbound.
      if (!moduleRegistry.getModule(moduleId as ModuleId)) continue
      const key = mod.directLaunchHotkey
      // Skip if empty (user cleared it) or whitespace-only — passing "" to
      // Electron's globalShortcut throws a noisy "conversion failure" error.
      if (!key || key.trim() === '') continue

      const onPress = (): void => pressModule(moduleId as ModuleId)

      // Modifier-only chords (`Ctrl+Super`, `Alt+Shift`, …) are no
      // longer accepted — they were too easy to trigger by accident:
      // any synthetic chord with the same modifier prefix (e.g.
      // keyboard-remap emitting `Ctrl+Alt+Cmd+W`) brushed them
      // mid-emission. Warn the user with an explicit
      // migration hint and skip the binding so they're not confused
      // by a silent failure.
      if (looksModifierOnly(key)) {
        console.warn(
          `[hotkey] module:${moduleId}: modifier-only hotkey "${key}" is no longer supported — too easy to trigger by accident. Rebind to a chord that includes a regular key (e.g. Ctrl+Alt+Super+D) or a function key (F13–F19) in Settings.`
        )
        continue
      }

      this.tryRegister(key, `module:${moduleId}`, onPress)
    }
  }

  private tryRegister(accelerator: string, label: string, handler: () => void): boolean {
    try {
      const ok = globalShortcut.register(accelerator, handler)
      if (ok) {
        this.registered.push(accelerator)
        return true
      }
      console.warn(
        `[hotkey] ${label}: registration returned false for "${accelerator}" - another app may own this chord`
      )
      return false
    } catch (err) {
      console.warn(`[hotkey] ${label}: threw while registering "${accelerator}"`, err)
      return false
    }
  }

  private unregisterAll(): void {
    for (const key of this.registered) {
      try {
        globalShortcut.unregister(key)
      } catch {
        // ignore
      }
    }
    this.registered = []
  }

  dispose(): void {
    globalShortcut.unregisterAll()
    this.registered = []
    uiohookBridge.dispose()
  }
}

export const hotkeyManager = new HotkeyManager()
