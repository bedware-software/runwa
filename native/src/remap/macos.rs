//! macOS keyboard hook via `CGEventTap`.
//!
//! Architecture:
//!   - A dedicated thread creates the tap, wraps it in a CFRunLoopSource,
//!     adds it to the thread's CFRunLoop, then calls `CFRunLoopRun`.
//!   - The tap callback consults a global state machine (guarded by a
//!     mutex) and either forwards (`Some(event)`), suppresses (`None`), or
//!     emits synthetic events via `CGEventPost` before suppressing the
//!     original.
//!   - Re-entry protection: synthetic events carry our tag in
//!     `EVENT_SOURCE_USER_DATA`; the callback skips anything carrying it.
//!   - `TapDisabledByTimeout` / `TapDisabledByUserInput` are re-enabled in
//!     the callback so the hook self-heals.

use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, Ordering};
use std::sync::Arc;
use std::thread;

use core_foundation::base::TCFType;
use core_foundation::runloop::{kCFRunLoopCommonModes, CFRunLoop, CFRunLoopSource};
use core_foundation_sys::mach_port::CFMachPortCreateRunLoopSource;
use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTap, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
    CGEventType, CallbackResult, EventField, KeyCode,
};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use once_cell::sync::Lazy;
use parking_lot::{Condvar, Mutex};
use smallvec::{smallvec, SmallVec};

use super::rules::{LanguageCode, Modifier, ModifierMask, NamedKey, ResolvedRules, SyntheticEvent};
use super::state::{Action, EventKind, LogicalKey, RawEvent, StateMachine};
use super::synth::INJECT_TAG;

// ---------------------------------------------------------------------------
// Tap self-heal
//
// macOS disables a tap whose callback runs too long (`TapDisabledByTimeout`)
// or on some user input (`TapDisabledByUserInput`), and then delivers one
// event of that type. Unless the tap is enabled again right there, the
// keyboard stays dead until Runwa restarts. The callback only gets the event,
// not the tap, so the hook thread parks the tap's mach port here.

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventTapEnable(tap: *mut std::ffi::c_void, enable: bool);
}

static TAP_PORT: AtomicPtr<std::ffi::c_void> = AtomicPtr::new(std::ptr::null_mut());
/// How many times macOS disabled the tap and we turned it back on.
static TAP_REENABLED: AtomicU32 = AtomicU32::new(0);

/// Turn the tap back on after macOS disabled it. Returns false when there is
/// no live tap to enable (between `stop` and the thread winding down).
fn reenable_tap() -> bool {
    let port = TAP_PORT.load(Ordering::Acquire);
    if port.is_null() {
        return false;
    }
    unsafe { CGEventTapEnable(port, true) };
    TAP_REENABLED.fetch_add(1, Ordering::Relaxed);
    true
}

// ---------------------------------------------------------------------------
// Handle + registry state

pub struct MacosHook {
    running: Arc<AtomicBool>,
    run_loop: Arc<Mutex<Option<CFRunLoop>>>,
    join: Option<thread::JoinHandle<()>>,
    /// True iff we called `hidutil` to remap CapsLock→F19 at install
    /// time. Determines whether `stop()` reverts the mapping.
    capslock_remapped: bool,
}

impl super::HookHandle for MacosHook {
    fn stop(mut self: Box<Self>) {
        self.running.store(false, Ordering::SeqCst);
        if let Some(rl) = self.run_loop.lock().take() {
            rl.stop();
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
        if self.capslock_remapped {
            disable_capslock_hid_remap();
        }
    }
}

struct ActiveHook {
    sm: StateMachine,
    modifiers: ModifierMask,
}

static SM_SLOT: Lazy<Mutex<Option<ActiveHook>>> = Lazy::new(|| Mutex::new(None));

// ---------------------------------------------------------------------------

pub fn install(rules: ResolvedRules) -> Result<MacosHook, String> {
    {
        let guard = SM_SLOT.lock();
        if guard.is_some() {
            return Err("keyboard remap already active".into());
        }
    }

    // If the user has a capslock rule, fire off the HID-level CapsLock→F19
    // remap *before* installing the tap, so the very first physical press
    // arrives as F19 rather than a lock-toggle. Failure here is logged but
    // non-fatal — the state machine will simply never see CapsLock events.
    let capslock_remapped = if rules.triggers.contains_key(&LogicalKey::CapsLock) {
        match enable_capslock_hid_remap() {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[keyboard-remap] hidutil remap failed: {e}");
                false
            }
        }
    } else {
        false
    };

    // Record the configured Space-switch chord for the inject paths, which
    // read it via `switch_workspace_modifiers()` and don't hold the rules.
    *MAC_SWITCH_MODIFIERS.lock() = rules.macos_switch_workspace_modifiers.clone();

    {
        let mut guard = SM_SLOT.lock();
        *guard = Some(ActiveHook {
            sm: StateMachine::new(rules),
            modifiers: ModifierMask::EMPTY,
        });
    }

    let running = Arc::new(AtomicBool::new(true));
    let run_loop = Arc::new(Mutex::new(None::<CFRunLoop>));
    let ready_state = Arc::new(Mutex::new(ReadyState::Pending));
    let ready_cv = Arc::new(Condvar::new());

    let running_clone = running.clone();
    let run_loop_clone = run_loop.clone();
    let ready_state_clone = ready_state.clone();
    let ready_cv_clone = ready_cv.clone();

    let join = thread::Builder::new()
        .name("runwa-keyboard-hook".into())
        .spawn(move || {
            match install_tap_on_current_thread() {
                Ok(tap) => {
                    // Store run loop for external stop().
                    let current_loop = CFRunLoop::get_current();
                    *run_loop_clone.lock() = Some(current_loop);

                    tap.enable();
                    TAP_PORT.store(
                        tap.mach_port().as_concrete_TypeRef() as *mut std::ffi::c_void,
                        Ordering::Release,
                    );

                    {
                        let mut s = ready_state_clone.lock();
                        *s = ReadyState::Installed;
                        ready_cv_clone.notify_all();
                    }

                    // Blocks until CFRunLoopStop is called.
                    CFRunLoop::run_current();

                    // Tap dropped here (goes out of scope) — cleans up the
                    // underlying mach port, so nobody may enable it after.
                    TAP_PORT.store(std::ptr::null_mut(), Ordering::Release);
                    drop(tap);
                }
                Err(e) => {
                    let mut s = ready_state_clone.lock();
                    *s = ReadyState::Failed(e);
                    ready_cv_clone.notify_all();
                }
            }

            // Clear the state machine slot so a subsequent install() works.
            *SM_SLOT.lock() = None;
            running_clone.store(false, Ordering::SeqCst);
        })
        .map_err(|e| format!("spawn hook thread: {e}"))?;

    // Wait until the install succeeds or fails.
    let mut guard = ready_state.lock();
    while matches!(*guard, ReadyState::Pending) {
        ready_cv.wait(&mut guard);
    }
    match std::mem::replace(&mut *guard, ReadyState::Pending) {
        ReadyState::Installed => Ok(MacosHook {
            running,
            run_loop,
            join: Some(join),
            capslock_remapped,
        }),
        ReadyState::Failed(e) => {
            *SM_SLOT.lock() = None;
            if capslock_remapped {
                disable_capslock_hid_remap();
            }
            Err(e)
        }
        ReadyState::Pending => unreachable!(),
    }
}

enum ReadyState {
    Pending,
    Installed,
    Failed(String),
}

// ---------------------------------------------------------------------------

fn install_tap_on_current_thread() -> Result<CGEventTap<'static>, String> {
    let events = vec![
        CGEventType::KeyDown,
        CGEventType::KeyUp,
        CGEventType::FlagsChanged,
        // Mouse-downs are surfaced to the state machine as non-trigger
        // interruptions so a Shift-held click doesn't leave Pending(Shift)
        // alive — otherwise releasing Shift fires its `on_tap` (e.g.
        // Cmd+Space) and the user gets an unwanted Spotlight pop-up after
        // every Shift+click. Dragged / wheel events stay out: they fire too
        // often to be worth running through the state machine, and the
        // initial *Down has already done the interrupting.
        CGEventType::LeftMouseDown,
        CGEventType::RightMouseDown,
        CGEventType::OtherMouseDown,
    ];

    let tap = CGEventTap::new(
        CGEventTapLocation::HID,
        CGEventTapPlacement::HeadInsertEventTap,
        CGEventTapOptions::Default,
        events,
        tap_callback,
    )
    .map_err(|_| "CGEventTapCreate failed (Accessibility permission likely missing)".to_string())?;

    // Add the tap's mach port to the current run loop in common modes.
    let source = unsafe {
        let raw_source = CFMachPortCreateRunLoopSource(
            std::ptr::null_mut(),
            tap.mach_port().as_concrete_TypeRef(),
            0,
        );
        if raw_source.is_null() {
            return Err("CFMachPortCreateRunLoopSource returned null".into());
        }
        CFRunLoopSource::wrap_under_create_rule(raw_source)
    };
    let run_loop = CFRunLoop::get_current();
    run_loop.add_source(&source, unsafe { kCFRunLoopCommonModes });

    Ok(tap)
}

// ---------------------------------------------------------------------------
// Secure input
//
// macOS turns on secure event input while the lock screen / login window is
// up, and apps do the same around password fields (Chrome, Safari, Terminal
// with "Secure Keyboard Entry"). While it's on our tap stops receiving
// KeyDown/KeyUp — but FlagsChanged still arrives. That asymmetry is what
// makes a half-blind state machine dangerous: typing Shift+L at the login
// window looks like a *bare* Shift press-and-release, so a `left_shift:
// on_tap:` rule ghost-fires its chord into the password field (a
// [ctrl, alt, cmd, a] tap lands as Select All).
//
// Nothing we could do with the events we can still see is correct, so we
// unwind whatever layer was in flight and forward everything untouched
// until secure input clears.

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn IsSecureEventInputEnabled() -> core_foundation_sys::base::Boolean;
}

pub(super) fn secure_input_enabled() -> bool {
    // ~4ns per call — cheap enough to ask on every event, which beats
    // caching it: macOS offers no notification when the flag flips.
    unsafe { IsSecureEventInputEnabled() != 0 }
}

// ---------------------------------------------------------------------------
// Tap callback

fn tap_callback(
    _proxy: core_graphics::event::CGEventTapProxy,
    etype: CGEventType,
    event: &CGEvent,
) -> CallbackResult {
    // Self-heal: if macOS disabled us, re-enable and let the event through.
    if matches!(
        etype,
        CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
    ) {
        // Until 2026-12-04 this only returned, so one slow callback left
        // the keyboard dead until a restart.
        let healed = reenable_tap();
        eprintln!(
            "[keyboard-remap] macOS disabled the tap ({etype:?}); re-enabled: {healed} (total {})",
            TAP_REENABLED.load(Ordering::Relaxed)
        );
        return CallbackResult::Keep;
    }

    // Tell JS when secure input flips: while it's on, every KeyDown/KeyUp
    // stays away from us, and the user only sees dead keys. Clicks and
    // FlagsChanged still arrive, so this notices it without polling.
    super::secure_input::observe(secure_input_enabled());

    // Skip events we injected ourselves.
    let tag = event.get_integer_value_field(EventField::EVENT_SOURCE_USER_DATA);
    if tag == INJECT_TAG as i64 {
        return CallbackResult::Keep;
    }

    enum DecodedEvent {
        Key {
            kind: EventKind,
            key: LogicalKey,
        },
        Modifier {
            key: LogicalKey,
            modifier: Option<Modifier>,
            flag_bit: CGEventFlags,
        },
    }

    let decoded = match etype {
        CGEventType::KeyDown => {
            let kc = event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE) as u16;
            DecodedEvent::Key {
                kind: EventKind::KeyDown,
                key: keycode_to_logical(kc),
            }
        }
        CGEventType::KeyUp => {
            let kc = event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE) as u16;
            DecodedEvent::Key {
                kind: EventKind::KeyUp,
                key: keycode_to_logical(kc),
            }
        }
        CGEventType::FlagsChanged => {
            // macOS delivers modifier keys (CapsLock, Shift, Ctrl, Alt,
            // Cmd) as FlagsChanged, not KeyDown/KeyUp. At HID-tap level we
            // see both the rising and falling edge per physical press, so
            // we can recover down/up by looking at whether this key's flag
            // bit is currently set. We dispatch *every* modifier to the
            // state machine — if the user hasn't configured that key as a
            // trigger, `on_event` returns Forward and we keep the event.
            let kc = event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE) as u16;
            let Some((logical, modifier, flag_bit)) = modifier_keycode_to_logical(kc) else {
                return CallbackResult::Keep;
            };
            DecodedEvent::Modifier {
                key: logical,
                modifier,
                flag_bit,
            }
        }
        // Mouse buttons surface as a generic non-trigger key press —
        // `LogicalKey::Other` already has the right semantics ("interruption
        // that doesn't itself emit a synthetic keystroke"). For a modifier
        // trigger like Shift the state machine fires the transparent-modifier
        // arm, which returns `EmitThenForwardWithModifiers(ModifierDown, mask)` —
        // the action handler below stamps the modifier flag onto the click
        // CGEvent so it reaches the foreground app as e.g. a Shift+click,
        // not a naked click.
        CGEventType::LeftMouseDown | CGEventType::RightMouseDown | CGEventType::OtherMouseDown => {
            DecodedEvent::Key {
                kind: EventKind::KeyDown,
                key: LogicalKey::Other,
            }
        }
        _ => return CallbackResult::Keep,
    };

    // Snapshot the triggering event's flag state. This preserves the user's
    // real modifier keys (Shift, Ctrl, Cmd, …) across any synthetic events
    // we inject or forward: for example, holding Shift while pressing
    // Space+, must result in Shift+Home, not plain Home, because the user's
    // Shift should still be "on" when our synthesized Home fires.
    let event_flags = event.get_flags();

    let action = {
        let mut guard = SM_SLOT.lock();
        match guard.as_mut() {
            Some(active) => {
                let (kind, key, modifiers) = match decoded {
                    DecodedEvent::Key { kind, key } => {
                        let mut modifiers = active.modifiers;
                        modifiers.merge_missing_bases(modifier_mask_from_flags(event_flags));
                        (kind, key, modifiers)
                    }
                    DecodedEvent::Modifier {
                        key,
                        modifier,
                        flag_bit,
                    } => {
                        let kind = if let Some(m) = modifier {
                            if active.modifiers.contains_exact(m) {
                                active.modifiers.remove(m);
                                EventKind::KeyUp
                            } else {
                                active.modifiers.insert(m);
                                EventKind::KeyDown
                            }
                        } else if event_flags.contains(flag_bit) {
                            EventKind::KeyDown
                        } else {
                            EventKind::KeyUp
                        };
                        let mut modifiers = active.modifiers;
                        modifiers.merge_missing_bases(modifier_mask_from_flags(event_flags));
                        (kind, key, modifiers)
                    }
                };
                // Secure input: the modifier bookkeeping above still runs
                // (FlagsChanged keeps arriving, so `active.modifiers` stays
                // honest), but the state machine must not act on a stream
                // that's missing every KeyDown. Reset is idempotent — only
                // the first event after the flag flips returns anything.
                if secure_input_enabled() {
                    let release = active.sm.reset();
                    if release.is_empty() {
                        Action::Forward
                    } else {
                        Action::EmitThenForwardWithModifiers(release, ModifierMask::EMPTY)
                    }
                } else {
                    active.sm.on_event(RawEvent {
                        kind,
                        key,
                        modifiers,
                    })
                }
            }
            None => return CallbackResult::Keep,
        }
    };

    match action {
        Action::Forward => CallbackResult::Keep,
        Action::ForwardWithModifiers(mask) => {
            // Stamp the logically-held modifier(s) (e.g. CapsLock's transparent
            // Ctrl, or a `[any] → [ctrl, shift]` fallback) on top of the user's
            // real modifier state and forward. macOS — unlike Windows — doesn't
            // propagate synthetic modifier keydowns onto subsequent real
            // events, so without this stamp the second CapsLock+D after the
            // first CapsLock+D would arrive as a naked D.
            event.set_flags(event_flags | flags_for_mask(mask));
            CallbackResult::Keep
        }
        Action::Suppress => CallbackResult::Drop,
        Action::EmitTap(events) => {
            // Tap emission — do NOT inherit the trigger-up event's flags.
            // See the `EmitTap` doc comment: posting with `event_flags`
            // leaks stale synthetic-modifier state into the output and
            // makes apps like Zed observe Ctrl+Esc for what should be a
            // naked Esc.
            inject(events.as_slice(), CGEventFlags::empty());
            CallbackResult::Drop
        }
        Action::Emit(events) => {
            inject(events.as_slice(), event_flags);
            CallbackResult::Drop
        }
        Action::EmitThenForwardWithModifiers(events, mask) => {
            // Inject the synth events (typically ModifierDowns), then stamp
            // the modifier flag(s) onto the user's real event before letting
            // it through. The forwarded event is a real keystroke (no
            // INJECT_TAG, real source PID), so the macOS app switcher and
            // similar system services that filter synthetic events still
            // see it. The stamped flags tell the receiving process the
            // modifiers are held without us needing the OS to track them
            // physically (which CGEventPost can't do reliably).
            inject(events.as_slice(), event_flags);
            event.set_flags(event_flags | flags_for_mask(mask));
            CallbackResult::Keep
        }
    }
}

// ---------------------------------------------------------------------------
// Keycode mapping (macOS virtual keycodes → LogicalKey)

// Carbon virtual keycodes not exposed by the `core-graphics` crate.
// Source: HIToolbox/Events.h. US-ANSI layout assumed.
const KC_LEFT: u16 = 0x7B;
const KC_RIGHT: u16 = 0x7C;
const KC_DOWN: u16 = 0x7D;
const KC_UP: u16 = 0x7E;
const KC_HOME: u16 = 0x73;
const KC_END: u16 = 0x77;
const KC_PGUP: u16 = 0x74;
const KC_PGDN: u16 = 0x79;
const KC_GRAVE: u16 = 0x32;
const KC_MINUS: u16 = 0x1B;
const KC_EQUAL: u16 = 0x18;
const KC_LBRACKET: u16 = 0x21;
const KC_RBRACKET: u16 = 0x1E;
const KC_BACKSLASH: u16 = 0x2A;
const KC_SEMICOLON: u16 = 0x29;
const KC_QUOTE: u16 = 0x27;
const KC_COMMA: u16 = 0x2B;
const KC_PERIOD: u16 = 0x2F;
const KC_SLASH: u16 = 0x2C;
const KC_RIGHT_SHIFT: u16 = 0x3C;
const KC_RIGHT_CONTROL: u16 = 0x3E;
const KC_RIGHT_OPTION: u16 = 0x3D;
const KC_RIGHT_COMMAND: u16 = 0x36;

fn keycode_to_logical(kc: u16) -> LogicalKey {
    // F19 is the HID-level stand-in for CapsLock: we ask macOS's hidutil
    // to remap CapsLock→F19 at install time, which bypasses the lock-key
    // driver behavior and gives us proper KeyDown/KeyUp events. See
    // `enable_capslock_hid_remap`. We still match raw CAPS_LOCK too so
    // users who have disabled the lock behavior in System Settings (which
    // already produces KeyDown/KeyUp) get the same treatment.
    if kc == KeyCode::CAPS_LOCK || kc == KeyCode::F19 {
        return LogicalKey::CapsLock;
    }
    if kc == KeyCode::SPACE {
        return LogicalKey::Space;
    }
    // Letters A–Z and digits have well-known keycodes on macOS ANSI:
    //   A=0, S=1, D=2, F=3, H=4, G=5, Z=6, X=7, C=8, V=9, B=11, Q=12,
    //   W=13, E=14, R=15, Y=16, T=17, 1=18, 2=19, 3=20, 4=21, 6=22, 5=23,
    //   '='=24, 9=25, 7=26, '-'=27, 8=28, 0=29, ']'=30, O=31, U=32, '['=33,
    //   I=34, P=35, L=37, J=38, K=40, N=45, M=46, ...
    let nk = match kc {
        0x00 => NamedKey::Alpha(b'A'),
        0x01 => NamedKey::Alpha(b'S'),
        0x02 => NamedKey::Alpha(b'D'),
        0x03 => NamedKey::Alpha(b'F'),
        0x04 => NamedKey::Alpha(b'H'),
        0x05 => NamedKey::Alpha(b'G'),
        0x06 => NamedKey::Alpha(b'Z'),
        0x07 => NamedKey::Alpha(b'X'),
        0x08 => NamedKey::Alpha(b'C'),
        0x09 => NamedKey::Alpha(b'V'),
        0x0B => NamedKey::Alpha(b'B'),
        0x0C => NamedKey::Alpha(b'Q'),
        0x0D => NamedKey::Alpha(b'W'),
        0x0E => NamedKey::Alpha(b'E'),
        0x0F => NamedKey::Alpha(b'R'),
        0x10 => NamedKey::Alpha(b'Y'),
        0x11 => NamedKey::Alpha(b'T'),
        0x12 => NamedKey::Alpha(b'1'),
        0x13 => NamedKey::Alpha(b'2'),
        0x14 => NamedKey::Alpha(b'3'),
        0x15 => NamedKey::Alpha(b'4'),
        0x16 => NamedKey::Alpha(b'6'),
        0x17 => NamedKey::Alpha(b'5'),
        0x19 => NamedKey::Alpha(b'9'),
        0x1A => NamedKey::Alpha(b'7'),
        0x1C => NamedKey::Alpha(b'8'),
        0x1D => NamedKey::Alpha(b'0'),
        0x1F => NamedKey::Alpha(b'O'),
        0x20 => NamedKey::Alpha(b'U'),
        0x22 => NamedKey::Alpha(b'I'),
        0x23 => NamedKey::Alpha(b'P'),
        0x25 => NamedKey::Alpha(b'L'),
        0x26 => NamedKey::Alpha(b'J'),
        0x28 => NamedKey::Alpha(b'K'),
        0x2D => NamedKey::Alpha(b'N'),
        0x2E => NamedKey::Alpha(b'M'),
        // Named keys the user can bind in YAML.
        kc if kc == KeyCode::ESCAPE => NamedKey::Escape,
        kc if kc == KeyCode::TAB => NamedKey::Tab,
        kc if kc == KeyCode::RETURN => NamedKey::Return,
        kc if kc == KeyCode::DELETE => NamedKey::Delete,
        kc if kc == KeyCode::F1 => NamedKey::F1,
        kc if kc == KeyCode::F2 => NamedKey::F2,
        kc if kc == KeyCode::F3 => NamedKey::F3,
        kc if kc == KeyCode::F4 => NamedKey::F4,
        kc if kc == KeyCode::F5 => NamedKey::F5,
        kc if kc == KeyCode::F6 => NamedKey::F6,
        kc if kc == KeyCode::F7 => NamedKey::F7,
        kc if kc == KeyCode::F8 => NamedKey::F8,
        kc if kc == KeyCode::F9 => NamedKey::F9,
        kc if kc == KeyCode::F10 => NamedKey::F10,
        kc if kc == KeyCode::F11 => NamedKey::F11,
        kc if kc == KeyCode::F12 => NamedKey::F12,
        kc if kc == KeyCode::F13 => NamedKey::F13,
        kc if kc == KeyCode::F14 => NamedKey::F14,
        kc if kc == KeyCode::F15 => NamedKey::F15,
        kc if kc == KeyCode::F16 => NamedKey::F16,
        kc if kc == KeyCode::F17 => NamedKey::F17,
        kc if kc == KeyCode::F18 => NamedKey::F18,
        // F19 never gets here — it's CapsLock, see the top of this function.
        kc if kc == KeyCode::F20 => NamedKey::F20,
        KC_LEFT => NamedKey::Left,
        KC_RIGHT => NamedKey::Right,
        KC_UP => NamedKey::Up,
        KC_DOWN => NamedKey::Down,
        KC_HOME => NamedKey::Home,
        KC_END => NamedKey::End,
        KC_PGUP => NamedKey::PageUp,
        KC_PGDN => NamedKey::PageDown,
        KC_GRAVE => NamedKey::Backtick,
        KC_MINUS => NamedKey::Minus,
        KC_EQUAL => NamedKey::Equals,
        KC_LBRACKET => NamedKey::LeftBracket,
        KC_RBRACKET => NamedKey::RightBracket,
        KC_BACKSLASH => NamedKey::Backslash,
        KC_SEMICOLON => NamedKey::Semicolon,
        KC_QUOTE => NamedKey::Quote,
        KC_COMMA => NamedKey::Comma,
        KC_PERIOD => NamedKey::Period,
        KC_SLASH => NamedKey::Slash,
        _ => return LogicalKey::Other,
    };
    LogicalKey::Named(nk)
}

fn named_to_keycode(key: NamedKey) -> Option<u16> {
    match key {
        NamedKey::Escape => Some(KeyCode::ESCAPE),
        NamedKey::Space => Some(KeyCode::SPACE),
        NamedKey::Tab => Some(KeyCode::TAB),
        NamedKey::Return => Some(KeyCode::RETURN),
        NamedKey::Delete => Some(KeyCode::DELETE),
        NamedKey::F1 => Some(KeyCode::F1),
        NamedKey::F2 => Some(KeyCode::F2),
        NamedKey::F3 => Some(KeyCode::F3),
        NamedKey::F4 => Some(KeyCode::F4),
        NamedKey::F5 => Some(KeyCode::F5),
        NamedKey::F6 => Some(KeyCode::F6),
        NamedKey::F7 => Some(KeyCode::F7),
        NamedKey::F8 => Some(KeyCode::F8),
        NamedKey::F9 => Some(KeyCode::F9),
        NamedKey::F10 => Some(KeyCode::F10),
        NamedKey::F11 => Some(KeyCode::F11),
        NamedKey::F12 => Some(KeyCode::F12),
        NamedKey::F13 => Some(KeyCode::F13),
        NamedKey::F14 => Some(KeyCode::F14),
        NamedKey::F15 => Some(KeyCode::F15),
        NamedKey::F16 => Some(KeyCode::F16),
        NamedKey::F17 => Some(KeyCode::F17),
        NamedKey::F18 => Some(KeyCode::F18),
        NamedKey::F19 => Some(KeyCode::F19),
        NamedKey::F20 => Some(KeyCode::F20),
        // macOS virtual keycodes stop at F20.
        NamedKey::F21 | NamedKey::F22 | NamedKey::F23 | NamedKey::F24 => None,
        NamedKey::Left => Some(KC_LEFT),
        NamedKey::Right => Some(KC_RIGHT),
        NamedKey::Up => Some(KC_UP),
        NamedKey::Down => Some(KC_DOWN),
        NamedKey::Home => Some(KC_HOME),
        NamedKey::End => Some(KC_END),
        NamedKey::PageUp => Some(KC_PGUP),
        NamedKey::PageDown => Some(KC_PGDN),
        NamedKey::Backtick => Some(KC_GRAVE),
        NamedKey::Minus => Some(KC_MINUS),
        NamedKey::Equals => Some(KC_EQUAL),
        NamedKey::LeftBracket => Some(KC_LBRACKET),
        NamedKey::RightBracket => Some(KC_RBRACKET),
        NamedKey::Backslash => Some(KC_BACKSLASH),
        NamedKey::Semicolon => Some(KC_SEMICOLON),
        NamedKey::Quote => Some(KC_QUOTE),
        NamedKey::Comma => Some(KC_COMMA),
        NamedKey::Period => Some(KC_PERIOD),
        NamedKey::Slash => Some(KC_SLASH),
        // No macOS equivalent of the Windows context-menu key. Callers
        // should route macOS context-menu intent through `[shift, f10]`.
        NamedKey::Apps => None,
        // CapsLock needs special handling in `inject`: IOKit moves the real
        // lock latch, while a synthetic FlagsChanged pair makes the press
        // visible to global-hotkey listeners.
        NamedKey::CapsLock => Some(KeyCode::CAPS_LOCK),
        NamedKey::Alpha(b) => alpha_to_keycode(b),
    }
}

fn alpha_to_keycode(b: u8) -> Option<u16> {
    Some(match b {
        b'A' => 0x00,
        b'S' => 0x01,
        b'D' => 0x02,
        b'F' => 0x03,
        b'H' => 0x04,
        b'G' => 0x05,
        b'Z' => 0x06,
        b'X' => 0x07,
        b'C' => 0x08,
        b'V' => 0x09,
        b'B' => 0x0B,
        b'Q' => 0x0C,
        b'W' => 0x0D,
        b'E' => 0x0E,
        b'R' => 0x0F,
        b'Y' => 0x10,
        b'T' => 0x11,
        b'1' => 0x12,
        b'2' => 0x13,
        b'3' => 0x14,
        b'4' => 0x15,
        b'6' => 0x16,
        b'5' => 0x17,
        b'9' => 0x19,
        b'7' => 0x1A,
        b'8' => 0x1C,
        b'0' => 0x1D,
        b'O' => 0x1F,
        b'U' => 0x20,
        b'I' => 0x22,
        b'P' => 0x23,
        b'L' => 0x25,
        b'J' => 0x26,
        b'K' => 0x28,
        b'N' => 0x2D,
        b'M' => 0x2E,
        _ => return None,
    })
}

fn modifier_to_keycode(m: Modifier) -> u16 {
    match m {
        Modifier::Ctrl => KeyCode::CONTROL,
        Modifier::LeftCtrl => KeyCode::CONTROL,
        Modifier::RightCtrl => KC_RIGHT_CONTROL,
        Modifier::Alt => KeyCode::OPTION,
        Modifier::LeftAlt => KeyCode::OPTION,
        Modifier::RightAlt => KC_RIGHT_OPTION,
        Modifier::Shift => KeyCode::SHIFT,
        Modifier::LeftShift => KeyCode::SHIFT,
        Modifier::RightShift => KC_RIGHT_SHIFT,
        Modifier::Cmd | Modifier::Win => KeyCode::COMMAND,
        Modifier::LeftCmd | Modifier::LeftWin => KeyCode::COMMAND,
        Modifier::RightCmd | Modifier::RightWin => KC_RIGHT_COMMAND,
    }
}

/// Map a macOS virtual keycode that arrives via `FlagsChanged` to the
/// `LogicalKey` the state machine cares about, plus the `CGEventFlags` bit
/// that distinguishes down from up on that key. Covers every modifier that
/// could be a top-level trigger in the YAML. Returns None for keycodes that
/// aren't modifier-like (we leave those events untouched).
fn modifier_keycode_to_logical(kc: u16) -> Option<(LogicalKey, Option<Modifier>, CGEventFlags)> {
    match kc {
        kc if kc == KeyCode::CAPS_LOCK => Some((
            LogicalKey::CapsLock,
            None,
            CGEventFlags::CGEventFlagAlphaShift,
        )),
        kc if kc == KeyCode::SHIFT => Some((
            LogicalKey::LeftShift,
            Some(Modifier::LeftShift),
            CGEventFlags::CGEventFlagShift,
        )),
        kc if kc == KC_RIGHT_SHIFT => Some((
            LogicalKey::RightShift,
            Some(Modifier::RightShift),
            CGEventFlags::CGEventFlagShift,
        )),
        kc if kc == KeyCode::CONTROL => Some((
            LogicalKey::LeftCtrl,
            Some(Modifier::LeftCtrl),
            CGEventFlags::CGEventFlagControl,
        )),
        kc if kc == KC_RIGHT_CONTROL => Some((
            LogicalKey::RightCtrl,
            Some(Modifier::RightCtrl),
            CGEventFlags::CGEventFlagControl,
        )),
        kc if kc == KeyCode::OPTION => Some((
            LogicalKey::LeftAlt,
            Some(Modifier::LeftAlt),
            CGEventFlags::CGEventFlagAlternate,
        )),
        kc if kc == KC_RIGHT_OPTION => Some((
            LogicalKey::RightAlt,
            Some(Modifier::RightAlt),
            CGEventFlags::CGEventFlagAlternate,
        )),
        kc if kc == KeyCode::COMMAND => Some((
            LogicalKey::LeftCmd,
            Some(Modifier::LeftCmd),
            CGEventFlags::CGEventFlagCommand,
        )),
        kc if kc == KC_RIGHT_COMMAND => Some((
            LogicalKey::RightCmd,
            Some(Modifier::RightCmd),
            CGEventFlags::CGEventFlagCommand,
        )),
        _ => None,
    }
}

fn modifier_to_flag(m: Modifier) -> CGEventFlags {
    match m {
        Modifier::Ctrl | Modifier::LeftCtrl | Modifier::RightCtrl => {
            CGEventFlags::CGEventFlagControl
        }
        Modifier::Alt | Modifier::LeftAlt | Modifier::RightAlt => {
            CGEventFlags::CGEventFlagAlternate
        }
        Modifier::Shift | Modifier::LeftShift | Modifier::RightShift => {
            CGEventFlags::CGEventFlagShift
        }
        Modifier::Cmd
        | Modifier::LeftCmd
        | Modifier::RightCmd
        | Modifier::Win
        | Modifier::LeftWin
        | Modifier::RightWin => CGEventFlags::CGEventFlagCommand,
    }
}

/// OR together the `CGEventFlags` for every modifier in a mask. Used to
/// stamp a held modifier layer (one modifier for a transparent layer, or
/// several for a `[any] → [ctrl, shift]` fallback) onto a forwarded event.
fn flags_for_mask(mask: ModifierMask) -> CGEventFlags {
    let mut flags = CGEventFlags::empty();
    for m in mask.modifiers() {
        flags |= modifier_to_flag(m);
    }
    flags
}

fn modifier_mask_from_flags(flags: CGEventFlags) -> ModifierMask {
    let mut m = ModifierMask::EMPTY;
    if flags.contains(CGEventFlags::CGEventFlagShift) {
        m.insert(Modifier::Shift);
    }
    if flags.contains(CGEventFlags::CGEventFlagControl) {
        m.insert(Modifier::Ctrl);
    }
    if flags.contains(CGEventFlags::CGEventFlagAlternate) {
        m.insert(Modifier::Alt);
    }
    if flags.contains(CGEventFlags::CGEventFlagCommand) {
        m.insert(Modifier::Cmd);
    }
    m
}

// ---------------------------------------------------------------------------
// Virtual-desktop ("Space") switching with an "alternate desktop" toggle.
//
// Mirror of the Windows behaviour in `windows.rs`: `alternate_workspace` jumps
// to the *alternate* (the Space you were on before the last switch) — nvim's
// `#` buffer — so repeated presses bounce between your two most recent Spaces.
// With the "back and forth" setting on, asking `switch_to_workspace` for the
// Space you're already on does the same.
//
// The catch is that macOS exposes no public Space-ordinal API, so "which Space
// am I on" is the shadow value `desktop::get()` last recorded — coherent only
// as long as every switch goes through runwa (system Ctrl+N / trackpad gestures
// aren't observed; see `desktop.rs`). We therefore never *suppress* a plain
// switch: a same-Space request either bounces to the alternate or re-fires
// Ctrl+N, which also rescues the stale-shadow case (we think we're on N but a
// gesture moved us off it — Ctrl+N still lands us there).

/// The Space we were on immediately before the most recent switch — the one a
/// same-Space tap toggles back to. 0-based; `None` until runwa's first switch.
static MAC_VD_ALTERNATE: Lazy<Mutex<Option<u32>>> = Lazy::new(|| Mutex::new(None));

/// The modifier(s) we chord with the desktop digit when synthesizing a
/// Space switch — must match Mission Control's "Switch to Desktop N"
/// shortcut. Set from `settings.macos_switch_workspace_modifiers` at
/// `install`; defaults to `[Ctrl]` (macOS's factory binding). Read by both
/// inject paths (plain switch here + the window-move drag in
/// `macos_move_window`), which don't otherwise hold the resolved rules.
static MAC_SWITCH_MODIFIERS: Lazy<Mutex<SmallVec<[Modifier; 4]>>> =
    Lazy::new(|| Mutex::new(smallvec![Modifier::Ctrl]));

/// The configured Space-switch chord. See `MAC_SWITCH_MODIFIERS`.
fn switch_workspace_modifiers() -> SmallVec<[Modifier; 4]> {
    MAC_SWITCH_MODIFIERS.lock().clone()
}

/// Build the synth burst for a Space switch to the (1-based) desktop
/// `dest`: press every configured modifier, tap the desktop digit, then
/// release the modifiers in reverse. Shared by the plain-switch inject path
/// and the window-move drag in `macos_move_window`.
pub(super) fn switch_workspace_events(dest: u32) -> SmallVec<[SyntheticEvent; 8]> {
    let mods = switch_workspace_modifiers();
    let key = NamedKey::Alpha(b'0' + dest as u8);
    let mut seq: SmallVec<[SyntheticEvent; 8]> = SmallVec::new();
    seq.extend(mods.iter().map(|m| SyntheticEvent::ModifierDown(*m)));
    seq.push(SyntheticEvent::KeyDown(key));
    seq.push(SyntheticEvent::KeyUp(key));
    seq.extend(mods.iter().rev().map(|m| SyntheticEvent::ModifierUp(*m)));
    seq
}

/// Resolve `switch_to_workspace: requested` (1-based) to the Space we should
/// actually jump to, updating the shadow ordinal + alternate as a side effect.
/// Returns the 1-based destination for the `Ctrl+N` synth, or `None` when the
/// request is out of the 1-9 range macOS can express.
fn macos_resolve_switch(requested: u32) -> Option<u32> {
    if !(1..=9).contains(&requested) {
        return None;
    }
    let target = requested - 1; // 0-based
    let current = super::desktop::get(); // 0-based shadow
    let dest = if current == target && super::desktop::back_and_forth() {
        // Same-Space tap with back-and-forth on: bounce to the alternate — or
        // fall through to a plain switch to `target` if there is none.
        alternate_dest().unwrap_or(target)
    } else {
        target
    };
    Some(macos_commit_switch(dest, current) + 1)
}

/// The alternate Space, if there is one we can express as Ctrl+N (0-based
/// < 9). 0-based.
fn alternate_dest() -> Option<u32> {
    MAC_VD_ALTERNATE.lock().filter(|a| *a < 9)
}

/// Record a Space change from `current` to `dest` (both 0-based): `current`
/// becomes the new alternate — but only when we actually change Spaces (a
/// no-op switch has no "previous" to record) — and the destination is
/// shadow-tracked and pushed to the tray, since this rule action is the only
/// Space signal macOS gives us. Returns `dest`.
fn macos_commit_switch(dest: u32, current: u32) -> u32 {
    if dest != current {
        *MAC_VD_ALTERNATE.lock() = Some(current);
    }
    super::desktop::record(dest);
    dest
}

// ---------------------------------------------------------------------------
// Injection

pub(super) fn inject(events: &[SyntheticEvent], base_flags: CGEventFlags) {
    let source = match CGEventSource::new(CGEventSourceStateID::HIDSystemState) {
        Ok(s) => s,
        Err(_) => return,
    };
    // Track accumulated modifier state across the burst. CGEvent doesn't
    // derive flags from "which modifier keyDowns we've posted recently" —
    // every created event starts with flags=0 unless we set them explicitly.
    // Receiving apps match hotkeys on the event's `flags` field, so we must
    // stamp the correct flag set on every KeyDown/KeyUp, and on the
    // modifier events themselves (so the final flags state lines up with
    // what a real physical chord would look like).
    //
    // `base_flags` is the triggering event's own flags at the time we
    // entered the callback — this carries forward any modifier the user
    // was actually holding (e.g. Shift) so Space+Shift+, emits Shift+Home
    // rather than plain Home.
    let mut flags = base_flags;
    for ev in events {
        let (keycode, down) = match ev {
            SyntheticEvent::ModifierDown(m) => {
                flags |= modifier_to_flag(*m);
                (modifier_to_keycode(*m), true)
            }
            SyntheticEvent::ModifierUp(m) => {
                flags &= !modifier_to_flag(*m);
                (modifier_to_keycode(*m), false)
            }
            SyntheticEvent::KeyDown(k) => match named_to_keycode(*k) {
                Some(kc) => (kc, true),
                None => continue,
            },
            SyntheticEvent::KeyUp(k) => match named_to_keycode(*k) {
                Some(kc) => (kc, false),
                None => continue,
            },
            SyntheticEvent::SwitchToWorkspace(n) => {
                // macOS has no reliable public API for space switching —
                // SkyLight's `CGSManagedDisplaySetCurrentSpace` moves the
                // compositor pointer but doesn't sync with WindowServer /
                // Dock / Mission Control on Sequoia+, leaving windows
                // from the previous space bleeding through. Without a
                // yabai-style scripting addition (SIP partially disabled),
                // the pragmatic approach is to synthesize the built-in
                // "Switch to Desktop N" shortcut — users enable it once in
                // System Settings → Keyboard → Shortcuts → Mission Control.
                // The chord modifier(s) default to Ctrl but are configurable
                // via `settings.macos_switch_workspace_modifiers` (see
                // `switch_workspace_events`) for users who've rebound it.
                let requested = *n;
                // Resolve the back-and-forth toggle (when enabled, a same-Space
                // tap bounces to the previous Space instead of re-switching).
                // Also records the destination for the tray. See
                // `macos_resolve_switch`.
                let Some(dest) = macos_resolve_switch(requested) else {
                    eprintln!(
                        "[keyboard-remap] switch_to_workspace({requested}) on macOS supports 1-9 only"
                    );
                    continue;
                };
                // Chord the digit with the user-configured modifier(s)
                // (default Ctrl) — must match their Mission Control shortcut.
                inject(&switch_workspace_events(dest), flags);
                continue;
            }
            SyntheticEvent::MoveToWorkspace(n) => {
                // No public macOS API for cross-Space window moves; we
                // mimic the manual gesture (grab title bar, switch Space,
                // drop) on a detached thread. See
                // `macos_move_window::move_active_window_to_workspace`.
                let n = *n;
                super::macos_move_window::move_active_window_to_workspace(n);
                // Move-to also ends up on the target Space, so track it
                // (and the alternate) the same way we track a plain switch.
                macos_commit_switch(n.saturating_sub(1), super::desktop::get());
                continue;
            }
            SyntheticEvent::AlternateWorkspace => {
                // Nothing to toggle to before runwa's first switch, and
                // nowhere to go if the alternate is where we already are.
                let current = super::desktop::get();
                let Some(alt) = alternate_dest().filter(|a| *a != current) else {
                    continue;
                };
                let dest = macos_commit_switch(alt, current) + 1;
                inject(&switch_workspace_events(dest), flags);
                continue;
            }
            SyntheticEvent::ChangeLanguage(code) => {
                change_language(*code);
                continue;
            }
            SyntheticEvent::ToggleCapsLock => {
                toggle_caps_lock();
                continue;
            }
            SyntheticEvent::CloseWindow => {
                // No macOS keystroke means "close this window" in every
                // app, so we press the window's Accessibility close button
                // instead — on a detached thread, since AX is IPC. See
                // `macos_close_window`.
                super::macos_close_window::close_focused_window();
                continue;
            }
            SyntheticEvent::OpenModule(module) => {
                super::module_launch::fire(module.as_str());
                continue;
            }
            SyntheticEvent::RunShell(cmd) => {
                super::module_launch::fire_shell(cmd.command());
                continue;
            }
        };
        let Ok(cge) = CGEvent::new_keyboard_event(source.clone(), keycode, down) else {
            continue;
        };
        if keycode == KeyCode::CAPS_LOCK {
            // A physical macOS CapsLock is a FlagsChanged event, not a
            // regular KeyDown/KeyUp. Handy's `handy-keys` backend follows
            // that contract exactly: AlphaShift means pressed, no
            // AlphaShift means released. Posting ordinary keyboard events
            // leaves the listener completely silent.
            //
            // The event itself cannot move the real lock latch — that
            // state lives below CGEvent in IOHIDSystem — so flip the latch
            // once on press as well. The result deliberately has both
            // effects of a physical CapsLock: the LED/typing state toggles
            // and global push-to-talk listeners receive a held key pair.
            if down {
                toggle_caps_lock();
            }
            cge.set_type(CGEventType::FlagsChanged);
            cge.set_flags(if down {
                CGEventFlags::CGEventFlagAlphaShift
            } else {
                CGEventFlags::empty()
            });
        } else {
            cge.set_flags(flags);
        }
        cge.set_integer_value_field(EventField::EVENT_SOURCE_USER_DATA, INJECT_TAG as i64);
        cge.post(CGEventTapLocation::HID);
    }
}

// ---------------------------------------------------------------------------
// CapsLock as an emit target (`to_hotkey: [capslock]`).
//
// The real lock latch lives in IOHIDSystem below the CGEvent stream, so the
// synthetic FlagsChanged pair above is observable but cannot move it.
// IOKit exposes the latch directly through the HID system's param
// connection; `to_hotkey: [capslock]` uses both paths to reproduce the two
// externally visible effects of the physical key.

/// `kIOHIDCapsLockState` — the modifier-lock selector for CapsLock.
const K_IO_HID_CAPS_LOCK_STATE: i32 = 0x0000_0001;
/// `kIOHIDParamConnectType` — the IOHIDSystem connection that carries the
/// modifier-lock get/set pair.
const K_IO_HID_PARAM_CONNECT_TYPE: u32 = 1;

type MachPort = u32;

use core_foundation_sys::dictionary::CFMutableDictionaryRef;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOServiceMatching(name: *const std::ffi::c_char) -> CFMutableDictionaryRef;
    fn IOServiceGetMatchingService(main_port: MachPort, matching: CFMutableDictionaryRef)
        -> MachPort;
    fn IOServiceOpen(
        service: MachPort,
        owning_task: MachPort,
        connect_type: u32,
        connect: *mut MachPort,
    ) -> i32;
    fn IOObjectRelease(object: MachPort) -> i32;
    fn IOHIDGetModifierLockState(handle: MachPort, selector: i32, state: *mut bool) -> i32;
    fn IOHIDSetModifierLockState(handle: MachPort, selector: i32, state: bool) -> i32;
}

extern "C" {
    /// `mach_task_self()` is a macro over this global in C.
    static mach_task_self_: MachPort;
}

/// The IOHIDSystem param connection, opened once and kept for the life of
/// the process. Opening it is a Mach round-trip we don't want to pay inside
/// the event-tap callback, where every microsecond counts against the tap's
/// timeout budget. `Some(0)` never happens — a failed open leaves `None` and
/// we simply stop trying to toggle.
static HID_PARAM_CONNECT: Lazy<Mutex<Option<MachPort>>> = Lazy::new(|| Mutex::new(None));

fn hid_param_connect() -> Option<MachPort> {
    let mut cached = HID_PARAM_CONNECT.lock();
    if let Some(conn) = *cached {
        return Some(conn);
    }
    let conn = unsafe {
        let class = std::ffi::CString::new("IOHIDSystem").ok()?;
        let matching = IOServiceMatching(class.as_ptr());
        if matching.is_null() {
            return None;
        }
        // `IOServiceGetMatchingService` consumes the matching dictionary, so
        // there's nothing to release on this line either way. A 0 main port
        // is `kIOMainPortDefault` (`kIOMasterPortDefault` before macOS 12).
        let service = IOServiceGetMatchingService(0, matching);
        if service == 0 {
            return None;
        }
        let mut conn: MachPort = 0;
        let kr = IOServiceOpen(service, mach_task_self_, K_IO_HID_PARAM_CONNECT_TYPE, &mut conn);
        IOObjectRelease(service);
        if kr != 0 || conn == 0 {
            eprintln!("[keyboard-remap] IOServiceOpen(IOHIDSystem) failed: {kr}");
            return None;
        }
        conn
    };
    *cached = Some(conn);
    Some(conn)
}

/// Flip the CapsLock lock state. Reads the current state first so the
/// binding is a toggle rather than a one-way latch.
pub(super) fn toggle_caps_lock() {
    let Some(conn) = hid_param_connect() else {
        return;
    };
    unsafe {
        let mut state = false;
        if IOHIDGetModifierLockState(conn, K_IO_HID_CAPS_LOCK_STATE, &mut state) != 0 {
            return;
        }
        IOHIDSetModifierLockState(conn, K_IO_HID_CAPS_LOCK_STATE, !state);
    }
}

// ---------------------------------------------------------------------------
// hidutil: physical-CapsLock → F19 remap.
//
// macOS exposes CapsLock as a session-level toggle (the HID driver latches
// it); CGEventTap sees a single FlagsChanged per press with no down/up pair.
// That makes a Karabiner-style tap-for-Esc + hold-for-Ctrl remap impossible
// from a CGEventTap alone. `hidutil property --set` lets us rewrite the HID
// usage code per login session before the driver's lock logic runs, so the
// physical CapsLock key surfaces as F19 with proper KeyDown/KeyUp — which
// the tap can then remap normally. `keycode_to_logical` maps F19 back to
// `LogicalKey::CapsLock` so rule YAML can still refer to `capslock`.
//
// The remap is per-session (ephemeral, not persisted) and applies across
// every keyboard and every app. `stop()` reverts it; a crash without
// cleanup leaves CapsLock→F19 until the user reboots or runs
// `hidutil property --set '{"UserKeyMapping":[]}'` themselves.

// HID Usage Page 0x07 (Keyboard/Keypad), usage 0x39 = CapsLock.
const HID_USAGE_CAPS_LOCK: u64 = 0x700000039;
// HID Usage Page 0x07, usage 0x6E = Keyboard F19.
const HID_USAGE_F19: u64 = 0x70000006E;

fn enable_capslock_hid_remap() -> Result<(), String> {
    let payload = format!(
        r#"{{"UserKeyMapping":[{{"HIDKeyboardModifierMappingSrc":{src},"HIDKeyboardModifierMappingDst":{dst}}}]}}"#,
        src = HID_USAGE_CAPS_LOCK,
        dst = HID_USAGE_F19,
    );
    run_hidutil(&payload)
}

fn disable_capslock_hid_remap() {
    // Clearing to an empty list wipes the remap for this login session.
    // Best-effort — log and move on if it fails.
    if let Err(e) = run_hidutil(r#"{"UserKeyMapping":[]}"#) {
        eprintln!("[keyboard-remap] hidutil revert failed: {e}");
    }
}

fn run_hidutil(payload: &str) -> Result<(), String> {
    let out = Command::new("/usr/bin/hidutil")
        .args(["property", "--set", payload])
        .output()
        .map_err(|e| format!("spawn hidutil: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "hidutil exit {}: {}",
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Input-source switching via the Carbon TextInputSources API. We enumerate
// the user's enabled keyboard sources, pick the first one whose declared
// languages start with the requested code (e.g. `ru` matches the Russian
// keyboard, `en` matches U.S. English), and call `TISSelectInputSource`.
//
// The user must have already added the language as a system input source
// (System Settings → Keyboard → Input Sources). We only activate; we
// never install layouts.

use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{Boolean, CFEqual, CFRelease, CFTypeRef};
use core_foundation_sys::dictionary::CFDictionaryRef;
use core_foundation_sys::number::CFBooleanGetValue;
use core_foundation_sys::string::{
    kCFStringEncodingUTF8, CFStringGetCString, CFStringGetCStringPtr, CFStringGetLength,
    CFStringRef,
};

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn TISCreateInputSourceList(
        properties: CFDictionaryRef,
        includeAllInstalled: Boolean,
    ) -> CFArrayRef;
    fn TISGetInputSourceProperty(inputSource: CFTypeRef, propertyKey: CFStringRef) -> CFTypeRef;
    fn TISSelectInputSource(inputSource: CFTypeRef) -> i32;

    static kTISPropertyInputSourceLanguages: CFStringRef;
    static kTISPropertyInputSourceCategory: CFStringRef;
    static kTISPropertyInputSourceIsSelectCapable: CFStringRef;
    static kTISCategoryKeyboardInputSource: CFStringRef;
}

pub(super) fn change_language(code: LanguageCode) {
    let target = code.as_str();
    if target.is_empty() {
        return;
    }
    // Hand the work to Runwa's main dispatch queue. Two reasons:
    //   1. Returning from the event-tap callback fast keeps the tap
    //      under its `kCGEventTapDisabledByTimeout` budget.
    //   2. `TISSelectInputSource` fans out
    //      `kTISNotifySelectedKeyboardInputSourceChanged` to every
    //      observer in our own process too. When the foreground app is
    //      Runwa itself (palette input, settings window), running TIS
    //      on a worker thread races with the renderer's text-input
    //      client — that crashes Electron with no log trace. Pinning
    //      the call to the main thread serialises it against the same
    //      runloop that handles the notification.
    let owned = Box::new(target.to_string());
    let ctx = Box::into_raw(owned) as *mut std::ffi::c_void;
    unsafe {
        dispatch_async_f(dispatch_get_main_queue(), ctx, change_language_trampoline);
    }
}

extern "C" fn change_language_trampoline(ctx: *mut std::ffi::c_void) {
    if ctx.is_null() {
        return;
    }
    let owned = unsafe { Box::from_raw(ctx as *mut String) };
    select_input_source(&owned);
}

// libdispatch is part of libSystem and is already linked (CFRunLoop pulls
// it in). `dispatch_get_main_queue()` is a macro in C that resolves to a
// reference to the global `_dispatch_main_q` symbol; expose it as a
// helper so the Rust call site reads cleanly.
type DispatchQueue = *mut std::ffi::c_void;
type DispatchFunction = extern "C" fn(*mut std::ffi::c_void);

extern "C" {
    static _dispatch_main_q: std::ffi::c_void;
    fn dispatch_async_f(
        queue: DispatchQueue,
        context: *mut std::ffi::c_void,
        work: DispatchFunction,
    );
}

fn dispatch_get_main_queue() -> DispatchQueue {
    unsafe { &_dispatch_main_q as *const _ as DispatchQueue }
}

fn select_input_source(target: &str) {
    unsafe {
        let list = TISCreateInputSourceList(std::ptr::null(), 0);
        if list.is_null() {
            eprintln!("[keyboard-remap] change_language: TISCreateInputSourceList returned null");
            return;
        }
        let count = CFArrayGetCount(list);
        let mut activated = false;
        for i in 0..count {
            let source = CFArrayGetValueAtIndex(list, i) as CFTypeRef;
            if source.is_null() {
                continue;
            }
            // Skip non-keyboard sources (Character Palette, Keyboard Viewer,
            // Ink, …) — only physical keyboard layouts and IMEs qualify.
            let category = TISGetInputSourceProperty(source, kTISPropertyInputSourceCategory);
            if category.is_null()
                || CFEqual(category, kTISCategoryKeyboardInputSource as CFTypeRef) == 0
            {
                continue;
            }
            // Skip sources the system marks as not user-selectable.
            let selectable =
                TISGetInputSourceProperty(source, kTISPropertyInputSourceIsSelectCapable);
            if !selectable.is_null() && !CFBooleanGetValue(selectable as _) {
                continue;
            }
            // Match against the PRIMARY language only (first element of the
            // languages array). Secondary entries are misleading: a Russian
            // layout often lists `en` as a fallback, so a substring match
            // would re-select Russian when the user asked for English.
            let langs_ref = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages);
            if langs_ref.is_null() {
                continue;
            }
            let langs = langs_ref as CFArrayRef;
            if CFArrayGetCount(langs) == 0 {
                continue;
            }
            let primary_ref = CFArrayGetValueAtIndex(langs, 0) as CFStringRef;
            if primary_ref.is_null() {
                continue;
            }
            let Some(primary) = cf_string_to_owned(primary_ref) else {
                continue;
            };
            let primary_lower = primary.to_ascii_lowercase();
            let matches = primary_lower == target
                || primary_lower.starts_with(&format!("{target}-"))
                || primary_lower.starts_with(&format!("{target}_"));
            if !matches {
                continue;
            }
            let status = TISSelectInputSource(source);
            if status != 0 {
                eprintln!(
                    "[keyboard-remap] change_language('{target}'): \
                     TISSelectInputSource failed with OSStatus {status}"
                );
            } else {
                activated = true;
            }
            break;
        }
        CFRelease(list as CFTypeRef);
        if !activated {
            eprintln!(
                "[keyboard-remap] change_language: no enabled keyboard input source whose \
                 primary language is '{target}'; add it in System Settings → Keyboard → \
                 Input Sources"
            );
        }
    }
}

unsafe fn cf_string_to_owned(s: CFStringRef) -> Option<String> {
    if s.is_null() {
        return None;
    }
    // Fast path: many CFStrings have a directly-readable C string buffer.
    let ptr = CFStringGetCStringPtr(s, kCFStringEncodingUTF8);
    if !ptr.is_null() {
        return Some(std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned());
    }
    // Slow path: copy out via a UTF-8 buffer big enough for the worst case.
    let len = CFStringGetLength(s);
    let cap = (len * 4 + 1).max(1);
    let mut buf = vec![0u8; cap as usize];
    let ok = CFStringGetCString(
        s,
        buf.as_mut_ptr() as *mut i8,
        buf.len() as isize,
        kCFStringEncodingUTF8,
    );
    if ok == 0 {
        return None;
    }
    let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    buf.truncate(nul);
    String::from_utf8(buf).ok()
}
