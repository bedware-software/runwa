import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FREE3_BUTTONS,
  FREE3_GESTURES,
  FREE3_LAYOUT_KEY,
  FREE3_WRITTEN_KEY,
  adoptFree3Stored,
  emptyFree3Layout,
  FREE3_SLOT_PIECES,
  free3JoinPieces,
  free3LayoutSettings,
  free3ObjectEnd,
  free3SlotQuery,
  free3StoredCombo,
  readFree3Layout,
  readFree3Written,
  serializeFree3Layout,
  type Free3Layout,
  type Free3Stored
} from '../src/shared/free3-remote.ts'

const FULL: Free3Layout = {
  1: { click: 'Ctrl+Alt+Shift+Super+Backspace', double: 'RCtrl+RAlt+RShift+RSuper+F24', long: '' },
  2: { click: 'F13', double: '', long: 'RCtrl' },
  3: { click: ';', double: 'Ctrl+C', long: 'Alt+F4' }
}

test('the slot query names button and gesture the way the patch reads them', () => {
  assert.equal(free3SlotQuery(1, 'double'), '{"o":"get","t":"k10"}')
  assert.equal(free3SlotQuery(2, 'long'), '{"o":"get","t":"k21"}')
  assert.equal(free3SlotQuery(3, 'click'), '{"o":"get","t":"k32"}')
})

test('a piece of a slot is asked for with one more digit', () => {
  assert.equal(free3SlotQuery(1, 'click', 0), '{"o":"get","t":"k120"}')
  assert.equal(free3SlotQuery(3, 'long', 3), '{"o":"get","t":"k313"}')
})

/** What firmware patch v4 answers to a piece query. */
const pieceOf = (record: string, piece: number): string =>
  record.slice(piece * 128, piece * 128 + 128) || '{}'

test('a setting read in pieces comes back whole, and each piece fits a packet of a Mac', () => {
  const { settings } = free3LayoutSettings(FULL)
  for (const { message } of [...settings, { message: '{}' }]) {
    const pieces = Array.from({ length: FREE3_SLOT_PIECES }, (_, i) => pieceOf(message, i))
    assert.ok(pieces.every((piece) => piece.length <= 182))
    assert.equal(free3JoinPieces(pieces), message)
  }
  assert.ok(settings.some((s) => s.message.length > 3 * 128))
})

test('a setting with a missing piece is not read, never read wrong', () => {
  const long = free3LayoutSettings(FULL).settings.find((s) => s.message.length > 3 * 128)!.message
  assert.equal(free3JoinPieces([pieceOf(long, 0)]), null)
  assert.equal(free3JoinPieces([pieceOf(long, 0), null, pieceOf(long, 2), pieceOf(long, 3)]), null)
  assert.equal(free3JoinPieces([null]), null)
  assert.equal(free3JoinPieces([]), null)
})

test('an object ends at its own closing brace, not at the first one', () => {
  assert.equal(free3ObjectEnd(''), -1)
  assert.equal(free3ObjectEnd('{"v":[{"t":"down"}'), -1)
  assert.equal(free3ObjectEnd('{}'), 2)
  assert.equal(free3ObjectEnd(' {"v":[{"t":"down"}]}tail'), 21)
  assert.equal(free3ObjectEnd('{"k":"}"}'), 9)
  assert.equal(free3ObjectEnd('{"k":"\\"}"}'), 11)
})

test('every setting Runwa writes reads back as the same combination', () => {
  const { settings, errors } = free3LayoutSettings(FULL)
  assert.deepEqual(errors, [])
  for (const setting of settings) {
    assert.equal(
      free3StoredCombo(setting.message, setting.button, setting.gesture),
      setting.combo,
      `button ${setting.button}, ${setting.gesture}`
    )
  }
  // The switched-off ones are among them: stored with a blank in front, read as ''.
  assert.ok(settings.some((s) => s.combo === '' && s.message.startsWith(' ')))
})

test('an empty slot is no combination', () => {
  assert.equal(free3StoredCombo('{}', 1, 'click'), '')
  assert.equal(free3StoredCombo('{}', 2, 'long'), '')
})

test('what the table cannot show is null, so the table keeps its own value', () => {
  const mouse = '{"o":"set","k":2,"m":"mouse","e":"double","v":"like","r":"forever"}'
  assert.equal(free3StoredCombo(mouse, 2, 'double'), null)
  const other = free3LayoutSettings(FULL).settings.find((s) => s.button === 2 && s.gesture === 'click')!
  assert.equal(free3StoredCombo(other.message, 3, 'click'), null, 'another button')
  assert.equal(free3StoredCombo(other.message, 2, 'long'), null, 'another gesture')
  assert.equal(free3StoredCombo(other.message.replace('"s":"P"', '"s":"R"'), 2, 'click'), null)
  assert.equal(free3StoredCombo(other.message.replace('"c":124', '"c":7'), 2, 'click'), null, 'unknown key')
  assert.equal(free3StoredCombo('{"o":"getresult","t":"mac","v":"AA"}', 1, 'click'), null)
  assert.equal(free3StoredCombo('{broken', 1, 'click'), null)
})

test('a click stored with a blank in front still counts: stock code runs it', () => {
  const click = free3LayoutSettings(FULL).settings.find((s) => s.button === 2 && s.gesture === 'click')!
  assert.equal(free3StoredCombo(' ' + click.message, 2, 'click'), 'F13')
})

function config(layout: Free3Layout, written: Free3Layout): Record<string, unknown> {
  return {
    [FREE3_LAYOUT_KEY]: serializeFree3Layout(layout),
    [FREE3_WRITTEN_KEY]: serializeFree3Layout(written)
  }
}

function storedOf(layout: Free3Layout): Free3Stored {
  const out = emptyFree3Layout() as Free3Stored
  for (const b of FREE3_BUTTONS) for (const g of FREE3_GESTURES) out[b][g] = layout[b][g]
  return out
}

test('a computer that never wrote takes the whole layout from the remote', () => {
  const values = config(emptyFree3Layout(), emptyFree3Layout())
  const patch = adoptFree3Stored(values, storedOf(FULL))
  assert.ok(patch)
  assert.deepEqual(readFree3Layout({ ...values, ...patch }), FULL)
  assert.deepEqual(readFree3Written({ ...values, ...patch }), FULL)
})

test('nothing changes when the remote holds what the table shows', () => {
  assert.equal(adoptFree3Stored(config(FULL, FULL), storedOf(FULL)), null)
})

test('an edit not written yet stays; a slot that could not be read keeps its values', () => {
  const layout = structuredClone(FULL)
  layout[3].double = 'F15' // edited here, not written
  const remote = structuredClone(FULL)
  remote[1].long = 'F20' // written by another computer
  const stored = storedOf(remote)
  stored[2].click = null // could not be read
  const values = config(layout, FULL)
  const patch = adoptFree3Stored(values, stored)!
  const nextLayout = readFree3Layout({ ...values, ...patch })
  const nextWritten = readFree3Written({ ...values, ...patch })
  assert.equal(nextLayout[3].double, 'F15')
  assert.equal(nextWritten[3].double, 'Ctrl+C')
  assert.equal(nextLayout[1].long, 'F20')
  assert.equal(nextWritten[1].long, 'F20')
  assert.equal(nextLayout[2].click, 'F13')
  assert.equal(nextWritten[2].click, 'F13')
})

test('an empty click in the table is not an edit: it shows the remote click', () => {
  const layout = structuredClone(FULL)
  layout[2].click = ''
  const values = config(layout, FULL)
  const patch = adoptFree3Stored(values, storedOf(FULL))!
  assert.equal(readFree3Layout({ ...values, ...patch })[2].click, 'F13')
})
