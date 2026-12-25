// What each Cloud Sync category reads and applies. The engine (engine.ts) knows nothing of the stores.

import type { ModuleConfigValue, ModuleSettings, Settings } from '@shared/types'
import { CLOUD_SYNC_ID } from '@shared/cloud-sync'
import {
  AUTO_DARK_MODE_DARK_BACKGROUND_PICTURE_KEY,
  AUTO_DARK_MODE_ID,
  AUTO_DARK_MODE_LIGHT_BACKGROUND_PICTURE_KEY
} from '@shared/auto-dark-mode'
import { settingsStore } from '../../settings-store'
import { userCommandsStore } from '../user-commands/store'
import { flashcardsStore } from '../flashcards/store'
import { flashcardsService } from '../flashcards/service'
import { HOTSTRINGS_RULES_KEY } from '../hotstrings'
import { joinHotstrings, joinModules, joinUserCommands } from './join'
import {
  decksAdoptedFor,
  getSyncInfo,
  markDecksAdopted,
  notifyCloudChange,
  onSyncStarted,
  registerSyncCategory,
  syncedDecksFolder
} from './engine'

const HOTSTRINGS_ID = 'hotstrings'

/**
 * Module config keys that stay on this machine. `decksFolder` is the pre-Cloud-Sync decks
 * folder, a path on this disk (see flashcards/service.ts), as are Auto Dark Mode's pictures,
 * Free3's `written` mirrors what this machine flashed to its remote, and the hotstring rules
 * travel in their own category — shared by every OS, unlike the rest of the module settings.
 */
const LOCAL_CONFIG_KEYS: Record<string, readonly string[]> = {
  flashcards: ['decksFolder'],
  [AUTO_DARK_MODE_ID]: [
    AUTO_DARK_MODE_LIGHT_BACKGROUND_PICTURE_KEY,
    AUTO_DARK_MODE_DARK_BACKGROUND_PICTURE_KEY
  ],
  'free3-remote': ['written'],
  [HOTSTRINGS_ID]: [HOTSTRINGS_RULES_KEY]
}

function withoutLocalKeys(id: string, mod: ModuleSettings): ModuleSettings {
  const local = LOCAL_CONFIG_KEYS[id]
  if (!local || !mod.config) return mod
  const config = { ...mod.config }
  for (const key of local) delete config[key]
  return { ...mod, config }
}

function readModules(): Record<string, ModuleSettings> {
  const out: Record<string, ModuleSettings> = {}
  for (const [id, mod] of Object.entries(settingsStore.get().modules)) {
    // Its own entry holds the on/off switch and the category choices: per machine.
    if (id === CLOUD_SYNC_ID || !mod) continue
    out[id] = withoutLocalKeys(id, mod)
  }
  return out
}

function isConfigValue(v: unknown): v is ModuleConfigValue {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function parseModule(value: unknown): ModuleSettings | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Partial<ModuleSettings>
  if (typeof v.enabled !== 'boolean') return null
  const out: ModuleSettings = { enabled: v.enabled }
  if (typeof v.directLaunchHotkey === 'string') out.directLaunchHotkey = v.directLaunchHotkey
  if (v.config && typeof v.config === 'object') {
    out.config = Object.fromEntries(Object.entries(v.config).filter(([, x]) => isConfigValue(x)))
  }
  if (v.aliases && typeof v.aliases === 'object') {
    out.aliases = Object.fromEntries(
      Object.entries(v.aliases).filter(([, x]) => typeof x === 'string')
    ) as Record<string, string>
  }
  if (Array.isArray(v.elevated)) out.elevated = v.elevated.filter((x) => typeof x === 'string')
  return out
}

/** Modules the incoming copy names replace ours, keeping our local-only keys; modules it
 * doesn't name (one this version has and the other device's lacks) stay as they are. */
function writeModules(data: unknown): void {
  if (typeof data !== 'object' || data === null) return
  const current = settingsStore.get().modules
  const next: Settings['modules'] = {}
  for (const [id, raw] of Object.entries(data as Record<string, unknown>)) {
    if (id === CLOUD_SYNC_ID) continue
    const incoming = parseModule(raw)
    if (!incoming) continue
    const kept: Record<string, ModuleConfigValue> = {}
    for (const key of LOCAL_CONFIG_KEYS[id] ?? []) {
      const value = current[id]?.config?.[key]
      if (value !== undefined) kept[key] = value
    }
    next[id] = { ...incoming, config: { ...(incoming.config ?? {}), ...kept } }
  }
  if (Object.keys(next).length > 0) settingsStore.patch({ modules: next })
}

function readHotstrings(): string | null {
  const rules = settingsStore.get().modules[HOTSTRINGS_ID]?.config?.[HOTSTRINGS_RULES_KEY]
  return typeof rules === 'string' ? rules : null
}

function writeHotstrings(data: unknown): void {
  if (typeof data !== 'string') return
  settingsStore.patchModuleConfig(HOTSTRINGS_ID, { [HOTSTRINGS_RULES_KEY]: data })
}

export function registerCloudSyncCategories(): void {
  registerSyncCategory('userCommands', {
    perOs: true,
    read: () => userCommandsStore.list(),
    write: (data) => userCommandsStore.replaceAll(data),
    join: joinUserCommands
  })
  registerSyncCategory('modules', {
    perOs: true,
    read: readModules,
    write: writeModules,
    join: joinModules
  })
  registerSyncCategory('hotstrings', {
    perOs: false,
    read: readHotstrings,
    write: writeHotstrings,
    join: joinHotstrings
  })
  // Only the progress travels as an envelope; deck files sit in <sync folder>/decks, where the
  // cloud client carries them like any other file (flashcards/service.ts reads them there).
  registerSyncCategory('flashcards', {
    perOs: false,
    merge: true,
    read: () => flashcardsStore.progress(),
    write: (data) => flashcardsStore.mergeProgress(data)
  })

  userCommandsStore.onChange(() => notifyCloudChange('userCommands'))
  flashcardsStore.onChange(() => notifyCloudChange('flashcards'))
  onSyncStarted(adoptDecks)
  // Settings changes reach notifyCloudChange through service.ts's single settings listener.
}

/** The first time decks sync into a sync folder, this machine's decks are copied in — never
 * over a deck already there. Once per folder: later, a deck deleted from the synced folder must
 * not come back from the local copy. */
function adoptDecks(): void {
  const target = syncedDecksFolder()
  const folder = getSyncInfo().folderPath
  if (!target || decksAdoptedFor() === folder) return
  const copied = flashcardsService.adoptDecksInto(target)
  markDecksAdopted(folder)
  console.log(`[cloud-sync] decks folder adopted: ${copied} copied into ${target}`)
}
