//! The `awm` command tree (`cli.ts`): command names, flags and help of the Node CLI, in clap.
//!
//! One file per command group under `commands/`, all pre-declared: a command ticket fills its own
//! `commands/<group>.rs` (its clap `Args`, its `run`) and never edits this file (recipe: docs/plans/rust-cli-commands.md).

use crate::client::{NEEDS_DATABASE, SQLITE_REMOVED};
use crate::commands as c;
use awm_core::config::Config;
use awm_shared::model_a::AWM_PROTOCOL_VERSION;
use clap::{Args, CommandFactory, FromArgMatches, Parser, Subcommand};
use std::sync::LazyLock;

/// `awm --version`: `<server version> (protocol <n>)`.
static VERSION: LazyLock<String> = LazyLock::new(|| {
    format!(
        "{} (protocol {AWM_PROTOCOL_VERSION})",
        awm_core::util::SERVER_VERSION
    )
});

#[derive(Parser, Debug)]
#[command(
    name = "awm",
    about = "AgentWorkingManager: a local task board for Claude Code agents",
    arg_required_else_help = true
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand, Debug)]
pub enum Command {
    Serve(ServeArgs),
    Migrate(c::migrate::Args),
    /// Container healthcheck: exit 0 when GET /api/health?ready=1 on the configured port answers 200
    Health,
    Init(c::init::Args),
    Export(c::export::Args),
    Backup(c::backup::Args),
    BackupPrune(c::backup_prune::Args),
    Import(c::import::Args),
    Purge(c::purge::Args),
    BackfillLinks(c::backfill_links::Args),
    User(c::user::Args),
    Task(c::task::Args),
    Status(c::status::Args),
    Worker(c::worker::Args),
}

/// `awm serve` flags. Env fallbacks (`AWM_PORT`, `AWM_HOST`, `AWM_DATABASE_URL`, `AWM_TOKEN`, `AWM_AUTH`, `AWM_TLS_*`,
/// `AWM_PUSH`) are read by `Config`; a flag wins over the environment.
#[derive(Args, Debug, Default)]
#[command(
    about = "Start the AWM server (REST API, MCP endpoint and web UI) on the PostgreSQL database of AWM_DATABASE_URL"
)]
pub struct ServeArgs {
    /// port to listen on (env AWM_PORT, default 4000)
    #[arg(short = 'p', long, value_name = "n", value_parser = parse_port)]
    pub port: Option<u16>,
    /// interface to bind (env AWM_HOST, default 127.0.0.1)
    #[arg(long, value_name = "addr")]
    pub host: Option<String>,
    /// mark agents stale after this many silent minutes; 0 disables (env AWM_STALE_AFTER_MIN, default 15)
    #[arg(long, value_name = "min", env = "AWM_STALE_AFTER_MIN", value_parser = parse_stale_after)]
    pub stale_after: Option<u64>,
    /// archive done tasks untouched for this many days; 0 disables (env AWM_ARCHIVE_AFTER_DAYS, default 14)
    #[arg(long, value_name = "n", env = "AWM_ARCHIVE_AFTER_DAYS", value_parser = parse_archive_after_days)]
    pub archive_after_days: Option<u32>,
    /// API token for /api and /mcp (env AWM_TOKEN, else ~/.awm/token; generated there for a non-loopback --host)
    #[arg(long, value_name = "token")]
    pub token: Option<String>,
    /// turn token authentication off (env AWM_AUTH=off); anyone who can reach the port gets full access
    #[arg(long)]
    pub no_auth: bool,
    /// serve HTTPS with this PEM certificate (env AWM_TLS_CERT; needs --tls-key)
    #[arg(long, value_name = "file")]
    pub tls_cert: Option<String>,
    /// PEM private key for --tls-cert (env AWM_TLS_KEY)
    #[arg(long, value_name = "file")]
    pub tls_key: Option<String>,
    /// turn Web Push off (env AWM_PUSH=off)
    #[arg(long)]
    pub no_push: bool,
    /// open the UI in the default browser
    #[arg(long)]
    pub open: bool,
}

impl ServeArgs {
    /// Flags over the environment values already in `cfg`.
    pub fn apply(&self, cfg: &mut Config) -> Result<(), &'static str> {
        if let Some(h) = &self.host {
            cfg.host.clone_from(h);
        }
        if let Some(p) = self.port {
            cfg.port = p;
        }
        match (&self.tls_cert, &self.tls_key) {
            (None, None) => {}
            (Some(cert_file), Some(key_file)) => {
                cfg.tls = Some(awm_core::config::Tls {
                    cert_file: cert_file.clone(),
                    key_file: key_file.clone(),
                })
            }
            _ => return Err("awm serve: --tls-cert and --tls-key go together"),
        }
        Ok(())
    }
}

fn parse_port(v: &str) -> Result<u16, String> {
    v.trim()
        .parse::<u16>()
        .map_err(|_| "Port must be an integer 0-65535.".into())
}

/// Stale threshold in minutes -> ms. `0` disables staleness; anything else must be at least the 2-minute live window.
fn parse_stale_after(v: &str) -> Result<u64, String> {
    let min: f64 = v
        .trim()
        .parse()
        .ok()
        .filter(|m: &f64| m.is_finite() && *m >= 0.0)
        .ok_or("Stale threshold must be a number of minutes >= 0.")?;
    let ms = (min * 60_000.0).round() as u64;
    let live = awm_shared::model_d::AGENT_LIVE_WINDOW_MS;
    if ms != 0 && ms < live {
        return Err(format!(
            "Stale threshold must be 0 (off) or at least {} minutes.",
            live / 60_000
        ));
    }
    Ok(ms)
}

/// Archive threshold in whole days; `0` disables the archive sweep.
fn parse_archive_after_days(v: &str) -> Result<u32, String> {
    v.trim()
        .parse::<u32>()
        .ok()
        .filter(|d| *d <= 3650 && !v.trim().is_empty())
        .ok_or_else(|| {
            "Archive threshold must be an integer number of days 0-3650 (0 = off).".into()
        })
}

/// REST-client groups: a usage error exits 2 there (an unreachable server does too), 1 everywhere else (commander).
const USAGE_EXIT_2: [&str; 3] = ["task", "status", "worker"];

/// Exit code of a clap outcome (`0` = help / version).
fn exit_code(first: Option<&str>, clap_code: i32) -> u8 {
    match clap_code {
        0 => 0,
        _ if first.is_some_and(|a| USAGE_EXIT_2.contains(&a)) => 2,
        _ => 1,
    }
}

/// The message for `--db` (any command, before `--`) and `awm migrate-db`, which clap would call unknown.
fn removed_flag(args: &[String]) -> Option<String> {
    let used = args.first().is_some_and(|a| a == "migrate-db")
        || args
            .iter()
            .take_while(|a| *a != "--")
            .any(|a| a == "--db" || a.starts_with("--db="));
    used.then(|| {
        format!("`--db` and `awm migrate-db` were removed.\n{NEEDS_DATABASE}\n{SQLITE_REMOVED}")
    })
}

/// Parses `args` (without the program name). `Err` = the exit code, after help / version / the usage error was printed.
pub fn parse_from(args: &[String]) -> Result<Cli, u8> {
    if let Some(message) = removed_flag(args) {
        eprintln!("{message}");
        return Err(exit_code(args.first().map(String::as_str), 1));
    }
    let cmd = Cli::command().version(VERSION.as_str());
    let argv = std::iter::once("awm".to_string()).chain(args.iter().cloned());
    match cmd
        .try_get_matches_from(argv)
        .and_then(|m| Cli::from_arg_matches(&m))
    {
        Ok(cli) => Ok(cli),
        Err(e) => {
            let _ = e.print();
            Err(exit_code(args.first().map(String::as_str), e.exit_code()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn serve_flags_parse_and_apply() {
        let cli = parse_from(&args(&[
            "serve",
            "-p",
            "4100",
            "--host",
            "0.0.0.0",
            "--no-auth",
            "--no-push",
        ]))
        .unwrap();
        let Command::Serve(s) = cli.command else {
            panic!("serve")
        };
        let mut cfg = Config::from_env(|_| None, None).unwrap();
        s.apply(&mut cfg).unwrap();
        assert_eq!((cfg.port, cfg.host.as_str()), (4100, "0.0.0.0"));
        assert!(s.no_auth && s.no_push);
    }

    #[test]
    fn db_flag_and_migrate_db_are_refused_with_the_way_out() {
        for a in [
            &["serve", "--db", "/tmp/x.db"][..],
            &["export", "--db=/tmp/x.db"],
            &["user", "list", "--db", "x"],
            &["migrate-db", "--from", "x"],
        ] {
            let message = removed_flag(&args(a)).unwrap();
            assert!(message.contains("AWM_DATABASE_URL") && message.contains("302c74ee"));
            assert_eq!(parse_from(&args(a)).err(), Some(1), "{a:?}");
        }
        assert_eq!(removed_flag(&args(&["task", "add", "--", "--db"])), None);
        assert_eq!(removed_flag(&args(&["serve"])), None);
    }

    #[test]
    fn tls_flags_go_together() {
        let Command::Serve(s) = parse_from(&args(&["serve", "--tls-cert", "a"]))
            .unwrap()
            .command
        else {
            panic!("serve")
        };
        let mut cfg = Config::from_env(|_| None, None).unwrap();
        assert_eq!(
            s.apply(&mut cfg),
            Err("awm serve: --tls-cert and --tls-key go together")
        );
    }

    #[test]
    fn value_parsers_match_node() {
        assert!(parse_port("70000").is_err() && parse_port("0").is_ok());
        assert_eq!(parse_stale_after("0"), Ok(0));
        assert_eq!(parse_stale_after("15"), Ok(900_000));
        assert!(parse_stale_after("1").is_err() && parse_stale_after("-1").is_err());
        assert_eq!(parse_archive_after_days("0"), Ok(0));
        assert!(
            parse_archive_after_days("3651").is_err() && parse_archive_after_days("1.5").is_err()
        );
    }

    #[test]
    fn usage_errors_exit_1_or_2_like_commander() {
        assert_eq!(parse_from(&args(&["--version"])).err(), Some(0));
        assert_eq!(parse_from(&args(&["nope"])).err(), Some(1));
        assert_eq!(parse_from(&args(&["serve", "--port", "x"])).err(), Some(1));
        assert_eq!(exit_code(Some("task"), 2), 2);
        assert_eq!(exit_code(Some("serve"), 2), 1);
        assert_eq!(parse_from(&args(&[])).err(), Some(1));
    }

    #[test]
    fn every_node_command_is_declared() {
        let cmd = Cli::command();
        let names: Vec<&str> = cmd.get_subcommands().map(clap::Command::get_name).collect();
        for n in [
            "serve",
            "migrate",
            "init",
            "export",
            "backup",
            "backup-prune",
            "import",
            "purge",
            "backfill-links",
            "user",
            "task",
            "status",
            "worker",
        ] {
            assert!(names.contains(&n), "{n} missing");
        }
    }
}
