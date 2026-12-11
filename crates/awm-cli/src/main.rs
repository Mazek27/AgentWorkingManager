//! `awm`: the Rust binary. `awm [serve]` boots the server (start-up order of `server.ts`, graceful drain, leader lease,
//! event relay); `awm health` is the container healthcheck (the Rust image has no Node; ADR section 6.4). The other
//! commands come with the CLI ticket of the epic.

mod boot;

use awm_core::auth::config::{AuthConfig, ResolveAuthOptions, resolve_auth};
use awm_core::auth::devices_config::{device_config_log_lines, load_device_config};
use awm_core::config::Config;
use awm_core::error_capture::install_process_handlers;
use awm_core::event_relay::{
    EventRelayOptions, Outbox, attach_outbox, event_relay_enabled, start_event_relay,
};
use awm_core::events::EventBus;
use awm_core::leader::{LeaderLeaseOptions, process_holder_id, start_leader_lease};
use awm_core::log::logger;
use awm_core::net::is_loopback_host;
use awm_core::services::Services;
use awm_core::services::context::ServiceContext;
use awm_core::services::users::UsersService;
use awm_db::Db;
use awm_http::client_ip::{load_proxy_config, proxy_log_lines, read_route_table};
use awm_http::limits::limits_log_line;
use awm_http::static_files::default_static_dir;
use awm_http::{AppOptions, AppState, router};
use awm_shared::model_d::ServerEvent;
use boot::{Lifecycle, agent_auth_log_line, auth_log_lines, start_leader_loops, stop_leader_loops};
use serde_json::json;
use std::io::{IsTerminal, Read, Write};
use std::net::SocketAddr;
use std::net::TcpStream;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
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

/// What the start-up builds before the listener exists (`startServer` up to `serve()` in server.ts).
struct Boot {
    state: Arc<AppState>,
    db: Db<ServerEvent>,
    bus: EventBus,
    outbox: Option<Outbox>,
    auth: AuthConfig,
    /// Log lines after the auth ones, in server.ts order; `true` = warn level.
    lines: Vec<(bool, String)>,
}

/// Validates the environment (an invalid value stops the start before the database is opened), opens and migrates the
/// database, attaches the event outbox, builds the services and the app state.
async fn build_state(
    cfg: &Config,
    token: Option<String>,
    no_auth: bool,
    origin: &str,
) -> Result<Boot, String> {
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
    if cfg.tls.is_some() {
        return Err(
            "TLS (AWM_TLS_CERT / AWM_TLS_KEY) is not supported by the Rust server yet".into(),
        );
    }
    let db = Db::<ServerEvent>::open(&cfg.db_path)
        .await
        .map_err(|e| e.to_string())?;
    awm_db::migrations::run_migrations(db.pool())
        .await
        .map_err(|e| e.to_string())?;
    let log = logger("server");
    // Rollback to an older image: the newer release's migrations stay applied (CONTRACT "Migrations: expand/contract").
    if let Ok(unknown) = awm_db::migrations::unknown_migrations(db.pool()).await
        && !unknown.is_empty()
    {
        log.warn(
            &format!(
                "the database has migrations this server version does not know: {}; running anyway",
                unknown.join(", ")
            ),
            json!({"migrations": unknown}),
        );
    }
    let bus = EventBus::new();
    let outbox = event_relay_enabled(env("AWM_EVENT_RELAY").as_deref())
        .then(|| attach_outbox(&bus, &db, origin));
    let services = Services::new(ServiceContext::new(db.clone(), bus.clone())).start();
    if let Some(t) = &auth.token {
        services
            .get::<UsersService>()
            .ensure_bootstrap(t)
            .await
            .map_err(|e| e.to_string())?;
    }
    let mut lines = vec![(false, limits_log_line(&cfg.limits))];
    let agent_line = agent_auth_log_line(cfg.agent_auth);
    lines.push((agent_line.starts_with("WARNING"), agent_line.to_string()));
    let (proxy_lines, warnings) = proxy_log_lines(&proxy);
    lines.extend(proxy_lines.into_iter().map(|l| (false, l)));
    lines.extend(warnings.into_iter().map(|l| (true, l)));
    lines.extend(
        device_config_log_lines(&devices)
            .into_iter()
            .map(|l| (false, l)),
    );
    // Push and mail come with their tickets; until then both are off.
    lines.push((false, "push: Web Push off".into()));
    lines.push((false, "mail: off".into()));
    let static_dir = default_static_dir(env);
    let state = Arc::new(AppState::new(
        services,
        cfg,
        AppOptions {
            auth: auth.clone(),
            proxy,
            devices,
            static_dir,
            ..AppOptions::default()
        },
    ));
    Ok(Boot {
        state,
        db,
        bus,
        outbox,
        auth,
        lines,
    })
}

fn url_host(host: &str) -> String {
    if is_loopback_host(host) {
        "localhost".into()
    } else if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.into()
    }
}

/// Boot (CONTRACT "Graceful shutdown" and "Leader lease"): config, database, services, listener, leader lease, event
/// relay, start-up log; then SIGTERM / SIGINT drain: health says `draining` for the delay, the leader lease is handed
/// over, the listener stops accepting and open requests finish; what is open after the timeout is cut.
async fn serve(mut cfg: Config, args: &[String]) -> ExitCode {
    let log = logger("server");
    let (token, no_auth) = apply_flags(&mut cfg, args);
    for w in &cfg.warnings {
        log.warn(w, json!({}));
    }
    // Origin of this process's outbox rows; the relay poller skips rows with this origin.
    let origin = process_holder_id();
    let boot = match build_state(&cfg, token, no_auth, &origin).await {
        Ok(b) => b,
        Err(e) => {
            log.error("cannot start", json!({"err": e}));
            return ExitCode::FAILURE;
        }
    };
    let Boot {
        state,
        db,
        bus,
        outbox,
        auth,
        lines,
    } = boot;
    // Panics are logged and counted (`awm_unhandled_errors_total`); the process stays up like Node's handlers.
    let _hook = install_process_handlers(state.errors.clone());
    let listener = match tokio::net::TcpListener::bind((bind_host(&cfg.host), cfg.port)).await {
        Ok(l) => l,
        Err(e) => {
            log.error(
                "cannot bind",
                json!({"host": cfg.host, "port": cfg.port, "err": e.to_string()}),
            );
            db.pool().close().await;
            return ExitCode::FAILURE;
        }
    };
    let port = listener.local_addr().map_or(cfg.port, |a| a.port());
    let lifecycle = Lifecycle::new();
    let mut server = {
        let mut stop = lifecycle.shutdown();
        let app = router(state.clone()).into_make_service_with_connect_info::<SocketAddr>();
        tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let _ = stop.wait_for(|s| *s).await;
                })
                .await
        })
    };

    // The leader lease starts the background loops; the other instances wait for it.
    let started = Arc::new(AtomicBool::new(false));
    let (acquired, draining) = (started.clone(), state.clone());
    let lease = Arc::new(
        start_leader_lease(
            db.pool().clone(),
            LeaderLeaseOptions::new(
                Arc::new(move || {
                    if acquired.load(Ordering::SeqCst) {
                        logger("server").info(
                            "leader lease acquired: running the background loops",
                            json!({}),
                        );
                    }
                    start_leader_loops();
                }),
                Arc::new(move || {
                    if !draining.draining.load(Ordering::Relaxed) {
                        logger("server")
                            .info("leader lease lost: background loops stopped", json!({}));
                    }
                    stop_leader_loops();
                }),
            ),
        )
        .await,
    );
    started.store(true, Ordering::SeqCst);
    let metrics_lease = lease.clone();
    state.metrics.set_leader(move || metrics_lease.is_leader());
    if !lease.is_leader() {
        log.info(
            "another instance holds the leader lease: background loops wait for it",
            json!({}),
        );
    }
    // Cross-process live updates: rows other processes wrote to the outbox reach the bus; the leader prunes them.
    let relay = if outbox.is_some() {
        let l = lease.clone();
        let mut o = EventRelayOptions::new(origin);
        o.is_leader = Some(Arc::new(move || l.is_leader()));
        Some(start_event_relay(&bus, &db, o).await)
    } else {
        None
    };

    let url = format!("http://{}:{port}", url_host(&cfg.host));
    log.info(
        &format!(
            "AWM listening on {url}  (MCP: /mcp, UI: /, DB: {})",
            cfg.db_path.display()
        ),
        json!({"url": url, "db": cfg.db_path.display().to_string()}),
    );
    let tty = std::io::stdout().is_terminal();
    for l in auth_log_lines(&auth, &cfg.host, port, "http", tty) {
        if l.starts_with("WARNING") {
            log.warn(&l, json!({}));
        } else {
            log.info(&l, json!({}));
        }
    }
    for (warn, l) in &lines {
        if *warn {
            log.warn(l, json!({}));
        } else {
            log.info(l, json!({}));
        }
    }

    let (drain_delay, drain_timeout) = (
        Duration::from_millis(cfg.drain_delay_ms),
        Duration::from_millis(cfg.drain_timeout_ms),
    );
    let code = tokio::select! {
        r = &mut server => {
            let err = match r {
                Ok(Ok(())) => "listener ended".to_string(),
                Ok(Err(e)) => e.to_string(),
                Err(e) => e.to_string(),
            };
            log.error("server error", json!({"err": err}));
            ExitCode::FAILURE
        }
        _ = shutdown_signal() => {
            state.draining.store(true, Ordering::Relaxed);
            lease.release().await; // the other instance takes the loops over on its next renew
            log.info(
                "draining: /api/health answers 503; closing the listener",
                json!({"drainDelayMs": cfg.drain_delay_ms}),
            );
            tokio::time::sleep(drain_delay).await;
            lifecycle.stop(); // stops accepting; ends blocking MCP calls and closes WebSockets
            let finished = tokio::time::timeout(drain_timeout, &mut server).await.is_ok();
            server.abort();
            if finished {
                log.info("drained", json!({}));
            } else {
                log.warn(
                    &format!("drain timed out after {} ms: open requests cut", cfg.drain_timeout_ms),
                    json!({"drainTimeoutMs": cfg.drain_timeout_ms}),
                );
            }
            ExitCode::SUCCESS
        }
    };
    stop_leader_loops();
    if let Some(mut r) = relay {
        r.stop();
    }
    if let Some(o) = outbox {
        o.flush().await;
        o.detach();
    }
    db.pool().close().await;
    code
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
