import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  free3BleFrames,
  free3LayoutSettings,
  free3Query,
  type Free3Layout
} from '../src/shared/free3-remote.ts'

/** Put the packets of a cut message back together the way the remote does. */
function assemble(frames: string[]): string {
  return frames
    .map((frame, i) => {
      const header = /^S.\[(\d+)\/(\d+)\]/.exec(frame)
      assert.ok(header, `packet ${i + 1} has a prefix`)
      assert.equal(Number(header[1]), i + 1)
      assert.equal(Number(header[2]), frames.length)
      return frame.slice(header[0].length)
    })
    .join('')
}

const FULL: Free3Layout = {
  1: { click: 'Ctrl+Alt+Shift+Super+Backspace', double: 'RCtrl+RAlt+RShift+RSuper+F24', long: '' },
  2: { click: 'F13', double: '', long: 'RCtrl' },
  3: { click: '', double: 'Ctrl+C', long: 'Alt+F4' }
}

test('a message that fits goes whole, in one packet', () => {
  const question = free3Query('firmware')
  assert.deepEqual(free3BleFrames(question, 514), [question])
  assert.deepEqual(free3BleFrames(question, question.length), [question])
})

test('every setting of a layout fits one packet of a normal connection', () => {
  const { settings, errors } = free3LayoutSettings(FULL)
  assert.deepEqual(errors, [])
  assert.ok(settings.length > 0)
  for (const setting of settings) {
    assert.deepEqual(free3BleFrames(setting.message, 514), [setting.message])
    // What makes the remote take it whole: it is not a cut packet.
    assert.notEqual(setting.message[0], 'S')
  }
})

test('a message that does not fit is cut into packets of at most 55 bytes, prefix included', () => {
  const { settings } = free3LayoutSettings(FULL)
  const longest = settings.reduce((a, b) => (a.message.length >= b.message.length ? a : b))
  const frames = free3BleFrames(longest.message, 200)
  assert.ok(frames.length > 1)
  for (const frame of frames) assert.ok(frame.length <= 55)
  assert.equal(assemble(frames), longest.message)
})

test('a small connection gets smaller packets, and ten or more of them still fit', () => {
  const { settings } = free3LayoutSettings(FULL)
  const longest = settings.reduce((a, b) => (a.message.length >= b.message.length ? a : b))
  const frames = free3BleFrames(longest.message, 20)
  assert.ok(frames.length >= 10)
  for (const frame of frames) assert.ok(frame.length <= 20)
  assert.equal(assemble(frames), longest.message)
})

test('a connection too small for any packet is an error, not an endless loop', () => {
  assert.throws(() => free3BleFrames('x'.repeat(100), 6))
})
