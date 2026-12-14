//! `awm task import <file>` and `awm task migrate <url> <project>` (AWM-798): REST clients of
//! `POST /api/projects/:id/import` and `.../import/remote`, as `cli/task-cmd.ts`. The server does all parsing; the
//! CLI previews first (`dryRun: true`) and writes only when the preview has no errors.

use crate::client::{Api, ApiRequest, CliContext, CliError, CommonOptions, Method};
use crate::resolve::resolve_project;
use awm_shared::model_d::{ImportResult, RemoteImportResult};
use serde_json::{Map, Value, json};

const IMPORT_FIELDS: &[&str] = awm_shared::model_d::IMPORT_FIELDS;
const IMPORT_SOURCES: &[&str] = awm_shared::model_d::IMPORT_SOURCES;
const EXPORT_SCOPES: &[&str] = awm_shared::model_d::EXPORT_SCOPES;
const STATUSES: &[&str] = &["todo", "in_progress", "in_review", "done", "blocked"];
const ISSUE_LINES: usize = 10;

/// Flags shared by `import` and `migrate`.
#[derive(clap::Args, Debug, Clone, Default)]
pub struct MigrationFlags {
    /// leave out tasks whose title already exists in the project
    #[arg(long)]
    pub skip_duplicates: bool,
    /// keep the file's (original) created / completed times instead of the import time
    #[arg(long)]
    pub preserve_timestamps: bool,
    /// assign open tasks to this project's agents by the (original) assignee name
    #[arg(long)]
    pub map_assignees: bool,
    /// only print the preview; write nothing
    #[arg(long)]
    pub dry_run: bool,
}

#[derive(clap::Args, Debug, Clone, Default)]
pub struct ImportArgs {
    /// awm-json | csv | trello (default: inferred from the extension and content)
    #[arg(long, value_name = "format", allow_hyphen_values = true)]
    pub format: Option<String>,
    /// CSV column mapping "Column=field,..." (field: title, status, labels, ... field:<name> or ignore); detected columns otherwise
    #[arg(long, value_name = "pairs", allow_hyphen_values = true)]
    pub map: Option<String>,
    /// file status value -> AWM status, "Doing=in_progress,Shipped=done"
    #[arg(long, value_name = "pairs", allow_hyphen_values = true)]
    pub status_map: Option<String>,
    /// CSV delimiter: "," ";" or tab (default: detected)
    #[arg(long, value_name = "char", allow_hyphen_values = true)]
    pub delimiter: Option<String>,
    #[command(flatten)]
    pub flags: MigrationFlags,
}

#[derive(clap::Args, Debug, Clone, Default)]
pub struct MigrateArgs {
    /// the other AWM's token (env AWM_REMOTE_TOKEN); --token stays this server's
    #[arg(long, value_name = "token", allow_hyphen_values = true)]
    pub remote_token: Option<String>,
    /// all | open | done (default all)
    #[arg(long, value_name = "scope", allow_hyphen_values = true)]
    pub scope: Option<String>,
    /// leave archived done tasks out
    #[arg(long)]
    pub no_archived: bool,
    /// leave task documents out
    #[arg(long)]
    pub no_documents: bool,
    #[command(flatten)]
    pub flags: MigrationFlags,
}

/// `.json` or a leading `{` / `[` with `"cards":` = Trello, other JSON = AWM export, everything else CSV.
pub fn infer_import_source(file_name: &str, content: &str) -> &'static str {
    let head: String = content.chars().take(200_000).collect();
    let is_json =
        file_name.to_lowercase().ends_with(".json") || head.trim_start().starts_with(['{', '[']);
    if !is_json {
        "csv"
    } else if has_cards_key(&head) {
        "trello"
    } else {
        "awm-json"
    }
}

/// `"cards"\s*:` anywhere.
fn has_cards_key(head: &str) -> bool {
    head.match_indices("\"cards\"")
        .any(|(i, m)| head[i + m.len()..].trim_start().starts_with(':'))
}

/// `A=b,C=d` -> pairs; the last `=` of an item splits (a header may contain `=`), items are trimmed, empty ones skipped.
fn parse_pairs(flag: &str, text: &str) -> Result<Vec<(String, String)>, CliError> {
    let mut out = Vec::new();
    for item in text.split(',') {
        if item.trim().is_empty() {
            continue;
        }
        let (key, value) = item
            .rsplit_once('=')
            .map_or(("", ""), |(k, v)| (k.trim(), v.trim()));
        if key.is_empty() || value.is_empty() {
            return Err(CliError::usage(format!(
                "{flag}: expected \"name=value,...\" (got \"{}\")",
                item.trim()
            )));
        }
        out.push((key.to_string(), value.to_string()));
    }
    Ok(out)
}

fn is_import_field(f: &str) -> bool {
    IMPORT_FIELDS.contains(&f)
        || f.strip_prefix("field:")
            .is_some_and(|n| (1..=100).contains(&n.chars().count()))
}

fn plural(n: i64, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

fn preview_text(r: &ImportResult, project: &str) -> String {
    let c = &r.counts;
    let source = serde_json::to_value(r.source)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    let preset = r
        .detected
        .as_ref()
        .and_then(|d| serde_json::to_value(d.preset).ok())
        .and_then(|v| v.as_str().map(|s| format!(" ({s})")))
        .unwrap_or_default();
    let skipped = if c.skipped > 0 {
        format!(", {} skipped", c.skipped)
    } else {
        String::new()
    };
    let mut lines = vec![format!(
        "preview {source}{preset} into {project}: {}, {}, {}{skipped}",
        plural(c.rows, "row"),
        plural(c.tasks, "task"),
        plural(c.subtasks, "subtask")
    )];
    // Server order is the status order; a BTreeMap would sort alphabetically.
    let by_status: Vec<String> = STATUSES
        .iter()
        .filter_map(|s| {
            c.by_status
                .get(*s)
                .filter(|n| **n > 0)
                .map(|n| format!("{s} {n}"))
        })
        .collect();
    if !by_status.is_empty() {
        lines.push(format!("  status: {}", by_status.join(", ")));
    }
    if !c.labels_new.is_empty() {
        let names: Vec<&str> = c.labels_new.iter().map(|l| l.name.as_str()).collect();
        lines.push(format!("  new labels: {}", names.join(", ")));
    }
    if !c.milestones_new.is_empty() {
        lines.push(format!("  new milestones: {}", c.milestones_new.join(", ")));
    }
    if c.duplicate_titles > 0 {
        lines.push(format!(
            "  titles that already exist: {} (--skip-duplicates leaves them out)",
            c.duplicate_titles
        ));
    }
    if let Some(n) = c.assignees_mapped.filter(|n| *n > 0) {
        lines.push(format!("  assigned by name: {}", plural(n, "task")));
    }
    let mut issues = |label: &str, items: &[awm_shared::model_d::ImportIssue], total: i64| {
        if total == 0 {
            return;
        }
        lines.push(format!("  {label} ({total}):"));
        for w in items.iter().take(ISSUE_LINES) {
            let row = w.row.map_or(String::new(), |r| format!("row {r}: "));
            lines.push(format!("    {row}{}", w.message));
        }
        let shown = items.len().min(ISSUE_LINES) as i64;
        if total > shown {
            lines.push(format!("    ... and {} more", total - shown));
        }
    };
    issues("warnings", &r.warnings, r.warning_count);
    issues("errors", &r.errors, r.error_count);
    format!("{}\n", lines.join("\n"))
}

/// The import options shared by `task import` and `task migrate`.
fn migration_options(f: &MigrationFlags) -> Map<String, Value> {
    let mut o = Map::new();
    if f.skip_duplicates {
        o.insert("skipDuplicateTitles".into(), json!(true));
    }
    if f.preserve_timestamps {
        o.insert("preserveTimestamps".into(), json!(true));
    }
    if f.map_assignees {
        o.insert("mapAssignees".into(), json!(true));
    }
    o
}

fn created_line(verb: &str, r: &ImportResult, project: &str) -> Result<String, CliError> {
    let c = r
        .created
        .as_ref()
        .ok_or_else(|| CliError::new("The server did not report what was created"))?;
    Ok(format!(
        "{verb} {}, {} into {project} ({}, {})\n",
        plural(c.tasks, "task"),
        plural(c.subtasks, "subtask"),
        plural(c.labels, "new label"),
        plural(c.milestones, "new milestone")
    ))
}

pub async fn import(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    file: &str,
    a: ImportArgs,
) -> Result<(), CliError> {
    if a.format
        .as_deref()
        .is_some_and(|f| !IMPORT_SOURCES.contains(&f))
    {
        return Err(CliError::usage(format!(
            "--format must be one of {}",
            IMPORT_SOURCES.join(", ")
        )));
    }
    let delimiter = match a.delimiter.as_deref() {
        None => None,
        Some("tab" | "\\t") => Some("\t"),
        Some(d @ ("," | ";")) => Some(d),
        Some(_) => {
            return Err(CliError::usage(
                "--delimiter must be \",\", \";\" or \"tab\"",
            ));
        }
    };
    let status_pairs = a
        .status_map
        .as_deref()
        .map_or(Ok(vec![]), |t| parse_pairs("--status-map", t))?;
    if let Some((_, v)) = status_pairs
        .iter()
        .find(|(_, v)| !STATUSES.contains(&v.as_str()))
    {
        return Err(CliError::usage(format!(
            "--status-map: \"{v}\" is not a status ({})",
            STATUSES.join(", ")
        )));
    }
    let map_pairs = a
        .map
        .as_deref()
        .map_or(Ok(vec![]), |t| parse_pairs("--map", t))?;
    if let Some((_, v)) = map_pairs
        .iter()
        .find(|(_, v)| v != "ignore" && !is_import_field(v))
    {
        return Err(CliError::usage(format!(
            "--map: \"{v}\" is not an import field ({}, field:<name>, ignore)",
            IMPORT_FIELDS.join(", ")
        )));
    }

    let bytes = std::fs::read(ctx.cwd.join(file)).map_err(|e| {
        let code = match e.kind() {
            std::io::ErrorKind::NotFound => "ENOENT".to_string(),
            std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
            _ => e.to_string(),
        };
        CliError::usage(format!("Cannot read {file}: {code}"))
    })?;
    let content = String::from_utf8_lossy(&bytes).into_owned();
    let source = a
        .format
        .clone()
        .unwrap_or_else(|| infer_import_source(file, &content).to_string());
    if !map_pairs.is_empty() && source != "csv" {
        return Err(CliError::usage("--map applies to CSV files only"));
    }

    let p = resolve_project(ctx, api, opts.project.as_deref()).await?;
    let (pid, pname) = (p.project.id.clone(), p.project.name.clone());
    let mut options = migration_options(&a.flags);
    options.insert(
        "fileName".into(),
        json!(file.rsplit(['/', '\\']).next().unwrap_or_default()),
    );
    if let Some(d) = delimiter {
        options.insert("delimiter".into(), json!(d));
    }
    if !status_pairs.is_empty() {
        let m: Map<String, Value> = status_pairs
            .into_iter()
            .map(|(k, v)| (k, json!(v)))
            .collect();
        options.insert("statusMap".into(), Value::Object(m));
    }
    let post = |options: &Map<String, Value>, dry_run: bool| {
        let body =
            json!({"source": source, "content": content, "dryRun": dry_run, "options": options});
        api.call::<ImportResult>(ApiRequest::with(
            Method::Post,
            format!("/api/projects/{pid}/import"),
            body,
        ))
    };

    if !map_pairs.is_empty() {
        // Column indexes come from a first preview with the detected mapping; --map then overrides by header name.
        let columns = post(&options, true).await?.columns.unwrap_or_default();
        let names = || {
            columns
                .iter()
                .map(|c| c.header.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        };
        for (header, _) in &map_pairs {
            if !columns
                .iter()
                .any(|c| c.header.to_lowercase() == header.to_lowercase())
            {
                return Err(CliError::usage(format!(
                    "--map: no column \"{header}\" (columns: {})",
                    names()
                )));
            }
        }
        let cols: Vec<Value> = columns
            .iter()
            .map(|c| {
                // The last pair wins, as the Node Map does.
                match map_pairs
                    .iter()
                    .rev()
                    .find(|(h, _)| h.to_lowercase() == c.header.to_lowercase())
                {
                    None => json!(c.field),
                    Some((_, f)) if f == "ignore" => Value::Null,
                    Some((_, f)) => json!(f),
                }
            })
            .collect();
        options.insert("columns".into(), Value::Array(cols));
    }

    let preview = post(&options, true).await?;
    ctx.out(&preview_text(&preview, &pname));
    if !preview.ok {
        return Err(CliError::new(format!(
            "Nothing imported: the file has {}",
            plural(preview.error_count, "error")
        )));
    }
    if a.flags.dry_run {
        ctx.out("dry run: nothing written\n");
        return Ok(());
    }
    let done = post(&options, false).await?;
    ctx.out(&created_line("imported", &done, &pname)?);
    Ok(())
}

pub async fn migrate(
    ctx: &CliContext,
    api: &Api,
    opts: &CommonOptions,
    url: &str,
    remote_project: &str,
    a: MigrateArgs,
) -> Result<(), CliError> {
    if a.scope
        .as_deref()
        .is_some_and(|s| !EXPORT_SCOPES.contains(&s))
    {
        return Err(CliError::usage(format!(
            "--scope must be one of {}",
            EXPORT_SCOPES.join(", ")
        )));
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| {
        CliError::usage(format!(
            "Not a URL: {url} (expected the remote AWM's address, e.g. http://192.168.1.20:4000)"
        ))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(CliError::usage("The remote URL must be http or https"));
    }
    let remote_token = a
        .remote_token
        .clone()
        .or_else(|| ctx.env.get("AWM_REMOTE_TOKEN").cloned())
        .unwrap_or_default();
    let remote_token = remote_token.trim();

    let p = resolve_project(ctx, api, opts.project.as_deref()).await?;
    let (pid, pname) = (p.project.id.clone(), p.project.name.clone());
    let body = |dry_run: bool| {
        let mut b = json!({
            "url": url, "project": remote_project, "dryRun": dry_run,
            "options": migration_options(&a.flags),
        });
        if !remote_token.is_empty() {
            b["token"] = json!(remote_token);
        }
        if let Some(s) = &a.scope {
            b["scope"] = json!(s);
        }
        if a.no_archived {
            b["includeArchived"] = json!(false);
        }
        if a.no_documents {
            b["documents"] = json!(false);
        }
        b
    };
    let post = |dry_run: bool| {
        api.call::<RemoteImportResult>(ApiRequest::with(
            Method::Post,
            format!("/api/projects/{pid}/import/remote"),
            body(dry_run),
        ))
    };

    let preview = post(true).await?;
    ctx.out(&format!(
        "pulled \"{}\" ({}) from {}\n",
        preview.remote.project.name, preview.remote.project.id, preview.remote.url
    ));
    ctx.out(&preview_text(&preview.result, &pname));
    if !preview.result.ok {
        return Err(CliError::new(format!(
            "Nothing imported: the remote export has {}",
            plural(preview.result.error_count, "error")
        )));
    }
    if a.flags.dry_run {
        ctx.out("dry run: nothing written\n");
        return Ok(());
    }
    let done = post(false).await?;
    ctx.out(&created_line("migrated", &done.result, &pname)?);
    Ok(())
}
