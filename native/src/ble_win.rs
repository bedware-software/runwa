//! Bluetooth LE on Windows (WinRT): one exchange with a paired device over a
//! GATT service - write packets to one characteristic, collect what the
//! device notifies on another.
//!
//! The device is found among the ones Windows has paired, by the start of
//! its name, and is used only while Windows holds a connection to it:
//! nothing here scans, pairs or waits for a device to come into range. The
//! caller decides what the packets mean.
//!
//! Every call blocks until the exchange is over, so it runs on a worker
//! thread (`BleGattTask` in lib.rs). The `windows` crate joins the
//! multithreaded apartment by itself on the first WinRT call.

use crate::ble::{Outcome, Reply, Request};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use windows::core::GUID;
use windows::Devices::Bluetooth::GenericAttributeProfile::{
    GattCharacteristic, GattClientCharacteristicConfigurationDescriptorValue,
    GattCommunicationStatus, GattDeviceService, GattValueChangedEventArgs, GattWriteOption,
};
use windows::Devices::Bluetooth::{BluetoothConnectionStatus, BluetoothLEDevice};
use windows::Devices::Enumeration::DeviceInformation;
use windows::Foundation::TypedEventHandler;
use windows::Storage::Streams::{DataReader, DataWriter};

/// A 16-bit Bluetooth id in its full 128-bit form.
fn uuid(short: u16) -> GUID {
    GUID::from_u128(0x0000_0000_0000_1000_8000_0080_5f9b_34fb | ((short as u128) << 96))
}

pub fn run(request: &Request) -> Outcome {
    match exchange(request) {
        Ok(outcome) => outcome,
        Err(err) => Outcome {
            detail: Some(err.message().to_string()),
            ..Outcome::stopped("failed", None)
        },
    }
}

/// The paired device whose name starts with `prefix`. A device can be paired
/// more than once (it shows another address after a mode change), so the one
/// Windows is connected to wins; `connected` says whether any is.
fn find_device(prefix: &str) -> windows::core::Result<Option<(BluetoothLEDevice, String, bool)>> {
    let paired = BluetoothLEDevice::GetDeviceSelectorFromPairingState(true)?;
    let found = DeviceInformation::FindAllAsyncAqsFilter(&paired)?.get()?;
    let mut asleep = None;
    for info in &found {
        let name = info.Name()?.to_string();
        if !name.starts_with(prefix) {
            continue;
        }
        let Ok(device) = BluetoothLEDevice::FromIdAsync(&info.Id()?)?.get() else {
            continue;
        };
        if device.ConnectionStatus()? == BluetoothConnectionStatus::Connected {
            return Ok(Some((device, name, true)));
        }
        asleep.get_or_insert((device, name, false));
    }
    Ok(asleep)
}

fn characteristic(
    service: &GattDeviceService,
    short: u16,
) -> windows::core::Result<Option<GattCharacteristic>> {
    let found = service.GetCharacteristicsForUuidAsync(uuid(short))?.get()?;
    if found.Status()? != GattCommunicationStatus::Success {
        return Ok(None);
    }
    let list = found.Characteristics()?;
    if list.Size()? == 0 {
        return Ok(None);
    }
    list.GetAt(0).map(Some)
}

fn exchange(request: &Request) -> windows::core::Result<Outcome> {
    let Some((device, name, connected)) = find_device(&request.name_prefix)? else {
        return Ok(Outcome::stopped("not_paired", None));
    };
    let name = Some(name);
    // Asking a device that is asleep or on another computer for its services
    // would block for seconds while Windows tries to reach it.
    if !connected {
        return Ok(Outcome::stopped("not_connected", name));
    }

    let services = device.GetGattServicesForUuidAsync(uuid(request.service))?.get()?;
    if services.Status()? != GattCommunicationStatus::Success {
        return Ok(Outcome::stopped("not_connected", name));
    }
    let list = services.Services()?;
    if list.Size()? == 0 {
        return Ok(Outcome::stopped("no_service", name));
    }
    let service = list.GetAt(0)?;
    let (Some(write), Some(notify)) =
        (characteristic(&service, request.write)?, characteristic(&service, request.notify)?)
    else {
        return Ok(Outcome::stopped("no_service", name));
    };

    // A packet takes three bytes of the connection's unit for its header.
    let max_write = (service.Session()?.MaxPduSize()? as u32).saturating_sub(3);
    let mut outcome = Outcome { max_write: Some(max_write), ..Outcome::stopped("ok", name) };
    if request.steps.iter().any(|step| step.data.len() as u32 > max_write) {
        outcome.status = "too_long";
        return Ok(outcome);
    }

    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    let listening = request.steps.iter().any(|step| step.reply_ms > 0);
    let token = if listening {
        let handler = TypedEventHandler::<GattCharacteristic, GattValueChangedEventArgs>::new(
            move |_, args| {
                if let Some(args) = args {
                    let buffer = args.CharacteristicValue()?;
                    let mut bytes = vec![0u8; buffer.Length()? as usize];
                    if !bytes.is_empty() {
                        DataReader::FromBuffer(&buffer)?.ReadBytes(&mut bytes)?;
                    }
                    let _ = tx.send(bytes);
                }
                Ok(())
            },
        );
        let token = notify.ValueChanged(&handler)?;
        // Windows remembers this for a paired device, so it is left on.
        let asked = notify
            .WriteClientCharacteristicConfigurationDescriptorAsync(
                GattClientCharacteristicConfigurationDescriptorValue::Notify,
            )?
            .get()?;
        if asked != GattCommunicationStatus::Success {
            let _ = notify.RemoveValueChanged(token);
            outcome.status = "not_connected";
            return Ok(outcome);
        }
        Some(token)
    } else {
        None
    };

    let sent = send_steps(request, &write, &rx, &mut outcome);
    if let Some(token) = token {
        let _ = notify.RemoveValueChanged(token);
    }
    sent?;
    Ok(outcome)
}

fn send_steps(
    request: &Request,
    write: &GattCharacteristic,
    rx: &mpsc::Receiver<Vec<u8>>,
    outcome: &mut Outcome,
) -> windows::core::Result<()> {
    for (index, step) in request.steps.iter().enumerate() {
        // What came late for an earlier packet is not this packet's answer.
        while rx.try_recv().is_ok() {}

        let writer = DataWriter::new()?;
        writer.WriteBytes(&step.data)?;
        let status = write
            .WriteValueWithOptionAsync(&writer.DetachBuffer()?, GattWriteOption::WriteWithoutResponse)?
            .get()?;
        if status != GattCommunicationStatus::Success {
            outcome.status = "dropped";
            return Ok(());
        }

        if step.reply_ms > 0 {
            let deadline = Instant::now() + Duration::from_millis(step.reply_ms as u64);
            let mut answered = false;
            while !answered {
                let left = deadline.saturating_duration_since(Instant::now());
                let Ok(data) = rx.recv_timeout(left) else { break };
                answered = step.reply_end.map_or(true, |end| data.contains(&end));
                outcome.replies.push(Reply { step: index as u32, data });
            }
            if step.reply_required && !answered {
                outcome.status = "no_answer";
                return Ok(());
            }
        }
        if step.pause_ms > 0 {
            std::thread::sleep(Duration::from_millis(step.pause_ms as u64));
        }
    }
    Ok(())
}
