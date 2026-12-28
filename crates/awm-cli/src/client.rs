//! REST client side of the CLI commands (`cli/client.ts`): base URL / agent / token resolution, one `api_call`, the
//! injectable [`CliContext`], and the local-database mode (`open_local_db`) the admin commands use without a server.

use awm_core::auth::config::{awm_home, read_token_file, token_file_path};
use awm_db::sqlx::postgres::PgConnectOptions;
use awm_shared::model_d::ServerEvent;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_millis(5000);
pub const STATUS_TIMEOUT: Duration = Duration::from_millis(800);

type Sink = Arc<dyn Fn(&str) + Send + Sync>;

/// Everything a command touches outside its own logic; `from_process()` wires it to the process, tests build their own.
#[derive(Clone)]
pub struct CliContext {
    pub env: HashMap<String, String>,
    pub cwd: PathBuf,
    /// Terminal width for truncating titles (`None` = 100).
    pub columns: Option<usize>,
    pub home_dir: Option<PathBuf>,
    pub stdout: Sink,
    pub stderr: Sink,
}

impl CliContext {
    pub fn from_process() -> Self {
        use std::io::Write;
        Self {
            env: std::env::vars().collect(),
            cwd: std::env::current_dir().unwrap_or_default(),
            columns: std::env::var("COLUMNS").ok().and_then(|c| c.parse().ok()),
            home_dir: std::env::home_dir(),
            stdout: Arc::new(|t| {
                let _ = std::io::stdout().write_all(t.as_bytes());
            }),
            stderr: Arc::new(|t| {
                let _ = std::io::stderr().write_all(t.as_bytes());
            }),
        }
    }

    pub fn out(&self, text: &str) {
        (self.stdout)(text);
    }

    pub fn err(&self, text: &str) {
        (self.stderr)(text);
    }

    /// An environment variable; empty counts as unset (the `||` of the Node code).
    pub fn var(&self, name: &str) -> Option<&str> {
        self.env
            .get(name)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }
}

/// Options shared by every REST-based command (`--url --project --agent --token`).
#[derive(clap::Args, Debug, Clone, Default)]
pub struct CommonOptions {
    /// AWM server URL (env AWM_URL, default http://localhost:$AWM_PORT or 4000)
    #[arg(long, value_name = "url", allow_hyphen_values = true)]
    pub url: Option<String>,
    /// project (env AWM_PROJECT; default: by rootPath of the current directory, then its folder name)
    #[arg(long, value_name = "name|id", allow_hyphen_values = true)]
    pub project: Option<String>,
    /// API token of a server that requires one (env AWM_TOKEN, else ~/.awm/token)
    #[arg(long, value_name = "token", allow_hyphen_values = true)]
    pub token: Option<String>,
    /// act as this registered agent (env AWM_AGENT_ID); <agentId>.<secret> adds its credential (or env AWM_AGENT_SECRET)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub agent: Option<String>,
}

/// A user-facing failure: `message` goes to stderr; `exit_code` 1 = domain / HTTP error, 2 = usage or server
/// unreachable; `status` is the HTTP status of a failed request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliError {
    pub message: String,
    pub exit_code: u8,
    pub status: Option<u16>,
}

impl CliError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            exit_code: 1,
            status: None,
        }
    }

    pub fn usage(message: impl Into<String>) -> Self {
        Self {
            exit_code: 2,
            ..Self::new(message)
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliError {}

/// `--url` > `AWM_URL` > `http://127.0.0.1:${AWM_PORT ?? 4000}`; strips trailing `/` and `/mcp`.
pub fn resolve_base_url(opts: &CommonOptions, ctx: &CliContext) -> String {
    let raw = match opts.url.as_deref().filter(|u| !u.is_empty()) {
        Some(u) => u.to_string(),
        None => ctx.var("AWM_URL").map_or_else(
            || format!("http://127.0.0.1:{}", ctx.var("AWM_PORT").unwrap_or("4000")),
            str::to_string,
        ),
    };
    let t = raw.trim().trim_end_matches('/');
    t.strip_suffix("/mcp").unwrap_or(t).to_string()
}

/// `--agent` > `AWM_AGENT_ID`; `None` when neither is set (a human). Either may be `<agentId>.<secret>`.
pub fn resolve_agent_id(opts: &CommonOptions, ctx: &CliContext) -> Option<String> {
    let id = opts
        .agent
        .as_deref()
        .or_else(|| ctx.env.get("AWM_AGENT_ID").map(String::as_str))
        .unwrap_or("")
        .trim();
    (!id.is_empty()).then(|| id.to_string())
}

/// `--token` > `AWM_TOKEN` > the `$AWM_HOME/token` file; `None` when none is set (loopback servers need none).
pub fn resolve_token(opts: &CommonOptions, ctx: &CliContext) -> Option<String> {
    let explicit = opts
        .token
        .as_deref()
        .or_else(|| ctx.env.get("AWM_TOKEN").map(String::as_str))
        .unwrap_or("")
        .trim();
    if !explicit.is_empty() {
        return Some(explicit.to_string());
    }
    let env = |k: &str| ctx.var(k).map(str::to_string);
    read_token_file(&token_file_path(&awm_home(&env, ctx.home_dir.clone())))
        .ok()
        .flatten()
}

/// `AWM_AGENT_SECRET`, sent as `x-awm-agent-secret`.
pub fn resolve_agent_secret(ctx: &CliContext) -> Option<String> {
    ctx.env
        .get("AWM_AGENT_SECRET")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Method {
    #[default]
    Get,
    Post,
    Patch,
    Delete,
}

#[derive(Debug, Clone, Default)]
pub struct ApiRequest {
    pub method: Method,
    pub path: String,
    pub body: Option<Value>,
    /// Overrides the bound agent (the worker's slots).
    pub agent_id: Option<String>,
    pub agent_secret: Option<String>,
    pub timeout: Option<Duration>,
}

impl ApiRequest {
    pub fn get(path: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            ..Self::default()
        }
    }

    pub fn with(method: Method, path: impl Into<String>, body: Value) -> Self {
        Self {
            method,
            path: path.into(),
            body: Some(body),
            ..Self::default()
        }
    }
}

/// Bound client for one command run.
pub struct Api {
    pub base_url: String,
    pub agent_id: Option<String>,
    token: Option<String>,
    agent_secret: Option<String>,
    timeout: Duration,
    http: reqwest::Client,
}

impl Api {
    pub fn new(ctx: &CliContext, opts: &CommonOptions, timeout: Duration) -> Self {
        let agent_id = resolve_agent_id(opts, ctx);
        Self {
            base_url: resolve_base_url(opts, ctx),
            // Only with a bound agent: requests that name another agent pass their own secret.
            agent_secret: agent_id.as_ref().and_then(|_| resolve_agent_secret(ctx)),
            agent_id,
            token: resolve_token(opts, ctx),
            timeout,
            http: reqwest::Client::new(),
        }
    }

    /// One JSON request. Network failures and timeouts -> exit 2 with a start hint; HTTP errors -> exit 1 with the
    /// server's error text (401 -> a hint to set the token). Sends `x-awm-agent-id` / `-secret` and a bearer token.
    pub async fn call<T: DeserializeOwned>(&self, req: ApiRequest) -> Result<T, CliError> {
        let (agent_id, secret) = match req.agent_id {
            Some(id) => (Some(id), req.agent_secret),
            None => (self.agent_id.clone(), self.agent_secret.clone()),
        };
        let url = format!("{}{}", self.base_url, req.path);
        let mut r = self
            .http
            .request(
                match req.method {
                    Method::Get => reqwest::Method::GET,
                    Method::Post => reqwest::Method::POST,
                    Method::Patch => reqwest::Method::PATCH,
                    Method::Delete => reqwest::Method::DELETE,
                },
                &url,
            )
            .timeout(req.timeout.unwrap_or(self.timeout));
        if let Some(b) = &req.body {
            r = r.json(b);
        }
        if let Some(id) = &agent_id {
            r = r.header("x-awm-agent-id", id);
            if let Some(s) = &secret {
                r = r.header("x-awm-agent-secret", s);
            }
        }
        if let Some(t) = &self.token {
            r = r.bearer_auth(t);
        }
        let res = r.send().await.map_err(|_| {
            CliError::usage(format!(
                "AWM server not reachable at {} (start it with: awm serve)",
                self.base_url
            ))
        })?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            let why = if self.token.is_some() {
                "rejected the token"
            } else {
                "requires a token"
            };
            return Err(CliError {
                status: Some(401),
                ..CliError::new(format!(
                    "AWM server at {} {why}: set AWM_TOKEN or pass --token (the server keeps it in ~/.awm/token)",
                    self.base_url
                ))
            });
        }
        if !status.is_success() {
            return Err(CliError {
                status: Some(status.as_u16()),
                ..CliError::new(error_message(status.as_u16(), &text))
            });
        }
        serde_json::from_str(if text.is_empty() { "null" } else { &text }).map_err(|_| {
            CliError::new(format!(
                "Unexpected response from {url} (is this an AWM server?)"
            ))
        })
    }
}

/// `{error, details?}` -> `error` (plus the first validation issue); anything else -> `HTTP <status>`.
pub fn error_message(status: u16, text: &str) -> String {
    if let Ok(Value::Object(body)) = serde_json::from_str::<Value>(text)
        && let Some(Value::String(error)) = body.get("error")
    {
        if let Some(issue) = body
            .get("details")
            .and_then(|d| d.as_array())
            .and_then(|d| d.first())
            && let Some(msg) = issue.get("message").and_then(Value::as_str)
        {
            let path = issue
                .get("path")
                .and_then(Value::as_array)
                .filter(|p| !p.is_empty())
                .map(|p| {
                    let parts: Vec<String> = p
                        .iter()
                        .map(|s| s.as_str().map_or_else(|| s.to_string(), str::to_string))
                        .collect();
                    format!("{}: ", parts.join("."))
                })
                .unwrap_or_default();
            return format!("{error}: {path}{msg}");
        }
        return error.clone();
    }
    let tail: String = text.chars().take(200).collect();
    if tail.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}: {tail}")
    }
}

pub const NEEDS_DATABASE: &str = "awm needs a PostgreSQL database: set AWM_DATABASE_URL, e.g. AWM_DATABASE_URL=postgres://awm:password@localhost:5432/awm (see docs/DEPLOY.md).";
pub const SQLITE_REMOVED: &str = "SQLite is no longer supported; the last release with SQLite and `awm migrate-db` is main 302c74ee (image awm:last-sqlite on the board host).";

/// The database of `serve` and of every command that opens one: `AWM_DATABASE_URL`, nothing else. A caller that still
/// has a SQLite setup (`AWM_DB_PATH`, an `awm.db` in the data directory) is told the way out.
pub fn database_url(
    env: &dyn Fn(&str) -> Option<String>,
    data_dir: &Path,
) -> Result<String, CliError> {
    if let Some(url) = env("AWM_DATABASE_URL").filter(|u| awm_db::is_pg_url(u)) {
        return Ok(url);
    }
    let mut message = NEEDS_DATABASE.to_string();
    if env("AWM_DB_PATH").is_some_and(|p| !p.is_empty()) || data_dir.join("awm.db").exists() {
        message = format!("{message}\n{SQLITE_REMOVED}");
    }
    Err(CliError::new(message))
}

/// The data directory (token, VAPID keys, backups, logs): `AWM_HOME`, default `~/.awm`.
pub fn data_dir(ctx: &CliContext) -> PathBuf {
    awm_home(&|k| ctx.var(k).map(str::to_string), ctx.home_dir.clone())
}

/// The database as messages and logs name it: host and database, never the URL (it holds the password).
pub fn database_target(url: &str) -> String {
    match url.parse::<PgConnectOptions>() {
        // A password with an unescaped `/` ends up in the database name: then name nothing.
        Ok(o) if !o.get_database().unwrap_or_default().contains('@') => format!(
            "PostgreSQL {}/{}",
            o.get_host(),
            o.get_database().unwrap_or_default()
        ),
        _ => "PostgreSQL".into(),
    }
}

/// Local-database mode: opens the database directly (no server), for the commands that work on it
/// (`migrate`, `export`, `purge`, `user`, ...).
pub async fn open_local_db(url: &str) -> Result<awm_db::Db<ServerEvent>, CliError> {
    awm_db::Db::open(url)
        .await
        .map_err(|e| CliError::new(format!("cannot open the PostgreSQL database: {e}")))
}

/// Runs a command body and maps the outcome to an exit code (0 ok, the error's code, 1 for anything else).
pub async fn run_cli_command<F>(ctx: &CliContext, f: F) -> std::process::ExitCode
where
    F: std::future::Future<Output = Result<(), CliError>>,
{
    match f.await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            ctx.err(&format!("{}\n", e.message));
            std::process::ExitCode::from(e.exit_code)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(env: &[(&str, &str)]) -> CliContext {
        let mut c = CliContext::from_process();
        c.env = env
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        c.home_dir = Some("/nonexistent-awm-home".into());
        c
    }

    #[test]
    fn database_url_is_required_and_the_message_names_the_way_out() {
        let dir = std::env::temp_dir().join(format!("awm-resolve-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let of = |vars: &[(&str, &str)]| {
            let env = |k: &str| vars.iter().find(|v| v.0 == k).map(|v| v.1.to_string());
            database_url(&env, &dir).map_err(|e| e.message)
        };
        for vars in [
            &[][..],
            &[("AWM_DATABASE_URL", "")],
            &[("AWM_DATABASE_URL", "mysql://u:hunter2@h/d")],
        ] {
            assert_eq!(of(vars).unwrap_err(), NEEDS_DATABASE, "{vars:?}");
        }
        let gone = format!("{NEEDS_DATABASE}\n{SQLITE_REMOVED}");
        assert_eq!(of(&[("AWM_DB_PATH", "/x/awm.db")]).unwrap_err(), gone);
        assert!(
            std::fs::read_dir(&dir).unwrap().next().is_none(),
            "nothing is created"
        );
        std::fs::write(dir.join("awm.db"), "x").unwrap();
        assert_eq!(of(&[]).unwrap_err(), gone);
        // with a URL the leftovers do not matter
        let url = "postgres://h/d";
        let vars = [("AWM_DATABASE_URL", url), ("AWM_DB_PATH", "/x/awm.db")];
        assert_eq!(of(&vars).unwrap(), url);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn database_target_never_holds_the_password() {
        assert_eq!(
            database_target("postgres://awm:hunter2@db:5433/board"),
            "PostgreSQL db/board"
        );
        for url in [
            "postgres://awm:hun%40ter2@db/board",
            "postgres://awm:hunter2@ter2@db/board",
            "postgres://db/board?password=hunter2",
            "postgres://awm:12/hunter2@db/board",
            "postgres://awm:hunter2#@db/board",
        ] {
            let shown = database_target(url);
            assert!(!shown.contains("ter2"), "{url}: {shown}");
        }
    }

    #[test]
    fn base_url_precedence_and_trimming() {
        let none = CommonOptions::default();
        assert_eq!(resolve_base_url(&none, &ctx(&[])), "http://127.0.0.1:4000");
        assert_eq!(
            resolve_base_url(&none, &ctx(&[("AWM_PORT", "4100")])),
            "http://127.0.0.1:4100"
        );
        assert_eq!(
            resolve_base_url(&none, &ctx(&[("AWM_URL", "http://b:1/mcp/")])),
            "http://b:1"
        );
        let o = CommonOptions {
            url: Some("http://x:2/".into()),
            ..none
        };
        assert_eq!(
            resolve_base_url(&o, &ctx(&[("AWM_URL", "http://b:1")])),
            "http://x:2"
        );
    }

    #[test]
    fn agent_and_token_resolution() {
        let o = CommonOptions::default();
        assert_eq!(resolve_agent_id(&o, &ctx(&[])), None);
        assert_eq!(
            resolve_agent_id(&o, &ctx(&[("AWM_AGENT_ID", " a.b ")])).as_deref(),
            Some("a.b")
        );
        assert_eq!(resolve_token(&o, &ctx(&[])), None);
        assert_eq!(
            resolve_token(&o, &ctx(&[("AWM_TOKEN", "t")])).as_deref(),
            Some("t")
        );
    }

    /// One-shot HTTP server: answers the first request with `response` and returns the raw request text.
    async fn serve_once(response: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let h = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = s.read(&mut buf).await.unwrap();
            s.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&buf[..n]).to_lowercase()
        });
        (url, h)
    }

    #[tokio::test]
    async fn call_sends_headers_and_parses_json() {
        let (url, req) = serve_once("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 8\r\nconnection: close\r\n\r\n{\"a\":42}").await;
        let c = ctx(&[("AWM_AGENT_ID", "ag.sec"), ("AWM_TOKEN", "tok")]);
        let o = CommonOptions {
            url: Some(url),
            ..Default::default()
        };
        let api = Api::new(&c, &o, DEFAULT_TIMEOUT);
        let v: Value = api.call(ApiRequest::get("/api/x")).await.unwrap();
        assert_eq!(v["a"], 42);
        let sent = req.await.unwrap();
        assert!(sent.starts_with("get /api/x "), "{sent}");
        assert!(
            sent.contains("x-awm-agent-id: ag.sec") && sent.contains("authorization: bearer tok"),
            "{sent}"
        );
    }

    #[tokio::test]
    async fn call_maps_failures_to_exit_codes() {
        let (url, _) = serve_once("HTTP/1.1 404 Not Found\r\ncontent-length: 27\r\nconnection: close\r\n\r\n{\"error\":\"Task not found\"}   ").await;
        let o = CommonOptions {
            url: Some(url),
            ..Default::default()
        };
        let api = Api::new(&ctx(&[]), &o, DEFAULT_TIMEOUT);
        let e = api
            .call::<Value>(ApiRequest::get("/api/tasks/x"))
            .await
            .unwrap_err();
        assert_eq!(
            (e.message.as_str(), e.exit_code, e.status),
            ("Task not found", 1, Some(404))
        );
        // nothing listens on the port the closed listener had
        let dead = {
            let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            format!("http://{}", l.local_addr().unwrap())
        };
        let o = CommonOptions {
            url: Some(dead.clone()),
            ..Default::default()
        };
        let e = Api::new(&ctx(&[]), &o, DEFAULT_TIMEOUT)
            .call::<Value>(ApiRequest::get("/"))
            .await
            .unwrap_err();
        assert_eq!(e.exit_code, 2);
        assert_eq!(
            e.message,
            format!("AWM server not reachable at {dead} (start it with: awm serve)")
        );
    }

    #[test]
    fn error_texts() {
        assert_eq!(
            error_message(404, r#"{"error":"Task not found"}"#),
            "Task not found"
        );
        assert_eq!(
            error_message(
                400,
                r#"{"error":"Validation failed","details":[{"path":["a",0],"message":"bad"}]}"#
            ),
            "Validation failed: a.0: bad"
        );
        assert_eq!(error_message(502, "oops"), "HTTP 502: oops");
        assert_eq!(error_message(500, ""), "HTTP 500");
    }
}
