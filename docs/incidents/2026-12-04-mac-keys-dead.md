# 2026-12-04: the keys stopped working in Runwa on the Mac

## What happened

The CapsLock layer and desktop switching stopped responding. The owner could not move between desktops. Runwa kept running and did not crash.

## Cause

macOS secure input was on and stayed on. While it is on, the system keeps every key press from event taps, including Runwa's. At 13:45–13:50 the window server kept `IsSecureEventInputEnabled = true`. The app it named as the last to turn secure input on changed with focus: loginwindow (seen in `ioreg`), then Telegram, then Claude. macOS counts these requests across the whole system, so the app it names is a lead, not proof.

It was not a code regression. The installed 0.1.202 (`a45678f`) ran with Accessibility granted (`accessibility=true` in the log). Its keyboard tap was installed and enabled. The same build handled hotkeys at 12:10 (the palette opened). The changes from 3 December are either Windows-only (`3627341`) or settings UI only (`2818495`).

## Why nobody noticed

Runwa checked secure input on every event and passed the event through without saying anything. The log had no line about it. From the outside it looked as if the keys had broken. `prod-iter.sh` checked only that the process started, not that it could hear the keyboard.

## What was done

- **Runwa reports secure input.** The hook reports each change to JS, with no polling. If secure input stays on for 4 s, a notification names the app that turned it on last and says to lock and unlock the screen. A log line `[keyboard-remap] secure input on` is written too. Code: `native/src/remap/secure_input.rs` and `src/main/modules/keyboard-remap/secure-input.ts`, with a Rust test for the change detection.
- **The tap recovers by itself.** When macOS disabled the tap (`TapDisabledByTimeout` or `TapDisabledByUserInput`), the callback used to only return, and the keys stayed dead until a restart. Now the callback turns the tap back on and logs it. This was not today's cause, but it fails the same way.
- **`prod-iter.sh` checks the keys after install (step 7/8).** It checks that the log for the new process shows `accessibility=true` and a started hook, that `scripts/mac-keys-check.swift` finds an enabled keyboard tap, and that secure input is off. If any check fails, it stops before the push.
- **A manual check.** Run `swift scripts/mac-keys-check.swift $(pgrep -x Runwa)`. It is read-only and presses nothing. Exit codes: 0 OK, 1 no enabled tap, 2 secure input is on.
- **README** (Keyboard Remap) explains how to recognise and clear secure input.

## What was checked

- Checked live: secure input state and its holder, from the window server and through the new native export; Runwa's taps and their state; the `mac-keys-check.swift` exit code (2 while secure input was on); the step 7 log checks against the running Runwa.
- Tests: `cargo test` (all pass) and `npm run typecheck`.
- Not checked live: the notification and the tap re-enable in an installed build. Installing needs the owner's go-ahead.
