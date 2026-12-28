//! Web Push at boot (`startServer`, CONTRACT "Web Push"): on unless `AWM_PUSH=off`. Loads or creates the VAPID keys, starts the sender (router channel + admin device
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

/// Whether push starts: `AWM_PUSH` is not `off`.
fn push_on(env: &dyn Fn(&str) -> Option<String>) -> bool {
    env("AWM_PUSH").as_deref() != Some("off")
}

/// Starts Web Push when it is on; the caller stops the returned sender on shutdown. `None` = push off.
pub fn start(state: &AppState, data_dir: &Path) -> Option<PushSender> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    if !push_on(&env) {
        return None;
    }
    let file = env("AWM_VAPID_FILE")
        .map(Into::into)
        .unwrap_or_else(|| default_vapid_file(data_dir));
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
    use awm_core::config::Config;
    use awm_db::backup::backup_dir;
    use std::path::PathBuf;

    #[test]
    fn push_is_on_unless_off() {
        assert!(push_on(&|_| None));
        assert!(!push_on(&|k| (k == "AWM_PUSH").then(|| "off".to_string())));
    }

    /// The image sets `AWM_HOME=/data`: the files of the volume stay where releases with `AWM_DB_PATH=/data/awm.db`
    /// put them.
    #[test]
    fn the_image_keeps_its_volume_paths() {
        let env = |k: &str| (k == "AWM_HOME").then(|| "/data".to_string());
        let home = Config::from_env(env, Some("/data".into())).unwrap().home;
        assert_eq!(default_vapid_file(&home), PathBuf::from("/data/vapid.json"));
        assert_eq!(backup_dir(&home, &env), PathBuf::from("/data/backups"));
        assert_eq!(
            awm_core::auth::config::token_file_path(&home),
            PathBuf::from("/data/token")
        );
    }
}
