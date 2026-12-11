//! Ported from `http/config.test.ts` ("PATCH applies to the services and persists ...", service part) plus the
//! service's own contract: defaults, stored overrides, event, empty patch.

use super::*;
use crate::events::EventBus;
use awm_db::Db;
use std::sync::{Arc, Mutex};

type Events = Arc<Mutex<Vec<ServerEvent>>>;

async fn fx() -> (Arc<ServerSettingsService>, ServiceContext, Events) {
    let db = Db::<ServerEvent>::open(":memory:").await.unwrap();
    awm_db::migrations::run_migrations(db.pool()).await.unwrap();
    let ctx = ServiceContext::new(db, EventBus::new());
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let e = events.clone();
    ctx.subscribe(move |ev| e.lock().unwrap().push(ev.clone()));
    let svc = Services::new(ctx.clone()).with_config(ServerSettingsDefaults {
        stale_after_ms: 15 * 60_000,
        archive_after_days: 14,
    });
    (Arc::new(ServerSettingsService::build(&svc)), ctx, events)
}

fn patch(stale: Option<u32>, days: Option<u32>) -> ServerSettingsPatch {
    ServerSettingsPatch {
        stale_after_min: stale,
        archive_after_days: days,
    }
}

#[tokio::test]
async fn defaults_come_from_config() {
    let (s, _, _) = fx().await;
    let g = s.get().await.unwrap();
    assert_eq!((g.stale_after_min, g.archive_after_days), (15, 14));
    assert_eq!(s.stale_after_ms().await.unwrap(), 900_000);
}

// Ported from config.test.ts "PATCH applies to the services and persists; ..." (service part)
#[tokio::test]
async fn update_persists_and_leaves_other_keys() {
    let (s, ctx, events) = fx().await;
    let r = s.update(patch(Some(30), None)).await.unwrap();
    assert_eq!((r.stale_after_min, r.archive_after_days), (30, 14));
    assert_eq!(s.stale_after_ms().await.unwrap(), 30 * 60_000);
    assert_eq!(s.archive_after_days().await.unwrap(), 14);
    let rows: Vec<(String, String)> =
        awm_db::sqlx::query_as("SELECT key, value FROM server_settings")
            .fetch_all(ctx.db.pool())
            .await
            .unwrap();
    assert_eq!(rows, vec![("staleAfterMin".to_string(), "30".to_string())]);
    assert_eq!(
        *events.lock().unwrap(),
        vec![ServerEvent::new(
            ServerEventType::SettingsChanged,
            BOARD_EVENT_PROJECT_ID
        )]
    );
}

#[tokio::test]
async fn update_overwrites_and_zero_is_stored() {
    let (s, _, _) = fx().await;
    s.update(patch(Some(30), Some(7))).await.unwrap();
    let r = s.update(patch(Some(0), None)).await.unwrap();
    assert_eq!((r.stale_after_min, r.archive_after_days), (0, 7));
    assert_eq!(s.stale_after_ms().await.unwrap(), 0);
}

#[tokio::test]
async fn empty_patch_emits_nothing() {
    let (s, _, events) = fx().await;
    let r = s.update(patch(None, None)).await.unwrap();
    assert_eq!((r.stale_after_min, r.archive_after_days), (15, 14));
    assert!(events.lock().unwrap().is_empty());
}

#[tokio::test]
async fn non_number_row_keeps_default() {
    let (s, ctx, _) = fx().await;
    awm_db::sqlx::query(
        "INSERT INTO server_settings (key, value, updated_at) VALUES ('staleAfterMin', '\"x\"', 't')",
    )
    .execute(ctx.db.pool())
    .await
    .unwrap();
    assert_eq!(s.get().await.unwrap().stale_after_min, 15);
}
