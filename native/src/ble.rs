//! The plain data of a Bluetooth LE exchange: what `ble_gatt_exchange` in
//! lib.rs hands to the worker thread and gets back. The exchange itself is
//! ble_win.rs on Windows and ble_mac.rs on macOS; other systems have none.

// Without an exchange nothing reads these fields.
#![cfg_attr(not(any(target_os = "windows", target_os = "macos")), allow(dead_code))]

pub struct Step {
    pub data: Vec<u8>,
    /// How long to wait for the device's answer to this packet; 0 = none is expected.
    pub reply_ms: u32,
    /// The byte an answer ends with. Without it the first notification is the answer.
    pub reply_end: Option<u8>,
    /// Stop the exchange when no answer to this packet comes in time.
    pub reply_required: bool,
    /// Pause after the packet (and its answer) before the next one.
    pub pause_ms: u32,
}

pub struct Request {
    pub name_prefix: String,
    /// 16-bit ids of the service and its two characteristics.
    pub service: u16,
    pub write: u16,
    pub notify: u16,
    pub steps: Vec<Step>,
}

pub struct Reply {
    /// Index of the step the notification came after.
    pub step: u32,
    pub data: Vec<u8>,
}

pub struct Outcome {
    /// `ok`, or why nothing (or not everything) was sent: `not_paired`,
    /// `not_connected`, `no_service`, `too_long`, `dropped`, `no_answer`,
    /// `failed`. lib.rs says what each means.
    pub status: &'static str,
    /// Name of the device that was picked.
    pub name: Option<String>,
    /// The most bytes one packet can carry on this connection.
    pub max_write: Option<u32>,
    pub replies: Vec<Reply>,
    /// What the system said, for `failed`.
    pub detail: Option<String>,
}

impl Outcome {
    pub fn stopped(status: &'static str, name: Option<String>) -> Self {
        Outcome { status, name, max_write: None, replies: Vec::new(), detail: None }
    }
}
