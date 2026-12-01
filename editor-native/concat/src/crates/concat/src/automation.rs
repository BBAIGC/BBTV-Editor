// SPDX-License-Identifier: AGPL-3.0-or-later
//! The native private bridge and socket API report through the same monitor.
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use concat_server::OperationMonitor;

static ACTIVE: LazyLock<Mutex<Option<Arc<OperationMonitor>>>> = LazyLock::new(|| Mutex::new(None));

pub(crate) fn set_monitor(monitor: Option<Arc<OperationMonitor>>) {
    *ACTIVE.lock().unwrap_or_else(|error| error.into_inner()) = monitor;
}

pub(crate) fn operation_monitor() -> Option<Arc<OperationMonitor>> {
    ACTIVE.lock().unwrap_or_else(|error| error.into_inner()).clone()
}

/// Sleep only on a worker thread, never in the UI event loop.
pub(crate) fn external_operation_delay() -> Duration {
    operation_monitor().map_or(Duration::ZERO, |monitor| monitor.delay())
}

pub(crate) fn record_external_activity(method: &str, result: Result<(), String>) {
    if let Some(monitor) = operation_monitor() {
        let sequence = monitor.begin(method);
        monitor.finish(sequence, result);
    }
}
