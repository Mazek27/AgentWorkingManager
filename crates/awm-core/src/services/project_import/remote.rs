//! Remote import (`runRemote` of `project-import.ts`, CONTRACT "Export and import" -> "Remote import"): resolves the
//! remote project by id or name (`GET <url>/api/projects`), pulls its export
//! (`GET .../export/tasks?format=json`) and hands it to `run` as `awm-json`. The token is only ever sent to the
//! remote (never stored, logged or returned).
//!
//! `awm-core` has no HTTP client (the guarded client of the webhooks lives in `awm-integrations`), so the transport
//! is the [`RemoteFetch`] trait of the config, as Node's injectable `fetch`. The default is a STAND-IN that fails
//! like an unreachable host until the HTTP layer registers a client (no redirects followed, the response body
//! capped at `max_bytes` while it is read, one deadline for connect + body).

use super::plan::{cut, js_trim};
use crate::errors::AwmError;
use crate::webhooks::ssrf::{WebhookPolicy, blocked_reason, static_url_problem, target_of};
use awm_db::BoxFut;
use awm_shared::model_d::IdName;
use serde_json::Value;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

pub const REMOTE_IMPORT_TIMEOUT_MS: u64 = 30_000;
/// Listed remote project names in the "not found" error.
const REMOTE_NAMES_LISTED: usize = 20;

/// Outbound policy of a remote import: the other AWM is on the LAN by nature, so private / loopback targets are
/// allowed (also this server itself: a copy between two projects of one board); link-local / metadata addresses
/// stay blocked (`webhooks/ssrf.rs`).
const REMOTE_POLICY: WebhookPolicy = WebhookPolicy {
    allow_private: true,
    self_port: None,
};

/// What a remote answered (redirects are NOT followed).
#[derive(Debug, Clone)]
pub struct RemoteResponse {
    pub status: u16,
    /// `Location` header of a redirect.
    pub location: Option<String>,
    pub body: Vec<u8>,
}

/// `GET url` with `accept: application/json` and, when given, `authorization: Bearer <token>`, no redirects. The
/// error is the reason shown in "Remote AWM unreachable: <url> (<reason>)" (Node: `cause.code ?? message`).
pub trait RemoteFetch: Send + Sync {
    fn get<'a>(
        &'a self,
        url: &'a str,
        token: Option<&'a str>,
    ) -> BoxFut<'a, Result<RemoteResponse, String>>;
}

/// Name resolution of the remote host: every address of the name, or the error code (`ENOTFOUND`, ...).
pub trait Resolve: Send + Sync {
    fn lookup<'a>(&'a self, host: &'a str) -> BoxFut<'a, Result<Vec<String>, String>>;
}

/// STAND-IN (no HTTP client in awm-core): every request fails as an unreachable host.
struct NoHttpClient;

impl RemoteFetch for NoHttpClient {
    fn get<'a>(
        &'a self,
        _url: &'a str,
        _token: Option<&'a str>,
    ) -> BoxFut<'a, Result<RemoteResponse, String>> {
        Box::pin(async { Err("no HTTP client registered".to_string()) })
    }
}

struct SystemResolver;

impl Resolve for SystemResolver {
    fn lookup<'a>(&'a self, host: &'a str) -> BoxFut<'a, Result<Vec<String>, String>> {
        Box::pin(async move {
            tokio::net::lookup_host((host, 0))
                .await
                .map(|a| a.map(|s| s.ip().to_string()).collect())
                .map_err(|_| "ENOTFOUND".to_string())
        })
    }
}

/// Remote import transport and caps; every field injectable for tests.
#[derive(Clone, Default)]
pub struct RemoteImportConfig {
    pub fetch: Option<Arc<dyn RemoteFetch>>,
    pub resolve: Option<Arc<dyn Resolve>>,
    /// Hard deadline of each remote request (connect + body); default 30 s.
    pub timeout_ms: Option<u64>,
    /// Max bytes of the pulled export (the import body cap, `AWM_IMPORT_MAX_BYTES`); 0 = unlimited.
    pub max_bytes: usize,
}

/// The base URL of a remote AWM: http(s) only, no credentials, query / hash / trailing slashes / a `/mcp` suffix
/// dropped; the host checked against `REMOTE_POLICY` (an IP literal statically, a name through `resolve`: every
/// address must pass; the request itself resolves again, which an admin-chosen LAN target makes acceptable).
pub async fn remote_base(
    raw: &str,
    resolve: Option<&Arc<dyn Resolve>>,
) -> Result<String, AwmError> {
    let raw = js_trim(raw);
    if let Some(problem) = static_url_problem(raw, &REMOTE_POLICY) {
        return Err(AwmError::InvalidInput(format!("Remote URL: {problem}")));
    }
    let mut u =
        Url::parse(raw).map_err(|_| AwmError::InvalidInput("Remote URL: Invalid URL".into()))?;
    u.set_query(None);
    u.set_fragment(None);
    let path = u.path().trim_end_matches('/').to_string();
    let path = path.strip_suffix("/mcp").unwrap_or(&path).to_string();
    u.set_path(&path);
    let (host, port) = target_of(&u);
    let lower_host = host.to_lowercase();
    if host.parse::<IpAddr>().is_err()
        && lower_host != "localhost"
        && !lower_host.ends_with(".localhost")
    {
        let default = SystemResolver;
        let addresses = match resolve {
            Some(r) => r.lookup(&host).await,
            None => default.lookup(&host).await,
        }
        .map_err(|code| {
            AwmError::upstream(format!(
                "Remote AWM unreachable: cannot resolve {host} ({code})"
            ))
        })?;
        if addresses.is_empty() {
            return Err(AwmError::upstream(format!(
                "Remote AWM unreachable: no address for {host}"
            )));
        }
        for a in &addresses {
            if let Some(reason) = blocked_reason(a, port, &REMOTE_POLICY) {
                return Err(AwmError::InvalidInput(format!(
                    "Remote URL: {reason} (resolved from {host})"
                )));
            }
        }
    }
    Ok(u.to_string().trim_end_matches('/').to_string())
}

/// `GET <base><path>` as text with the bearer token, no redirects, a deadline and the size cap.
pub async fn remote_get(
    cfg: &RemoteImportConfig,
    base: &str,
    token: Option<&str>,
    path: &str,
) -> Result<String, AwmError> {
    let timeout_ms = cfg.timeout_ms.unwrap_or(REMOTE_IMPORT_TIMEOUT_MS);
    let shown = format!("{base}{}", path.split('?').next().unwrap_or(path));
    let default = NoHttpClient;
    let url = format!("{base}{path}");
    let token = token.filter(|t| !t.is_empty());
    let call = async {
        match &cfg.fetch {
            Some(f) => f.get(&url, token).await,
            None => default.get(&url, token).await,
        }
    };
    let res = match tokio::time::timeout(Duration::from_millis(timeout_ms), call).await {
        Err(_) => Err(format!("timeout after {timeout_ms} ms")),
        Ok(r) => r,
    }
    .map_err(|why| AwmError::upstream(format!("Remote AWM unreachable: {shown} ({why})")))?;
    if (300..400).contains(&res.status) {
        let to = res
            .location
            .as_deref()
            .map(|l| format!(" to {l}"))
            .unwrap_or_default();
        return Err(AwmError::upstream(format!(
            "Remote AWM redirected {shown}{to}: use the final URL"
        )));
    }
    if res.status == 401 {
        return Err(AwmError::upstream(
            "Remote AWM rejected the token (401): pass its AWM_TOKEN as \"token\"",
        ));
    }
    if res.status == 404 {
        return Err(AwmError::upstream(format!(
            "Remote AWM answered 404 for {shown}: is {base} an AWM board?"
        )));
    }
    if !(200..300).contains(&res.status) {
        return Err(AwmError::upstream(format!(
            "Remote AWM answered {} for {shown}",
            res.status
        )));
    }
    // The import cap also bounds a pulled file (a real client stops reading at the cap).
    if cfg.max_bytes > 0 && res.body.len() > cfg.max_bytes {
        return Err(AwmError::InvalidInput(format!(
            "Remote export {shown} is larger than the import cap ({} bytes; raise AWM_IMPORT_MAX_BYTES)",
            cfg.max_bytes
        )));
    }
    Ok(String::from_utf8_lossy(&res.body).into_owned())
}

/// The remote's `GET /api/projects` answer as `{id, name}` rows; anything else = not an AWM.
pub fn parse_remote_projects(text: &str, base: &str) -> Result<Vec<IdName>, AwmError> {
    let rows = serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| match v {
            Value::Array(a) => a
                .iter()
                .map(|p| {
                    Some(IdName {
                        id: p.get("id")?.as_str()?.to_string(),
                        name: p.get("name")?.as_str()?.to_string(),
                    })
                })
                .collect::<Option<Vec<_>>>(),
            _ => None,
        });
    rows.ok_or_else(|| {
        AwmError::upstream(format!(
            "Remote AWM did not answer with a project list: is {base} an AWM board?"
        ))
    })
}

/// The remote project by id, else by name (case-insensitive); unknown or ambiguous = 400 listing the names.
pub fn pick_remote_project(projects: &[IdName], r#ref: &str) -> Result<IdName, AwmError> {
    if let Some(p) = projects.iter().find(|p| p.id == r#ref) {
        return Ok(p.clone());
    }
    let wanted = js_trim(r#ref).to_lowercase();
    let by_name: Vec<&IdName> = projects
        .iter()
        .filter(|p| js_trim(&p.name).to_lowercase() == wanted)
        .collect();
    if by_name.len() == 1 {
        return Ok(by_name[0].clone());
    }
    if by_name.len() > 1 {
        return Err(AwmError::InvalidInput(format!(
            "Remote project \"{}\" is ambiguous ({} projects with that name): pass its id",
            r#ref,
            by_name.len()
        )));
    }
    let names: Vec<&str> = projects.iter().map(|p| p.name.as_str()).collect();
    let mut listed = names
        .iter()
        .take(REMOTE_NAMES_LISTED)
        .copied()
        .collect::<Vec<_>>()
        .join(", ");
    if names.len() > REMOTE_NAMES_LISTED {
        listed.push_str(&format!(", ... ({} projects)", names.len()));
    }
    Err(AwmError::InvalidInput(format!(
        "Remote project not found: \"{}\"{}",
        r#ref,
        if names.is_empty() {
            " (the remote has no projects)".to_string()
        } else {
            format!(" (available: {listed})")
        }
    )))
}

/// `exportedAt` of a pulled envelope (None when absent or unreadable; `run` reports a bad file itself).
pub fn exported_at_of(content: &str) -> Option<String> {
    serde_json::from_str::<Value>(content)
        .ok()?
        .get("exportedAt")?
        .as_str()
        .map(str::to_string)
}

/// JS `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `${project.name} @ ${new URL(base).host}`, cut to 300 characters.
pub fn remote_file_name(project: &IdName, base: &str) -> String {
    let host = Url::parse(base)
        .map(|u| {
            let h = u.host_str().unwrap_or("").to_string();
            match u.port() {
                Some(p) => format!("{h}:{p}"),
                None => h,
            }
        })
        .unwrap_or_default();
    cut(&format!("{} @ {host}", project.name), 300)
}
