//! Capture of unhandled errors (`packages/server/src/error-capture.ts`): counters per source and the last
//! [`RECENT_ERRORS_MAX`] errors, fed to `awm_unhandled_errors_total` and `/api/health/details`.
//!
//! Sources keep their Node names: `http` (a 500 from the error handler or a panicking handler), `unhandledRejection`
//! (a background task that returned an error, see [`spawn_captured`]) and `uncaughtException` (a panic anywhere, via
//! the panic hook of [`install_process_handlers`]). Nothing here exits the process: the blue/green drain must keep
//! running, and tokio already contains a task panic to its task.

use crate::log::logger;
use crate::metrics::AppMetrics;
use awm_shared::model_a::{UnhandledError, UnhandledErrorSource};
use serde_json::json;
use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Arc, Mutex};

/// Ring buffer size of `recent`.
pub const RECENT_ERRORS_MAX: usize = 20;
const MAX_TEXT: usize = 8000;

/// The request an `http` error happened in.
#[derive(Debug, Clone, Default)]
pub struct ErrorContext {
    pub request_id: Option<String>,
    pub method: Option<String>,
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ErrorSnapshot {
    pub total: i64,
    pub http: i64,
    pub unhandled_rejection: i64,
    pub uncaught_exception: i64,
    /// Newest first.
    pub recent: Vec<UnhandledError>,
}

fn cut(s: &str) -> String {
    match s.char_indices().nth(MAX_TEXT) {
        Some((i, _)) => format!("{}...", &s[..i]),
        None => s.to_string(),
    }
}

pub fn source_str(s: UnhandledErrorSource) -> &'static str {
    match s {
        UnhandledErrorSource::Http => "http",
        UnhandledErrorSource::UnhandledRejection => "unhandledRejection",
        UnhandledErrorSource::UncaughtException => "uncaughtException",
    }
}

#[derive(Default)]
struct State {
    by_source: [i64; 3],
    recent: VecDeque<UnhandledError>,
}

/// In-memory capture; every record also bumps the Prometheus counter when [`ErrorCapture::with_metrics`] was used.
#[derive(Default)]
pub struct ErrorCapture {
    state: Mutex<State>,
    metrics: Option<Arc<AppMetrics>>,
}

impl ErrorCapture {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_metrics(metrics: Arc<AppMetrics>) -> Self {
        Self {
            state: Mutex::default(),
            metrics: Some(metrics),
        }
    }

    /// Records one error: `name` is the error kind, `message` its text, `stack` a backtrace or location. Never panics.
    pub fn record(
        &self,
        source: UnhandledErrorSource,
        name: &str,
        message: &str,
        stack: Option<&str>,
        ctx: ErrorContext,
    ) {
        let entry = UnhandledError {
            at: crate::util::now(),
            source,
            name: name.to_string(),
            message: cut(message),
            stack: stack.map(cut),
            request_id: ctx.request_id,
            method: ctx.method,
            path: ctx.path,
        };
        {
            let mut s = self.state.lock().unwrap_or_else(|p| p.into_inner());
            s.by_source[source as usize] += 1;
            s.recent.push_front(entry);
            s.recent.truncate(RECENT_ERRORS_MAX);
        }
        if let Some(m) = &self.metrics {
            m.record_unhandled_error(source_str(source));
        }
    }

    pub fn snapshot(&self) -> ErrorSnapshot {
        let s = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let [http, unhandled_rejection, uncaught_exception] = s.by_source;
        ErrorSnapshot {
            total: http + unhandled_rejection + uncaught_exception,
            http,
            unhandled_rejection,
            uncaught_exception,
            recent: s.recent.iter().cloned().collect(),
        }
    }
}

thread_local! {
    static IN_HANDLER: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Runs `f` (one poll of a request handler) so that the panic hook leaves a panic to the caller, which records it as
/// an `http` error instead of an `uncaughtException`.
pub fn handled_scope<R>(f: impl FnOnce() -> R) -> R {
    struct Leave;
    impl Drop for Leave {
        fn drop(&mut self) {
            IN_HANDLER.with(|c| c.set(c.get() - 1));
        }
    }
    IN_HANDLER.with(|c| c.set(c.get() + 1));
    let _leave = Leave;
    f()
}

/// The text of a panic payload (`&str` or `String`).
pub fn payload_text(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "panic".to_string())
}

fn panic_text(info: &std::panic::PanicHookInfo<'_>) -> String {
    payload_text(info.payload())
}

/// Installs a panic hook that logs and records every panic as `uncaughtException`, then lets the thread unwind (the
/// process stays up: a panic in a request or background task ends that task only). Returns the uninstall function,
/// which restores the previous hook.
pub fn install_process_handlers(capture: Arc<ErrorCapture>) -> impl FnOnce() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if IN_HANDLER.with(|c| c.get()) > 0 {
            return;
        }
        let message = panic_text(info);
        let at = info
            .location()
            .map_or_else(String::new, |l| format!("{}:{}", l.file(), l.line()));
        let stack = format!(
            "panic at {at}\n{}",
            std::backtrace::Backtrace::force_capture()
        );
        logger("server").error(
            "uncaught exception",
            json!({"err": {"name": "panic", "message": message, "at": at}}),
        );
        capture.record(
            UnhandledErrorSource::UncaughtException,
            "panic",
            &message,
            Some(&stack),
            ErrorContext::default(),
        );
    }));
    move || {
        let _ = std::panic::take_hook();
        std::panic::set_hook(previous);
    }
}

/// `tokio::spawn` for a background job whose error would otherwise vanish with its `JoinHandle`: an `Err` is logged and
/// recorded as `unhandledRejection`; a panic goes through the panic hook. The process keeps running either way.
pub fn spawn_captured<F, E>(
    capture: Arc<ErrorCapture>,
    name: &'static str,
    fut: F,
) -> tokio::task::JoinHandle<()>
where
    F: Future<Output = Result<(), E>> + Send + 'static,
    E: std::fmt::Display,
{
    tokio::spawn(async move {
        if let Err(e) = fut.await {
            let message = e.to_string();
            logger("server").error(
                "unhandled promise rejection",
                json!({"err": {"name": "Error", "message": message}, "task": name}),
            );
            capture.record(
                UnhandledErrorSource::UnhandledRejection,
                "Error",
                &message,
                None,
                ErrorContext::default(),
            );
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_per_source_and_keeps_the_last_twenty_newest_first() {
        let m = Arc::new(AppMetrics::new());
        let c = ErrorCapture::with_metrics(m.clone());
        for i in 0..25 {
            let src = if i % 5 == 0 {
                UnhandledErrorSource::UncaughtException
            } else {
                UnhandledErrorSource::Http
            };
            c.record(src, "E", &format!("m{i}"), None, ErrorContext::default());
        }
        let s = c.snapshot();
        assert_eq!(
            (s.total, s.http, s.uncaught_exception, s.unhandled_rejection),
            (25, 20, 5, 0)
        );
        assert_eq!(s.recent.len(), RECENT_ERRORS_MAX);
        assert_eq!(s.recent[0].message, "m24");
        assert!(
            m.render()
                .contains("awm_unhandled_errors_total{source=\"http\"} 20")
        );
    }

    #[test]
    fn long_messages_are_cut() {
        let c = ErrorCapture::new();
        c.record(
            UnhandledErrorSource::Http,
            "E",
            &"x".repeat(9000),
            None,
            ErrorContext::default(),
        );
        assert_eq!(c.snapshot().recent[0].message.len(), MAX_TEXT + 3);
    }

    #[tokio::test]
    async fn a_failed_background_task_is_recorded_and_a_panic_does_not_stop_the_runtime() {
        let c = Arc::new(ErrorCapture::new());
        let uninstall = install_process_handlers(c.clone());
        spawn_captured(c.clone(), "t", async { Err::<(), _>("boom") })
            .await
            .unwrap();
        let panicked = tokio::spawn(async { panic!("kaboom") }).await;
        assert!(panicked.is_err());
        uninstall();
        let s = c.snapshot();
        // The hook is process-wide: panics of tests running in parallel are counted too, so look for ours.
        assert_eq!(s.unhandled_rejection, 1);
        let ours = s.recent.iter().find(|e| e.message == "kaboom").unwrap();
        assert!(ours.stack.as_deref().unwrap().starts_with("panic at "));
    }
}
