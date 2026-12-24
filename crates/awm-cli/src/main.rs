//! `awm`: the Rust binary. `awm [serve]` boots the server (start-up order of `server.ts`, graceful drain, leader lease,
//! event relay); `awm health` is the container healthcheck (the Rust image has no Node; ADR section 6.4). The command
//! tree is `cli.rs`, the other commands live in `commands/` (one file per group).

mod boot;
mod cli;
#[allow(dead_code)] // shared by the command tickets that follow
mod client;
mod commands;
#[allow(dead_code)] // shared by the command tickets that follow
mod format;
#[cfg(test)]
mod golden_tests;
mod mail_boot;
mod push_boot;
mod remote_fetch;
#[allow(dead_code)] // shared by the command tickets that follow
mod resolve;
mod tls;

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
use awm_core::services::agent_auth::AgentAuthConfig;
use awm_core::services::agent_cost::{AgentCostConfig, effective_model_prices};
use awm_core::services::agents::{AgentsConfig, inbox_backlog_minutes};
use awm_core::services::budget::BudgetConfig;
use awm_core::services::changelog::ChangelogConfig;
use awm_core::services::commit_meta::MemoryRatePause;
use awm_core::services::context::ServiceContext;
use awm_core::services::digest::DigestConfig;
use awm_core::services::mail::MailServiceConfig;
use awm_core::services::metrics::{EffectivePrices, MetricsConfig};
use awm_core::services::project_import::RemoteImportConfig;
use awm_core::services::server_settings::ServerSettingsDefaults;
use awm_core::services::users::UsersService;
use awm_core::services::webhooks::{WebhooksConfig, WebhooksService, WebhooksSettings};
use awm_core::webhooks::ssrf::WebhookPolicy;
use awm_db::Db;
use awm_http::client_ip::{
    guard_default_gateway, load_proxy_config, proxy_log_lines, read_route_table,
};
use awm_http::limits::limits_log_line;
use awm_http::runtimes::GithubRuntime;
use awm_http::static_files::default_static_dir;
use awm_http::{AppOptions, AppState, router};
use awm_integrations::dispatcher::{DispatcherOptions, WebhookDispatcher};
use awm_integrations::github::{GithubClient, GithubClientOptions};
use awm_integrations::mail::config::parse_mail_config;
use awm_jobs::backup::{read_backup_status, resolve_backup_config};
use awm_jobs::sweepers::{maintenance_interval_ms, message_retention_days};
use awm_jobs::{Jobs, JobsConfig, JobsDeps, system_clock};
use awm_shared::model_d::ServerEvent;
use axum::serve::ListenerExt;
use boot::{Lifecycle, agent_auth_log_line, auth_log_lines, github_enabled};
use cli::{Command, ServeArgs};
use client::CliContext;
use serde_json::json;
use std::io::{IsTerminal, Read, Write};
use std::net::SocketAddr;
use std::net::TcpStream;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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

/// Best effort: the UI in the default browser (`--open`).
fn open_browser(url: &str) {
    let (bin, args): (&str, Vec<&str>) = if cfg!(windows) {
        ("cmd", vec!["/c", "start", "\"\"", url])
    } else if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else {
        ("xdg-open", vec![url])
    };
    let _ = std::process::Command::new(bin)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

/// What the start-up builds before the listener exists (`startServer` up to `serve()` in server.ts).
struct Boot {
    state: Arc<AppState>,
    /// `--tls-cert` / `--tls-key`; `None` = plain HTTP.
    tls: Option<tokio_rustls::TlsAcceptor>,
    db: Db<ServerEvent>,
    bus: EventBus,
    outbox: Option<Outbox>,
    auth: AuthConfig,
    /// SMTP settings and transport (`AWM_SMTP_URL`); `None` = mail off.
    mail: Option<mail_boot::MailBoot>,
    /// The Web Push sender (`None` = push off); stopped on shutdown.
    push: Option<awm_integrations::push::sender::PushSender>,
    /// Log lines after the auth ones, in server.ts order; `true` = warn level.
    lines: Vec<(bool, String)>,
}

/// Validates the environment (an invalid value stops the start before the database is opened), opens and migrates the
/// database, attaches the event outbox, builds the services and the app state.
async fn build_state(cfg: &Config, args: &ServeArgs, origin: &str) -> Result<Boot, String> {
    let (token, no_auth) = (args.token.clone(), args.no_auth);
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
    let mut proxy =
        load_proxy_config(env, read_route_table().as_deref()).map_err(|e| e.to_string())?;
    guard_default_gateway(&mut proxy, env);
    let devices = load_device_config(&env).map_err(|e| e.to_string())?;
    let mail = parse_mail_config(&env)?
        .map(mail_boot::MailBoot::new)
        .transpose()?;
    let tls = cfg.tls.as_ref().map(tls::load).transpose()?;
    // A PostgreSQL URL wins over the SQLite file.
    let database = env("AWM_DATABASE_URL")
        .filter(|s| !s.is_empty())
        .map_or_else(|| cfg.db_path.clone(), std::path::PathBuf::from);
    let db = Db::<ServerEvent>::open(&database)
        .await
        .map_err(|e| e.to_string())?;
    db.migrate().await.map_err(|e| e.to_string())?;
    let log = logger("server");
    // Rollback to an older image: the newer release's migrations stay applied (CONTRACT "Migrations: expand/contract").
    if let Ok(unknown) = db.unknown_migrations().await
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
    // `--stale-after` / `--archive-after-days` are the defaults of the stored board settings (CONTRACT "Server config").
    let mut defaults = ServerSettingsDefaults::default();
    let mut agents = AgentsConfig::default();
    if let Some(ms) = args.stale_after {
        defaults.stale_after_ms = ms;
        agents = AgentsConfig::with_stale_after_ms(ms as i64);
    }
    if let Some(days) = args.archive_after_days {
        defaults.archive_after_days = days;
    }
    agents.inbox_backlog_minutes = Some(inbox_backlog_minutes(
        env("AWM_INBOX_BACKLOG_MINUTES").as_deref(),
    ));
    // `AWM_MODEL_PRICES` (getModelPrices): one table for every cost figure; invalid = a warning and the defaults.
    let (prices, prices_from_env) =
        effective_model_prices(env("AWM_MODEL_PRICES").as_deref(), |m| {
            log.warn(m, json!({}));
        });
    let services = Services::new(ServiceContext::new(db.clone(), bus.clone()))
        .with_config(AgentCostConfig {
            prices: Some(prices.clone()),
        })
        .with_config(BudgetConfig {
            prices: Some(prices.clone()),
        })
        .with_config(ChangelogConfig {
            prices: Some(prices.clone()),
        })
        .with_config(DigestConfig {
            prices: Some(prices.clone()),
            ..DigestConfig::default()
        })
        .with_config(MetricsConfig {
            prices: Some(EffectivePrices::new(prices, prices_from_env)),
        })
        .with_config(RemoteImportConfig {
            fetch: Some(Arc::new(remote_fetch::ReqwestFetch::new(
                cfg.limits.import_max_bytes as usize,
            )?)),
            max_bytes: cfg.limits.import_max_bytes as usize,
            ..RemoteImportConfig::default()
        })
        .with_config(defaults)
        .with_config(agents)
        .with_config(AgentAuthConfig {
            // Two enums of the same name: the config's and the shared model's.
            mode: Some(match cfg.agent_auth {
                awm_core::config::AgentAuthMode::Off => awm_shared::model_a::AgentAuthMode::Off,
                awm_core::config::AgentAuthMode::Warn => awm_shared::model_a::AgentAuthMode::Warn,
                awm_core::config::AgentAuthMode::On => awm_shared::model_a::AgentAuthMode::On,
            }),
            ..AgentAuthConfig::default()
        })
        .with_config(MailServiceConfig {
            enabled: cfg.email_enabled,
            ..MailServiceConfig::default()
        })
        .with_config(WebhooksConfig {
            settings: WebhooksSettings {
                allow_private: cfg.webhook_allow_private,
                self_port: None,
                public_url: cfg.public_url.clone(),
            },
            ..WebhooksConfig::default()
        })
        .start();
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
    let push = (!args.no_push)
        .then(|| push_boot::start(&state, &state.runtimes.db_path))
        .flatten();
    lines.push((
        false,
        if push.is_some() {
            "push: Web Push on (VAPID keys loaded)"
        } else {
            "push: Web Push off"
        }
        .into(),
    ));
    lines.push((
        false,
        mail.as_ref()
            .map_or_else(|| "mail: off".to_string(), mail_boot::MailBoot::log_line),
    ));
    Ok(Boot {
        state,
        tls,
        db,
        bus,
        outbox,
        auth,
        mail,
        push,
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
async fn serve(mut cfg: Config, args: ServeArgs) -> ExitCode {
    let log = logger("server");
    if let Err(e) = args.apply(&mut cfg) {
        eprintln!("{e}");
        return ExitCode::FAILURE;
    }
    for w in &cfg.warnings {
        log.warn(w, json!({}));
    }
    // Origin of this process's outbox rows; the relay poller skips rows with this origin.
    let origin = process_holder_id();
    let boot = match build_state(&cfg, &args, &origin).await {
        Ok(b) => b,
        Err(e) => {
            log.error("cannot start", json!({"err": e}));
            return ExitCode::FAILURE;
        }
    };
    let Boot {
        state,
        tls,
        db,
        bus,
        outbox,
        auth,
        mail,
        push,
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
    state.ws.set_shutdown(lifecycle.shutdown());
    let scheme = if tls.is_some() { "https" } else { "http" };
    let mut stop = lifecycle.shutdown();
    let stopped = async move {
        let _ = stop.wait_for(|s| *s).await;
    };
    let app = router(state.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let mut server = match tls {
        None => tokio::spawn(
            axum::serve(listener, app)
                .with_graceful_shutdown(stopped)
                .into_future(),
        ),
        Some(acceptor) => match tls::listen(listener, acceptor) {
            Ok(l) => tokio::spawn(
                // `tap_io` is what gives a custom listener its `ConnectInfo<SocketAddr>`.
                axum::serve(l.tap_io(|_| {}), app)
                    .with_graceful_shutdown(stopped)
                    .into_future(),
            ),
            Err(e) => {
                log.error("cannot listen", json!({"err": e.to_string()}));
                db.pool().close().await;
                return ExitCode::FAILURE;
            }
        },
    };

    // The leader-only loops (sweepers, schedulers, backups, the webhook dispatcher). The listener is bound, so the
    // port is known: the dispatcher's SSRF policy blocks AWM's own port and the webhook links point at this URL.
    let url = format!("{scheme}://{}:{port}", url_host(&cfg.host));
    let public_url = cfg.public_url.clone().unwrap_or_else(|| url.clone());
    // Rows are leased, so every instance sends, not only the leader.
    let mail_dispatcher = mail
        .as_ref()
        .map(|m| mail_boot::start(&state, m, public_url.clone()));
    let services = state.services.clone();
    let webhooks = services.get::<WebhooksService>();
    webhooks.update_settings(|s| {
        s.self_port = Some(port);
        s.public_url = Some(public_url);
    });
    let policy = Arc::new(Mutex::new(WebhookPolicy {
        allow_private: cfg.webhook_allow_private,
        self_port: Some(port),
    }));
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let github = Arc::new(GithubClient::new(GithubClientOptions {
        enabled: github_enabled(&cfg.host, &auth, env("AWM_GITHUB_REMOTE").as_deref()),
        ..GithubClientOptions::default()
    }));
    let rate_pause = Arc::new(MemoryRatePause::default());
    state.runtimes.set_github(GithubRuntime {
        client: github.clone(),
        pause: rate_pause.clone(),
    });
    let backup_env = awm_jobs::backup::process_env_fn();
    let backup = resolve_backup_config(&cfg.db_path, &*backup_env, &mut |m| {
        log.warn(m, json!({"sweeper": "backup"}));
    });
    {
        // `/api/health/details` `backup`: read on demand (lease row + state file), like Node's readBackupStatus.
        let (db, path, cfg, env) = (
            db.clone(),
            cfg.db_path.clone(),
            backup.clone(),
            backup_env.clone(),
        );
        state.runtimes.set_backup_status(Box::new(move || {
            let handle = tokio::runtime::Handle::current();
            tokio::task::block_in_place(|| {
                handle.block_on(read_backup_status(&db, &path, &cfg, &*env))
            })
        }));
    }
    let dispatcher = WebhookDispatcher::new(webhooks, bus.clone(), DispatcherOptions::new(policy));
    state
        .runtimes
        .set_webhook_dispatcher(Arc::new(dispatcher.clone()));
    let jobs = Arc::new(Jobs::new(
        JobsDeps {
            services: services.clone(),
            db: db.clone(),
            metrics: state.metrics.clone(),
            github,
            rate_pause,
            dispatcher: Some(dispatcher),
        },
        JobsConfig {
            db_path: cfg.db_path.clone(),
            holder: origin.clone(),
            clock: system_clock(),
            message_retention_days: message_retention_days(
                env("AWM_MESSAGE_RETENTION_DAYS").as_deref(),
            ),
            maintenance_every_ms: maintenance_interval_ms(env("AWM_MAINTENANCE_HOURS").as_deref()),
            backup,
            env: backup_env,
        },
    ));

    // The leader lease starts the background loops; the other instances wait for it.
    let started = Arc::new(AtomicBool::new(false));
    let (acquired, draining) = (started.clone(), state.clone());
    let (start_jobs, stop_jobs) = (jobs.clone(), jobs.clone());
    let lease = Arc::new(
        start_leader_lease(
            db.pool(),
            LeaderLeaseOptions::new(
                Arc::new(move || {
                    if acquired.load(Ordering::SeqCst) {
                        logger("server").info(
                            "leader lease acquired: running the background loops",
                            json!({}),
                        );
                    }
                    start_jobs.start();
                }),
                Arc::new(move || {
                    if !draining.draining.load(Ordering::Relaxed) {
                        logger("server")
                            .info("leader lease lost: background loops stopped", json!({}));
                    }
                    stop_jobs.stop();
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

    log.info(
        &format!(
            "AWM listening on {url}  (MCP: /mcp, UI: /, DB: {})",
            cfg.db_path.display()
        ),
        json!({"url": url, "db": cfg.db_path.display().to_string()}),
    );
    if args.open {
        open_browser(&url);
    }
    let tty = std::io::stdout().is_terminal();
    for l in auth_log_lines(&auth, &cfg.host, port, scheme, tty) {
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
    if let Some(p) = &push {
        p.stop().await;
    }
    if let Some(m) = &mail_dispatcher {
        m.stop().await;
    }
    jobs.shutdown().await;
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
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let cli = match cli::parse_from(&argv) {
        Ok(c) => c,
        Err(code) => return ExitCode::from(code),
    };
    let ctx = CliContext::from_process();
    // The server and the health probe read the environment; the other commands report their own errors.
    let config = || {
        Config::from_process_env().map_err(|e| {
            eprintln!("{e}");
            ExitCode::FAILURE
        })
    };
    match cli.command {
        Command::Serve(a) => match config() {
            Ok(cfg) => serve(cfg, a).await,
            Err(code) => code,
        },
        Command::Health => match config() {
            Ok(cfg) => health(&cfg),
            Err(code) => code,
        },
        Command::Migrate(a) => commands::migrate::run(a, &ctx).await,
        Command::MigrateDb(a) => commands::migrate_db::run(a, &ctx).await,
        Command::Init(a) => commands::init::run(a, &ctx).await,
        Command::Export(a) => commands::export::run(a, &ctx).await,
        Command::Backup(a) => commands::backup::run(a, &ctx).await,
        Command::BackupPrune(a) => commands::backup_prune::run(a, &ctx).await,
        Command::Import(a) => commands::import::run(a, &ctx).await,
        Command::Purge(a) => commands::purge::run(a, &ctx).await,
        Command::BackfillLinks(a) => commands::backfill_links::run(a, &ctx).await,
        Command::User(a) => commands::user::run(a, &ctx).await,
        Command::Task(a) => commands::task::run(a, &ctx).await,
        Command::Status(a) => commands::status::run(a, &ctx).await,
        Command::Worker(a) => commands::worker::run(a, &ctx).await,
    }
}
