/**
 * Free3 Remote — shared between main (talks to the remote) and the Settings
 * renderer (edits the layout).
 *
 * The HanLinYue Free3 is a three-button Bluetooth remote. Each button has
 * three gestures (click, double click, hold) and the remote stores one key
 * combination per gesture; it then sends that combination as an ordinary
 * keyboard, over Bluetooth or USB. Settings are written as JSON over the
 * remote's USB serial port or its Bluetooth settings service. Protocol and
 * firmware notes: docs/free3-remote.md.
 */

export const FREE3_ID = 'free3-remote'
/** Module config key holding the layout the user edits, as JSON. */
export const FREE3_LAYOUT_KEY = 'layout'
/** Module config key holding the layout last written to the remote, as JSON. */
export const FREE3_WRITTEN_KEY = 'written'

/** USB ids of the remote's composite device (disk + keyboard + serial port). */
export const FREE3_USB_VENDOR_ID = '4c4a'
export const FREE3_USB_PRODUCT_ID = '4155'

export const FREE3_BUTTONS = [1, 2, 3] as const
export type Free3Button = (typeof FREE3_BUTTONS)[number]

/** Gesture names as firmware V0.14 spells them. */
export const FREE3_GESTURES = ['click', 'double', 'long'] as const
export type Free3Gesture = (typeof FREE3_GESTURES)[number]

export const FREE3_GESTURE_LABELS: Record<Free3Gesture, string> = {
  click: 'Click',
  double: 'Double click',
  long: 'Hold'
}

/**
 * Slider position the layout is for. The remote keeps a separate layout for
 * each of its three positions; P ("PC") is the one that acts as a plain
 * keyboard, and the only one whose keyboard can send F13–F24.
 */
export const FREE3_POSITION = 'P'

/** One key combination per gesture, as Electron accelerators; '' = not set. */
export type Free3Layout = Record<Free3Button, Record<Free3Gesture, string>>

export function emptyFree3Layout(): Free3Layout {
  return {
    1: { click: '', double: '', long: '' },
    2: { click: '', double: '', long: '' },
    3: { click: '', double: '', long: '' }
  }
}

function readLayoutValue(raw: unknown): Free3Layout {
  const layout = emptyFree3Layout()
  if (typeof raw !== 'string' || raw.trim() === '') return layout
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return layout
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return layout
  for (const button of FREE3_BUTTONS) {
    const row = (parsed as Record<string, unknown>)[String(button)]
    if (!row || typeof row !== 'object') continue
    for (const gesture of FREE3_GESTURES) {
      const value = (row as Record<string, unknown>)[gesture]
      if (typeof value === 'string') layout[button][gesture] = value.trim()
    }
  }
  return layout
}

/** The layout the user edits, out of the opaque module config bag. */
export function readFree3Layout(values: Record<string, unknown> | undefined): Free3Layout {
  return readLayoutValue(values?.[FREE3_LAYOUT_KEY])
}

/** The layout last written to the remote, or all empty before the first write. */
export function readFree3Written(values: Record<string, unknown> | undefined): Free3Layout {
  return readLayoutValue(values?.[FREE3_WRITTEN_KEY])
}

/** Serialize for storage, leaving out the gestures that are not set. */
export function serializeFree3Layout(layout: Free3Layout): string {
  const out: Record<string, Partial<Record<Free3Gesture, string>>> = {}
  for (const button of FREE3_BUTTONS) {
    const row: Partial<Record<Free3Gesture, string>> = {}
    for (const gesture of FREE3_GESTURES) {
      const value = layout[button][gesture].trim()
      if (value) row[gesture] = value
    }
    if (Object.keys(row).length > 0) out[String(button)] = row
  }
  return JSON.stringify(out)
}

// ---- Key combinations ------------------------------------------------------

export interface Free3Key {
  /** Accelerator spelling shown to the user. */
  label: string
  /** Windows virtual-key code: what the firmware expects in a step's "c". */
  vk: number
  /** `KeyboardEvent.code` of the key; not sent (see `STEP_NAME`). */
  name: string
}

/**
 * Modifiers in the order an accelerator lists them. A plain name is the left
 * key, an R in front the right one. To the firmware a modifier is a key like
 * any other (its key table maps the code to HID usage E0–E7), so it can also
 * be sent on its own.
 */
const MODIFIERS: Free3Key[] = [
  { label: 'Ctrl', vk: 0xa2, name: 'ControlLeft' },
  { label: 'RCtrl', vk: 0xa3, name: 'ControlRight' },
  { label: 'Alt', vk: 0xa4, name: 'AltLeft' },
  { label: 'RAlt', vk: 0xa5, name: 'AltRight' },
  { label: 'Shift', vk: 0xa0, name: 'ShiftLeft' },
  { label: 'RShift', vk: 0xa1, name: 'ShiftRight' },
  { label: 'Super', vk: 0x5b, name: 'MetaLeft' },
  { label: 'RSuper', vk: 0x5c, name: 'MetaRight' }
]

/** Spellings of each left modifier; `l` / `left` and `r` / `right` go in front. */
const MODIFIER_NAMES: Record<string, string[]> = {
  Ctrl: ['ctrl', 'control'],
  Alt: ['alt', 'option'],
  Shift: ['shift'],
  Super: ['super', 'win', 'cmd', 'command', 'meta']
}

/** Lower-case spelling -> modifier label: `ctrl`, `lctrl`, `rightcontrol`, … */
const MODIFIER_ALIASES: Record<string, string> = {}
for (const [label, names] of Object.entries(MODIFIER_NAMES)) {
  for (const name of names) {
    for (const left of ['', 'l', 'left']) MODIFIER_ALIASES[left + name] = label
    for (const right of ['r', 'right']) MODIFIER_ALIASES[right + name] = `R${label}`
  }
}

/** The firmware holds at most this many keys down at once, modifiers included. */
const MAX_KEYS_DOWN = 5

/** Main keys by lower-case accelerator name (aliases included). */
const KEYS: Record<string, Free3Key> = {}

function addKey(label: string, vk: number, name: string, ...aliases: string[]): void {
  const key: Free3Key = { label, vk, name }
  for (const alias of [label, ...aliases]) KEYS[alias.toLowerCase()] = key
}

// F13–F24 exist on no keyboard, which makes them the natural choice for a
// remote: nothing else sends them. Stock firmware cannot send them; the
// patched one (tools/free3/fw) can.
for (let i = 1; i <= 24; i++) addKey(`F${i}`, 0x6f + i, `F${i}`)
for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') addKey(ch, ch.charCodeAt(0), ch.toLowerCase())
for (const ch of '0123456789') addKey(ch, ch.charCodeAt(0), ch)
addKey('Up', 0x26, 'ArrowUp', 'ArrowUp')
addKey('Down', 0x28, 'ArrowDown', 'ArrowDown')
addKey('Left', 0x25, 'ArrowLeft', 'ArrowLeft')
addKey('Right', 0x27, 'ArrowRight', 'ArrowRight')
addKey('Space', 0x20, ' ')
addKey('Return', 0x0d, 'Enter', 'Enter')
addKey('Tab', 0x09, 'Tab')
addKey('Esc', 0x1b, 'Escape', 'Escape')
addKey('Backspace', 0x08, 'Backspace')
addKey('Delete', 0x2e, 'Delete', 'Del')
addKey('Insert', 0x2d, 'Insert', 'Ins')
addKey('Home', 0x24, 'Home')
addKey('End', 0x23, 'End')
addKey('PageUp', 0x21, 'PageUp', 'PgUp')
addKey('PageDown', 0x22, 'PageDown', 'PgDn')
addKey('Pause', 0x13, 'Pause')
addKey('ScrollLock', 0x91, 'ScrollLock')
// Punctuation, by the key's place on a US keyboard. The backquote is left
// out: the firmware turns its code into Shift+` (a tilde) by itself.
addKey(';', 0xba, 'Semicolon')
addKey('=', 0xbb, 'Equal')
addKey(',', 0xbc, 'Comma')
addKey('-', 0xbd, 'Minus')
addKey('.', 0xbe, 'Period')
addKey('/', 0xbf, 'Slash')
addKey('[', 0xdb, 'BracketLeft')
addKey('\\', 0xdc, 'Backslash')
addKey(']', 0xdd, 'BracketRight')
addKey("'", 0xde, 'Quote')

export type Free3ComboParse =
  | {
      ok: true
      /** Canonical accelerator, e.g. `Ctrl+Alt+F13`; '' for an empty input. */
      combo: string
      /** Keys in press order: modifiers first, then the key, if any. Empty for ''. */
      keys: Free3Key[]
    }
  | { ok: false; error: string }

/**
 * Read a key combination written as an accelerator: `F13`, `Ctrl+Alt+F9`,
 * `shift+pagedown`, or modifiers alone: `RCtrl`, `Ctrl+Shift`. Case, spaces
 * and the order of the modifiers do not matter. This is the form the layout
 * is stored in and the form the recorder in Settings hands over.
 */
export function parseFree3Combo(text: string): Free3ComboParse {
  const tokens = text
    .split('+')
    .map((t) => t.trim())
    .filter((t) => t !== '')
  if (tokens.length === 0) return { ok: true, combo: '', keys: [] }

  const modifiers = new Set<string>()
  let main: Free3Key | null = null
  for (const token of tokens) {
    const lower = token.toLowerCase()
    const modifier = MODIFIER_ALIASES[lower]
    if (modifier) {
      modifiers.add(modifier)
      continue
    }
    const key = KEYS[lower]
    if (!key) return { ok: false, error: `Unknown key “${token}”` }
    if (main) return { ok: false, error: 'Only one key besides Ctrl, Alt, Shift and Super' }
    main = key
  }

  const keys = MODIFIERS.filter((m) => modifiers.has(m.label))
  if (main) keys.push(main)
  if (keys.length > MAX_KEYS_DOWN) {
    return { ok: false, error: `At most ${MAX_KEYS_DOWN} keys in one combination` }
  }
  return { ok: true, combo: keys.map((k) => k.label).join('+'), keys }
}

// ---- Recording from the keyboard -------------------------------------------

/**
 * The modifier with this `KeyboardEvent.code`, by its label; null for any
 * other key. The code names the physical key, so it tells left from right.
 */
export function free3ModifierOfCode(code: string): string | null {
  return MODIFIERS.find((m) => m.name === code)?.label ?? null
}

/** `KeyboardEvent.code` of the keys whose code is not their label. */
const CODE_LABELS: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Enter: 'Return',
  NumpadEnter: 'Return',
  Escape: 'Esc',
  Semicolon: ';',
  Equal: '=',
  Comma: ',',
  Minus: '-',
  Period: '.',
  Slash: '/',
  BracketLeft: '[',
  Backslash: '\\',
  BracketRight: ']',
  Quote: "'"
}

/**
 * The key with this `KeyboardEvent.code`, by its label; null when the
 * remote cannot send it. The code names the physical key, so the keyboard
 * layout in use does not matter.
 */
export function free3KeyOfCode(code: string): string | null {
  const plain = /^(?:Key([A-Z])|(?:Digit|Numpad)(\d))$/.exec(code)
  const name = plain ? (plain[1] ?? plain[2]) : (CODE_LABELS[code] ?? code)
  return KEYS[name.toLowerCase()]?.label ?? null
}

/**
 * Keys to offer as buttons next to a recorder: F13–F24, which keyboards do
 * not have, and the three keys a recorder uses itself to cancel and clear.
 */
export const FREE3_OFFERED_KEYS: readonly string[] = [
  ...Array.from({ length: 12 }, (_, i) => `F${i + 13}`),
  'Esc',
  'Backspace',
  'Delete'
]

// ---- Wire format -----------------------------------------------------------

/**
 * What the remote can be asked about itself. The stored layout is read with
 * `free3SlotQuery` instead.
 */
export type Free3Question = 'model' | 'firmware' | 'battery' | 'mac'

/** A query that changes nothing on the remote; `firmware` also wakes the link. */
export function free3Query(question: Free3Question): string {
  return JSON.stringify({ o: 'get', t: question })
}

/** Gesture numbers of the slot query: the order the patch's slot table has them in. */
const SLOT_KINDS: Record<Free3Gesture, number> = { double: 0, long: 1, click: 2 }

/**
 * The query that reads what one gesture of one button stores, for the slider
 * position the remote is at: `{"o":"get","t":"k<button><0 double / 1 long /
 * 2 click>"}`. Only firmware patch v2 (tools/free3/fw) knows it: it answers
 * with the stored setting exactly as it was written - the `set` command
 * itself, a blank in front when the gesture was switched off - or `{}` when
 * the slot holds nothing. Older firmware does not answer at all.
 *
 * With `piece` (firmware patch v4) a digit follows and the answer is that
 * piece of the setting, 128 bytes, or `{}` past its end. This is how it is
 * read over Bluetooth: the remote drops an answer longer than one packet, and
 * on a Mac a packet carries 182 bytes while Cmd+D takes 211.
 */
export function free3SlotQuery(button: Free3Button, gesture: Free3Gesture, piece?: number): string {
  return JSON.stringify({ o: 'get', t: `k${button}${SLOT_KINDS[gesture]}${piece ?? ''}` })
}

/** How many pieces of 128 bytes the longest setting (460 bytes) takes. */
export const FREE3_SLOT_PIECES = 4

/** The setting put together from its pieces in order; null while a piece is missing. */
export function free3JoinPieces(pieces: ReadonlyArray<string | null>): string | null {
  let text = ''
  for (const piece of pieces) {
    if (piece === null) return null
    text += piece
    const end = free3ObjectEnd(text)
    if (end >= 0) return text.slice(0, end)
  }
  return null
}

/**
 * Where the first whole JSON object in `text` ends (the index after its
 * closing brace), or -1 while it is not complete. Braces inside strings do
 * not count.
 */
export function free3ObjectEnd(text: string): number {
  const start = text.indexOf('{')
  if (start < 0) return -1
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}' && --depth === 0) {
      return i + 1
    }
  }
  return -1
}

/** Keys by the Windows virtual-key code a step carries. */
const KEYS_BY_VK = new Map<number, Free3Key>()
for (const key of [...MODIFIERS, ...Object.values(KEYS)]) {
  if (!KEYS_BY_VK.has(key.vk)) KEYS_BY_VK.set(key.vk, key)
}

/**
 * The key combination a stored setting sends, from the answer to
 * `free3SlotQuery`: '' when the slot is empty or the gesture is switched off
 * (stored with a blank in front), null when the setting is something the
 * table cannot show - a preset, a mouse action, a key Runwa does not know,
 * another button or slider position - or the answer is not a setting.
 */
export function free3StoredCombo(
  answer: string,
  button: Free3Button,
  gesture: Free3Gesture
): string | null {
  const end = free3ObjectEnd(answer)
  if (end < 0) return null
  const start = answer.indexOf('{')
  const body = answer.slice(start, end)
  if (body.replace(/\s/g, '') === '{}') return ''
  let stored: Record<string, unknown>
  try {
    const parsed = JSON.parse(body) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    stored = parsed as Record<string, unknown>
  } catch {
    return null
  }
  if (stored.o !== 'set' || stored.k !== button || stored.e !== gesture) return null
  if (stored.s !== undefined && stored.s !== FREE3_POSITION) return null
  // The patch reads a double click or a hold only when its text starts with
  // `{`: one stored with a blank in front is switched off (free3ClearMessage).
  // A click is read by stock code either way.
  if (gesture !== 'click' && start > 0) return ''
  if (stored.m !== 'keyboard' || !Array.isArray(stored.v)) return null
  const labels: string[] = []
  for (const step of stored.v as unknown[]) {
    if (!step || typeof step !== 'object') return null
    const { t, c } = step as { t?: unknown; c?: unknown }
    if (t !== 'down') continue
    const key = typeof c === 'number' ? KEYS_BY_VK.get(c) : undefined
    if (!key) return null
    labels.push(key.label)
  }
  if (labels.length === 0) return null
  const parsed = parseFree3Combo(labels.join('+'))
  return parsed.ok ? parsed.combo : null
}

/** How long the keys stay down, in ms. */
const HOLD_MS = 30
/** Pause after every other press and release, in ms. */
const GAP_MS = 10

/**
 * The key name `k` of the first step. The key pressed comes from `c`, but the
 * firmware also takes the name of the first step, without checking that there
 * is one, to tell its own media keys ("AudioVolumeUp" and the like) apart -
 * at a press, and for every click each time it switches on over Bluetooth
 * (app 0x1b3aa). Without a name the remote does not start in that position at
 * all (2026-12-22, #225). Any text that is not a media key does; one letter
 * keeps five keys within one Bluetooth packet.
 */
const STEP_NAME = 'x'

/**
 * The steps of one key combination: press the keys in order, hold, release
 * them in reverse - with a `wait` after every press and every release but
 * the last one, which ends the macro anyway.
 *
 * The firmware's parser (app 0x19374) puts element i of `v` into macro step
 * i/2 and expects pairs "action, wait": two actions in a row land in the
 * same step and the second overwrites the first, and a step without a wait
 * ends the macro (executor 0x1972e). Without the waits Ctrl+D came out as a
 * held bare d. The first step also carries a name, see `STEP_NAME`.
 */
export function free3Steps(keys: readonly Free3Key[]): Array<Record<string, string | number>> {
  const steps: Array<Record<string, string | number>> = []
  keys.forEach((k, i) => {
    steps.push(i === 0 ? { t: 'down', k: STEP_NAME, c: k.vk } : { t: 'down', c: k.vk })
    steps.push({ t: 'wait', ms: i === keys.length - 1 ? HOLD_MS : GAP_MS })
  })
  for (const k of [...keys].reverse()) {
    steps.push({ t: 'up', c: k.vk })
    steps.push({ t: 'wait', ms: GAP_MS })
  }
  // The last release needs no pause: a step without one is sent, then ends
  // the macro. Dropping it keeps five keys within 460 bytes.
  steps.pop()
  return steps
}

/** The `set` command that stores one key combination. */
export function free3SetMessage(
  button: Free3Button,
  gesture: Free3Gesture,
  keys: readonly Free3Key[]
): string {
  return JSON.stringify({
    o: 'set',
    s: FREE3_POSITION,
    k: button,
    m: 'keyboard',
    e: gesture,
    v: free3Steps(keys),
    r: 1
  })
}

/**
 * The command that switches a double click or a hold off.
 *
 * The protocol has no "delete": the remote stores whatever `set` it gets.
 * But it stores the text as received and its JSON parser skips leading
 * blanks, while the patched firmware (tools/free3/fw) treats a stored
 * gesture as present only when the text starts with `{`. So a valid
 * setting sent with a blank in front is stored and then counts as "no
 * setting": the button stops waiting for that gesture. The key inside is
 * never sent; F24 is there because a setting without a key is not known to
 * be accepted.
 *
 * A click cannot be switched off this way: the click is read by stock code,
 * which parses the stored text whatever it starts with.
 */
export function free3ClearMessage(button: Free3Button, gesture: 'double' | 'long'): string {
  return ' ' + free3SetMessage(button, gesture, [KEYS.f24])
}

/** A USB packet of the remote carries at most this many bytes. */
const PACKET_BYTES = 64
const CHUNK_BYTES = 55

/**
 * Split a message into the packets to send. Up to 64 bytes go as they are;
 * longer ones are cut into 55-byte chunks, each prefixed `S<d>[i/n]`. The
 * firmware reads only i and n — `<d>` must be there and must be one
 * character. Messages are plain ASCII, so characters are bytes.
 */
export function free3Frames(message: string): string[] {
  if (message.length <= PACKET_BYTES) return [message]
  const total = Math.ceil(message.length / CHUNK_BYTES)
  const frames: string[] = []
  for (let i = 0; i < total; i++) {
    frames.push(`S1[${i + 1}/${total}]` + message.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES))
  }
  return frames
}

/** The remote assembles a message in a buffer of 1024 bytes. */
const WHOLE_BYTES = 1023
/** The packet size a cut message was sent with over Bluetooth and stored. */
const BLE_CUT_BYTES = 55

/**
 * The packets to send a message over Bluetooth, where one write carries at
 * most `limit` bytes (a few hundred on a normal connection).
 *
 * A message that fits goes whole, in one packet. The remote answers only a
 * message that came whole, and a whole message cannot be spoiled by a
 * button press: a press reads its setting into the same buffer the remote
 * assembles a cut message in. A message that does not fit is cut as on
 * USB, each packet - prefix included - within 55 bytes or `limit`,
 * whichever is smaller.
 */
export function free3BleFrames(message: string, limit: number): string[] {
  if (message.length <= Math.min(limit, WHOLE_BYTES)) return [message]
  const size = Math.min(limit, BLE_CUT_BYTES)
  // The prefix grows with the number of packets, so the count is tried upwards.
  for (let total = 2; total < 1000; total++) {
    const chunk = size - `S1[${total}/${total}]`.length
    if (chunk < 1) break
    const parts = Math.ceil(message.length / chunk)
    if (parts <= total) {
      return Array.from(
        { length: parts },
        (_, i) => `S1[${i + 1}/${parts}]` + message.slice(i * chunk, (i + 1) * chunk)
      )
    }
  }
  throw new Error('The Bluetooth connection carries too little in one packet.')
}

export interface Free3Setting {
  button: Free3Button
  gesture: Free3Gesture
  /** Canonical accelerator; '' when the gesture is being switched off. */
  combo: string
  /** The command to send for it. */
  message: string
}

export interface Free3LayoutError {
  button: Free3Button
  gesture: Free3Gesture
  error: string
}

/**
 * Turn a layout into the commands to send: a `set` for every gesture that
 * has a combination, and a switch-off for every double click and hold that
 * has none. A click that is not set produces nothing — the remote keeps the
 * click it has.
 */
export function free3LayoutSettings(layout: Free3Layout): {
  settings: Free3Setting[]
  errors: Free3LayoutError[]
} {
  const settings: Free3Setting[] = []
  const errors: Free3LayoutError[] = []
  for (const button of FREE3_BUTTONS) {
    for (const gesture of FREE3_GESTURES) {
      const parsed = parseFree3Combo(layout[button][gesture])
      if (!parsed.ok) {
        errors.push({ button, gesture, error: parsed.error })
      } else if (parsed.keys.length > 0) {
        settings.push({
          button,
          gesture,
          combo: parsed.combo,
          message: free3SetMessage(button, gesture, parsed.keys)
        })
      } else if (gesture !== 'click') {
        settings.push({ button, gesture, combo: '', message: free3ClearMessage(button, gesture) })
      }
    }
  }
  return { settings, errors }
}

// ---- The layout read from the remote ---------------------------------------

/**
 * What the remote stores for each gesture, as far as it could be read: a
 * combination, '' for none, null where the slot could not be read or holds
 * something the table cannot show.
 */
export type Free3Stored = Record<Free3Button, Record<Free3Gesture, string | null>>

/**
 * Take what was read from the remote into the module config: the remote is
 * the truth. Every gesture that was read becomes the "written" value; it
 * also replaces the value in the table unless that one is an edit still
 * waiting to be written (it differs from what this computer wrote last).
 * Returns the config values to change, or null when nothing changes.
 */
export function adoptFree3Stored(
  values: Record<string, unknown> | undefined,
  stored: Free3Stored
): Record<string, string> | null {
  const layout = readFree3Layout(values)
  const written = readFree3Written(values)
  const nextLayout = emptyFree3Layout()
  const nextWritten = emptyFree3Layout()
  for (const button of FREE3_BUTTONS) {
    for (const gesture of FREE3_GESTURES) {
      const read = stored[button][gesture]
      // An empty click is never written, so it never waits: it shows the remote's.
      const mine = layout[button][gesture]
      const waiting = mine !== written[button][gesture] && (gesture !== 'click' || mine !== '')
      nextWritten[button][gesture] = read ?? written[button][gesture]
      nextLayout[button][gesture] = read === null || waiting ? mine : read
    }
  }
  const out: Record<string, string> = {}
  const layoutText = serializeFree3Layout(nextLayout)
  const writtenText = serializeFree3Layout(nextWritten)
  if (layoutText !== serializeFree3Layout(layout)) out[FREE3_LAYOUT_KEY] = layoutText
  if (writtenText !== serializeFree3Layout(written)) out[FREE3_WRITTEN_KEY] = writtenText
  return Object.keys(out).length > 0 ? out : null
}

// ---- IPC results -----------------------------------------------------------

/** How the remote is reached. The cable wins when both are there. */
export type Free3Link = 'usb' | 'bluetooth'

/**
 * Why the remote is out of reach over Bluetooth: this system has no
 * Bluetooth path (only Windows and macOS have one), the remote is not paired
 * with this computer, or it is paired but not connected to it now - asleep,
 * switched off or connected to another computer.
 */
export type Free3Away = 'unsupported' | 'not_paired' | 'not_connected'

export interface Free3Status {
  /** True when the remote answered, on a USB cable or over Bluetooth. */
  connected: boolean
  /** How it answered. */
  link?: Free3Link
  /** When it is not connected: why Bluetooth did not reach it either. */
  bluetooth?: Free3Away
  /** Serial port it was found on, e.g. `COM7`; only on a cable. */
  port?: string
  /** Firmware version it reported, e.g. `V0.14`. */
  firmware?: string
  /** Model name it reported, e.g. `Free 3`. */
  model?: string
  /** Battery charge it reported, in percent. */
  battery?: number
  /** Its Bluetooth address as it prints it, e.g. `AA-BB-CC-DD-EE-FF`. */
  address?: string
  /**
   * True when the layout was read from the device (firmware patch v4) and
   * taken into the table; false when the firmware cannot report it.
   */
  layoutRead?: boolean
  /** Why it could not be reached, when it is there but did not answer. */
  error?: string
}

export interface Free3WriteResult {
  /** How many gesture settings were sent. */
  written: number
  /** How they were sent. */
  link: Free3Link
  /** The serial port, when they went over the cable. */
  port?: string
  firmware: string
}
