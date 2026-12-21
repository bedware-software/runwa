//! Bluetooth LE on macOS (CoreBluetooth): one exchange with a device over a
//! GATT service - write packets to one characteristic, collect what the
//! device notifies on another. The same exchange as ble_win.rs, with the
//! same statuses.
//!
//! The device is found among the ones macOS is connected to (a remote that
//! works as a keyboard is), by the start of its name and the services it
//! offers: nothing here scans, pairs or waits for a device to come into
//! range. The caller decides what the packets mean.
//!
//! CoreBluetooth answers through a delegate. Ours runs on a private serial
//! dispatch queue and only passes each event to the worker thread
//! (`BleGattTask` in lib.rs), which blocks on them one by one.

use crate::ble::{Outcome, Reply, Request};
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass};
use objc2_core_bluetooth::{
    CBCentralManager, CBCentralManagerDelegate, CBCharacteristic, CBCharacteristicWriteType,
    CBManager, CBManagerAuthorization, CBManagerState, CBPeripheral, CBPeripheralDelegate,
    CBPeripheralState, CBService, CBUUID,
};
use objc2_foundation::{NSArray, NSData, NSError, NSObject, NSObjectProtocol, NSString};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

// `+[IOBluetoothDevice pairedDevices]`: the only place that knows a device
// is paired while it is not connected.
#[link(name = "IOBluetooth", kind = "framework")]
extern "C" {}

/// How long each step of getting to the characteristics may take.
const STEP: Duration = Duration::from_secs(5);
/// How long the first-ever Bluetooth request may wait for the user to answer
/// macOS's permission prompt.
const PERMISSION: Duration = Duration::from_secs(60);

/// What the delegate hears, passed on to the worker thread.
enum Event {
    State(CBManagerState),
    Connected,
    /// Failed to connect.
    NotConnected,
    Disconnected,
    /// Services or characteristics discovered; the error, if any.
    Discovered(Option<String>),
    /// Notifications switched on (or not).
    Notifying(Option<String>),
    Value(Vec<u8>),
    ReadyToWrite,
}

struct Ivars {
    tx: Mutex<mpsc::Sender<Event>>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements and the class has no Drop.
    #[unsafe(super(NSObject))]
    #[name = "RunwaBleDelegate"]
    #[ivars = Ivars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl CBCentralManagerDelegate for Delegate {
        #[unsafe(method(centralManagerDidUpdateState:))]
        fn did_update_state(&self, central: &CBCentralManager) {
            self.send(Event::State(unsafe { central.state() }));
        }

        #[unsafe(method(centralManager:didConnectPeripheral:))]
        fn did_connect(&self, _central: &CBCentralManager, _peripheral: &CBPeripheral) {
            self.send(Event::Connected);
        }

        #[unsafe(method(centralManager:didFailToConnectPeripheral:error:))]
        fn did_fail_to_connect(
            &self,
            _central: &CBCentralManager,
            _peripheral: &CBPeripheral,
            _error: Option<&NSError>,
        ) {
            self.send(Event::NotConnected);
        }

        #[unsafe(method(centralManager:didDisconnectPeripheral:error:))]
        fn did_disconnect(
            &self,
            _central: &CBCentralManager,
            _peripheral: &CBPeripheral,
            _error: Option<&NSError>,
        ) {
            self.send(Event::Disconnected);
        }
    }

    unsafe impl CBPeripheralDelegate for Delegate {
        #[unsafe(method(peripheral:didDiscoverServices:))]
        fn did_discover_services(&self, _peripheral: &CBPeripheral, error: Option<&NSError>) {
            self.send(Event::Discovered(describe(error)));
        }

        #[unsafe(method(peripheral:didDiscoverCharacteristicsForService:error:))]
        fn did_discover_characteristics(
            &self,
            _peripheral: &CBPeripheral,
            _service: &CBService,
            error: Option<&NSError>,
        ) {
            self.send(Event::Discovered(describe(error)));
        }

        #[unsafe(method(peripheral:didUpdateNotificationStateForCharacteristic:error:))]
        fn did_update_notification_state(
            &self,
            _peripheral: &CBPeripheral,
            _characteristic: &CBCharacteristic,
            error: Option<&NSError>,
        ) {
            self.send(Event::Notifying(describe(error)));
        }

        #[unsafe(method(peripheral:didUpdateValueForCharacteristic:error:))]
        fn did_update_value(
            &self,
            _peripheral: &CBPeripheral,
            characteristic: &CBCharacteristic,
            error: Option<&NSError>,
        ) {
            if error.is_some() {
                return;
            }
            if let Some(value) = unsafe { characteristic.value() } {
                self.send(Event::Value(value.to_vec()));
            }
        }

        #[unsafe(method(peripheralIsReadyToSendWriteWithoutResponse:))]
        fn is_ready_to_send(&self, _peripheral: &CBPeripheral) {
            self.send(Event::ReadyToWrite);
        }
    }
);

impl Delegate {
    fn new(tx: mpsc::Sender<Event>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(Ivars { tx: Mutex::new(tx) });
        unsafe { msg_send![super(this), init] }
    }

    fn send(&self, event: Event) {
        if let Ok(tx) = self.ivars().tx.lock() {
            let _ = tx.send(event);
        }
    }
}

fn describe(error: Option<&NSError>) -> Option<String> {
    error.map(|error| error.localizedDescription().to_string())
}

/// A 16-bit Bluetooth id.
fn uuid(short: u16) -> Retained<CBUUID> {
    unsafe { CBUUID::UUIDWithString(&NSString::from_str(&format!("{short:04X}"))) }
}

fn same(a: &CBUUID, b: &CBUUID) -> bool {
    a.isEqual(Some(b))
}

pub fn run(request: &Request) -> Outcome {
    let (tx, rx) = mpsc::channel();
    let delegate = Delegate::new(tx);
    let queue = DispatchQueue::new("software.bedware.runwa.ble", None);
    let central = unsafe {
        CBCentralManager::initWithDelegate_queue(
            CBCentralManager::alloc(),
            Some(ProtocolObject::from_ref(&*delegate)),
            Some(&queue),
        )
    };
    let mut session = Session {
        central: &central,
        delegate: &delegate,
        rx,
        peripheral: None,
    };
    let outcome = session.exchange(request);
    if let Some(peripheral) = &session.peripheral {
        // Only this app's use of the device ends; macOS keeps its own connection.
        unsafe {
            central.cancelPeripheralConnection(peripheral);
            peripheral.setDelegate(None);
        }
    }
    unsafe { central.setDelegate(None) };
    // A callback already on the queue may still reach the delegate: let it
    // finish before the delegate is released.
    queue.exec_sync(|| {});
    outcome
}

struct Session<'a> {
    central: &'a CBCentralManager,
    delegate: &'a Delegate,
    rx: mpsc::Receiver<Event>,
    peripheral: Option<Retained<CBPeripheral>>,
}

/// Why the exchange stopped before its packets.
type Stop = Outcome;

fn failed(detail: impl Into<String>, name: Option<String>) -> Stop {
    Outcome {
        detail: Some(detail.into()),
        ..Outcome::stopped("failed", name)
    }
}

impl Session<'_> {
    /// The next event until `deadline`; None when time is up.
    fn next(&self, deadline: Instant) -> Option<Event> {
        self.rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .ok()
    }

    fn exchange(&mut self, request: &Request) -> Outcome {
        match self.prepare(request) {
            Ok((write, mut outcome)) => {
                self.send_steps(request, &write, &mut outcome);
                outcome
            }
            Err(stop) => stop,
        }
    }

    /// Bluetooth on and allowed: wait for the manager's first state.
    fn powered_on(&self) -> Result<(), Stop> {
        let asking =
            unsafe { CBManager::authorization_class() } == CBManagerAuthorization::NotDetermined;
        let deadline = Instant::now() + if asking { PERMISSION } else { STEP };
        loop {
            match self.next(deadline) {
                Some(Event::State(state)) => match state {
                    CBManagerState::PoweredOn => return Ok(()),
                    CBManagerState::Unauthorized => {
                        return Err(failed(
                            "Runwa is not allowed to use Bluetooth. Allow it in System Settings > Privacy & Security > Bluetooth.",
                            None,
                        ))
                    }
                    // Bluetooth off: nothing is connected over it.
                    CBManagerState::PoweredOff => return Err(Outcome::stopped("not_connected", None)),
                    CBManagerState::Unsupported => return Err(Outcome::stopped("unsupported", None)),
                    // Unknown / Resetting: the next state follows.
                    _ => {}
                },
                Some(_) => {}
                None => return Err(failed("Bluetooth did not start.", None)),
            }
        }
    }

    /// The device connected to macOS whose name starts with `prefix`, among
    /// the ones that offer the service or the usual ones of a keyboard.
    fn find_device(&self, request: &Request) -> Option<(Retained<CBPeripheral>, String)> {
        // 0x1812 HID, 0x180F battery, 0x180A device information.
        let services = NSArray::from_retained_slice(&[
            uuid(request.service),
            uuid(0x1812),
            uuid(0x180F),
            uuid(0x180A),
        ]);
        let connected = unsafe {
            self.central
                .retrieveConnectedPeripheralsWithServices(&services)
        };
        connected.to_vec().into_iter().find_map(|peripheral| {
            let name = unsafe { peripheral.name() }?.to_string();
            name.starts_with(&request.name_prefix)
                .then_some((peripheral, name))
        })
    }

    fn prepare(
        &mut self,
        request: &Request,
    ) -> Result<(Retained<CBCharacteristic>, Outcome), Stop> {
        self.powered_on()?;
        let Some((peripheral, name)) = self.find_device(request) else {
            let status = if paired(&request.name_prefix) {
                "not_connected"
            } else {
                "not_paired"
            };
            return Err(Outcome::stopped(status, None));
        };
        let name = Some(name);
        unsafe { peripheral.setDelegate(Some(ProtocolObject::from_ref(self.delegate))) };
        self.peripheral = Some(peripheral.clone());

        // macOS holds the connection already; this app joins it.
        unsafe { self.central.connectPeripheral_options(&peripheral, None) };
        let deadline = Instant::now() + STEP;
        loop {
            match self.next(deadline) {
                Some(Event::Connected) => break,
                Some(Event::NotConnected) | Some(Event::Disconnected) | None => {
                    return Err(Outcome::stopped("not_connected", name))
                }
                Some(_) => {}
            }
        }

        let service_id = uuid(request.service);
        unsafe {
            peripheral.discoverServices(Some(&NSArray::from_retained_slice(std::slice::from_ref(
                &service_id,
            ))))
        };
        self.discovered(&name)?;
        let service = unsafe { peripheral.services() }
            .and_then(|list| {
                list.to_vec()
                    .into_iter()
                    .find(|service| same(&*unsafe { service.UUID() }, &service_id))
            })
            .ok_or_else(|| Outcome::stopped("no_service", name.clone()))?;

        let (write_id, notify_id) = (uuid(request.write), uuid(request.notify));
        let wanted = NSArray::from_retained_slice(&[write_id.clone(), notify_id.clone()]);
        unsafe { peripheral.discoverCharacteristics_forService(Some(&wanted), &service) };
        self.discovered(&name)?;
        let list = unsafe { service.characteristics() }
            .map(|list| list.to_vec())
            .unwrap_or_default();
        let pick = |id: &CBUUID| {
            list.iter()
                .find(|c| same(&*unsafe { c.UUID() }, id))
                .cloned()
        };
        let (Some(write), Some(notify)) = (pick(&write_id), pick(&notify_id)) else {
            return Err(Outcome::stopped("no_service", name));
        };

        // `maximumWriteValueLength` already leaves out the packet's header.
        let max_write = unsafe {
            peripheral.maximumWriteValueLengthForType(CBCharacteristicWriteType::WithoutResponse)
        } as u32;
        let mut outcome = Outcome {
            max_write: Some(max_write),
            ..Outcome::stopped("ok", name)
        };
        if request
            .steps
            .iter()
            .any(|step| step.data.len() as u32 > max_write)
        {
            outcome.status = "too_long";
            return Err(outcome);
        }

        if request.steps.iter().any(|step| step.reply_ms > 0) {
            unsafe { peripheral.setNotifyValue_forCharacteristic(true, &notify) };
            let deadline = Instant::now() + STEP;
            loop {
                match self.next(deadline) {
                    Some(Event::Notifying(None)) => break,
                    Some(Event::Notifying(Some(_))) | Some(Event::Disconnected) | None => {
                        outcome.status = "not_connected";
                        return Err(outcome);
                    }
                    Some(_) => {}
                }
            }
        }
        Ok((write, outcome))
    }

    /// Wait for the discovery just asked for.
    fn discovered(&self, name: &Option<String>) -> Result<(), Stop> {
        let deadline = Instant::now() + STEP;
        loop {
            match self.next(deadline) {
                Some(Event::Discovered(None)) => return Ok(()),
                Some(Event::Discovered(Some(error))) => return Err(failed(error, name.clone())),
                Some(Event::Disconnected) | None => {
                    return Err(Outcome::stopped("not_connected", name.clone()))
                }
                Some(_) => {}
            }
        }
    }

    fn send_steps(&self, request: &Request, write: &CBCharacteristic, outcome: &mut Outcome) {
        let peripheral = self.peripheral.as_ref().expect("connected before sending");
        for (index, step) in request.steps.iter().enumerate() {
            // What came late for an earlier packet is not this packet's answer.
            while let Ok(event) = self.rx.try_recv() {
                if matches!(event, Event::Disconnected) {
                    outcome.status = "dropped";
                    return;
                }
            }

            // Write without response has no answer of its own: the queue of
            // such writes is the only flow control.
            if !unsafe { peripheral.canSendWriteWithoutResponse() } {
                let deadline = Instant::now() + STEP;
                let mut ready = false;
                while !ready {
                    match self.next(deadline) {
                        Some(Event::ReadyToWrite) => ready = true,
                        Some(Event::Disconnected) | None => break,
                        Some(_) => {}
                    }
                }
                if !ready {
                    outcome.status = "dropped";
                    return;
                }
            }
            if unsafe { peripheral.state() } != CBPeripheralState::Connected {
                outcome.status = "dropped";
                return;
            }
            unsafe {
                peripheral.writeValue_forCharacteristic_type(
                    &NSData::with_bytes(&step.data),
                    write,
                    CBCharacteristicWriteType::WithoutResponse,
                )
            };

            if step.reply_ms > 0 {
                let deadline = Instant::now() + Duration::from_millis(step.reply_ms as u64);
                let mut answered = false;
                while !answered {
                    match self.next(deadline) {
                        Some(Event::Value(data)) => {
                            answered = step.reply_end.is_none_or(|end| data.contains(&end));
                            outcome.replies.push(Reply {
                                step: index as u32,
                                data,
                            });
                        }
                        Some(Event::Disconnected) => {
                            outcome.status = "dropped";
                            return;
                        }
                        Some(_) => {}
                        None => break,
                    }
                }
                if step.reply_required && !answered {
                    outcome.status = "no_answer";
                    return;
                }
            }
            if step.pause_ms > 0 {
                std::thread::sleep(Duration::from_millis(step.pause_ms as u64));
            }
        }
    }
}

/// Whether macOS has a device paired whose name starts with `prefix`.
fn paired(prefix: &str) -> bool {
    let Some(class) = AnyClass::get(c"IOBluetoothDevice") else {
        return false;
    };
    let devices: Option<Retained<NSArray<AnyObject>>> = unsafe { msg_send![class, pairedDevices] };
    devices.is_some_and(|devices| {
        devices.to_vec().into_iter().any(|device| {
            let name: Option<Retained<NSString>> = unsafe { msg_send![&*device, name] };
            name.is_some_and(|name| name.to_string().starts_with(prefix))
        })
    })
}
