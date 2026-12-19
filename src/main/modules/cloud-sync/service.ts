// Starts and stops the sync engine as the module's switch, folder and categories change.

import { CLOUD_SYNC_CATEGORIES, CLOUD_SYNC_ID } from '@shared/cloud-sync'
import { settingsStore } from '../../settings-store'
import { registerCloudSyncCategories } from './categories'
import { flushPushSync, notifyCloudChange, restartSync, stopSync } from './engine'

let lastSignature = ''
let started = false

// Only these decide whether the engine must restart; every other change is just a possible push.
function signature(): string {
  const mod = settingsStore.get().modules[CLOUD_SYNC_ID]
  const cats = CLOUD_SYNC_CATEGORIES.map((c) => (mod?.config?.[c] !== false ? '1' : '0')).join('')
  return `${mod?.enabled === true}:${cats}`
}

function onSettingsChange(): void {
  const next = signature()
  if (next !== lastSignature) {
    lastSignature = next
    void restartSync()
    return
  }
  notifyCloudChange('modules')
  notifyCloudChange('hotstrings')
}

export const cloudSyncService = {
  /** After the settings and user-commands stores are initialised and modules registered. */
  start(): void {
    if (started) return
    started = true
    registerCloudSyncCategories()
    lastSignature = signature()
    settingsStore.on('change', onSettingsChange)
    void restartSync()
  },

  stop(): void {
    if (!started) return
    started = false
    settingsStore.off('change', onSettingsChange)
    flushPushSync()
    stopSync()
  }
}
