//! Opt-in phase timing for diagnosing performance: set `HK_CONTEXT_PROFILE=1` and the engine
//! prints one line per phase to stderr. Off by default; costs one branch per phase when off.

use std::sync::LazyLock;
use std::time::Instant;

static ENABLED: LazyLock<bool> = LazyLock::new(|| {
    std::env::var_os("HK_CONTEXT_PROFILE").is_some_and(|v| !v.is_empty() && v != "0")
});

pub(crate) struct Timer {
    scope: &'static str,
    last: Option<Instant>,
}

impl Timer {
    pub(crate) fn start(scope: &'static str) -> Timer {
        Timer {
            scope,
            last: ENABLED.then(Instant::now),
        }
    }

    pub(crate) fn lap(&mut self, phase: &str) {
        if let Some(t) = self.last {
            eprintln!(
                "hk-context profile {}.{}: {:.2} ms",
                self.scope,
                phase,
                t.elapsed().as_secs_f64() * 1000.0
            );
            self.last = Some(Instant::now());
        }
    }
}
