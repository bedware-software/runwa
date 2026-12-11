/**
 * Spotting a modifier libuiohook thinks is held while it is not (Windows).
 *
 * libuiohook keeps its own modifier mask and changes it only on the key
 * events its hook sees. A key released on the secure desktop never reaches
 * the hook: Win after Win+L, Ctrl and Alt after Ctrl+Alt+Del (also when the
 * user then presses Cancel, which fires neither unlock nor resume). From then
 * on every keystroke carries the flag, and hotstrings treat each one as a
 * shortcut.
 *
 * The check compares each event's flags with the real key state. One
 * mismatch is not enough: events reach JS a little after they happen, so a
 * quick Ctrl+C can have Ctrl already up by then. A stuck mask repeats on
 * every keystroke, a late event does not, so the tracker calls a modifier
 * stuck only on the second mismatch in a row.
 */

export interface ModifierFlags {
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
}

export interface PhysicalModifiers {
  shift: boolean
  ctrl: boolean
  alt: boolean
  meta: boolean
}

/** Flags the event says are held but the keyboard says are not. */
export function phantomModifiers(e: ModifierFlags, real: PhysicalModifiers): ModifierFlags {
  return {
    shiftKey: e.shiftKey && !real.shift,
    ctrlKey: e.ctrlKey && !real.ctrl,
    altKey: e.altKey && !real.alt,
    metaKey: e.metaKey && !real.meta
  }
}

export function anyFlag(f: ModifierFlags): boolean {
  return f.shiftKey || f.ctrlKey || f.altKey || f.metaKey
}

export type StuckVerdict =
  /** Flags match the keyboard. */
  | { kind: 'ok' }
  /** First mismatch: pass the event as it is and wait for the next one. */
  | { kind: 'suspect' }
  /** Second mismatch in a row: these flags are stuck. */
  | { kind: 'stuck'; phantom: ModifierFlags }

export class StuckModifierTracker {
  private suspect = false

  check(e: ModifierFlags, real: PhysicalModifiers): StuckVerdict {
    const phantom = phantomModifiers(e, real)
    if (!anyFlag(phantom)) {
      this.suspect = false
      return { kind: 'ok' }
    }
    if (!this.suspect) {
      this.suspect = true
      return { kind: 'suspect' }
    }
    this.suspect = false
    return { kind: 'stuck', phantom }
  }

  reset(): void {
    this.suspect = false
  }
}

/** The event with the stuck flags cleared. */
export function withoutPhantom<T extends ModifierFlags>(e: T, phantom: ModifierFlags): T {
  return {
    ...e,
    shiftKey: e.shiftKey && !phantom.shiftKey,
    ctrlKey: e.ctrlKey && !phantom.ctrlKey,
    altKey: e.altKey && !phantom.altKey,
    metaKey: e.metaKey && !phantom.metaKey
  }
}
