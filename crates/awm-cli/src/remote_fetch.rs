//! The HTTP transport of the remote import (`RemoteFetch` of `project_import/remote.rs`, Node's `fetch`): no redirects,
//! the body read up to one byte past the cap (the service turns that into its "over the cap" error), and errors worded
//! like undici's `cause.code ?? message` so "Remote AWM unreachable: <url> (<reason>)" matches Node.

use awm_core::services::project_import::{RemoteFetch, RemoteResponse};
use awm_db::BoxFut;
use reqwest::header;

/// Ports the fetch standard refuses ("bad port"), as undici does before connecting.
const BAD_PORTS: &[u16] = &[
    1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
    103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
    512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
    995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
    6669, 6679, 6697, 10080,
];

pub struct ReqwestFetch {
    client: reqwest::Client,
    /// The import body cap; 0 = unlimited.
    max_bytes: usize,
}

impl ReqwestFetch {
    pub fn new(max_bytes: usize) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { client, max_bytes })
    }
}

/// undici's `cause.code` for the common connect failures, else the innermost message.
fn reason(e: &reqwest::Error) -> String {
    let mut cur: Option<&dyn std::error::Error> = Some(e);
    let mut last = e.to_string();
    while let Some(err) = cur {
        if let Some(io) = err.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind::*;
            let code = match io.kind() {
                ConnectionRefused => Some("ECONNREFUSED"),
                ConnectionReset => Some("ECONNRESET"),
                TimedOut => Some("ETIMEDOUT"),
                HostUnreachable => Some("EHOSTUNREACH"),
                NetworkUnreachable => Some("ENETUNREACH"),
                _ => None,
            };
            if let Some(c) = code {
                return c.into();
            }
        }
        last = err.to_string();
        cur = err.source();
    }
    last
}

impl RemoteFetch for ReqwestFetch {
    fn get<'a>(
        &'a self,
        url: &'a str,
        token: Option<&'a str>,
    ) -> BoxFut<'a, Result<RemoteResponse, String>> {
        Box::pin(async move {
            let parsed = reqwest::Url::parse(url).map_err(|e| e.to_string())?;
            if parsed
                .port_or_known_default()
                .is_some_and(|p| BAD_PORTS.contains(&p))
            {
                return Err("bad port".into());
            }
            let mut req = self
                .client
                .get(url)
                .header(header::ACCEPT, "application/json");
            if let Some(t) = token {
                req = req.bearer_auth(t);
            }
            let mut res = req.send().await.map_err(|e| reason(&e))?;
            let status = res.status().as_u16();
            let location = res
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let mut body = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|e| reason(&e))? {
                body.extend_from_slice(&chunk);
                if self.max_bytes > 0 && body.len() > self.max_bytes {
                    break;
                }
            }
            Ok(RemoteResponse {
                status,
                location,
                body,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bad_port_is_refused_before_connecting() {
        let f = ReqwestFetch::new(0).unwrap();
        let err = f
            .get("http://127.0.0.1:9/api/projects", None)
            .await
            .unwrap_err();
        assert_eq!(err, "bad port");
    }
}
