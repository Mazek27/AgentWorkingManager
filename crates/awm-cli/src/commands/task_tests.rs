//! Tests of `awm task ...` and `awm status` against a mock REST server. Fixtures are recorded from the Node CLI
//! (`golden/format.json`, `golden/task_cmd.json`; see `golden/record-task.sh`).

use super::run;
use crate::cli::{Cli, Command};
use crate::client::CliContext;
use crate::commands::status;
use clap::Parser;
use serde_json::{Value, json};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// One request the mock saw: `METHOD path`, the agent header and the JSON body.
type Seen = Arc<Mutex<Vec<(String, Option<String>, Value)>>>;
type Route = (&'static str, String, u16, String);

/// Mock REST server: answers `(method, path, status, body)` routes (404 otherwise), records every request.
async fn mock(routes: Vec<Route>) -> (String, Seen) {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let seen: Seen = Arc::default();
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let (text, at) = loop {
                let n = s.read(&mut chunk).await.unwrap();
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if let Some(at) = text.find("\r\n\r\n") {
                    let want = text[..at]
                        .to_lowercase()
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: ").map(str::to_string))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if buf.len() >= at + 4 + want || n == 0 {
                        break (text, at);
                    }
                }
            };
            let mut first = text.lines().next().unwrap().split(' ');
            let (method, path) = (first.next().unwrap(), first.next().unwrap().to_string());
            let agent = text[..at].lines().find_map(|l| {
                l.to_lowercase()
                    .strip_prefix("x-awm-agent-id: ")
                    .map(str::to_string)
            });
            log.lock().unwrap().push((
                format!("{method} {path}"),
                agent,
                serde_json::from_str(&text[at + 4..]).unwrap_or(Value::Null),
            ));
            let (code, body) = routes
                .iter()
                .find(|(m, p, _, _)| *m == method && *p == path)
                .map_or((404, r#"{"error":"Not found"}"#.to_string()), |r| {
                    (r.2, r.3.clone())
                });
            let res = format!(
                "HTTP/1.1 {code} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            s.write_all(res.as_bytes()).await.unwrap();
        }
    });
    (url, seen)
}

/// A context with captured `out` / `err`.
fn ctx(env: &[(&str, &str)]) -> (CliContext, Arc<Mutex<String>>, Arc<Mutex<String>>) {
    let out: Arc<Mutex<String>> = Arc::default();
    let err: Arc<Mutex<String>> = Arc::default();
    let (o, e) = (out.clone(), err.clone());
    let mut c = CliContext::from_process();
    c.env = env
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    c.home_dir = Some("/nonexistent-awm-home".into());
    c.cwd = "/nonexistent-cwd".into();
    c.columns = Some(100);
    c.stdout = Arc::new(move |t| o.lock().unwrap().push_str(t));
    c.stderr = Arc::new(move |t| e.lock().unwrap().push_str(t));
    (c, out, err)
}

/// Runs `awm <words> --url <url>` like the binary; returns (exit, out, err).
async fn go(url: &str, env: &[(&str, &str)], words: &[&str]) -> (ExitCode, String, String) {
    let (c, out, err) = ctx(env);
    let argv = ["awm"]
        .into_iter()
        .chain(words.iter().copied())
        .chain(["--url", url]);
    let code = match Cli::try_parse_from(argv).unwrap().command {
        Command::Task(a) => run(a, &c).await,
        Command::Status(a) => status::run(a, &c).await,
        _ => panic!("task or status"),
    };
    let (o, e) = (out.lock().unwrap().clone(), err.lock().unwrap().clone());
    (code, o, e)
}

fn ok(code: ExitCode) -> bool {
    code == ExitCode::SUCCESS
}

fn task_cmd() -> Value {
    serde_json::from_str(include_str!("../../golden/task_cmd.json")).unwrap()
}

fn format_golden() -> Value {
    serde_json::from_str(include_str!("../../golden/format.json")).unwrap()
}

fn project_routes(g: &Value) -> Vec<Route> {
    let pid = g["project"]["id"].as_str().unwrap();
    vec![
        (
            "GET",
            "/api/projects".into(),
            200,
            format!("[{}]", g["project"]),
        ),
        (
            "GET",
            format!("/api/projects/{pid}/tasks?status=todo%2Cin_progress%2Cblocked"),
            200,
            g["tasks"].to_string(),
        ),
    ]
}

#[tokio::test]
async fn list_matches_the_node_output_and_json_is_raw() {
    let g = task_cmd();
    let (url, _) = mock(project_routes(&g)).await;
    let name = g["project"]["name"].as_str().unwrap();
    let (code, out, _) = go(&url, &[], &["task", "list", "--project", name]).await;
    assert!(ok(code));
    assert_eq!(out, g["list"].as_str().unwrap());
    let (_, json, _) = go(&url, &[], &["task", "list", "--json", "--project", name]).await;
    assert_eq!(
        json,
        format!("{}\n", serde_json::to_string_pretty(&g["tasks"]).unwrap())
    );
}

#[tokio::test]
async fn list_without_tasks_says_so() {
    let g = task_cmd();
    let mut routes = project_routes(&g);
    routes[1].3 = "[]".into();
    let (url, _) = mock(routes).await;
    let name = g["project"]["name"].as_str().unwrap();
    let (_, out, _) = go(&url, &[], &["task", "list", "--project", name]).await;
    assert_eq!(out, "No open tasks.\n");
}

#[tokio::test]
async fn status_matches_the_node_output() {
    let g = task_cmd();
    let (url, _) = mock(project_routes(&g)).await;
    let name = g["project"]["name"].as_str().unwrap();
    let (code, out, _) = go(&url, &[], &["status", "--project", name]).await;
    assert!(ok(code));
    assert_eq!(out, g["status"].as_str().unwrap());
    let (_, out, _) = go(&url, &[], &["status", "--json", "--project", name]).await;
    assert_eq!(out, g["statusJson"].as_str().unwrap());
}

#[tokio::test]
async fn status_is_silent_on_failure_unless_verbose() {
    let g = task_cmd();
    let (url, _) = mock(project_routes(&g)).await;
    let (code, out, err) = go(&url, &[], &["status", "--project", "nope"]).await;
    assert!(ok(code) && out.is_empty() && err.is_empty());
    let (code, out, err) = go(&url, &[], &["status", "--verbose", "--project", "nope"]).await;
    assert!(!ok(code) && out.is_empty());
    assert!(
        err.starts_with("Unknown AWM project \"nope\". Known: "),
        "{err}"
    );
    let (code, _, err) = go("http://127.0.0.1:1", &[], &["status", "--verbose"]).await;
    assert!(!ok(code) && err.starts_with("AWM server not reachable at "));
}

#[tokio::test]
async fn show_prints_the_detail_text_of_the_node_golden() {
    let g = format_golden();
    let case = &g["detail"][1];
    let route = (
        "GET",
        "/api/tasks/AWM-12".into(),
        200,
        case["task"].to_string(),
    );
    let (url, seen) = mock(vec![route]).await;
    let (code, out, _) = go(&url, &[], &["task", "show", "AWM-12"]).await;
    assert!(ok(code));
    assert_eq!(out, case["expected"].as_str().unwrap());
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn claim_as_agent_posts_and_prints_the_warning() {
    let g = format_golden();
    let task = g["detail"][0]["task"].clone();
    let mut claimed = task.clone();
    claimed["wipWarning"] = json!("WIP limit 1 exceeded");
    let (url, seen) = mock(vec![
        ("GET", "/api/tasks/AWM-12".into(), 200, task.to_string()),
        (
            "POST",
            "/api/tasks/AbCdEfGh1234/claim".into(),
            200,
            claimed.to_string(),
        ),
    ])
    .await;
    let (code, out, _) = go(
        &url,
        &[("AWM_AGENT_ID", "ag1")],
        &["task", "claim", "AWM-12"],
    )
    .await;
    assert!(ok(code), "{out}");
    assert_eq!(
        out,
        "claimed AbCdEfGh \"Port the CLI\"\nWIP limit 1 exceeded\n"
    );
    let seen = seen.lock().unwrap();
    assert_eq!(seen[1].0, "POST /api/tasks/AbCdEfGh1234/claim");
    assert_eq!(seen[1].1.as_deref(), Some("ag1"));
}

#[tokio::test]
async fn claim_as_human_patches_and_refuses_closed_states() {
    let g = format_golden();
    let task = g["detail"][0]["task"].clone();
    let mut done = task.clone();
    done["status"] = json!("done");
    let (url, seen) = mock(vec![
        ("GET", "/api/tasks/AWM-12".into(), 200, task.to_string()),
        ("GET", "/api/tasks/AWM-13".into(), 200, done.to_string()),
        (
            "PATCH",
            "/api/tasks/AbCdEfGh1234".into(),
            200,
            task.to_string(),
        ),
    ])
    .await;
    let (code, out, _) = go(&url, &[], &["task", "claim", "AWM-12"]).await;
    assert!(ok(code));
    assert_eq!(
        out,
        "started AbCdEfGh \"Port the CLI\" (unassigned; set AWM_AGENT_ID to claim as an agent)\n"
    );
    assert_eq!(seen.lock().unwrap()[1].2, json!({"status": "in_progress"}));
    let (code, _, err) = go(&url, &[], &["task", "claim", "AWM-13"]).await;
    assert!(!ok(code));
    assert_eq!(err, "Task is done\n");
}

#[tokio::test]
async fn done_notes_first_warns_about_open_subtasks_and_skips_done_tasks() {
    let g = format_golden();
    let task = g["detail"][0]["task"].clone(); // 3 subtasks, 1 done
    let mut finished = task.clone();
    finished["status"] = json!("done");
    let (url, seen) = mock(vec![
        ("GET", "/api/tasks/AWM-12".into(), 200, task.to_string()),
        ("GET", "/api/tasks/AWM-13".into(), 200, finished.to_string()),
        (
            "POST",
            "/api/tasks/AbCdEfGh1234/notes".into(),
            201,
            "{}".into(),
        ),
        (
            "PATCH",
            "/api/tasks/AbCdEfGh1234".into(),
            200,
            finished.to_string(),
        ),
    ])
    .await;
    let (code, out, err) = go(&url, &[], &["task", "done", "AWM-12", "--note", "wrap up"]).await;
    assert!(ok(code));
    assert_eq!(out, "done AbCdEfGh \"Port the CLI\"\n");
    assert_eq!(err, "warning: 2 subtasks still open\n");
    let kinds: Vec<String> = seen.lock().unwrap().iter().map(|s| s.0.clone()).collect();
    assert_eq!(
        kinds[1..],
        [
            "POST /api/tasks/AbCdEfGh1234/notes",
            "PATCH /api/tasks/AbCdEfGh1234"
        ]
    );
    let (_, out, _) = go(&url, &[], &["task", "done", "AWM-13"]).await;
    assert_eq!(out, "already done AbCdEfGh\n");
    assert_eq!(seen.lock().unwrap().len(), 4); // one GET, no writes for the done task
}

#[tokio::test]
async fn note_and_release_rules() {
    let g = format_golden();
    let task = g["detail"][0]["task"].clone();
    let (url, seen) = mock(vec![
        ("GET", "/api/tasks/AWM-12".into(), 200, task.to_string()),
        (
            "POST",
            "/api/tasks/AbCdEfGh1234/notes".into(),
            201,
            "{}".into(),
        ),
        (
            "POST",
            "/api/tasks/AbCdEfGh1234/release".into(),
            200,
            task.to_string(),
        ),
    ])
    .await;
    let words = [
        "task",
        "note",
        "AWM-12",
        "hello  \n",
        "--subtask",
        "SubId1234567",
    ];
    let (code, out, _) = go(&url, &[], &words).await;
    assert!(ok(code));
    assert_eq!(out, "noted AbCdEfGh (subtask SubId123)\n");
    assert_eq!(
        seen.lock().unwrap()[1].2,
        json!({"text": "hello", "subtaskId": "SubId1234567"})
    );
    let (code, _, err) = go(&url, &[], &["task", "note", "AWM-12", "  "]).await;
    assert!(!ok(code) && err == "Note text is empty\n");
    let (code, _, err) = go(&url, &[], &["task", "release", "AWM-12"]).await;
    assert!(!ok(code));
    assert_eq!(
        err,
        "release needs an agent id (--agent / AWM_AGENT_ID); to unassign as a human use the web UI\n"
    );
    let env = [("AWM_AGENT_ID", "ag1")];
    let (_, out, _) = go(&url, &env, &["task", "release", "AWM-12", "--note", "back"]).await;
    assert_eq!(out, "released AbCdEfGh (todo)\n");
    assert_eq!(
        seen.lock().unwrap().last().unwrap().2,
        json!({"note": "back"})
    );
}

/// The command the post-commit hook writes (`awm task link-commit --url <url>`) parses and links the commit.
#[tokio::test]
async fn link_commit_as_the_git_hook_calls_it() {
    let dir = std::env::temp_dir().join(format!("awm-link-commit-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let git = |args: &[&str]| {
        let ok = std::process::Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "{args:?}");
    };
    git(&["init", "-q"]);
    git(&["commit", "-q", "--allow-empty", "-m", "work [AWM-12]"]);
    let route = ("POST", "/api/tasks/AWM-12/links".into(), 200, "{}".into());
    let (url, seen) = mock(vec![route]).await;
    let (mut c, out, _) = ctx(&[]);
    c.cwd = dir.clone();
    let argv = ["awm", "task", "link-commit", "--url", url.as_str()];
    let Command::Task(a) = Cli::try_parse_from(argv).unwrap().command else {
        panic!("task")
    };
    assert!(ok(run(a, &c).await));
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        out.lock().unwrap().starts_with("awm: linked "),
        "{}",
        out.lock().unwrap()
    );
    let seen = seen.lock().unwrap();
    assert_eq!(seen[0].0, "POST /api/tasks/AWM-12/links");
    assert_eq!(seen[0].2["commits"].as_array().unwrap().len(), 1);
}

// ---- `task import` / `task migrate` (AWM-798); the Node cases of `task-cmd.test.ts` ----

fn import_result(ok: bool) -> Value {
    json!({
        "source": "csv", "dryRun": true, "ok": ok,
        "detected": {"preset": "awm"},
        "columns": [
            {"index": 0, "header": "Thing", "field": "title", "sample": []},
            {"index": 1, "header": "Stage", "field": null, "sample": []},
            {"index": 2, "header": "Tag", "field": null, "sample": []}
        ],
        "counts": {
            "rows": 2, "tasks": 2, "subtasks": 0, "byStatus": {"done": 1, "todo": 1},
            "labelsNew": [{"name": "ui", "color": "blue"}, {"name": "api", "color": "red"}],
            "labelsExisting": 0, "milestonesNew": [], "milestonesExisting": 0, "blockedByEdges": 0,
            "duplicateTitles": 0, "skipped": 0
        },
        "sample": [], "warnings": [], "warningCount": 0,
        "errors": if ok { json!([]) } else { json!([{"row": 2, "message": "title is required"}]) },
        "errorCount": if ok { 0 } else { 1 },
        // the mock answers every call alike: the real run reads `created`, the preview ignores it
        "created": {"tasks": 2, "subtasks": 0, "labels": 2, "milestones": 0, "taskIds": []}
    })
}

/// A project route table plus one answer for `path`.
fn import_routes(path: &str, code: u16, body: Value) -> (Vec<Route>, String) {
    let g = task_cmd();
    let pid = g["project"]["id"].as_str().unwrap().to_string();
    let mut routes = project_routes(&g);
    routes.push((
        "POST",
        format!("/api/projects/{pid}{path}"),
        code,
        body.to_string(),
    ));
    (routes, pid)
}

fn temp_file(name: &str, content: &str) -> String {
    let dir = std::env::temp_dir().join(format!("awm-import-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, content).unwrap();
    path.to_string_lossy().into_owned()
}

fn posts(seen: &Seen) -> Vec<Value> {
    seen.lock()
        .unwrap()
        .iter()
        .filter(|r| r.0.starts_with("POST "))
        .map(|r| r.2.clone())
        .collect()
}

#[tokio::test]
async fn import_dry_run_prints_the_preview_and_writes_nothing() {
    let (routes, pid) = import_routes("/import", 200, import_result(true));
    let (url, seen) = mock(routes).await;
    let csv = temp_file("tasks.csv", "title,status\nA,done\nB,todo\n");
    let (code, out, err) = go(
        &url,
        &[],
        &["task", "import", &csv, "--project", &pid, "--dry-run"],
    )
    .await;
    assert!(ok(code), "{err}");
    assert!(out.contains("preview csv (awm) into "), "{out}");
    assert!(
        out.contains(": 2 rows, 2 tasks, 0 subtasks\n  status: todo 1, done 1\n"),
        "{out}"
    );
    assert!(out.contains("  new labels: ui, api\n"), "{out}");
    assert!(out.ends_with("dry run: nothing written\n"), "{out}");
    let p = posts(&seen);
    assert_eq!(p.len(), 1);
    assert_eq!(p[0]["dryRun"], true);
    assert_eq!(p[0]["source"], "csv");
    assert_eq!(p[0]["options"]["fileName"], "tasks.csv");
}

#[tokio::test]
async fn import_writes_after_a_clean_preview_and_sends_the_flags() {
    let (routes, pid) = import_routes("/import", 200, import_result(true));
    let (url, seen) = mock(routes).await;
    let csv = temp_file("flags.csv", "title\nA\n");
    let words = [
        "task",
        "import",
        &csv,
        "--project",
        &pid,
        "--skip-duplicates",
        "--preserve-timestamps",
        "--map-assignees",
        "--delimiter",
        "tab",
    ];
    let (code, out, err) = go(&url, &[], &words).await;
    assert!(ok(code), "{err}");
    assert!(out.contains("imported 2 tasks, 0 subtasks into "), "{out}");
    assert!(out.ends_with("(2 new labels, 0 new milestones)\n"), "{out}");
    let p = posts(&seen);
    assert_eq!(
        p.iter().map(|b| b["dryRun"].clone()).collect::<Vec<_>>(),
        [json!(true), json!(false)]
    );
    assert_eq!(
        p[1]["options"],
        json!({"fileName": "flags.csv", "delimiter": "\t", "skipDuplicateTitles": true,
               "preserveTimestamps": true, "mapAssignees": true})
    );
}

#[tokio::test]
async fn import_map_and_status_map_override_the_detected_columns() {
    let (routes, pid) = import_routes("/import", 200, import_result(true));
    let (url, seen) = mock(routes).await;
    let csv = temp_file("odd.csv", "Thing,Stage,Tag\nMapped,Doing,x\n");
    let words = [
        "task",
        "import",
        &csv,
        "--project",
        &pid,
        "--map",
        "thing=title, Stage=status, Tag=ignore",
        "--status-map",
        "Doing=in_progress",
    ];
    let (code, _, err) = go(&url, &[], &words).await;
    assert!(ok(code), "{err}");
    let p = posts(&seen);
    assert_eq!(p.len(), 3, "column preview, preview, import");
    assert_eq!(p[2]["options"]["columns"], json!(["title", "status", null]));
    assert_eq!(
        p[2]["options"]["statusMap"],
        json!({"Doing": "in_progress"})
    );
    let (code, _, err) = go(
        &url,
        &[],
        &[
            "task",
            "import",
            &csv,
            "--project",
            &pid,
            "--map",
            "Nope=title",
        ],
    )
    .await;
    assert_eq!(code, ExitCode::from(2));
    assert_eq!(
        err,
        "--map: no column \"Nope\" (columns: Thing, Stage, Tag)\n"
    );
}

#[tokio::test]
async fn import_with_errors_exits_1_without_writing() {
    let (routes, pid) = import_routes("/import", 200, import_result(false));
    let (url, seen) = mock(routes).await;
    let csv = temp_file("bad.csv", "status,labels\ntodo,x\n");
    let (code, out, err) = go(&url, &[], &["task", "import", &csv, "--project", &pid]).await;
    assert_eq!(code, ExitCode::from(1));
    assert!(
        out.contains("  errors (1):\n    row 2: title is required\n"),
        "{out}"
    );
    assert_eq!(err, "Nothing imported: the file has 1 error\n");
    assert_eq!(posts(&seen).len(), 1);
}

#[tokio::test]
async fn import_usage_errors_exit_2_before_any_request() {
    let (url, seen) = mock(vec![]).await;
    let csv = temp_file("u.csv", "title\nA\n");
    let json_file = temp_file("t.json", "{\"cards\":[]}");
    let missing = format!("{csv}.missing");
    let cases: [(&str, &[&str]); 8] = [
        (&csv, &["--format", "xml"]),
        (&csv, &["--map", "Title"]),
        (&csv, &["--map", "title=nonsense"]),
        (&csv, &["--status-map", "Doing=started"]),
        (&csv, &["--delimiter", "x"]),
        (&missing, &[]),
        (&json_file, &["--map", "a=title"]),
        (&csv, &["--map", "title=field:"]),
    ];
    for (file, flags) in cases {
        let mut words = vec!["task", "import", file];
        words.extend_from_slice(flags);
        let (code, _, err) = go(&url, &[], &words).await;
        assert_eq!(code, ExitCode::from(2), "{flags:?}: {err}");
        assert!(!err.is_empty());
    }
    assert!(seen.lock().unwrap().is_empty());
    let (_, _, err) = go(&url, &[], &["task", "import", &missing]).await;
    assert!(
        err.starts_with("Cannot read ") && err.ends_with(": ENOENT\n"),
        "{err}"
    );
}

#[test]
fn import_source_is_inferred_from_the_extension_and_content() {
    use super::super::task_import::infer_import_source as infer;
    assert_eq!(infer("b.json", "{\"cards\":[],\"lists\":[]}"), "trello");
    assert_eq!(infer("b.json", "{\"format\":\"awm-export\"}"), "awm-json");
    assert_eq!(
        infer("export.txt", "  {\"format\": \"awm-export\"}"),
        "awm-json"
    );
    assert_eq!(infer("t.csv", "title\nA"), "csv");
    assert_eq!(infer("x.txt", "[{\"cards\" : 1}]"), "trello");
}

fn remote_result(ok: bool) -> Value {
    let mut r = import_result(ok);
    r["source"] = json!("awm-json");
    r["remote"] = json!({"url": "http://10.0.0.9:4000", "project": {"id": "RemoteId1234", "name": "Source Board"},
                         "exportedAt": null});
    r
}

#[tokio::test]
async fn migrate_previews_then_pulls_and_the_flags_become_the_request() {
    let (routes, pid) = import_routes("/import/remote", 200, remote_result(true));
    let (url, seen) = mock(routes).await;
    let env = [("AWM_REMOTE_TOKEN", " remote-secret ")];
    let words = [
        "task",
        "migrate",
        "http://10.0.0.9:4000/",
        "source board",
        "--project",
        &pid,
        "--preserve-timestamps",
        "--map-assignees",
        "--scope",
        "all",
        "--no-archived",
        "--no-documents",
    ];
    let (code, out, err) = go(&url, &env, &words).await;
    assert!(ok(code), "{err}");
    assert!(out.starts_with("pulled \"Source Board\" (RemoteId1234) from http://10.0.0.9:4000\npreview awm-json (awm) into "), "{out}");
    assert!(out.contains("migrated 2 tasks, 0 subtasks into "), "{out}");
    let p = posts(&seen);
    assert_eq!(
        p.iter().map(|b| b["dryRun"].clone()).collect::<Vec<_>>(),
        [json!(true), json!(false)]
    );
    assert_eq!(
        p[0],
        json!({"url": "http://10.0.0.9:4000/", "token": "remote-secret", "project": "source board",
               "dryRun": true, "options": {"preserveTimestamps": true, "mapAssignees": true},
               "scope": "all", "includeArchived": false, "documents": false})
    );
    // --remote-token beats the env; the local --token is not the remote one
    let words = [
        "task",
        "migrate",
        "http://h:1",
        "x",
        "--project",
        &pid,
        "--remote-token",
        "flag-tok",
        "--token",
        "local",
        "--dry-run",
    ];
    let (code, out, _) = go(&url, &env, &words).await;
    assert!(
        ok(code) && out.ends_with("dry run: nothing written\n"),
        "{out}"
    );
    let last = posts(&seen).pop().unwrap();
    assert_eq!(last["token"], "flag-tok");
    assert_eq!(last.get("scope"), None);
    assert_eq!(last.get("includeArchived"), None);
}

#[tokio::test]
async fn migrate_server_errors_exit_1_and_usage_errors_exit_2_before_any_request() {
    let body = json!({"error": "Remote project not found: \"nope\""});
    let (routes, pid) = import_routes("/import/remote", 400, body);
    let (url, seen) = mock(routes).await;
    let (code, _, err) = go(
        &url,
        &[],
        &[
            "task",
            "migrate",
            "http://10.0.0.9:4000",
            "nope",
            "--project",
            &pid,
        ],
    )
    .await;
    assert_eq!(code, ExitCode::from(1));
    assert!(err.contains("Remote project not found: \"nope\""), "{err}");
    let before = seen.lock().unwrap().len();
    for (u, extra) in [
        ("not a url", ""),
        ("ftp://10.0.0.9", ""),
        ("http://10.0.0.9:4000", "closed"),
    ] {
        let mut words = vec!["task", "migrate", u, "x"];
        if !extra.is_empty() {
            words.extend(["--scope", extra]);
        }
        let (code, _, _) = go(&url, &[], &words).await;
        assert_eq!(code, ExitCode::from(2), "{u} {extra}");
    }
    assert_eq!(seen.lock().unwrap().len(), before);
}
