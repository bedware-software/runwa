import {
  FREE3_ID,
  FREE3_WRITTEN_KEY,
  free3LayoutSettings,
  readFree3Layout,
  serializeFree3Layout,
  type Free3Status,
  type Free3WriteResult
} from '@shared/free3-remote'
import { settingsStore } from '../../settings-store'
import { free3Probe, free3Send } from './link'

/**
 * What the Settings page asks for: is the remote there, and write the saved
 * layout to it. The serial port itself is link.ts.
 */

export async function free3Status(): Promise<Free3Status> {
  try {
    const found = await free3Probe()
    return found ? { connected: true, ...found } : { connected: false }
  } catch (err) {
    return { connected: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Write the saved layout to the remote. The layout is read from the
 * settings store, not taken from the caller: what is written is exactly
 * what Settings shows.
 */
export async function free3Write(): Promise<Free3WriteResult> {
  const layout = readFree3Layout(settingsStore.get().modules[FREE3_ID]?.config)
  const { settings, errors } = free3LayoutSettings(layout)
  if (errors.length > 0) {
    const first = errors[0]
    throw new Error(`Button ${first.button}, ${first.gesture}: ${first.error}`)
  }

  const found = await free3Send(settings)
  if (!found) throw new Error('The remote is not connected. Plug it in with a USB cable.')

  settingsStore.patchModuleConfig(FREE3_ID, { [FREE3_WRITTEN_KEY]: serializeFree3Layout(layout) })
  return { written: settings.length, ...found }
}
