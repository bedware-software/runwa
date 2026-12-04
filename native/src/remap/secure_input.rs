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
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{CFRelease, CFTypeRef};
use core_foundation_sys::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
use core_foundation_sys::number::{kCFNumberSInt64Type, CFNumberGetValue, CFNumberRef};
use core_foundation_sys::number::{CFBooleanGetValue, CFBooleanRef};
use core_foundation_sys::string::CFStringRef;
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

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IORegistryGetRootEntry(main_port: u32) -> u32;
    fn IORegistryEntryCreateCFProperty(
        entry: u32,
        key: CFStringRef,
        allocator: CFTypeRef,
        options: u32,
    ) -> CFTypeRef;
    fn IOObjectRelease(object: u32) -> i32;
}
/// Register (or replace) the JS subscriber.
pub fn set_callback(cb: SecureInputFn) {
    *CALLBACK.lock() = Some(cb);
}

/// Pid of the process holding secure input, or `0` when nobody does. Read
/// from the console user's entry in the I/O Registry (`IOConsoleUsers`, what
/// `ioreg -l | grep SecureInput` shows). Not from
/// `CGSessionCopyCurrentDictionary`: on 2026-12-04 that named whichever app
/// was in front (Claude, Telegram, Finder) while loginwindow held it.
pub fn holder_pid() -> u32 {
    if !super::macos::secure_input_enabled() {
        return 0;
    }
    unsafe {
        let root = IORegistryGetRootEntry(0);
        if root == 0 {
            return 0;
        }
        let key = CFString::from_static_string("IOConsoleUsers");
        let users =
            IORegistryEntryCreateCFProperty(root, key.as_concrete_TypeRef(), std::ptr::null(), 0);
        IOObjectRelease(root);
        if users.is_null() {
            return 0;
        }
        let pid = console_secure_input_pid(users as CFArrayRef);
        CFRelease(users);
        pid
    }
}

/// The secure-input pid of the session on the console, `0` if none.
unsafe fn console_secure_input_pid(users: CFArrayRef) -> u32 {
    let on_console = CFString::from_static_string("kCGSSessionOnConsoleKey");
    let pid_key = CFString::from_static_string("kCGSSessionSecureInputPID");
    for i in 0..CFArrayGetCount(users) {
        let user = CFArrayGetValueAtIndex(users, i) as CFDictionaryRef;
        if user.is_null() {
            continue;
        }
        let console = CFDictionaryGetValue(user, on_console.as_concrete_TypeRef() as *const _);
        if console.is_null() || CFBooleanGetValue(console as CFBooleanRef) == false {
            continue;
        }
        let value = CFDictionaryGetValue(user, pid_key.as_concrete_TypeRef() as *const _);
        if value.is_null() {
            return 0;
        }
        let mut pid: i64 = 0;
        CFNumberGetValue(
            value as CFNumberRef,
            kCFNumberSInt64Type,
            &mut pid as *mut i64 as *mut _,
        );
        return if pid > 0 { pid as u32 } else { 0 };
    }
    0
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
