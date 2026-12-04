// Can Runwa see the keyboard right now? (macOS)
//
//   swift scripts/mac-keys-check.swift <pid of Runwa>
//
// Read-only: lists the window server's event taps and the session's secure
// input state, presses nothing. scripts/prod-iter.sh runs it after every
// install; run it by hand when Runwa's keys go dead.
//
// Exit codes: 0 keys reach Runwa; 1 no enabled keyboard tap of that pid
// (hook not started, or macOS disabled it); 2 secure input is on, so macOS
// keeps key presses from every tap; 64 usage.
import Carbon
import CoreGraphics
import Foundation
import IOKit

guard CommandLine.arguments.count == 2, let pid = pid_t(CommandLine.arguments[1]) else {
  FileHandle.standardError.write("usage: mac-keys-check.swift <pid>\n".data(using: .utf8)!)
  exit(64)
}

let keyMask: UInt64 = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.flagsChanged.rawValue)

var count: UInt32 = 0
CGGetEventTapList(0, nil, &count)
var taps = [CGEventTapInformation](repeating: CGEventTapInformation(), count: Int(count))
CGGetEventTapList(count, &taps, &count)
let keyboardTaps = taps.filter { $0.tappingProcess == pid && $0.eventsOfInterest & keyMask != 0 }
for t in keyboardTaps {
  print("tap: enabled=\(t.enabled) location=\(t.tapPoint.rawValue) mask=0x\(String(t.eventsOfInterest, radix: 16))")
}

// The holder as the I/O Registry has it (what `ioreg` shows). The window
// server's session dictionary names whichever app is in front instead.
var holder = "none"
let root = IORegistryGetRootEntry(kIOMainPortDefault)
if let users = IORegistryEntryCreateCFProperty(root, "IOConsoleUsers" as CFString, nil, 0)?
  .takeRetainedValue() as? [[String: Any]],
  let me = users.first(where: { ($0["kCGSSessionOnConsoleKey"] as? Bool) == true }),
  let p = me["kCGSSessionSecureInputPID"] as? Int
{
  var buf = [CChar](repeating: 0, count: 4096)
  proc_pidpath(Int32(p), &buf, UInt32(buf.count))
  holder = "pid \(p) \(String(cString: buf))"
}
IOObjectRelease(root)
let secure = IsSecureEventInputEnabled()
print("secure input: \(secure ? "ON, held by \(holder)" : "off")")

if !keyboardTaps.contains(where: { $0.enabled }) {
  print("FAIL: Runwa (pid \(pid)) has no enabled keyboard tap")
  exit(1)
}
if secure {
  print("FAIL: secure input is on; macOS keeps key presses from Runwa. Lock and unlock the screen (Ctrl+Cmd+Q).")
  exit(2)
}
print("OK: keys reach Runwa")
