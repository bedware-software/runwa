import type { SerialPort } from 'serialport'
import {
  FREE3_BUTTONS,
  FREE3_GESTURES,
  FREE3_USB_PRODUCT_ID,
  FREE3_USB_VENDOR_ID,
  emptyFree3Layout,
  free3Frames,
  free3ObjectEnd,
  free3Query,
  free3SlotQuery,
  free3StoredCombo,
  type Free3Question,
  type Free3Setting,
  type Free3Stored
} from '@shared/free3-remote'

/**
 * The USB serial port (CDC) of a Free3 remote: finds it by the remote's USB
 * ids, asks what it says about itself, reads the layout it stores (firmware
 * patch v2), sends settings.
 *
 * The port is opened for one operation and closed again, so the remote is
 * never held: other tools can use it between operations. Nothing here
 * touches Electron or the settings store.
 */

/** Pause between the packets of one message. */
const PACKET_GAP_MS = 50
/** Time the remote gets to store a setting before the next one is sent. */
const STORE_MS = 800
/** How long one answer is waited for. */
const ANSWER_MS = 600
/** See `wake`. */
const WAKE_TRIES = 5

export interface Free3Port {
  /** Serial port the remote is on, e.g. `COM7`. */
  port: string
  /** Firmware version it reported, e.g. `V0.14`. */
  firmware: string
}

/** The port plus what else the remote says about itself; a part it did not answer is left out. */
export interface Free3Device extends Free3Port {
  /** Model name, e.g. `Free 3`. */
  model?: string
  /** Battery charge in percent. */
  battery?: number
  /** Bluetooth address as the remote prints it, e.g. `AA-BB-CC-DD-EE-FF`. */
  address?: string
  /** The layout it stores; only firmware patch v2 and later can report it. */
  stored?: Free3Stored
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** One operation at a time: two opens of the same port would fail. */
let queue: Promise<unknown> = Promise.resolve()

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => undefined)
  return run
}

/**
 * The serial port library is native. Loading it on first use keeps a
 * broken or missing binary from affecting anything but this module.
 */
async function loadSerialPort(): Promise<typeof SerialPort> {
  const mod = await import('serialport')
  // Loaded as CommonJS: depending on the loader the class is a named export
  // or sits on the default one.
  const fallback = (mod as { default?: { SerialPort?: typeof SerialPort } }).default
  const Serial = mod.SerialPort ?? fallback?.SerialPort
  if (!Serial) throw new Error('The serial port library did not load.')
  return Serial
}

async function findPort(Serial: typeof SerialPort): Promise<string | null> {
  const ports = await Serial.list()
  const hit = ports.find(
    (p) =>
      p.vendorId?.toLowerCase() === FREE3_USB_VENDOR_ID &&
      p.productId?.toLowerCase() === FREE3_USB_PRODUCT_ID
  )
  if (!hit) return null
  // macOS lists the dial-in device (tty.*), which waits for a carrier
  // signal the remote never raises; the call-out device (cu.*) does not.
  return process.platform === 'darwin' ? hit.path.replace('/dev/tty.', '/dev/cu.') : hit.path
}

class Link {
  private readonly port: SerialPort
  private received = ''

  constructor(port: SerialPort) {
    this.port = port
    port.on('data', (chunk: Buffer) => {
      this.received += chunk.toString('latin1')
    })
    // Without a listener a late port error would be an uncaught exception.
    port.on('error', () => undefined)
  }

  private write(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.port.write(Buffer.from(text, 'latin1'), (err) => {
        if (err) reject(err)
        else this.port.drain((drainErr) => (drainErr ? reject(drainErr) : resolve()))
      })
    })
  }

  /** Send one message, packet by packet. */
  async send(message: string): Promise<void> {
    for (const frame of free3Frames(message)) {
      await this.write(frame)
      await sleep(PACKET_GAP_MS)
    }
  }

  /**
   * Ask the remote one thing about itself; null when no answer comes in
   * time. Every answer is a string: `{"o":"getresult","t":"battery","v":"85"}`.
   */
  async ask(question: Free3Question): Promise<string | null> {
    this.received = ''
    await this.write(free3Query(question))
    const deadline = Date.now() + ANSWER_MS
    while (Date.now() < deadline) {
      const end = this.received.indexOf('}')
      if (end >= 0) {
        const start = this.received.indexOf('{')
        try {
          const answer = JSON.parse(this.received.slice(start, end + 1)) as {
            t?: unknown
            v?: unknown
          }
          // A late answer to an earlier question is not the one waited for.
          const ours = answer.t === undefined || answer.t === question
          if (ours && typeof answer.v === 'string') return answer.v
        } catch {
          // Not an answer of ours; keep waiting.
        }
        this.received = this.received.slice(end + 1)
      }
      await sleep(20)
    }
    return null
  }

  /**
   * Send a query whose answer is a whole JSON object of any length (the
   * stored setting of a slot); its text, or null when none comes in time.
   *
   * An answer whose length is a multiple of 64 bytes (a USB packet) stays in
   * the remote until it sends the next one: it does not close such a transfer
   * with an empty packet. So when nothing comes, ask for the firmware version
   * as well: a stuck answer comes out in front of it.
   */
  async askObject(query: string): Promise<string | null> {
    this.received = ''
    await this.write(query)
    for (const nudged of [false, true]) {
      if (nudged) await this.write(free3Query('firmware'))
      const deadline = Date.now() + ANSWER_MS
      while (Date.now() < deadline) {
        const end = free3ObjectEnd(this.received)
        if (end < 0) {
          await sleep(20)
          continue
        }
        const answer = this.received.slice(0, end)
        if (!answer.includes('"getresult"')) return answer
        // The version came first: there was no answer to the query. Without
        // the extra question it is a late answer to an earlier one.
        if (nudged) return null
        this.received = this.received.slice(end)
      }
    }
    return null
  }

  /**
   * The layout the remote stores, slot by slot; null when its firmware
   * cannot report it (patch v1 and stock do not answer the slot query).
   */
  async readStored(): Promise<Free3Stored | null> {
    const stored: Free3Stored = emptyFree3Layout()
    for (const button of FREE3_BUTTONS) {
      for (const gesture of FREE3_GESTURES) {
        const answer = await this.askObject(free3SlotQuery(button, gesture))
        if (answer === null) {
          // The first one decides whether the firmware knows the query at all.
          if (button === 1 && gesture === FREE3_GESTURES[0]) return null
          stored[button][gesture] = null
        } else {
          stored[button][gesture] = free3StoredCombo(answer, button, gesture)
        }
      }
    }
    return stored
  }

  /**
   * Make the freshly opened port usable; returns the firmware version.
   *
   * After a port is opened again, the first packet to the remote and its
   * first answer can both be lost: the first query goes unanswered, the
   * second is handled but its answer is lost, the third works (it looks
   * like the computer restarts its USB packet counters on open and the
   * remote does not). A setting sent first would lose its first packet.
   * So ask for the firmware version, which changes nothing, until an
   * answer comes.
   */
  async wake(): Promise<string> {
    for (let i = 0; i < WAKE_TRIES; i++) {
      const firmware = await this.ask('firmware')
      if (firmware !== null) return firmware
    }
    throw new Error(
      'The device is plugged in but does not answer. Unplug the cable and plug it back in.'
    )
  }
}

function open(port: SerialPort): Promise<void> {
  return new Promise((resolve, reject) => port.open((err) => (err ? reject(err) : resolve())))
}

function close(port: SerialPort): Promise<void> {
  return new Promise((resolve) => (port.isOpen ? port.close(() => resolve()) : resolve()))
}

function readableOpenError(err: unknown, path: string): Error {
  const message = err instanceof Error ? err.message : String(err)
  if (/access denied|resource busy|EBUSY|EACCES/i.test(message)) {
    return new Error(`${path} is in use by another program. Close it and try again.`)
  }
  return new Error(`Could not open ${path}: ${message}`)
}

/**
 * Open the remote's port, wake the link, run `task`, close the port.
 * Resolves to null when no remote is plugged in.
 */
async function withRemote<T>(task: (link: Link, info: Free3Port) => Promise<T>): Promise<T | null> {
  const Serial = await loadSerialPort()
  const path = await findPort(Serial)
  if (!path) return null
  const port = new Serial({ path, baudRate: 460800, autoOpen: false })
  try {
    await open(port)
  } catch (err) {
    throw readableOpenError(err, path)
  }
  try {
    // Some systems send nothing until the terminal-ready line is raised.
    await new Promise<void>((resolve) => port.set({ dtr: true, rts: true }, () => resolve()))
    const link = new Link(port)
    const firmware = await link.wake()
    return await task(link, { port: path, firmware })
  } finally {
    await close(port)
  }
}

/**
 * Where the remote is and what it says about itself; null when it is not
 * plugged in. Only the firmware version is required: it is what proves the
 * link works.
 */
export function free3Probe(): Promise<Free3Device | null> {
  return serialized(() =>
    withRemote(async (link, info) => {
      const device: Free3Device = { ...info }
      const model = await link.ask('model')
      if (model) device.model = model
      // The charge comes as decimal digits, 0–100.
      const battery = await link.ask('battery')
      if (battery !== null && /^\d{1,3}$/.test(battery)) device.battery = Number(battery)
      const address = await link.ask('mac')
      if (address) device.address = address
      const stored = await link.readStored()
      if (stored) device.stored = stored
      return device
    })
  )
}

/**
 * Send the settings one after another; null when the remote is not plugged
 * in. The remote does not acknowledge a setting, so the only check is that
 * it still answers afterwards.
 */
export function free3Send(settings: readonly Free3Setting[]): Promise<Free3Port | null> {
  return serialized(() =>
    withRemote(async (link, info) => {
      for (const setting of settings) {
        await link.send(setting.message)
        // It needs a moment to store one before the next arrives.
        await sleep(STORE_MS)
      }
      if ((await link.ask('firmware')) === null) {
        throw new Error(
          'The device stopped answering while the layout was being written. Unplug the cable, plug it back in and write again.'
        )
      }
      return info
    })
  )
}
