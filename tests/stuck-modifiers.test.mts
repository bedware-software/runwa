import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  StuckModifierTracker,
  phantomModifiers,
  withoutPhantom
} from '../src/main/uiohook-pure/stuck-modifiers.ts'

const NONE = { shift: false, ctrl: false, alt: false, meta: false }
const key = (f: Partial<{ shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({
  keycode: 30,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...f
})

test('a flag the keyboard also holds is not phantom', () => {
  const p = phantomModifiers(key({ ctrlKey: true }), { ...NONE, ctrl: true })
  assert.deepEqual(p, { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false })
})

test('Ctrl+Alt+Del then Cancel: Ctrl and Alt stay in the mask, second keystroke calls them stuck', () => {
  const t = new StuckModifierTracker()
  const e = key({ ctrlKey: true, altKey: true })
  assert.equal(t.check(e, NONE).kind, 'suspect')
  const v = t.check(e, NONE)
  assert.equal(v.kind, 'stuck')
  assert.ok(v.kind === 'stuck')
  assert.deepEqual(withoutPhantom(e, v.phantom), key())
})

test('Win+L: Win stuck, a real Shift on the same event is kept', () => {
  const t = new StuckModifierTracker()
  const e = key({ metaKey: true, shiftKey: true })
  const real = { ...NONE, shift: true }
  t.check(e, real)
  const v = t.check(e, real)
  assert.ok(v.kind === 'stuck')
  assert.deepEqual(withoutPhantom(e, v.phantom), key({ shiftKey: true }))
})

test('a late Ctrl+C (Ctrl already up) followed by plain typing is not stuck', () => {
  const t = new StuckModifierTracker()
  assert.equal(t.check(key({ ctrlKey: true }), NONE).kind, 'suspect')
  assert.equal(t.check(key(), NONE).kind, 'ok')
  assert.equal(t.check(key({ ctrlKey: true }), NONE).kind, 'suspect')
})

test('real shortcuts never count', () => {
  const t = new StuckModifierTracker()
  for (let i = 0; i < 5; i++) {
    assert.equal(t.check(key({ ctrlKey: true }), { ...NONE, ctrl: true }).kind, 'ok')
  }
})
