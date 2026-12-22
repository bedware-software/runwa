//! `close_window` rule action: close the window that has focus, and only
//! that one.
//!
//! The hook can't see Runwa's own windows the way the user does. The
//! palette is a non-activating panel on macOS: it takes the keystrokes
//! while the app below stays "frontmost". And an Accessibility call into
//! our own process off the main thread crashes AppKit. So the hook only
//! asks JS (`set_close_window_callback`); JS, on the main thread, hides the
//! palette or closes Runwa's focused window itself, and only when neither
//! has focus calls back into [`close_foreground_window`] for another app's
//! window. That call never falls back to "the next window down": when the
//! window in focus can't be named it closes nothing and says why — the
//! returned line goes to `main.log`, which `eprintln!` from a packaged build
//! never reaches.
//!
//! The choice of window is the pure [`pick_mac`] / [`pick_windows`], so the
//! cases are tested on any host.

use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use once_cell::sync::Lazy;
use parking_lot::Mutex;

/// What a close press should act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pick<W> {
    /// A window of Runwa itself is in front. Only the main thread may close
    /// it, so the native side never does.
    Own,
    /// Another app's window that has focus.
    Window(W),
    /// Nothing to close; the reason goes to the log.
    Nothing(String),
}

/// One entry of `CGWindowListCopyWindowInfo(OnScreenOnly)`, front to back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CgWindow {
    pub pid: u32,
    pub wid: u32,
    pub layer: i64,
}

/// macOS: the window to close, given the frontmost application's pid and
/// the on-screen windows front to back.
///
/// The frontmost app's own topmost normal window (layer 0) is its focused
/// one. Never another app's: the window switcher's "foreground window" skips
/// Runwa and takes the next window down, which is right for remembering
/// where to return focus and wrong here — with Runwa in front it closed the
/// windows under it one press at a time.
pub fn pick_mac(front_pid: Option<u32>, own_pid: u32, windows: &[CgWindow]) -> Pick<(u32, u32)> {
    let Some(front) = front_pid else {
        return Pick::Nothing("the frontmost app is unknown".into());
    };
    if front == own_pid {
        return Pick::Own;
    }
    match windows.iter().find(|w| w.pid == front && w.layer == 0) {
        Some(w) => Pick::Window((w.pid, w.wid)),
        None => Pick::Nothing(format!(
            "the frontmost app (pid {front}) has no window on this desktop"
        )),
    }
}

/// What Windows says is in the foreground.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Foreground<H> {
    pub hwnd: H,
    pub pid: u32,
    pub class: String,
}

/// Shell windows that hold the foreground when no app window does. A
/// `WM_CLOSE` to the desktop (`Progman`) opens the "Shut Down Windows"
/// dialog, so these are never closed.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const SHELL_CLASSES: &[&str] = &[
    "Progman",
    "WorkerW",
    "Shell_TrayWnd",
    "Shell_SecondaryTrayWnd",
];

/// Windows: the window to close, given the foreground window.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn pick_windows<H>(foreground: Option<Foreground<H>>, own_pid: u32) -> Pick<H> {
    let Some(fg) = foreground else {
        return Pick::Nothing("no window is in the foreground".into());
    };
    if fg.pid == own_pid {
        return Pick::Own;
    }
    if SHELL_CLASSES.contains(&fg.class.as_str()) {
        return Pick::Nothing(format!("the desktop or taskbar ({}) is in front", fg.class));
    }
    Pick::Window(fg.hwnd)
}

/// JS subscriber: `(reason: string) => void`, called once per press.
pub type CloseWindowFn = super::JsCallback<String>;

static CALLBACK: Lazy<Mutex<Option<CloseWindowFn>>> = Lazy::new(|| Mutex::new(None));

pub fn set_callback(cb: CloseWindowFn) {
    *CALLBACK.lock() = Some(cb);
}

/// Called from the hook thread. Enqueues onto the Node event loop and
/// returns at once. A JS side that never subscribed (an older main process
/// with a newer addon) still gets the close, for another app's window only.
pub fn request() {
    if let Some(cb) = CALLBACK.lock().as_ref() {
        cb.call("close_window".to_owned(), ThreadsafeFunctionCallMode::NonBlocking);
        return;
    }
    std::thread::Builder::new()
        .name("runwa-close-window".into())
        .spawn(|| eprintln!("[keyboard-remap] close_window: {}", close_foreground_window()))
        .map_err(|e| eprintln!("[keyboard-remap] close_window spawn failed: {e}"))
        .ok();
}

/// Close another app's focused window. Blocking (Accessibility is IPC into
/// that app), so JS runs it on a worker thread. Returns one line for the
/// log, whatever happened.
pub fn close_foreground_window() -> String {
    #[cfg(target_os = "macos")]
    {
        let front = crate::macos::frontmost_pid();
        let windows = crate::macos::onscreen_windows();
        match pick_mac(front, std::process::id(), &windows) {
            Pick::Own => "Runwa is in front, but none of its windows has focus; nothing closed".into(),
            Pick::Nothing(why) => format!("{why}; nothing closed"),
            Pick::Window((pid, wid)) => {
                let id = format!("{pid}:{wid}");
                match crate::macos::close_window(&id) {
                    Ok(true) => format!("closed {id}"),
                    Ok(false) => format!("{id} could not be closed (no close button, or no Accessibility)"),
                    Err(e) => format!("{id} failed: {e}"),
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        super::windows::close_foreground_window()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "not supported on this platform".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWN: u32 = 100;
    const APP: u32 = 200;
    const OTHER: u32 = 300;

    fn w(pid: u32, wid: u32, layer: i64) -> CgWindow {
        CgWindow { pid, wid, layer }
    }

    /// The bug: Runwa's settings window in front, another app's window under
    /// it. The old code skipped Runwa's window and closed the one under it.
    #[test]
    fn mac_own_window_in_front_is_ours_not_the_one_under_it() {
        let windows = [w(OWN, 1, 0), w(APP, 2, 0), w(OTHER, 3, 0)];
        assert_eq!(pick_mac(Some(OWN), OWN, &windows), Pick::Own);
    }

    /// The palette is a non-activating panel: the app below stays frontmost.
    /// JS hides the palette before it ever asks; should it ask anyway, the
    /// frontmost app's own window is the only candidate — never the panel's
    /// neighbours of another app.
    #[test]
    fn mac_takes_the_frontmost_apps_window_even_under_another_apps() {
        let windows = [w(OWN, 9, 3), w(OTHER, 3, 0), w(APP, 2, 0)];
        assert_eq!(pick_mac(Some(APP), OWN, &windows), Pick::Window((APP, 2)));
    }

    /// An app with no window on this desktop (Finder after its last window,
    /// an app whose windows are on another Space) is in front: the window
    /// behind it is not the one in focus.
    #[test]
    fn mac_frontmost_app_without_windows_closes_nothing() {
        let windows = [w(OTHER, 3, 0), w(OWN, 1, 0)];
        assert!(matches!(pick_mac(Some(APP), OWN, &windows), Pick::Nothing(_)));
    }

    #[test]
    fn mac_unknown_frontmost_app_closes_nothing() {
        let windows = [w(APP, 2, 0)];
        assert!(matches!(pick_mac(None, OWN, &windows), Pick::Nothing(_)));
    }

    /// Menu bar extras, the Dock and floating panels are not the app's
    /// focused window.
    #[test]
    fn mac_skips_layers_above_normal_windows() {
        let windows = [w(APP, 7, 25), w(APP, 2, 0)];
        assert_eq!(pick_mac(Some(APP), OWN, &windows), Pick::Window((APP, 2)));
    }

    fn fg(pid: u32, class: &str) -> Option<Foreground<u32>> {
        Some(Foreground { hwnd: 42, pid, class: class.into() })
    }

    #[test]
    fn windows_closes_the_foreground_app_window() {
        assert_eq!(pick_windows(fg(APP, "Notepad"), OWN), Pick::Window(42));
    }

    #[test]
    fn windows_own_window_goes_to_the_main_thread() {
        assert_eq!(pick_windows(fg(OWN, "Chrome_WidgetWin_1"), OWN), Pick::Own);
    }

    /// With every window closed the desktop holds the foreground; WM_CLOSE
    /// to it is the shut-down dialog.
    #[test]
    fn windows_never_closes_the_desktop_or_taskbar() {
        for class in SHELL_CLASSES {
            assert!(matches!(pick_windows(fg(OTHER, class), OWN), Pick::Nothing(_)), "{class}");
        }
        assert!(matches!(pick_windows::<u32>(None, OWN), Pick::Nothing(_)));
    }
}
