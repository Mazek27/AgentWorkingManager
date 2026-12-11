//! Queries of the `server_settings` table (`services/server-settings.ts`).

use crate::rows::ServerSettingsRow;
use sqlx::SqliteConnection;

type R<T> = Result<T, sqlx::Error>;

/// Rows of the given keys (unknown keys in the table are ignored).
pub async fn list(conn: &mut SqliteConnection, keys: &[&str]) -> R<Vec<ServerSettingsRow>> {
    // One static statement per key; there are only a handful of keys.
    let mut out = Vec::new();
    for k in keys {
        if let Some(r) = sqlx::query_as::<_, ServerSettingsRow>(
            "SELECT key, value, updated_at FROM server_settings WHERE key = ?",
        )
        .bind(k)
        .fetch_optional(&mut *conn)
        .await?
        {
            out.push(r);
        }
    }
    Ok(out)
}

pub async fn upsert(
    conn: &mut SqliteConnection,
    key: &str,
    value: &str,
    updated_at: &str,
) -> R<()> {
    sqlx::query(
        "INSERT INTO server_settings (key, value, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(key)
    .bind(value)
    .bind(updated_at)
    .execute(conn)
    .await
    .map(|_| ())
}
