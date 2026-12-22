import type { ModuleManifest } from '@shared/types'
import { FREE3_ID, FREE3_LAYOUT_KEY, FREE3_WRITTEN_KEY } from '@shared/free3-remote'
import type { PaletteModule } from '../types'

/**
 * Free3 Remote — sets up the three buttons of a HanLinYue Free3 remote:
 * which key combination each one sends on a click, a double click and a
 * hold. The remote stores the layout itself and then works as a keyboard
 * on any computer, with or without Runwa.
 *
 * Service-kind module: no palette presence and nothing running in the
 * background. The table in Settings is Free3RemoteSection; writing to the
 * remote - over its USB serial port, or over Bluetooth - is remote.ts,
 * called over IPC.
 */

const MANIFEST: ModuleManifest = {
  id: FREE3_ID,
  name: 'Free3 Remote',
  icon: 'gamepad-2',
  kind: 'service',
  description:
    'Choose what the three buttons of a HanLinYue Free3 remote control send on a click, a double click and a hold, and write it to the device over a USB cable or over Bluetooth (Windows and macOS).',
  defaultEnabled: false,
  supportsDirectLaunch: false,
  // Free3RemoteSection renders both values; declaring them here keeps
  // default seeding on the normal module path.
  configFields: [
    {
      type: 'text',
      key: FREE3_LAYOUT_KEY,
      label: 'Layout',
      defaultValue: '{}'
    },
    {
      type: 'text',
      key: FREE3_WRITTEN_KEY,
      label: 'Layout in the device',
      defaultValue: '{}'
    }
  ]
}

export function createFree3RemoteModule(): PaletteModule {
  return {
    manifest: MANIFEST,

    // Settings only — never surfaced in the palette picker.
    async search() {
      return []
    },

    async execute() {
      return { dismissPalette: false }
    }
  }
}
