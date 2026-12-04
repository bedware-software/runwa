"""Free3 remote: print the keys the remote sends when its buttons are pressed, with timing. Windows only.

Listens to raw keyboard input and looks only at events of the remote itself (USB 4C4A:4155, Bluetooth
5242:0001 or 05AC:022C), told apart by the device each event comes from. What other keyboards type is not read. Nothing is
blocked or changed: the keys still reach the focused window. While a window of an elevated program has the
focus, Windows may not deliver the events to this (non-elevated) listener.

Over the USB cable the remote does not run its settings: firmware V0.14 sends Ctrl+C, Ctrl+V and Ctrl+X for
buttons 1, 2 and 3 there ("PC mode"). Settings are what it sends over Bluetooth.

usage: keyprobe.py [seconds=120] [--expect f13,f14,...]
       --expect: stop 3 s after every listed key was seen; the exit code is 1 when some never came
"""
import ctypes, ctypes.wintypes as wt, re, sys, time

# USB; Bluetooth as a PC keyboard (5242:0001); Bluetooth with the Apple-style identity (05AC:022C)
REMOTE = re.compile(r'VID_4C4A&PID_4155|VID&[0-9A-F]{2}5242_PID&0001|VID&[0-9A-F]{2}05AC_PID&022C', re.I)
user32 = ctypes.WinDLL('user32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
LRESULT = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
WM_INPUT, WM_TIMER, RID_INPUT, RIDI_DEVICENAME, RIDEV_INPUTSINK, RIM_TYPEKEYBOARD = 0xFF, 0x113, 0x10000003, 0x20000007, 0x100, 1


class WNDCLASS(ctypes.Structure):
    _fields_ = [('style', wt.UINT), ('lpfnWndProc', WNDPROC), ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int),
                ('hInstance', wt.HINSTANCE), ('hIcon', wt.HANDLE), ('hCursor', wt.HANDLE), ('hbrBackground', wt.HANDLE),
                ('lpszMenuName', wt.LPCWSTR), ('lpszClassName', wt.LPCWSTR)]


class RAWINPUTDEVICE(ctypes.Structure):
    _fields_ = [('usUsagePage', wt.USHORT), ('usUsage', wt.USHORT), ('dwFlags', wt.DWORD), ('hwndTarget', wt.HWND)]


class RAWINPUTDEVICELIST(ctypes.Structure):
    _fields_ = [('hDevice', wt.HANDLE), ('dwType', wt.DWORD)]


class RAWINPUTHEADER(ctypes.Structure):
    _fields_ = [('dwType', wt.DWORD), ('dwSize', wt.DWORD), ('hDevice', wt.HANDLE), ('wParam', wt.WPARAM)]


class RAWKEYBOARD(ctypes.Structure):
    _fields_ = [('MakeCode', wt.USHORT), ('Flags', wt.USHORT), ('Reserved', wt.USHORT), ('VKey', wt.USHORT),
                ('Message', wt.UINT), ('ExtraInformation', wt.ULONG)]


class RAWINPUT(ctypes.Structure):
    _fields_ = [('header', RAWINPUTHEADER), ('keyboard', RAWKEYBOARD)]


user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.DefWindowProcW.restype = LRESULT
user32.CreateWindowExW.argtypes = [wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD] + [ctypes.c_int] * 4 + [wt.HWND, wt.HANDLE, wt.HINSTANCE, wt.LPVOID]
user32.CreateWindowExW.restype = wt.HWND
user32.GetRawInputData.argtypes = [wt.HANDLE, wt.UINT, ctypes.c_void_p, ctypes.POINTER(wt.UINT), wt.UINT]
user32.GetRawInputDeviceInfoW.argtypes = [wt.HANDLE, wt.UINT, ctypes.c_void_p, ctypes.POINTER(wt.UINT)]
user32.GetRawInputDeviceList.argtypes = [ctypes.c_void_p, ctypes.POINTER(wt.UINT), wt.UINT]
user32.SetTimer.argtypes = [wt.HWND, ctypes.c_size_t, wt.UINT, ctypes.c_void_p]
kernel32.GetModuleHandleW.restype = wt.HINSTANCE

NAMES = {0xA0: 'LShift', 0xA1: 'RShift', 0xA2: 'LCtrl', 0xA3: 'RCtrl', 0xA4: 'LAlt', 0xA5: 'RAlt', 0x5B: 'LWin', 0x5C: 'RWin',
         0x10: 'Shift', 0x11: 'Ctrl', 0x12: 'Alt', 0x1B: 'Esc', 0x0D: 'Enter', 0x20: 'Space', 0x24: 'Home'}
NAMES.update({0x6F + i: f'F{i}' for i in range(1, 25)})
names = {}   # device handle -> device path, '' when it is not the remote


def device_name(h):
    if h not in names:
        n = wt.UINT(0)
        user32.GetRawInputDeviceInfoW(h, RIDI_DEVICENAME, None, ctypes.byref(n))
        buf = ctypes.create_unicode_buffer(n.value + 1)
        user32.GetRawInputDeviceInfoW(h, RIDI_DEVICENAME, buf, ctypes.byref(n))
        names[h] = buf.value if REMOTE.search(buf.value) else ''
    return names[h]


def remotes_present():
    n = wt.UINT(0)
    user32.GetRawInputDeviceList(None, ctypes.byref(n), ctypes.sizeof(RAWINPUTDEVICELIST))
    lst = (RAWINPUTDEVICELIST * n.value)()
    got = user32.GetRawInputDeviceList(lst, ctypes.byref(n), ctypes.sizeof(RAWINPUTDEVICELIST))
    found = [device_name(d.hDevice) for d in lst[:max(got, 0)] if d.dwType == RIM_TYPEKEYBOARD]
    return ['usb' if 'VID_4C4A' in f.upper() else 'bluetooth ' + ('05AC:022C' if '05AC' in f.upper() else '5242:0001') for f in found if f]


def main(argv):
    expect = []
    if '--expect' in argv:
        i = argv.index('--expect'); expect = [k.upper() for k in argv[i + 1].split(',')]; del argv[i:i + 2]
    seconds = float(argv[0]) if argv else 120.0
    t0 = time.perf_counter()
    seen, state = {}, {'done_at': None}

    def proc(hwnd, msg, wparam, lparam):
        now = time.perf_counter() - t0
        if msg == WM_INPUT:
            raw = RAWINPUT(); size = wt.UINT(ctypes.sizeof(raw))
            got = user32.GetRawInputData(lparam, RID_INPUT, ctypes.byref(raw), ctypes.byref(size), ctypes.sizeof(RAWINPUTHEADER))
            k = raw.keyboard
            if got != 0xFFFFFFFF and raw.header.dwType == RIM_TYPEKEYBOARD and k.VKey != 0xFF and raw.header.hDevice \
                    and device_name(raw.header.hDevice):
                name = NAMES.get(k.VKey, chr(k.VKey) if 0x30 <= k.VKey <= 0x5A else f'vk{k.VKey:#04x}')
                up = k.Flags & 1
                if not up:
                    seen[name] = seen.get(name, 0) + 1
                via = 'usb' if 'VID_4C4A' in device_name(raw.header.hDevice).upper() else 'bt '
                print(f'{now:8.3f}  {via}  {"up  " if up else "down"}  {name}', flush=True)
                if expect and state['done_at'] is None and all(e in seen for e in expect):
                    state['done_at'] = now + 3
        elif msg == WM_TIMER and (now > seconds or (state['done_at'] and now > state['done_at'])):
            user32.PostQuitMessage(0)
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    wndproc = WNDPROC(proc)
    hinst = kernel32.GetModuleHandleW(None)
    cls = WNDCLASS(lpfnWndProc=wndproc, hInstance=hinst, lpszClassName='Free3KeyProbe')
    if not user32.RegisterClassW(ctypes.byref(cls)):
        raise OSError(f'RegisterClass: {ctypes.get_last_error()}')
    hwnd = user32.CreateWindowExW(0, 'Free3KeyProbe', 'Free3KeyProbe', 0, 0, 0, 0, 0, wt.HWND(-3), None, hinst, None)  # message-only
    if not hwnd:
        raise OSError(f'CreateWindow: {ctypes.get_last_error()}')
    rid = RAWINPUTDEVICE(1, 6, RIDEV_INPUTSINK, hwnd)   # generic desktop / keyboard, also while not in focus
    if not user32.RegisterRawInputDevices(ctypes.byref(rid), 1, ctypes.sizeof(rid)):
        raise OSError(f'RegisterRawInputDevices: {ctypes.get_last_error()}')
    print(f'remote keyboards present: {", ".join(remotes_present()) or "none"}; listening for {seconds:.0f} s', flush=True)
    user32.SetTimer(hwnd, 1, 200, None)
    msg = wt.MSG()
    while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        user32.DispatchMessageW(ctypes.byref(msg))
    print('key presses seen: ' + (', '.join(f'{k} x{v}' for k, v in sorted(seen.items())) or 'none'), flush=True)
    missing = [e for e in expect if e not in seen]
    if missing:
        print('never came: ' + ', '.join(missing), flush=True)
    return 1 if missing else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
