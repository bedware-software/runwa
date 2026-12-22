//! Cross-platform keyboard remapping.
//!
//! Public surface:
//!   - `start(rules_json)` — installs a low-level keyboard hook on the current
//!     platform and returns a handle id. Windows uses `SetWindowsHookEx`;
//!     macOS uses `CGEventTapCreate`.
//!   - `stop(handle)` — tears down the hook.
//!
//! All state-machine logic and synthesis lives in platform-agnostic modules
//! (`state`, `rules`, `synth`). Platform modules only handle the OS glue
//! (install hook, pump events, inject synthetic keys).

pub mod module_launch;
pub mod rules;
pub mod state;
pub mod synth;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "macos")]
pub mod macos_ax;

#[cfg(target_os = "macos")]
pub mod secure_input;

// Built on every host so its window choice is tested everywhere.
pub mod close_window;

#[cfg(target_os = "macos")]
pub mod macos_move_window;

// Active-desktop signal + JS push callback. Used by the inject paths on both
// platforms that have virtual desktops; not compiled on Linux (no switching).
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub mod desktop;

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::collections::HashMap;

/// A JS subscriber the hook thread pushes one value to: `(value) => void`.
/// `CalleeHandled = false` (napi 2's `ErrorStrategy::Fatal`) passes the value
/// alone, with no leading error argument; there is no error channel, and the
/// JS return value is ignored. Referenced (not weak) and unbounded, as the
/// napi 2 `create_threadsafe_function(0, …)` callbacks were. `lib.rs` spells
/// the full type out in its `#[napi]` signatures so the generated
/// `index.d.ts` shows a function type rather than this alias.
pub type JsCallback<T> = napi::threadsafe_function::ThreadsafeFunction<
    T,
    napi::bindgen_prelude::Unknown<'static>,
    T,
    napi::Status,
    false,
>;

/// Handle returned to JS. Opaque integer.
pub type HandleId = u32;

/// A running hook owns whatever platform-specific teardown primitive is
/// needed. `stop` consumes the handle.
pub trait HookHandle: Send {
    fn stop(self: Box<Self>);
}

static REGISTRY: Lazy<Mutex<HashMap<HandleId, Box<dyn HookHandle>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: Lazy<Mutex<HandleId>> = Lazy::new(|| Mutex::new(1));

fn allocate_id() -> HandleId {
    let mut guard = NEXT_ID.lock();
    let id = *guard;
    *guard = guard.wrapping_add(1);
    id
}

fn store(handle: Box<dyn HookHandle>) -> HandleId {
    let id = allocate_id();
    REGISTRY.lock().insert(id, handle);
    id
}

/// Install a keyboard hook. Returns a handle id on success. The rules JSON
/// is parsed here; errors propagate to the JS caller.
pub fn start(rules_json: &str) -> Result<HandleId, String> {
    let rules = rules::parse(rules_json).map_err(|e| format!("rules parse error: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        let handle = windows::install(rules).map_err(|e| format!("install error: {e}"))?;
        Ok(store(Box::new(handle)))
    }

    #[cfg(target_os = "macos")]
    {
        let handle = macos::install(rules).map_err(|e| format!("install error: {e}"))?;
        Ok(store(Box::new(handle)))
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        // Linux / other: no-op. Return a dummy handle so the JS side doesn't
        // have to special-case the platform.
        let _ = rules;
        Ok(store(Box::new(NoopHandle)))
    }
}

pub fn validate(rules_json: &str) -> Result<(), String> {
    rules::parse(rules_json)
        .map(|_| ())
        .map_err(|e| format!("rules parse error: {e}"))
}

pub fn stop(handle: HandleId) -> Result<(), String> {
    let entry = REGISTRY.lock().remove(&handle);
    match entry {
        Some(h) => {
            h.stop();
            Ok(())
        }
        None => Err(format!("unknown handle: {handle}")),
    }
}

/// Switch the system input language to the one matching `code` (e.g. `en`,
/// `ru`). Same logic as the keyboard-remap `change_language` rule action,
/// but exposed as a top-level entry point so JS can drive it directly —
/// e.g. when the palette opens with the "force English" setting on. The
/// language must already be installed as a system input source; we only
/// activate, never add. No-op on unsupported platforms.
/// Replace the list of executables that opt out of key remapping while
/// they own the screen ("Disable remapping in fullscreen"). Windows-only:
/// nothing else has the borderless-fullscreen-game problem this solves.
/// Independent of hook lifetime — safe to call before the hook starts and
/// while it runs.
pub fn set_fullscreen_bypass_processes(process_names: Vec<String>) {
    #[cfg(target_os = "windows")]
    windows::set_fullscreen_bypass_processes(process_names);

    #[cfg(not(target_os = "windows"))]
    let _ = process_names;
}

/// Toggle "back and forth" for `switch_to_workspace`: when on, asking for
/// the desktop you're already on jumps to the alternate one instead. Off by
/// default. Independent of hook lifetime, like the fullscreen bypass list.
pub fn set_workspace_back_and_forth(enabled: bool) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    desktop::set_back_and_forth(enabled);

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = enabled;
}

pub fn set_input_language(code: &str) -> Result<(), String> {
    let parsed = rules::LanguageCode::parse(code)?;

    #[cfg(target_os = "macos")]
    {
        macos::change_language(parsed);
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        windows::set_input_language(parsed);
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = parsed;
        Ok(())
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
struct NoopHandle;

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
impl HookHandle for NoopHandle {
    fn stop(self: Box<Self>) {}
}
