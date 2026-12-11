//! Board-wide runtime settings (`services/server-settings.ts`, CONTRACT "Server config"). A stored row overrides the
//! env / CLI default and is read on every use, so a change (also one made through the other colour during a deploy)
//! applies on the next sweep without a restart. Board-wide: emits `settings.changed`, writes no activity row.

use super::container::{Service, Services};
use super::context::ServiceContext;
use crate::errors::AwmError;
use crate::util::now;
use awm_db::repo::server_settings as repo;
use awm_db::sqlx::SqliteConnection;
use awm_shared::model_d::{
    BOARD_EVENT_PROJECT_ID, ServerEvent, ServerEventType, ServerSettings, ServerSettingsPatch,
};

/// The env / CLI defaults (`staleAfterMs`, `archiveAfterDays` of the Node deps).
#[derive(Debug, Clone, Copy)]
pub struct ServerSettingsDefaults {
    pub stale_after_ms: u64,
    pub archive_after_days: u32,
}

impl Default for ServerSettingsDefaults {
    fn default() -> Self {
        Self {
            stale_after_ms: 15 * 60_000,
            archive_after_days: 14,
        }
    }
}

#[derive(Clone)]
pub struct ServerSettingsService {
    ctx: ServiceContext,
    fallback: ServerSettings,
}

impl Service for ServerSettingsService {
    fn build(svc: &Services) -> Self {
        let d = svc.config::<ServerSettingsDefaults>();
        Self {
            ctx: svc.ctx().clone(),
            fallback: ServerSettings {
                stale_after_min: (d.stale_after_ms / 60_000) as u32,
                archive_after_days: d.archive_after_days,
            },
        }
    }
}

impl ServerSettingsService {
    async fn read(&self, conn: &mut SqliteConnection) -> Result<ServerSettings, AwmError> {
        let mut out = self.fallback.clone();
        for r in repo::list(conn, &["staleAfterMin", "archiveAfterDays"]).await? {
            // Only a JSON number counts, as `typeof v === 'number'`; a non-number row keeps the default.
            let Some(n) = serde_json::from_str::<serde_json::Value>(&r.value)
                .ok()
                .and_then(|v| v.as_f64())
            else {
                continue;
            };
            match r.key.as_str() {
                "staleAfterMin" => out.stale_after_min = n as u32,
                "archiveAfterDays" => out.archive_after_days = n as u32,
                _ => {}
            }
        }
        Ok(out)
    }

    pub async fn get(&self) -> Result<ServerSettings, AwmError> {
        let mut conn = self.ctx.db.pool().acquire().await?;
        self.read(&mut conn).await
    }

    /// Stale threshold in ms (`0` = off).
    pub async fn stale_after_ms(&self) -> Result<u64, AwmError> {
        Ok(u64::from(self.get().await?.stale_after_min) * 60_000)
    }

    pub async fn archive_after_days(&self) -> Result<u32, AwmError> {
        Ok(self.get().await?.archive_after_days)
    }

    /// Stores the named keys and emits `settings.changed`; an empty patch changes nothing and emits nothing.
    pub async fn update(&self, patch: ServerSettingsPatch) -> Result<ServerSettings, AwmError> {
        let entries: Vec<(&str, u32)> = [
            ("staleAfterMin", patch.stale_after_min),
            ("archiveAfterDays", patch.archive_after_days),
        ]
        .into_iter()
        .filter_map(|(k, v)| v.map(|v| (k, v)))
        .collect();
        if entries.is_empty() {
            return self.get().await;
        }
        let this = self.clone();
        self.ctx
            .mutate(|tx| {
                Box::pin(async move {
                    let at = now();
                    for (key, n) in entries {
                        repo::upsert(tx.conn(), key, &n.to_string(), &at).await?;
                    }
                    tx.emit(ServerEvent::new(
                        ServerEventType::SettingsChanged,
                        BOARD_EVENT_PROJECT_ID,
                    ));
                    this.read(tx.conn()).await
                })
            })
            .await
    }
}

#[cfg(test)]
mod tests;
