//! `awm`: skeleton of the Rust binary. `awm [serve]` answers `GET /api/health`; `awm health` is the container healthcheck
//! (the Rust image has no Node; ADR section 6.4). Everything else comes with the later tickets of the epic.

use awm_core::auth::config::{ResolveAuthOptions, resolve_auth};
use awm_core::auth::devices_config::load_device_config;
use awm_core::config::Config;
use awm_core::events::EventBus;
use awm_core::log::logger;
use awm_core::services::Services;
use awm_core::services::context::ServiceContext;
use awm_core::services::users::UsersService;
use awm_db::Db;
use awm_http::client_ip::{load_proxy_config, proxy_log_lines, read_route_table};
use awm_http::limits::limits_log_line;
use awm_http::static_files::default_static_dir;
use awm_http::{AppOptions, AppState, router};
use awm_shared::model_d::ServerEvent;
use serde_json::json;
use std::io::{Read, Write};
use std::net::SocketAddr;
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

/// `serve` flags (`--host --port --token --db --no-push --no-auth`) over the environment; unknown flags are ignored.
fn apply_flags(cfg: &mut Config, args: &[String]) -> (Option<String>, bool) {
    let (mut token, mut no_auth) = (None, false);
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--host" => cfg.host = it.next().cloned().unwrap_or_default(),
            "--port" => cfg.port = it.next().and_then(|p| p.parse().ok()).unwrap_or(cfg.port),
            "--db" => cfg.db_path = it.next().map(std::path::PathBuf::from).unwrap_or_default(),
            "--token" => token = it.next().cloned(),
            "--no-auth" => no_auth = true,
            _ => {}
        }
    }
    (token, no_auth)
}

/// Opens the database, builds the services and the app state (the boot ticket replaces this with the full start-up).
async fn build_state(
    cfg: &Config,
    token: Option<String>,
    no_auth: bool,
) -> Result<Arc<AppState>, String> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let auth = resolve_auth(ResolveAuthOptions {
        token: token.as_deref(),
        no_auth,
        hostname: &cfg.host,
        home: None,
        env: &env,
        home_dir: std::env::var_os("HOME").map(std::path::PathBuf::from),
    })
    .map_err(|e| e.to_string())?;
    let proxy = load_proxy_config(env, read_route_table().as_deref()).map_err(|e| e.to_string())?;
    let devices = load_device_config(&env).map_err(|e| e.to_string())?;
    let db = Db::<ServerEvent>::open(&cfg.db_path)
        .await
        .map_err(|e| e.to_string())?;
    awm_db::migrations::run_migrations(db.pool())
        .await
        .map_err(|e| e.to_string())?;
    let services = Services::new(ServiceContext::new(db, EventBus::new())).start();
    if let Some(t) = &auth.token {
        services
            .get::<UsersService>()
            .ensure_bootstrap(t)
            .await
            .map_err(|e| e.to_string())?;
    }
    let log = logger("server");
    let (lines, warnings) = proxy_log_lines(&proxy);
    for l in lines.iter().chain([&limits_log_line(&cfg.limits)]) {
        log.info(l, json!({}));
    }
    for w in warnings {
        log.warn(&w, json!({}));
    }
    let static_dir = default_static_dir(env);
    Ok(Arc::new(AppState::new(
        services,
        cfg,
        AppOptions {
            auth,
            proxy,
            devices,
            static_dir,
            ..AppOptions::default()
        },
    )))
}

async fn serve(mut cfg: Config, args: &[String]) -> ExitCode {
    let log = logger("server");
    let (token, no_auth) = apply_flags(&mut cfg, args);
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
    let state = match build_state(&cfg, token, no_auth).await {
        Ok(s) => s,
        Err(e) => {
            log.error("cannot start", json!({"err": e}));
            return ExitCode::FAILURE;
        }
    };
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
    let result = axum::serve(
        listener,
        router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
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
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None | Some("serve") => serve(cfg, args.get(1..).unwrap_or_default()).await,
        Some("health") => health(&cfg),
        Some(other) => {
            eprintln!("unknown command: {other} (awm [serve] | awm health)");
            ExitCode::from(2)
        }
    }
}
