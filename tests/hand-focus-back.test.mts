import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldHandFocusBack } from '../src/main/focus-back-pure/hand-focus-back.ts'

const base = { platform: 'darwin' as const, hadFocus: true, quitting: false, ownWindowLeft: false }

test('settings closed with Esc, the close button or Space+Q: focus goes back', () => {
  assert.equal(shouldHandFocusBack(base), true)
})

test('no hand-back when the window had no focus, Runwa quits or another window of it is left', () => {
  assert.equal(shouldHandFocusBack({ ...base, hadFocus: false }), false)
  assert.equal(shouldHandFocusBack({ ...base, quitting: true }), false)
  assert.equal(shouldHandFocusBack({ ...base, ownWindowLeft: true }), false)
})

test('Windows passes the foreground on by itself', () => {
  assert.equal(shouldHandFocusBack({ ...base, platform: 'win32' }), false)
})
