// Send one JSON command to the Free3 remote over BLE (GATT service AE30: write AE01, notify AE02).
// Build: csc.exe /r:<Windows SDK>\UnionMetadata\<ver>\Windows.winmd /r:System.Runtime.WindowsRuntime.dll /r:System.Runtime.dll /r:System.Threading.Tasks.dll free3ble.cs
using System; using System.Collections.Generic; using System.Linq; using System.Text; using System.Threading;
using System.Threading.Tasks; using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Devices.Bluetooth; using Windows.Devices.Bluetooth.GenericAttributeProfile;
public static class Free3Ble {
    public static int Main(string[] a) {
        try {
            if (a.Length < 2) { Console.WriteLine("usage: free3ble.exe <BLE address hex, e.g. AABBCCDDEEFF> <json> [chunk=55] [waitMs=2000]"); return 2; }
            ulong addr = Convert.ToUInt64(a[0], 16);
            foreach (var l in Send(addr, a[1], a.Length > 2 ? int.Parse(a[2]) : 55, a.Length > 3 ? int.Parse(a[3]) : 2000)) Console.WriteLine(l);
            return 0;
        } catch (Exception e) { Console.WriteLine("error: " + (e.InnerException ?? e).Message); return 1; }
    }
    public static List<string> Send(ulong addr, string json, int chunk, int waitMs) {
        var log = new List<string>();
        var dev = BluetoothLEDevice.FromBluetoothAddressAsync(addr).AsTask().Result;
        log.Add("device: " + dev.Name + " " + dev.ConnectionStatus);
        var svc = dev.GetGattServicesAsync().AsTask().Result.Services.First(s => s.Uuid.ToString().StartsWith("0000ae30"));
        var chs = svc.GetCharacteristicsAsync().AsTask().Result.Characteristics;
        var wr = chs.First(c => c.Uuid.ToString().StartsWith("0000ae01"));
        var nt = chs.First(c => c.Uuid.ToString().StartsWith("0000ae02"));
        var rx = new List<string>();
        nt.ValueChanged += (s, e) => { var b = e.CharacteristicValue.ToArray(); lock (rx) rx.Add(Encoding.UTF8.GetString(b)); };
        log.Add("notify: " + nt.WriteClientCharacteristicConfigurationDescriptorAsync(GattClientCharacteristicConfigurationDescriptorValue.Notify).AsTask().Result);
        var msg = Encoding.UTF8.GetBytes(json);
        var frames = new List<byte[]>();
        if (msg.Length <= chunk) frames.Add(msg); else {
            int n = 2, c;
            while (true) { int hdr = string.Format("S1[{0}/{0}]", n).Length; c = chunk - hdr; if ((msg.Length + c - 1) / c <= n) break; n++; }
            int parts = (msg.Length + c - 1) / c;
            for (int i = 0; i < parts; i++) {
                var h = Encoding.ASCII.GetBytes(string.Format("S1[{0}/{1}]", i + 1, parts));
                frames.Add(h.Concat(msg.Skip(i * c).Take(c)).ToArray());
            }
        }
        foreach (var f in frames) {
            var st = wr.WriteValueAsync(f.AsBuffer(), GattWriteOption.WriteWithoutResponse).AsTask().Result;
            log.Add("> [" + f.Length + "] " + Encoding.UTF8.GetString(f) + " : " + st);
            Thread.Sleep(150);
        }
        Thread.Sleep(waitMs);
        lock (rx) { foreach (var r in rx) log.Add("< " + r); if (rx.Count == 0) log.Add("< (no reply)"); }
        dev.Dispose();
        return log;
    }
}


