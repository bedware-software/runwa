#![deny(clippy::all)]

#[macro_use]
extern crate napi_derive;

// The JS-callback parameters below are spelled out in full (the same type as
// `remap::JsCallback`) so napi-derive types them as functions in index.d.ts.
use napi::bindgen_prelude::Unknown;
use napi::threadsafe_function::ThreadsafeFunction;
use napi::Status;

#[cfg(target_os = "windows")]
mod windows_impl;

#[cfg(target_os = "windows")]
mod route_win;

#[cfg(target_os = "windows")]
mod ble_win;

mod ble;

#[cfg(target_os = "macos")]
mod ble_mac;

#[cfg(target_os = "macos")]
mod macos;

mod remap;

#[napi(object)]
#[derive(Clone)]
pub struct NativeWindow {
    pub id: String,
    pub pid: u32,
    pub title: String,
    pub process_name: String,
    pub executable_path: Option<String>,
    pub bundle_id: Option<String>,
}

#[napi(object)]
pub struct FocusTopmostResult {
    /// `true` if `SetForegroundWindow` accepted the target; `false` if nothing
    /// qualified or Windows refused the foreground switch.
    pub ok: bool,
    /// HWND (as decimal string) of the window we picked, or `None` when no
    /// candidate passed the filters.
    pub picked_hwnd: Option<String>,
    /// Per-candidate diagnostic lines — one per enumerated window plus the
    /// pick/fail summary. Temporary, for AHK-interaction debugging.
    pub log: Vec<String>,
}

/// Raw BGRA pixel buffer suitable for `nativeImage.createFromBitmap` on the
/// TypeScript side (Electron's per-platform default is BGRA). Sourced from
/// the window's actual icon (WM_GETICON / class icon), which differs from
/// the executable's embedded icon for UWP apps (all ApplicationFrameHost.exe),
/// Edge PWAs (all msedge.exe), and anything else hosted behind a shared exe.
#[napi(object)]
pub struct WindowIcon {
    pub width: u32,
    pub height: u32,
    pub bgra: napi::bindgen_prelude::Buffer,
}

#[napi]
pub fn list_windows(
    current_desktop_only: bool,
    hide_system_windows: bool,
) -> napi::Result<Vec<NativeWindow>> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::list_windows(current_desktop_only, hide_system_windows)
    }
    #[cfg(target_os = "macos")]
    {
        macos::list_windows(current_desktop_only, hide_system_windows)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = current_desktop_only;
        let _ = hide_system_windows;
        Ok(Vec::new())
    }
}

#[napi]
pub fn focus_window(id: String) -> napi::Result<bool> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::focus_window(&id)
    }
    #[cfg(target_os = "macos")]
    {
        macos::focus_window(&id)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = id;
        Ok(false)
    }
}

pub struct FocusWindowTask {
    id: String,
}

impl napi::Task for FocusWindowTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> napi::Result<bool> {
        focus_window(std::mem::take(&mut self.id))
    }

    fn resolve(&mut self, _env: napi::Env, output: bool) -> napi::Result<bool> {
        Ok(output)
    }
}

/// `focus_window` on a libuv worker thread. On macOS a cross-Space focus
/// spawns `osascript` and then sleeps through the Space-switch animation
/// before raising the window — ~0.5 s that, run on the main thread, keeps
/// Electron from even hiding the palette until the switch is over. Windows
/// keeps the synchronous call: SetForegroundWindow's foreground-lock rules
/// care which thread asks.
#[napi]
pub fn focus_window_async(id: String) -> napi::bindgen_prelude::AsyncTask<FocusWindowTask> {
    napi::bindgen_prelude::AsyncTask::new(FocusWindowTask { id })
}

/// Where a listed window is: "minimized" (in the Dock), "hidden" (its app was
/// hidden with Cmd+H) or "shown" (on some Space, not necessarily this one).
/// macOS-only; "shown" elsewhere.
#[napi]
pub fn get_window_visibility(id: String) -> String {
    #[cfg(target_os = "macos")]
    {
        macos::window_visibility(&id).to_string()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = id;
        "shown".to_string()
    }
}

pub struct UnminimizeWindowTask {
    id: String,
}

impl napi::Task for UnminimizeWindowTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> napi::Result<bool> {
        #[cfg(target_os = "macos")]
        {
            Ok(macos::unminimize_window(&self.id))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &self.id;
            Ok(false)
        }
    }

    fn resolve(&mut self, _env: napi::Env, output: bool) -> napi::Result<bool> {
        Ok(output)
    }
}

/// Bring a minimized window out of the Dock (macOS, needs Accessibility). On
/// a worker thread: the owning app answers the request, and a busy one would
/// hold the main thread.
#[napi]
pub fn unminimize_window_async(
    id: String,
) -> napi::bindgen_prelude::AsyncTask<UnminimizeWindowTask> {
    napi::bindgen_prelude::AsyncTask::new(UnminimizeWindowTask { id })
}

/// Ask a window to close — equivalent to clicking its close button.
/// Windows posts `WM_CLOSE`; macOS presses the AX close button (requires
/// Accessibility permission). The owning app keeps full control: it may
/// show a "save changes?" prompt or refuse, exactly like a manual click.
/// `true` means the close request was delivered, not that the window is
/// gone.
#[napi]
pub fn close_window(id: String) -> napi::Result<bool> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::close_window(&id)
    }
    #[cfg(target_os = "macos")]
    {
        macos::close_window(&id)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = id;
        Ok(false)
    }
}

#[napi]
pub fn get_foreground_window() -> napi::Result<String> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::get_foreground_window()
    }
    #[cfg(target_os = "macos")]
    {
        macos::get_foreground_window()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Ok(String::new())
    }
}

#[napi]
pub fn force_foreground_window(id: String) -> napi::Result<bool> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::force_foreground_window(&id)
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Non-Windows platforms don't have the foreground-lock problem in the
        // same shape — the OS grants focus when the palette shows. Focus from
        // the Rust side falls back to the regular focus_window path if needed.
        let _ = id;
        Ok(true)
    }
}

#[napi]
pub fn describe_window(id: String) -> napi::Result<Option<NativeWindow>> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::describe_window(&id)
    }
    #[cfg(not(target_os = "windows"))]
    {
        // macOS window ids are `${pid}:${windowNumber}` strings — resolving them
        // cheaply would need CGWindowListCopyWindowInfo per call. The palette's
        // diagnostic logs are Windows-only today, so no-op on other platforms.
        let _ = id;
        Ok(None)
    }
}

/// Zero-based index of the currently active virtual desktop. Intended for a
/// one-shot read at startup to seed the initial tray icon — live updates are
/// pushed via `set_desktop_change_callback`, not polled. Windows reads the
/// real `winvd` ordinal here. macOS has no public Space-ordinal API, so it
/// returns the last number a `switch_to_workspace` / `move_to_workspace` rule
/// action recorded (0 until the first such switch). Linux / other: always 0.
#[napi]
pub fn get_current_desktop_number() -> napi::Result<u32> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::get_current_desktop_number()
    }
    #[cfg(target_os = "macos")]
    {
        Ok(remap::desktop::get())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Ok(0)
    }
}

/// Register a JS callback invoked with the new 0-based desktop ordinal every
/// time a `switch_to_workspace` / `move_to_workspace` rule action fires. This
/// replaces tray-side polling: the keyboard-remap hook knows the destination
/// desktop the instant the operation runs and pushes it straight to JS via a
/// threadsafe function. Registered once at startup; calling again replaces the
/// previous subscriber. No-op on platforms without virtual desktops (Linux).
#[napi]
pub fn set_desktop_change_callback(
    callback: ThreadsafeFunction<u32, Unknown<'static>, u32, Status, false>,
) -> napi::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        remap::desktop::set_callback(callback);
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = callback;
        Ok(())
    }
}

/// Register a JS callback told when macOS secure event input turns on or off
/// while the keyboard-remap hook runs: the holder's pid when it turns on
/// (`0xFFFFFFFF` if the window server names none), `0` when it turns off.
/// While it is on, macOS keeps every key press from the hook, so remapping
/// and desktop switching stop. No-op off macOS.
#[napi]
pub fn set_secure_input_callback(
    callback: ThreadsafeFunction<u32, Unknown<'static>, u32, Status, false>,
) -> napi::Result<()> {
    #[cfg(target_os = "macos")]
    {
        remap::secure_input::set_callback(callback);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = callback;
        Ok(())
    }
}

/// Pid of the process holding macOS secure event input right now, or `0`
/// when nobody does. Always `0` off macOS.
#[napi]
pub fn get_secure_input_holder() -> u32 {
    #[cfg(target_os = "macos")]
    {
        remap::secure_input::holder_pid()
    }
    #[cfg(not(target_os = "macos"))]
    {
        0
    }
}

/// Set the 1px border DWM paints around one of our own windows
/// (`DWMWA_BORDER_COLOR`, Windows 11 22000+; older builds ignore it).
/// `color` is a COLORREF (0x00BBGGRR), or 0xFFFFFFFE (`DWMWA_COLOR_NONE`) for
/// none, 0xFFFFFFFF (`DWMWA_COLOR_DEFAULT`) for the system's. Shadow, rounded
/// corners and Snap stay. No-op on other platforms.
#[napi]
pub fn set_window_border_color(id: String, color: u32) -> napi::Result<()> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::set_window_border_color(&id, color)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (id, color);
        Ok(())
    }
}

#[napi]
pub fn is_window_on_current_desktop(id: String) -> napi::Result<bool> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::is_window_on_current_desktop(&id)
    }
    #[cfg(target_os = "macos")]
    {
        macos::is_window_on_current_desktop(&id)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        // No virtual-desktop concept to consult — every window counts as
        // being on the current one.
        let _ = id;
        Ok(true)
    }
}

#[napi]
pub fn focus_topmost_on_current_desktop(exclude_id: String) -> napi::Result<FocusTopmostResult> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::focus_topmost_on_current_desktop(&exclude_id)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = exclude_id;
        Ok(FocusTopmostResult {
            ok: false,
            picked_hwnd: None,
            log: Vec::new(),
        })
    }
}

#[napi]
pub fn get_window_icon(id: String) -> napi::Result<Option<WindowIcon>> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::get_window_icon(&id)
    }
    #[cfg(not(target_os = "windows"))]
    {
        // macOS icons are per-app (NSRunningApplication.icon), resolvable from
        // the bundle identifier. Not wired yet — macOS path still relies on the
        // executable-based icon fallback on the TS side.
        let _ = id;
        Ok(None)
    }
}

/// Windows-only fallback when Electron's `app.getFileIcon` returns an
/// empty image — `ExtractIconExW` pulls the icon resource straight off
/// the file (exe / dll / ico), bypassing `SHGetFileInfo`'s thumbnail
/// cache which is sparse for installer-shipped shortcuts.
#[napi]
pub fn get_file_icon(path: String, icon_index: Option<i32>) -> napi::Result<Option<WindowIcon>> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::get_file_icon(&path, icon_index.unwrap_or(0))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (path, icon_index);
        Ok(None)
    }
}

/// Which modifiers are physically held right now, as Windows sees them.
#[napi(object)]
pub struct PhysicalModifiers {
    pub shift: bool,
    pub ctrl: bool,
    pub alt: bool,
    pub meta: bool,
}

/// Windows-only: the real modifier state (`GetAsyncKeyState`), either side.
/// The hotstrings bridge checks libuiohook's own modifier mask against it:
/// a key released on the secure desktop (Ctrl+Alt+Del, Win+L) never reaches
/// libuiohook's hook, so its mask keeps the key held until the hook restarts.
/// `None` elsewhere: macOS reads the flags from each event.
#[napi]
pub fn get_physical_modifiers() -> Option<PhysicalModifiers> {
    #[cfg(target_os = "windows")]
    {
        Some(windows_impl::physical_modifiers())
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// Windows-only: true when runwa is running with an elevated (administrator)
/// token. Everything a process launches inherits its token, so the app
/// launcher has to know this to decide whether it must actively drop back to
/// the interactive user. Always false elsewhere — no equivalent split exists.
#[napi]
pub fn is_process_elevated() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_impl::is_process_elevated()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Windows-only: start `exe` as the plain interactive user, whatever token we
/// hold ourselves, by borrowing a primary token from the desktop shell.
/// Returns the new process id. `args` is a raw command-line tail (as stored in
/// a shortcut), `cwd` the working directory to start in.
///
/// Only usable from an elevated process — creating a process with someone
/// else's token needs SE_IMPERSONATE_NAME, which an ordinary user token
/// doesn't carry. Callers that aren't elevated have nothing to fix and should
/// launch through the shell as usual.
#[napi]
pub fn launch_as_shell_user(
    exe: String,
    args: Option<String>,
    cwd: Option<String>,
) -> napi::Result<u32> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::launch_as_shell_user(&exe, args.as_deref(), cwd.as_deref())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (exe, args, cwd);
        Err(napi::Error::from_reason(
            "launch_as_shell_user is Windows-only",
        ))
    }
}

/// Windows-only: start `path` elevated via the shell's `runas` verb — the
/// per-app "run as administrator" opt-in. Raises a UAC prompt when runwa
/// isn't elevated, and inherits our own elevated token when it is.
#[napi]
pub fn launch_elevated(
    path: String,
    args: Option<String>,
    cwd: Option<String>,
) -> napi::Result<()> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::launch_elevated(&path, args.as_deref(), cwd.as_deref())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (path, args, cwd);
        Err(napi::Error::from_reason("launch_elevated is Windows-only"))
    }
}

/// macOS-only: true if this process has been granted Accessibility in
/// System Settings → Privacy & Security → Accessibility. Always true on
/// other platforms (no equivalent gate exists there).
#[napi]
pub fn is_accessibility_trusted() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::is_accessibility_trusted()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// macOS-only: shows the one-time Accessibility permission prompt and
/// returns the trusted state. If false, the user must toggle runwa on in
/// System Settings → Privacy & Security → Accessibility and restart — AX
/// caches the trust bit per-process at launch.
#[napi]
pub fn request_accessibility_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::request_accessibility_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// macOS-only: true if `CGPreflightScreenCaptureAccess` reports Screen
/// Recording permission has propagated to this process. Titles in
/// `CGWindowList` output (and therefore per-window rows in the palette)
/// require this to be true.
#[napi]
pub fn is_screen_recording_granted() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::is_screen_recording_granted()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// macOS-only: triggers the Screen Recording permission prompt and registers
/// the app with TCC. On Sequoia, TCC often refuses to honor a manually-added
/// entry in System Settings unless the app has explicitly called this at
/// least once — so we fire it at startup. Returns the immediate trusted
/// state; after the user grants, a relaunch is still required before
/// `CGWindowList` starts returning window titles.
#[napi]
pub fn request_screen_recording_permission() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::request_screen_recording_permission()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Install a cross-platform keyboard remapping hook. `rules_json` is a JSON5
/// document describing the rule set (see `remap::rules::DEFAULT_RULES_JSON`).
/// Returns an opaque handle id; pass it to `stop_keyboard_remap` to tear down.
#[napi]
pub fn start_keyboard_remap(rules_json: String) -> napi::Result<u32> {
    remap::start(&rules_json).map_err(napi::Error::from_reason)
}

/// Validate keyboard remap rules without installing or replacing the active
/// hook. Uses the same authoritative Rust parser as `start_keyboard_remap`.
/// Register a JS callback invoked with a module id (e.g. `window-switcher`)
/// whenever an `open_module` keyboard-remap rule fires. The hook pushes it
/// through a threadsafe function, so JS opens the module the same way its
/// direct-launch hotkey would. Calling again replaces the previous subscriber.
#[napi]
pub fn set_open_module_callback(
    callback: ThreadsafeFunction<String, Unknown<'static>, String, Status, false>,
) -> napi::Result<()> {
    remap::module_launch::set_callback(callback);
    Ok(())
}

/// Register a JS callback invoked with the command line whenever a `shell`
/// keyboard-remap rule fires. JS spawns it; the hook thread only enqueues.
/// Calling again replaces the previous subscriber.
#[napi]
pub fn set_shell_command_callback(
    callback: ThreadsafeFunction<String, Unknown<'static>, String, Status, false>,
) -> napi::Result<()> {
    remap::module_launch::set_shell_callback(callback);
    Ok(())
}

/// Register a JS callback invoked whenever a `close_window` keyboard-remap
/// rule fires. JS closes Runwa's own focused window or hides the palette on
/// the main thread, and otherwise calls `close_foreground_window_async`.
/// Calling again replaces the previous subscriber.
#[napi]
pub fn set_close_window_callback(
    callback: ThreadsafeFunction<String, Unknown<'static>, String, Status, false>,
) -> napi::Result<()> {
    remap::close_window::set_callback(callback);
    Ok(())
}

pub struct CloseForegroundTask;

impl napi::Task for CloseForegroundTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        Ok(remap::close_window::close_foreground_window())
    }

    fn resolve(&mut self, _env: napi::Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}

/// Close the focused window of the app in front, when it isn't Runwa, on a
/// libuv worker thread (Accessibility is IPC into that app). Closes nothing
/// when the focused window can't be named. Resolves to one line for the log.
#[napi]
pub fn close_foreground_window_async() -> napi::bindgen_prelude::AsyncTask<CloseForegroundTask> {
    napi::bindgen_prelude::AsyncTask::new(CloseForegroundTask)
}

#[napi]
pub fn validate_keyboard_remap(rules_json: String) -> napi::Result<()> {
    remap::validate(&rules_json).map_err(napi::Error::from_reason)
}

/// Tear down a keyboard remap hook previously installed via
/// `start_keyboard_remap`. Unknown handle ids return an error.
#[napi]
pub fn stop_keyboard_remap(handle: u32) -> napi::Result<()> {
    remap::stop(handle).map_err(napi::Error::from_reason)
}

/// Switch the system input language to the one matching `code` (ISO 639-1,
/// e.g. `en`, `ru`). Reuses the keyboard-remap `change_language` plumbing —
/// macOS dispatches via `TISSelectInputSource` on the main queue; Windows
/// posts `WM_INPUTLANGCHANGEREQUEST` when the foreground window is ours
/// and otherwise cycles the shell's Win+Space switcher, which is the only
/// path some TSF-based apps survive. The language must already be
/// installed as a system input source; we only activate, never add.
/// Returns an error only if `code` fails to parse.
#[napi]
pub fn set_input_language(code: String) -> napi::Result<()> {
    remap::set_input_language(&code).map_err(napi::Error::from_reason)
}

/// Replace the set of executables (bare file names, e.g. `cs2.exe`) that
/// suspend keyboard remapping while one of their windows is foreground and
/// covering its monitor. Windows-only; a no-op elsewhere. Called at startup
/// and after every edit, so the list is always a full replacement.
#[napi]
pub fn set_remap_fullscreen_bypass(process_names: Vec<String>) {
    remap::set_fullscreen_bypass_processes(process_names);
}

/// Toggle "back and forth" for `switch_to_workspace` rule actions: when on,
/// switching to the desktop you're already on jumps to the previous one.
/// Called at startup and whenever the keyboard-remap setting changes.
#[napi]
pub fn set_workspace_back_and_forth(enabled: bool) {
    remap::set_workspace_back_and_forth(enabled);
}

/// Read the Windows application appearance preference. Returns `"light"` or
/// `"dark"`. The TypeScript system-theme driver uses an AppleScript backend on
/// macOS, so this native API intentionally reports unsupported elsewhere.
#[napi]
pub fn get_system_theme() -> napi::Result<String> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::get_system_theme()
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err(napi::Error::from_reason(
            "Native system theme control is only available on Windows",
        ))
    }
}

/// Set both the Windows application and system appearance preferences, then
/// broadcast `WM_SETTINGCHANGE` so the shell and running applications refresh.
#[napi]
pub fn set_system_theme(theme: String) -> napi::Result<()> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::set_system_theme(&theme)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = theme;
        Err(napi::Error::from_reason(
            "Native system theme control is only available on Windows",
        ))
    }
}

/// Windows-only: reveal a solid desktop color in `#RRGGBB` format. The
/// configured picture path is left intact, but Windows picture/slideshow mode
/// is disabled until another wallpaper is applied. Where WinRust paints
/// the desktop, the color is applied as a one-color picture instead.
#[napi]
pub fn set_desktop_background_color(color: String) -> napi::Result<()> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::set_desktop_background_color(&color)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = color;
        Err(napi::Error::from_reason(
            "Native desktop background color control is only available on Windows",
        ))
    }
}

/// Windows-only: show a picture file as the wallpaper of every virtual desktop.
#[napi]
pub fn set_desktop_background_picture(path: String) -> napi::Result<()> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::set_desktop_background_picture(&path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err(napi::Error::from_reason(
            "Native desktop picture control is only available on Windows",
        ))
    }
}

/// Route Check: the route the IP stack picks for one destination address.
/// `interface_index` is the interface it leaves through (match it against
/// `NetInterfaceInfo.index` or `.ipv6_index`); `error` is set instead when
/// the string isn't an IP or the stack has no route for it.
#[napi(object)]
pub struct RouteLookup {
    pub address: String,
    pub interface_index: Option<u32>,
    pub next_hop: Option<String>,
    /// The matched route, e.g. `104.16.0.0/12` or `0.0.0.0/0`.
    pub prefix: Option<String>,
    pub error: Option<String>,
}

/// Route Check: one network interface as `GetAdaptersAddresses` reports it.
#[napi(object)]
pub struct NetInterfaceInfo {
    pub index: u32,
    pub ipv6_index: u32,
    /// Friendly name, e.g. `Wi-Fi` or `AmneziaVPN`.
    pub name: String,
    /// Driver description, e.g. `WireGuard Tunnel`.
    pub description: String,
    /// IANA ifType: 6 ethernet, 71 Wi-Fi, 53 proprietary virtual (Wintun,
    /// TAP), 131 tunnel, 23 PPP, 24 loopback.
    pub if_type: u32,
    /// TUNNEL_TYPE; 0 when the interface isn't a system tunnel.
    pub tunnel_type: u32,
    pub up: bool,
    /// Unicast addresses. Empty on the filter-driver pseudo-interfaces
    /// (`Wi-Fi-QoS Packet Scheduler-0000` and the like) that ride along
    /// with every real adapter.
    pub addresses: Vec<String>,
    pub dns_servers: Vec<String>,
    pub ipv4_metric: u32,
    pub ipv6_metric: u32,
}

/// Windows-only: the best route for each address, as the IP stack itself
/// would choose it (`GetBestRoute2`). Read-only.
#[napi]
pub fn lookup_routes(addresses: Vec<String>) -> napi::Result<Vec<RouteLookup>> {
    #[cfg(target_os = "windows")]
    {
        Ok(route_win::lookup_routes(addresses))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = addresses;
        Err(napi::Error::from_reason("lookup_routes is Windows-only"))
    }
}

/// Windows-only: every network interface with its type, state and
/// configured DNS servers (`GetAdaptersAddresses`). Read-only.
#[napi]
pub fn list_net_interfaces() -> napi::Result<Vec<NetInterfaceInfo>> {
    #[cfg(target_os = "windows")]
    {
        route_win::list_net_interfaces()
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err(napi::Error::from_reason(
            "list_net_interfaces is Windows-only",
        ))
    }
}

/// One packet of a Bluetooth LE exchange (`ble_gatt_exchange`).
#[napi(object)]
pub struct BleGattStep {
    /// The bytes to write.
    pub data: napi::bindgen_prelude::Buffer,
    /// How long to wait for the device's answer to this packet, in
    /// milliseconds. Left out: no answer is expected.
    pub reply_ms: Option<u32>,
    /// The byte an answer ends with, e.g. 125 for `}`. Left out: the first
    /// notification is the whole answer.
    pub reply_end: Option<u32>,
    /// Stop the exchange (status `no_answer`) when no answer to this packet
    /// comes in time: what follows is not sent to a device that is silent.
    pub reply_required: Option<bool>,
    /// Pause after the packet (and its answer) before the next one.
    pub pause_ms: Option<u32>,
}

#[napi(object)]
pub struct BleGattRequest {
    /// The device is the paired one whose name starts with this (on macOS,
    /// the connected one: the system lists connected devices, not paired ones).
    pub name_prefix: String,
    /// 16-bit ids: the service, the characteristic to write to and the one
    /// the device notifies on.
    pub service: u32,
    pub write: u32,
    pub notify: u32,
    pub steps: Vec<BleGattStep>,
}

/// One notification from the device.
#[napi(object)]
pub struct BleGattReply {
    /// Index of the step it came after.
    pub step: u32,
    pub data: napi::bindgen_prelude::Buffer,
}

#[napi(object)]
pub struct BleGattResult {
    /// `ok` when every packet went out. Otherwise why not: `unsupported`
    /// (neither Windows nor macOS), `not_paired`, `not_connected` (asleep, out of range or
    /// connected to another computer), `no_service`, `too_long` (a packet is
    /// longer than `max_write`; nothing was sent), `dropped` (the connection
    /// went away in the middle; the packets before it were sent),
    /// `no_answer` (a packet that requires an answer got none; the packets
    /// after it were not sent), `failed` (see `detail`).
    pub status: String,
    /// Name of the device that was picked.
    pub name: Option<String>,
    /// The most bytes one packet can carry on this connection.
    pub max_write: Option<u32>,
    pub replies: Vec<BleGattReply>,
    pub detail: Option<String>,
}

pub struct BleGattTask {
    request: ble::Request,
}

impl napi::Task for BleGattTask {
    type Output = ble::Outcome;
    type JsValue = BleGattResult;

    fn compute(&mut self) -> napi::Result<ble::Outcome> {
        #[cfg(target_os = "windows")]
        {
            Ok(ble_win::run(&self.request))
        }
        #[cfg(target_os = "macos")]
        {
            Ok(ble_mac::run(&self.request))
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = &self.request;
            Ok(ble::Outcome::stopped("unsupported", None))
        }
    }

    fn resolve(&mut self, _env: napi::Env, output: ble::Outcome) -> napi::Result<BleGattResult> {
        Ok(BleGattResult {
            status: output.status.to_string(),
            name: output.name,
            max_write: output.max_write,
            replies: output
                .replies
                .into_iter()
                .map(|reply| BleGattReply { step: reply.step, data: reply.data.into() })
                .collect(),
            detail: output.detail,
        })
    }
}

/// One exchange with a paired Bluetooth LE device over a GATT service: the
/// packets are written to one characteristic in order, and what the device
/// notifies on the other comes back. Windows and macOS; elsewhere the
/// status is `unsupported`. The device is used only while the system holds a
/// connection to it - nothing scans, pairs or waits. Runs on a worker
/// thread: an exchange lasts as long as its pauses.
#[napi]
pub fn ble_gatt_exchange(request: BleGattRequest) -> napi::bindgen_prelude::AsyncTask<BleGattTask> {
    let request = ble::Request {
        name_prefix: request.name_prefix,
        service: request.service as u16,
        write: request.write as u16,
        notify: request.notify as u16,
        steps: request
            .steps
            .into_iter()
            .map(|step| ble::Step {
                data: step.data.to_vec(),
                reply_ms: step.reply_ms.unwrap_or(0),
                reply_end: step.reply_end.map(|byte| byte as u8),
                reply_required: step.reply_required.unwrap_or(false),
                pause_ms: step.pause_ms.unwrap_or(0),
            })
            .collect(),
    };
    napi::bindgen_prelude::AsyncTask::new(BleGattTask { request })
}
