//! `awm migrate-db`: copy a SQLite database into the empty PostgreSQL database of `AWM_DATABASE_URL` (AWM-778).

use crate::client::{CliContext, CliError, database_label, open_local_db, run_cli_command};
use awm_db::pg_copy::copy_to_pg;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "Copy a SQLite database into the empty PostgreSQL database in AWM_DATABASE_URL (stop the server first)"
)]
pub struct Args {
    /// SQLite database file to copy, opened read-only (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
}

async fn migrate_db(ctx: &CliContext, args: Args) -> Result<(), CliError> {
    let source = args.db.unwrap_or_else(awm_db::default_db_path);
    if !source.is_file() {
        return Err(CliError::new(format!(
            "Database not found: {} (use --db or AWM_DB_PATH)",
            database_label(&source)
        )));
    }
    let url = ctx
        .var("AWM_DATABASE_URL")
        .filter(|u| awm_db::is_pg_url(u))
        .ok_or_else(|| {
            CliError::new("Set AWM_DATABASE_URL to the postgres:// URL of the target.")
        })?;
    let target = Path::new(url);
    let db = open_local_db(Some(target)).await?;
    let started = std::time::Instant::now();
    let copied = copy_to_pg(&source, db.pool().pg().expect("a PostgreSQL URL")).await;
    db.pool().close().await;
    let copied = copied.map_err(|e| CliError::new(e.to_string()))?;
    for (table, sum) in &copied {
        ctx.out(&format!("{table}: {} {:032x}\n", sum.rows, sum.checksum));
    }
    ctx.out(&format!(
        "Copied {} rows in {} tables in {:.1} s, counts and checksums equal: {} -> {}\n",
        copied.iter().map(|(_, sum)| sum.rows).sum::<u64>(),
        copied.len(),
        started.elapsed().as_secs_f64(),
        source.display(),
        database_label(target)
    ));
    Ok(())
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    run_cli_command(ctx, migrate_db(ctx, args)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn pg_copy_prints_the_counts_and_not_the_url() {
        awm_db::pgtest::with_pg(|pool| async move {
            let dir = std::env::temp_dir().join(format!("awm-migrate-db-{}", std::process::id()));
            let file = dir.join("a.db");
            let lite = open_local_db(Some(&file)).await.unwrap();
            lite.migrate().await.unwrap();
            lite.pool().close().await;

            let out = Arc::new(Mutex::new(String::new()));
            let mut ctx = CliContext::from_process();
            let sink = out.clone();
            ctx.stdout = Arc::new(move |t| sink.lock().unwrap().push_str(t));
            ctx.env.remove("AWM_DATABASE_URL");
            let args = || Args {
                db: Some(file.clone()),
            };
            let e = migrate_db(&ctx, args()).await.unwrap_err();
            assert!(e.message.contains("Set AWM_DATABASE_URL"), "{}", e.message);

            let name = awm_db::pgtest::database_name(&pool).await;
            ctx.env.extend(
                awm_db::pgtest::backup_env(&name)
                    .into_iter()
                    .map(|(k, v)| (k.to_string(), v)),
            );
            migrate_db(&ctx, args()).await.unwrap();
            let text = out.lock().unwrap().clone();
            assert!(text.contains(&format!("tasks: 0 {:032x}\n", 0)), "{text}");
            assert!(text.contains(" rows in 66 tables in "), "{text}");
            assert!(text.ends_with(" -> PostgreSQL\n"), "{text}");
            assert!(!text.contains("postgres://"), "{text}");
            let _ = std::fs::remove_dir_all(dir);
        })
        .await;
    }
}
