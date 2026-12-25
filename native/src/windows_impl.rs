use crate::{FocusTopmostResult, NativeWindow, PhysicalModifiers, WindowIcon};
use std::cell::OnceCell;
use std::ffi::c_void;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, BOOL, COLORREF, HANDLE, HWND, LPARAM, RECT, TRUE, WIN32_ERROR, WPARAM,
};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CLOAKED,
    DWM_CLOAKED_SHELL,
};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, GetObjectW,
    MonitorFromWindow, ReleaseDC, SelectObject, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
    DIB_RGB_COLORS, HBITMAP, HGDIOBJ, MONITOR_DEFAULTTONULL,
};
use windows::Win32::Security::{
    DuplicateTokenEx, GetTokenInformation, SecurityImpersonation, TokenElevation, TokenPrimary,
    TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE,
    TOKEN_ELEVATION, TOKEN_QUERY,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
    KEY_QUERY_VALUE, KEY_SET_VALUE, REG_DWORD, REG_VALUE_TYPE,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, CreateProcessWithTokenW, GetCurrentProcess, GetCurrentThreadId, OpenProcess,
    OpenProcessToken, QueryFullProcessImageNameW, CREATE_PROCESS_LOGON_FLAGS,
    CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
};
use windows::Win32::UI::Shell::{
    DesktopWallpaper, IDesktopWallpaper, IVirtualDesktopManager, ShellExecuteExW,
    VirtualDesktopManager, DWPOS_FILL, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, DrawIconEx, EnumChildWindows, EnumWindows, GetClassLongPtrW, GetClassNameW,
    GetForegroundWindow, GetIconInfo, GetShellWindow, GetTopWindow, GetWindow, GetWindowLongW,
    GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, PostMessageW, SendMessageTimeoutW, SetForegroundWindow, ShowWindow, DI_NORMAL,
    GCL_HICON, GCL_HICONSM, GWL_EXSTYLE, GW_HWNDNEXT, GW_OWNER, HICON, HWND_BROADCAST, ICONINFO,
    ICON_BIG, ICON_SMALL, ICON_SMALL2, SMTO_ABORTIFHUNG, SW_RESTORE, SW_SHOWNORMAL, WM_CLOSE,
    WM_GETICON, WM_SETTINGCHANGE, WS_EX_TOOLWINDOW,
};

thread_local! {
  /// Cached COM init marker — COM is initialized once per napi worker thread.
  static COM_INIT: OnceCell<()> = const { OnceCell::new() };
}

/// Append one line to `%TEMP%\runwa-native.log`. Used for the focus-topmost
/// diagnostic during AHK-interaction debugging. Windows GUI-subsystem
/// processes (which Electron main is) have no usable stdout/stderr handle —
/// `eprintln!` silently drops. A file is the simplest robust sink.
fn diag_log(msg: &str) {
    use std::io::Write;
    let Some(dir) = std::env::var_os("TEMP").or_else(|| std::env::var_os("TMP")) else {
        return;
    };
    let path = std::path::Path::new(&dir).join("runwa-native.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(f, "{msg}");
    }
}

fn ensure_com_init() {
    COM_INIT.with(|cell| {
        cell.get_or_init(|| unsafe {
            // RPC_E_CHANGED_MODE (thread already init'd with different mode) is
            // harmless — CoCreateInstance still works against the existing apartment.
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        });
    });
}

fn create_virtual_desktop_manager() -> Option<IVirtualDesktopManager> {
    ensure_com_init();
    unsafe {
        CoCreateInstance::<_, IVirtualDesktopManager>(
            &VirtualDesktopManager,
            None,
            CLSCTX_INPROC_SERVER,
        )
        .ok()
    }
}

extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    unsafe {
        // Reconstruct the &mut Vec from the lparam pointer
        let collector = &mut *(lparam.0 as *mut Vec<NativeWindow>);

        // Skip invisible windows
        if !IsWindowVisible(hwnd).as_bool() {
            return TRUE;
        }

        // Skip owned / child windows (tool windows, dialogs, etc.)
        if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
            if !owner.is_invalid() {
                return TRUE;
            }
        }

        // Skip tool windows via extended style bit
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if (ex_style as u32 & WS_EX_TOOLWINDOW.0) != 0 {
            return TRUE;
        }

        // Skip windows with empty titles
        let title_len = GetWindowTextLengthW(hwnd);
        if title_len <= 0 {
            return TRUE;
        }

        let mut title_buf = vec![0u16; (title_len as usize) + 1];
        let copied = GetWindowTextW(hwnd, &mut title_buf);
        if copied <= 0 {
            return TRUE;
        }
        let title = String::from_utf16_lossy(&title_buf[..copied as usize]);

        // Fetch pid + executable path
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let (mut process_name, mut executable_path) = get_process_info(pid);
        let mut effective_pid = pid;

        // UWP host pivot: `ApplicationFrameHost.exe` is a generic frame around
        // the real UWP app process, which owns the `Windows.UI.Core.CoreWindow`
        // child HWND. Swap in the inner process so:
        //   - `executable_path` points at e.g. `SystemSettings.exe`, which the
        //     shell resolves to the real UWP app icon via `app.getFileIcon`
        //   - `process_name` reads as the actual app's exe in the palette's
        //     subtitle, not a generic "ApplicationFrameHost.exe" label
        // The outer HWND is kept as the `id` — focusing it still works because
        // SetForegroundWindow on the host routes the activation correctly.
        if is_application_frame_host_name(&process_name) {
            if let Some(core) = find_uwp_core_window(hwnd) {
                let mut core_pid: u32 = 0;
                GetWindowThreadProcessId(core, Some(&mut core_pid));
                if core_pid != 0 && core_pid != pid {
                    let (core_name, core_path) = get_process_info(core_pid);
                    if !core_name.is_empty() {
                        process_name = core_name;
                        executable_path = core_path;
                        effective_pid = core_pid;
                    }
                }
            }
        }

        collector.push(NativeWindow {
            id: (hwnd.0 as isize).to_string(),
            pid: effective_pid,
            title,
            process_name,
            executable_path,
            bundle_id: None,
        });

        TRUE
    }
}

fn is_application_frame_host_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("ApplicationFrameHost.exe")
}

/// Known Windows shell-surface executables. These run as suspended UWP
/// surfaces — Start, Search, Notification / Quick Settings, the touch
/// keyboard / emoji panel (TextInputHost), the Lock Screen — that report as
/// top-level titled windows but are never real windows the user would switch
/// to. Locale-invariant `SystemApps` exe names, stable across Windows 10/11.
///
/// We key off process identity rather than the DWM cloak bit because a surface
/// parked off-screen is cloaked with `DWM_CLOAKED_SHELL` — the *same* bit
/// Windows sets on a genuine window living on another virtual desktop — so the
/// cloak state alone can't tell a phantom Start menu from a real app the user
/// pushed to desktop 2.
fn is_system_shell_surface(process_name: &str) -> bool {
    const SHELL_SURFACES: &[&str] = &[
        "StartMenuExperienceHost.exe",
        "SearchHost.exe",
        "SearchApp.exe",
        "ShellExperienceHost.exe",
        "TextInputHost.exe",
        "LockApp.exe",
    ];
    SHELL_SURFACES
        .iter()
        .any(|s| process_name.eq_ignore_ascii_case(s))
}

unsafe fn is_application_frame_host(hwnd: HWND) -> bool {
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 {
        return false;
    }
    let (name, _) = get_process_info(pid);
    is_application_frame_host_name(&name)
}

/// Walk the HWND's descendant tree looking for the `Windows.UI.Core.CoreWindow`
/// class — that window lives in the actual UWP app's process. Returns `None`
/// for non-UWP hosts or when the CoreWindow hasn't been created yet (splash /
/// early-init state).
unsafe fn find_uwp_core_window(parent: HWND) -> Option<HWND> {
    extern "system" fn find_core_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            let slot = &mut *(lparam.0 as *mut Option<HWND>);
            let mut buf = [0u16; 64];
            let len = GetClassNameW(hwnd, &mut buf);
            if len > 0 && (len as usize) < buf.len() {
                let cls = String::from_utf16_lossy(&buf[..len as usize]);
                if cls == "Windows.UI.Core.CoreWindow" {
                    *slot = Some(hwnd);
                    return BOOL(0); // stop enumerating
                }
            }
            TRUE
        }
    }

    let mut found: Option<HWND> = None;
    let _ = EnumChildWindows(
        parent,
        Some(find_core_proc),
        LPARAM(&mut found as *mut _ as isize),
    );
    found
}

/// Read the DWM cloak state for a window.
///
/// Returns the raw bitfield from `DWMWA_CLOAKED`:
///   `DWM_CLOAKED_APP`       (0x1) — cloaked by the owning app (suspended UWP host)
///   `DWM_CLOAKED_SHELL`     (0x2) — cloaked by the shell (window is on another virtual desktop)
///   `DWM_CLOAKED_INHERITED` (0x4) — cloaked because an ancestor is cloaked
///
/// A value of 0 means the window is genuinely visible. On failure we return 0
/// (i.e. "not cloaked") so we never hide a window because of a DWM hiccup.
fn get_cloak_state(hwnd: HWND) -> u32 {
    let mut cloaked: u32 = 0;
    unsafe {
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
    cloaked
}

pub(crate) fn get_process_info(pid: u32) -> (String, Option<String>) {
    unsafe {
        let handle = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(h) => h,
            Err(_) => return (String::new(), None),
        };

        let mut buf = [0u16; 1024];
        let mut size: u32 = buf.len() as u32;
        let pwstr = PWSTR(buf.as_mut_ptr());
        let query_ok =
            QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, pwstr, &mut size).is_ok();
        let _ = CloseHandle(handle);

        if !query_ok || size == 0 {
            return (String::new(), None);
        }

        let full_path = String::from_utf16_lossy(&buf[..size as usize]);
        let process_name = std::path::Path::new(&full_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();

        (process_name, Some(full_path))
    }
}

pub fn list_windows(
    current_desktop_only: bool,
    hide_system_windows: bool,
) -> napi::Result<Vec<NativeWindow>> {
    let mut collector: Vec<NativeWindow> = Vec::new();
    let lparam = LPARAM(&mut collector as *mut Vec<NativeWindow> as isize);

    unsafe {
        EnumWindows(Some(enum_windows_proc), lparam)
            .map_err(|e| napi::Error::from_reason(format!("EnumWindows failed: {e}")))?;
    }

    // Hide system shell surfaces and DWM-cloaked windows. Two passes:
    //
    //  1. Known shell surfaces (Start, Search, Notification Center, TextInputHost,
    //     LockApp, ...) are real HWNDs that pass the `IsWindowVisible` +
    //     tool-window checks but are never windows the user switches to. They're
    //     dropped by process identity in *both* desktop modes — in the
    //     all-desktops listing they carry `DWM_CLOAKED_SHELL`, the same bit a
    //     genuine window parked on another virtual desktop carries, so the cloak
    //     check below can't distinguish them.
    //
    //  2. Remaining cloaked windows. In current-desktop mode any cloak bit means
    //     the window isn't on this desktop. Across all desktops we keep
    //     `DWM_CLOAKED_SHELL`-only windows (real apps on another desktop the user
    //     asked to see) and drop only those an app cloaked itself.
    if hide_system_windows {
        collector.retain(|w| {
            if is_system_shell_surface(&w.process_name) {
                return false;
            }
            let Ok(hwnd_val) = w.id.parse::<isize>() else {
                return true;
            };
            let hwnd = HWND(hwnd_val as *mut _);
            let cloaked = get_cloak_state(hwnd);
            if cloaked == 0 {
                return true;
            }
            if current_desktop_only {
                return false;
            }
            (cloaked & !DWM_CLOAKED_SHELL) == 0
        });
    }

    if current_desktop_only {
        if let Some(vdm) = create_virtual_desktop_manager() {
            collector.retain(|w| {
                let Ok(hwnd_val) = w.id.parse::<isize>() else {
                    return true;
                };
                let hwnd = HWND(hwnd_val as *mut _);
                unsafe {
                    match vdm.IsWindowOnCurrentVirtualDesktop(hwnd) {
                        Ok(on_current) => on_current.as_bool(),
                        // Permissive: some windows (e.g. cloaked UWP hosts) reject the
                        // query outright. Keep them rather than silently dropping.
                        Err(_) => true,
                    }
                }
            });
        } else {
            eprintln!(
        "[runwa-native] IVirtualDesktopManager unavailable — skipping current-desktop filter"
      );
        }
    }

    Ok(collector)
}

pub fn focus_window(id: &str) -> napi::Result<bool> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;

    let hwnd = HWND(hwnd_val as *mut _);

    unsafe {
        // Only restore if the window is minimized. SW_RESTORE also de-maximizes
        // maximized windows, which the user does not expect.
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        // Bring to foreground. Returns false if the foreground-lock prevents it —
        // the caller treats false as "window gone" / "refresh listing".
        Ok(SetForegroundWindow(hwnd).as_bool())
    }
}

/// Ask a window to close — posts `WM_CLOSE`, the same message the title-bar
/// X button generates, so the app keeps full control (it may show a "save
/// changes?" prompt or refuse outright). PostMessage rather than SendMessage:
/// a target that answers WM_CLOSE with a modal prompt would otherwise block
/// our thread on its message pump. `true` means the message was queued, not
/// that the window is gone.
pub fn close_window(id: &str) -> napi::Result<bool> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;
    let hwnd = HWND(hwnd_val as *mut _);
    unsafe { Ok(PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)).is_ok()) }
}

pub fn get_foreground_window() -> napi::Result<String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        Ok((hwnd.0 as isize).to_string())
    }
}

/// Force a window to the foreground, bypassing Windows' foreground-lock.
///
/// `SetForegroundWindow` is routinely refused when the calling process isn't
/// the current foreground owner (anti-stealing policy). The classic bypass is
/// to attach our thread's input queue to the current foreground thread's queue
/// — once attached, the system treats both threads as the same focus context,
/// so `SetForegroundWindow` succeeds. This is the same trick Flow Launcher,
/// Wox and PowerToys Command Palette use.
///
/// Without this, pressing a global hotkey to show the palette leaves the
/// previously-focused window owning the foreground (and any still-held
/// modifier keys from the hotkey chord), so the next keystroke fires a
/// shortcut on the wrong window — e.g. Alt+Space → system menu on the IDE.
pub fn force_foreground_window(id: &str) -> napi::Result<bool> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;
    let hwnd = HWND(hwnd_val as *mut _);
    unsafe { Ok(force_foreground_hwnd(hwnd)) }
}

/// Force `hwnd` to the foreground using the AttachThreadInput bypass — the
/// shared body behind `force_foreground_window`. See that function's doc
/// comment for why the attach trick is needed. Returns whatever
/// `SetForegroundWindow` reports.
pub(crate) unsafe fn force_foreground_hwnd(hwnd: HWND) -> bool {
    let fg = GetForegroundWindow();
    if fg.is_invalid() || fg.0 == hwnd.0 {
        return SetForegroundWindow(hwnd).as_bool();
    }

    let fg_thread = GetWindowThreadProcessId(fg, None);
    let our_thread = GetCurrentThreadId();

    if fg_thread == 0 || fg_thread == our_thread {
        return SetForegroundWindow(hwnd).as_bool();
    }

    let attached = AttachThreadInput(our_thread, fg_thread, true).as_bool();
    let _ = BringWindowToTop(hwnd);
    let ok = SetForegroundWindow(hwnd).as_bool();
    if attached {
        let _ = AttachThreadInput(our_thread, fg_thread, false);
    }
    ok
}

/// Hand focus to the topmost real window on the now-current virtual desktop,
/// invoked right after a programmatic `switch_to_workspace` desktop switch.
///
/// Windows' own Win+Ctrl+Arrow switch restores focus to the destination
/// desktop's last-active window; the `winvd::switch_desktop` call the
/// keyboard-remap hook makes does not — it leaves the foreground on the
/// (now-hidden) window from the desktop we left, so the user's next keystroke
/// lands nowhere or on the wrong window. We replicate the expected behaviour
/// by walking the Z-order (topmost first) and focusing the first switchable
/// window that lives on the current desktop. Minimized / off-screen /
/// other-desktop windows are filtered out by `classify_switchable`, so an
/// empty destination desktop simply leaves focus untouched.
///
/// Uses the AttachThreadInput foreground-lock bypass because immediately after
/// the switch our process does not own the foreground, so a plain
/// `SetForegroundWindow` would be refused. Best-effort: no result is returned
/// because the caller (the LL keyboard hook) has nothing to do on failure.
pub fn focus_topmost_after_desktop_switch() {
    let vdm = create_virtual_desktop_manager();
    unsafe {
        let mut hwnd = GetTopWindow(None).unwrap_or_default();
        while !hwnd.is_invalid() {
            let next = GetWindow(hwnd, GW_HWNDNEXT).unwrap_or_default();
            if classify_switchable(hwnd, HWND::default(), vdm.as_ref()).ok {
                force_foreground_hwnd(hwnd);
                return;
            }
            hwnd = next;
        }
    }
}

/// Walk the top-level windows in Z-order (topmost first) and focus the first
/// visible, non-system, non-excluded window that lives on the current virtual
/// desktop *and* is actually drawn within a monitor's bounds.
///
/// Used as a fallback when the palette's remembered "previous foreground"
/// HWND can't be refocused (e.g. it was on a different virtual desktop and
/// re-focusing it would yank the user across desktops). In that case we just
/// hand focus to whatever's on top of the current desktop — the natural
/// "cancel and go back to my work" result.
///
/// The on-monitor check is what filters out AutoHotkey's hidden helper GUIs:
/// they pass every classic filter (visible, titled, not a tool window, not
/// cloaked, on current desktop) but sit at (-32000,-32000) or 0×0, so
/// `MonitorFromWindow(..., MONITOR_DEFAULTTONULL)` returns null.
///
/// Returns both the outcome and a per-candidate log so callers can print
/// diagnostics. Also mirrors the log to `%TEMP%\runwa-native.log` as a
/// post-mortem sink. Temporary diagnostic — drop the `log` field once the
/// AHK-interaction story is nailed down.
pub fn focus_topmost_on_current_desktop(exclude_id: &str) -> napi::Result<FocusTopmostResult> {
    let exclude_hwnd_val: isize = exclude_id.parse().unwrap_or(0);
    let exclude_hwnd = HWND(exclude_hwnd_val as *mut _);
    let vdm = create_virtual_desktop_manager();

    let mut log: Vec<String> = Vec::new();
    log.push(format!(
        "scanning Z-order (exclude={exclude_id}, vdm={})",
        vdm.is_some()
    ));

    unsafe {
        let mut hwnd = GetTopWindow(None).unwrap_or_default();
        let mut picked: Option<HWND> = None;
        while !hwnd.is_invalid() {
            let next = GetWindow(hwnd, GW_HWNDNEXT).unwrap_or_default();

            let verdict = classify_switchable(hwnd, exclude_hwnd, vdm.as_ref());
            log.push(format!("  {verdict}"));

            if picked.is_none() && verdict.ok {
                picked = Some(hwnd);
                // Don't break — keep logging so the whole near-top of the Z-order is
                // visible in the trace. The switch list is small enough (< ~40 tops).
            }
            hwnd = next;
        }

        let (ok, picked_id) = if let Some(h) = picked {
            if IsIconic(h).as_bool() {
                let _ = ShowWindow(h, SW_RESTORE);
            }
            let focused = SetForegroundWindow(h).as_bool();
            log.push(format!(
                "picked hwnd={} SetForegroundWindow={focused}",
                h.0 as isize
            ));
            (focused, Some(h.0 as isize))
        } else {
            log.push("no candidate found".to_string());
            (false, None)
        };

        for line in &log {
            diag_log(&format!("[focus_topmost] {line}"));
        }

        Ok(FocusTopmostResult {
            ok,
            picked_hwnd: picked_id.map(|v| v.to_string()),
            log,
        })
    }
}

struct SwitchVerdict {
    hwnd: isize,
    ok: bool,
    reason: &'static str,
    title: String,
    rect: (i32, i32, i32, i32),
}

impl std::fmt::Display for SwitchVerdict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "hwnd={} ok={} reason={} rect=({},{},{},{}) title={:?}",
            self.hwnd,
            self.ok,
            self.reason,
            self.rect.0,
            self.rect.1,
            self.rect.2,
            self.rect.3,
            self.title
        )
    }
}

unsafe fn classify_switchable(
    hwnd: HWND,
    exclude: HWND,
    vdm: Option<&IVirtualDesktopManager>,
) -> SwitchVerdict {
    let title = window_title(hwnd);
    let rect = window_rect_tuple(hwnd);
    let mut v = SwitchVerdict {
        hwnd: hwnd.0 as isize,
        ok: false,
        reason: "pass",
        title,
        rect,
    };

    if hwnd.0 == exclude.0 {
        v.reason = "excluded";
        return v;
    }
    if !IsWindowVisible(hwnd).as_bool() {
        v.reason = "not-visible";
        return v;
    }
    if let Ok(owner) = GetWindow(hwnd, GW_OWNER) {
        if !owner.is_invalid() {
            v.reason = "owned";
            return v;
        }
    }
    let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
    if (ex_style as u32 & WS_EX_TOOLWINDOW.0) != 0 {
        v.reason = "tool-window";
        return v;
    }
    if GetWindowTextLengthW(hwnd) <= 0 {
        v.reason = "no-title";
        return v;
    }
    if get_cloak_state(hwnd) != 0 {
        v.reason = "cloaked";
        return v;
    }
    // Width/height sanity: a zero-area window can't be what the user meant.
    let (l, t, r, b) = rect;
    if r - l < 1 || b - t < 1 {
        v.reason = "zero-size";
        return v;
    }
    // The key AHK-killer: MonitorFromWindow with MONITOR_DEFAULTTONULL returns
    // null when the window's rect doesn't intersect any monitor. AHK helper
    // GUIs sit at (-32000,-32000) exactly for this reason — invisible to the
    // user. Weed them out here.
    let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL);
    if monitor.is_invalid() {
        v.reason = "offscreen";
        return v;
    }
    if let Some(vdm) = vdm {
        match vdm.IsWindowOnCurrentVirtualDesktop(hwnd) {
            Ok(b) if !b.as_bool() => {
                v.reason = "other-desktop";
                return v;
            }
            _ => {}
        }
    }
    v.ok = true;
    v
}

unsafe fn window_title(hwnd: HWND) -> String {
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len as usize) + 1];
    let copied = GetWindowTextW(hwnd, &mut buf);
    if copied <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..copied as usize])
}

unsafe fn window_rect_tuple(hwnd: HWND) -> (i32, i32, i32, i32) {
    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_ok() {
        (rect.left, rect.top, rect.right, rect.bottom)
    } else {
        (0, 0, 0, 0)
    }
}

/// Resolve an HWND (as decimal string) to a `NativeWindow` descriptor so
/// callers can log titles/process names next to raw handles. Returns `None`
/// when the HWND is dead or otherwise refuses to answer `GetWindowThreadProcessId`
/// — i.e. the window no longer exists.
pub fn describe_window(id: &str) -> napi::Result<Option<NativeWindow>> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;
    let hwnd = HWND(hwnd_val as *mut _);

    unsafe {
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == 0 {
            return Ok(None);
        }
        let title = window_title(hwnd);
        let (process_name, executable_path) = get_process_info(pid);
        Ok(Some(NativeWindow {
            id: id.to_string(),
            pid,
            title,
            process_name,
            executable_path,
            bundle_id: None,
        }))
    }
}

/// Extract the icon shown in the taskbar / Alt-Tab strip for a given HWND.
///
/// Why source from the window and not the exe:
///   - UWP apps (Windows Settings, Calculator, etc.) all run under
///     `ApplicationFrameHost.exe`. The host's embedded icon is a generic
///     "app frame" glyph — the real app icon is set on the HWND.
///   - Edge PWAs (Inbox, Outlook, Todoist, etc.) all run under `msedge.exe`.
///     Each PWA window carries its own icon via `WM_SETICON`.
///   - Electron apps launched from a shared `electron.exe` (dev mode, or a
///     distribution that reuses the Electron launcher) share the exe icon
///     but set per-app icons on their windows.
///
/// Source precedence, in order:
///   1. `WM_GETICON(ICON_BIG)` — high-DPI icon set by the app
///   2. `WM_GETICON(ICON_SMALL2)` — Windows' auto-scaled small icon
///   3. `WM_GETICON(ICON_SMALL)` — legacy small icon
///   4. `GetClassLongPtr(GCL_HICON / GCL_HICONSM)` — class-registered icons
///
/// Returns `None` if none of the above yield a usable HICON. The caller
/// (TypeScript side) then falls back to the exe-based icon resolver.
pub fn get_window_icon(id: &str) -> napi::Result<Option<WindowIcon>> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;
    let hwnd = HWND(hwnd_val as *mut _);

    unsafe {
        // UWP host special-case: the outer ApplicationFrameHost HWND returns a
        // generic "app frame" glyph via WM_GETICON — not what the user sees in
        // the taskbar. The real icon lives on the hosted CoreWindow (in the
        // actual UWP app's process). Try it directly and, if it doesn't expose
        // an icon either (common — UWP doesn't call WM_SETICON), return None
        // so the TS-side exe fallback runs against the now-retargeted UWP exe
        // (e.g. `SystemSettings.exe`), which the shell resolves to the correct
        // package icon.
        if is_application_frame_host(hwnd) {
            let Some(core) = find_uwp_core_window(hwnd) else {
                return Ok(None);
            };
            let Some(hicon) = find_window_icon(core) else {
                return Ok(None);
            };
            return hicon_to_bgra(hicon);
        }

        let Some(hicon) = find_window_icon(hwnd) else {
            return Ok(None);
        };
        hicon_to_bgra(hicon)
    }
}

/// Extract the icon at `icon_index` from a file on disk (.exe / .dll /
/// .ico / .lnk). Uses `ExtractIconExW`, the same API Explorer-class
/// consumers use for shortcut `IconLocation` resolution. Returns None if
/// the path doesn't expose an icon at that index — callers on the TS
/// side then fall through to their lucide fallback.
///
/// Why this exists alongside Electron's `app.getFileIcon`: the Electron
/// path routes through `SHGetFileInfo` whose per-size icon cache is
/// sparse for installer-shipped shortcuts (AdGuard, and similar
/// MSI-packaged apps). `ExtractIconExW` pulls the resource directly from
/// the file, bypassing that cache entirely.
pub fn get_file_icon(path: &str, icon_index: i32) -> napi::Result<Option<WindowIcon>> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ExtractIconExW;
    use windows::Win32::UI::WindowsAndMessaging::DestroyIcon;

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let mut large: [HICON; 1] = [HICON::default()];
        let mut small: [HICON; 1] = [HICON::default()];
        let count = ExtractIconExW(
            PCWSTR(wide.as_ptr()),
            icon_index,
            Some(large.as_mut_ptr()),
            Some(small.as_mut_ptr()),
            1,
        );

        // `0xFFFFFFFF` signals "no icons" and anything less than 1 means none
        // were extracted for our slot. Check the HICONs themselves because
        // ExtractIconExW can return a non-zero count while still leaving the
        // large slot null for files that only have small-size icons.
        let hicon = if count >= 1 && !large[0].is_invalid() {
            large[0]
        } else if !small[0].is_invalid() {
            small[0]
        } else {
            // Clean up whatever did come back (unlikely but cheap).
            if !large[0].is_invalid() {
                let _ = DestroyIcon(large[0]);
            }
            if !small[0].is_invalid() {
                let _ = DestroyIcon(small[0]);
            }
            return Ok(None);
        };

        // We own HICONs handed back by ExtractIconExW and MUST destroy them —
        // unlike `find_window_icon`'s WM_GETICON path which borrows the
        // taskbar icon from the target window.
        let result = hicon_to_bgra(hicon);
        let _ = DestroyIcon(large[0]);
        if !small[0].is_invalid() && small[0] != large[0] {
            let _ = DestroyIcon(small[0]);
        }
        result
    }
}

/// Walk icon sources in descending quality until we get a non-null HICON.
///
/// We do not own the returned HICON — `WM_GETICON` and `GetClassLongPtr`
/// both hand back the existing window/class icon. Destroying it would strip
/// the app's taskbar icon.
unsafe fn find_window_icon(hwnd: HWND) -> Option<HICON> {
    // SendMessageTimeoutW guards against hung target message pumps — 200 ms is
    // well above the typical <1 ms icon response but catches genuinely stuck
    // windows before the caller's search debounce expires.
    for &icon_type in &[ICON_BIG, ICON_SMALL2, ICON_SMALL] {
        let mut result: usize = 0;
        let _ = SendMessageTimeoutW(
            hwnd,
            WM_GETICON,
            WPARAM(icon_type as usize),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            200,
            Some(&mut result as *mut usize),
        );
        if result != 0 {
            return Some(HICON(result as *mut _));
        }
    }

    for &class_idx in &[GCL_HICON, GCL_HICONSM] {
        let h = GetClassLongPtrW(hwnd, class_idx);
        if h != 0 {
            return Some(HICON(h as *mut _));
        }
    }

    None
}

/// Render an HICON into a freshly-allocated 32bpp top-down DIB and return
/// its BGRA bytes. Relies on `DrawIconEx(..., DI_NORMAL)` to composite
/// mask-based and 32bpp-with-alpha icons into the destination surface with
/// correct per-pixel alpha. For ancient 1bpp icons whose alpha channel ends
/// up all-zero we synthesise alpha from the rendered pixels as a last resort.
unsafe fn hicon_to_bgra(hicon: HICON) -> napi::Result<Option<WindowIcon>> {
    let mut info = ICONINFO::default();
    if GetIconInfo(hicon, &mut info).is_err() {
        return Ok(None);
    }
    let color_bmp = info.hbmColor;
    let mask_bmp = info.hbmMask;

    // Icon dimensions live on the color bitmap when present. For monochrome
    // cursors (no color plane) the mask is 2× tall (AND above XOR) — halve it.
    let mut bm = BITMAP::default();
    let (width, height) = if !color_bmp.is_invalid() {
        let ok = GetObjectW(
            HGDIOBJ(color_bmp.0),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bm as *mut _ as *mut c_void),
        );
        if ok == 0 {
            cleanup_icon_bitmaps(color_bmp, mask_bmp);
            return Ok(None);
        }
        (bm.bmWidth as u32, bm.bmHeight as u32)
    } else if !mask_bmp.is_invalid() {
        let ok = GetObjectW(
            HGDIOBJ(mask_bmp.0),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bm as *mut _ as *mut c_void),
        );
        if ok == 0 {
            cleanup_icon_bitmaps(color_bmp, mask_bmp);
            return Ok(None);
        }
        (bm.bmWidth as u32, (bm.bmHeight / 2) as u32)
    } else {
        return Ok(None);
    };

    // Reject only obviously-bogus dimensions here; oversized-but-valid icons
    // are downscaled below rather than dropped.
    if width == 0 || height == 0 {
        cleanup_icon_bitmaps(color_bmp, mask_bmp);
        return Ok(None);
    }

    // Some apps expose a huge source icon. Electron forwards whatever image
    // you hand `BrowserWindow({ icon })` / `win.setIcon()` straight into the
    // HICON at its source resolution — Newbro's window icon comes back as
    // 926×922. The old code rejected anything over 512 and fell through to
    // the generic exe/Lucide fallback, even though this *is* the icon Windows
    // scales down for the taskbar. `DrawIconEx` scales the source into the
    // destination rect, so clamp to a sane tile (preserving aspect ratio) and
    // render it. This also bounds the allocation, which is what the old >512
    // guard was actually protecting against (a corrupt handle reporting
    // bogus dims now renders at most a 256×256 buffer instead of being
    // dropped).
    let (width, height) = clamp_icon_dims(width, height, 256);

    let screen_dc = GetDC(None);
    let mem_dc = CreateCompatibleDC(screen_dc);

    let mut bmi: BITMAPINFO = std::mem::zeroed();
    bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    bmi.bmiHeader.biWidth = width as i32;
    bmi.bmiHeader.biHeight = -(height as i32); // negative = top-down rows
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB.0;

    let mut bits_ptr: *mut c_void = std::ptr::null_mut();
    let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0);
    let Ok(dib) = dib else {
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        cleanup_icon_bitmaps(color_bmp, mask_bmp);
        return Ok(None);
    };
    if dib.is_invalid() || bits_ptr.is_null() {
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        cleanup_icon_bitmaps(color_bmp, mask_bmp);
        return Ok(None);
    }

    let old_obj = SelectObject(mem_dc, HGDIOBJ(dib.0));

    let _ = DrawIconEx(
        mem_dc,
        0,
        0,
        hicon,
        width as i32,
        height as i32,
        0,
        None,
        DI_NORMAL,
    );

    let byte_count = (width as usize) * (height as usize) * 4;
    let mut bgra = vec![0u8; byte_count];
    std::ptr::copy_nonoverlapping(bits_ptr as *const u8, bgra.as_mut_ptr(), byte_count);

    SelectObject(mem_dc, old_obj);
    let _ = DeleteObject(HGDIOBJ(dib.0));
    let _ = DeleteDC(mem_dc);
    ReleaseDC(None, screen_dc);
    cleanup_icon_bitmaps(color_bmp, mask_bmp);

    // Safety net for legacy 1bpp icons whose alpha ends up all-zero after
    // DrawIconEx: any pixel with non-black RGB is almost certainly meant to
    // be opaque. Modern 32bpp icons never hit this branch.
    let any_alpha = bgra.chunks(4).any(|px| px[3] != 0);
    if !any_alpha {
        for px in bgra.chunks_mut(4) {
            if px[0] != 0 || px[1] != 0 || px[2] != 0 {
                px[3] = 255;
            }
        }
    }

    Ok(Some(WindowIcon {
        width,
        height,
        bgra: bgra.into(),
    }))
}

unsafe fn cleanup_icon_bitmaps(color: HBITMAP, mask: HBITMAP) {
    if !color.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(color.0));
    }
    if !mask.is_invalid() {
        let _ = DeleteObject(HGDIOBJ(mask.0));
    }
}

/// Scale `(width, height)` down so the longer side is at most `max_dim`,
/// preserving aspect ratio. Returns the input unchanged when it already
/// fits. Used to tame oversized window icons (some Electron apps set
/// ~900px window icons) before we allocate the render buffer — the result
/// is downscaled again into a 32px UI tile, so 256 is ample headroom even
/// for 2× displays.
fn clamp_icon_dims(width: u32, height: u32, max_dim: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= max_dim {
        return (width, height);
    }
    let scale = max_dim as f64 / longest as f64;
    let w = ((width as f64 * scale).round() as u32).max(1);
    let h = ((height as f64 * scale).round() as u32).max(1);
    (w, h)
}

/// Check whether the given HWND lives on the currently-active virtual desktop.
///
/// Used to guard focus-restore on palette dismiss: if the user switched
/// desktops while the palette was open, the remembered HWND may point to a
/// window on a different desktop, and calling `SetForegroundWindow` on it
/// would yank the user back to that desktop.
///
/// Returns `true` when we can't determine desktop membership (missing VDM,
/// query error, invalid HWND) — we'd rather attempt the focus and risk a
/// desktop jump than silently drop the restore in cases that might be fine.
/// Set `DWMWA_BORDER_COLOR` on one of our own windows: a COLORREF, or
/// `DWMWA_COLOR_NONE` / `DWMWA_COLOR_DEFAULT`. Pre-22000 builds reject the
/// attribute; that is swallowed (they draw no colored border anyway).
pub fn set_window_border_color(id: &str, color: u32) -> napi::Result<()> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;
    let hwnd = HWND(hwnd_val as *mut _);
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &color as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
    Ok(())
}

pub fn is_window_on_current_desktop(id: &str) -> napi::Result<bool> {
    let hwnd_val: isize = id
        .parse()
        .map_err(|_| napi::Error::from_reason(format!("invalid window id: {id}")))?;
    let hwnd = HWND(hwnd_val as *mut _);

    let Some(vdm) = create_virtual_desktop_manager() else {
        return Ok(true);
    };

    unsafe {
        match vdm.IsWindowOnCurrentVirtualDesktop(hwnd) {
            Ok(b) => Ok(b.as_bool()),
            Err(_) => Ok(true),
        }
    }
}

/// Zero-based index of the currently active virtual desktop. Uses the
/// `winvd` wrapper around Windows 11's undocumented
/// `IVirtualDesktopManagerInternal` COM interface — same dependency the
/// keyboard-remap module uses for workspace switching. On failure (older
/// Windows 10 builds or COM hiccups) returns 0, which degrades the tray
/// icon to "desktop 1" rather than crashing the poll loop.
pub fn get_current_desktop_number() -> napi::Result<u32> {
    match winvd::get_current_desktop() {
        Ok(d) => match d.get_index() {
            Ok(idx) => Ok(idx),
            Err(_) => Ok(0),
        },
        Err(_) => Ok(0),
    }
}

const PERSONALIZE_KEY: windows::core::PCWSTR =
    windows::core::w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
const APPS_USE_LIGHT_THEME: windows::core::PCWSTR = windows::core::w!("AppsUseLightTheme");
const SYSTEM_USES_LIGHT_THEME: windows::core::PCWSTR = windows::core::w!("SystemUsesLightTheme");

struct RegistryKey(HKEY);

impl Drop for RegistryKey {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }
}

fn registry_error(action: &str, status: WIN32_ERROR) -> napi::Error {
    let source = windows::core::Error::from(status);
    napi::Error::from_reason(format!(
        "{action} failed: {source} (Windows error {})",
        status.0
    ))
}

fn open_personalize_key(
    access: windows::Win32::System::Registry::REG_SAM_FLAGS,
) -> napi::Result<RegistryKey> {
    let mut key = HKEY::default();
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, PERSONALIZE_KEY, 0, access, &mut key) };
    if status.is_err() {
        return Err(registry_error(
            "Opening HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
            status,
        ));
    }
    Ok(RegistryKey(key))
}

fn read_theme_value(key: HKEY, name: windows::core::PCWSTR) -> napi::Result<u32> {
    let mut value = 0u32;
    let mut value_type = REG_VALUE_TYPE::default();
    let mut size = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegQueryValueExW(
            key,
            name,
            None,
            Some(&mut value_type),
            Some((&mut value as *mut u32).cast::<u8>()),
            Some(&mut size),
        )
    };
    if status.is_err() {
        return Err(registry_error("Reading the Windows theme setting", status));
    }
    if value_type != REG_DWORD || size != std::mem::size_of::<u32>() as u32 {
        return Err(napi::Error::from_reason(
            "The Windows theme registry value is not a REG_DWORD",
        ));
    }
    Ok(value)
}

fn write_theme_value(key: HKEY, name: windows::core::PCWSTR, value: u32) -> napi::Result<()> {
    let bytes = value.to_le_bytes();
    let status = unsafe { RegSetValueExW(key, name, 0, REG_DWORD, Some(&bytes)) };
    if status.is_err() {
        return Err(registry_error("Writing the Windows theme setting", status));
    }
    Ok(())
}

pub fn get_system_theme() -> napi::Result<String> {
    let key = open_personalize_key(KEY_QUERY_VALUE)?;
    let uses_light_theme = read_theme_value(key.0, APPS_USE_LIGHT_THEME)?;
    Ok(if uses_light_theme == 0 {
        "dark".to_owned()
    } else {
        "light".to_owned()
    })
}

pub fn set_system_theme(theme: &str) -> napi::Result<()> {
    let uses_light_theme = match theme {
        "light" => 1,
        "dark" => 0,
        _ => {
            return Err(napi::Error::from_reason(format!(
                "Invalid system theme {theme:?}; expected \"light\" or \"dark\""
            )))
        }
    };

    let key = open_personalize_key(KEY_QUERY_VALUE | KEY_SET_VALUE)?;
    write_theme_value(key.0, APPS_USE_LIGHT_THEME, uses_light_theme)?;
    write_theme_value(key.0, SYSTEM_USES_LIGHT_THEME, uses_light_theme)?;

    let verified_apps = read_theme_value(key.0, APPS_USE_LIGHT_THEME)?;
    let verified_system = read_theme_value(key.0, SYSTEM_USES_LIGHT_THEME)?;
    if verified_apps != uses_light_theme || verified_system != uses_light_theme {
        return Err(napi::Error::from_reason(
            "Windows did not persist both application and system theme settings",
        ));
    }

    // HWND_BROADCAST applies the timeout once per top-level window, so doing
    // this synchronously could freeze Electron's main thread for many seconds
    // when another app is hung. Keep the required pointer-bearing
    // WM_SETTINGCHANGE on a worker thread (the asynchronous Win32 messaging
    // APIs reject pointer parameters for messages below WM_USER).
    if let Err(error) = std::thread::Builder::new()
        .name("runwa-theme-broadcast".to_owned())
        .spawn(|| {
            let setting = "ImmersiveColorSet\0".encode_utf16().collect::<Vec<_>>();
            let result = unsafe {
                SendMessageTimeoutW(
                    HWND_BROADCAST,
                    WM_SETTINGCHANGE,
                    WPARAM(0),
                    LPARAM(setting.as_ptr() as isize),
                    SMTO_ABORTIFHUNG,
                    500,
                    None,
                )
            };
            if result.0 == 0 {
                diag_log("Auto Dark Mode: WM_SETTINGCHANGE broadcast timed out or failed");
            }
        })
    {
        diag_log(&format!(
            "Auto Dark Mode: could not start theme notification thread: {error}"
        ));
    }

    Ok(())
}

fn parse_desktop_color(value: &str) -> Result<COLORREF, String> {
    if value.len() != 7 || !value.starts_with('#') {
        return Err(format!(
            "Invalid desktop background color {value:?}; expected #RRGGBB"
        ));
    }

    let rgb = u32::from_str_radix(&value[1..], 16)
        .map_err(|_| format!("Invalid desktop background color {value:?}; expected #RRGGBB"))?;
    let red = (rgb >> 16) & 0xff;
    let green = (rgb >> 8) & 0xff;
    let blue = rgb & 0xff;

    // COLORREF stores bytes as 0x00BBGGRR, unlike the UI's #RRGGBB.
    Ok(COLORREF(red | (green << 8) | (blue << 16)))
}

/// True when WinRust (github.com/HuhDept/WinRust) paints the desktop instead
/// of Explorer. Its window is the sure sign. At sign-in Runwa can be up before
/// that window, so WinRust's own "replace Explorer" switch counts too, unless
/// its native desktop mode leaves the desktop to Explorer.
fn winrust_paints_desktop() -> bool {
    use windows::core::w;
    use windows::Win32::UI::WindowsAndMessaging::FindWindowW;

    if unsafe { FindWindowW(w!("Progman"), w!("rs-desktop")) }.is_ok() {
        return true;
    }

    let mut key = HKEY::default();
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\rs-shell"),
            0,
            KEY_QUERY_VALUE,
            &mut key,
        )
    };
    if status.is_err() {
        return false;
    }
    let key = RegistryKey(key);
    let is_on = |name| matches!(read_theme_value(key.0, name), Ok(1));
    is_on(w!("ReplaceExplorer")) && !is_on(w!("NativeDesktop"))
}

/// An 8x8 24-bit BMP filled with one color.
fn solid_color_bmp(color: COLORREF) -> Vec<u8> {
    const SIDE: u32 = 8;
    const HEADERS: u32 = 14 + 40;
    // Rows are padded to 4 bytes; 8 pixels of 3 bytes need no padding.
    const PIXELS: u32 = SIDE * SIDE * 3;

    let mut bmp = Vec::with_capacity((HEADERS + PIXELS) as usize);
    // BITMAPFILEHEADER
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&(HEADERS + PIXELS).to_le_bytes());
    bmp.extend_from_slice(&0u32.to_le_bytes());
    bmp.extend_from_slice(&HEADERS.to_le_bytes());
    // BITMAPINFOHEADER
    bmp.extend_from_slice(&40u32.to_le_bytes());
    bmp.extend_from_slice(&SIDE.to_le_bytes());
    bmp.extend_from_slice(&SIDE.to_le_bytes());
    bmp.extend_from_slice(&1u16.to_le_bytes());
    bmp.extend_from_slice(&24u16.to_le_bytes());
    bmp.extend_from_slice(&BI_RGB.0.to_le_bytes());
    bmp.extend_from_slice(&PIXELS.to_le_bytes());
    bmp.extend_from_slice(&[0u8; 16]);
    // COLORREF is 0x00BBGGRR; a BMP pixel is stored blue, green, red.
    let [red, green, blue, _] = color.0.to_le_bytes();
    for _ in 0..SIDE * SIDE {
        bmp.extend_from_slice(&[blue, green, red]);
    }
    bmp
}

/// Show a solid color on WinRust's desktop, which knows pictures only. Each
/// color has a file of its own, because WinRust repaints when the path changes.
fn set_winrust_color(color: COLORREF) -> Result<(), String> {
    let dir = std::env::var_os("LOCALAPPDATA")
        .map(|base| std::path::PathBuf::from(base).join("Runwa"))
        .ok_or("LOCALAPPDATA is not set")?;
    let [red, green, blue, _] = color.0.to_le_bytes();
    let path = dir.join(format!("background-{red:02X}{green:02X}{blue:02X}.bmp"));
    let bmp = solid_color_bmp(color);
    if std::fs::read(&path).ok().as_ref() != Some(&bmp) {
        std::fs::create_dir_all(&dir)
            .and_then(|()| std::fs::write(&path, &bmp))
            .map_err(|error| format!("Writing {} failed: {error}", path.display()))?;
    }
    set_winrust_picture(&path.to_string_lossy())
}

/// Show a picture on WinRust's desktop. It follows the wallpaper path in the
/// registry and paints that file on every virtual desktop alike.
fn set_winrust_picture(path: &str) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{
        SendNotifyMessageW, SystemParametersInfoW, SPIF_UPDATEINIFILE, SPI_SETDESKWALLPAPER,
    };

    let mut wide = to_wide(path);
    unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            Some(wide.as_mut_ptr().cast::<c_void>()),
            SPIF_UPDATEINIFILE,
        )
        .map_err(|error| format!("Setting the desktop wallpaper failed: {error}"))?;
        // Announced without SPIF_SENDCHANGE, which would wait for every
        // window in turn. WinRust also polls, so a lost message only delays it.
        let _ = SendNotifyMessageW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(SPI_SETDESKWALLPAPER.0 as usize),
            LPARAM(0),
        );
    }
    Ok(())
}

/// Reveal a solid desktop color while preserving Windows' configured image
/// path so a future SetWallpaper call can turn picture mode back on. Where
/// WinRust paints the desktop the color goes there as a picture instead:
/// `IDesktopWallpaper` lives in Explorer's shell process, which WinRust ends.
pub fn set_desktop_background_color(value: &str) -> napi::Result<()> {
    let color = parse_desktop_color(value).map_err(napi::Error::from_reason)?;
    if winrust_paints_desktop() {
        return set_winrust_color(color).map_err(napi::Error::from_reason);
    }
    ensure_com_init();

    let wallpaper = unsafe {
        CoCreateInstance::<_, IDesktopWallpaper>(&DesktopWallpaper, None, CLSCTX_LOCAL_SERVER)
    }
    .map_err(|error| {
        napi::Error::from_reason(format!(
            "Creating the Windows desktop wallpaper service failed: {error}"
        ))
    })?;

    unsafe {
        // Set the color before hiding the image to avoid flashing the previous
        // color between the two COM calls.
        wallpaper.SetBackgroundColor(color).map_err(|error| {
            napi::Error::from_reason(format!(
                "Setting the Windows desktop background color failed: {error}"
            ))
        })?;
        wallpaper.Enable(BOOL(0)).map_err(|error| {
            napi::Error::from_reason(format!(
                "Showing the Windows desktop background color failed: {error}"
            ))
        })?;

        let verified = wallpaper.GetBackgroundColor().map_err(|error| {
            napi::Error::from_reason(format!(
                "Verifying the Windows desktop background color failed: {error}"
            ))
        })?;
        if verified.0 != color.0 {
            return Err(napi::Error::from_reason(
                "Windows did not persist the requested desktop background color",
            ));
        }
    }

    Ok(())
}

/// Show a picture as the wallpaper of every virtual desktop. Windows 11 keeps
/// one wallpaper per virtual desktop and `IDesktopWallpaper` changes only the
/// current one, so the others are set one by one.
pub fn set_desktop_background_picture(path: &str) -> napi::Result<()> {
    if !std::path::Path::new(path).is_file() {
        return Err(napi::Error::from_reason(format!(
            "The desktop picture {path} does not exist"
        )));
    }
    if winrust_paints_desktop() {
        return set_winrust_picture(path).map_err(napi::Error::from_reason);
    }
    ensure_com_init();

    let wide = to_wide(path);
    let show = || -> windows::core::Result<()> {
        unsafe {
            let wallpaper: IDesktopWallpaper =
                CoCreateInstance(&DesktopWallpaper, None, CLSCTX_LOCAL_SERVER)?;
            wallpaper.SetPosition(DWPOS_FILL)?;
            wallpaper.SetWallpaper(PCWSTR::null(), PCWSTR(wide.as_ptr()))?;
            // The picture stays hidden if a solid color was shown before.
            wallpaper.Enable(TRUE)
        }
    };
    show().map_err(|error| {
        napi::Error::from_reason(format!("Setting the desktop picture failed: {error}"))
    })?;

    let desktops = winvd::get_desktops().map_err(|error| {
        napi::Error::from_reason(format!("Listing the virtual desktops failed: {error:?}"))
    })?;
    let failed: Vec<String> = desktops
        .iter()
        .filter_map(|desktop| desktop.set_wallpaper(path).err())
        .map(|error| format!("{error:?}"))
        .collect();
    if let Some(first) = failed.first() {
        return Err(napi::Error::from_reason(format!(
            "The picture was not set on {} of {} virtual desktops: {first}",
            failed.len(),
            desktops.len()
        )));
    }
    Ok(())
}

// ─── Launching at the right elevation ──────────────────────────────────────
//
// A child process inherits the launcher's token, so everything runwa starts
// while it is elevated runs as administrator too. That is wrong for an app
// launcher: elevation is something runwa needs for its own hooks (remapping
// and desktop moves have to out-rank an elevated foreground window), not
// something the apps it starts asked for. The damage is real — a Chromium
// app's profile ends up half-written by a high-integrity process, single
// instance handoff stops working across the integrity boundary because UIPI
// drops the medium-IL window message, and screen capture misbehaves.
//
// So the launcher drops back down: it borrows a primary token from the
// desktop shell (Explorer runs as the plain interactive user) and creates the
// process with that. `launch_elevated` is the deliberate opposite, for the
// per-app "run as administrator" opt-in.

/// RAII wrapper for a kernel handle. Same shape as `RegistryKey` above — the
/// token dance below opens three handles across fallible steps, and a guard
/// is the only way to close them on every early return.
struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

fn to_wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// True when this process holds an elevated (administrator) token. Note this
/// is about the *token*, not group membership: an admin user's ordinary
/// filtered token reports false, which is exactly the distinction the
/// launcher cares about.
pub fn is_process_elevated() -> bool {
    unsafe {
        let mut raw = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw).is_err() {
            return false;
        }
        let token = OwnedHandle(raw);
        let mut elevation = TOKEN_ELEVATION::default();
        let mut returned = 0u32;
        let ok = GetTokenInformation(
            token.0,
            TokenElevation,
            Some(&mut elevation as *mut TOKEN_ELEVATION as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        )
        .is_ok();
        ok && elevation.TokenIsElevated != 0
    }
}

/// A primary token copied from the process that owns the desktop shell
/// window — i.e. the Explorer the user logged into, which runs with their
/// ordinary filtered token. `CreateProcessWithTokenW` needs
/// SE_IMPERSONATE_NAME, which we have precisely because we are elevated.
fn shell_user_token() -> napi::Result<OwnedHandle> {
    unsafe {
        let shell_hwnd = GetShellWindow();
        if shell_hwnd.is_invalid() {
            return Err(napi::Error::from_reason(
                "No desktop shell window: can't borrow the interactive user's token",
            ));
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(shell_hwnd, Some(&mut pid));
        if pid == 0 {
            return Err(napi::Error::from_reason(
                "The desktop shell window reported no owning process",
            ));
        }

        let process = OwnedHandle(
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).map_err(|error| {
                napi::Error::from_reason(format!("Opening the desktop shell process failed: {error}"))
            })?,
        );

        let mut raw = HANDLE::default();
        OpenProcessToken(process.0, TOKEN_DUPLICATE | TOKEN_QUERY, &mut raw).map_err(|error| {
            napi::Error::from_reason(format!("Opening the desktop shell's token failed: {error}"))
        })?;
        let shell_token = OwnedHandle(raw);

        let mut primary = HANDLE::default();
        DuplicateTokenEx(
            shell_token.0,
            TOKEN_ASSIGN_PRIMARY
                | TOKEN_DUPLICATE
                | TOKEN_QUERY
                | TOKEN_ADJUST_DEFAULT
                | TOKEN_ADJUST_SESSIONID,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut primary,
        )
        .map_err(|error| {
            napi::Error::from_reason(format!(
                "Duplicating the desktop shell's token failed: {error}"
            ))
        })?;

        Ok(OwnedHandle(primary))
    }
}

/// Our own environment, minus `__COMPAT_LAYER`. Windows sets that variable on
/// a process launched through an AppCompat layer and children inherit it — so
/// a runwa carrying `RunAsAdmin` there would hand its own elevation request
/// straight to the app we just went to the trouble of de-elevating. Sorted
/// case-insensitively, as an environment block is expected to be.
fn environment_block() -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;

    let mut entries: Vec<(std::ffi::OsString, std::ffi::OsString)> = std::env::vars_os()
        .filter(|(name, _)| !name.to_string_lossy().eq_ignore_ascii_case("__COMPAT_LAYER"))
        .collect();
    entries.sort_by_key(|(name, _)| name.to_string_lossy().to_lowercase());

    let mut block: Vec<u16> = Vec::new();
    for (name, value) in entries {
        block.extend(name.encode_wide());
        block.push(u16::from(b'='));
        block.extend(value.encode_wide());
        block.push(0);
    }
    // Two terminators: one for the last entry, one for the block itself. An
    // empty environment still needs the pair, hence the unconditional push.
    block.push(0);
    block
}

/// `"<exe>" <args>` — `lpCommandLine` has to carry argv[0] itself, and the
/// arguments arrive verbatim from the shortcut that named them, so they are
/// passed through unquoted.
fn command_line(exe: &str, args: Option<&str>) -> Vec<u16> {
    let mut line = String::with_capacity(exe.len() + 8);
    line.push('"');
    line.push_str(exe);
    line.push('"');
    if let Some(args) = args.map(str::trim).filter(|a| !a.is_empty()) {
        line.push(' ');
        line.push_str(args);
    }
    to_wide(&line)
}

/// Start `exe` as the interactive user, dropping our elevation. Returns the
/// new process id. The handles we get back are closed immediately: the child
/// is detached by design, exactly like the `shell.openPath` path it replaces.
pub fn launch_as_shell_user(
    exe: &str,
    args: Option<&str>,
    cwd: Option<&str>,
) -> napi::Result<u32> {
    let token = shell_user_token()?;
    let application = to_wide(exe);
    let mut command = command_line(exe, args);
    let directory = cwd.map(to_wide);
    let mut environment = environment_block();

    let startup = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut process = PROCESS_INFORMATION::default();

    unsafe {
        CreateProcessWithTokenW(
            token.0,
            CREATE_PROCESS_LOGON_FLAGS(0),
            PCWSTR(application.as_ptr()),
            PWSTR(command.as_mut_ptr()),
            CREATE_UNICODE_ENVIRONMENT,
            Some(environment.as_mut_ptr() as *const c_void),
            directory
                .as_ref()
                .map_or(PCWSTR::null(), |dir| PCWSTR(dir.as_ptr())),
            &startup,
            &mut process,
        )
        .map_err(|error| {
            napi::Error::from_reason(format!("Launching {exe} as the current user failed: {error}"))
        })?;

        let _ = CloseHandle(process.hThread);
        let _ = CloseHandle(process.hProcess);
    }

    Ok(process.dwProcessId)
}

/// Start `path` through the shell's `runas` verb — the same thing the
/// Explorer context menu's "Run as administrator" does. Raises a UAC prompt
/// when we are not already elevated, and silently inherits our own elevated
/// token when we are.
pub fn launch_elevated(path: &str, args: Option<&str>, cwd: Option<&str>) -> napi::Result<()> {
    let verb = to_wide("runas");
    let file = to_wide(path);
    let parameters = args.map(str::trim).filter(|a| !a.is_empty()).map(to_wide);
    let directory = cwd.map(to_wide);

    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        // NOASYNC keeps the shell call on this thread rather than handing it
        // to a worker that may outlive it; NO_UI suppresses the shell's own
        // error box so the failure comes back to us as a value instead.
        fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: parameters
            .as_ref()
            .map_or(PCWSTR::null(), |p| PCWSTR(p.as_ptr())),
        lpDirectory: directory
            .as_ref()
            .map_or(PCWSTR::null(), |d| PCWSTR(d.as_ptr())),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };

    unsafe { ShellExecuteExW(&mut info) }.map_err(|error| {
        napi::Error::from_reason(format!("Launching {path} as administrator failed: {error}"))
    })
}

#[cfg(test)]
mod desktop_color_tests {
    use super::{parse_desktop_color, solid_color_bmp};

    #[test]
    fn solid_bmp_has_the_declared_size_and_bgr_pixels() {
        let bmp = solid_color_bmp(parse_desktop_color("#123456").unwrap());
        assert_eq!(&bmp[..2], b"BM");
        assert_eq!(bmp.len(), 246);
        assert_eq!(bmp[2..6], 246u32.to_le_bytes());
        assert_eq!(bmp[10..14], 54u32.to_le_bytes());
        assert!(bmp[54..].chunks(3).all(|pixel| pixel == [0x56, 0x34, 0x12]));
    }

    /// Changes the real desktop, so it runs only by hand:
    /// `RUNWA_TEST_COLOR=#000000 cargo test live_desktop_color -- --ignored`
    #[test]
    #[ignore]
    fn live_desktop_color() {
        let color = std::env::var("RUNWA_TEST_COLOR").expect("RUNWA_TEST_COLOR");
        super::set_desktop_background_color(&color).unwrap();
    }

    /// The same for a picture: `RUNWA_TEST_PICTURE=<file>`.
    #[test]
    #[ignore]
    fn live_desktop_picture() {
        let path = std::env::var("RUNWA_TEST_PICTURE").expect("RUNWA_TEST_PICTURE");
        super::set_desktop_background_picture(&path).unwrap();
    }

    #[test]
    fn a_missing_picture_is_an_error() {
        assert!(super::set_desktop_background_picture(r"C:\no such picture.png").is_err());
    }

    #[test]
    fn converts_rgb_hex_to_windows_colorref_order() {
        assert_eq!(parse_desktop_color("#123456").unwrap().0, 0x0056_3412);
        assert_eq!(parse_desktop_color("#FF0000").unwrap().0, 0x0000_00ff);
        assert_eq!(parse_desktop_color("#00FF00").unwrap().0, 0x0000_ff00);
        assert_eq!(parse_desktop_color("#0000FF").unwrap().0, 0x00ff_0000);
    }

    #[test]
    fn rejects_non_six_digit_hex_colors() {
        for value in ["FFFFFF", "#FFF", "#GG0000", "#00000000", ""] {
            assert!(parse_desktop_color(value).is_err(), "{value:?}");
        }
    }
}

/// Physical modifier state via `GetAsyncKeyState` (high bit = down). The
/// generic VK_SHIFT / VK_CONTROL / VK_MENU cover both sides; Win has none.
pub fn physical_modifiers() -> PhysicalModifiers {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    };
    let down = |vk: VIRTUAL_KEY| unsafe { (GetAsyncKeyState(vk.0 as i32) as u16 & 0x8000) != 0 };
    PhysicalModifiers {
        shift: down(VK_SHIFT),
        ctrl: down(VK_CONTROL),
        alt: down(VK_MENU),
        meta: down(VK_LWIN) || down(VK_RWIN),
    }
}
