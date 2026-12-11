//! Port of `packages/server/src/services/agent-credentials.ts` (CONTRACT "Agent credentials"): the secret the server
//! issues on registration, how it is stored (sha256 hex only) and compared (constant time), and the credentials one
//! request presents. Secrets and hashes are the Node ones byte for byte: both servers run on one database at cutover.

use sha2::{Digest, Sha256};
use std::future::Future;

/// 64 characters (base64url alphabet), 22 of them = 132 bit; the shape of `AGENT_SECRET_RE`.
const SECRET_ALPHABET: [char; 64] = [
    'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S',
    'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l',
    'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', '0', '1', '2', '3', '4',
    '5', '6', '7', '8', '9', '-', '_',
];

/// A new agent secret: 22 random base64url characters. Returned once, never stored in clear.
pub fn generate_agent_secret() -> String {
    // shortcut: random characters rather than the base64url of 16 random bytes (Node); same shape and strength
    // (more bits), only the shape is ever checked.
    nanoid::nanoid!(22, &SECRET_ALPHABET)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The stored form of a secret: sha256 hex.
pub fn hash_agent_secret(secret: &str) -> String {
    hex(&Sha256::digest(secret.as_bytes()))
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

/// Constant-time check of a presented secret against the stored sha256 hex (any presented length).
pub fn agent_secret_matches(presented: &str, stored_hash: &str) -> bool {
    let actual = Sha256::digest(presented.as_bytes());
    let Some(expected) = unhex(stored_hash) else {
        return false;
    };
    expected.len() == actual.len()
        && expected
            .iter()
            .zip(actual.iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// Splits an agent credential `<agentId>.<secret>` at its first `.` (agent ids never contain one); `None` for a plain
/// id or an empty part. The secret is not shape-checked here: a malformed one is a mismatch, not a plain id.
pub fn split_agent_credential(value: &str) -> Option<(&str, &str)> {
    let i = value.find('.')?;
    (i > 0 && i + 1 < value.len()).then(|| (&value[..i], &value[i + 1..]))
}

/// The plain agent id of a plain id or a compound `<agentId>.<secret>`.
pub fn plain_agent_id(value: &str) -> &str {
    split_agent_credential(value).map_or(value, |(id, _)| id)
}

/// `<agentId>.<secret>`.
pub fn agent_credential_of(agent_id: &str, secret: &str) -> String {
    format!("{agent_id}.{secret}")
}

/// Where a request presented an agent secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialSource {
    Header,
    AgentHeader,
    Bearer,
    Argument,
}

/// One presented secret. `agent_id` = the agent it was presented for (compound `x-awm-agent-id`, Bearer suffix, MCP
/// argument); `None` = for whichever agent the request acts as (`x-awm-agent-secret`). Never log `secret`.
#[derive(Clone, PartialEq, Eq)]
pub struct PresentedAgentCredential {
    pub agent_id: Option<String>,
    pub secret: String,
    pub source: CredentialSource,
}

impl std::fmt::Debug for PresentedAgentCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PresentedAgentCredential")
            .field("agent_id", &self.agent_id)
            .field("secret", &"<redacted>")
            .field("source", &self.source)
            .finish()
    }
}

/// The request-scoped agent credentials and the audit details of the log line.
#[derive(Debug, Clone, Default)]
pub struct AgentRequestContext {
    pub credentials: Vec<PresentedAgentCredential>,
    /// The resolved client IP (CONTRACT "Reverse proxy"); `None` when unknown.
    pub ip: Option<String>,
}

tokio::task_local! {
    static AGENT_REQUEST: AgentRequestContext;
}

/// Runs `fut` with the request's presented agent credentials (the HTTP middleware wraps every `/api` and `/mcp`
/// request). Like `run_as_user` it does not cross a `tokio::spawn`.
pub async fn run_with_agent_request<F: Future>(ctx: AgentRequestContext, fut: F) -> F::Output {
    AGENT_REQUEST.scope(ctx, fut).await
}

/// The current request's agent context; `None` outside a request (sweeps, CLI, in-process calls).
pub fn current_agent_request() -> Option<AgentRequestContext> {
    AGENT_REQUEST.try_with(Clone::clone).ok()
}

/// The current request's presented credentials (empty outside a request).
pub fn presented_agent_credentials() -> Vec<PresentedAgentCredential> {
    current_agent_request().map_or_else(Vec::new, |c| c.credentials)
}

/// True when one of `credentials` (for `agent_id` or for any agent) matches `stored_hash`.
pub fn presents_valid_secret(
    credentials: &[PresentedAgentCredential],
    agent_id: &str,
    stored_hash: Option<&str>,
) -> bool {
    let Some(hash) = stored_hash else {
        return false;
    };
    // Every candidate is compared (no early exit), so the time does not tell which one matched.
    credentials.iter().fold(false, |ok, c| {
        let applies = c.agent_id.as_deref().is_none_or(|id| id == agent_id);
        (applies && agent_secret_matches(&c.secret, hash)) | ok
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Values produced by the Node code: createHash('sha256').update(secret, 'utf8').digest('hex').
    const SECRET: &str = "abcdefghijklmnopqrstuv";
    const NODE_HASH: &str = "f69f9b70d1c9a5442258ca76f8b0a7a45fcb4e31c36141b6357ec591328b0624";

    #[test]
    fn hashes_like_node_and_verifies() {
        let h = hash_agent_secret(SECRET);
        assert_eq!(h, NODE_HASH);
        assert!(agent_secret_matches(SECRET, &h));
        assert!(!agent_secret_matches("other", &h));
        assert!(!agent_secret_matches(SECRET, "zz"));
        assert!(!agent_secret_matches(SECRET, &h[..62]));
    }

    #[test]
    fn generated_secrets_have_the_documented_shape() {
        let (a, b) = (generate_agent_secret(), generate_agent_secret());
        let ok = |s: &str| {
            s.len() == 22
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        };
        assert!(ok(&a) && ok(&b) && a != b);
    }

    #[test]
    fn credentials_split_at_the_first_dot() {
        assert_eq!(
            split_agent_credential("a1.sec.ret"),
            Some(("a1", "sec.ret"))
        );
        assert_eq!(split_agent_credential("a1"), None);
        assert_eq!(split_agent_credential(".x"), None);
        assert_eq!(split_agent_credential("a."), None);
        assert_eq!(plain_agent_id("a1.sec"), "a1");
        assert_eq!(plain_agent_id("a1"), "a1");
        assert_eq!(agent_credential_of("a1", "s"), "a1.s");
    }

    #[test]
    fn presented_secret_applies_to_its_own_agent_only() {
        let h = hash_agent_secret(SECRET);
        let cred = |id: Option<&str>, s: &str| PresentedAgentCredential {
            agent_id: id.map(str::to_string),
            secret: s.to_string(),
            source: CredentialSource::Header,
        };
        assert!(presents_valid_secret(&[cred(None, SECRET)], "a", Some(&h)));
        assert!(presents_valid_secret(
            &[cred(Some("a"), SECRET)],
            "a",
            Some(&h)
        ));
        assert!(!presents_valid_secret(
            &[cred(Some("b"), SECRET)],
            "a",
            Some(&h)
        ));
        assert!(!presents_valid_secret(&[cred(None, "x")], "a", Some(&h)));
        assert!(!presents_valid_secret(&[cred(None, SECRET)], "a", None));
    }

    #[tokio::test]
    async fn the_request_context_is_visible_inside_only() {
        assert!(current_agent_request().is_none());
        let ctx = AgentRequestContext {
            credentials: vec![PresentedAgentCredential {
                agent_id: None,
                secret: "s".into(),
                source: CredentialSource::Bearer,
            }],
            ip: Some("1.2.3.4".into()),
        };
        run_with_agent_request(ctx, async {
            assert_eq!(presented_agent_credentials().len(), 1);
            assert_eq!(
                current_agent_request().unwrap().ip.as_deref(),
                Some("1.2.3.4")
            );
        })
        .await;
        assert!(presented_agent_credentials().is_empty());
    }
}
