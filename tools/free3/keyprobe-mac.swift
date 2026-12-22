// Free3 remote: print the raw keyboard reports the remote sends when its buttons are pressed, with
// timing. macOS counterpart of keyprobe.py (Windows).
//
// Reads only the remote itself (its HID device, by the product name `Free3`), never other keyboards.
// Nothing is blocked or changed: the keys still reach the focused app. Needs Input Monitoring for
// the terminal it runs in (System Settings > Privacy & Security > Input Monitoring).
//
// Each keyboard report (id 1) is printed as it came: the modifier byte with the modifiers it holds,
// then the key slots. A modifier the firmware puts into a key slot (E0–E7) shows there, not in the
// modifier byte: that is the difference this probe is for (#69: Cmd+D on a Mac typed a held `d`).
//
// usage: swift tools/free3/keyprobe-mac.swift [seconds=120]

import Foundation
import IOKit.hid

let seconds = CommandLine.arguments.count > 1 ? Double(CommandLine.arguments[1]) ?? 120 : 120
let start = Date()

let modifierNames = ["LCtrl", "LShift", "LAlt", "LCmd", "RCtrl", "RShift", "RAlt", "RCmd"]
let keyNames: [Int: String] = {
    var names: [Int: String] = [:]
    for (i, c) in "abcdefghijklmnopqrstuvwxyz".enumerated() { names[0x04 + i] = String(c) }
    for (i, c) in "1234567890".enumerated() { names[0x1E + i] = String(c) }
    let named: [Int: String] = [0x28: "Enter", 0x29: "Esc", 0x2A: "Backspace", 0x2B: "Tab", 0x2C: "Space",
                                0x4C: "Delete", 0x4F: "Right", 0x50: "Left", 0x51: "Down", 0x52: "Up"]
    names.merge(named) { $1 }
    for i in 0..<12 { names[0x3A + i] = "F\(i + 1)"; names[0x68 + i] = "F\(i + 13)" }
    for (i, m) in modifierNames.enumerated() { names[0xE0 + i] = m }
    return names
}()

func describe(_ bytes: [UInt8]) -> String {
    let hex = bytes.map { String(format: "%02x", $0) }.joined(separator: " ")
    guard bytes.first == 1, bytes.count >= 3 else { return hex }
    let mods = (0..<8).filter { bytes[1] & (1 << $0) != 0 }.map { modifierNames[$0] }
    let keys = bytes.dropFirst(3).filter { $0 != 0 }.map { keyNames[Int($0)] ?? String(format: "0x%02x", $0) }
    return "\(hex)   modifier byte: [\(mods.joined(separator: " "))]  key slots: [\(keys.joined(separator: " "))]"
}

// Input Monitoring belongs to the app macOS holds responsible for this process (the terminal, or
// whatever started it). Asking puts that app into the list, so the owner has a switch to turn on.
if IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) != kIOHIDAccessTypeGranted {
    _ = IOHIDRequestAccess(kIOHIDRequestTypeListenEvent)
    print("No Input Monitoring yet. Turn it on for this terminal in System Settings > Privacy & Security > Input Monitoring, quit the terminal with Cmd+Q, open it again and rerun.")
    exit(2)
}

// The manager only lists devices; each remote is opened by itself below. Opening the manager would
// open every HID device on the Mac, and some built-in ones (the internal keyboard's private parts)
// refuse with kIOReturnNotPermitted even with Input Monitoring on.
let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
IOHIDManagerSetDeviceMatching(manager, nil)

let devices = (IOHIDManagerCopyDevices(manager) as? Set<IOHIDDevice>) ?? []
let remotes = devices.filter {
    let name = IOHIDDeviceGetProperty($0, kIOHIDProductKey as CFString) as? String ?? ""
    let usage = IOHIDDeviceGetProperty($0, kIOHIDPrimaryUsageKey as CFString) as? Int ?? 0
    return name.hasPrefix("Free3") && usage == kHIDUsage_GD_Keyboard
}
if remotes.isEmpty {
    print("No Free3 remote is connected to this Mac. Press a button on it to wake it and run again.")
    exit(1)
}

var buffers: [UnsafeMutablePointer<UInt8>] = []
for device in remotes {
    let name = IOHIDDeviceGetProperty(device, kIOHIDProductKey as CFString) as? String ?? "?"
    let transport = IOHIDDeviceGetProperty(device, kIOHIDTransportKey as CFString) as? String ?? "?"
    let vendor = IOHIDDeviceGetProperty(device, kIOHIDVendorIDKey as CFString) as? Int ?? 0
    let product = IOHIDDeviceGetProperty(device, kIOHIDProductIDKey as CFString) as? Int ?? 0
    print(String(format: "%@ over %@, %04X:%04X", name, transport, vendor, product))
    let opened = IOHIDDeviceOpen(device, IOOptionBits(kIOHIDOptionsTypeNone))
    if opened != kIOReturnSuccess {
        print("Cannot open it (\(opened)). Check Input Monitoring for this terminal, quit it with Cmd+Q and run again.")
        exit(2)
    }
    IOHIDDeviceScheduleWithRunLoop(device, CFRunLoopGetCurrent(), CFRunLoopMode.defaultMode.rawValue)
    let size = IOHIDDeviceGetProperty(device, kIOHIDMaxInputReportSizeKey as CFString) as? Int ?? 64
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: size)
    buffers.append(buffer)
    IOHIDDeviceRegisterInputReportCallback(device, buffer, size, { _, _, _, _, reportID, report, length in
        var bytes = [UInt8(truncatingIfNeeded: reportID)]
        let data = Array(UnsafeBufferPointer(start: report, count: length))
        // Some transports keep the report id in the data, some do not.
        bytes += data.first == bytes[0] ? Array(data.dropFirst()) : data
        let ms = Int(Date().timeIntervalSince(start) * 1000)
        print(String(format: "%7d ms  ", ms) + describe(bytes))
    }, nil)
}
print("Listening for \(Int(seconds)) s. Press the remote's buttons.")
CFRunLoopRunInMode(CFRunLoopMode.defaultMode, seconds, false)
