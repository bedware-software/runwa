import { app, BrowserWindow } from 'electron'
import fs from 'fs'
import path from 'path'
import type { KeyboardRemapRulesView } from '@shared/types'
import {
  closeForegroundWindowAsync,
  setCloseWindowCallback,
  setOpenModuleCallback,
  setShellCommandCallback,
  setWorkspaceBackAndForth,
  startKeyboardRemap,
  stopKeyboardRemap,
  validateKeyboardRemap
} from './native'
import { notifications } from '../notifications/service'
import { settingsStore } from '../../settings-store'
import { openPathAsUser } from '../../elevation'
import { launchModuleFromRemap } from '../../hotkey-manager'
import { KEYBOARD_REMAP_ID } from '@shared/keyboard-remap'
import { RULES_TEMPLATE } from './rules-template'
import { buildRulesView } from './rules-view'
import { runRemapShellCommand } from './shell'
import { closeFocusedWindow } from './pure/close-focused-window'
import { paletteWindow } from '../../palette-window'
import { watchSecureInput } from './secure-input'
import {
  focusWindowAsync,
  getForegroundWindow,
  isAccessibilityTrusted,
  requestAccessibilityPermission
} from '../window-switcher/native'

const DESKTOP_HINT_SOURCE = KEYBOARD_REMAP_ID
const HINT_DURATION_MS = 2200
/** Failures carry a reason worth reading, so they linger. */
const ERROR_HINT_DURATION_MS = 6000
/** Hint surface is 300 px wide — past this the box grows taller than the
 *  glance it is meant to be. The console keeps the untruncated error. */
const HINT_MESSAGE_MAX_CHARS = 140

/** Module-config toggle: `switch_to_workspace: N` while already on N jumps
 *  to the previous desktop. Off by default — `alternate_workspace` covers it. */
export const WORKSPACE_BACK_AND_FORTH_KEY = 'workspaceBackAndForth'
export const WORKSPACE_BACK_AND_FORTH_DEFAULT = false

/**
 * macOS: after Space+Q closed Runwa's last window, focus the topmost window
 * of another app on this desktop — the one the user came from. Without it
 * macOS names that app in the menu bar but leaves none of its windows in
 * focus. Windows hands the foreground on by itself.
 */
function refocusAfterOwnClose(): void {
  if (process.platform !== 'darwin') return
  const ownLeft = BrowserWindow.getAllWindows().some(
    (w) => !w.isDestroyed() && w.isVisible() && w.isFocusable()
  )
  if (ownLeft) return
  try {
    // Skips Runwa's own windows, so it never reaches AX for our process.
    const id = getForegroundWindow()
    if (!id) {
      console.log('[keyboard-remap] close_window: no window to hand focus back to')
      return
    }
    focusWindowAsync(id).then(
      (ok) => console.log(`[keyboard-remap] close_window: focus back to ${id}: ${ok}`),
      (err) => console.warn('[keyboard-remap] close_window: focus back failed', err)
    )
  } catch (err) {
    console.warn('[keyboard-remap] close_window: focus back failed', err)
  }
}

/** A `close_window` rule fired (Space+Q). See `closeFocusedWindow`. */
function onCloseWindowRule(): void {
  closeFocusedWindow({
    paletteOpen: () => paletteWindow.getBrowserWindow()?.isVisible() === true,
    hidePalette: () => paletteWindow.hide(true),
    focusedOwnWindow: () => BrowserWindow.getFocusedWindow(),
    refocusAfterOwnClose,
    closeForeign: closeForegroundWindowAsync
  }).then(
    (line) => console.log(`[keyboard-remap] close_window: ${line}`),
    (err) => console.warn('[keyboard-remap] close_window failed', err)
  )
}

/**
 * Lifecycle owner for the native keyboard-remap hook.
 *
 * Reads rules from `<userData>/keyboard-rules.yaml`. If the file doesn't
 * exist, a template is written so the user has something to edit.
 *
 * On macOS the hook needs Accessibility permission. If it's missing we
 * don't start — the window-switcher module already fires the system prompt
 * at launch, so by the time the user restarts runwa the permission should
 * be available. Until then the service logs a warning and stays dormant.
 */
class KeyboardRemapService {
  private handle: number | null = null
  private started = false
  private activeRulesYaml: string | null = null
  private lastError: string | null = null
  private usingPreviousRules = false
  private backAndForth: boolean | null = null
  private readonly onSettingsChange = (): void => this.syncBackAndForth()

  rulesFilePath(): string {
    return path.join(app.getPath('userData'), 'keyboard-rules.yaml')
  }

  start(): void {
    if (this.started) return
    this.started = true

    this.syncBackAndForth()
    settingsStore.on('change', this.onSettingsChange)
    try {
      setOpenModuleCallback(launchModuleFromRemap)
    } catch (err) {
      console.warn('[keyboard-remap] failed to subscribe to open_module', err)
    }
    try {
      setShellCommandCallback(runRemapShellCommand)
    } catch (err) {
      console.warn('[keyboard-remap] failed to subscribe to shell rules', err)
    }
    try {
      setCloseWindowCallback(onCloseWindowRule)
    } catch (err) {
      console.warn('[keyboard-remap] failed to subscribe to close_window', err)
    }

    if (process.platform === 'darwin' && !isAccessibilityTrusted()) {
      // Fire the prompt so it at least appears once; the user must grant
      // and relaunch for the hook to activate.
      try {
        requestAccessibilityPermission()
      } catch {
        // ignore
      }
      console.warn(
        '[keyboard-remap] skipping start — Accessibility not granted. ' +
          'Grant runwa in System Settings → Privacy & Security → Accessibility, then restart.'
      )
      return
    }

    const rulesYaml = this.loadOrInitRulesFile()
    this.installRules(rulesYaml, 'start')
    watchSecureInput()
  }

  stop(): void {
    if (this.handle != null) {
      try {
        stopKeyboardRemap(this.handle)
      } catch (err) {
        console.warn('[keyboard-remap] failed to stop:', err)
      }
      this.handle = null
    }
    settingsStore.off('change', this.onSettingsChange)
    this.backAndForth = null
    this.started = false
    this.activeRulesYaml = null
    this.usingPreviousRules = false
  }

  /** Mirror the back-and-forth toggle into the addon, only when it changed.
   * Best-effort: a missing or stale addon shouldn't break settings saves. */
  private syncBackAndForth(): void {
    const cfg = settingsStore.get().modules[KEYBOARD_REMAP_ID]?.config
    const v = cfg?.[WORKSPACE_BACK_AND_FORTH_KEY]
    const next = typeof v === 'boolean' ? v : WORKSPACE_BACK_AND_FORTH_DEFAULT
    if (next === this.backAndForth) return
    try {
      setWorkspaceBackAndForth(next)
      this.backAndForth = next
    } catch (err) {
      console.warn('[keyboard-remap] failed to push workspace back-and-forth', err)
    }
  }

  async openRulesInEditor(): Promise<void> {
    const p = this.rulesFilePath()
    // Make sure the file exists before asking the OS to open it.
    this.loadOrInitRulesFile()
    await openPathAsUser(p)
  }

  /**
   * Command Palette action: re-install the hook from disk and report the
   * outcome through the shared Desktop Hint. Same work as the settings
   * Reload button, minus the panel that would otherwise render the
   * returned view — the point of the command is not having to open
   * settings after editing the YAML.
   */
  reloadFromCommand(): KeyboardRemapRulesView {
    const view = this.reload()
    notifications.show({
      source: DESKTOP_HINT_SOURCE,
      message: view.error
        ? hintMessage(view.error)
        : 'Keyboard rules reloaded',
      durationMs: view.error ? ERROR_HINT_DURATION_MS : HINT_DURATION_MS
    })
    return view
  }

  /**
   * Read-only snapshot of the current rules file for the settings panel.
   * Doesn't touch the running hook — use `reload()` to re-install.
   */
  getRulesView(): KeyboardRemapRulesView {
    // Ensure the file exists so the user sees the seeded template rules on
    // first open, not a "file not found" placeholder.
    const rulesYaml = this.loadOrInitRulesFile()
    return this.rulesView(rulesYaml)
  }

  /**
   * Re-install the hook from disk. Used by the Reload button in settings so
   * edits take effect without restarting runwa. The new YAML is validated
   * before touching the active hook; invalid configs leave the previous
   * working remap installed and return a red error view for Settings.
   */
  reload(): KeyboardRemapRulesView {
    const rulesYaml = this.loadOrInitRulesFile()

    try {
      validateKeyboardRemap(rulesYaml)
    } catch (err) {
      const message = `Rules file is invalid. ${errorMessage(err)}`
      console.warn('[keyboard-remap] reload rejected:', message)
      this.lastError = message
      this.usingPreviousRules = this.handle != null
      return this.rulesView(rulesYaml, {
        error: message,
        usingPrevious: this.usingPreviousRules
      })
    }

    const previousRulesYaml = this.activeRulesYaml
    this.stopActiveHook()

    if (this.installRules(rulesYaml, 'reload')) {
      return this.rulesView(rulesYaml)
    }

    const reloadError = this.lastError ?? 'Reload failed.'
    if (previousRulesYaml != null && this.installRules(previousRulesYaml, 'rollback')) {
      const message = `${reloadError} Previous working rules are still active.`
      this.lastError = message
      this.usingPreviousRules = true
      return this.rulesView(rulesYaml, {
        error: message,
        usingPrevious: true
      })
    }

    return this.rulesView(rulesYaml, {
      error: `${reloadError} Previous working rules could not be restored.`,
      usingPrevious: false
    })
  }

  private installRules(rulesYaml: string, context: 'start' | 'reload' | 'rollback'): boolean {
    try {
      this.handle = startKeyboardRemap(rulesYaml)
      this.activeRulesYaml = rulesYaml
      this.lastError = null
      this.usingPreviousRules = false
      console.log(`[keyboard-remap] ${context}ed (handle ${this.handle})`)
      return true
    } catch (err) {
      const message = errorMessage(err)
      console.warn(`[keyboard-remap] failed to ${context}:`, err)
      this.handle = null
      this.activeRulesYaml = null
      this.lastError = message
      this.usingPreviousRules = false
      return false
    }
  }

  private stopActiveHook(): void {
    if (this.handle == null) return
    try {
      stopKeyboardRemap(this.handle)
    } catch (err) {
      console.warn('[keyboard-remap] failed to stop:', err)
    }
    this.handle = null
  }

  private rulesView(
    rulesYaml: string,
    override?: { error?: string; usingPrevious?: boolean }
  ): KeyboardRemapRulesView {
    const view = buildRulesView(this.rulesFilePath())
    let parseError: string | null = null
    try {
      validateKeyboardRemap(rulesYaml)
    } catch (err) {
      parseError = `Rules file is invalid. ${errorMessage(err)}`
    }

    if (override?.error || parseError || view.error) {
      return {
        ...view,
        error: override?.error ?? parseError ?? view.error,
        usingPrevious: override?.usingPrevious ?? this.handle != null
      }
    }

    if (this.lastError) {
      return {
        ...view,
        error: this.lastError,
        usingPrevious: this.usingPreviousRules
      }
    }

    return {
      ...view,
      usingPrevious: false
    }
  }

  /** Read the rules file, writing the template on first access. */
  private loadOrInitRulesFile(): string {
    const p = this.rulesFilePath()
    try {
      return fs.readFileSync(p, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[keyboard-remap] rules file unreadable, using template:', err)
        return RULES_TEMPLATE
      }
      try {
        fs.mkdirSync(path.dirname(p), { recursive: true })
        fs.writeFileSync(p, RULES_TEMPLATE, 'utf8')
        console.log(`[keyboard-remap] seeded rules file at ${p}`)
      } catch (writeErr) {
        console.warn('[keyboard-remap] failed to seed rules file:', writeErr)
      }
      return RULES_TEMPLATE
    }
  }
}

/** Collapse a multi-line parser error into one hint-sized line. */
function hintMessage(error: string): string {
  const flat = error.replace(/\s+/g, ' ').trim()
  return flat.length > HINT_MESSAGE_MAX_CHARS
    ? `${flat.slice(0, HINT_MESSAGE_MAX_CHARS - 1).trimEnd()}…`
    : flat
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const keyboardRemapService = new KeyboardRemapService()
