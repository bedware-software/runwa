import { app } from 'electron'
import path from 'path'
import {
  FREE3_BUTTONS,
  FREE3_GESTURES,
  emptyFree3Layout,
  FREE3_SLOT_PIECES,
  free3BleFrames,
  free3JoinPieces,
  free3Query,
  free3SlotQuery,
  free3StoredCombo,
  type Free3Away,
  type Free3Question,
  type Free3Setting,
  type Free3Stored
} from '@shared/free3-remote'

/**
 * The remote over Bluetooth: the same commands as on the cable, written to
 * its settings service while the system holds a connection to it; with
 * firmware patch v4 the stored layout is read the same way, in pieces.
 *
 * Windows and macOS: the exchange itself is `bleGattExchange` of the
 * native addon (native/src/ble_win.rs, native/src/ble_mac.rs). Elsewhere the
 * remote counts as out of reach and the cable is the way. Nothing here pairs
 * the remote or wakes it: it has to be paired in the system's Bluetooth
 * settings and awake. On macOS the first exchange asks for Bluetooth access
 * (NSBluetoothAlwaysUsageDescription in electron-builder.yml).
 */

/** The name the remote is paired under starts with this (`Free3-P`). */
const NAME = 'Free3'
/** Its settings service, the characteristic that takes commands and the one that answers. */
const SERVICE = 0xae30
const COMMANDS = 0xae01
const ANSWERS = 0xae02

/** How long one answer is waited for. */
const ANSWER_MS = 1000
/** Time the remote gets to store a setting before the next one is sent. */
const STORE_MS = 800
/** Pause between the packets of a message that had to be cut. */
const PACKET_GAP_MS = 150
/** An answer about the device is one notification with one flat JSON object: it ends with a `}`. */
const ANSWER_END = 0x7d

interface GattStep {
  data: Buffer
  replyMs?: number
  replyEnd?: number
  replyRequired?: boolean
  pauseMs?: number
}

interface GattRequest {
  namePrefix: string
  service: number
  write: number
  notify: number
  steps: GattStep[]
}

interface GattResult {
  status: string
  name?: string
  maxWrite?: number
  replies: Array<{ step: number; data: Buffer }>
  detail?: string
}

type Exchange = (request: GattRequest) => Promise<GattResult>

let exchange: Exchange | null | undefined

/**
 * The addon's exchange, or null where there is none. A missing or older
 * addon must not take the cable path down with it, so it only means "no
 * Bluetooth here".
 */
function loadExchange(): Exchange | null {
  if (exchange !== undefined) return exchange
  exchange = null
  if (process.platform !== 'win32' && process.platform !== 'darwin') return exchange
  const nativePath = app.isPackaged
    ? path.join(process.resourcesPath, 'native')
    : path.join(app.getAppPath(), 'native')
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const addon = require(nativePath) as { bleGattExchange?: Exchange }
    if (typeof addon.bleGattExchange === 'function') exchange = addon.bleGattExchange
    else console.warn('[free3-remote] the native addon has no Bluetooth exchange')
  } catch (err) {
    console.warn('[free3-remote] no Bluetooth: the native addon did not load:', err)
  }
  return exchange
}

interface Message {
  text: string
  /** Set when the message is a question: its answer is collected. */
  question?: Free3Question
  /** Set when the answer is a piece of a stored setting: one notification, taken as it is. */
  piece?: boolean
  /** Stop the exchange when the question gets no answer. */
  required?: boolean
  /** Pause after the message. */
  pauseMs?: number
}

/** What an exchange gave: the answer to each message (null where none), or why it did not take place. */
type Outcome =
  | { away: Free3Away }
  | { answers: Array<string | null>; complete: boolean }

function answerOf(question: Free3Question, received: string): string | null {
  const start = received.indexOf('{')
  const end = received.indexOf('}', start)
  if (start < 0 || end < 0) return null
  try {
    const answer = JSON.parse(received.slice(start, end + 1)) as { t?: unknown; v?: unknown }
    const ours = answer.t === undefined || answer.t === question
    return ours && typeof answer.v === 'string' ? answer.v : null
  } catch {
    return null
  }
}

async function talk(messages: readonly Message[]): Promise<Outcome> {
  const run = loadExchange()
  if (!run) return { away: 'unsupported' }

  // The size of a packet is known only once the connection is looked at, so
  // the first try sends every message whole; the second one cuts to fit.
  let limit = Number.MAX_SAFE_INTEGER
  for (let attempt = 0; ; attempt++) {
    const steps: GattStep[] = []
    /** For each message, the step that carries its last packet. */
    const lastStep: number[] = []
    for (const message of messages) {
      const frames = free3BleFrames(message.text, limit)
      if ((message.question !== undefined || message.piece) && frames.length > 1) {
        throw new Error('The Bluetooth connection carries too little in one packet.')
      }
      frames.forEach((frame, i) => {
        const last = i === frames.length - 1
        // The remote answers only a question that came in one packet.
        const asks = message.question !== undefined || message.piece === true
        steps.push({
          data: Buffer.from(frame, 'latin1'),
          replyMs: asks ? ANSWER_MS : undefined,
          replyEnd: message.question !== undefined ? ANSWER_END : undefined,
          replyRequired: asks && message.required === true,
          pauseMs: last ? message.pauseMs : PACKET_GAP_MS
        })
      })
      lastStep.push(steps.length - 1)
    }

    const result = await run({
      namePrefix: NAME,
      service: SERVICE,
      write: COMMANDS,
      notify: ANSWERS,
      steps
    })

    switch (result.status) {
      case 'ok':
      case 'no_answer': {
        const answers = messages.map((message, i) => {
          if (!message.question && !message.piece) return null
          const received = result.replies
            .filter((reply) => reply.step === lastStep[i])
            .map((reply) => reply.data.toString('latin1'))
            .join('')
          if (message.piece) return received || null
          return message.question ? answerOf(message.question, received) : null
        })
        return { answers, complete: result.status === 'ok' }
      }
      case 'too_long':
        if (attempt === 0 && result.maxWrite) {
          limit = result.maxWrite
          continue
        }
        throw new Error('The Bluetooth connection carries too little in one packet.')
      case 'unsupported':
      case 'not_paired':
      case 'not_connected':
        return { away: result.status }
      case 'no_service':
        throw new Error(
          `${result.name ?? 'The paired device'} has no settings service over Bluetooth. Plug it in with a USB cable.`
        )
      case 'dropped':
        throw new Error(
          'The Bluetooth connection to the device was lost. Press a button on it and try again.'
        )
      default:
        throw new Error(`Bluetooth: ${result.detail || result.status}`)
    }
  }
}

const SILENT =
  'The device is connected over Bluetooth but does not answer. Press a button on it and try again.'

export interface Free3BleDevice {
  /** Firmware version it reported, e.g. `V0.14`. */
  firmware: string
  model?: string
  /** Battery charge in percent. */
  battery?: number
  /** Bluetooth address as the remote prints it. */
  address?: string
  /** The layout it stores; over Bluetooth only firmware patch v4 can report it. */
  stored?: Free3Stored
}

/**
 * What the remote says about itself over Bluetooth, or why it is out of
 * reach. As on the cable, only the firmware version is required: it is what
 * proves the link works.
 */
export async function free3BleProbe(): Promise<Free3BleDevice | Free3Away> {
  const slots = FREE3_BUTTONS.flatMap((button) =>
    FREE3_GESTURES.map((gesture) => ({ button, gesture }))
  )
  const outcome = await talk([
    { text: free3Query('firmware'), question: 'firmware', required: true },
    { text: free3Query('model'), question: 'model' },
    { text: free3Query('battery'), question: 'battery' },
    { text: free3Query('mac'), question: 'mac' },
    // The layout: the first piece of every slot. Firmware without patch v4
    // does not answer the first one, and the exchange stops there instead of
    // waiting on all nine.
    ...slots.map(({ button, gesture }, i) => ({
      text: free3SlotQuery(button, gesture, 0),
      piece: true,
      required: i === 0
    }))
  ])
  if ('away' in outcome) return outcome.away
  const [firmware, model, battery, address, ...answers] = outcome.answers
  if (!firmware) throw new Error(SILENT)
  const device: Free3BleDevice = { firmware }
  if (model) device.model = model
  if (battery && /^\d{1,3}$/.test(battery)) device.battery = Number(battery)
  if (address) device.address = address
  if (answers[0] !== null && answers[0] !== undefined) {
    const pieces = slots.map((_, i) => [answers[i] ?? null])
    // The rest of the settings that did not end within their first piece.
    const rest = slots.flatMap(({ button, gesture }, i) =>
      pieces[i][0] !== null && free3JoinPieces(pieces[i]) === null
        ? Array.from({ length: FREE3_SLOT_PIECES - 1 }, (_, n) => ({
            slot: i,
            text: free3SlotQuery(button, gesture, n + 1)
          }))
        : []
    )
    if (rest.length > 0) {
      const more = await talk(rest.map(({ text }) => ({ text, piece: true })))
      if (!('away' in more)) rest.forEach(({ slot }, i) => pieces[slot].push(more.answers[i]))
    }
    const stored: Free3Stored = emptyFree3Layout()
    slots.forEach(({ button, gesture }, i) => {
      const answer = free3JoinPieces(pieces[i])
      stored[button][gesture] = answer ? free3StoredCombo(answer, button, gesture) : null
    })
    device.stored = stored
  }
  return device
}

/**
 * Send the settings one after another over Bluetooth; the reason instead
 * when the remote is out of reach. Nothing is sent to a remote that does
 * not answer first. It does not acknowledge a setting, so the check is the
 * same as on the cable: it still answers afterwards - and since it takes
 * packets in order, that answer comes after every setting was taken.
 */
export async function free3BleSend(
  settings: readonly Free3Setting[]
): Promise<{ firmware: string } | Free3Away> {
  const outcome = await talk([
    { text: free3Query('firmware'), question: 'firmware', required: true },
    ...settings.map((setting) => ({ text: setting.message, pauseMs: STORE_MS })),
    { text: free3Query('firmware'), question: 'firmware', required: true }
  ])
  if ('away' in outcome) return outcome.away
  const firmware = outcome.answers[0]
  if (!firmware) throw new Error(SILENT)
  if (!outcome.complete || !outcome.answers[outcome.answers.length - 1]) {
    throw new Error(
      'The device stopped answering while the layout was being written. Press a button on it and write again.'
    )
  }
  return { firmware }
}
