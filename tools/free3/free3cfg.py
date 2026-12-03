"""Free3 remote (HanLinYue Free3, JieLi AC636N): button setup over its USB serial port (CDC).

Protocol: docs/free3-remote.md. Works on Windows (no extra packages) and macOS/Linux (pip install pyserial).
Settings are stored at once but take effect only after the USB cable is unplugged and plugged back in.

usage:
  free3cfg.py PORT get model|firmware|mac|battery
  free3cfg.py PORT combo <button 1-3> <click|doubleclick|longpress> <keys> [--wait 30]
        keys: '+'-joined, e.g. ctrl+alt+shift+f9, f9, cmd+space   (names: see KEYS below)
  free3cfg.py PORT preset <name>        e.g. keyboard_lr, keyboard_ud (built-in layouts)
  free3cfg.py PORT raw '<json>'
  --switch R|M|P   slider position the setting is for (default P)
  --dry            print the frames only
PORT: COM7 on Windows, /dev/cu.usbmodem* on macOS.
"""
import json, sys, time

# name -> (Windows virtual-key code the firmware expects in "c", key name for "k")
KEYS = {'ctrl': (0xA2, 'Control'), 'shift': (0xA0, 'Shift'), 'alt': (0xA4, 'Alt'), 'win': (0x5B, 'Meta'),
        'cmd': (0x5B, 'Meta'), 'rctrl': (0xA3, 'Control'), 'rshift': (0xA1, 'Shift'), 'ralt': (0xA5, 'Alt')}
for i in range(1, 13):
    KEYS[f'f{i}'] = (0x6F + i, f'F{i}')
for ch in 'abcdefghijklmnopqrstuvwxyz':
    KEYS[ch] = (ord(ch.upper()), ch)
for d in '0123456789':
    KEYS[d] = (ord(d), d)
KEYS.update({'pause': (0x13, 'Pause'), 'scrolllock': (0x91, 'ScrollLock'), 'esc': (0x1B, 'Escape'),
             'insert': (0x2D, 'Insert'), 'delete': (0x2E, 'Delete'), 'home': (0x24, 'Home'), 'end': (0x23, 'End'),
             'pageup': (0x21, 'PageUp'), 'pagedown': (0x22, 'PageDown'), 'left': (0x25, 'ArrowLeft'),
             'up': (0x26, 'ArrowUp'), 'right': (0x27, 'ArrowRight'), 'down': (0x28, 'ArrowDown'),
             'space': (0x20, ' '), 'enter': (0x0D, 'Enter'), 'tab': (0x09, 'Tab'), 'backspace': (0x08, 'Backspace')})
# F13-F24 are NOT possible without a firmware patch: the firmware's VK->HID table maps them to 0.


class WinPort:
    def __init__(self, name):
        import ctypes, ctypes.wintypes as wt
        self.ct, self.wt = ctypes, wt
        self.k = k = ctypes.WinDLL('kernel32', use_last_error=True)
        k.CreateFileW.restype = wt.HANDLE
        self.h = k.CreateFileW('\\\\.\\' + name, 0xC0000000, 0, None, 3, 0, None)
        if self.h in (None, wt.HANDLE(-1).value):
            raise OSError(f'open {name}: winerror {ctypes.get_last_error()}')

        class CT(ctypes.Structure):
            _fields_ = [(n, wt.DWORD) for n in ('a', 'b', 'c', 'd', 'e')]
        dcb = (ctypes.c_byte * 28)()
        ctypes.cast(dcb, ctypes.POINTER(wt.DWORD))[0] = 28
        k.GetCommState(self.h, dcb)
        k.BuildCommDCBW('baud=460800 parity=N data=8 stop=1 dtr=on rts=on', dcb)
        k.SetCommState(self.h, dcb)
        k.SetCommTimeouts(self.h, ctypes.byref(CT(60, 0, 300, 0, 1000)))
        k.EscapeCommFunction(self.h, 5)  # SETDTR
        k.PurgeComm(self.h, 0x0F)

    def write(self, data):
        n = self.wt.DWORD()
        if not self.k.WriteFile(self.h, data, len(data), self.ct.byref(n), None) or n.value != len(data):
            raise OSError('write failed')

    def read_all(self, total_s=1.5):
        out = b''; end = time.time() + total_s
        buf = self.ct.create_string_buffer(512); n = self.wt.DWORD()
        while time.time() < end:
            if self.k.ReadFile(self.h, buf, 512, self.ct.byref(n), None) and n.value:
                out += buf.raw[:n.value]; end = time.time() + 0.4
        return out

    def close(self):
        self.k.CloseHandle(self.h)


class SerialPort:
    def __init__(self, name):
        import serial  # pip install pyserial
        self.s = serial.Serial(name, 460800, timeout=0.3)

    def write(self, data):
        self.s.write(data); self.s.flush()

    def read_all(self, total_s=1.5):
        out = b''; end = time.time() + total_s
        while time.time() < end:
            chunk = self.s.read(512)
            if chunk:
                out += chunk; end = time.time() + 0.4
        return out

    def close(self):
        self.s.close()


def frames(msg: bytes, seq=1, chunk=55):
    """<=64 bytes: one raw packet. Longer: 55-byte chunks, each prefixed S{seq}[i/n]."""
    if len(msg) <= 64:
        return [msg]
    parts = [msg[i:i + chunk] for i in range(0, len(msg), chunk)]
    return [f'S{seq}[{i + 1}/{len(parts)}]'.encode() + p for i, p in enumerate(parts)]


def combo(button, gesture, keys, switch, wait_ms):
    names = [k for k in keys.lower().split('+') if k]
    steps = [{'t': 'down', 'k': KEYS[k][1], 'c': KEYS[k][0]} for k in names]
    steps.append({'t': 'wait', 'ms': wait_ms})
    steps += [{'t': 'up', 'k': KEYS[k][1], 'c': KEYS[k][0]} for k in reversed(names)]
    return {'o': 'set', 's': switch, 'k': int(button), 'm': 'keyboard', 'e': gesture, 'v': steps, 'r': 1}


def main(argv):
    dry = '--dry' in argv; argv = [a for a in argv if a != '--dry']
    opts = {'--switch': 'P', '--wait': '30'}
    for o in list(opts):
        if o in argv:
            i = argv.index(o); opts[o] = argv[i + 1]; del argv[i:i + 2]
    if len(argv) < 2:
        raise SystemExit(__doc__)
    port, cmd, args = argv[0], argv[1], argv[2:]
    switch = opts['--switch'].upper()
    if cmd == 'get':
        msg = {'o': 'get', 't': args[0]}
    elif cmd == 'combo':
        assert args[1] in ('click', 'doubleclick', 'longpress'), 'gesture: click|doubleclick|longpress'
        msg = combo(args[0], args[1], args[2], switch, int(opts['--wait']))
    elif cmd == 'preset':
        msg = {'o': 'set', 's': switch, 'm': 'preset', 'v': args[0]}
    elif cmd == 'raw':
        msg = json.loads(args[0])
    else:
        raise SystemExit(__doc__)
    raw = json.dumps(msg, separators=(',', ':')).encode()
    assert b'JUMPBOOT' not in raw  # these raw bytes reboot the chip into its bootloader
    fr = frames(raw)
    print(f'json {len(raw)} bytes, {len(fr)} packet(s)')
    for f in fr:
        print('  >', f.decode())
    if dry:
        return
    p = WinPort(port) if sys.platform == 'win32' else SerialPort(port)
    try:
        for f in fr:
            p.write(f); time.sleep(0.05)
        resp = p.read_all()
        print('  <', resp.decode('utf-8', 'replace') if resp else '(no reply; set commands are not acknowledged)')
    finally:
        p.close()
    if msg.get('o') == 'set':
        print('Unplug and replug the USB cable to apply.')


if __name__ == '__main__':
    main(sys.argv[1:])
