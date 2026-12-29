//! Counts or a few rows of a project's tasks (`plugin/scripts/awm-tasks.mjs`). Read only.

use std::process::ExitCode;

use serde_json::Value;

use crate::api::{Request, api};
use crate::cli::{self, CliError, usage};
use crate::delegate::{interp, items};
use crate::identity::{find_project, project_identity};
use crate::orchestrate::{find_milestone, find_project_by_ref, number};
use crate::secrets::agent_headers;
use crate::{env, js, tasks};

const USAGE: &str = "usage: node awm-tasks.mjs [--project <name|id>] [--list] [--status <s,s>] [--priority <p,p>] [--milestone <name|id|none>] [--assignee <name|id|none>] [--q <text>] [--limit <n>] [--archived] [--agent <agentId>]";
const FILTERS: [&str; 6] = ["status", "priority", "milestone", "assignee", "q", "limit"];

/// `URLSearchParams.toString()` of one name or value.
fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"*-._".contains(&b) {
            out.push(b as char);
        } else if b == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let mut values = vec!["project", "agent"];
    values.extend(FILTERS);
    let args = cli::parse_args(argv, &values, &["list", "archived"])?;
    if let Some(extra) = args.positional.first() {
        return Err(usage(format!("unknown argument {extra}")));
    }
    let limit = args.get("limit").map_or(tasks::DEFAULT_LIMIT, number);
    if !(limit.is_finite() && limit.fract() == 0.0 && limit >= 1.0) {
        return Err(usage("--limit must be a positive integer"));
    }

    let agent = args
        .get("agent")
        .map_or_else(|| env::var("AWM_AGENT_ID"), str::to_owned);
    let headers: Vec<(String, String)> = agent_headers(&agent, "")
        .into_iter()
        .map(|(n, v)| (n.to_owned(), v))
        .collect();
    let get = |path: &str| {
        let req = Request {
            headers: headers.clone(),
            timeout_ms: cli::FETCH_TIMEOUT_MS,
            ..Request::default()
        };
        api("GET", path, req)
    };

    let projects = get("/api/projects")?;
    let cwd = std::env::current_dir()
        .map_err(|e| CliError::Other(e.to_string()))?
        .to_string_lossy()
        .into_owned();
    let project = match args.get("project") {
        Some(by_ref) => find_project_by_ref(&projects, by_ref),
        None => find_project(&projects, &project_identity(&cwd), &cwd),
    }
    .ok_or_else(|| {
        usage(format!(
            "no AWM project for {}: pass --project <name|id>",
            args.get("project").unwrap_or(&cwd)
        ))
    })?;
    let base = format!("/api/projects/{}", tasks::path_id(project));

    let list = args.has("list") || FILTERS.iter().any(|f| args.has(f));
    let milestones = if !list || args.has("milestone") {
        get(&format!("{base}/milestones"))?
    } else {
        Value::Null
    };

    let mut query = vec![("view", "card".to_owned())];
    if args.has("archived") {
        query.push(("includeArchived", "true".to_owned()));
    }
    for f in ["status", "priority", "q"] {
        if let Some(v) = args.get(f) {
            query.push((f, v.to_owned()));
        }
    }
    if let Some(wanted) = args.get("milestone") {
        let id = if wanted.to_lowercase() == "none" {
            Some("none".to_owned())
        } else {
            find_milestone(&milestones, wanted)
                .filter(|m| js::truthy(&m["id"]))
                .map(|m| js::string(&m["id"]))
        };
        let id = id.ok_or_else(|| {
            usage(format!(
                "unknown milestone {wanted} in project {}",
                interp(project, "name")
            ))
        })?;
        query.push(("milestone", id));
    }
    let query: Vec<String> = query
        .iter()
        .map(|(k, v)| format!("{k}={}", form_encode(v)))
        .collect();
    let found = get(&format!("{base}/tasks?{}", query.join("&")))?;

    let archived = args.has("archived");
    let text = if list {
        let rows = tasks::by_assignee(items(&found), args.get("assignee"));
        tasks::render_list(project, &rows, limit, archived)
    } else {
        tasks::render_counts(project, items(&found), items(&milestones), archived)
    };
    Ok(text.into())
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-tasks", USAGE, body)
}
