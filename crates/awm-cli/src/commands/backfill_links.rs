//! `awm backfill-links` (AWM-764; `cli/backfill-links.ts`): one-off, idempotent. Rewrites file links stored before
//! `normalizeFile` relativised rootPath / `.claude/worktrees/<name>/` prefixes (tasks, subtasks, handoff summaries)
//! with the same logic, per project roots. Data-only; reads and writes the database file directly.

use crate::client::{CliContext, CliError, database_label, local_database, open_local_db};
use awm_db::sqlx;
use serde_json::Value;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(clap::Args, Debug)]
#[command(
    about = "One-off, idempotent: relativise file links stored before the rootPath/worktree fix (tasks, subtasks, handoff summaries); reads the database directly"
)]
pub struct Args {
    /// print what would be rewritten; change nothing
    #[arg(long)]
    pub dry_run: bool,
    /// SQLite database file (env AWM_DB_PATH, default ~/.awm/awm.db)
    #[arg(long, value_name = "path")]
    pub db: Option<PathBuf>,
}

/// Rows changed (or that would change) per kind.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BackfillResult {
    pub dry_run: bool,
    pub tasks: u64,
    pub subtasks: u64,
    pub summaries: u64,
}

// ---- `normalizeFile` of services/links.ts (the contract helper; the services keep their own copy) ----

fn slashes(p: &str) -> String {
    let s = p.trim().replace('\\', "/");
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if !(c == '/' && out.ends_with('/')) {
            out.push(c);
        }
    }
    out
}

fn strip_trailing(p: &str) -> String {
    if p.chars().count() > 1 {
        p.trim_end_matches('/').to_string()
    } else {
        p.to_string()
    }
}

fn is_windows_root(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// Strips `.claude/worktrees/<name>/` (followed by something) from the start of `s`.
fn strip_worktree(s: &str, ci: bool) -> String {
    let lower = s.to_lowercase();
    let probe = if ci { lower.as_str() } else { s };
    if let Some(rest) = probe.strip_prefix(".claude/worktrees/")
        && let Some(slash) = rest.find('/')
        && slash > 0
        && rest.len() > slash + 1
    {
        let cut = ".claude/worktrees/".len() + slash + 1;
        return s[cut..].to_string();
    }
    s.to_string()
}

pub fn normalize_file(p: &str, roots: &[String]) -> String {
    let mut s = slashes(p);
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    if s == "." {
        s.clear();
    }
    let mut best: Option<(String, bool)> = None;
    for root_path in roots.iter().filter(|r| !r.is_empty()) {
        let root = strip_trailing(&slashes(root_path));
        let ci = is_windows_root(&root);
        let prefix = format!("{root}/");
        let head: String = s.chars().take(root.chars().count() + 1).collect();
        let hit = if ci {
            head.to_lowercase() == prefix.to_lowercase()
        } else {
            head == prefix
        };
        if root.chars().count() > 1
            && hit
            && best.as_ref().is_none_or(|(b, _)| prefix.len() > b.len())
        {
            best = Some((prefix, ci));
        }
    }
    if let Some((prefix, ci)) = best {
        let rest: String = s.chars().skip(prefix.chars().count()).collect();
        s = strip_worktree(&rest, ci);
    }
    strip_trailing(&s)
}

/// `projectRoots`: `rootPath` first, then `rootPaths`; blank and duplicate entries dropped.
fn project_roots(root_path: Option<&str>, extra: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let extra = extra.as_array().map(Vec::as_slice).unwrap_or_default();
    for r in root_path
        .into_iter()
        .chain(extra.iter().filter_map(Value::as_str))
    {
        let t = r.trim();
        if !t.is_empty() && !out.iter().any(|o| o == t) {
            out.push(t.to_string());
        }
    }
    out
}

/// Relativises a list; None when nothing changes. De-duplicates and drops entries that normalise to nothing.
fn rewrite(files: &Value, roots: &[String]) -> Option<Vec<String>> {
    let list = files.as_array()?;
    let mut out: Vec<String> = Vec::new();
    for f in list {
        let n = normalize_file(f.as_str()?, roots);
        if !n.is_empty() && !out.contains(&n) {
            out.push(n);
        }
    }
    let same = out.len() == list.len() && out.iter().zip(list).all(|(a, b)| b.as_str() == Some(a));
    (!same).then_some(out)
}

fn parse_json(s: Option<String>) -> Value {
    s.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

fn files_json(files: &[String]) -> String {
    serde_json::to_string(files).expect("strings serialise")
}

async fn backfill(
    db: &awm_db::Db<awm_shared::model_d::ServerEvent>,
    dry_run: bool,
) -> Result<BackfillResult, sqlx::Error> {
    db.mutate(|tx| {
        Box::pin(async move {
            let mut res = BackfillResult {
                dry_run,
                ..BackfillResult::default()
            };
            let projects = awm_db::query("SELECT id, root_path, root_paths FROM projects")
                .fetch_all(&mut *tx.conn())
                .await?;
            for p in projects {
                let id: String = p.try_get("id")?;
                let extra = parse_json(p.try_get("root_paths")?);
                let roots =
                    project_roots(p.try_get::<Option<String>>("root_path")?.as_deref(), &extra);
                if roots.is_empty() {
                    continue;
                }
                let tasks =
                    awm_db::query("SELECT id, files, summary FROM tasks WHERE project_id = ?")
                        .bind(&id)
                        .fetch_all(&mut *tx.conn())
                        .await?;
                for t in tasks {
                    let tid: String = t.try_get("id")?;
                    if let Some(files) = rewrite(&parse_json(t.try_get("files")?), &roots) {
                        res.tasks += 1;
                        if !dry_run {
                            awm_db::query("UPDATE tasks SET files = ? WHERE id = ?")
                                .bind(files_json(&files))
                                .bind(&tid)
                                .execute(&mut *tx.conn())
                                .await?;
                        }
                    }
                    let mut summary = parse_json(t.try_get("summary")?);
                    if summary.is_object()
                        && let Some(sf) =
                            rewrite(summary.get("files").unwrap_or(&Value::Null), &roots)
                    {
                        res.summaries += 1;
                        if !dry_run {
                            summary["files"] = serde_json::json!(sf);
                            awm_db::query("UPDATE tasks SET summary = ? WHERE id = ?")
                                .bind(summary.to_string())
                                .bind(&tid)
                                .execute(&mut *tx.conn())
                                .await?;
                        }
                    }
                    let subs = awm_db::query("SELECT id, files FROM subtasks WHERE task_id = ?")
                        .bind(&tid)
                        .fetch_all(&mut *tx.conn())
                        .await?;
                    for s in subs {
                        let Some(nf) = rewrite(&parse_json(s.try_get("files")?), &roots) else {
                            continue;
                        };
                        res.subtasks += 1;
                        if !dry_run {
                            let sid: String = s.try_get("id")?;
                            awm_db::query("UPDATE subtasks SET files = ? WHERE id = ?")
                                .bind(files_json(&nf))
                                .bind(sid)
                                .execute(&mut *tx.conn())
                                .await?;
                        }
                    }
                }
            }
            Ok(res)
        })
    })
    .await
}

pub fn backfill_summary(r: &BackfillResult) -> String {
    format!(
        "{} file links on {} task(s), {} subtask(s) and {} handoff summary(ies){}\n",
        if r.dry_run {
            "Would rewrite"
        } else {
            "Rewrote"
        },
        r.tasks,
        r.subtasks,
        r.summaries,
        if r.dry_run {
            " (dry run: nothing was changed)."
        } else {
            "."
        }
    )
}

/// `awm backfill-links` on `path`; the database must exist (it is migrated like Node's `openDb` does).
pub async fn run_backfill_links(path: PathBuf, dry_run: bool) -> Result<BackfillResult, CliError> {
    let is_pg = path.to_str().is_some_and(awm_db::is_pg_url);
    if !is_pg && path.as_os_str() != ":memory:" && !path.exists() {
        return Err(CliError::new(format!(
            "Database not found: {} (use --db or AWM_DB_PATH)",
            database_label(&path)
        )));
    }
    let db = open_local_db(Some(&path)).await?;
    db.migrate()
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    let res = backfill(&db, dry_run)
        .await
        .map_err(|e| CliError::new(e.to_string()))?;
    db.pool().close().await;
    Ok(res)
}

pub async fn run(args: Args, ctx: &CliContext) -> ExitCode {
    crate::client::run_cli_command(ctx, async {
        let path = local_database(ctx, args.db);
        let res = run_backfill_links(path, args.dry_run).await?;
        ctx.out(&backfill_summary(&res));
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    use awm_db::migrations::run_migrations;

    fn seed(db_path: &std::path::Path) {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let db = open_local_db(Some(db_path)).await.unwrap();
            run_migrations(db.sqlite_pool()).await.unwrap();
            let now = "2026-01-01T00:00:00.000Z";
            awm_db::query("INSERT INTO projects (id, name, root_path, created_at, updated_at) VALUES ('p','P','/repo',?,?)")
                .bind(now).bind(now).execute(db.pool()).await.unwrap();
            awm_db::query("INSERT INTO tasks (id, project_id, title, files, summary, created_at, updated_at) VALUES ('t','p','T',?,?,?,?)")
                .bind(json!(["/repo/a.ts", "/repo/.claude/worktrees/w/b.ts", "c.ts", "/repo/a.ts"]).to_string())
                .bind(json!({"changed": "x", "files": ["/repo/.claude/worktrees/w/d.ts", "/other/e.ts"], "remaining": ""}).to_string())
                .bind(now).bind(now).execute(db.pool()).await.unwrap();
            awm_db::query("INSERT INTO subtasks (id, task_id, title, files, created_at, updated_at) VALUES ('s','t','S',?,?,?)")
                .bind(json!(["/repo/x.ts"]).to_string())
                .bind(now).bind(now).execute(db.pool()).await.unwrap();
            db.pool().close().await;
        });
    }

    async fn read(db_path: &std::path::Path) -> (Value, Value, Value) {
        let db = open_local_db(Some(db_path)).await.unwrap();
        let t = awm_db::query("SELECT files, summary FROM tasks WHERE id='t'")
            .fetch_one(db.pool())
            .await
            .unwrap();
        let s = awm_db::query("SELECT files FROM subtasks WHERE id='s'")
            .fetch_one(db.pool())
            .await
            .unwrap();
        let out = (
            parse_json(t.try_get("files").unwrap()),
            parse_json(t.try_get("summary").unwrap()),
            parse_json(s.try_get("files").unwrap()),
        );
        db.pool().close().await;
        out
    }

    #[test]
    fn dry_run_changes_nothing_then_relativises_and_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("awm-backfill-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("awm.db");
        seed(&db);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let dry = run_backfill_links(db.clone(), true).await.unwrap();
            assert_eq!((dry.tasks, dry.subtasks, dry.summaries), (1, 1, 1));
            assert_eq!(read(&db).await.0[0], "/repo/a.ts");
            assert_eq!(
                backfill_summary(&dry),
                "Would rewrite file links on 1 task(s), 1 subtask(s) and 1 handoff summary(ies) (dry run: nothing was changed).\n"
            );
            let done = run_backfill_links(db.clone(), false).await.unwrap();
            assert_eq!((done.tasks, done.subtasks, done.summaries), (1, 1, 1));
            let (tf, sum, sf) = read(&db).await;
            assert_eq!(tf, json!(["a.ts", "b.ts", "c.ts"]));
            assert_eq!(
                sum,
                json!({"changed": "x", "files": ["d.ts", "/other/e.ts"], "remaining": ""})
            );
            assert_eq!(sf, json!(["x.ts"]));
            let again = run_backfill_links(db.clone(), false).await.unwrap();
            assert_eq!((again.tasks, again.subtasks, again.summaries), (0, 0, 0));
            assert_eq!(
                backfill_summary(&again),
                "Rewrote file links on 0 task(s), 0 subtask(s) and 0 handoff summary(ies).\n"
            );
            let missing = run_backfill_links(dir.join("nope.db"), true).await.unwrap_err();
            assert!(missing.message.starts_with("Database not found: "));
        });
        let _ = std::fs::remove_dir_all(dir);
    }
}
