# 2026-12-04: the keys stopped working in Runwa on the Mac

## What happened

The CapsLock layer and desktop switching stopped responding. The owner could not move between desktops. Runwa kept running and did not crash.

## Cause

macOS secure input was on and stayed on. While it is on, the system keeps every key press from event taps, including Runwa's. The Space layer did nothing, and CapsLock only beeped: it arrived in apps as F19, the key Runwa maps it to. The holder in the I/O Registry (`ioreg`, `IOConsoleUsers`) was `loginwindow` the whole time. Locking and unlocking the screen (Ctrl+Cmd+Q) did not release it. A reboot did, at about 14:40.

`CGSessionCopyCurrentDictionary` gave a misleading lead. It named whichever app was in front (Claude, Telegram, Finder), so for a while the diagnosis pointed at those apps.

It was not a code regression. The installed 0.1.202 (`a45678f`) ran with Accessibility granted, and its keyboard taps were installed and enabled. The changes from 2–3 December were checked: `43d3e67` (the tray item for the CapsLock HID mapping) only clears and re-applies the CapsLock→F19 mapping at launch; `3627341` is Windows-only; `2818495` changes only the settings UI.

A second problem showed up along the way. The Runwa process started at 13:43 froze on its main thread (FrontBoardServices `performAsyncAndWait` during window scene creation). uiohook's tap thread waited on the main thread through `dispatch_sync`, and macOS disabled that tap. `kill -9` and a relaunch cleared it. Its cause is still open.

## Why nobody noticed

Runwa checked secure input on every event and passed the event through without saying anything. The log had no line about it. From the outside it looked as if the keys had broken. `prod-iter.sh` checked only that the process started, not that it could hear the keyboard.

## What was done

- **Runwa reports secure input.** The hook reports each change to JS, with no polling. If secure input stays on for 4 s, a notification names the holder (read from the I/O Registry) and says what to do. A log line `[keyboard-remap] secure input on` is written too. Code: `native/src/remap/secure_input.rs` and `src/main/modules/keyboard-remap/secure-input.ts`, with a Rust test for the change detection.
- **The tap recovers by itself.** When macOS disabled the tap (`TapDisabledByTimeout` or `TapDisabledByUserInput`), the callback used to only return, and the keys stayed dead until a restart. Now the callback turns the tap back on and logs it. This was not today's cause, but it fails the same way.
- **`prod-iter.sh` checks the keys after install (step 7/8).** It checks that the log for the new process shows `accessibility=true` and a started hook, that `scripts/mac-keys-check.swift` finds an enabled keyboard tap, and that secure input is off. If any check fails, it stops before the push.
- **A manual check.** Run `swift scripts/mac-keys-check.swift $(pgrep -x Runwa)`. It is read-only and presses nothing. Exit codes: 0 OK, 1 no enabled tap, 2 secure input is on.
- **README** (Keyboard Remap) explains how to recognise and clear secure input.

## What was checked

- Checked live: secure input state and its holder, from the window server and through the new native export; Runwa's taps and their state; the `mac-keys-check.swift` exit code (2 while secure input was on); the step 7 log checks against the running Runwa.
- Tests: `cargo test` (all pass) and `npm run typecheck`.
- Checked live: after the reboot, `mac-keys-check.swift` reports OK, and the owner confirmed that the keys work. The holder read from the I/O Registry matches `ioreg` (checked with a test process that turned secure input on for 4 s).
- Not checked live: the notification and the tap re-enable in an installed build. Installing needs the owner's go-ahead.

## Open

- Why the main thread froze in FrontBoardServices at 13:43. If it happens again, run `sample <pid> 3` and look at the main thread.
