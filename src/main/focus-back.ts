import { app, BrowserWindow } from 'electron'
import { focusWindowAsync, getForegroundWindow } from './modules/window-switcher/native'
import { shouldHandFocusBack } from './focus-back-pure/hand-focus-back'

let quitting = false
app.on('before-quit', () => {
  quitting = true
})

/**
 * Call when a window of Runwa has closed. Focuses the topmost window of
 * another app on this desktop when `shouldHandFocusBack` says so.
 * `getForegroundWindow` skips Runwa's own windows, so the native focus never
 * makes an Accessibility call into our own process.
 */
export function handFocusBack(hadFocus: boolean, tag: string): void {
  const ownWindowLeft = BrowserWindow.getAllWindows().some(
    (w) => !w.isDestroyed() && w.isVisible() && w.isFocusable()
  )
  if (!shouldHandFocusBack({ platform: process.platform, hadFocus, quitting, ownWindowLeft })) {
    return
  }
  try {
    const id = getForegroundWindow()
    if (!id) {
      console.log(`[${tag}] closed, no window to hand focus back to`)
      return
    }
    focusWindowAsync(id).then(
      (ok) => console.log(`[${tag}] closed, focus back to ${id}: ${ok}`),
      (err) => console.warn(`[${tag}] focus back failed`, err)
    )
  } catch (err) {
    console.warn(`[${tag}] focus back failed`, err)
  }
}
