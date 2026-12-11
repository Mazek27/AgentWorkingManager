//! `awm`: skeleton of the Rust binary. `awm [serve]` answers `GET /api/health`; `awm health` is the container healthcheck
//! (the Rust image has no Node; ADR section 6.4). Everything else comes with the later tickets of the epic.

use awm_core::config::Config;
use awm_core::log::logger;
use awm_http::{AppState, router};
use serde_json::json;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

fn bind_host(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
}

/// Exit 0 when `GET /api/health?ready=1` on the configured port answers 200.
fn health(cfg: &Config) -> ExitCode {
    let host = match bind_host(&cfg.host) {
        "0.0.0.0" | "::" => "127.0.0.1",
        h => h,
    };
    let probe = || -> std::io::Result<bool> {
        let mut s = TcpStream::connect((host, cfg.port))?;
        s.set_read_timeout(Some(Duration::from_secs(5)))?;
        write!(
            s,
            "GET /api/health?ready=1 HTTP/1.0\r\nHost: localhost\r\n\r\n"
        )?;
        let mut head = String::new();
        s.take(64).read_to_string(&mut head)?;
        Ok(head.split(' ').nth(1) == Some("200"))
    };
    if probe().unwrap_or(false) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve(cfg: Config) -> ExitCode {
    let log = logger("server");
    for w in &cfg.warnings {
        log.warn(w, json!({}));
    }
    let listener = match tokio::net::TcpListener::bind((bind_host(&cfg.host), cfg.port)).await {
        Ok(l) => l,
        Err(e) => {
            log.error(
                "cannot bind",
                json!({"host": cfg.host, "port": cfg.port, "err": e.to_string()}),
            );
            return ExitCode::FAILURE;
        }
    };
    let state = Arc::new(AppState::from_config(&cfg));
    log.info("listening", json!({"host": cfg.host, "port": cfg.port}));

    let st = state.clone();
    let (drain_delay, drain_timeout) = (
        Duration::from_millis(cfg.drain_delay_ms),
        Duration::from_millis(cfg.drain_timeout_ms),
    );
    // SIGTERM: health says `draining` for the delay, then the server stops accepting and finishes open requests; what
    // is still open after the timeout is cut.
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        shutdown_signal().await;
        st.draining.store(true, Ordering::Relaxed);
        logger("server").info("draining", json!({"delayMs": cfg.drain_delay_ms}));
        tokio::time::sleep(drain_delay).await;
        let _ = stop_tx.send(());
        tokio::time::sleep(drain_timeout).await;
        logger("server").warn(
            "drain timeout, closing",
            json!({"timeoutMs": cfg.drain_timeout_ms}),
        );
        std::process::exit(0);
    });
    let result = axum::serve(listener, router(state))
        .with_graceful_shutdown(async {
            let _ = stop_rx.await;
        })
        .await;
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            log.error("server error", json!({"err": e.to_string()}));
            ExitCode::FAILURE
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let cfg = match Config::from_process_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match std::env::args().nth(1).as_deref() {
        None | Some("serve") => serve(cfg).await,
        Some("health") => health(&cfg),
        Some(other) => {
            eprintln!("unknown command: {other} (awm [serve] | awm health)");
            ExitCode::from(2)
        }
    }
}
