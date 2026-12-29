//! The board's REST client (`lib.mjs`: ApiError, errorText, api, isUnknownAgent). It does what Node's `fetch` does
//! where the board can tell: no proxy from the environment, redirects as fetch follows them, one timeout for the whole
//! call, no body size limit.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use ureq::http::{HeaderMap, HeaderValue, Request as HttpRequest, Response};
use ureq::tls::TlsConfig;
use ureq::{Agent, Body};

use crate::{env, js};

pub const API_TIMEOUT_MS: u64 = 3000;
const MAX_REDIRECTS: u32 = 20;

/// Set once a request of this run got any HTTP response: the hook then replays the outbox.
static SERVER_RESPONDED: AtomicBool = AtomicBool::new(false);

pub fn server_responded() -> bool {
    SERVER_RESPONDED.load(Ordering::Relaxed)
}

/// The https origin a request of this run was redirected to from http on the same host.
static HTTPS_UPGRADE: OnceLock<String> = OnceLock::new();

pub fn https_upgrade() -> Option<&'static str> {
    HTTPS_UPGRADE.get().map(String::as_str)
}

/// What `init` of the JavaScript `api()` carried besides the method.
#[derive(Debug, Clone)]
pub struct Request {
    /// A string is sent as it is, anything else as JSON.
    pub body: Option<Value>,
    pub headers: Vec<(String, String)>,
    pub timeout_ms: u64,
}

impl Default for Request {
    fn default() -> Self {
        Request {
            body: None,
            headers: Vec::new(),
            timeout_ms: API_TIMEOUT_MS,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// `ApiError`: the board answered with an error status.
    Api {
        status: u16,
        message: String,
        retry_after: Option<String>,
    },
    /// Network, timeout, bad JSON.
    Other(String),
}

impl Error {
    /// The HTTP status of an `ApiError`.
    pub fn status(&self) -> Option<u16> {
        match self {
            Error::Api { status, .. } => Some(*status),
            Error::Other(_) => None,
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Api { message, .. } | Error::Other(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

/// A state file that could not be written ends a hook body like any other error.
impl From<std::io::Error> for Error {
    fn from(err: std::io::Error) -> Self {
        Error::Other(err.to_string())
    }
}

/// An inbox / heartbeat call naming an unknown agent (not an old server's route 404).
pub fn is_unknown_agent(err: &Error) -> bool {
    matches!(err, Error::Api { status: 404, message, .. } if message.contains("Agent not found"))
}

// Deprecated only for lacking post-quantum key exchange; the alternative is aws-lc, which needs a C toolchain and space.
#[allow(deprecated)]
static AGENT: LazyLock<Agent> = LazyLock::new(|| {
    let tls = TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build();
    Agent::config_builder()
        .proxy(None)
        .http_status_as_error(false)
        // Followed here: ureq's rules differ from fetch's.
        .max_redirects(0)
        .user_agent("node")
        .tls_config(tls)
        .build()
        .new_agent()
});

fn set(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    headers.retain(|(n, _)| !n.eq_ignore_ascii_case(name));
    headers.push((name.to_owned(), value.to_owned()));
}

/// A header value as fetch sends it: trimmed, one byte per character. The value itself never goes into the error.
fn header_value(name: &str, value: &str) -> Result<HeaderValue, Error> {
    let bytes: Option<Vec<u8>> = value
        .trim_matches(['\t', '\n', '\r', ' '])
        .chars()
        .map(|c| u8::try_from(c).ok())
        .collect();
    bytes
        .and_then(|b| HeaderValue::from_bytes(&b).ok())
        .ok_or_else(|| Error::Other(format!("invalid header value for {name}")))
}

fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    let all: Vec<String> = headers
        .get_all(name)
        .iter()
        .map(|v| v.as_bytes().iter().map(|&b| b as char).collect())
        .collect();
    (!all.is_empty()).then(|| all.join(", "))
}

/// `http(s)://authority` and the rest of an URL.
fn split_url(url: &str) -> Option<(&str, &str)> {
    let start = url.find("://")? + 3;
    let scheme = &url[..start - 3];
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let end = url[start..]
        .find(['/', '?', '#'])
        .map_or(url.len(), |i| start + i);
    Some(url.split_at(end))
}

/// The URL as `new URL` would send it: no fragment, and what may not stand in a path or query percent-encoded.
fn encode_url(url: &str) -> Option<String> {
    let url = url
        .trim_matches(|c: char| c <= ' ')
        .replace(['\t', '\n', '\r'], "");
    let (origin, rest) = split_url(&url)?;
    let mut out = origin.to_owned();
    let mut query = false;
    for b in rest.split('#').next().unwrap_or_default().bytes() {
        // The path and query percent-encode sets of the URL standard.
        let set: &[u8] = if query { b"\"<>'" } else { b"\"<>`{}^" };
        if b <= b' ' || b >= 0x7f || set.contains(&b) {
            out.push_str(&format!("%{b:02X}"));
        } else {
            out.push(b as char);
        }
        query |= b == b'?';
    }
    Some(out)
}

/// Scheme, host and port: what decides whether a redirect keeps `authorization`.
fn origin_of(url: &str) -> String {
    let origin = split_url(url).map_or("", |(o, _)| o).to_ascii_lowercase();
    let default = if origin.starts_with("https:") {
        ":443"
    } else {
        ":80"
    };
    origin.strip_suffix(default).unwrap_or(&origin).to_owned()
}

fn host_of(url: &str) -> &str {
    let authority = split_url(url).map_or("", |(o, _)| o);
    let authority = authority.split_once("://").map_or("", |(_, a)| a);
    let host = authority.rsplit('@').next().unwrap_or_default();
    match host.rfind(':') {
        // Not a colon inside a `[...]` IPv6 address.
        Some(at) if !host[at..].contains(']') => &host[..at],
        _ => host,
    }
}

/// The https origin a `location` header names when it only moves the board, configured as `board` (http), to https on
/// the same host. Shown to the user, so it is built from the checked host and port, never copied.
fn upgraded_origin(board: &str, location: &str) -> Option<String> {
    let odd = |c: char| c == '\\' || c.is_whitespace() || c.is_control();
    let scheme = location.get(..8)?;
    if !origin_of(board).starts_with("http://")
        || !scheme.eq_ignore_ascii_case("https://")
        || location.contains(odd)
    {
        return None;
    }
    let authority = location[8..].split(['/', '?', '#']).next()?;
    let host = host_of(location);
    let plain = |c: char| c.is_ascii_alphanumeric() || "-.:[]".contains(c);
    if host.is_empty()
        || !authority.chars().all(plain)
        || !host.eq_ignore_ascii_case(host_of(board))
    {
        return None;
    }
    let port = match authority.strip_prefix(host)? {
        "" | ":" | ":443" => String::new(),
        port => format!(":{}", port.strip_prefix(':')?.parse::<u16>().ok()?),
    };
    Some(format!("https://{}{port}", host.to_ascii_lowercase()))
}

/// A `location` header against the URL that answered with it.
// shortcut: `.` / `..` segments of a relative location are sent as they are; the board never writes one.
fn resolve(base: &str, location: &str) -> Option<String> {
    let (origin, rest) = split_url(base)?;
    let path = rest.split('?').next().unwrap_or_default();
    let url = if split_url(location).is_some() {
        location.to_owned()
    } else if location.starts_with("//") {
        format!("{}:{location}", origin.split(':').next()?)
    } else if location.starts_with('/') {
        format!("{origin}{location}")
    } else if location.starts_with('?') {
        format!("{origin}{path}{location}")
    } else if location.is_empty() || location.starts_with('#') {
        base.to_owned()
    } else {
        let dir = path.rfind('/').map_or("", |i| &path[..i]);
        format!("{origin}{dir}/{location}")
    };
    encode_url(&url)
}

/// Sends the request and follows redirects; the whole of it, body included, ends at `deadline`.
fn send(
    mut method: String,
    mut url: String,
    mut headers: Vec<(String, String)>,
    mut body: Option<String>,
    deadline: Instant,
) -> Result<Response<Body>, Error> {
    for hop in 0..=MAX_REDIRECTS {
        let mut request = HttpRequest::builder()
            .method(method.as_str())
            .uri(url.as_str());
        for (name, value) in &headers {
            request = request.header(name.as_str(), header_value(name, value)?);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(failed(deadline));
        }
        let payload = matches!(method.as_str(), "POST" | "PUT" | "PATCH");
        let response = match &body {
            // An empty payload is still sent with `content-length: 0`, as fetch does.
            None if !payload => request.body(()).map(|r| {
                let r = AGENT
                    .configure_request(r)
                    .timeout_global(Some(left))
                    .build();
                AGENT.run(r)
            }),
            body => request
                .body(body.as_deref().unwrap_or_default().as_bytes())
                .map(|r| {
                    let r = AGENT
                        .configure_request(r)
                        .timeout_global(Some(left))
                        .allow_non_standard_methods(true)
                        .build();
                    AGENT.run(r)
                }),
        };
        let response = response
            .map_err(|_| failed(deadline))?
            .map_err(|_| failed(deadline))?;
        let status = response.status().as_u16();
        let location = matches!(status, 301 | 302 | 303 | 307 | 308)
            .then(|| response.headers().get("location"))
            .flatten();
        let Some(location) = location else {
            return Ok(response);
        };
        if hop == MAX_REDIRECTS {
            break;
        }
        let location = String::from_utf8_lossy(location.as_bytes());
        let next = resolve(&url, &location).ok_or_else(|| failed(deadline))?;
        if (matches!(status, 301 | 302) && method == "POST")
            || (status == 303 && method != "GET" && method != "HEAD")
        {
            method = "GET".to_owned();
            body = None;
            headers.retain(|(n, _)| !n.eq_ignore_ascii_case("content-type"));
        }
        if let Some(https) = upgraded_origin(&env::base_url(), &location) {
            let _ = HTTPS_UPGRADE.set(https);
        }
        // Unlike fetch, which drops only `authorization`: nothing that identifies the agent, in a header or in the
        // body, goes to another host.
        if origin_of(&next) != origin_of(&url) {
            if body.is_some() {
                return Err(Error::Other(
                    "redirect to another origin refused: the request has a body".to_owned(),
                ));
            }
            headers.retain(|(n, _)| {
                ["accept", "content-type"]
                    .iter()
                    .any(|h| n.eq_ignore_ascii_case(h))
            });
        }
        url = next;
    }
    Err(failed(deadline))
}

/// The two messages `fetch` rejects with.
fn failed(deadline: Instant) -> Error {
    Error::Other(
        if Instant::now() >= deadline {
            "This operation was aborted"
        } else {
            "fetch failed"
        }
        .to_owned(),
    )
}

/// `res.text()`: any size, invalid UTF-8 replaced, without a BOM.
fn read_body(response: Response<Body>, deadline: Instant) -> Result<String, Error> {
    let bytes = response
        .into_body()
        .into_with_config()
        .limit(u64::MAX)
        .read_to_vec()
        .map_err(|_| failed(deadline))?;
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned())
}

/// A call to `path` of the board, with the API token when there is one. 204 and an empty body give `Null`. Blocks;
/// callable from several threads.
pub fn api(method: &str, path: &str, req: Request) -> Result<Value, Error> {
    let deadline = Instant::now() + Duration::from_millis(req.timeout_ms.min(u32::MAX.into()));
    let mut headers = vec![("accept".to_owned(), "application/json".to_owned())];
    for (name, value) in &req.headers {
        set(&mut headers, name, value);
    }
    let token = env::auth_token();
    if !token.is_empty() {
        set(&mut headers, "authorization", &format!("Bearer {token}"));
    }
    let body = match req.body {
        None => None,
        Some(Value::String(s)) => {
            if !headers
                .iter()
                .any(|(n, _)| n.eq_ignore_ascii_case("content-type"))
            {
                set(&mut headers, "content-type", "text/plain;charset=UTF-8");
            }
            Some(s)
        }
        Some(v) => {
            set(&mut headers, "content-type", "application/json");
            Some(js::stringify(&v))
        }
    };
    if body.is_some() && (method == "GET" || method == "HEAD") {
        return Err(Error::Other(
            "Request with GET/HEAD method cannot have body.".to_owned(),
        ));
    }
    let url = encode_url(&(env::base_url() + path)).ok_or_else(|| failed(deadline))?;
    let response = send(method.to_owned(), url, headers, body, deadline)?;
    SERVER_RESPONDED.store(true, Ordering::Relaxed);
    let status = response.status();
    if !status.is_success() {
        let retry_after = header_text(response.headers(), "retry-after");
        let detail = read_body(response, deadline)
            .ok()
            .and_then(|t| js::parse(&t))
            .and_then(|b| b.get("error").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_default();
        let mut message = format!("{method} {path} -> HTTP {}", status.as_u16());
        if !detail.is_empty() {
            message = format!("{message}: {detail}");
        }
        return Err(Error::Api {
            status: status.as_u16(),
            message,
            retry_after,
        });
    }
    if status.as_u16() == 204 {
        return Ok(Value::Null);
    }
    let text = read_body(response, deadline)?;
    if text.is_empty() {
        return Ok(Value::Null);
    }
    js::parse(&text).ok_or_else(|| Error::Other("Unexpected token in JSON".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;

    #[test]
    #[allow(deprecated)]
    fn an_untrusted_certificate_is_refused() {
        let cert = rcgen::generate_simple_self_signed(["localhost".to_owned()]).unwrap();
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let key = rustls::pki_types::PrivateKeyDer::try_from(cert.signing_key.serialize_der());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert.cert.der().clone()], key.unwrap())
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut tls = rustls::ServerConnection::new(Arc::new(config)).unwrap();
            // Fails with the client's alert; what it fails with is not the point.
            let _ = rustls::Stream::new(&mut tls, &mut stream).read(&mut [0; 64]);
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        let url = format!("https://localhost:{port}/api/health");
        let err = send("GET".to_owned(), url, Vec::new(), None, deadline).unwrap_err();
        assert_eq!(err, Error::Other("fetch failed".to_owned()));
        server.join().unwrap();
    }

    #[test]
    fn urls() {
        let base = "http://h:1/a/b?q";
        assert_eq!(resolve(base, "c").unwrap(), "http://h:1/a/c");
        assert_eq!(resolve(base, "/c d#f").unwrap(), "http://h:1/c%20d");
        assert_eq!(resolve(base, "//o/x").unwrap(), "http://o/x");
        assert_eq!(resolve(base, "?r").unwrap(), "http://h:1/a/b?r");
        assert_eq!(origin_of("HTTP://H:80/x"), origin_of("http://h/y"));
        assert_eq!(encode_url("localhost:4000/x"), None);
    }

    #[test]
    fn only_a_move_to_https_of_the_same_host_is_an_upgrade() {
        let up = |from, to| upgraded_origin(from, to);
        assert_eq!(up("http://h:4000/a", "https://H/a").unwrap(), "https://h");
        assert_eq!(
            up("http://[::1]:4000/a", "https://[::1]:8443/b").unwrap(),
            "https://[::1]:8443"
        );
        assert_eq!(up("http://h/a", "https://other/a"), None);
        assert_eq!(up("http://h/a", "http://h:81/a"), None);
        assert_eq!(up("https://h/a", "https://h/b"), None);
        for bad in [
            "https://user@h/a",
            "https://h@other/a",
            "https://h\\@other/a",
            "https://h\\other/a",
            "https://h /a",
            "https://h/a\u{1b}[2J",
            "https://h\u{85}/a",
            "https://h:0x1/a",
            "https://h:99999/a",
            "https:///h",
            "//h/a",
        ] {
            assert_eq!(up("http://h/a", bad), None, "{bad:?}");
        }
    }

    #[test]
    fn a_token_with_a_line_break_is_not_shown() {
        let err = header_value("authorization", "Bearer se\ncret").unwrap_err();
        assert_eq!(err.to_string(), "invalid header value for authorization");
    }
}
