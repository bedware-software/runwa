import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  focusListedWindow,
  isOwnWindowId,
  type OwnWindow
} from '../src/main/modules/window-switcher/pure/focus-listed-window.ts'

const OWN_PID = 412

function fakeWindow(state: { minimized?: boolean; destroyed?: boolean } = {}): {
  win: OwnWindow
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    win: {
      isDestroyed: () => state.destroyed === true,
      isMinimized: () => state.minimized === true,
      restore: () => void calls.push('restore'),
      show: () => void calls.push('show'),
      focus: () => void calls.push('focus')
    }
  }
}

function focus(
  id: string,
  win: OwnWindow | null
): { result: Promise<boolean>; native: string[] } {
  const native: string[] = []
  const result = focusListedWindow(id, {
    ownPid: OWN_PID,
    getOwnWindow: () => win,
    focusNative: async (nativeId) => {
      native.push(nativeId)
      return true
    },
    settleMs: 0
  })
  return { result, native }
}

test('own window is told by the whole pid, not by its first digits', () => {
  assert.equal(isOwnWindowId('412:7', OWN_PID), true)
  assert.equal(isOwnWindowId('4123:7', OWN_PID), false)
  assert.equal(isOwnWindowId('41:412', OWN_PID), false)
})

test("Runwa's own window is focused through Electron, never natively", async () => {
  const { win, calls } = fakeWindow()
  const { result, native } = focus('412:7', win)
  // Before the first await: the focus itself must not leave the main thread.
  assert.deepEqual(calls, ['show', 'focus'])
  assert.equal(await result, true)
  assert.deepEqual(native, [])
})

test('a minimised own window is restored first', async () => {
  const { win, calls } = fakeWindow({ minimized: true })
  assert.equal(await focus('412:7', win).result, true)
  assert.deepEqual(calls, ['restore', 'show', 'focus'])
})

test('an own window that is gone reports false and still never goes native', async () => {
  const destroyed = fakeWindow({ destroyed: true })
  for (const win of [null, destroyed.win]) {
    const { result, native } = focus('412:7', win)
    assert.equal(await result, false)
    assert.deepEqual(native, [])
  }
  assert.deepEqual(destroyed.calls, [])
})

test("another app's window goes to the native focus", async () => {
  const { win, calls } = fakeWindow()
  const { result, native } = focus('4123:7', win)
  assert.equal(await result, true)
  assert.deepEqual(native, ['4123:7'])
  assert.deepEqual(calls, [])
})
