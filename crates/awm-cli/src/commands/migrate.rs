//! `awm migrate`: open the database, apply pending migrations, print a summary (output as the Node CLI).

use super::backup::ctx_env;
use crate::client::{CliContext, CliError, data_dir, database_url, open_local_db};
use awm_db::migrations::MIGRATIONS;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(about = "Open the database, apply pending migrations and print a summary")]
pub struct Args {}

/// The four summary lines; `applied` = the ids this run applied (ascending), the rest of the known ones were there.
pub fn summary(database: &str, known: usize, applied: &[String]) -> String {
    format!(
        "Database: {database}\nApplied now: {}\nAlready applied: {}\nPending: 0\n",
        if applied.is_empty() {
            "(none)".to_string()
        } else {
            applied.join(", ")
        },
        known - applied.len(),
    )
}

async fn migrate(ctx: &CliContext) -> Result<(), CliError> {
    let db = open_local_db(&database_url(&ctx_env(ctx), &data_dir(ctx))?).await?;
    let applied = db
        .migrate()
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    db.pool().close().await;
    ctx.out(&summary("PostgreSQL", MIGRATIONS.len(), &applied));
    Ok(())
}

pub async fn run(_args: Args, ctx: &CliContext) -> ExitCode {
    crate::client::run_cli_command(ctx, migrate(ctx)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn database_url_applies_everything_then_nothing_and_is_not_printed() {
        awm_db::pgtest::with_pg(|pool| async move {
            let env = awm_db::pgtest::backup_env(&awm_db::pgtest::database_name(&pool).await);
            let out = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
            let mut ctx = CliContext::from_process();
            ctx.env
                .extend(env.into_iter().map(|(k, v)| (k.to_string(), v)));
            let sink = out.clone();
            ctx.stdout = std::sync::Arc::new(move |t| sink.lock().unwrap().push_str(t));
            let n = MIGRATIONS.len();
            for (applied, already) in [("0001_baseline", 0), ("(none)", n)] {
                out.lock().unwrap().clear();
                migrate(&ctx).await.unwrap();
                let text = out.lock().unwrap().clone();
                assert!(
                    text.starts_with(&format!("Database: PostgreSQL\nApplied now: {applied}")),
                    "{text}"
                );
                assert!(
                    text.contains(&format!("Already applied: {already}\n")),
                    "{text}"
                );
                assert!(text.ends_with("Pending: 0\n"), "{text}");
            }
        })
        .await;
    }
}
