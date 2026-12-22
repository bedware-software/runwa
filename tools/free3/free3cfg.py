"""Free3 remote (HanLinYue Free3, JieLi AC636N): button setup over its USB serial port (CDC).

Protocol: docs/free3-remote.md. Works on Windows (no extra packages) and macOS/Linux (pip install pyserial).
Settings are stored at once but take effect only after the USB cable is unplugged and plugged back in.

usage:
  free3cfg.py PORT get model|firmware|mac|battery
  free3cfg.py PORT combo <button 1-3> <gesture> <keys> [--wait 30]
        gesture: click | double | long on firmware V0.14; doubleclick | longpress on V0.15
        keys: '+'-joined, e.g. ctrl+alt+shift+f9, f9, cmd+space   (names: see KEYS below)
  free3cfg.py PORT set <button>:<gesture>:<keys> [<button>:<gesture>:<keys> ...]
        several settings over one open port, e.g.  set 1:click:f13 1:long:f14 3:double:ctrl+f15
        Every run first asks for the firmware version until the remote answers: see sync().
  free3cfg.py PORT preset <name>        e.g. keyboard_lr, keyboard_ud (built-in layouts)
  free3cfg.py PORT raw '<json>'
  --switch R|M|P   slider position the setting is for (default P)
  --dry            print the frames only
PORT: COM7 on Windows, /dev/cu.usbmodem* on macOS.
"""
import json, sys, time

# name -> (Windows virtual-key code the firmware expects in "c", key name for "k")
KEYS = {'ctrl': (0xA2, 'ControlLeft'), 'shift': (0xA0, 'ShiftLeft'), 'alt': (0xA4, 'AltLeft'), 'win': (0x5B, 'MetaLeft'),
        'cmd': (0x5B, 'MetaLeft'), 'rctrl': (0xA3, 'ControlRight'), 'rshift': (0xA1, 'ShiftRight'), 'ralt': (0xA5, 'AltRight')}
for i in range(1, 25):  # F13-F24 are sent only by the patched firmware (tools/free3/fw); stock maps them to nothing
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
# Gesture names: firmware V0.14 compares click / double / long; V0.15 (per the official app) uses
# click / doubleclick / longpress. Pass the one your firmware knows.
GESTURES = ('click', 'double', 'long', 'doubleclick', 'longpress')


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

    def read_all(self, total_s=1.5, stop=None):
        out = b''; end = time.time() + total_s
        buf = self.ct.create_string_buffer(512); n = self.wt.DWORD()
        while time.time() < end and not (stop and stop in out):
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

    def read_all(self, total_s=1.5, stop=None):
        out = b''; end = time.time() + total_s
        while time.time() < end and not (stop and stop in out):
            chunk = self.s.read(512)
            if chunk:
                out += chunk; end = time.time() + 0.4
        return out

    def close(self):
        self.s.close()


def next_seq():
    """Digit for the S{seq}[i/n] packet prefix. Firmware V0.14 reads only i and n (the digit must be there and be
    one character); other versions may compare it with the previous message, so it cycles 1..9 across runs."""
    import os, tempfile
    path = os.path.join(tempfile.gettempdir(), 'free3cfg.seq')
    try:
        last = int(open(path).read().strip())
    except (OSError, ValueError):
        last = 0
    seq = last % 9 + 1
    open(path, 'w').write(str(seq))
    return seq


def frames(msg: bytes, seq=1, chunk=55):
    """<=64 bytes: one raw packet. Longer: 55-byte chunks, each prefixed S{seq}[i/n]."""
    if len(msg) <= 64:
        return [msg]
    parts = [msg[i:i + chunk] for i in range(0, len(msg), chunk)]
    return [f'S{seq}[{i + 1}/{len(parts)}]'.encode() + p for i, p in enumerate(parts)]


def sync(p, tries=5):
    """Make the port usable after it was opened; returns the firmware version.

    When a port is opened again, the first packet to the remote and its first answer can both be lost (seen on
    Windows: the first query gets no answer, the second is handled but its answer is lost, the third works; this
    fits a host that restarts the USB data toggles on open while the remote keeps its own). A setting sent as the
    first thing after a reopen then loses its first packet. So ask for the firmware version, which changes
    nothing, until an answer comes."""
    for _ in range(tries):
        p.write(b'{"o":"get","t":"firmware"}')
        r = p.read_all(0.6, stop=b'}')
        if b'getresult' in r:
            return json.loads(r[r.index(b'{'):r.rindex(b'}') + 1]).get('v')
    raise SystemExit('the remote does not answer on this port (is it the Free3 serial port? replug the cable)')


def combo(button, gesture, keys, switch, wait_ms):
    # The firmware puts element i of "v" into macro step i/2 and wants pairs
    # "action, wait": two actions in a row overwrite each other and a step
    # without a wait ends the macro. So a wait follows every press and release
    # (the last one ends the macro anyway). The first step must have a name "k":
    # without it the remote reads a null pointer when it switches on and does
    # not start (#225). Same as Runwa's free3Steps.
    names = [k for k in keys.lower().split('+') if k]
    steps = []
    for i, k in enumerate(names):
        steps += [{'t': 'down', 'c': KEYS[k][0]}, {'t': 'wait', 'ms': wait_ms if i == len(names) - 1 else 10}]
    for k in reversed(names):
        steps += [{'t': 'up', 'c': KEYS[k][0]}, {'t': 'wait', 'ms': 10}]
    steps.pop()
    steps[0] = {'t': 'down', 'k': 'x', 'c': steps[0]['c']}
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
        msgs = [{'o': 'get', 't': args[0]}]
    elif cmd == 'combo':
        assert args[1] in GESTURES, 'gesture: ' + '|'.join(GESTURES)
        msgs = [combo(args[0], args[1], args[2], switch, int(opts['--wait']))]
    elif cmd == 'set':
        msgs = []
        for item in args:
            button, gesture, keys = item.split(':', 2)
            assert button in ('1', '2', '3'), f'{item}: button 1-3'
            assert gesture in GESTURES, f'{item}: gesture ' + '|'.join(GESTURES)
            msgs.append(combo(button, gesture, keys, switch, int(opts['--wait'])))
        assert msgs, 'set: at least one <button>:<gesture>:<keys>'
    elif cmd == 'preset':
        msgs = [{'o': 'set', 's': switch, 'm': 'preset', 'v': args[0]}]
    elif cmd == 'raw':
        msgs = [json.loads(args[0])]
    else:
        raise SystemExit(__doc__)
    batch = []
    for msg in msgs:
        raw = json.dumps(msg, separators=(',', ':')).encode()
        assert b'JUMPBOOT' not in raw  # these raw bytes reboot the chip into its bootloader
        assert len(raw) <= 1000, f'setting is {len(raw)} bytes; the remote takes at most 1000'
        fr = frames(raw, next_seq() if not dry and len(raw) > 64 else 1)
        print(f'json {len(raw)} bytes, {len(fr)} packet(s)')
        for f in fr:
            print('  >', f.decode())
        batch.append(fr)
    if dry:
        return
    p = WinPort(port) if sys.platform == 'win32' else SerialPort(port)  # one open port for the whole batch
    try:
        print('firmware', sync(p))
        for n, fr in enumerate(batch):
            for f in fr:
                p.write(f); time.sleep(0.05)
            resp = p.read_all(1.5 if n == len(batch) - 1 else 0.8)  # also the time the remote needs to store it
            print('  <', resp.decode('utf-8', 'replace') if resp else '(no reply; set commands are not acknowledged)')
    finally:
        p.close()
    if any(m.get('o') == 'set' for m in msgs):
        print('Unplug and replug the USB cable to apply.')


if __name__ == '__main__':
    main(sys.argv[1:])
