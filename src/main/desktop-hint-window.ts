import { BrowserWindow, ipcMain, screen } from 'electron'
import path from 'path'
import type { DesktopHintPayload } from '@shared/types'
import { removeWindowBorder } from './modules/window-switcher/native'

/**
 * Shared, focusless desktop overlay for short status and mode-change hints.
 *
 * The renderer owns the Fluent-inspired surface; this class owns window
 * lifetime, display placement, source-aware dismissal, and optional
 * auto-hide. It intentionally lives outside any feature module so
 * Hotstrings, Auto Dark Mode, and future services can share one visual
 * language without depending on each other.
 */

// The window is a fixed, click-through, transparent box; the surface sits at
// the edge of it that faces the screen edge and grows inward (a title and a
// long message need the height). The renderer keeps SURFACE_INSET of
// transparent room around the surface: the "tag" look's title sticks out 7px
// above the top edge, and nothing may be cut off by the window.
const WIDTH = 360
const HEIGHT = 280
/** Gap between the window and the work-area edge it is placed against. */
const EDGE_MARGIN = 32
/** Must match the padding in DesktopHintApp. */
const SURFACE_INSET = 24

/**
 * Called when the user clicks a clickable note (`button` null) or one of its
 * buttons (its index). The note is taken down right after.
 */
export type DesktopHintActivate = (button: number | null) => void

interface DesktopHintEntry {
  payload: DesktopHintPayload
  hideTimer: NodeJS.Timeout | null
  onActivate?: DesktopHintActivate
}

/** While the pointer is on a note, its expiry is put off by this much. */
const HOVER_GRACE_MS = 1500

class DesktopHintWindow {
  private window: BrowserWindow | null = null
  private ready = false
  /**
   * In insertion order, oldest to newest. A new `show` moves its source to
   * the top. Hidden entries keep their own lifetime so a short-lived hint
   * cannot permanently erase an ongoing status owned by another module.
   */
  private entries = new Map<string, DesktopHintEntry>()
  private currentSource: string | null = null
  private ipcWired = false
  /**
   * While muted (the Notifications module is off) nothing is drawn, but
   * entries and their lifetimes are kept: an ongoing status published while
   * muted shows up when the module is turned back on.
   */
  private muted = false
  /** The pointer is on the surface of an interactive note. */
  private hovered = false
  private position: NonNullable<DesktopHintPayload['position']> = 'bottom-center'
  private look: NonNullable<DesktopHintPayload['look']> = 'plate'

  init(): void {
    if (this.window && !this.window.isDestroyed()) return
    this.wireIpc()

    this.window = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      show: false,
      frame: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      // A hint must never interrupt typing or release focus from the app the
      // user is working in.
      focusable: false,
      hasShadow: false,
      transparent: true,
      alwaysOnTop: true,
      // A note with a link or buttons takes the click that also brings the
      // pointer in, instead of spending it on activating the window (macOS).
      acceptFirstMouse: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    removeWindowBorder(this.window)

    this.window.setAlwaysOnTop(true, 'screen-saver')
    if (process.platform === 'darwin') {
      this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    }
    // The transparent margins around the surface should not create a dead
    // patch over the user's current app. Moves are still forwarded, so the
    // renderer can say when the pointer is on an interactive note and the
    // window takes clicks only then (see setPointerInside).
    this.window.setIgnoreMouseEvents(true, { forward: true })

    this.window.on('closed', () => {
      this.window = null
      this.ready = false
      this.currentSource = null
    })

    if (process.env.ELECTRON_RENDERER_URL) {
      this.window.loadURL(
        `${process.env.ELECTRON_RENDERER_URL}#desktop-hint`
      )
    } else {
      this.window.loadFile(path.join(__dirname, '../renderer/index.html'), {
        hash: 'desktop-hint'
      })
    }
  }

  getBrowserWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  /**
   * Show or replace a source-owned hint and move it to the top. A positive
   * duration starts once the renderer is ready, so a cold renderer never
   * consumes the hint's lifetime while it is still booting.
   */
  show(payload: DesktopHintPayload, onActivate?: DesktopHintActivate): void {
    const normalized = normalizePayload(payload, onActivate !== undefined)
    const previous = this.entries.get(normalized.source)
    if (previous?.hideTimer) clearTimeout(previous.hideTimer)

    // Deleting before setting moves an existing source to the end of the Map,
    // making it the newest (visible) entry without a separate ordering list.
    this.entries.delete(normalized.source)
    const entry: DesktopHintEntry = {
      payload: normalized,
      hideTimer: null,
      ...(onActivate ? { onActivate } : {})
    }
    this.entries.set(normalized.source, entry)

    this.init()
    if (this.ready) {
      this.startHideTimer(entry)
      this.applyPayload(normalized)
    }
  }

  /**
   * Remove one source-owned hint. If it was visible, restore the newest
   * remaining entry; late cleanup from one module therefore cannot hide
   * another's newer hint. Omitting `source` clears every entry.
   */
  hide(source?: string): void {
    if (source === undefined) {
      for (const entry of this.entries.values()) {
        if (entry.hideTimer) clearTimeout(entry.hideTimer)
      }
      this.entries.clear()
      this.currentSource = null
      this.hideWindow()
      return
    }

    const entry = this.entries.get(source)
    if (!entry) return
    if (entry.hideTimer) clearTimeout(entry.hideTimer)
    this.entries.delete(source)

    if (this.currentSource === source) {
      this.currentSource = null
      this.showNewestOrHide()
    }
  }

  setMuted(muted: boolean): void {
    if (muted === this.muted) return
    this.muted = muted
    if (muted) {
      this.currentSource = null
      this.hideWindow()
    } else {
      this.showNewestOrHide()
    }
  }

  setPresentation(
    position: NonNullable<DesktopHintPayload['position']>,
    look: NonNullable<DesktopHintPayload['look']>
  ): void {
    if (position === this.position && look === this.look) return
    this.position = position
    this.look = look
    // Move whatever is on screen right away.
    if (this.currentSource) this.showNewestOrHide()
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      if (entry.hideTimer) clearTimeout(entry.hideTimer)
    }
    this.entries.clear()
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy()
    }
    this.window = null
    this.ready = false
    this.currentSource = null
  }

  private wireIpc(): void {
    if (this.ipcWired) return
    this.ipcWired = true

    ipcMain.on('desktop-hint:ready', (event) => {
      const win = this.getBrowserWindow()
      if (!win || event.sender.id !== win.webContents.id) return
      this.ready = true
      // Multiple modules can publish during a cold renderer boot. Start all
      // queued transient lifetimes together now; only the newest entry is
      // drawn, and older persistent entries remain available for restoration.
      for (const entry of this.entries.values()) {
        this.startHideTimer(entry)
      }
      this.showNewestOrHide()
    })

    ipcMain.on('desktop-hint:pointer', (event, inside: unknown) => {
      const win = this.getBrowserWindow()
      if (!win || event.sender.id !== win.webContents.id) return
      this.setPointerInside(inside === true)
    })

    ipcMain.on('desktop-hint:activate', (event, source: unknown, button: unknown) => {
      const win = this.getBrowserWindow()
      if (!win || event.sender.id !== win.webContents.id) return
      // Only the note on screen can be clicked, and only as it was published.
      if (typeof source !== 'string' || source !== this.currentSource) return
      const entry = this.entries.get(source)
      if (!entry?.onActivate) return
      const buttons = entry.payload.buttons ?? []
      let index: number | null
      if (button === null) {
        if (!entry.payload.clickable) return
        index = null
      } else if (Number.isInteger(button) && (button as number) >= 0 && (button as number) < buttons.length) {
        index = button as number
      } else {
        return
      }
      this.hide(source)
      try {
        entry.onActivate(index)
      } catch (err) {
        console.warn('[desktop-hint] activate failed:', err)
      }
    })
  }

  /**
   * The window takes the mouse only while the pointer is on an interactive
   * note; everywhere else clicks fall through to the app underneath.
   */
  private setPointerInside(inside: boolean): void {
    const current = this.currentSource ? this.entries.get(this.currentSource) : undefined
    const interactive = !!current?.onActivate
    const next = inside && interactive
    if (next === this.hovered) return
    this.hovered = next
    const win = this.getBrowserWindow()
    if (!win) return
    if (next) win.setIgnoreMouseEvents(false)
    else win.setIgnoreMouseEvents(true, { forward: true })
  }

  private applyPayload(payload: DesktopHintPayload): void {
    const win = this.getBrowserWindow()
    if (!win || this.muted) return

    if (this.currentSource !== payload.source) this.setPointerInside(false)
    this.currentSource = payload.source
    win.webContents.send('desktop-hint:payload', {
      ...payload,
      position: this.position,
      look: this.look
    })

    // Follow the pointer to the display the user is actively looking at.
    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor)
    const { x: displayX, y: displayY, width, height } = display.workArea
    // The surface ends up EDGE_MARGIN + SURFACE_INSET from the bottom or top
    // (56px, where the single-line hint has always sat) and EDGE_MARGIN from
    // the side in a corner.
    const [vertical, horizontal] = this.position.split('-')
    const x = Math.round(
      horizontal === 'left'
        ? displayX + EDGE_MARGIN - SURFACE_INSET
        : horizontal === 'right'
          ? displayX + width - WIDTH - EDGE_MARGIN + SURFACE_INSET
          : displayX + (width - WIDTH) / 2
    )
    const y = Math.round(
      vertical === 'top'
        ? displayY + EDGE_MARGIN
        : displayY + height - HEIGHT - EDGE_MARGIN
    )
    win.setBounds({ x, y, width: WIDTH, height: HEIGHT })

    if (!win.isVisible()) {
      if (process.platform === 'darwin') {
        // Re-assert all-Spaces membership, clearing it first so AppKit
        // actually pushes the change. Same defect the palette hit: the
        // WindowServer can pin the window to the Space it was first shown on
        // while the NSWindow still reports the flag set, at which point a hint
        // published from any other desktop is drawn where nobody can see it.
        // Setting the identical value back is a no-op, so the false pass is
        // what makes this work. See palette-window.ts for the measurements.
        win.setVisibleOnAllWorkspaces(false, {
          visibleOnFullScreen: false,
          skipTransformProcessType: true
        })
        win.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true
        })
      }
      // Even with focusable:false, showInactive avoids a brief focus flash on
      // Windows that a plain show() can produce.
      win.showInactive()
    }
  }

  private startHideTimer(entry: DesktopHintEntry): void {
    if (entry.hideTimer || entry.payload.durationMs === undefined) return
    entry.hideTimer = setTimeout(() => {
      entry.hideTimer = null
      // A source may have published a replacement since this timer was
      // created. Only expire the exact entry that owns this callback.
      if (this.entries.get(entry.payload.source) !== entry) return
      // Not while the user is reaching for its button.
      if (this.hovered && this.currentSource === entry.payload.source) {
        entry.payload = { ...entry.payload, durationMs: HOVER_GRACE_MS }
        this.startHideTimer(entry)
        return
      }
      this.entries.delete(entry.payload.source)
      if (this.currentSource === entry.payload.source) {
        this.currentSource = null
        this.showNewestOrHide()
      }
    }, entry.payload.durationMs)
    entry.hideTimer.unref()
  }

  private showNewestOrHide(): void {
    if (!this.ready) return
    if (this.muted) {
      this.hideWindow()
      return
    }

    let newest: DesktopHintEntry | null = null
    for (const entry of this.entries.values()) newest = entry
    if (newest) {
      this.applyPayload(newest.payload)
    } else {
      this.hideWindow()
    }
  }

  private hideWindow(): void {
    this.setPointerInside(false)
    const win = this.getBrowserWindow()
    if (!win) return
    if (this.ready) {
      win.webContents.send('desktop-hint:payload', null)
    }
    if (win.isVisible()) win.hide()
  }
}

function normalizePayload(
  payload: DesktopHintPayload,
  interactive: boolean
): DesktopHintPayload {
  const source = payload.source.trim()
  const message = payload.message.trim()
  if (!source) throw new Error('Desktop Hint source must not be empty.')
  if (!message) throw new Error('Desktop Hint message must not be empty.')

  const durationMs =
    typeof payload.durationMs === 'number' &&
    Number.isFinite(payload.durationMs) &&
    payload.durationMs > 0
      ? Math.max(250, Math.round(payload.durationMs))
      : undefined

  const title = payload.title?.trim()
  const buttons = interactive
    ? (payload.buttons ?? []).map((text) => text.trim()).filter(Boolean)
    : []

  return {
    source,
    message,
    ...(title ? { title } : {}),
    ...(payload.icon ? { icon: payload.icon } : {}),
    ...(payload.tone && payload.tone !== 'neutral' ? { tone: payload.tone } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(interactive && payload.clickable ? { clickable: true } : {}),
    ...(buttons.length ? { buttons } : {})
  }
}

export const desktopHintWindow = new DesktopHintWindow()
