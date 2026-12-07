import {
  FREE3_ID,
  FREE3_WRITTEN_KEY,
  free3LayoutSettings,
  readFree3Layout,
  serializeFree3Layout,
  type Free3Away,
  type Free3Status,
  type Free3WriteResult
} from '@shared/free3-remote'
import { settingsStore } from '../../settings-store'
import { free3BleProbe, free3BleSend } from './ble'
import { free3Probe, free3Send } from './link'

/**
 * What the Settings page asks for: is the remote there, and write the saved
 * layout to it. The remote is reached over the USB cable (link.ts) when it
 * is plugged in, otherwise over Bluetooth (ble.ts). The cable goes first:
 * it is the way that works on every system.
 */

/** One conversation with the remote at a time, whichever way it goes. */
let queue: Promise<unknown> = Promise.resolve()

function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined)
  return run
}

export function free3Status(): Promise<Free3Status> {
  return oneAtATime(async () => {
    try {
      const wired = await free3Probe()
      if (wired) return { connected: true, link: 'usb', ...wired }
      const air = await free3BleProbe()
      return typeof air === 'string'
        ? { connected: false, bluetooth: air }
        : { connected: true, link: 'bluetooth', ...air }
    } catch (err) {
      return { connected: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}

const AWAY: Record<Free3Away, string> = {
  unsupported: 'The device is not connected. Plug it in with a USB cable.',
  not_paired:
    'The device is not connected. Plug it in with a USB cable, or pair it with this computer over Bluetooth.',
  not_connected:
    'The device is paired with this computer but not connected to it now: it is asleep, switched off or connected to another computer. Press a button on it and write again, or plug it in with a USB cable.'
}

/**
 * Write the saved layout to the remote. The layout is read from the
 * settings store, not taken from the caller: what is written is exactly
 * what Settings shows.
 */
export function free3Write(): Promise<Free3WriteResult> {
  return oneAtATime(writeLayout)
}

async function writeLayout(): Promise<Free3WriteResult> {
  const layout = readFree3Layout(settingsStore.get().modules[FREE3_ID]?.config)
  const { settings, errors } = free3LayoutSettings(layout)
  if (errors.length > 0) {
    const first = errors[0]
    throw new Error(`Button ${first.button}, ${first.gesture}: ${first.error}`)
  }

  let result: Free3WriteResult
  const wired = await free3Send(settings)
  if (wired) {
    result = { written: settings.length, link: 'usb', ...wired }
  } else {
    const air = await free3BleSend(settings)
    if (typeof air === 'string') throw new Error(AWAY[air])
    result = { written: settings.length, link: 'bluetooth', ...air }
  }

  settingsStore.patchModuleConfig(FREE3_ID, { [FREE3_WRITTEN_KEY]: serializeFree3Layout(layout) })
  return result
}
