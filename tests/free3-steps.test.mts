import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  free3BleFrames,
  free3ClearMessage,
  free3LayoutSettings,
  free3SetMessage,
  parseFree3Combo,
  type Free3Button,
  type Free3Gesture,
  type Free3Key,
  type Free3Layout
} from '../src/shared/free3-remote.ts'

// ---- A model of the firmware (V0.14, patched) ------------------------------
//
// Parser, app 0x19374: element i of `v` goes into macro step i/2. A `wait`
// sets the step's pause; any other element sets the step's action, so two
// actions in a row overwrite each other. A press takes the next of the five
// key slots, counted over all presses in `v`; a release frees the slot of
// the last press of the same code.
//
// Executor, app 0x1972e: runs the steps in order. Each action changes one
// slot and sends a keyboard report: id 01, modifier byte (always 00 - the
// executor keeps modifiers in key slots), reserved, six key slots. A step
// without a pause ends the macro.
//
// Name of the first step: a press (app 0x1a250, 0x1a398, 0x1a498) and the
// start of Bluetooth when the remote switches on (app 0x1b3aa, all three
// clicks of the slider's position) compare v[0].k with the media key names
// and do not check that it is there. Without it the firmware reads through a
// null pointer. Seen on the remote on 2026-12-22 (#225): it did not switch on.

interface Step {
  action?: { up: boolean; hid: number; slot: number }
  ms?: number
}

/** VK -> HID usage, for the keys these tests use (the firmware's table at app 0x29fd4). */
function hidOf(vk: number): number {
  const modifiers: Record<number, number> = {
    0xa2: 0xe0, 0xa0: 0xe1, 0xa4: 0xe2, 0x5b: 0xe3,
    0xa3: 0xe4, 0xa1: 0xe5, 0xa5: 0xe6, 0x5c: 0xe7
  }
  if (vk in modifiers) return modifiers[vk]
  if (vk >= 0x41 && vk <= 0x5a) return 0x04 + vk - 0x41
  if (vk >= 0x70 && vk <= 0x7b) return 0x3a + vk - 0x70 // F1-F12
  if (vk >= 0x7c && vk <= 0x87) return 0x68 + vk - 0x7c // F13-F24, patched table
  const other: Record<number, number> = { 0x0d: 0x28, 0x1b: 0x29, 0x08: 0x2a, 0x2e: 0x4c }
  if (vk in other) return other[vk]
  throw new Error(`no HID usage for VK ${vk} in the model`)
}

const MEDIA_KEYS = [
  'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute', 'MediaTrackPrevious', 'MediaTrackNext', 'MediaStop'
]

/** The firmware's look at the first step's name; throws where it reads through a null pointer. */
function firstStepIsMediaKey(message: string): boolean {
  const name = JSON.parse(message.trimStart()).v[0].k as string | undefined
  if (typeof name !== 'string') throw new Error('null pointer: the first step has no name')
  return MEDIA_KEYS.includes(name)
}

function parse(message: string): Step[] {
  const { v } = JSON.parse(message.trimStart()) as { v: Array<{ t: string; c?: number; ms?: number }> }
  const steps: Step[] = []
  const slotOf = new Map<number, number>()
  let presses = 0
  v.forEach((el, i) => {
    const step = (steps[i >> 1] ??= {})
    if (el.t === 'wait') {
      step.ms = el.ms
    } else if (el.t === 'down') {
      const slot = presses++
      slotOf.set(el.c!, slot)
      step.action = { up: false, hid: hidOf(el.c!), slot }
    } else if (el.t === 'up') {
      step.action = { up: true, hid: hidOf(el.c!), slot: slotOf.get(el.c!) ?? 0 }
    }
  })
  return steps
}

const hex = (bytes: number[]): string =>
  bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')

/** The keyboard reports the remote sends for a stored setting. */
function execute(message: string): string[] {
  const slots = [0, 0, 0, 0, 0, 0]
  const reports: string[] = []
  for (const step of parse(message)) {
    if (step.action) {
      slots[step.action.slot] = step.action.up ? 0 : step.action.hid
      reports.push(hex([0x01, 0x00, 0x00, ...slots]))
    }
    if (!step.ms) break
  }
  return reports
}

/** Reports as the keys held in each, e.g. ['Ctrl', 'Ctrl+D', 'Ctrl', '']. */
function held(message: string): string[] {
  const names: Record<string, string> = {
    e0: 'Ctrl', e1: 'Shift', e2: 'Alt', e3: 'Super', e4: 'RCtrl', e5: 'RShift', e6: 'RAlt', e7: 'RSuper',
    '07': 'D', '06': 'C', '28': 'Return', '29': 'Esc', '73': 'F24', '68': 'F13', '3d': 'F4'
  }
  return execute(message).map((report) =>
    report
      .split(' ')
      .slice(3)
      .filter((b) => b !== '00')
      .map((b) => names[b] ?? b)
      .join('+')
  )
}

function keysOf(combo: string): Free3Key[] {
  const parsed = parseFree3Combo(combo)
  assert.ok(parsed.ok, combo)
  return parsed.keys
}

const set = (combo: string, gesture: Free3Gesture = 'click', button: Free3Button = 1): string =>
  free3SetMessage(button, gesture, keysOf(combo))

/** The format Runwa sent before: all presses, one wait, all releases. */
function oldSetMessage(combo: string): string {
  const keys = keysOf(combo)
  const v: Array<Record<string, string | number>> = keys.map((k) => ({ t: 'down', k: k.name, c: k.vk }))
  v.push({ t: 'wait', ms: 30 })
  for (const k of [...keys].reverse()) v.push({ t: 'up', k: k.name, c: k.vk })
  return JSON.stringify({ o: 'set', s: 'P', k: 1, m: 'keyboard', e: 'click', v, r: 1 })
}

// ---- The model against what keyprobe-mac saw -------------------------------

test('the model on the old format gives what keyprobe-mac saw: a bare d, never released', () => {
  for (const combo of ['Ctrl+D', 'Alt+D', 'Super+D']) {
    assert.deepEqual(execute(oldSetMessage(combo)), ['01 00 00 00 07 00 00 00 00'], combo)
  }
})

test('the model on the old format: a single key was fine, which is why F13 worked', () => {
  assert.deepEqual(held(oldSetMessage('F13')), ['F13', ''])
})

test('the model on the old format: Ctrl+Alt+Shift+F9 of 2026-12-03 left one key held', () => {
  const reports = held(oldSetMessage('Ctrl+Alt+Shift+F9'))
  assert.equal(reports.length, 1)
  assert.notEqual(reports[0], '')
})

// ---- The new format ---------------------------------------------------------

test('a combination: modifier, modifier and key, modifier, nothing', () => {
  assert.deepEqual(held(set('Ctrl+D')), ['Ctrl', 'Ctrl+D', 'Ctrl', ''])
  assert.deepEqual(held(set('Alt+D')), ['Alt', 'Alt+D', 'Alt', ''])
  assert.deepEqual(held(set('Super+D')), ['Super', 'Super+D', 'Super', ''])
  assert.deepEqual(execute(set('Super+D')), [
    '01 00 00 e3 00 00 00 00 00',
    '01 00 00 e3 07 00 00 00 00',
    '01 00 00 e3 00 00 00 00 00',
    '01 00 00 00 00 00 00 00 00'
  ])
})

test('a single key and a single modifier are pressed and released', () => {
  assert.deepEqual(held(set('F13')), ['F13', ''])
  assert.deepEqual(held(set('Esc')), ['Esc', ''])
  assert.deepEqual(held(set('RCtrl')), ['RCtrl', ''])
})

test('a pause after every press and release but the last: 10 ms between keys, 30 ms held', () => {
  const { v } = JSON.parse(set('Ctrl+D')) as { v: Array<Record<string, unknown>> }
  assert.deepEqual(v, [
    { t: 'down', k: 'x', c: 0xa2 },
    { t: 'wait', ms: 10 },
    { t: 'down', c: 0x44 },
    { t: 'wait', ms: 30 },
    { t: 'up', c: 0x44 },
    { t: 'wait', ms: 10 },
    { t: 'up', c: 0xa2 }
  ])
  for (let i = 0; i < v.length; i++) assert.equal(v[i].t === 'wait', i % 2 === 1, `element ${i}`)
})

test('double click and hold store the same steps', () => {
  for (const gesture of ['double', 'long'] as const) {
    const message = set('Ctrl+C', gesture, 3)
    assert.equal(JSON.parse(message).e, gesture)
    assert.deepEqual(held(message), ['Ctrl', 'Ctrl+C', 'Ctrl', ''])
  }
  assert.deepEqual(held(set('Alt+F4', 'long', 3)), ['Alt', 'Alt+F4', 'Alt', ''])
})

test('five keys: each pressed in turn, released in reverse, nothing left held', () => {
  assert.deepEqual(held(set('Ctrl+Alt+Shift+Super+D')), [
    'Ctrl',
    'Ctrl+Alt',
    'Ctrl+Alt+Shift',
    'Ctrl+Alt+Shift+Super',
    'Ctrl+Alt+Shift+Super+D',
    'Ctrl+Alt+Shift+Super',
    'Ctrl+Alt+Shift',
    'Ctrl+Alt',
    'Ctrl',
    ''
  ])
})

test('the switch-off setting is still a valid macro behind its blank', () => {
  const message = free3ClearMessage(2, 'long')
  assert.equal(message[0], ' ')
  assert.deepEqual(held(message), ['F24', ''])
})

test('the first step has a name that is no media key, or the remote does not switch on', () => {
  // The format of Runwa 0.1.242, after which the remote stayed off in position P.
  const nameless = JSON.stringify({
    o: 'set', s: 'P', k: 1, m: 'keyboard', e: 'click',
    v: [{ t: 'down', c: 13 }, { t: 'wait', ms: 30 }, { t: 'up', c: 13 }], r: 1
  })
  assert.throws(() => firstStepIsMediaKey(nameless), /null pointer/)
  assert.equal(firstStepIsMediaKey(oldSetMessage('Super+D')), false)
  for (const gesture of ['click', 'double', 'long'] as const) {
    for (const combo of ['F13', 'Return', 'Esc', 'Super+D', 'RCtrl', 'Ctrl+Alt+Shift+Super+D']) {
      assert.equal(firstStepIsMediaKey(set(combo, gesture)), false, `${gesture} ${combo}`)
    }
  }
  assert.equal(firstStepIsMediaKey(free3ClearMessage(1, 'double')), false)
})

// ---- Packet limit -------------------------------------------------------------

/** The longest setting. A Bluetooth packet from Windows carries 514 bytes; where it is smaller, the setting is cut. */
const PACKET_LIMIT = 460

test('the longest five-key setting still fits one Bluetooth packet', () => {
  const layout: Free3Layout = {
    1: {
      click: 'RCtrl+RAlt+RShift+RSuper+F24',
      double: 'Ctrl+Alt+Shift+Super+Backspace',
      long: 'Ctrl+Alt+Shift+Super+PageDown'
    },
    2: { click: 'RCtrl+RAlt+RShift+RSuper+Delete', double: '', long: 'RCtrl' },
    3: { click: 'F13', double: 'Ctrl+C', long: 'Alt+F4' }
  }
  const { settings, errors } = free3LayoutSettings(layout)
  assert.deepEqual(errors, [])
  for (const setting of settings) {
    assert.ok(setting.message.length <= PACKET_LIMIT, `${setting.combo}: ${setting.message.length}`)
    assert.deepEqual(free3BleFrames(setting.message, PACKET_LIMIT), [setting.message])
  }
})
