//! `awm migrate`: open the database, apply pending migrations, print a summary (output as the Node CLI).

use crate::client::{CliContext, CliError, database_label, local_database, open_local_db};
use awm_db::migrations::{MIGRATIONS, pg::PG_MIGRATIONS};
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(about = "Open the database, apply pending migrations and print a summary")]
pub struct Args {
    /// SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
}

/// The four summary lines; `applied` = the ids this run applied (ascending), the rest of the known ones were there.
pub fn summary(db_path: &str, known: usize, applied: &[String]) -> String {
    format!(
        "Database: {db_path}\nApplied now: {}\nAlready applied: {}\nPending: 0\n",
        if applied.is_empty() {
            "(none)".to_string()
        } else {
            applied.join(", ")
        },
        known - applied.len(),
    )
}

async fn migrate(ctx: &CliContext, args: Args) -> Result<(), CliError> {
    let path = local_database(ctx, args.db);
    let db = open_local_db(Some(&path)).await?;
    let known = if db.is_pg() {
        PG_MIGRATIONS.len()
    } else {
        MIGRATIONS.len()
    };
    let applied = db
        .migrate()
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    db.pool().close().await;
    ctx.out(&summary(&database_label(&path), known, &applied));
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    crate::client::run_cli_command(ctx, migrate(ctx, args)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn fresh_database_applies_everything_then_nothing() {
        let dir = std::env::temp_dir().join(format!("awm-migrate-{}", std::process::id()));
        let db = dir.join("a.db");
        let out = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let mut ctx = CliContext::from_process();
        let sink = out.clone();
        ctx.stdout = std::sync::Arc::new(move |t| sink.lock().unwrap().push_str(t));
        let n = MIGRATIONS.len();
        for round in 0..2 {
            out.lock().unwrap().clear();
            migrate(
                &ctx,
                Args {
                    db: Some(db.clone()),
                },
            )
            .await
            .unwrap();
            let text = out.lock().unwrap().clone();
            assert!(
                text.starts_with(&format!("Database: {}\n", db.display())),
                "{text}"
            );
            if round == 0 {
                assert!(text.contains("Applied now: 0000_init"), "{text}");
                assert!(text.contains("Already applied: 0\n"), "{text}");
            } else {
                assert!(text.contains("Applied now: (none)\n"), "{text}");
                assert!(text.contains(&format!("Already applied: {n}\n")), "{text}");
            }
            assert!(text.ends_with("Pending: 0\n"));
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn database_url_selects_postgres_and_is_not_printed() {
        awm_db::pgtest::with_pg(|pool| async move {
            let env = awm_db::pgtest::backup_env(&awm_db::pgtest::database_name(&pool).await);
            let out = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
            let mut ctx = CliContext::from_process();
            ctx.env
                .extend(env.into_iter().map(|(k, v)| (k.to_string(), v)));
            let sink = out.clone();
            ctx.stdout = std::sync::Arc::new(move |t| sink.lock().unwrap().push_str(t));
            migrate(&ctx, Args { db: None }).await.unwrap();
            let text = out.lock().unwrap().clone();
            assert!(
                text.starts_with("Database: PostgreSQL\nApplied now: 0001_baseline"),
                "{text}"
            );
        })
        .await;
    }
}
