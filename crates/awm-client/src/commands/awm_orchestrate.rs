//! Runs a milestone, an epic's children or a list of tasks through parallel orchestrators
//! (`plugin/scripts/awm-orchestrate.mjs`). It only reads the board; its one write is the wave state file.

use std::path::Path;
use std::process::ExitCode;

use serde_json::{Map, Value, json};

use crate::api::{Request, api};
use crate::cli::{self, Args, CliError, usage};
use crate::delegate::{interp, items};
use crate::identity::{find_project, project_identity};
use crate::orchestrate::{self as orc, ScopeArgs};
use crate::{env, gates, js, repo_brief, tasks};

const SCOPE: &str =
    "(--milestone <name|id> | --parent <taskId> | --tasks <id,id,...>) [--project <name|id>]";
const STATE_SUBS: [&str; 5] = ["show", "set", "lease", "deploy", "resume"];

fn usage_text() -> String {
    [
        format!("usage: node awm-orchestrate.mjs status {SCOPE} [--max <n>] [--running <n>] [--kind auto|flat|nested] [--brief <file> | --state <file>] [--json]"),
        format!("       node awm-orchestrate.mjs next {SCOPE} --brief <file> [--max <n>] [--running <n>] [--batch <n>] [--branch-prefix <p>] [--kind auto|flat|nested] [--model sonnet|opus] [--confirm-opus] [--orchestrator <taskId>] [--no-state] [--state <file>] [--json]"),
        "       node awm-orchestrate.mjs brief [--milestone <name> | --scope <text>] [--project <name>] [--lock <file>] [--deploy ticket|batch]".to_owned(),
        "       node awm-orchestrate.mjs state show (--brief <file> | --state <file>) [--json]".to_owned(),
        "       node awm-orchestrate.mjs state set (--brief <file> | --state <file>) --task <id> [--status launched|done|failed|released] [--agent <id>] [--agent-name <n>] [--worktree <path>] [--branch <b>] [--note <t>]".to_owned(),
        "       node awm-orchestrate.mjs state lease (--brief <file> | --state <file>) (--name merge-deploy [--token <t>] [--task <id>] | --clear)".to_owned(),
        "       node awm-orchestrate.mjs state deploy (--brief <file> | --state <file>) --sha <sha>".to_owned(),
        "       node awm-orchestrate.mjs state resume (--brief <file> | --state <file>) [--json]".to_owned(),
    ]
    .join("\n")
}

fn other(err: impl ToString) -> CliError {
    CliError::Other(err.to_string())
}

fn get(path: &str) -> Result<Value, CliError> {
    let req = Request {
        timeout_ms: cli::FETCH_TIMEOUT_MS,
        ..Request::default()
    };
    Ok(api("GET", path, req)?)
}

fn cwd() -> Result<String, CliError> {
    Ok(std::env::current_dir()
        .map_err(other)?
        .to_string_lossy()
        .into_owned())
}

/// `--project` (id or name), else the project of the working directory's repository.
fn resolve_project(wanted: Option<&str>) -> Result<Value, CliError> {
    let projects = get("/api/projects")?;
    if let Some(wanted) = wanted {
        return orc::find_project_by_ref(&projects, wanted)
            .cloned()
            .ok_or_else(|| usage(format!("unknown project {wanted}")));
    }
    let cwd = cwd()?;
    find_project(&projects, &project_identity(&cwd), &cwd)
        .cloned()
        .ok_or_else(|| {
            usage(format!(
                "no AWM project for {cwd}: pass --project <name|id>"
            ))
        })
}

struct Scope {
    project: Value,
    label: String,
    tasks: Value,
}

/// The tickets of the scope, archived ones included.
fn load_scope(args: &ScopeArgs) -> Result<Scope, CliError> {
    let given = [&args.milestone, &args.parent, &args.tasks];
    if given.iter().filter(|s| s.is_some()).count() != 1 {
        return Err(usage("give exactly one of --milestone, --parent, --tasks"));
    }
    let project = resolve_project(args.project.as_deref())?;
    let pid = tasks::path_id(&project);
    let base = format!("/api/projects/{pid}/tasks?includeArchived=true");
    let name = interp(&project, "name");
    let (label, found) = if let Some(wanted) = &args.milestone {
        let milestones = get(&format!("/api/projects/{pid}/milestones"))?;
        let milestone = orc::find_milestone(&milestones, wanted)
            .ok_or_else(|| usage(format!("unknown milestone {wanted} in project {name}")))?;
        let id = js::encode_uri_component(&interp(milestone, "id"));
        (
            format!("milestone \"{}\"", interp(milestone, "name")),
            get(&format!("{base}&milestone={id}"))?,
        )
    } else if let Some(parent) = &args.parent {
        let id = js::encode_uri_component(parent);
        (
            format!("children of #{parent}"),
            get(&format!("{base}&parent={id}"))?,
        )
    } else {
        let ids = orc::parse_task_ids(args.tasks.as_deref().unwrap_or_default());
        if ids.is_empty() {
            return Err(usage("--tasks needs at least one task id"));
        }
        let all = get(&base)?;
        let find = |id: &String| items(&all).iter().rev().find(|t| t["id"] == id.as_str());
        let missing: Vec<&str> = ids
            .iter()
            .filter(|id| find(id).is_none())
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            return Err(usage(format!(
                "not a live task of project {name}: {}",
                missing.join(", ")
            )));
        }
        let picked: Vec<Value> = ids.iter().filter_map(|id| find(id).cloned()).collect();
        (format!("tasks {}", ids.join(", ")), picked.into())
    };
    Ok(Scope {
        project,
        label,
        tasks: found,
    })
}

fn scope_args(args: &Args) -> ScopeArgs {
    let get = |k: &str| args.get(k).map(str::to_owned);
    ScopeArgs {
        milestone: get("milestone"),
        parent: get("parent"),
        tasks: get("tasks"),
        project: get("project"),
    }
}

/// `path.resolve(p)`.
fn resolve(p: &str) -> Result<String, CliError> {
    let full = if Path::new(p).is_absolute() {
        js::join(&[p])
    } else {
        js::join(&[&cwd()?, p])
    };
    let trimmed = full.trim_end_matches(std::path::is_separator);
    Ok(if trimmed.is_empty() {
        full
    } else {
        trimmed.to_owned()
    })
}

fn parent_of(p: &str) -> String {
    Path::new(p)
        .parent()
        .map_or_else(|| p.to_owned(), |d| d.to_string_lossy().into_owned())
}

/// `--state`, else wave-state.json next to `--brief`.
fn state_path(args: &Args) -> Result<String, CliError> {
    if let Some(state) = args.get("state") {
        return resolve(state);
    }
    if let Some(brief) = args.get("brief") {
        return Ok(js::join(&[&parent_of(&resolve(brief)?), orc::STATE_FILE]));
    }
    Err(usage("give --brief <file> or --state <file>"))
}

/// The parsed state file, `Null` when there is none.
fn read_state(file: &str) -> Result<Value, CliError> {
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(e) => return Err(other(e)),
    };
    let failed = |why: String| CliError::Other(format!("{file}: {why}"));
    let value = js::parse(&String::from_utf8_lossy(&bytes))
        .ok_or_else(|| failed("the file is not valid JSON".to_owned()))?;
    orc::parse_state(&value).map_err(failed)
}

/// Merges `patch` into the state file and writes it atomically (tmp file + rename).
fn update_state(file: &str, patch: &Value) -> Result<Value, CliError> {
    let now = js::to_iso(js::now_ms());
    let next = orc::merge_state(&read_state(file)?, patch, &now);
    std::fs::create_dir_all(parent_of(file)).map_err(other)?;
    let tmp = format!("{file}.{}.tmp", std::process::id());
    std::fs::write(&tmp, format!("{}\n", js::stringify_pretty(&next))).map_err(other)?;
    std::fs::rename(&tmp, file).map_err(other)?;
    Ok(next)
}

/// Inserts the defined values only.
fn object<'a>(entries: impl IntoIterator<Item = (&'a str, Option<Value>)>) -> Value {
    let map: Map<String, Value> = entries
        .into_iter()
        .filter_map(|(k, v)| Some((k.to_owned(), v?)))
        .collect();
    map.into()
}

/// `<prefix><id>` with the id made git-safe.
fn branch_for(prefix: Option<&str>, id: &str) -> String {
    let Some(prefix) = prefix else {
        return String::new();
    };
    // Per UTF-16 unit, as the regex in the script.
    let safe: String = id
        .encode_utf16()
        .map(|u| match u8::try_from(u) {
            Ok(b) if b.is_ascii_alphanumeric() || b"._-".contains(&b) => b as char,
            _ => '-',
        })
        .collect();
    format!("{prefix}{safe}")
}

/// Records the launched tickets in the state file; a write failure only warns.
fn record_launched(args: &Args, project: &Value, prompts: &[Value]) {
    let now = js::to_iso(js::now_ms());
    let tickets: Map<String, Value> = prompts
        .iter()
        .map(|p| {
            let id = interp(p, "taskId");
            let ticket = json!({
                "status": "launched",
                "branch": branch_for(args.get("branch-prefix"), &id),
                "launchedAt": now,
                "kind": p["kind"],
                "subagentType": p["subagentType"],
                "model": p["model"],
            });
            (id, ticket)
        })
        .collect();
    let written = (|| {
        let brief = resolve(args.get("brief").unwrap_or_default())?;
        let patch = object([
            ("scope", Some(orc::scope_from_args(&scope_args(args)))),
            ("project", project.get("id").cloned()),
            ("brief", Some(brief.into())),
            (
                "orchestratorTaskId",
                args.get("orchestrator").map(Value::from),
            ),
            ("tickets", Some(tickets.into())),
        ]);
        update_state(&state_path(args)?, &patch)
    })();
    if let Err(e) = written {
        cli::err(&format!("awm-orchestrate: wave state not written: {e}\n"));
    }
}

/// The last batch deploy and the merges on the remote main branch since it.
fn deploy_status(args: &Args) -> Result<Value, CliError> {
    let state = read_state(&state_path(args)?)?;
    let deployed = &state["deployed"];
    if !js::truthy(deployed) {
        return Ok(json!({ "sha": null, "at": null, "undeployed": null }));
    }
    let cwd = cwd()?;
    if gates::git(&["fetch", "--quiet", "origin"], &cwd).is_err() {
        cli::err("awm-orchestrate: git fetch failed, the undeployed count may be old\n");
    }
    let range = format!("{}..origin/HEAD", interp(deployed, "sha"));
    let undeployed = gates::git(&["rev-list", "--count", "--first-parent", &range], &cwd)
        .ok()
        .map(|out| orc::number(&out));
    let mut out = deployed.as_object().cloned().unwrap_or_default();
    out.insert("undeployed".to_owned(), json!(undeployed.map(|n| n as i64)));
    Ok(out.into())
}

fn is_sha(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn run_state(args: &Args, sub: Option<&str>) -> Result<Value, CliError> {
    let Some(sub) = sub.filter(|s| STATE_SUBS.contains(s)) else {
        return Err(usage(match sub {
            Some(sub) => format!("unknown state subcommand {sub}"),
            None => "state needs show, set, lease, deploy or resume".to_owned(),
        }));
    };
    let file = state_path(args)?;
    let value = |k: &str| args.get(k).map(Value::from);
    let now = || js::to_iso(js::now_ms());
    match sub {
        "set" => {
            let task = args
                .get("task")
                .ok_or_else(|| usage("state set needs --task <id>"))?;
            if args
                .get("status")
                .is_some_and(|s| !orc::TICKET_STATUSES.contains(&s))
            {
                return Err(usage(format!(
                    "--status must be one of {}",
                    orc::TICKET_STATUSES.join(", ")
                )));
            }
            let fields = object([
                ("status", value("status")),
                ("agentId", value("agent")),
                ("agentName", value("agent-name")),
                ("worktree", value("worktree")),
                ("branch", value("branch")),
                ("note", value("note")),
            ]);
            let mut tickets = Map::new();
            tickets.insert(task.to_owned(), fields);
            let state = update_state(&file, &json!({ "tickets": tickets }))?;
            let status = &state["tickets"][task]["status"];
            let status = if js::truthy(status) {
                js::string(status)
            } else {
                "(no status)".to_owned()
            };
            Ok(format!("{file}: {task} {status}").into())
        }
        "lease" => {
            if args.has("clear") {
                update_state(&file, &json!({ "lease": null }))?;
                return Ok(format!("{file}: lease cleared").into());
            }
            let name = args
                .get("name")
                .ok_or_else(|| usage("state lease needs --name <lease> or --clear"))?;
            let lease = object([
                ("name", Some(name.into())),
                ("token", value("token")),
                ("holderTaskId", value("task")),
                ("at", Some(now().into())),
            ]);
            update_state(&file, &json!({ "lease": lease }))?;
            Ok(format!("{file}: lease {name} recorded").into())
        }
        "deploy" => {
            // Validated here: the value later reaches a git argument list.
            let sha = args
                .get("sha")
                .filter(|s| is_sha(s))
                .ok_or_else(|| usage("state deploy needs --sha <commit sha>"))?;
            update_state(&file, &json!({ "deployed": { "sha": sha, "at": now() } }))?;
            Ok(format!("{file}: deployed {sha} recorded").into())
        }
        _ => {
            let state = read_state(&file)?;
            if state.is_null() {
                return Err(usage(format!("no wave state at {file}")));
            }
            if sub == "show" {
                return Ok(if args.has("json") {
                    state
                } else {
                    orc::render_state(&state).into()
                });
            }
            resume(args, &state)
        }
    }
}

fn resume(args: &Args, state: &Value) -> Result<Value, CliError> {
    let scope = load_scope(&orc::args_from_state(state))?;
    // The list items lack the resume text and the harness agent id: read the detail of the recorded parked tickets.
    let mut full = Vec::new();
    for t in items(&scope.tasks) {
        let mut t = t.clone();
        let recorded = js::truthy(&state["tickets"][interp(&t, "id").as_str()]);
        if recorded && !items(&t["parked"]).is_empty() {
            let detail = cli::fetch_task(&interp(&t, "id"), cli::FETCH_TIMEOUT_MS)?;
            if let Some(map) = t.as_object_mut() {
                match detail.get("parked") {
                    Some(parked) => map.insert("parked".to_owned(), parked.clone()),
                    None => map.shift_remove("parked"),
                };
            }
        }
        full.push(t);
    }
    let rows = orc::classify_resume(state, &full, js::now_ms()).map_err(CliError::Other)?;
    if !args.has("json") {
        return Ok(orc::render_resume(state, &rows).into());
    }
    Ok(object([
        ("project", Some(project_ref(&scope.project))),
        ("scope", Some(scope.label.into())),
        ("scopeFlags", Some(orc::scope_flags(state).into())),
        ("brief", state.get("brief").cloned()),
        ("rows", Some(rows.into())),
    ]))
}

fn project_ref(project: &Value) -> Value {
    object([
        ("id", project.get("id").cloned()),
        ("name", project.get("name").cloned()),
    ])
}

struct Options {
    max: i64,
    batch: Option<i64>,
    running: Option<i64>,
}

fn wave_options(args: &Args) -> Result<Options, String> {
    let max = match args.get("max") {
        Some(v) => orc::positive_int(v, "max")?,
        None => orc::DEFAULT_MAX,
    };
    if max > orc::HARNESS_SUBAGENT_CAP {
        return Err(format!(
            "--max {max} is above the harness cap of {} concurrent subagents",
            orc::HARNESS_SUBAGENT_CAP
        ));
    }
    let batch = args
        .get("batch")
        .map(|v| orc::positive_int(v, "batch"))
        .transpose()?;
    let running = match args.get("running") {
        Some("0") => Some(0),
        Some(v) => Some(orc::positive_int(v, "running")?),
        None => None,
    };
    Ok(Options {
        max,
        batch,
        running,
    })
}

/// The open questions of the scope's tickets, read only when a ticket counts any; `None` when the request fails.
fn load_questions(project: &Value, plan: &orc::Plan) -> Option<Vec<Value>> {
    let any = plan
        .groups
        .iter()
        .flatten()
        .any(|t| t["openQuestions"].as_f64().is_some_and(|n| n > 0.0));
    if !any {
        return Some(Vec::new());
    }
    let path = format!(
        "/api/projects/{}/questions?status=open",
        tasks::path_id(project)
    );
    Some(orc::scope_questions(plan, &get(&path).ok()?))
}

fn status(
    args: &Args,
    scope: &Scope,
    plan: &orc::Plan,
    kind_flag: &str,
) -> Result<Value, CliError> {
    let questions = load_questions(&scope.project, plan);
    let deploy = if args.has("brief") || args.has("state") {
        Some(deploy_status(args)?)
    } else {
        None
    };
    let now = js::now_ms();
    let kind_of = |t: &Value| orc::kind_decision(t, kind_flag).0;
    if !args.has("json") {
        let extras = orc::StatusExtras {
            questions: Some(questions.as_deref()),
            kind_of: Some(&kind_of),
            deploy: deploy.as_ref(),
        };
        return Ok(orc::render_status(plan, &scope.label, now, &extras).into());
    }
    let slim = |t: &Value| {
        let (kind, reason) = orc::kind_decision(t, kind_flag);
        let or = |key: &str, fallback: Value| match &t[key] {
            Value::Null => fallback,
            v => v.clone(),
        };
        object([
            ("id", t.get("id").cloned()),
            ("title", t.get("title").cloned()),
            ("status", t.get("status").cloned()),
            ("priority", Some(or("priority", Value::Null))),
            ("isReady", Some((t["isReady"] != false).into())),
            ("blockedBy", Some(or("blockedBy", json!([])))),
            ("kind", Some(kind.into())),
            ("reason", Some(reason.into())),
        ])
    };
    let parked = orc::parked_entries(plan, now);
    let counts: Map<String, Value> = orc::GROUPS
        .iter()
        .map(|(k, _)| ((*k).to_owned(), plan.count(k).into()))
        .collect();
    let groups: Map<String, Value> = orc::GROUPS
        .iter()
        .map(|(k, _)| {
            let list: Vec<Value> = plan.group(k).iter().map(slim).collect();
            ((*k).to_owned(), list.into())
        })
        .collect();
    let launch: Vec<Value> = plan.launch.iter().map(|t| t["id"].clone()).collect();
    let questions = questions.map(|list| {
        list.iter()
            .map(|q| {
                let or_null = |key: &str| Some(q[key].clone());
                object([
                    ("id", q.get("id").cloned()),
                    ("taskId", q.get("taskId").cloned()),
                    ("subtaskId", or_null("subtaskId")),
                    ("question", q.get("question").cloned()),
                    ("options", or_null("options")),
                    ("askedByName", or_null("askedByName")),
                    ("createdAt", q.get("createdAt").cloned()),
                    ("age", Some(orc::question_age(&q["createdAt"], now).into())),
                ])
            })
            .collect::<Vec<_>>()
    });
    Ok(object([
        ("project", Some(project_ref(&scope.project))),
        ("scope", Some(scope.label.clone().into())),
        ("max", Some(plan.max.into())),
        ("running", Some(plan.running.into())),
        ("slots", Some(plan.slots.into())),
        ("counts", Some(counts.into())),
        ("deploy", deploy),
        ("parked", (!parked.is_empty()).then(|| parked.into())),
        ("groups", Some(groups.into())),
        ("launch", Some(launch.into())),
        ("questions", Some(json!(questions))),
    ]))
}

fn next(
    args: &Args,
    scope: &Scope,
    plan: &orc::Plan,
    kind_flag: &str,
    model: &str,
) -> Result<Value, CliError> {
    // Each launched ticket in full (the prompt inlines its plan) and the project once (Definition of Done).
    let full = plan
        .launch
        .iter()
        .map(|t| cli::fetch_task(&interp(t, "id"), cli::FETCH_TIMEOUT_MS))
        .collect::<Result<Vec<_>, _>>()?;
    let mut reasons = Vec::new();
    let candidates: Vec<orc::Candidate> = plan
        .launch
        .iter()
        .zip(&full)
        .map(|(t, detail)| {
            let task = if js::truthy(detail) { detail } else { t };
            let (kind, reason) = orc::kind_decision(task, kind_flag);
            reasons.push(reason);
            let agent_model = if kind == "nested" {
                model
            } else {
                orc::flat_model(task)
            };
            orc::Candidate {
                id: interp(t, "id"),
                kind: kind.to_owned(),
                model: agent_model.to_owned(),
            }
        })
        .collect();
    let running = plan.group("running");
    let kind_of = |t: &Value| orc::kind_decision(t, kind_flag).0;
    let running_kinds: Vec<&str> = running.iter().map(kind_of).collect();
    let running_flat_opus = running
        .iter()
        .filter(|t| kind_of(t) == "flat" && orc::has_opus_step(t))
        .count();
    let guard = orc::apply_opus_guard(
        &candidates,
        &running_kinds,
        running_flat_opus,
        model,
        args.has("confirm-opus"),
    );
    let project = if guard.kept.is_empty() {
        Value::Null
    } else {
        cli::fetch_project(&interp(&scope.project, "id"), cli::FETCH_TIMEOUT_MS)?
    };
    let dod = &project["definitionOfDone"];
    let mut prompts = Vec::new();
    for &i in &guard.kept {
        let (t, c) = (&plan.launch[i], &candidates[i]);
        let flat = c.kind == "flat";
        let prompt = orc::build_prompt(
            t,
            &args.get("brief").unwrap_or_default().into(),
            &branch_for(args.get("branch-prefix"), &c.id),
            &c.kind,
            &full[i],
            dod,
        )
        .map_err(CliError::Other)?;
        let verb = if flat { "Implement" } else { "Orchestrate" };
        let subagent = if flat {
            "awm:implementer"
        } else {
            "awm:orchestrator"
        };
        prompts.push(object([
            ("taskId", t.get("id").cloned()),
            ("title", t.get("title").cloned()),
            (
                "description",
                Some(format!("{verb} ticket {}", c.id).into()),
            ),
            ("kind", Some(c.kind.clone().into())),
            ("reason", Some(reasons[i].clone().into())),
            ("subagentType", Some(subagent.into())),
            ("model", Some(c.model.clone().into())),
            ("prompt", Some(prompt.into())),
        ]));
    }
    if !prompts.is_empty() && !args.has("no-state") {
        record_launched(args, &scope.project, &prompts);
    }
    let on_sonnet: Vec<String> = prompts
        .iter()
        .filter(|p| p["kind"] == "nested" && p["model"] == "sonnet")
        .map(|p| interp(p, "taskId"))
        .collect();
    let model_warning = (!on_sonnet.is_empty()).then(|| {
        format!(
            "Warning: nested ticket(s) {} launch their orchestrator on sonnet, which ends unfinished more often than opus (9.1% vs 2.1%); rerun `next` with `--model opus`.",
            on_sonnet.join(", ")
        )
    });
    let ready = plan.count("ready");
    if args.has("json") {
        return Ok(json!({
            "scope": scope.label,
            "running": plan.running,
            "max": plan.max,
            "slots": plan.slots,
            "waitingReady": ready as i64 - prompts.len() as i64,
            "opusWarning": guard.warning,
            "heldForOpus": guard.held,
            "modelWarning": model_warning,
            "prompts": prompts,
        }));
    }
    if prompts.is_empty() {
        return Ok(format!(
            "No ticket to launch ({}: {ready} ready, {} running of max {}, {} free slot(s)).",
            scope.label, plan.running, plan.max, plan.slots
        )
        .into());
    }
    let mut out = Vec::new();
    for warning in [&guard.warning, &model_warning].into_iter().flatten() {
        out.extend([warning.clone(), String::new()]);
    }
    let how = match plan.batch {
        Some(b) => format!("at most {b} per message"),
        None => "launch them all in one message".to_owned(),
    };
    out.push(format!(
        "{} prompt(s) for {} ({} free slot(s), {how}):",
        prompts.len(),
        scope.label,
        plan.slots
    ));
    for p in &prompts {
        out.push(String::new());
        out.push(format!(
            "----- {} {} ({}, {}: subagent_type \"{}\", model \"{}\") -----",
            interp(p, "taskId"),
            orc::json_title(p),
            interp(p, "kind"),
            interp(p, "reason"),
            interp(p, "subagentType"),
            interp(p, "model")
        ));
        out.push(interp(p, "prompt"));
    }
    Ok(out.join("\n").into())
}

fn body(argv: &[String]) -> Result<Value, CliError> {
    let args = cli::parse_args(
        argv,
        &[
            "milestone",
            "parent",
            "tasks",
            "project",
            "max",
            "running",
            "batch",
            "brief",
            "branch-prefix",
            "lock",
            "scope",
            "kind",
            "model",
            "awm-url",
            "state",
            "orchestrator",
            "task",
            "status",
            "agent",
            "agent-name",
            "worktree",
            "branch",
            "note",
            "name",
            "token",
            "deploy",
            "sha",
        ],
        &["json", "confirm-opus", "no-state", "clear"],
    )?;
    let mut positional = args.positional.iter().map(String::as_str);
    let command = positional.next();
    let rest: Vec<&str> = positional.collect();
    let Some(command) = command.filter(|c| ["status", "next", "brief", "state"].contains(c)) else {
        return Err(usage(match command {
            Some(c) => format!("unknown command {c}"),
            None => "a command is required".to_owned(),
        }));
    };
    let allowed = usize::from(command == "state");
    if let Some(extra) = rest.get(allowed) {
        return Err(usage(format!("unexpected argument {extra}")));
    }
    if let Some(url) = args.get("awm-url") {
        env::set_awm_url(url);
    }

    if command == "brief" {
        if args.has("milestone") && args.has("scope") {
            return Err(usage("use either --milestone or --scope, not both"));
        }
        let scope = match args.get("milestone") {
            Some(m) => format!("milestone \"{m}\""),
            None => args.get("scope").unwrap_or_default().to_owned(),
        };
        let deploy = args.get("deploy").unwrap_or("ticket");
        if !orc::DEPLOY_MODES.contains(&deploy) {
            return Err(usage(format!(
                "--deploy must be one of {}",
                orc::DEPLOY_MODES.join(", ")
            )));
        }
        let mut out = orc::brief_skeleton(
            &scope,
            args.get("lock").unwrap_or(crate::lock::DEFAULT_LOCK),
            args.get("project").unwrap_or("<project>"),
            deploy,
        );
        let notes = repo_brief::repo_brief();
        if !notes.is_empty() {
            out = format!("{out}\n\n{notes}");
        }
        return Ok(out.into());
    }

    if command == "state" {
        return run_state(&args, rest.first().copied());
    }

    if command == "next" && !args.has("brief") {
        return Err(usage(
            "next needs --brief <file> (write it with the brief command first)",
        ));
    }
    let opts = wave_options(&args).map_err(CliError::Usage)?;
    let kind_flag = args.get("kind").unwrap_or("auto");
    if !orc::AGENT_KINDS.contains(&kind_flag) {
        return Err(usage(format!(
            "--kind must be one of {}",
            orc::AGENT_KINDS.join(", ")
        )));
    }
    let model = args.get("model").unwrap_or("sonnet");
    if model != "opus" && model != "sonnet" {
        return Err(usage("--model must be opus or sonnet"));
    }
    let scope = load_scope(&scope_args(&args))?;
    let plan = orc::plan_wave(items(&scope.tasks), opts.max, opts.batch, opts.running);
    if command == "status" {
        status(&args, &scope, &plan, kind_flag)
    } else {
        next(&args, &scope, &plan, kind_flag, model)
    }
}

pub fn run() -> ExitCode {
    cli::run_cli("awm-orchestrate", &usage_text(), body)
}
