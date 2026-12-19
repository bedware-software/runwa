import Store from 'electron-store'
import { EventEmitter } from 'events'
import type {
  Settings,
  ModuleId,
  ModuleSettings,
  ModuleConfigValue
} from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'

/**
 * Typed wrapper around electron-store. Single source of truth for settings.
 * Change events drive the hotkey-manager, module registry cache, and renderer
 * broadcasts.
 *
 * Must be .init()-ed after app.whenReady() — electron-store needs userData to
 * be resolvable, which isn't guaranteed before ready on some platforms.
 */
/**
 * How many 'change' listeners the store expects at most. Node's default of
 * 10 is below what a normal run holds: startup adds 11 process-lifetime
 * listeners, one each from the module registry, Notifications, Auto Dark
 * Mode, the renderer broadcast, the tray, the hotkey manager, the
 * Keyboard Remap service (while enabled), Cloud Sync, and three in index.ts
 * (Keyboard Remap and Hotstrings toggles, start-at-login). The Settings window
 * adds one more while it is open and removes it on close. The palette window
 * has none.
 *
 * Kept a little above that peak of 12, not lifted to Infinity, so a real leak
 * still shows: a listener added on every window open or module restart passes
 * the limit after a few repeats, and Node logs MaxListenersExceededWarning
 * again. A new long-lived subscriber means raising this number on purpose.
 */
const MAX_CHANGE_LISTENERS = 16

class SettingsStore extends EventEmitter {
  private store: Store<Settings> | null = null

  constructor() {
    super()
    this.setMaxListeners(MAX_CHANGE_LISTENERS)
  }

  init(): void {
    if (this.store) return
    this.store = new Store<Settings>({
      name: 'runwa-settings',
      // Spread: electron-store's DefaultsOf<T> wants an index signature,
      // which an interface type doesn't carry.
      defaults: { ...DEFAULT_SETTINGS }
    })
  }

  private ensureInit(): Store<Settings> {
    if (!this.store) {
      throw new Error('SettingsStore used before init()')
    }
    return this.store
  }

  get(): Settings {
    const s = this.ensureInit()
    const stored = s.store
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      modules: { ...DEFAULT_SETTINGS.modules, ...stored.modules }
    }
  }

  patch(partial: Partial<Settings>): Settings {
    const s = this.ensureInit()
    const current = this.get()
    const next: Settings = {
      ...current,
      ...partial,
      modules: { ...current.modules, ...(partial.modules ?? {}) }
    }
    s.store = next
    this.emit('change', next)
    return next
  }

  patchModule(moduleId: ModuleId, patch: Partial<ModuleSettings>): Settings {
    const s = this.ensureInit()
    const current = this.get()
    const currentMod: ModuleSettings = current.modules[moduleId] ?? { enabled: false }
    // Merge the config bag deeply so partial updates don't clobber sibling keys.
    const mergedConfig = patch.config
      ? { ...(currentMod.config ?? {}), ...patch.config }
      : currentMod.config
    const merged: ModuleSettings = {
      ...currentMod,
      ...patch,
      ...(mergedConfig !== undefined ? { config: mergedConfig } : {})
    }
    const next: Settings = {
      ...current,
      modules: {
        ...current.modules,
        [moduleId]: merged
      }
    }
    s.store = next
    this.emit('change', next)
    return next
  }

  /** Convenience helper: merge a config patch into a module without touching other fields. */
  patchModuleConfig(
    moduleId: ModuleId,
    configPatch: Record<string, ModuleConfigValue>
  ): Settings {
    return this.patchModule(moduleId, { config: configPatch })
  }

  /**
   * Set or clear a single alias on a module. `alias` is trimmed +
   * lowercased; passing null (or an empty string after trimming) removes
   * the entry entirely so the stored map stays compact.
   */
  patchModuleAlias(moduleId: ModuleId, itemId: string, alias: string | null): Settings {
    const s = this.ensureInit()
    const current = this.get()
    const currentMod: ModuleSettings = current.modules[moduleId] ?? { enabled: false }
    const aliases = { ...(currentMod.aliases ?? {}) }
    const normalised = typeof alias === 'string' ? alias.trim().toLowerCase() : ''
    if (normalised.length === 0) {
      delete aliases[itemId]
    } else {
      aliases[itemId] = normalised
    }
    const next: Settings = {
      ...current,
      modules: {
        ...current.modules,
        [moduleId]: {
          ...currentMod,
          aliases
        }
      }
    }
    s.store = next
    this.emit('change', next)
    return next
  }

  /**
   * Add or remove one item from a module's "launch elevated" list. Stored as
   * a plain id array rather than a map: the flag has no value beyond being
   * present, and clearing it should leave nothing behind.
   */
  patchModuleElevated(
    moduleId: ModuleId,
    itemId: string,
    elevated: boolean
  ): Settings {
    const s = this.ensureInit()
    const current = this.get()
    const currentMod: ModuleSettings = current.modules[moduleId] ?? { enabled: false }
    const without = (currentMod.elevated ?? []).filter((id) => id !== itemId)
    const next: Settings = {
      ...current,
      modules: {
        ...current.modules,
        [moduleId]: {
          ...currentMod,
          elevated: elevated ? [...without, itemId] : without
        }
      }
    }
    s.store = next
    this.emit('change', next)
    return next
  }

  /**
   * Called by each module on registration. Seeds the module's entry if
   * missing, and back-fills any config keys declared on the manifest but not
   * yet stored (so upgrading runwa that adds a new config field picks up the
   * new default without wiping user choices for existing ones).
   */
  ensureModuleDefaults(moduleId: ModuleId, defaults: ModuleSettings): void {
    const current = this.get()
    const existing = current.modules[moduleId]
    if (!existing) {
      this.patchModule(moduleId, defaults)
      return
    }
    if (defaults.config) {
      const missing: Record<string, ModuleConfigValue> = {}
      for (const [key, value] of Object.entries(defaults.config)) {
        if (!(key in (existing.config ?? {}))) {
          missing[key] = value
        }
      }
      if (Object.keys(missing).length > 0) {
        this.patchModuleConfig(moduleId, missing)
      }
    }
  }
}

export const settingsStore = new SettingsStore()
