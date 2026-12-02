import { execFileSync } from 'child_process'

/**
 * macOS clean-up for the CapsLock→F19 `hidutil` remap.
 *
 * The native addon calls `hidutil property --set ...` at hook-install time
 * to get proper KeyDown/KeyUp events for the physical CapsLock key (see
 * native/src/remap/macos.rs). The graceful revert path runs from
 * `MacosHook::stop()` on `will-quit`.
 *
 * Gap: `will-quit` doesn't fire on hard crashes, SIGKILL, OOM, or log-outs
 * mid-session, so the mapping can outlive the runwa process and leave
 * CapsLock generating F19 system-wide. `cleanupStaleCapsLockRemap()` runs at
 * every runwa launch and clears it, so no manual escape hatch is needed (the
 * tray item "Reset CapsLock HID remap" is gone).
 */

// HID Usage Page 0x07 (Keyboard/Keypad), usage 0x39 = CapsLock.
const HID_USAGE_CAPS_LOCK = '30064771129'
// HID Usage Page 0x07, usage 0x6E = Keyboard F19.
const HID_USAGE_F19 = '30064771182'

const HIDUTIL = '/usr/bin/hidutil'
/** For the log: the command that clears every user mapping by hand. */
const MANUAL_RESET = `hidutil property --set '{"UserKeyMapping":[]}'`

function currentMapping(): string | null {
  try {
    return execFileSync(HIDUTIL, ['property', '--get', 'UserKeyMapping'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    console.warn('[keyboard-remap] hidutil get failed:', err)
    return null
  }
}

function clearMapping(): void {
  try {
    execFileSync(HIDUTIL, ['property', '--set', '{"UserKeyMapping":[]}'], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    console.warn('[keyboard-remap] hidutil clear failed:', err)
  }
}

/**
 * The distinct `Src→Dst` pairs in `hidutil property --get UserKeyMapping`.
 * hidutil prints the mapping once per HID service (every keyboard, trackpad
 * and virtual device — easily a hundred), so the same entry repeats; only
 * the distinct pairs say whether anything besides ours is configured.
 */
export function mappingPairs(output: string): Set<string> {
  const pairs = new Set<string>()
  for (const entry of output.match(/\{[^{}]*\}/g) ?? []) {
    const src = /HIDKeyboardModifierMappingSrc\s*=\s*(\d+)/.exec(entry)?.[1]
    const dst = /HIDKeyboardModifierMappingDst\s*=\s*(\d+)/.exec(entry)?.[1]
    if (src && dst) pairs.add(`${src}->${dst}`)
  }
  return pairs
}

/**
 * Self-heal at launch: clears the mapping when our CapsLock→F19 pair is the
 * only one configured (on any number of HID services). Third-party mappings
 * are left alone — the user would rather see a log line than have another
 * tool's config silently wiped.
 */
export function cleanupStaleCapsLockRemap(): void {
  if (process.platform !== 'darwin') return
  const mapping = currentMapping()
  if (!mapping) return

  const pairs = mappingPairs(mapping)
  const ours = `${HID_USAGE_CAPS_LOCK}->${HID_USAGE_F19}`
  if (!pairs.has(ours)) return

  if (pairs.size === 1) {
    clearMapping()
    console.log('[keyboard-remap] cleared stale CapsLock→F19 hidutil mapping')
    return
  }

  console.warn(
    '[keyboard-remap] stale CapsLock→F19 hidutil mapping detected, but ' +
      `${pairs.size - 1} other mapping(s) also present — leaving alone to ` +
      `avoid clobbering. To clear every mapping by hand: ${MANUAL_RESET}`
  )
}
