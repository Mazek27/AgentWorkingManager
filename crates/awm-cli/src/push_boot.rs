//! Web Push at boot (`startServer`, CONTRACT "Web Push"): on unless `AWM_PUSH=off` (and off for an in-memory database
//! without env VAPID keys). Loads or creates the VAPID keys, starts the sender (router channel + admin device
//! notification) and hands the routes the public key and `sendTest`. A key failure only logs: push stays off.

use awm_core::log::logger;
use awm_db::BoxFut;
use awm_http::AppState;
use awm_http::runtimes::{PushRuntime, PushTestSender};
use awm_integrations::push::sender::{PushSender, default_send, start_push};
use awm_integrations::push::vapid::{default_vapid_file, load_or_create_vapid};
use serde_json::json;
use std::path::Path;
use std::sync::Arc;

struct TestSender(PushSender);

impl PushTestSender for TestSender {
    fn send_test(
        &self,
        target: awm_core::services::push::PushTarget,
    ) -> BoxFut<'_, Result<(), String>> {
        Box::pin(async move { self.0.send_test(&target).await.map_err(|e| e.describe()) })
    }
}

/// Whether push starts: `AWM_PUSH` is not `off`, and a file database or both env VAPID keys.
fn push_on(db_path: &Path, env: &dyn Fn(&str) -> Option<String>) -> bool {
    env("AWM_PUSH").as_deref() != Some("off")
        && (db_path != Path::new(":memory:")
            || (env("AWM_VAPID_PUBLIC_KEY").is_some() && env("AWM_VAPID_PRIVATE_KEY").is_some()))
}

/// Starts Web Push when it is on; the caller stops the returned sender on shutdown. `None` = push off.
pub fn start(state: &AppState, db_path: &Path) -> Option<PushSender> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    if !push_on(db_path, &env) {
        return None;
    }
    let file = env("AWM_VAPID_FILE")
        .map(Into::into)
        .unwrap_or_else(|| default_vapid_file(&db_path.to_string_lossy()));
    let started = load_or_create_vapid(&file, &env)
        .map_err(|e| e.to_string())
        .and_then(|vapid| {
            let public_key = vapid.public_key.clone();
            let (sender, _unregister) = start_push(&state.services, default_send(vapid))?;
            Ok((sender, public_key))
        });
    match started {
        Ok((sender, public_key)) => {
            state.runtimes.set_push(PushRuntime {
                public_key,
                sender: Arc::new(TestSender(sender.clone())),
            });
            Some(sender)
        }
        Err(err) => {
            logger("server").error(
                "Web Push is off: could not load or create the VAPID keys",
                json!({"err": err}),
            );
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_is_on_unless_off_or_memory_without_keys() {
        let none = |_: &str| None;
        assert!(push_on(Path::new("/data/awm.db"), &none));
        assert!(!push_on(Path::new(":memory:"), &none));
        let off = |k: &str| (k == "AWM_PUSH").then(|| "off".to_string());
        assert!(!push_on(Path::new("/data/awm.db"), &off));
        let keys = |k: &str| k.starts_with("AWM_VAPID_P").then(|| "x".to_string());
        assert!(push_on(Path::new(":memory:"), &keys));
    }
}
