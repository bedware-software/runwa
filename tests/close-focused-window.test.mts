import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  closeFocusedWindow,
  type ClosableWindow
} from '../src/main/modules/keyboard-remap/pure/close-focused-window.ts'

function setup(state: {
  paletteOpen?: boolean
  own?: { destroyed?: boolean; visible?: boolean; refuses?: boolean } | null
}): { calls: string[]; run: () => Promise<string> } {
  const calls: string[] = []
  let onClosed: (() => void) | undefined
  const own: ClosableWindow | null = state.own
    ? {
        isDestroyed: () => state.own?.destroyed === true,
        isVisible: () => state.own?.visible !== false,
        close: () => {
          calls.push('close-own')
          if (!state.own?.refuses) onClosed?.()
        },
        once: (_event, listener) => {
          onClosed = listener
        }
      }
    : null
  return {
    calls,
    run: () =>
      closeFocusedWindow({
        paletteOpen: () => state.paletteOpen === true,
        hidePalette: () => void calls.push('hide-palette'),
        focusedOwnWindow: () => own,
        refocusAfterOwnClose: () => void calls.push('refocus'),
        closeForeign: async () => {
          calls.push('close-foreign')
          return 'closed 1:2'
        }
      })
  }
}

test("Runwa's settings window in focus: it closes, the window under it does not, focus goes back", async () => {
  const { calls, run } = setup({ own: {} })
  await run()
  assert.deepEqual(calls, ['close-own', 'refocus'])
})

test('an own window that refuses to close keeps the focus', async () => {
  const { calls, run } = setup({ own: { refuses: true } })
  await run()
  assert.deepEqual(calls, ['close-own'])
})

test('palette open: it hides, nothing else closes', async () => {
  const { calls, run } = setup({ paletteOpen: true, own: {} })
  assert.equal(await run(), 'hid the palette')
  assert.deepEqual(calls, ['hide-palette'])
})

test('another app in focus: the native close of its window', async () => {
  const { calls, run } = setup({ own: null })
  assert.equal(await run(), 'closed 1:2')
  assert.deepEqual(calls, ['close-foreign'])
})

test('a hidden or destroyed own window is not the one in focus', async () => {
  for (const own of [{ visible: false }, { destroyed: true }]) {
    const { calls, run } = setup({ own })
    await run()
    assert.deepEqual(calls, ['close-foreign'])
  }
})
