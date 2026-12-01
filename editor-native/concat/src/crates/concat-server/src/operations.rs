// SPDX-License-Identifier: AGPL-3.0-or-later
//! Shared telemetry and pacing for API calls and native editor automation.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const OPERATION_DELAYS_MS: [u64; 9] = [0, 45, 100, 180, 300, 450, 700, 1000, 1500];

#[derive(Clone, Debug, Default)]
pub struct OperationActivity {
    pub sequence: u64,
    pub method: String,
    pub running: bool,
    pub error: Option<String>,
    pub elapsed_ms: u64,
}

pub struct OperationMonitor {
    speed: AtomicUsize,
    activity: Mutex<(OperationActivity, Instant)>,
}

impl Default for OperationMonitor {
    fn default() -> Self {
        Self { speed: AtomicUsize::new(2), activity: Mutex::new((OperationActivity::default(), Instant::now())) }
    }
}

impl OperationMonitor {
    pub fn set_speed(&self, level: usize) {
        self.speed.store(level.min(8), Ordering::Relaxed);
    }

    pub fn delay(&self) -> Duration {
        Duration::from_millis(OPERATION_DELAYS_MS[self.speed.load(Ordering::Relaxed).min(8)])
    }

    pub fn begin(&self, method: &str) -> u64 {
        let mut state = self.activity.lock().unwrap_or_else(|error| error.into_inner());
        let sequence = state.0.sequence.saturating_add(1);
        *state = (OperationActivity { sequence, method: method.chars().take(100).collect(), running: true, error: None, elapsed_ms: 0 }, Instant::now());
        sequence
    }

    pub fn finish(&self, sequence: u64, result: Result<(), String>) {
        let mut state = self.activity.lock().unwrap_or_else(|error| error.into_inner());
        // A long earlier job must not overwrite a newer operation's status.
        if state.0.sequence == sequence {
            state.0.running = false;
            state.0.error = result.err().map(|text| text.chars().take(240).collect());
            state.0.elapsed_ms = state.1.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
        }
    }

    pub fn activity(&self) -> OperationActivity {
        let state = self.activity.lock().unwrap_or_else(|error| error.into_inner());
        let mut activity = state.0.clone();
        if activity.running { activity.elapsed_ms = state.1.elapsed().as_millis() as u64; }
        activity
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_job_cannot_erase_newer_feedback() {
        let monitor = OperationMonitor::default();
        let first = monitor.begin("subtitle.generate");
        let next = monitor.begin("video.cancel");
        monitor.finish(first, Err("earlier cancelled".into()));
        assert!(monitor.activity().running);
        assert_eq!(monitor.activity().method, "video.cancel");
        monitor.finish(next, Ok(()));
        assert!(!monitor.activity().running);
        assert!(monitor.activity().error.is_none());
    }

    #[test]
    fn all_nine_speeds_and_bounds_have_real_delays() {
        let monitor = OperationMonitor::default();
        assert_eq!(monitor.delay(), Duration::from_millis(100));
        for (level, delay) in OPERATION_DELAYS_MS.into_iter().enumerate() {
            monitor.set_speed(level);
            assert_eq!(monitor.delay(), Duration::from_millis(delay));
        }
        monitor.set_speed(usize::MAX);
        assert_eq!(monitor.delay(), Duration::from_millis(1500));
    }
}
