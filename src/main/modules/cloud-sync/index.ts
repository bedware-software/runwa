import type { ModuleManifest } from '@shared/types'
import { CLOUD_SYNC_ID } from '@shared/cloud-sync'
import type { PaletteModule } from '../types'

// CloudSyncSection renders these checkboxes below the folder; they stay in the manifest so the
// registry seeds their defaults.
const MANIFEST: ModuleManifest = {
  id: CLOUD_SYNC_ID,
  name: 'Cloud Sync',
  icon: 'cloud',
  kind: 'service',
  description:
    'Keeps your user commands, module settings, hotstrings and flashcards the same on every computer, through a folder that iCloud Drive, Dropbox, OneDrive or Google Drive already syncs. Runwa never talks to the cloud itself. User commands and module settings are shared only between computers on the same system — Mac with Mac, Windows with Windows — since shell commands and hotkeys differ between them. Hotstrings and flashcards are shared by all.',
  defaultEnabled: false,
  supportsDirectLaunch: false,
  configFields: [
    {
      type: 'checkbox',
      key: 'userCommands',
      label: 'User commands',
      description: 'Shared with computers on the same system.',
      defaultValue: true
    },
    {
      type: 'checkbox',
      key: 'modules',
      label: 'Module settings',
      description:
        'Which modules are on, their hotkeys, aliases and options. Shared with computers on the same system.',
      defaultValue: true
    },
    {
      type: 'checkbox',
      key: 'hotstrings',
      label: 'Hotstrings',
      description: 'The rules. Shared with every computer, Mac and Windows alike.',
      defaultValue: true
    },
    {
      type: 'checkbox',
      key: 'flashcards',
      label: 'Flashcards',
      description:
        'Decks, kept in a decks folder inside the sync folder, and review progress, merged card by card. Shared with every computer.',
      defaultValue: true
    }
  ]
}

export function createCloudSyncModule(): PaletteModule {
  return {
    manifest: MANIFEST,

    // Background service; lifecycle is service.ts.
    async search() {
      return []
    },

    async execute() {
      return { dismissPalette: false }
    }
  }
}
