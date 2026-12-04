//! macOS secure event input, made visible.
//!
//! While secure input is on, macOS keeps every KeyDown/KeyUp from event taps,
//! so the whole keyboard-remap layer (CapsLock layer, desktop switching) goes
//! quiet. Apps turn it on around password fields and turn it off again, but
//! `loginwindow` sometimes keeps it after the screen is unlocked — and then it
//! stays on until the screen is locked and unlocked again. Runwa can't clear
//! it; what it can do is say so instead of looking broken.
//!
//! No polling: the hook thread already asks `IsSecureEventInputEnabled` on
//! every event it sees (FlagsChanged and mouse clicks still arrive while
//! secure input is on). [`observe`] turns that into a transition and pushes
//! the holder's pid to JS — `0` when secure input goes off.

use std::sync::atomic::{AtomicBool, Ordering};

use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::base::CFRelease;
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_foundation_sys::number::{kCFNumberSInt64Type, CFNumberGetValue, CFNumberRef};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use once_cell::sync::Lazy;
use parking_lot::Mutex;

/// JS subscriber: `(holderPid: number) => void`; `0` means secure input is
/// off, [`HOLDER_UNKNOWN`] that it is on but the session dictionary names no
/// holder.
pub type SecureInputFn = super::JsCallback<u32>;

/// Pushed when secure input is on but no holder pid could be read.
pub const HOLDER_UNKNOWN: u32 = u32::MAX;

static ON: AtomicBool = AtomicBool::new(false);
static CALLBACK: Lazy<Mutex<Option<SecureInputFn>>> = Lazy::new(|| Mutex::new(None));

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

/// Register (or replace) the JS subscriber.
pub fn set_callback(cb: SecureInputFn) {
    *CALLBACK.lock() = Some(cb);
}

/// Pid of the process holding secure input, or `0` when nobody does. Read
/// from the window server's session dictionary (`kCGSSessionSecureInputPID`,
/// the same value `ioreg -l | grep SecureInput` shows).
pub fn holder_pid() -> u32 {
    // The dictionary can keep the last holder after secure input is off.
    if !super::macos::secure_input_enabled() {
        return 0;
    }
    unsafe {
        let dict = CGSessionCopyCurrentDictionary();
        if dict.is_null() {
            return 0;
        }
        let key = CFString::from_static_string("kCGSSessionSecureInputPID");
        let value = CFDictionaryGetValue(dict, key.as_concrete_TypeRef() as *const _);
        let mut pid: i64 = 0;
        if !value.is_null() {
            CFNumberGetValue(
                value as CFNumberRef,
                kCFNumberSInt64Type,
                &mut pid as *mut i64 as *mut _,
            );
        }
        CFRelease(dict as *const _);
        if pid > 0 {
            pid as u32
        } else {
            0
        }
    }
}

/// Feed the current flag from the hook thread. Only a change does work: it
/// reads the holder (on → its pid, off → 0) and pushes it to JS without
/// blocking the tap.
pub fn observe(enabled: bool) {
    if !flipped(enabled) {
        return;
    }
    let pid = if enabled {
        match holder_pid() {
            0 => HOLDER_UNKNOWN,
            pid => pid,
        }
    } else {
        0
    };
    if let Some(cb) = CALLBACK.lock().as_ref() {
        cb.call(pid, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

/// Records the flag; `true` only when it differs from the last one seen.
fn flipped(enabled: bool) -> bool {
    ON.swap(enabled, Ordering::Relaxed) != enabled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_transitions() {
        // One test owns the static, so test threads can't interleave on it.
        assert!(!flipped(false), "off at start: nothing to report");
        assert!(flipped(true), "turning on is reported");
        assert!(!flipped(true), "staying on is not re-reported per event");
        assert!(flipped(false), "turning off is reported");
        assert!(!flipped(false));
    }
}
