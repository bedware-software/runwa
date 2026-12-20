import { BrowserWindow, ipcMain, powerMonitor, screen } from 'electron'
import path from 'path'
import type {
  DirectLaunchSecondPress,
  ModuleId,
  PaletteShowOptions,
  PaletteShowPayload
} from '@shared/types'
import { settingsStore } from './settings-store'
import {
  describeWindow,
  focusTopmostOnCurrentDesktop,
  focusWindow as nativeFocus,
  forceForegroundWindow,
  getForegroundWindow,
  isWindowOnCurrentDesktop,
  removeWindowBorder
} from './modules/window-switcher/native'
import { setInputLanguage } from './modules/keyboard-remap/native'
import { focusContext } from './focus-context'

/** HWND of a BrowserWindow as a decimal string, or `null` if the window is
 * gone or the handle can't be decoded (non-Windows platforms, 32-bit Electron,
 * etc.). Decoded from the 8-byte pointer buffer `getNativeWindowHandle`
 * returns on x64 Windows. */
function hwndOf(win: BrowserWindow): string | null {
  if (process.platform !== 'win32' || win.isDestroyed()) return null
  try {
    const handle = win.getNativeWindowHandle()
    return handle.readBigUInt64LE(0).toString()
  } catch {
    return null
  }
}

/** Format an HWND for logs as `id[process.exe: "title"]` so diagnostic output
 * is readable without having to reverse-resolve raw handles. Falls back to
 * the bare id if the native addon can't describe the window (dead handle,
 * non-Windows platform, addon load failure, etc.). */
function fmtHwnd(id: string | null | undefined): string {
  if (!id) return 'none'
  if (process.platform !== 'win32') return id
  try {
    const info = describeWindow(id)
    if (!info) return `${id}[gone]`
    const proc = info.processName || `pid:${info.pid}`
    const title = info.title.length > 60 ? info.title.slice(0, 57) + '...' : info.title
    return title ? `${id}[${proc}: "${title}"]` : `${id}[${proc}]`
  } catch {
    return id
  }
}

const DEFAULT_WIDTH = 720
const DEFAULT_HEIGHT = 520
const MIN_WIDTH = 480
const MIN_HEIGHT = 320
const MIN_VISIBLE_INTERSECTION_WIDTH = 80
const MIN_VISIBLE_INTERSECTION_HEIGHT = 60

/**
 * How long after a `will-resize` a `resize` still counts as user-driven.
 *
 * Electron emits `will-resize` for a manual resize only — never for
 * `setBounds`/`setSize`, and never for a resize the OS imposes on us. That
 * makes it the signal that separates "the user dragged the edge" from "the
 * window changed size on its own", which is the entire point: the persist
 * path must not write the second kind. The window keeps emitting
 * `will-resize` throughout the drag, so this only has to outlive the gap
 * between the last one and the debounced write.
 */
const USER_RESIZE_INTENT_MS = 1500

/**
 * Bounds watchdog sampling interval.
 *
 * Windows shrinks the palette across some sleep/hibernate cycles: the
 * display goes away, the window is re-DPI'd against whatever generic display
 * Windows conjures at 100%, and comes back at 2/3 of its physical size on a
 * 150% panel — 855x690 turned into 570x460, exactly 2/3 on both axes. The
 * event that does it is not reliably observable (it can land while the
 * machine is on its way down, or arrive coalesced on resume), so alongside
 * the event hooks there's a plain timer that samples the bounds and only
 * writes a line when something actually moved. Quiet on an idle machine,
 * and it cannot miss a transition the way an event listener can.
 */
const BOUNDS_SAMPLE_MS = 60_000

/** `will-resize` is a Windows/macOS event. Where it doesn't exist there is
 * no way to tell a user resize from an imposed one, so those platforms keep
 * the old behaviour: persist whatever the window reports. */
const SUPPORTS_RESIZE_INTENT =
  process.platform === 'win32' || process.platform === 'darwin'

/**
 * Size difference, in px, below which a non-user resize isn't worth a log
 * line. Electron #9477: on non-100% scaling `setBounds` lands a pixel or
 * two off what it was asked for, so `show()` measures 882 after setting
 * 881 — every single open. That pixel used to be written straight back to
 * settings, which made the palette creep a pixel wider on every invocation;
 * refusing it is the fix, and staying quiet about it is what keeps the real
 * event (a window that came back two thirds of its size) visible in the log.
 */
const DPI_ROUNDING_SLOP = 2

/**
 * Window of time after `show()` during which a blur event is treated as
 * spurious rather than a user dismissal. Needed because:
 *
 *  - AutoHotkey / PowerToys Keyboard Manager and similar remappers commonly
 *    trigger our activation globalShortcut by *injecting* a key chord. Once
 *    the globalShortcut handler fires and we call `forceForegroundWindow`,
 *    the remapper still has to send the injected key-ups. Those key-ups are
 *    routed to whatever was foreground the instant they were generated — if
 *    that's still the previous app (race between our focus grab and the
 *    message pump), that app reclaims focus and the palette blurs within a
 *    frame or two, before the user ever sees it.
 *
 *  - Same class of launchers (Flow Launcher, Wox, PowerToys Run) all ignore
 *    early-blur and re-assert focus. 250 ms covers injected key-up storms
 *    without interfering with legitimate click-away dismissal — a human
 *    can't meaningfully click outside the palette in under ~300 ms.
 */
const BLUR_GRACE_MS = 250

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

function hasEnoughVisibleArea(rect: Rect): boolean {
  for (const display of screen.getAllDisplays()) {
    const area = display.workArea
    const left = Math.max(rect.x, area.x)
    const top = Math.max(rect.y, area.y)
    const right = Math.min(rect.x + rect.width, area.x + area.width)
    const bottom = Math.min(rect.y + rect.height, area.y + area.height)
    const intersectionWidth = right - left
    const intersectionHeight = bottom - top
    if (
      intersectionWidth >= MIN_VISIBLE_INTERSECTION_WIDTH &&
      intersectionHeight >= MIN_VISIBLE_INTERSECTION_HEIGHT
    ) {
      return true
    }
  }
  return false
}

function centeredPosition(width: number): { x: number; y: number } {
  const cursor = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursor)
  const { x: dx, y: dy, width: dw, height: dh } = display.workArea
  return {
    x: Math.round(dx + (dw - width) / 2),
    y: Math.round(dy + dh * 0.28) // upper third, feels natural for launchers
  }
}

function resolvePalettePosition(width: number, height: number): { x: number; y: number } {
  const saved = settingsStore.get().palettePosition
  if (
    saved &&
    hasEnoughVisibleArea({
      x: saved.x,
      y: saved.y,
      width,
      height
    })
  ) {
    return { x: saved.x, y: saved.y }
  }
  return centeredPosition(width)
}

class PaletteWindow {
  private window: BrowserWindow | null = null
  private resizePersistTimer: NodeJS.Timeout | null = null
  /** Timestamp of the most recent `will-resize`, i.e. the last moment we
   * know the user was dragging an edge. See USER_RESIZE_INTENT_MS. */
  private lastUserResizeIntentAt = 0
  /** Bounds-watchdog state. The listeners are process-wide (screen, power)
   * while the window is rebuilt on Windows desktop switches, so they're
   * attached once and read `this.window` when they fire. */
  private boundsSampleTimer: NodeJS.Timeout | null = null
  private lastBoundsSignature: string | null = null
  /** Window bounds captured at the start of a JS-driven drag. `moveBy`
   * uses these constant width/height values on every `setBounds` call to
   * work around Electron #9477 — on non-100% DPI scaling, `setPosition`
   * (and even `setBounds` if you re-read width/height via `getSize()`)
   * silently grows the window 1–3 px per call. Capturing ONCE at drag
   * start and never re-reading during the gesture pins the size. */
  /** HWND of the window that was focused before the palette was shown.
   * Used to restore focus when the user dismisses with Escape. */
  private previousWindowId: string | null = null
  /** Timestamp (ms) of the most recent `show()`. Drives the blur-grace
   * window — see BLUR_GRACE_MS above. */
  private lastShownAt = 0
  /** Module id last passed to `show()`. Lets the hotkey toggle close the
   * palette when the *same* module's hotkey fires twice in a row, while a
   * different module's hotkey still switches into it. Cleared on hide(). */
  private currentModuleId: ModuleId | null = null
  /** True while a rebuild triggered by the wrong-Space check is in flight.
   * Bounds the repair to one attempt per open so a check that misreports
   * can't ping-pong the window. */
  private spaceRepairInFlight = false
  /** Undoes the reveal wiring of the latest `show()`: its `palette:ready`
   * listener, its fallback timer and a send still waiting on the page load.
   * A show that a newer one overtakes (the wrong-Space rebuild calls show()
   * again from inside reveal) must not leave its listener behind, or it
   * would swallow the next session's ready signal. */
  private cancelPendingReveal: (() => void) | null = null
  private moveStart: {
    x: number
    y: number
    width: number
    height: number
  } | null = null

  create(): void {
    if (this.window && !this.window.isDestroyed()) return
    // Single source of truth for "I just built a BrowserWindow" — the
    // log fires regardless of who called us (startup pre-warm, a
    // cold show() after a Windows desktop-affinity teardown, etc.).
    // Previously this lived inside show(), which made it look like
    // the window was always reused — startup-time create() was
    // silent, so the first show() only saw the existing window.
    console.log('[palette] create: building new BrowserWindow')

    const saved = settingsStore.get().paletteSize
    const initialWidth = Math.max(saved?.width ?? DEFAULT_WIDTH, MIN_WIDTH)
    const initialHeight = Math.max(saved?.height ?? DEFAULT_HEIGHT, MIN_HEIGHT)

    this.window = new BrowserWindow({
      width: initialWidth,
      height: initialHeight,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      show: false,
      frame: false,
      resizable: true,
      movable: true,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      transparent: false,
      fullscreenable: false,
      backgroundColor: '#00000000',
      // macOS: build the palette as an NSPanel with
      // NSWindowStyleMaskNonactivatingPanel — the same window class Spotlight,
      // Alfred and Raycast use. A panel can become *key* (it receives the
      // keystrokes the user types into the search box) without the owning
      // *application* becoming active, and that distinction is what keeps the
      // palette from moving the user between Spaces:
      //
      //   For a normal window, `show()`/`focus()` bottom out in
      //   `[NSApp activateIgnoringOtherApps:]`. macOS's "When switching to an
      //   application, switch to a Space with open windows for the
      //   application" preference (on by default) then hunts for a Space
      //   holding one of our windows and swooshes the user there. Runwa's
      //   other windows — the 1×1 recorder, the desktop hint — were created at
      //   launch, which for a login-item launcher means Desktop 1, so the user
      //   gets yanked to Desktop 1 every time the palette opens.
      //
      // Electron skips the activation call entirely for panels, so the
      // question never gets asked. See the matching `showInactive()` in
      // `show()` — `show()` activates too, and both halves are needed.
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    removeWindowBorder(this.window)

    // macOS Spaces affinity: a BrowserWindow is anchored to the Space where
    // it was created, so calling `show()` from a different Space swaps the
    // user back to the original one (and the window then flickers out as
    // focus is reclaimed by whatever was foreground there). Joining all
    // Spaces makes the window follow the active Space instead, matching
    // Raycast / Alfred / Spotlight behavior. `visibleOnFullScreen` also
    // lets the palette overlay fullscreen apps, which a launcher needs.
    //
    // This first call is the one that may transform the process type, so it
    // deliberately doesn't pass `skipTransformProcessType`. `show()`
    // re-asserts the behavior on every open (see there) with the transform
    // skipped.
    if (process.platform === 'darwin') {
      this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    }

    // Only a manual resize sets this; `setBounds` and OS-imposed resizes
    // never do. Everything downstream keys off it.
    this.window.on('will-resize', () => {
      this.lastUserResizeIntentAt = Date.now()
    })

    // Persist user-driven resizes so the window remembers its size across
    // invocations. Debounced so we don't thrash disk during a drag.
    this.window.on('resize', () => {
      // Suppress during a JS-driven move: Electron #9477 can fire bogus
      // resize events during our setBounds calls on high-DPI displays,
      // and `getSize()` returns skewed values during the gesture. We must
      // never persist those.
      if (this.moveStart) return
      if (this.resizePersistTimer) clearTimeout(this.resizePersistTimer)
      this.resizePersistTimer = setTimeout(() => {
        this.resizePersistTimer = null
        this.persistSizeIfUserDriven('resize')
      }, 300)
    })

    // Windows/macOS fire this once the drag ends. Writing here as well as
    // from the debounce means the final size lands even if the last
    // `resize` was swallowed.
    this.window.on('resized', () => this.persistSizeIfUserDriven('resized'))

    this.attachBoundsWatchdog()

    // Hide when the user clicks away, matching PowerToys default behavior.
    // On virtual-desktop switch the palette blurs but its HWND stays on the
    // originating desktop. Windows doesn't always auto-promote another window
    // on the new desktop (especially with AHK hooks in play), so run the same
    // focus-topmost fallback used on Escape — otherwise the user ends up on
    // Desktop 1 with no active window.
    this.window.on('blur', () => {
      if (!this.window || this.window.isDestroyed()) return
      const ownHwnd = hwndOf(this.window)
      // Cross-platform breadcrumb. A blur a few ms after show() means
      // something reclaimed key status before the user could type — on macOS
      // that would mean the non-activating panel isn't holding key, which is
      // otherwise invisible without a debugger.
      // `hide()` zeroes lastShownAt before ordering out, so a 0 here means the
      // blur is the *consequence* of a dismissal rather than something
      // stealing key status out from under a live palette. Printing the raw
      // subtraction in that case yields a meaningless epoch-sized number.
      console.log(
        `[palette] blur: ${
          this.lastShownAt === 0
            ? 'follows hide()'
            : `${Date.now() - this.lastShownAt}ms since show`
        }`
      )

      // Early-blur grace: when the activation hotkey was triggered by an
      // injected chord (AutoHotkey `*w::^!s` with Space still physically
      // held, PowerToys Keyboard Manager, etc.), the remapper's pending
      // key-ups arrive after our `forceForegroundWindow` returns, and the
      // previously-foreground app reclaims focus within a couple of frames
      // — usually before the renderer even signals ready. Treat that as
      // spurious: re-grab focus instead of dismissing. 250 ms is too fast
      // for a human click-away to conflict with it.
      if (process.platform === 'win32' && ownHwnd) {
        const sinceShow = Date.now() - this.lastShownAt
        if (sinceShow < BLUR_GRACE_MS) {
          try {
            const ok = forceForegroundWindow(ownHwnd)
            this.window.focus()
            console.log(
              `[palette] blur ignored: ${sinceShow}ms since show, re-focus ok=${ok}`
            )
          } catch (err) {
            console.warn('[palette] blur re-focus failed', err)
          }
          return
        }
      }

      if (process.platform === 'win32' && ownHwnd) {
        try {
          const onCurrent = isWindowOnCurrentDesktop(ownHwnd)
          console.log(`[palette] blur: ownHwnd=${fmtHwnd(ownHwnd)} onCurrentDesktop=${onCurrent}`)
          if (!onCurrent) {
            const result = focusTopmostOnCurrentDesktop(ownHwnd)
            console.log(
              `[palette] blur focus_topmost: ok=${result.ok} picked=${fmtHwnd(result.pickedHwnd)}`
            )
            for (const line of result.log) {
              console.log(`[palette] focus_topmost: ${line}`)
            }
          }
        } catch (err) {
          console.warn('[palette] blur focus_topmost failed', err)
        }
      }
      this.hide()
    })

    this.window.on('closed', () => {
      if (this.resizePersistTimer) {
        clearTimeout(this.resizePersistTimer)
        this.resizePersistTimer = null
      }
      this.window = null
    })

    // electron-vite sets this env var in dev.
    if (process.env.ELECTRON_RENDERER_URL) {
      this.window.loadURL(process.env.ELECTRON_RENDERER_URL + '#palette')
    } else {
      this.window.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: 'palette' })
    }
  }

  /**
   * Write the current size to settings, but only when the user is the one
   * who caused it.
   *
   * The size the user drags is meant to be permanent, and `show()` restores
   * it on every open — which is exactly why a bad write is so damaging:
   * settings are the only copy, so whatever lands here is what the palette
   * looks like from then on. Across some sleep/hibernate cycles Windows
   * hands the window back re-DPI'd against a generic 100% display, two
   * thirds of its size on a 150% panel (855x690 came back as 570x460). That
   * arrives as an ordinary `resize`, and writing it silently replaced the
   * dragged size for good.
   */
  private persistSizeIfUserDriven(reason: string): void {
    if (!this.window || this.window.isDestroyed()) return
    // A JS-driven move is in flight: Electron #9477 makes getSize() unreliable
    // for the duration, so nothing measured now is worth keeping.
    if (this.moveStart) return

    const [width, height] = this.window.getSize()
    // Avoid writing tiny transient sizes during mount / teardown.
    if (width < MIN_WIDTH || height < MIN_HEIGHT) return
    const stored = settingsStore.get().paletteSize
    if (stored?.width === width && stored.height === height) return

    if (
      SUPPORTS_RESIZE_INTENT &&
      Date.now() - this.lastUserResizeIntentAt > USER_RESIZE_INTENT_MS
    ) {
      // Anything within a pixel or two of what's stored is `setBounds`
      // rounding, not an event — dropping it silently is what keeps this
      // log worth reading. See DPI_ROUNDING_SLOP.
      // With nothing stored yet the baseline is what `show()` applies, so a
      // fresh profile doesn't log the same rounding on every open either.
      const baseline = stored ?? { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
      const drift = Math.max(
        Math.abs(width - baseline.width),
        Math.abs(height - baseline.height)
      )
      if (drift > DPI_ROUNDING_SLOP) {
        console.log(
          `[palette-bounds] ignoring non-user ${reason}: ${width}x${height}, ` +
            `keeping ${stored ? `${stored.width}x${stored.height}` : 'default'}`
        )
      }
      return
    }

    settingsStore.patch({ paletteSize: { width, height } })
    console.log(`[palette-bounds] persisted ${reason}: ${width}x${height}`)
  }

  /**
   * Watch the window's bounds and the display underneath it.
   *
   * Attached once and never torn down: the listeners are process-wide while
   * the window itself is rebuilt whenever Windows desktop affinity forces a
   * teardown, so they read `this.window` at fire time instead of capturing
   * it. The timer is the load-bearing half — a shrink that happens while the
   * machine is suspending, or one whose display event arrives coalesced with
   * everything else on resume, is invisible to the event hooks but cannot
   * hide from a sample taken a minute later.
   */
  private attachBoundsWatchdog(): void {
    if (this.boundsSampleTimer) return

    this.boundsSampleTimer = setInterval(
      () => this.sampleBounds('tick'),
      BOUNDS_SAMPLE_MS
    )
    this.boundsSampleTimer.unref()

    screen.on('display-metrics-changed', (_e, display, changed) =>
      this.sampleBounds(
        `display-metrics-changed(${changed.join('+')} on ${display.id})`,
        true
      )
    )
    screen.on('display-added', () => this.sampleBounds('display-added', true))
    screen.on('display-removed', () =>
      this.sampleBounds('display-removed', true)
    )

    powerMonitor.on('suspend', () => this.sampleBounds('power:suspend', true))
    powerMonitor.on('resume', () => this.sampleBounds('power:resume', true))
    powerMonitor.on('lock-screen', () => this.sampleBounds('power:lock', true))
    powerMonitor.on('unlock-screen', () =>
      this.sampleBounds('power:unlock', true)
    )
  }

  /**
   * One line describing where the window is and what it's sitting on.
   * Unforced samples are deduplicated against the previous line, so an idle
   * machine writes nothing and any line in the log is a real transition.
   */
  private sampleBounds(reason: string, force = false): void {
    const win = this.window
    if (!win || win.isDestroyed()) return

    let line: string
    try {
      const bounds = win.getBounds()
      const display = screen.getDisplayMatching(bounds)
      const { paletteSize: stored, palettePosition: pos } = settingsStore.get()
      line =
        `win=${bounds.width}x${bounds.height}@${bounds.x},${bounds.y} ` +
        `stored=${stored ? `${stored.width}x${stored.height}` : 'unset'}` +
        `@${pos ? `${pos.x},${pos.y}` : 'unset'} ` +
        `display=${display.size.width}x${display.size.height}` +
        `@${display.bounds.x},${display.bounds.y} ` +
        `scale=${display.scaleFactor} count=${screen.getAllDisplays().length} ` +
        `visible=${win.isVisible()}`
    } catch (err) {
      console.warn('[palette-bounds] sample failed', err)
      return
    }

    if (!force && line === this.lastBoundsSignature) return
    this.lastBoundsSignature = line
    console.log(`[palette-bounds] ${reason}: ${line}`)
  }

  show(moduleId: ModuleId, options: PaletteShowOptions = {}): void {
    // Windows virtual-desktop affinity: a BrowserWindow's HWND sticks to the
    // virtual desktop where it was last shown. Hide → switch desktop → show
    // re-reveals the HWND on the *original* desktop, invisibly to the user
    // on the new one. There's no public API to move the HWND, so destroy
    // and rebuild the window on desktops we haven't opened on yet. The
    // renderer is cheap to boot (plain Vite bundle, no async init).
    if (
      this.window &&
      !this.window.isDestroyed() &&
      process.platform === 'win32'
    ) {
      const hwnd = hwndOf(this.window)
      const onCurrent = hwnd ? isWindowOnCurrentDesktop(hwnd) : null
      console.log(
        `[palette] show: existing hwnd=${fmtHwnd(hwnd)} onCurrentDesktop=${onCurrent}`
      )
      if (hwnd && !onCurrent) {
        console.log(`[palette] show: destroying palette stuck on other desktop`)
        this.window.destroy()
        this.window = null
      }
    }

    // create() is idempotent and logs from inside itself when it
    // actually builds a new BrowserWindow, so the `reusing` line
    // here just documents the common path (existing window kept
    // alive across hide/show cycles). On macOS the only way we hit
    // a fresh create() at this point is if the window crashed; on
    // Windows it's the desktop-affinity teardown above.
    const reusing = !!this.window && !this.window.isDestroyed()
    if (reusing) {
      console.log('[palette] show: reusing existing window')
    }
    this.create()
    const win = this.window!

    // Remember which window had focus so we can restore it on dismiss.
    try {
      this.previousWindowId = getForegroundWindow() || null
    } catch {
      this.previousWindowId = null
    }
    // Same snapshot, different consumer: modules that scope their entries to
    // the app the user came from (User Commands) read it back during search.
    // Resolution is lazy, so this costs one assignment here.
    focusContext.capture(this.previousWindowId)

    if (process.platform === 'darwin') {
      // The Spaces-yank report ("opening the palette drops me on Desktop 1")
      // is only diagnosable from the outside if we record what we were
      // handed. `onCurrentSpace: false` here means the window we'd restore
      // focus to on Escape lives on another Space — the case hide() now
      // refuses to act on.
      const onCurrentSpace = this.previousWindowId
        ? isWindowOnCurrentDesktop(this.previousWindowId)
        : null
      console.log(
        `[palette] show(${moduleId}): previousWindow=${this.previousWindowId ?? 'none'} ` +
          `onCurrentSpace=${onCurrentSpace}`
      )
    }

    // Respect the persisted size if the user has resized before.
    const saved = settingsStore.get().paletteSize
    const width = Math.max(saved?.width ?? DEFAULT_WIDTH, MIN_WIDTH)
    const height = Math.max(saved?.height ?? DEFAULT_HEIGHT, MIN_HEIGHT)

    const { x, y } = resolvePalettePosition(width, height)
    win.setBounds({ x, y, width, height })
    // Cheap because it deduplicates: this only writes a line when the
    // window or its display differs from the last sample, which on the show
    // path means something moved it between opens.
    this.sampleBounds('show')

    // Show the window fully transparent so the compositor starts producing
    // fresh frames.  Hidden windows keep a stale compositor cache, causing
    // a one-frame flash of old content when later revealed.  By showing at
    // opacity 0, the window is invisible to the user but the compositor is
    // active and will paint the fresh content produced by the search below.
    //
    // Record the show timestamp *before* the call so the blur-grace window
    // covers any early-blur fired during this same tick (e.g. focus grab
    // triggered a blur on ourselves, or an injected-hotkey remapper racing
    // our foreground change).
    this.lastShownAt = Date.now()
    this.currentModuleId = moduleId
    win.setOpacity(0)
    if (process.platform === 'darwin') {
      // Re-assert all-Spaces membership on every open — clearing it first.
      //
      // The clear is not redundant. Electron's setVisibleOnAllWorkspaces ORs
      // NSWindowCollectionBehaviorCanJoinAllSpaces into the window's current
      // collectionBehavior and writes the result back, so when the bit is
      // already set the value is unchanged and AppKit has nothing new to push
      // to the WindowServer. Those two states really do drift: measured on a
      // live instance that had been up for hours, isVisibleOnAllWorkspaces()
      // reported true while the WindowServer had the palette on Space 1 and
      // nowhere else. That is what makes the palette render on Desktop 1 no
      // matter which desktop the user is on, and why a plain re-assert never
      // repaired it. Going false -> true forces a genuine state change.
      //
      // `skipTransformProcessType` keeps this off the TransformProcessType
      // path, which briefly hides the window and is only needed on the first
      // call (create() makes that one).
      win.setVisibleOnAllWorkspaces(false, {
        visibleOnFullScreen: false,
        skipTransformProcessType: true
      })
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
      // `orderFrontRegardless` — order the panel in without asking AppKit to
      // activate the app. `show()` would call
      // `[NSApp activateIgnoringOtherApps:NO]` first, and that is enough to
      // trigger macOS's switch-to-a-Space-with-this-app's-windows behavior
      // before the panel is even on screen. The `focus()` below is what makes
      // the panel key, and for a non-activating panel that costs no
      // activation. See the `type: 'panel'` note in create().
      win.showInactive()
    } else {
      win.show()
    }
    win.focus()

    // Windows foreground-lock: plain SetForegroundWindow from a background
    // process is routinely refused, which leaves the palette on-screen but
    // the *previous* app still owning keyboard focus (and any modifier keys
    // held during the activation hotkey). Next keystroke then fires a
    // shortcut on that app — e.g. Alt is still down from Super+Alt+Space so
    // pressing Space in the palette opens the IDE's system menu.
    //
    // Force the Z-order + input ownership via the AttachThreadInput trick
    // in the native addon. No-op on macOS (Cocoa doesn't gate focus).
    if (process.platform === 'win32') {
      const hwnd = hwndOf(win)
      console.log(
        `[palette] show: post-show hwnd=${fmtHwnd(hwnd)} previousWindowId=${fmtHwnd(this.previousWindowId)}`
      )
      if (hwnd) {
        try {
          const ok = forceForegroundWindow(hwnd)
          console.log(`[palette] show: forceForeground result=${ok}`)
        } catch (err) {
          console.warn('[palette] forceForeground failed', err)
        }
      }
    }

    // "Switch to English on open" — flip the system input source so the
    // user can type the query without first cycling layouts. Done after
    // the focus grab so on Windows `WM_INPUTLANGCHANGEREQUEST` lands on
    // the palette window (the only HWND we care about); on macOS the
    // change is system-wide and order doesn't matter. The native call
    // is a no-op when English isn't installed as a system input source.
    if (settingsStore.get().paletteSwitchToEnglish) {
      try {
        setInputLanguage('en')
      } catch (err) {
        console.warn('[palette] setInputLanguage(en) failed', err)
      }
    }

    this.cancelPendingReveal?.()
    this.cancelPendingReveal = null

    const reveal = (): void => {
      this.cancelPendingReveal?.()
      this.cancelPendingReveal = null
      if (win.isDestroyed()) return
      // Guard: if the window was hidden (e.g. blur) during the search,
      // don't re-reveal it.
      if (!win.isVisible()) return
      win.setOpacity(1)
      if (process.platform === 'darwin') this.ensureOnCurrentSpace(moduleId, options)
    }

    // Wait for the renderer to signal it has fresh results.
    // Timeout ensures the window still shows if something goes wrong.
    let timeout: NodeJS.Timeout | null = null
    const onReady = (): void => reveal()
    ipcMain.once('palette:ready', onReady)

    // Tell the renderer to reset & search. A window that was just built —
    // the wrong-Space rebuild, the Windows desktop-affinity teardown — is
    // still loading its page here, and a message sent before the page is
    // up is lost: the palette then opened with no module, so every query
    // came back empty. Hold the send until the load finishes; the preload
    // keeps it until React subscribes.
    const payload: PaletteShowPayload = { ...options, initialModuleId: moduleId }
    const send = (): void => {
      if (win.isDestroyed()) return
      win.webContents.send('palette:show', payload)
      timeout = setTimeout(reveal, 400)
    }
    const contents = win.webContents
    if (contents.isLoading()) {
      contents.once('did-finish-load', send)
    } else {
      send()
    }

    this.cancelPendingReveal = () => {
      ipcMain.removeListener('palette:ready', onReady)
      if (timeout) clearTimeout(timeout)
      if (!contents.isDestroyed()) contents.removeListener('did-finish-load', send)
    }
  }

  hide(restoreFocus = false): void {
    if (this.window && !this.window.isDestroyed() && this.window.isVisible()) {
      // Capture the palette's HWND *before* hiding — we need it to exclude
      // ourselves from the topmost-fallback lookup below.
      const ownHwnd = hwndOf(this.window)
      // Collapse the blur-grace window so the blur event that `hide()`
      // itself fires can't trigger a re-focus into the now-hidden window.
      this.lastShownAt = 0
      // macOS animates `NSWindow.orderOut:` by default — a ~150ms
      // soft fade. Setting alphaValue to 0 BEFORE hide() makes the
      // visual disappearance instant from the user's POV: pixels go
      // transparent the moment Esc is pressed, the OS animation
      // then runs on a window that's already invisible. Cheap no-op
      // on Windows / Linux where hide() is already snap-instant.
      // show() always re-sets opacity to 0 then 1 (the reveal
      // dance), so leaving alphaValue at 0 here is fine — the next
      // show pass takes the window back to opaque cleanly.
      this.window.setOpacity(0)
      this.window.hide()
      if (restoreFocus && this.previousWindowId) {
        try {
          // The desktop check is not Windows-only any more. On macOS
          // `focusWindow` activates the owning process, and activating a
          // process whose windows live on another Space swooshes the user
          // there — the exact yank this class is trying to avoid. The
          // remembered window can end up off-Space while the palette is open
          // (the user switched desktops, or the app closed/moved the window),
          // so ask before restoring instead of assuming.
          if (isWindowOnCurrentDesktop(this.previousWindowId)) {
            // Remembered window still lives on the current desktop — restore
            // focus to it directly, which preserves exact "Esc goes back to
            // what I had" semantics.
            nativeFocus(this.previousWindowId)
          } else if (ownHwnd) {
            // Remembered window is on a *different* virtual desktop. Calling
            // SetForegroundWindow on it would yank the user across desktops.
            // Instead, hand focus to whatever's on top of the current desktop
            // — closest approximation of "dismiss and return to my work".
            // Plain `win.hide()` on an alwaysOnTop window doesn't reliably
            // promote anything, so we do it explicitly.
            const result = focusTopmostOnCurrentDesktop(ownHwnd)
            // Temporary diagnostic: print each candidate considered so we
            // can see which windows AHK (or anything else) is injecting
            // into the Z-order and whether our filter strips them.
            for (const line of result.log) {
              console.log(`[palette] focus_topmost: ${line}`)
            }
          }
        } catch {
          // Window may no longer exist — ignore.
        }
      }
    }
    this.previousWindowId = null
    this.currentModuleId = null
    // Callers that act on the previously-focused app (keystroke user
    // commands) read the context *before* asking us to hide, so dropping it
    // here can't race them — and it keeps a stale app from scoping the next
    // palette session if `show()` fails to capture a new one.
    focusContext.clear()
  }

  /**
   * Hotkey-driven entry point: open the palette for `moduleId`, OR handle a
   * re-press if it's already open showing that same module. Pressing a
   * *different* module's hotkey while the palette is up still switches into
   * that module — only the same-hotkey-twice case is special:
   *
   *  - 'dismiss' (default): close the palette, press-to-toggle.
   *  - 'activate-second': ask the renderer to execute the second result row
   *    instead. Window-switcher opts in: its list is z-ordered, so row two
   *    is the previously focused window and a double-press becomes an
   *    Alt+Tab-style quick switch. The renderer queues the request if the
   *    initial search hasn't landed yet (fast double-tap).
   */
  toggle(
    moduleId: ModuleId,
    secondPress: DirectLaunchSecondPress = 'dismiss',
    options: PaletteShowOptions = {}
  ): void {
    if (
      this.window &&
      !this.window.isDestroyed() &&
      this.window.isVisible() &&
      this.currentModuleId === moduleId
    ) {
      if (secondPress === 'activate-second') {
        this.window.webContents.send('palette:activate-second')
        return
      }
      this.hide(true)
      return
    }
    this.show(moduleId, options)
  }

  /**
   * macOS: confirm the palette actually landed on the Space the user is
   * looking at, and rebuild it if it didn't.
   *
   * Belt to the forced all-Spaces toggle's braces. Once the WindowServer has
   * pinned a window to a single Space, nothing we set on that NSWindow is
   * guaranteed to move it — but a window created *now* always joins the
   * current Space. That's the same escape hatch show() already uses for
   * Windows virtual-desktop affinity, and it's cheap here for the same
   * reason: the renderer is a plain Vite bundle with no async init.
   *
   * Called from reveal(), which runs at least one event-loop turn after
   * showInactive(). That matters — the WindowServer needs a turn to register
   * the window, so this check reads false synchronously after the show call
   * and true from the next turn onward.
   */
  private ensureOnCurrentSpace(moduleId: ModuleId, options: PaletteShowOptions): void {
    const win = this.window
    if (!win || win.isDestroyed() || !win.isVisible()) return

    let onCurrentSpace: boolean
    try {
      // A pid-only id asks "does this process have any window on the current
      // Space?". Coarser than checking the palette's own window — a Desktop
      // Hint visible at the same moment would also answer yes — but macOS
      // gives no public way to get a BrowserWindow's CGWindowID, and in the
      // failure mode we care about every one of our windows is stranded on
      // the same wrong Space anyway.
      onCurrentSpace = isWindowOnCurrentDesktop(String(process.pid))
    } catch (err) {
      console.warn('[palette] Space check failed', err)
      return
    }

    if (onCurrentSpace) {
      this.spaceRepairInFlight = false
      return
    }
    if (this.spaceRepairInFlight) {
      console.warn(
        '[palette] still off-Space after a rebuild — leaving it be for this open'
      )
      this.spaceRepairInFlight = false
      return
    }

    console.warn(
      '[palette] opened on another Space (all-Spaces membership lost) — rebuilding'
    )
    this.spaceRepairInFlight = true
    win.destroy()
    this.window = null
    this.show(moduleId, options)
  }

  getBrowserWindow(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  // ─── JS-driven drag (from a click on the search input) ──────────────────
  //
  // `-webkit-app-region: drag` can't cover the input because it would block
  // focus + typing. Instead the renderer listens for pointerdown on the
  // input, and once the pointer moves past a threshold it pipes deltas here.

  startMove(): void {
    if (!this.window || this.window.isDestroyed()) return
    const [x, y] = this.window.getPosition()
    const [width, height] = this.window.getSize()
    this.moveStart = { x, y, width, height }
  }

  moveBy(dx: number, dy: number): void {
    if (!this.window || this.window.isDestroyed() || !this.moveStart) return
    const { x, y, width, height } = this.moveStart
    // Electron #9477 workaround: always pass explicit width/height captured
    // at drag start. Using setPosition (or setBounds that re-reads getSize)
    // causes the window to bloat by a pixel or two each call on non-100%
    // DPI. This keeps the size frozen for the entire gesture.
    this.window.setBounds({
      x: Math.round(x + dx),
      y: Math.round(y + dy),
      width,
      height
    })
  }

  endMove(): void {
    this.moveStart = null
    if (!this.window || this.window.isDestroyed()) return
    const [x, y] = this.window.getPosition()
    const stored = settingsStore.get().palettePosition
    if (stored?.x === x && stored.y === y) return
    settingsStore.patch({ palettePosition: { x, y } })
  }
}

export const paletteWindow = new PaletteWindow()
