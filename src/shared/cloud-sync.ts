// Cloud Sync ids and the status shape main sends the settings window; the engine is src/main/modules/cloud-sync.

export const CLOUD_SYNC_ID = 'cloud-sync'

export type CloudSyncCategory = 'userCommands' | 'modules' | 'hotstrings'

export const CLOUD_SYNC_CATEGORIES: readonly CloudSyncCategory[] = [
  'userCommands',
  'modules',
  'hotstrings'
] as const

/**
 * 'needs-folder': the module is on but no folder is picked yet — nothing
 * syncs until one is.
 */
export type CloudSyncState = 'disabled' | 'needs-folder' | 'idle' | 'syncing' | 'error'

export interface CloudSyncInfo {
  folderPath: string
  /** `<iCloud Drive>/Runwa Sync` when iCloud Drive is installed, else null. */
  suggestedFolder: string | null
  state: CloudSyncState
  /** Epoch ms of the last completed reconcile or push; 0 = never. */
  lastSync: number
  error: string | null
}
